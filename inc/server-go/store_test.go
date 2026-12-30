package main

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"strings"
	"testing"
	"unicode/utf16"
)

func testLibrary(content string) waveLibrary {
	return waveLibrary{
		Kind: libraryKind, Version: 2, LibraryID: "library-test",
		UpdatedAt: isoNow(), Directories: []any{}, RootDocuments: []any{"wave-one"},
		ActiveDocumentName: "wave-one", SelectedDirectoryID: "nav-root",
		Documents: []map[string]any{{
			"name": "wave-one", "content": content, "hscale": 1,
			"waveEditMode": "modify", "revision": 0, "savedAt": isoNow(),
			"custom": "preserved",
		}},
	}
}

func TestDocumentChunkUnits(t *testing.T) {
	supplementary := "\U00020000"
	for _, content := range []string{
		"", "a\t一" + supplementary + "\r\n",
		strings.Repeat("0", documentChunkThreshold-1),
		strings.Repeat("1", documentChunkThreshold),
		strings.Repeat("汉", documentChunkThreshold-1),
		strings.Repeat(supplementary, documentChunkThreshold/2),
		strings.Repeat("x", documentChunkSize-1) + supplementary + strings.Repeat("y", documentChunkThreshold),
		strings.Repeat("0.\n汉字"+supplementary+"12", documentChunkSize),
	} {
		want := utf16.Encode([]rune(content))
		chunks, length := splitDocumentContent(content)
		if length != len(want) || utf16Length(content) != len(want) {
			t.Fatalf("%d bytes: got %d UTF-16 units, want %d", len(content), length, len(want))
		}
		if length < documentChunkThreshold {
			if chunks != nil {
				t.Fatal("should be stored inline")
			}
			continue
		}
		if strings.Join(chunks, "") != content {
			t.Fatal("chunking changed document")
		}
		for _, chunk := range chunks {
			n := min(len(want), documentChunkSize)
			if n == 0 {
				t.Fatal("unexpected trailing chunk")
			}
			if utf16.IsSurrogate(rune(want[n-1])) && want[n-1] < 0xdc00 {
				n--
			}
			if chunk != string(utf16.Decode(want[:n])) {
				t.Fatalf("incorrect boundary at unit %d", length-len(want))
			}
			want = want[n:]
		}
		if len(want) > 0 {
			t.Fatal("truncated document")
		}
	}
}

func BenchmarkWaveDocumentPreparation(b *testing.B) {
	content := `{"description":"测试","signal":[{"wave":"` + strings.Repeat("0.", 19600000) + `"}]}`
	doc := map[string]any{"name": "large", "content": content}
	b.SetBytes(int64(len(content)))
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		if _, err := prepareDocument(doc, 0); err != nil {
			b.Fatal(err)
		}
	}
}

func TestDirectoryPatchGuardsStaleWindowsAndReplay(t *testing.T) {
	store := newSQLiteStore()
	file := t.TempDir() + "/tree.sqlite"
	lib := testLibrary(`{"signal":[]}`)
	if err := store.writeLibrary(file, lib); err != nil {
		t.Fatal(err)
	}
	base := map[string]any{"directories": lib.Directories, "rootDocuments": lib.RootDocuments}
	first := map[string]any{
		"expectedDirectoryState": base,
		"directories": []any{map[string]any{
			"id": "a", "label": "甲", "documents": []any{"wave-one"}, "children": []any{},
		}},
		"rootDocuments": []any{},
	}
	for i := 0; i < 2; i++ {
		if result, err := store.patchLibraryState(file, first); err != nil || result.Status != 200 {
			t.Fatalf("write or replay %d: %#v %v", i, result, err)
		}
	}
	stale := map[string]any{
		"expectedDirectoryState": base, "rootDocuments": []any{"wave-two"},
		"documents":                []any{map[string]any{"name": "wave-two", "content": `{"signal":[]}`}},
		"deletedDocuments":         []any{"wave-one"},
		"deletedDocumentRevisions": map[string]any{"wave-one": 0},
	}
	if result, err := store.patchLibraryState(file, stale); err != nil || result.Status != 409 || result.Error != "Wave directory conflict" {
		t.Fatalf("stale write: %#v %v", result, err)
	}
	saved, err := store.readLibrary(file, false)
	if err != nil || !reflect.DeepEqual(saved.Directories, first["directories"]) ||
		!reflect.DeepEqual(saved.RootDocuments, first["rootDocuments"]) || len(saved.Documents) != 1 ||
		saved.Documents[0]["name"] != "wave-one" {
		t.Fatalf("stale save changed library: %#v %v", saved, err)
	}
}

