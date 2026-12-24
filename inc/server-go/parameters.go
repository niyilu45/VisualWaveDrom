package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
)

const parameterSchemaSQL = `CREATE TABLE IF NOT EXISTS vwd_parameters (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), content TEXT NOT NULL
);`

const maxParameterSaveBytes = 64 << 20

type parameterRowEdit struct {
	Table   int            `json:"table"`
	TableID string         `json:"tableId"`
	Row     int            `json:"row"`
	RowID   string         `json:"rowId"`
	Fields  map[string]any `json:"fields"`
}

// The editor can normalize legacy row IDs while loading. Never apply edits
// to a different row just because its position matches the current view.
func editParameterRows(catalog map[string]any, edits []parameterRowEdit) bool {
	tables, _ := catalog["tables"].([]any)
	for _, edit := range edits {
		if edit.Table < 0 || edit.Table >= len(tables) || edit.TableID == "" || edit.RowID == "" || len(edit.Fields) == 0 {
			return false
		}
		table, _ := tables[edit.Table].(map[string]any)
		rows, _ := table["rows"].([]any)
		if table["id"] != edit.TableID || edit.Row < 0 || edit.Row >= len(rows) {
			return false
		}
		row, _ := rows[edit.Row].(map[string]any)
		if row["id"] != edit.RowID {
			return false
		}
		for field, value := range edit.Fields {
			if field != "val" && field != "name" && field != "description" {
				return false
			}
			switch value.(type) {
			case string, json.Number, bool, nil:
				row[field] = value
			default:
				return false
			}
		}
	}
	return true
}

func emptyParameters() map[string]any {
	return map[string]any{"revision": 0, "directories": []any{}, "tables": []any{}, "presets": []any{}}
}

// Older catalogs can contain numeric literals in rows and scenario overrides.
// Send those values as editor text before a browser can round them to doubles.
func preserveParameterNumbers(value any) {
	switch node := value.(type) {
	case []any:
		for _, child := range node {
			preserveParameterNumbers(child)
		}
	case map[string]any:
		for key, child := range node {
			if number, ok := child.(json.Number); ok && key == "val" {
				node[key] = number.String()
			} else {
				preserveParameterNumbers(child)
			}
		}
	}
}

func readParameters(db libraryRowReader) (map[string]any, error) {
	var exists int
	err := db.QueryRow("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='vwd_parameters'").Scan(&exists)
	if err != nil || exists == 0 {
		return emptyParameters(), err
	}
	var content string
	err = db.QueryRow("SELECT content FROM vwd_parameters WHERE singleton=1").Scan(&content)
	if errors.Is(err, sql.ErrNoRows) {
		return emptyParameters(), nil
	}
	if err != nil {
		return nil, err
	}
	var value map[string]any
	if err = decodeSingleJSON(strings.NewReader(content), &value); err != nil {
		return nil, err
	}
	// Keep the existing metadata type, including legacy revisions such as 1.0.
	if revision, ok := value["revision"].(json.Number); ok {
		if value["revision"], err = revision.Float64(); err != nil {
			return nil, err
		}
	}
	preserveParameterNumbers(value["tables"])
	return value, nil
}

func writeParameters(tx *libraryTx, parameters map[string]any) error {
	if parameters == nil {
		parameters = emptyParameters()
	}
	content, err := json.Marshal(parameters)
	if err != nil {
		return err
	}
	_, err = tx.Exec("INSERT INTO vwd_parameters(singleton,content) VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET content=excluded.content", string(content))
	return err
}

func (s *service) handleWaveParameters(writer http.ResponseWriter, request *http.Request) {
	path := s.libraryPathByID(request.URL.Query().Get("libraryId"))
	if path == "" || !s.store.isLibraryFile(path) {
		sendJSON(writer, 404, map[string]any{"error": "Wave library not found"})
		return
	}
	if request.Method != http.MethodGet && request.Method != http.MethodPut {
		writer.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	db, err := s.store.open(path, false)
	if err != nil {
		sendJSON(writer, 500, map[string]any{"error": err.Error()})
		return
	}
	defer db.Close()
	if request.Method == http.MethodGet {
		value, readErr := readParameters(db)
		if readErr != nil {
			sendJSON(writer, 500, map[string]any{"error": readErr.Error()})
			return
		}
		sendJSON(writer, 200, value)
		return
	}
	var payload struct {
		ExpectedRevision *int               `json:"expectedRevision"`
		Parameters       map[string]any     `json:"parameters"`
		Edits            []parameterRowEdit `json:"edits"`
		RevisionOnly     bool               `json:"revisionOnly"`
	}
	err = decodeJSONBody(writer, request, maxParameterSaveBytes, &payload)
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		sendJSON(writer, http.StatusRequestEntityTooLarge, map[string]any{"error": "参数目录保存请求超过 64 MiB，请减少本次修改的数据量"})
		return
	}
	hasEdits, hasCatalog := len(payload.Edits) > 0, payload.Parameters != nil
	if err != nil || payload.ExpectedRevision == nil || hasEdits == hasCatalog {
		sendJSON(writer, 400, map[string]any{"error": "Invalid parameter catalog or revision"})
		return
	}
	if hasCatalog {
		for _, key := range []string{"directories", "tables", "presets"} {
			if _, ok := payload.Parameters[key].([]any); !ok {
				sendJSON(writer, 400, map[string]any{"error": "Invalid parameters." + key})
				return
			}
		}
	}
	s.libraryMu.Lock()
	defer s.libraryMu.Unlock()
	if _, err = db.Exec(parameterSchemaSQL); err != nil {
		sendJSON(writer, 500, map[string]any{"error": err.Error()})
		return
	}
	tx, err := db.Begin()
	if err != nil {
		sendJSON(writer, 500, map[string]any{"error": err.Error()})
		return
	}
	defer tx.Rollback()
	previous, err := readParameters(tx)
	if err != nil {
		sendJSON(writer, 500, map[string]any{"error": err.Error()})
		return
	}
	if *payload.ExpectedRevision != intValue(previous["revision"], 0) {
		sendJSON(writer, 409, map[string]any{"error": "参数目录已被其他窗口修改，请重新加载后再修改", "parameters": previous})
		return
	}
	if hasEdits {
		if !editParameterRows(previous, payload.Edits) {
			sendJSON(writer, 422, map[string]any{"error": "参数行标识不一致，需保存完整目录", "requireCatalog": true})
			return
		}
		payload.Parameters = previous
	}
	payload.Parameters["revision"] = *payload.ExpectedRevision + 1
	preserveParameterNumbers(payload.Parameters["tables"])
	if err = writeParameters(tx, payload.Parameters); err == nil {
		_, err = tx.Exec("UPDATE vwd_library SET updated_at=? WHERE singleton=1", isoNow())
	}
	if err == nil {
		err = tx.Commit()
	}
	if err != nil {
		sendJSON(writer, 500, map[string]any{"error": err.Error()})
		return
	}
	if payload.RevisionOnly {
		sendJSON(writer, 200, map[string]any{"revision": payload.Parameters["revision"]})
		return
	}
	sendJSON(writer, 200, payload.Parameters)
}
