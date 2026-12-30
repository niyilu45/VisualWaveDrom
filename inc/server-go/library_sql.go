package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// A draft reference names tables inside operations.sqlite, not a disk file.
func draftLibraryPath(tempDir, session, source string) string {
	hash := sha256.Sum256([]byte(session + "\n" + normalizedPath(source)))
	return filepath.Join(tempDir, "operations.sqlite", "@draft", fmt.Sprintf("%x", hash))
}

func libraryLocation(reference string) (file, prefix string) {
	parent := filepath.Dir(reference)
	file = filepath.Dir(parent)
	id := filepath.Base(reference)
	decoded, err := hex.DecodeString(id)
	if filepath.Base(parent) == "@draft" && filepath.Base(file) == "operations.sqlite" && err == nil && len(decoded) == 32 {
		return file, "draft_" + id + "_"
	}
	return reference, ""
}

// Only application-owned SQL templates pass through here. Values are always
// bound separately; the namespace is a SHA-256 identifier, never user SQL.
type libraryDB struct {
	*sql.DB
	prefix   string
	draftDir string
}

func librarySQL(query, prefix string) string {
	if prefix == "" {
		return query
	}
	return strings.ReplaceAll(query, "vwd_", prefix+"vwd_")
}

func (db *libraryDB) Exec(query string, args ...any) (sql.Result, error) {
	return db.DB.Exec(librarySQL(query, db.prefix), args...)
}

func (db *libraryDB) Query(query string, args ...any) (*sql.Rows, error) {
	return db.DB.Query(librarySQL(query, db.prefix), args...)
}

func (db *libraryDB) QueryRow(query string, args ...any) *sql.Row {
	return db.DB.QueryRow(librarySQL(query, db.prefix), args...)
}

type libraryTx struct {
	*sql.Tx
	prefix   string
	draftDir string
}

type libraryRowReader interface {
	QueryRow(string, ...any) *sql.Row
}

// Keep metadata and chunks on the same snapshot without taking the
// immediate write lock used by Begin.
func (db *libraryDB) beginRead(ctx context.Context, withContent bool) (*libraryTx, error) {
	if withContent && db.prefix != "" && runtime.GOOS == "linux" {
		// Avoid per-page reads on WSL mounted drives. Only this draft
		// connection is mapped; SQLite can fall back to ordinary reads.
		_, _ = db.Exec("PRAGMA main.mmap_size=1073741824")
	}
	// A cancelled HTTP read should release its result rows and snapshot, even
	// when it is still assembling a document from thousands of chunks.
	tx, err := db.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	return &libraryTx{Tx: tx, prefix: db.prefix}, nil
}

func (db *libraryDB) Begin() (*libraryTx, error) {
	tx, err := db.DB.Begin()
	if err != nil {
		return nil, err
	}
	return &libraryTx{Tx: tx, prefix: db.prefix, draftDir: db.draftDir}, nil
}

func (tx *libraryTx) Exec(query string, args ...any) (sql.Result, error) {
	return tx.Tx.Exec(librarySQL(query, tx.prefix), args...)
}

func (tx *libraryTx) Query(query string, args ...any) (*sql.Rows, error) {
	return tx.Tx.Query(librarySQL(query, tx.prefix), args...)
}

func (tx *libraryTx) QueryRow(query string, args ...any) *sql.Row {
	return tx.Tx.QueryRow(librarySQL(query, tx.prefix), args...)
}

// SQLite copies the existing indexed rows/chunks without parsing large JSON
// documents or materializing a second library-sized object in Go memory.
func (s *sqliteStore) copyLibrary(source, target string) error {
	return s.copyLibraryWithIdentity(source, target, "")
}

// Only schema constants are passed here. During a save, synchronize by key and
// content: revisions alone cannot detect restored or externally changed rows.
func copyLibraryRows(tx *sql.Tx, target, source, keys, fields, identity string, incremental bool) error {
	remove := "DELETE FROM " + target
	if incremental && source != "" {
		match := "src." + strings.ReplaceAll(keys, ",", ",src.")
		matchDst := "dst." + strings.ReplaceAll(keys, ",", ",dst.")
		remove += " AS dst WHERE NOT EXISTS (SELECT 1 FROM " + source + " AS src WHERE (" + match + ")=(" + matchDst + ")"
		if target == "main.vwd_parameters" {
			// Resizing a large SQLite record via UPDATE can allocate a second
			// overflow chain. Free the old one first so the pages are reused.
			remove += " AND octet_length(src.content)=octet_length(dst.content)"
		}
		remove += ")"
	}
	if _, err := tx.Exec(remove); err != nil || source == "" {
		return err
	}
	columns := keys + "," + fields
	projection := columns
	var args []any
	if identity != "" && strings.HasSuffix(target, "vwd_library") {
		// Compare the intended ID, not the path alias used by an open window.
		projection = strings.Replace(columns, ",library_id,", ",?,", 1)
		args = append(args, identity)
	}
	query := "INSERT INTO " + target + " (" + columns + ") SELECT " + projection + " FROM " + source
	if incremental {
		values := "excluded." + strings.ReplaceAll(fields, ",", ",excluded.")
		query += " WHERE true ON CONFLICT(" + keys + ") DO UPDATE SET (" + fields + ")=(" + values + ")" +
			" WHERE (" + fields + ") IS NOT (" + values + ")"
	}
	_, err := tx.Exec(query, args...)
	return err
}

