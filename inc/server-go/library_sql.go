package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"fmt"
	"path/filepath"
	"runtime"
	"strings"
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
	prefix string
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
	prefix string
}

type libraryRowReader interface {
	QueryRow(string, ...any) *sql.Row
}

// Keep metadata and chunks on the same snapshot without taking the
// immediate write lock used by Begin.
func (db *libraryDB) beginRead(withContent bool) (*libraryTx, error) {
	if withContent && db.prefix != "" && runtime.GOOS == "linux" {
		// Avoid per-page reads on WSL mounted drives. Only this draft
		// connection is mapped; SQLite can fall back to ordinary reads.
		_, _ = db.Exec("PRAGMA main.mmap_size=1073741824")
	}
	tx, err := db.DB.BeginTx(context.Background(), &sql.TxOptions{ReadOnly: true})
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
	return &libraryTx{Tx: tx, prefix: db.prefix}, nil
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

func (s *sqliteStore) copyLibraryWithIdentity(source, target, identity string) error {
	if err := s.ensureSchema(target); err != nil {
		return err
	}
	db, err := s.open(target, true)
	if err != nil {
		return err
	}
	defer db.Close()
	if _, err = db.Exec(parameterSchemaSQL); err != nil {
		return err
	}
	sourceFile, sourcePrefix := libraryLocation(source)
	if _, err = db.DB.Exec("ATTACH DATABASE ? AS incoming", sourceFile); err != nil {
		return err
	}
	defer db.DB.Exec("DETACH DATABASE incoming")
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
	if _, err = tx.Exec(librarySQL(documentClockSQL, db.prefix)); err != nil {
		return err
	}
	if _, err = tx.Exec("DELETE FROM main." + db.prefix + "vwd_document_clock"); err != nil {
		return err
	}
	if hasClock != 0 {
		if _, err = tx.Exec("INSERT INTO main." + db.prefix + "vwd_document_clock SELECT singleton,min_revision FROM incoming." + sourcePrefix + "vwd_document_clock"); err != nil {
			return err
		}
	}
	if _, err = tx.Exec("DELETE FROM main." + db.prefix + "vwd_parameters"); err != nil {
		return err
	}
	if hasParameters != 0 {
		if _, err = tx.Exec("INSERT INTO main." + db.prefix + "vwd_parameters SELECT * FROM incoming." + sourcePrefix + "vwd_parameters"); err != nil {
			return err
		}
	}
	if _, err = tx.Exec("DELETE FROM main." + db.prefix + "vwd_documents; DELETE FROM main." + db.prefix + "vwd_library;"); err != nil {
		return err
	}
	for _, item := range []struct{ table, columns string }{
		{"vwd_library", "singleton,kind,version,library_id,updated_at,directories_json,root_documents_json,active_document_name,selected_directory_id"},
		{"vwd_documents", "name,sort_order,content,hscale,wave_edit_mode,revision,saved_at,title_cache,description_cache,content_length,extra_json"},
		{"vwd_document_chunks", "document_name,chunk_index,content_chunk"},
	} {
		if item.table == "vwd_document_chunks" && hasChunks == 0 {
			continue
		}
		query := "INSERT INTO main." + db.prefix + item.table + " (" + item.columns + ") SELECT " + item.columns + " FROM incoming." + sourcePrefix + item.table
		if _, err = tx.Exec(query); err != nil {
			return err
		}
	}
	// Validate inside the copy transaction, so a missing table, gap or truncated
	// tail cannot overwrite a healthy library. Do not assemble large bodies here.
	if err = validateCopiedDocuments(&libraryTx{Tx: tx, prefix: db.prefix}); err != nil {
		return err
	}
	if identity != "" {
		if _, err = tx.Exec("UPDATE main."+db.prefix+"vwd_library SET library_id=? WHERE singleton=1", identity); err != nil {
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
