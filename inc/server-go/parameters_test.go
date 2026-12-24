package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func TestParameterCatalogRoundTripAndConflict(t *testing.T) {
	configuration := restartTestConfig(t)
	instance, err := newService(configuration)
	if err != nil {
		t.Fatal(err)
	}
	defer instance.cleanupTemporaryFiles()
	working, _ := instance.ensureWorkingLibrary(configuration.configuredLibrary)
	library, err := instance.store.readLibrary(working, false)
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(instance.routes())
	defer server.Close()
	address := server.URL + "/api/wave-parameters?libraryId=" + library.LibraryID
	parameters := map[string]any{
		"revision":    0,
		"directories": []any{map[string]any{"id": "folder", "name": "RF", "parentId": ""}},
		"tables":      []any{map[string]any{"id": "table", "name": "Rates", "parentId": "folder", "rows": []any{map[string]any{"name": "rate", "val": "200", "description": "MHz"}}}},
		"presets":     []any{map[string]any{"id": "preset", "name": "Fast", "tableIds": []any{"table"}}},
	}
	result := requestJSON(t, http.MethodPut, address, map[string]any{"expectedRevision": 0, "parameters": parameters})
	if intValue(result["revision"], 0) != 1 {
		t.Fatal("missing catalog revision")
	}
	stale, _ := json.Marshal(map[string]any{"expectedRevision": 0, "parameters": parameters})
	request, _ := http.NewRequest(http.MethodPut, address, bytes.NewReader(stale))
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != 409 {
		t.Fatalf("stale parameters overwrote catalog: %d", response.StatusCode)
	}
	library.Documents[0]["content"] = `{"title":"Rate {$rate}","parameterTables":["table"],"signal":[{"name":"A","wave":"=.","data":["{$rate}"]}]}`
	// A normal wave save from a stale window must preserve newer parameters.
	requestJSON(t, http.MethodPost, server.URL+"/api/wave-library?libraryId="+library.LibraryID, library)
	loaded := requestJSON(t, http.MethodGet, address, nil)
	if intValue(loaded["revision"], 0) != 1 {
		t.Fatal("wave save replaced parameters")
	}
	if _, err = os.Stat(configuration.configuredLibrary); !os.IsNotExist(err) {
		t.Fatal("parameter edit modified Wave before explicit save")
	}
	if _, err = instance.commitWorkingLibrary(library.LibraryID); err != nil {
		t.Fatal(err)
	}
	formal, err := newSQLiteStore().readLibrary(configuration.configuredLibrary, false)
	if err != nil {
		t.Fatal(err)
	}
	if intValue(formal.Parameters["revision"], 0) != 1 || len(formal.Parameters["tables"].([]any)) != 1 || formal.Documents[0]["content"] != library.Documents[0]["content"] {
		t.Fatal("catalog, order or placeholder text lost on formal save")
	}
	summary, err := instance.store.readLibrary(working, true)
	if err != nil || len(summary.Documents[0]["parameterTables"].([]any)) != 1 {
		t.Fatal("summary lost table bindings", err)
	}
}

func TestNumericParameterValuesSurviveLoadConflictAndSave(t *testing.T) {
	configuration := restartTestConfig(t)
	instance, err := newService(configuration)
	if err != nil {
		t.Fatal(err)
	}
	defer instance.cleanupTemporaryFiles()
	working, err := instance.ensureWorkingLibrary(configuration.configuredLibrary)
	if err != nil {
		t.Fatal(err)
	}
	library, err := instance.store.readLibrary(working, false)
	if err != nil {
		t.Fatal(err)
	}
	const catalog = `{"revision":2.0,"directories":[],"presets":[],"tables":[{"id":"rf","rows":[
		{"id":"r1","name":"max","val":9223372036854775807},
		{"name":"ratio","val":0.123456789012345678901}
	],"scenarios":[{"overrides":{"r1":{"val":-0}}}]}]}`
	db, err := instance.store.open(working, false)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec("INSERT OR REPLACE INTO vwd_parameters(singleton,content) VALUES(1,?)", catalog)
	db.Close()
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(instance.routes())
	defer server.Close()
	url := server.URL + "/api/wave-parameters?libraryId=" + library.LibraryID
	check := func(result map[string]any, revision int) {
		t.Helper()
		table := result["tables"].([]any)[0].(map[string]any)
		rows := table["rows"].([]any)
		overrides := table["scenarios"].([]any)[0].(map[string]any)["overrides"].(map[string]any)
		if intValue(result["revision"], -1) != revision || rows[0].(map[string]any)["val"] != "9223372036854775807" ||
			rows[1].(map[string]any)["val"] != "0.123456789012345678901" || overrides["r1"].(map[string]any)["val"] != "-0" {
			t.Fatalf("numeric parameter lost precision: %#v", result)
		}
	}
	check(requestJSON(t, http.MethodGet, url, nil), 2)
	body := map[string]any{"expectedRevision": 1, "parameters": json.RawMessage(catalog)}
	stale, _ := json.Marshal(body)
	req, _ := http.NewRequest(http.MethodPut, url, bytes.NewReader(stale))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var conflict struct{ Parameters map[string]any }
	if err = json.NewDecoder(resp.Body).Decode(&conflict); err != nil || resp.StatusCode != 409 {
		t.Fatalf("unexpected conflict response: %d %v", resp.StatusCode, err)
	}
	check(conflict.Parameters, 2)
	body["expectedRevision"] = 2
	check(requestJSON(t, http.MethodPut, url, body), 3)
	check(requestJSON(t, http.MethodGet, url, nil), 3)
}