func (s *sqliteStore) copyLibraryWithIdentity(source, target, identity string) error {
	return s.transferLibrary(source, target, identity, false)
}

var errLibraryChanged = errors.New("其他服务已保存或替换此波形库，当前草稿未覆盖原文件。请使用“另存为”保留本次修改。")

// Keep the original disk identity (not the external path alias) and timestamp
// in operations.sqlite. Both databases are locked by the same transaction.
func ensureDraftBase(tx *sql.Tx, base string) error {
	_, err := tx.Exec("CREATE TABLE IF NOT EXISTS " + base + " (library_id TEXT NOT NULL, updated_at TEXT NOT NULL)")
	return err
}

func checkDraftBase(tx *sql.Tx, base string) error {
	if err := ensureDraftBase(tx, base); err != nil {
		return err
	}
	var matches bool
	err := tx.QueryRow(`SELECT
		(NOT EXISTS (SELECT 1 FROM main.vwd_library) AND NOT EXISTS (SELECT 1 FROM ` + base + `))
		OR EXISTS (SELECT 1 FROM main.vwd_library JOIN ` + base + ` USING (library_id,updated_at))`).Scan(&matches)
	if err != nil {
		return err
	}
	if !matches {
		return errLibraryChanged
	}
	return nil
}

func recordDraftBase(tx *sql.Tx, base, draft string) error {
	disk := "incoming.vwd_library"
	if draft == "" {
		if err := ensureDraftBase(tx, base); err != nil {
			return err
		}
	} else {
		disk = "main.vwd_library"
		var changes int64
		if err := tx.QueryRow("SELECT total_changes()").Scan(&changes); err != nil || changes == 0 {
			return err
		}
		// Editing in the same millisecond or restoring an older revision must
		// still advance the stamp. Keep repeat saves from changing it again.
		var previous string
		if err := tx.QueryRow("SELECT COALESCE((SELECT updated_at FROM " + base + "), '')").Scan(&previous); err != nil {
			return err
		}
		now := time.Now().UTC().Truncate(time.Millisecond)
		if last, err := time.Parse(time.RFC3339Nano, previous); err == nil && !now.After(last) {
			now = last.UTC().Add(time.Millisecond)
		}
		stamp := now.Format("2006-01-02T15:04:05.000Z")
		for _, table := range []string{disk, draft} {
			if _, err := tx.Exec("UPDATE "+table+" SET updated_at=? WHERE singleton=1", stamp); err != nil {
				return err
			}
		}
	}
	_, err := tx.Exec("DELETE FROM " + base + "; INSERT INTO " + base + " SELECT library_id,updated_at FROM " + disk + " WHERE singleton=1")
	return err
}