func TestSQLiteStoreRoundTripAndRevision(t *testing.T) {
	store := newSQLiteStore()
	filePath := t.TempDir() + "/library.sqlite"
	longDescription := strings.Repeat("说明🙂", documentChunkThreshold/3)
	content := `{"title":"测试","description":` + quotedJSON(longDescription) +
		`,"signal":[{"name":"clk","wave":"p..."}]}`
	if err := store.writeLibrary(filePath, testLibrary(content)); err != nil {
		t.Fatal(err)
	}
	if !store.isLibraryFile(filePath) {
		t.Fatal("written database was not recognized as a wave library")
	}
	summary, err := store.readLibrary(filePath, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(summary.Documents) != 1 || summary.Documents[0]["deferred"] != true {
		t.Fatalf("unexpected summary: %#v", summary.Documents)
	}
	if summary.Documents[0]["titleCache"] != "测试" {
		t.Fatalf("title cache was not preserved: %#v", summary.Documents[0])
	}
	full, err := store.readLibrary(filePath, false)
	if err != nil {
		t.Fatal(err)
	}
	if full.Documents[0]["content"] != content || full.Documents[0]["custom"] != "preserved" {
		t.Fatal("full document did not round-trip")
	}

	expected := 0
	result, err := store.updateDocument(filePath, "wave-one", &expected, map[string]any{
		"content": content, "hscale": 2.0, "waveEditMode": "insert",
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.Status != 200 || intValue(result.Document["revision"], -1) != 1 {
		t.Fatalf("unexpected update result: %#v", result)
	}
	conflict, err := store.updateDocument(filePath, "wave-one", &expected, map[string]any{
		"content": content, "hscale": 3.0, "waveEditMode": "modify",
	})
	if err != nil {
		t.Fatal(err)
	}
	if conflict.Status != 409 {
		t.Fatalf("expected revision conflict, got %#v", conflict)
	}
}

func TestPatchLibraryStateAddsAndDeletesDocuments(t *testing.T) {
	store := newSQLiteStore()
	filePath := t.TempDir() + "/library.sqlite"
	content := `{"title":"One","signal":[]}`
	if err := store.writeLibrary(filePath, testLibrary(content)); err != nil {
		t.Fatal(err)
	}
	newContent := `{"title":"Two","signal":[{"name":"a","wave":"01"}]}`
	result, err := store.patchLibraryState(filePath, map[string]any{
		"directories":         []any{map[string]any{"id": "dir-one", "label": "Group"}},
		"rootDocuments":       []any{"wave-two"},
		"activeDocumentName":  "wave-two",
		"selectedDirectoryId": "dir-one",
		"deletedDocuments":    []any{"wave-one"},
		"documents": []any{map[string]any{
			"name": "wave-two", "content": newContent, "hscale": 1.0,
			"waveEditMode": "modify", "revision": 0,
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.Status != 200 || len(result.Revisions) != 1 {
		t.Fatalf("unexpected patch result: %#v", result)
	}
	library, err := store.readLibrary(filePath, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(library.Documents) != 1 || library.Documents[0]["name"] != "wave-two" {
		t.Fatalf("unexpected documents after patch: %#v", library.Documents)
	}
	if library.ActiveDocumentName != "wave-two" || library.SelectedDirectoryID != "dir-one" {
		t.Fatalf("library state was not updated: %#v", library)
	}
}

func TestPatchLibraryStateRejectsStaleDeletion(t *testing.T) {
	store := newSQLiteStore()
	filePath := t.TempDir() + "/library.sqlite"
	lib := testLibrary(`{"title":"Newer","signal":[]}`)
	lib.Documents[0]["revision"] = 2
	if err := store.writeLibrary(filePath, lib); err != nil {
		t.Fatal(err)
	}
	expected := map[string]any{"wave-one": float64(1)}
	payload := map[string]any{
		"deletedDocuments":         []any{"wave-one"},
		"deletedDocumentRevisions": expected,
		"rootDocuments":            []any{"wave-two"},
		"documents": []any{map[string]any{
			"name": "wave-two", "content": `{"signal":[]}`, "revision": 0,
		}},
	}
	result, err := store.patchLibraryState(filePath, payload)
	if err != nil || result.Status != 409 || result.WaveID != "wave-one" {
		t.Fatalf("expected deletion conflict, got %#v, %v", result, err)
	}
	current, err := store.readLibrary(filePath, false)
	if err != nil || len(current.Documents) != 1 || current.Documents[0]["name"] != "wave-one" ||
		!reflect.DeepEqual(current.RootDocuments, lib.RootDocuments) {
		t.Fatalf("conflicting patch modified library: %#v, %v", current, err)
	}
	expected["wave-one"] = float64(2)
	result, err = store.patchLibraryState(filePath, payload)
	if err != nil || result.Status != 200 {
		t.Fatalf("matching revision should delete: %#v, %v", result, err)
	}
	delete(payload, "documents")
	result, err = store.patchLibraryState(filePath, payload)
	if err != nil || result.Status != 200 {
		t.Fatalf("replaying an acknowledged deletion must be safe: %#v, %v", result, err)
	}
}

func TestRestoredDocumentRejectsOldRevisionsAcrossSaveAs(t *testing.T) {
	s := newSQLiteStore()
	dir := t.TempDir()
	path := dir + "/original.sqlite"
	lib := testLibrary(`{"title":"Restored","signal":[]}`)
	lib.Documents[0]["revision"] = 7
	if err := s.writeLibrary(path, lib); err != nil {
		t.Fatal(err)
	}
	draft := draftLibraryPath(dir, "restore", path)
	if err := s.copyLibrary(path, draft); err != nil {
		t.Fatal(err)
	}
	remove := func(rev int) map[string]any {
		return map[string]any{
			"deletedDocuments":         []any{"wave-one"},
			"deletedDocumentRevisions": map[string]any{"wave-one": rev},
			"rootDocuments":            []any{},
		}
	}
	for rev := 7; rev <= 8; rev++ {
		result, err := s.patchLibraryState(draft, remove(rev))
		if err != nil || result.Status != 200 {
			t.Fatalf("delete at %d: %#v, %v", rev, result, err)
		}
		result, err = s.patchLibraryState(draft, map[string]any{
			"documents": []any{lib.Documents[0]},
		})
		if err != nil || result.Status != 409 || result.WaveID != "wave-one" {
			t.Fatalf("exit save recreated a deleted document: %#v, %v", result, err)
		}
		if rev == 7 {
			saved := dir + "/copy.sqlite"
			if err := s.copyLibraryWithIdentity(draft, saved, "new-identity"); err != nil {
				t.Fatal(err)
			}
			draft = saved
		}
		result, err = s.patchLibraryState(draft, map[string]any{
			"documents":     []any{lib.Documents[0]},
			"rootDocuments": lib.RootDocuments,
		})
		if err != nil || result.Status != 200 || len(result.Revisions) != 1 || result.Revisions[0].Revision != rev+1 {
			t.Fatalf("restore after %d: %#v, %v", rev, result, err)
		}
		zero := 0
		update, err := s.updateDocument(draft, "wave-one", &zero, map[string]any{"content": `{"signal":[]}`})
		if err != nil || update.Status != 409 {
			t.Fatalf("stale write: %#v, %v", update, err)
		}
		result, err = s.patchLibraryState(draft, remove(rev))
		if err != nil || result.Status != 409 {
			t.Fatalf("stale deletion: %#v, %v", result, err)
		}
	}
}

func TestReadingCurrentSchemaDoesNotRewriteDatabase(t *testing.T) {
	filePath := t.TempDir() + "/library.sqlite"
	writer := newSQLiteStore()
	if err := writer.writeLibrary(filePath, testLibrary(`{"title":"Read only","signal":[]}`)); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(filePath)
	if err != nil {
		t.Fatal(err)
	}
	reader := newSQLiteStore()
	if _, err = reader.readLibrary(filePath, true); err != nil {
		t.Fatal(err)
	}
	after, err := os.ReadFile(filePath)
	if err != nil {
		t.Fatal(err)
	}
	if sha256.Sum256(before) != sha256.Sum256(after) {
		t.Fatal("reading a current-schema library rewrote the database")
	}
}

func quotedJSON(value string) string {
	data, _ := json.Marshal(value)
	return string(data)
}

func TestSaveDraftOnlyUpdatesChangedContent(t *testing.T) {
	store := newSQLiteStore()
	dir := t.TempDir()
	file := dir + "/library.sqlite"
	draft := draftLibraryPath(dir, "save", file)
	body := `{"signal":[{"name":"clk","wave":"` + strings.Repeat("0", documentChunkThreshold) + `"}]}`
	lib := testLibrary(body)
	lib.Parameters = map[string]any{"revision": 1, "tables": []any{}}
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	check(store.writeLibrary(file, lib))
	check(store.copyLibrary(file, draft))
	exec := func(path, query string) {
		t.Helper()
		db, err := store.open(path, false)
		check(err)
		defer db.Close()
		_, err = db.Exec(query)
		check(err)
	}
	// Unchanged tables must not be rewritten, even on the first save.
	exec(file, `CREATE TABLE writes (event TEXT);
		CREATE TRIGGER doc_change AFTER UPDATE ON vwd_documents BEGIN INSERT INTO writes VALUES ('document'); END;
		CREATE TRIGGER doc_drop AFTER DELETE ON vwd_documents BEGIN INSERT INTO writes VALUES ('deleted'); END;
		CREATE TRIGGER param_change AFTER UPDATE ON vwd_parameters BEGIN INSERT INTO writes VALUES ('parameters'); END;
		CREATE TRIGGER param_drop AFTER DELETE ON vwd_parameters BEGIN INSERT INTO writes VALUES ('dropped'); END;
		CREATE TRIGGER chunk_change AFTER UPDATE ON vwd_document_chunks BEGIN INSERT INTO writes VALUES ('chunk:' || new.chunk_index); END;
		CREATE TRIGGER chunk_drop AFTER DELETE ON vwd_document_chunks BEGIN INSERT INTO writes VALUES ('removed'); END;`)
	check(store.copyLibrary(draft, file))
	// The new body has exactly the same revision and length as the old one.
	body = strings.Replace(body, "0000", "0100", 1)
	lib.Documents[0]["content"] = body
	check(store.writeLibrary(draft, lib))
	check(store.copyLibrary(draft, file))
	doc, err := store.readDocument(file, "wave-one")
	check(err)
	if doc["content"] != body {
		t.Fatal("unchanged revision masked a changed chunk")
	}
	db, err := store.open(file, false)
	check(err)
	var writes string
	check(db.QueryRow("SELECT group_concat(event) FROM writes").Scan(&writes))
	check(db.Close())
	if writes != "chunk:0" {
		t.Fatalf("unexpected writes: %s", writes)
	}

	// A missing incoming chunk must not be silently supplied by the old target.
	exec(draft, "DELETE FROM vwd_document_chunks WHERE chunk_index=1; DELETE FROM vwd_parameters")
	if err := store.copyLibrary(draft, file); err == nil {
		t.Fatal("damaged draft accepted")
	}
	saved, err := store.readLibrary(file, false)
	check(err)
	if saved.Documents[0]["content"] != body || !reflect.DeepEqual(saved.Parameters, cloneJSONValue(lib.Parameters, nil)) {
		t.Fatal("partial draft leaked into the saved library")
	}
	lib.Documents[0]["content"] = `{"signal":[]}`
	check(store.writeLibrary(draft, lib))
	exec(draft, "DELETE FROM vwd_parameters")
	check(store.copyLibrary(draft, file))
	db, err = store.open(file, false)
	check(err)
	defer db.Close()
	var remaining int
	check(db.QueryRow("SELECT (SELECT COUNT(*) FROM vwd_document_chunks)+(SELECT COUNT(*) FROM vwd_parameters)").Scan(&remaining))
	if remaining != 0 {
		t.Fatal("stale chunks or parameters left after replacement")
	}
}

func TestIncompleteChunkedDocumentCannotReplaceLibrary(t *testing.T) {
	content := `{"signal":[],"description":` + quotedJSON(strings.Repeat("时\U00020000", documentChunkThreshold/2)) + `}`
	const original = `{"signal":[],"title":"original"}`
	for name, statement := range map[string]string{
		"missing-table": "DROP TABLE vwd_document_chunks",
		"all":           "DELETE FROM vwd_document_chunks",
		"middle":        "DELETE FROM vwd_document_chunks WHERE chunk_index=1",
		"tail":          "DELETE FROM vwd_document_chunks WHERE chunk_index=(SELECT MAX(chunk_index) FROM vwd_document_chunks)",
		"truncated":     "UPDATE vwd_document_chunks SET content_chunk=substr(content_chunk,1,5) WHERE chunk_index=1",
	} {
		t.Run(name, func(t *testing.T) {
			store := newSQLiteStore()
			dir := t.TempDir()
			src, dst := dir+"/from.sqlite", dir+"/to.sqlite"
			if err := store.writeLibrary(src, testLibrary(content)); err != nil {
				t.Fatal(err)
			}
			if err := store.writeLibrary(dst, testLibrary(original)); err != nil {
				t.Fatal(err)
			}
			db, err := store.open(src, false)
			if err != nil {
				t.Fatal(err)
			}
			_, err = db.Exec(statement)
			db.Close()
			if err != nil {
				t.Fatal(err)
			}
			if _, err = store.readDocument(src, "wave-one"); err == nil {
				t.Fatal("incomplete document returned as valid")
			}
			if _, err = store.readLibrary(src, false); err == nil {
				t.Fatal("incomplete bundle returned as valid")
			}
			if err = store.copyLibrary(src, dst); err == nil {
				t.Fatal("incomplete library committed")
			}
			doc, err := store.readDocument(dst, "wave-one")
			if err != nil || doc["content"] != original {
				t.Fatalf("original content lost: %v", err)
			}
		})
	}
}

func TestSaveDraftReplacesDocumentsAndKeepsDiskIdentity(t *testing.T) {
	dir := t.TempDir()
	store := newSQLiteStore()
	file := dir + "/library.sqlite"
	draft := draftLibraryPath(dir, "save", file)
	old := testLibrary(`{"signal":[]}`)
	old.Documents = append(old.Documents, map[string]any{"name": "obsolete", "content": `{"signal":[]}`})
	old.RootDocuments = []any{"wave-one", "obsolete"}
	if err := store.writeLibrary(file, old); err != nil {
		t.Fatal(err)
	}
	if err := store.copyLibraryWithIdentity(file, draft, "working-id"); err != nil {
		t.Fatal(err)
	}
	next := testLibrary(`{"signal":[{"name":"d","wave":"3."}]}`)
	next.LibraryID = "working-id"
	next.Parameters = map[string]any{"revision": 2, "tables": []any{map[string]any{"name": "new"}}}
	next.Documents = append([]map[string]any{{"name": "inserted", "content": `{"signal":[]}`}}, next.Documents...)
	next.RootDocuments = []any{"inserted", "wave-one"}
	if err := store.writeLibrary(draft, next); err != nil {
		t.Fatal(err)
	}
	if err := store.copyLibraryWithIdentity(draft, file, old.LibraryID); err != nil {
		t.Fatal(err)
	}
	got, err := store.readLibrary(file, false)
	if err != nil {
		t.Fatal(err)
	}
	if got.LibraryID != old.LibraryID || !reflect.DeepEqual(got.RootDocuments, next.RootDocuments) ||
		!reflect.DeepEqual(got.Parameters, cloneJSONValue(next.Parameters, nil)) || len(got.Documents) != 2 ||
		got.Documents[0]["name"] != "inserted" || got.Documents[1]["name"] != "wave-one" ||
		got.Documents[1]["content"] != next.Documents[1]["content"] {
		t.Fatal("save did not synchronize the draft or preserve the target ID")
	}
}

func TestNullDocumentExtras(t *testing.T) {
	doc := documentFromRow(documentRow{Name: "test", ExtraJSON: "null"}, false, "{}")
	if doc["name"] != "test" || doc["content"] != "{}" {
		t.Fatal("null metadata must not discard the document")
	}
}

func TestLegacyLibraryReadsAndCopiesWithoutChunkTable(t *testing.T) {
	for _, version := range []int{1, 2} {
		t.Run(fmt.Sprint(version), func(t *testing.T) {
			root := t.TempDir()
			source, target := root+"/old.sqlite", root+"/new.sqlite"
			library := testLibrary(`{"title":"Legacy","signal":[{"name":"data","wave":"2...","data":["old value"]}]}`)
			library.Parameters = map[string]any{"revision": 3, "tables": []any{map[string]any{"id": "old", "name": "Parameters", "rows": []any{map[string]any{"name": "N", "val": "8"}}}}, "directories": []any{}, "presets": []any{}}
			writer := newSQLiteStore()
			if err := writer.writeLibrary(source, library); err != nil {
				t.Fatal(err)
			}
			db, err := writer.open(source, false)
			if err != nil {
				t.Fatal(err)
			}
			if _, err = db.Exec("DROP TABLE vwd_document_chunks; PRAGMA user_version=" + fmt.Sprint(version)); err != nil {
				t.Fatal(err)
			}
			db.Close()
			before, err := os.ReadFile(source)
			if err != nil {
				t.Fatal(err)
			}
			reader := newSQLiteStore()
			if err = reader.copyLibrary(source, target); err != nil {
				t.Fatalf("copy legacy library: %v", err)
			}
			for _, file := range []string{source, target} {
				info, err := reader.getLibraryInfo(file)
				if err != nil || info.DocumentCount != 1 {
					t.Fatalf("legacy index: %#v, %v", info, err)
				}
				loaded, err := reader.readLibrary(file, false)
				if err != nil {
					t.Fatal(err)
				}
				if len(loaded.Documents) != 1 || loaded.Documents[0]["content"] != library.Documents[0]["content"] {
					t.Fatal("legacy waveform content changed")
				}
				if !reflect.DeepEqual(loaded.Parameters, cloneJSONValue(library.Parameters, nil)) {
					t.Fatal("legacy parameters changed")
				}
				document, err := reader.readDocument(file, "wave-one")
				if err != nil || document["content"] != library.Documents[0]["content"] {
					t.Fatalf("legacy document: %#v, %v", document, err)
				}
			}
			after, err := os.ReadFile(source)
			if err != nil {
				t.Fatal(err)
			}
			if sha256.Sum256(before) != sha256.Sum256(after) {
				t.Fatal("opening/copying a legacy library modified its source file")
			}
			if err = reader.copyLibrary(target, source); err != nil {
				t.Fatalf("save back to legacy source: %v", err)
			}
			if _, err = reader.readDocument(source, "wave-one"); err != nil {
				t.Fatalf("read saved legacy document: %v", err)
			}
		})
	}
}

func TestDisplayLibraryRestoresOnlyMissingReferencedDocuments(t *testing.T) {
	root := t.TempDir()
	source, working := root+"/source.sqlite", root+"/working.sqlite"
	store := newSQLiteStore()
	library := testLibrary(`{"title":"Original","signal":[{"name":"clk","wave":"p..."}]}`)
	library.RootDocuments = []any{}
	library.Directories = []any{map[string]any{"id": "group", "label": "Group", "documents": []any{"wave-one", "wave-two"}}}
	library.Documents = append(library.Documents, map[string]any{"name": "wave-two", "content": `{"signal":[{"wave":"01"}]}`})
	if err := store.writeLibrary(source, library); err != nil {
		t.Fatal(err)
	}
	if err := store.copyLibrary(source, working); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(source)
	if err != nil {
		t.Fatal(err)
	}
	current := `{"title":"Unsaved local edit","signal":[]}`
	if _, err = store.updateDocument(working, "wave-one", nil, map[string]any{"content": current}); err != nil {
		t.Fatal(err)
	}
	db, err := store.open(working, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec("DELETE FROM vwd_documents WHERE name='wave-two'"); err != nil {
		t.Fatal(err)
	}
	db.Close()
	instance := &service{store: store}
	loaded, err := instance.readDisplayLibrary(source, working, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(loaded.Documents) != 2 || loaded.Documents[0]["content"] != current || loaded.Documents[1]["content"] != library.Documents[1]["content"] {
		t.Fatal("missing waveform was not restored without losing local edits")
	}
	if !reflect.DeepEqual(loaded.Directories, cloneJSONValue(library.Directories, nil)) {
		t.Fatal("directory assignments changed")
	}
	if _, err = store.patchLibraryState(working, map[string]any{"deletedDocuments": []any{"wave-two"}, "directories": []any{map[string]any{"id": "group", "label": "Group", "documents": []any{"wave-one"}}}}); err != nil {
		t.Fatal(err)
	}
	loaded, err = instance.readDisplayLibrary(source, working, true)
	if err != nil || len(loaded.Documents) != 1 {
		t.Fatalf("intentional deletion was restored: %#v, %v", loaded, err)
	}
	after, err := os.ReadFile(source)
	if err != nil {
		t.Fatal(err)
	}
	if sha256.Sum256(before) != sha256.Sum256(after) {
		t.Fatal("draft recovery changed the original source")
	}
}