func TestLargeParameterCatalogAndAtomicRowEdits(t *testing.T) {
	config := restartTestConfig(t)
	instance, err := newService(config)
	if err != nil {
		t.Fatal(err)
	}
	defer instance.cleanupTemporaryFiles()
	working, err := instance.ensureWorkingLibrary(config.configuredLibrary)
	if err != nil {
		t.Fatal(err)
	}
	lib, err := instance.store.readLibrary(working, false)
	if err != nil {
		t.Fatal(err)
	}
	url := "/api/wave-parameters?libraryId=" + lib.LibraryID
	save := func(payload map[string]any, expected int) map[string]any {
		t.Helper()
		body, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPut, url, bytes.NewReader(body))
		rec := httptest.NewRecorder()
		instance.handleWaveParameters(rec, req)
		if rec.Code != expected {
			t.Fatalf("save returned %d, expected %d", rec.Code, expected)
		}
		var result map[string]any
		if err = json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		return result
	}
	description := strings.Repeat("长说明", 1<<20)
	table := map[string]any{"id": "tbl", "name": "test", "rows": []any{
		map[string]any{"id": "r0", "name": "gain", "val": "12", "description": description},
		map[string]any{"id": "r1", "name": "ref", "val": "{$gain + 1}"},
	}}
	catalog := emptyParameters()
	catalog["tables"] = []any{table}
	first := save(map[string]any{"parameters": catalog, "expectedRevision": 0, "revisionOnly": true}, 200)
	if len(first) != 1 || intValue(first["revision"], 0) != 1 {
		t.Fatal("full save must acknowledge the new revision without echoing large data")
	}
	edit := parameterRowEdit{TableID: "tbl", RowID: "r0", Fields: map[string]any{"val": "24"}}
	second := parameterRowEdit{TableID: "tbl", Row: 1, RowID: "wrong", Fields: map[string]any{"description": "已更新"}}
	update := func(revision, status int) map[string]any {
		t.Helper()
		return save(map[string]any{"edits": []parameterRowEdit{edit, second}, "expectedRevision": revision, "revisionOnly": true}, status)
	}
	if update(1, 422)["requireCatalog"] != true {
		t.Fatal("wrong row ID was not rejected")
	}
	rows := func(c map[string]any) []any { return c["tables"].([]any)[0].(map[string]any)["rows"].([]any) }
	stale := update(0, 409)["parameters"].(map[string]any)
	if intValue(stale["revision"], 0) != 1 || rows(stale)[0].(map[string]any)["val"] != "12" {
		t.Fatal("a failed batch partially changed the first row")
	}
	second.RowID = "r1"
	if result := update(1, 200); len(result) != 1 || intValue(result["revision"], 0) != 2 {
		t.Fatal("edit did not advance revision exactly once")
	}
	saved, err := instance.store.readLibrary(working, false)
	if err != nil {
		t.Fatal(err)
	}
	got := rows(saved.Parameters)
	a, b := got[0].(map[string]any), got[1].(map[string]any)
	if a["val"] != "24" || a["description"] != description || b["description"] != "已更新" || b["val"] != "{$gain + 1}" {
		t.Fatal("row update changed unrelated content")
	}
}

func TestParameterExtensionReadsLegacyLibraryWithoutWritingSource(t *testing.T) {
	configuration := restartTestConfig(t)
	store := newSQLiteStore()
	library := waveLibrary{Kind: libraryKind, LibraryID: "legacy-parameters", Documents: []map[string]any{{"name": "one", "content": `{"signal":[]}`}}}
	if err := store.writeLibrary(configuration.configuredLibrary, library); err != nil {
		t.Fatal(err)
	}
	db, _ := store.open(configuration.configuredLibrary, false)
	_, err := db.Exec("DROP TABLE vwd_parameters")
	db.Close()
	if err != nil {
		t.Fatal(err)
	}
	before, _ := os.ReadFile(configuration.configuredLibrary)
	instance, err := newService(configuration)
	if err != nil {
		t.Fatal(err)
	}
	defer instance.cleanupTemporaryFiles()
	after, _ := os.ReadFile(configuration.configuredLibrary)
	if !bytes.Equal(before, after) {
		t.Fatal("legacy library was migrated in Wave before explicit save")
	}
	working, _ := instance.ensureWorkingLibrary(configuration.configuredLibrary)
	copy, err := instance.store.readLibrary(working, true)
	if err != nil || len(copy.Parameters["tables"].([]any)) != 0 {
		t.Fatal("legacy catalog default", err)
	}
}