// Only opening a disk library and committing back to that same path track a
// base. Save As, legacy migration and ordinary copies do not change the base.
func (s *sqliteStore) transferLibrary(source, target, identity string, trackBase bool) error {
	if err := s.ensureSchema(target); err != nil {
		return err
	}
	db, err := s.open(target, true)
	if err != nil {
		return err
	}
	defer db.Close()
	sourceFile, sourcePrefix := libraryLocation(source)
	if _, err = db.DB.Exec("ATTACH DATABASE ? AS incoming", sourceFile); err != nil {
		return err
	}
	defer db.DB.Exec("DETACH DATABASE incoming")
	if sourcePrefix != "" && runtime.GOOS == "linux" {
		// Map only our own draft. Keep recently compared pages available
		// for chunk validation on mounted drives until this connection closes.
		_, _ = db.DB.Exec("PRAGMA incoming.mmap_size=1073741824")
		_, _ = db.DB.Exec("PRAGMA main.cache_size=-24576")
	}
	var hasParameters int
	if err = db.DB.QueryRow("SELECT COUNT(*) FROM incoming.sqlite_master WHERE type='table' AND name=?", sourcePrefix+"vwd_parameters").Scan(&hasParameters); err != nil {
		return err
	}
	var hasChunks int
	if err = db.DB.QueryRow("SELECT COUNT(*) FROM incoming.sqlite_master WHERE type='table' AND name=?", sourcePrefix+"vwd_document_chunks").Scan(&hasChunks); err != nil {
		return err
	}
	var hasClock int
	if err = db.DB.QueryRow("SELECT COUNT(*) FROM incoming.sqlite_master WHERE type='table' AND name=?", sourcePrefix+"vwd_document_clock").Scan(&hasClock); err != nil {
		return err
	}
	tx, err := db.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	incremental := sourcePrefix != "" && db.prefix == ""
	base := "incoming." + sourcePrefix + "vwd_source_base"
	if trackBase && incremental {
		if err = checkDraftBase(tx, base); err != nil {
			return err
		}
	}
	if _, err = tx.Exec(librarySQL(parameterSchemaSQL, db.prefix)); err != nil {
		return err
	}
	if _, err = tx.Exec(librarySQL(documentClockSQL, db.prefix)); err != nil {
		return err
	}
	for _, item := range []struct {
		table, keys, fields string
		present             bool
	}{
		{"vwd_document_clock", "singleton", "min_revision", hasClock != 0},
		{"vwd_parameters", "singleton", "content", hasParameters != 0},
		{"vwd_library", "singleton", "kind,version,library_id,updated_at,directories_json,root_documents_json,active_document_name,selected_directory_id", true},
		{"vwd_documents", "name", "sort_order,content,hscale,wave_edit_mode,revision,saved_at,title_cache,description_cache,content_length,extra_json", true},
		{"vwd_document_chunks", "document_name,chunk_index", "content_chunk", hasChunks != 0},
	} {
		incoming := ""
		if item.present {
			incoming = "incoming." + sourcePrefix + item.table
		}
		if err = copyLibraryRows(tx, "main."+db.prefix+item.table, incoming, item.keys, item.fields, identity, incremental); err != nil {
			return err
		}
	}
	// Validate inside the copy transaction, so a missing table, gap or truncated
	// tail cannot overwrite a healthy library. Do not assemble large bodies here.
	if err = validateCopiedDocuments(&libraryTx{Tx: tx, prefix: db.prefix}); err != nil {
		return err
	}
	if trackBase && db.prefix != "" {
		if err = recordDraftBase(tx, "main."+db.prefix+"vwd_source_base", ""); err != nil {
			return err
		}
	}
	if trackBase && incremental {
		if err = recordDraftBase(tx, base, "incoming."+sourcePrefix+"vwd_library"); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func validateCopiedDocuments(tx *libraryTx) error {
	rows, err := tx.Query("SELECT name, content_length FROM vwd_documents WHERE content=''")
	if err != nil {
		return err
	}
	var documents []documentRow
	for rows.Next() {
		var row documentRow
		if err := rows.Scan(&row.Name, &row.ContentLength); err != nil {
			rows.Close()
			return err
		}
		documents = append(documents, row)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, row := range documents {
		if err := scanDocumentChunks(tx, row.Name, row.ContentLength, nil); err != nil {
			return err
		}
	}
	return nil
}

func missingDocumentReferences(library waveLibrary) []string {
	known := make(map[string]bool)
	for _, document := range library.Documents {
		known[stringValue(document["name"])] = true
	}
	missing := make([]string, 0)
	add := func(value any) {
		items, _ := value.([]any)
		for _, item := range items {
			name, ok := item.(string)
			if ok && name != "" && !known[name] {
				known[name] = true
				missing = append(missing, name)
			}
		}
	}
	add(library.RootDocuments)
	var visit func(any)
	visit = func(value any) {
		items, _ := value.([]any)
		for _, item := range items {
			if node, ok := item.(map[string]any); ok {
				add(node["documents"])
				visit(node["children"])
			}
		}
	}
	visit(library.Directories)
	return missing
}

// A missing referenced row is an incomplete draft, not an intentional deletion:
// normal delete operations remove the row and its directory references together.
func (s *service) readDisplayLibrary(source, working string, summaryOnly bool) (waveLibrary, error) {
	library, err := s.store.readLibrary(working, summaryOnly)
	if err != nil || samePath(source, working) || len(missingDocumentReferences(library)) == 0 {
		return library, err
	}
	s.libraryMu.Lock()
	defer s.libraryMu.Unlock()
	current, err := s.store.readLibrary(working, true)
	if err != nil {
		return waveLibrary{}, err
	}
	documents := make([]any, 0)
	for _, name := range missingDocumentReferences(current) {
		document, readErr := s.store.readDocument(source, name)
		if readErr != nil {
			return waveLibrary{}, readErr
		}
		if document != nil {
			documents = append(documents, document)
		}
	}
	if len(documents) != 0 {
		if _, err = s.store.patchLibraryState(working, map[string]any{
			"documents":     documents,
			"directories":   current.Directories,
			"rootDocuments": current.RootDocuments,
		}); err != nil {
			return waveLibrary{}, err
		}
	}
	return s.store.readLibrary(working, summaryOnly)
}
