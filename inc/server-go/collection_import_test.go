package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

func TestCollectionImportRowResponse(t *testing.T) {
	updates := make([]map[string]any, 12)
	for i := range updates {
		updates[i] = map[string]any{
			"signal": fmt.Sprintf("通道\n%d", i),
			"wave":   strings.Repeat("=", 7000),
			"data":   []string{"a\nb", "引号\"\\", "18446744073709551615"},
		}
	}
	for _, tc := range []struct {
		name string
		rows int
		opt  bool
		want string
	}{
		{"old client", 12, false, ""},
		{"small", 2, true, ""},
		{"stream", 12, true, "12"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			payload := map[string]any{"ok": true, "updates": updates[:tc.rows], "note": "first\nsecond"}
			want, _ := json.Marshal(payload)
			req := httptest.NewRequest(http.MethodPost, "/api/import-wave-collection", nil)
			if tc.opt {
				req.Header.Set("X-VWD-Import-Rows", "1")
			}
			rec := httptest.NewRecorder()
			sendCollectionImport(rec, req, payload)
			if rec.Code != http.StatusOK || rec.Header().Get("X-VWD-Import-Rows") != tc.want {
				t.Fatalf("unexpected response: %d %v", rec.Code, rec.Header())
			}
			var decoded map[string]any
			if err := json.Unmarshal(rec.Body.Bytes(), &decoded); err != nil {
				t.Fatal(err)
			}
			if got, _ := json.Marshal(decoded); string(got) != string(want) {
				t.Fatal("response changed metadata or signal data")
			}
			if tc.want != "" {
				lines := strings.Split(strings.TrimSuffix(rec.Body.String(), "\n"), "\n")
				if len(lines) != tc.rows+2 || !strings.HasSuffix(lines[0], `,"updates":[`) || lines[len(lines)-1] != "]}" {
					t.Fatal("incorrect row boundaries")
				}
				for i, line := range lines[1 : len(lines)-1] {
					row, _ := json.Marshal(updates[i])
					if (i > 0) != strings.HasPrefix(line, ",") || strings.TrimPrefix(line, ",") != string(row) {
						t.Fatalf("unexpected row %d", i)
					}
				}
			}
		})
	}
}

func TestTableHeaderAndPreviewPreserveColumns(t *testing.T) {
	rule := effectiveCollectionPresetPath(collectionRuleConfig{ImportMode: "table"}, collectionRuleConfig{})
	match := collectionFileMatch{FileName: "capture.tsv"}
	input := collectionTextPreview{lines: []string{
		"# comment", "\"job\"\t\"jitter\"\t\"adj\"",
		"\t\"jump\"\t\"1+2j\"", "\"0\"\t\"join\"\t\"3-4j\"",
	}}
	_, entry, err := prepareCollectionTextEntry(rule, match, 0, input)
	if err != nil || entry.HeaderRow != 2 || strings.Join(entry.OutputNames, ",") != "job,jitter,adj_I,adj_Q" ||
		len(entry.PreviewRows) != 2 || strings.Join(entry.PreviewRows[0], ",") != ",jump,1+2j" {
		t.Fatalf("header changed cell positions or types: %+v, %v", entry, err)
	}
	if _, _, err := prepareCollectionTextEntry(rule, match, 7, input); err == nil || !strings.Contains(err.Error(), "7") {
		t.Fatalf("requested row fell back to a different row: %v", err)
	}
	for _, header := range []string{"sig\tsig", "\tsig", "sig\t"} {
		input.lines = []string{header, "ignore\tclk", "RUN\tEND", "WAIT\tREADY"}
		if _, _, err := prepareCollectionTextEntry(rule, match, 0, input); err == nil || !strings.Contains(err.Error(), "第 1 行") {
			t.Fatalf("invalid header %q allowed a sample as a name: %v", header, err)
		}
	}
}

func TestExplicitAndRememberedColumnSelection(t *testing.T) {
	columns := []collectionColumnConfig{{Source: "a", Enabled: true, Name: "picked"}}
	for _, explicit := range []bool{true, false} {
		user, remembered := collectionRuleConfig{ImportMode: "table"}, collectionRuleConfig{}
		expected := "picked,b"
		if explicit {
			user.Columns, expected = columns, "picked"
		} else {
			remembered.Columns = columns
		}
		rule := effectiveCollectionPresetPath(user, remembered)
		input := collectionTextPreview{lines: []string{"a,b", "1,2", "3,4"}}
		prepared, entry, err := prepareCollectionTextEntry(rule, collectionFileMatch{FileName: "capture.csv"}, 0, input)
		if err != nil || strings.Join(entry.OutputNames, ",") != expected || len(prepared.Columns) != 2 ||
			prepared.Columns[1].Enabled == explicit || entry.Columns[1].Enabled != prepared.Columns[1].Enabled {
			t.Fatalf("explicit=%t: preview=%v parser=%v error=%v", explicit, entry.Columns, prepared.Columns, err)
		}
	}
}

func TestLateTableHeaderWindow(t *testing.T) {
	for _, row := range []int{256, 301, 70001} {
		file := filepath.Join(t.TempDir(), "sample.csv")
		data := "old,header\r0,1\r" + strings.Repeat("#\r", row-3) + "time,flag\r0,yes\r1,no\r"
		if err := os.WriteFile(file, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
		scope := newCollectionReadScope()
		rule := effectiveCollectionPresetPath(collectionRuleConfig{ImportMode: "table", HeaderRow: row}, collectionRuleConfig{})
		match := collectionFileMatch{Path: file, FileName: "sample.csv"}
		_, entry, err := scope.prepare(rule, match, nil)
		if err != nil || entry.HeaderRow != row || strings.Join(entry.OutputNames, ",") != "time,flag" ||
			len(entry.PreviewRows) != 2 || entry.PreviewRows[1][1] != "no" {
			t.Fatalf("wrong header for row %d: %+v %v", row, entry, err)
		}
		preview, err := scope.text(file, row)
		if err != nil || len(preview.lines) > collectionPreviewLines || len(preview.headerLines) > collectionPreviewLines {
			t.Fatalf("unbounded preview: %d + %d lines, %v", len(preview.lines), len(preview.headerLines), err)
		}
	}
}

func TestComplexHintRequiresNumericLiteral(t *testing.T) {
	for _, value := range []string{"jump", "join", "adj", "check-in", "(label,other)", "[x,y]", "1", ""} {
		if looksComplexLiteral(value) {
			t.Errorf("misinterpreted %q as complex data", value)
		}
	}
	for _, value := range []string{"i", "-j", "2I", "1 - 2j", "-1.25e-3 + 4E+5J", ".1-j", "(1.5, -2.0)", "[.5; .6]"} {
		if !looksComplexLiteral(value) {
			t.Errorf("missed complex data %q", value)
		}
	}
}

func TestCollectionPresetUsePersistsAcrossServiceInstances(t *testing.T) {
	directory := t.TempDir()
	checkRecordCount := func(want int) {
		t.Helper()
		db, err := openOperations(directory)
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		var count int
		if err := db.QueryRow("SELECT count(*) FROM operation_records WHERE key GLOB 'collection-preset-use:*'").Scan(&count); err != nil {
			t.Fatal(err)
		}
		if count != want {
			t.Fatalf("got %d collection records, want %d", count, want)
		}
	}
	call := func(action, library, wave string, state *collectionPresetUse, last bool) struct {
		State  *collectionPresetUse `json:"state"`
		Scoped bool                 `json:"scoped"`
	} {
		t.Helper()
		body, _ := json.Marshal(map[string]any{"action": action, "libraryId": library, "waveId": wave, "state": state, "lastImport": last})
		instance := &service{config: config{tempDir: directory}}
		response := httptest.NewRecorder()
		instance.handleImportCollection(response, httptest.NewRequest(http.MethodPost, "/api/import-wave-collection", strings.NewReader(string(body))))
		var result struct {
			State  *collectionPresetUse `json:"state"`
			Scoped bool                 `json:"scoped"`
		}
		if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &result) != nil {
			t.Fatalf("%s: %d %s", action, response.Code, response.Body.String())
		}
		return result
	}
	if result := call("read-use", "library-a", "wave-a", nil, false); result.State != nil {
		t.Fatal("empty history returned a preset")
	}
	first := &collectionPresetUse{PresetPath: "a.json", PresetText: `{"paths":[]}`, Variables: map[string]string{"run": "2"}}
	second := &collectionPresetUse{PresetPath: "b.json", PresetText: `{"paths":[]}`, Variables: map[string]string{"run": "3"}}
	call("remember-use", "library-a", "wave-a", first, true)
	call("remember-use", "library-a", "wave-b", second, true)
	checkRecordCount(3) // Two scoped records and one fallback reference.
	if result := call("read-use", "library-a", "wave-a", nil, false); !result.Scoped || result.State == nil || result.State.PresetPath != "a.json" || result.State.Variables["run"] != "2" {
		t.Fatalf("first wave's saved config did not survive: %#v", result)
	}
	if result := call("read-use", "library-b", "wave-a", nil, false); result.Scoped || result.State == nil || result.State.PresetPath != "b.json" {
		t.Fatalf("last imported preset was not used as fallback: %#v", result)
	}
	for _, path := range []string{"saved.json", "saved-again.json"} {
		saved := &collectionPresetUse{PresetPath: path, PresetText: `{"paths":[{}]}`}
		call("remember-use", "library-a", "wave-b", saved, false)
		checkRecordCount(4) // One snapshot, even after saving a second time.
		if result := call("read-use", "library-a", "wave-b", nil, false); !result.Scoped || result.State == nil || result.State.PresetPath != path {
			t.Fatalf("wave did not remember its saved preset: %#v", result)
		}
		if result := call("read-use", "library-b", "wave-a", nil, false); result.Scoped || result.State == nil || result.State.PresetPath != "b.json" || result.State.Variables["run"] != "3" {
			t.Fatalf("save replaced the last successful import: %#v", result)
		}
	}
	call("remember-use", "library-a", "wave-a", first, true)
	call("remember-use", "library-a", "wave-b", second, false)
	checkRecordCount(3)
	if result := call("read-use", "library-b", "wave-a", nil, false); result.Scoped || result.State == nil || result.State.PresetPath != "a.json" {
		t.Fatalf("new import did not replace the fallback: %#v", result)
	}
}

func runTestCollectionRegexSearch(
	request collectionRegexSearchRequest,
) (collectionRegexSearchResponse, error) {
	type testRule struct {
		collectionRegexSearchRule
		pattern *regexp.Regexp
	}
	rules := make([]testRule, len(request.Rules))
	groups := make([]collectionRegexMatchGroup, len(request.Rules))
	for index, rule := range request.Rules {
		pattern, err := regexp.Compile(rule.Pattern)
		if err != nil {
			return collectionRegexSearchResponse{}, err
		}
		rules[index] = testRule{collectionRegexSearchRule: rule, pattern: pattern}
		groups[index] = collectionRegexMatchGroup{
			EntryIndex: rule.EntryIndex,
			Paths:      []string{},
		}
	}
	visited := 0
	for _, scanRoot := range request.ScanRoots {
		entries, err := os.ReadDir(scanRoot)
		if err != nil {
			return collectionRegexSearchResponse{}, err
		}
		for _, entry := range entries {
			if entry.Type()&os.ModeSymlink != 0 || entry.IsDir() {
				continue
			}
			path := filepath.Join(scanRoot, entry.Name())
			visited++
			if visited > request.MaxVisitedFiles {
				return collectionRegexSearchResponse{}, fmt.Errorf("too many files")
			}
			for index, rule := range rules {
				if !collectionFileInFolder(rule.SearchPath, path) ||
					!rule.pattern.MatchString(entry.Name()) {
					continue
				}
				if len(groups[index].Paths) >= request.MaxMatchesPerRule {
					return collectionRegexSearchResponse{}, fmt.Errorf("too many matches")
				}
				groups[index].Paths = append(groups[index].Paths, path)
			}
		}
	}
	return collectionRegexSearchResponse{
		VisitedFiles: visited,
		Matches:      groups,
	}, nil
}

func collectionPresetValue(
	variables []any,
	paths ...map[string]any,
) map[string]any {
	pathValues := make([]any, len(paths))
	for index, item := range paths {
		pathValues[index] = item
	}
	return map[string]any{
		"vars":  variables,
		"paths": pathValues,
	}
}

func TestCollectionFormulaPresetCanSearchWithoutAFileRule(t *testing.T) {
	preset, err := normalizeCollectionPreset(map[string]any{
		"paths": []any{map[string]any{
			"usrGen": map[string]any{
				"name": "Derived",
				"formula": map[string]any{
					"cycle05":   "cmath.phase({Source})",
					"libraries": []any{"cmath"},
				},
			},
			"autoGen": map[string]any{},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	formula := preset.Paths[0].Formula
	if preset.Paths[0].ImportMode != "formula" || formula == nil ||
		formula.Cycle0 != "" || formula.Cycle05 != "cmath.phase({Source})" {
		t.Fatalf("formula was not normalized: %#v", preset.Paths[0])
	}
	encoded, err := json.Marshal(preset)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(encoded), `"usrGen":{"name":"Derived","formula"`) ||
		!strings.Contains(string(encoded), `"cycle05"`) ||
		strings.Contains(string(encoded), `"libraries"`) ||
		strings.Contains(string(encoded), `"autoGen":{},"formula"`) {
		t.Fatalf("formula was not persisted: %s", encoded)
	}

	root := t.TempDir()
	result, err := searchCollectionFiles(root, root, preset, map[string]string{}, runTestCollectionRegexSearch)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Ready || result.ResultCount != 1 || len(result.Entries) != 1 ||
		result.Entries[0].Status != "formula" || result.Entries[0].ImportMode != "formula" ||
		len(result.Entries[0].Matches) != 0 {
		t.Fatalf("formula-only search was not ready: %#v", result)
	}
	if err := validateCachedCollectionFiles(result); err != nil {
		t.Fatalf("formula-only cache was rejected: %v", err)
	}
}

func TestCollectionSearchExposesComplexOutputNamesToFormulas(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(
		filepath.Join(root, "iq.txt"),
		[]byte("1+2j\n3+4j\n"),
		0o600,
	); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(
		filepath.Join(root, "table.csv"),
		[]byte("Tick,Feedback,State\n0,\"(5 + 6j)\",1\n1,(7+8j),0\n"),
		0o600,
	); err != nil {
		t.Fatal(err)
	}
	preset, err := normalizeCollectionPreset(map[string]any{
		"paths": []any{
			map[string]any{
				"usrGen": map[string]any{
					"folder": ".", "grepKeys": `^iq\.txt$`, "name": "Input",
				},
				"autoGen": map[string]any{},
			},
			map[string]any{
				"usrGen": map[string]any{
					"folder": ".", "grepKeys": `^table\.csv$`,
				},
				"autoGen": map[string]any{},
			},
			map[string]any{
				"usrGen": map[string]any{
					"name": "Derived",
					"formula": map[string]any{
						"cycle0": "{Input_I} + {Input_Q} + {Feedback_I} + {Feedback_Q}",
					},
				},
				"autoGen": map[string]any{},
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	result, err := searchCollectionFiles(
		root, root, preset, map[string]string{}, runTestCollectionRegexSearch)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Ready || result.ResultCount != 3 || len(result.Entries) != 3 {
		t.Fatalf("unexpected complex search result: %#v", result)
	}
	single := result.Entries[0]
	if !single.ComplexDetected || len(single.OutputNames) != 2 ||
		single.OutputNames[0] != "Input_I" || single.OutputNames[1] != "Input_Q" {
		t.Fatalf("single complex outputs were not exposed: %#v", single)
	}
	table := result.Entries[1]
	if !table.ComplexDetected || len(table.ComplexSources) != 1 ||
		table.ComplexSources[0] != "Feedback" ||
		len(table.OutputNames) != 4 || table.OutputNames[1] != "Feedback_I" ||
		table.OutputNames[2] != "Feedback_Q" {
		t.Fatalf("table complex outputs were not exposed: %#v", table)
	}
}

func TestCollectionFormulaMigratesLegacyCycle0Only(t *testing.T) {
	preset, err := normalizeCollectionPreset(map[string]any{
		"paths": []any{map[string]any{
			"usrGen":  map[string]any{"name": "LegacyDerived"},
			"autoGen": map[string]any{},
			"formula": map[string]any{"cycle0": "numpy.abs({Source})"},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	formula := preset.Paths[0].Formula
	if formula == nil || formula.Cycle0 != "numpy.abs({Source})" || formula.Cycle05 != "" {
		t.Fatalf("legacy cycle0-only formula was not normalized: %#v", preset.Paths[0])
	}
	encoded, err := json.Marshal(preset)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), `"autoGen":{},"formula"`) ||
		!strings.Contains(string(encoded), `"usrGen":{"name":"LegacyDerived","formula"`) {
		t.Fatalf("legacy formula was not migrated into usrGen: %s", encoded)
	}
}

func TestCollectionPresetNormalizesValueTable(t *testing.T) {
	preset, err := normalizeCollectionPreset(map[string]any{
		"paths": []any{map[string]any{
			"usrGen": map[string]any{
				"folder": ".", "grepKeys": `^state\.txt$`, "name": "state",
				"tbl": map[string]any{"0": "idle", "1": "active"},
			},
			"autoGen": map[string]any{},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if preset.Paths[0].Tbl["1"] != "active" ||
		preset.Paths[0].UsrGen.Tbl["0"] != "idle" {
		t.Fatalf("value table was not preserved: %#v", preset.Paths[0])
	}
	alias, err := normalizeCollectionPreset(map[string]any{
		"paths": []any{map[string]any{
			"usrGen":  map[string]any{"folder": ".", "grepKeys": `^alias\.txt$`},
			"autoGen": map[string]any{},
			"tbl":     map[string]any{"1": "alias"},
		}},
	})
	if err != nil || alias.Paths[0].UsrGen.Tbl["1"] != "alias" {
		t.Fatalf("path-level value table alias was not migrated: %#v (%v)", alias, err)
	}

	legacy, err := normalizeCollectionPreset(collectionPresetValue(
		[]any{},
		map[string]any{
			"folder": ".", "grepKeys": `^legacy\.txt$`, "name": "legacy",
			"tbl": map[string]any{"2": "ready"},
		},
	))
	if err != nil || legacy.Paths[0].UsrGen.Tbl["2"] != "ready" {
		t.Fatalf("legacy value table was not migrated: %#v (%v)", legacy, err)
	}

	_, err = normalizeCollectionPreset(map[string]any{
		"paths": []any{map[string]any{
			"usrGen": map[string]any{
				"folder": ".", "grepKeys": `^invalid\.txt$`,
				"tbl": map[string]any{"1": float64(1)},
			},
		}},
	})
	if err == nil || !strings.Contains(err.Error(), "tbl") {
		t.Fatalf("non-string table value returned an unclear error: %v", err)
	}
}

func TestCollectionSearchOnlyExpandsVariablesUsedByEachRegex(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"fixed.txt", "rx0.txt", "rx1.txt", "ch2.txt", "ch3.txt"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("1\n2\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	preset, err := normalizeCollectionPreset(collectionPresetValue([]any{"idx", "ch"},
		map[string]any{"grepKeys": `^rx{idx}\.txt$`, "name": "rx"},
		map[string]any{"grepKeys": `^fixed\.txt$`, "name": "fixed"},
		map[string]any{"grepKeys": `^ch{ch}\.txt$`, "name": "channel"},
	))
	if err != nil {
		t.Fatal(err)
	}
	result, err := searchCollectionFiles(root, root, preset, map[string]string{"idx": "0,1", "ch": "2,3"}, runTestCollectionRegexSearch)
	if err != nil {
		t.Fatal(err)
	}
	expected := []string{"rx_idx0", "rx_idx1", "fixed", "channel_ch2", "channel_ch3"}
	if len(result.Entries) != len(expected) {
		t.Fatalf("expected five search entries, got %d", len(result.Entries))
	}
	for i, entry := range result.Entries {
		if entry.Name != expected[i] || len(entry.Matches) != 1 {
			t.Errorf("entry %d: %q matches=%v; expected %q and one file", i, entry.Name, entry.Matches, expected[i])
		}
	}
	if entry := result.Entries[2]; len(entry.Variables) != 0 || entry.NameSuffix != "" || collectionEntryRuleIndex(entry) != 1 {
		t.Fatalf("fixed file must stay attached to its unexpanded rule: %#v", entry)
	}
}

func TestCollectionSearchSubstitutesVariables(t *testing.T) {
	root := t.TempDir()
	capture := filepath.Join(root, "capture")
	if err := os.MkdirAll(capture, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string]string{
		"ch_A_10.txt": "0\n1\n",
		"noise.txt":   "0\n",
	} {
		if err := os.WriteFile(filepath.Join(capture, name), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	preset, err := normalizeCollectionPreset(collectionPresetValue(
		[]any{"channel", "case"},
		map[string]any{
			"folder":   "capture",
			"grepKeys": `^ch_{channel}_{case}\.txt$`,
			"hasSeq":   false,
			"name":     `{channel}_{case}`,
		},
	))
	if err != nil {
		t.Fatal(err)
	}
	result, err := searchCollectionFiles(root, root, preset, map[string]string{
		"channel": "A",
		"case":    "10",
	}, runTestCollectionRegexSearch)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Ready || result.ResultCount != 1 || len(result.Entries) != 1 {
		t.Fatalf("unexpected search result: %#v", result)
	}
	entry := result.Entries[0]
	if entry.Name != "A_10" || entry.Status != "matched" || len(entry.Matches) != 1 {
		t.Fatalf("unexpected search entry: %#v", entry)
	}
	if entry.Matches[0].FileName != "ch_A_10.txt" {
		t.Fatalf("matched %q", entry.Matches[0].FileName)
	}
}

func TestCollectionPresetExplicitPathLimit(t *testing.T) {
	paths := make([]any, collectionMaxExpandedRules+1)
	for i := range paths {
		paths[i] = map[string]any{"usrGen": map[string]any{
			"grepKeys": fmt.Sprintf("^file%d[.]csv$", i),
		}}
	}
	for _, n := range []int{170, collectionMaxExpandedRules} {
		preset, err := normalizeCollectionPreset(map[string]any{"paths": paths[:n]})
		if err != nil {
			t.Fatalf("%d explicit rules rejected: %v", n, err)
		}
		if len(preset.Paths) != n || preset.Paths[n-1].GrepKeys != fmt.Sprintf("^file%d[.]csv$", n-1) {
			t.Fatalf("%d explicit rules truncated or reordered", n)
		}
	}
	if _, err := normalizeCollectionPreset(map[string]any{"paths": paths}); err == nil {
		t.Fatal("accepted more explicit paths than the expanded search limit")
	}
}

func TestCollectionPresetInfersVariablesFromGrepKeys(t *testing.T) {
	preset, err := normalizeCollectionPreset(map[string]any{
		"paths": []any{
			map[string]any{
				"folder":   ".",
				"grepKeys": `^{channel}_{case}_\d{2}_{slot}\.txt$`,
				"hasSeq":   false,
				"name":     `{channel}_{case}_{slot}`,
			},
			map[string]any{
				"folder":   ".",
				"grepKeys": `^again_{channel}\.txt$`,
				"hasSeq":   false,
				"name":     "again",
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	expected := []string{"channel", "case", "slot"}
	if len(preset.Vars) != len(expected) {
		t.Fatalf("inferred variables = %#v", preset.Vars)
	}
	for index, name := range expected {
		if preset.Vars[index] != name {
			t.Fatalf("inferred variables = %#v", preset.Vars)
		}
	}
}

func TestCollectionPresetPrunesUnusedVariables(t *testing.T) {
	preset, err := normalizeCollectionPreset(map[string]any{
		"vars": []any{"unused", "label", "case"},
		"paths": []any{
			map[string]any{
				"folder":   "capture_{folder}",
				"grepKeys": `^{case}_{generated}\.txt$`,
				"hasSeq":   false,
				"name":     "signal_{label}",
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	expected := []string{"label", "case", "folder", "generated"}
	if len(preset.Vars) != len(expected) {
		t.Fatalf("pruned variables = %#v", preset.Vars)
	}
	for index, name := range expected {
		if preset.Vars[index] != name {
			t.Fatalf("pruned variables = %#v", preset.Vars)
		}
	}
}

func TestCollectionPresetMigratesLegacyAndPersistsAutoGen(t *testing.T) {
	root := t.TempDir()
	preset, err := normalizeCollectionPreset(collectionPresetValue(
		[]any{},
		map[string]any{
			"folder": ".", "grepKeys": `^signal\.txt$`,
			"hasSeq": false, "name": "signal", "tag": " 接收 ",
		},
	))
	if err != nil {
		t.Fatal(err)
	}
	if preset.Paths[0].UsrGen.GrepKeys != `^signal\.txt$` ||
		preset.Paths[0].AutoGen.ImportMode != "single" ||
		preset.Paths[0].AutoGen.HasSeq == nil || *preset.Paths[0].AutoGen.HasSeq {
		t.Fatalf("legacy preset was not migrated: %#v", preset.Paths[0])
	}
	presetPath, err := saveCollectionPreset("migrated.json", root, preset)
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(presetPath)
	if err != nil {
		t.Fatal(err)
	}
	var raw map[string]any
	if err = json.Unmarshal(data, &raw); err != nil {
		t.Fatal(err)
	}
	paths, _ := raw["paths"].([]any)
	path, _ := paths[0].(map[string]any)
	if raw["InnerType"] != collectionPresetInnerType {
		t.Fatalf("saved preset did not include InnerType: %s", data)
	}
	if path["usrGen"] == nil || path["autoGen"] == nil || path["folder"] != nil {
		t.Fatalf("saved preset did not use usrGen/autoGen: %s", data)
	}
	reloaded, _, err := loadCollectionPreset(presetPath, root)
	if err != nil || reloaded.Paths[0].UsrGen.Tag != "接收" {
		t.Fatalf("signal tag not preserved: %s, %v", data, err)
	}
}

func TestCollectionPresetDiscoveryRecognizesHandwrittenPresets(t *testing.T) {
	root := t.TempDir()
	nested := filepath.Join(root, "nested", "group")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	preset, err := normalizeCollectionPreset(collectionPresetValue(
		[]any{},
		map[string]any{"folder": ".", "grepKeys": `^signal\.txt$`, "name": "signal"},
	))
	if err != nil {
		t.Fatal(err)
	}
	validPath, err := saveCollectionPreset(filepath.Join(nested, "valid.json"), root, preset)
	if err != nil {
		t.Fatal(err)
	}
	manualData, err := json.Marshal(collectionPresetValue(
		[]any{},
		map[string]any{"folder": ".", "grepKeys": `^manual\.txt$`, "name": "manual"},
	))
	if err != nil {
		t.Fatal(err)
	}
	manualPath := filepath.Join(root, "manual.json")
	if err = os.WriteFile(manualPath, manualData, 0o600); err != nil {
		t.Fatal(err)
	}
	handwritten := `{"paths":[{"usrGen":{"folder":".","grepKeys":"^signal.*","name":"signal"}}]}`
	for name, contents := range map[string]string{
		"handwritten.json": handwritten,
		"bom.JSON":         "\ufeff" + `{"InnerType":"VisualWaveDrom.BatchWaveImportPreset","paths":[{"usrGen":{"grepKeys":"^signal.*"}}]}`,
		"wrong.json":       strings.Replace(handwritten, `{"paths"`, `{"InnerType":"AnotherTool","paths"`, 1),
		"unrelated.json":   `{"paths":[{"folder":".","name":"export"}]}`,
		"empty.json":       `{"paths":[]}`,
	} {
		if err = os.WriteFile(filepath.Join(root, name), []byte(contents), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	discovered, err := discoverCollectionPresets(root, root)
	if err != nil {
		t.Fatal(err)
	}
	if discovered.ResultCount != 4 || len(discovered.Entries) != 4 {
		t.Fatalf("unexpected discovered presets: %#v", discovered)
	}
	if !samePath(discovered.SearchPath, root) {
		t.Fatalf("discovery must report its resolved search root: %q", discovered.SearchPath)
	}
	wantRelative := filepath.ToSlash(filepath.Join("nested", "group", "valid.json"))
	for index, want := range []string{"bom.JSON", "handwritten.json", "manual.json", wantRelative} {
		relative := discovered.Entries[index].RelativePath
		if relative != want || filepath.IsAbs(relative) {
			t.Fatalf("discovery returned %q, want %q", relative, want)
		}
		document, _, _, loadErr := loadDiscoveredCollectionPresetDocument(root, relative, root)
		if loadErr != nil || !document.Valid || len(document.Preset.Paths) != 1 {
			t.Fatalf("cannot load discovered preset %q: %#v %v", relative, document, loadErr)
		}
	}
	loaded, loadedPath, relativePath, err := loadDiscoveredCollectionPreset(
		root, wantRelative, root)
	if err != nil {
		t.Fatal(err)
	}
	if !samePath(loadedPath, validPath) || relativePath != wantRelative || len(loaded.Paths) != 1 {
		t.Fatalf("unexpected discovered preset load: %q %q %#v", loadedPath, relativePath, loaded)
	}
	if _, _, _, err = loadDiscoveredCollectionPreset(root, "../manual.json", root); err == nil {
		t.Fatal("expected traversal outside the preset search folder to fail")
	}

	manualPreset, _, err := loadCollectionPreset(manualPath, root)
	if err != nil || len(manualPreset.Paths) != 1 {
		t.Fatalf("manual preset without InnerType should still load: %#v %v", manualPreset, err)
	}
}

func TestCollectionExpandedTablesKeepIndependentHeaders(t *testing.T) {
	root := t.TempDir()
	for name, data := range map[string]string{
		"rx0.csv": "shared,left\n1,10\n2,11\n",
		"rx1.csv": "right,shared,extra\n20,1,0\n21,2,1\n",
	} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(data), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	preset, err := normalizeCollectionPreset(map[string]any{
		"paths": []any{map[string]any{
			"usrGen": map[string]any{"folder": ".", "grepKeys": "^rx{idx}[.]csv$", "importMode": "table"},
			"autoGen": map[string]any{"columns": []any{
				map[string]any{"source": "left", "name": "renamed"},
				map[string]any{"source": "right", "filter": ">=21"},
				map[string]any{"source": "shared", "enabled": false},
			}},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	for pass := 1; pass <= 2; pass++ {
		result, err := searchCollectionFiles(root, root, preset, map[string]string{"idx": "0,1"}, runTestCollectionRegexSearch)
		if err != nil || len(result.Entries) != 2 {
			t.Fatalf("search %d: %v, got %d files", pass, err, len(result.Entries))
		}
		first, second := result.Entries[0].Columns, result.Entries[1].Columns
		if len(first) != 2 || first[0].Enabled || first[1].Name != "renamed" ||
			len(second) != 3 || second[0].Filter != ">=21" || second[1].Enabled || second[2].Name != "extra" {
			t.Fatalf("search %d: wrong columns: %+v / %+v", pass, first, second)
		}
		preset = result.Preset
	}
}

func TestCollectionTableDetectionIncrementallyMergesColumns(t *testing.T) {
	root := t.TempDir()
	sourcePath := filepath.Join(root, "capture.csv")
	if err := os.WriteFile(
		sourcePath,
		[]byte("generated table\na,b\n0,1\n1,2\n"),
		0o600,
	); err != nil {
		t.Fatal(err)
	}
	preset, err := normalizeCollectionPreset(map[string]any{
		"paths": []any{map[string]any{
			"usrGen": map[string]any{
				"folder": ".", "grepKeys": `^capture\.csv$`,
			},
			"autoGen": map[string]any{
				"importMode": "table", "headerRow": 2, "delimiter": "comma",
				"columns": []any{
					map[string]any{"source": "a", "enabled": true, "name": "a"},
					map[string]any{
						"source": "b", "enabled": false, "name": "renamed_b",
						"filter": ">=1&&<=2",
					},
					map[string]any{"source": "removed", "enabled": true, "name": "old"},
				},
			},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	result, err := searchCollectionFiles(
		root, root, preset, map[string]string{}, runTestCollectionRegexSearch)
	if err != nil {
		t.Fatal(err)
	}
	entry := result.Entries[0]
	if entry.ImportMode != "table" || entry.HeaderRow != 2 || len(entry.Columns) != 2 {
		t.Fatalf("unexpected table preview: %#v", entry)
	}
	if entry.Columns[1].Source != "b" || entry.Columns[1].Enabled ||
		entry.Columns[1].Name != "renamed_b" || entry.Columns[1].Filter != ">=1&&<=2" {
		t.Fatalf("existing column settings were not preserved: %#v", entry.Columns)
	}
	if entry.SchemaHash == "" || result.Preset.Paths[0].AutoGen.SchemaHash == "" {
		t.Fatal("detected schema was not persisted into autoGen")
	}
	savedPath, err := saveCollectionPreset("detected.json", root, result.Preset)
	if err != nil {
		t.Fatal(err)
	}
	savedPreset, _, err := loadCollectionPreset(savedPath, root)
	if err != nil {
		t.Fatal(err)
	}
	savedColumns := savedPreset.Paths[0].AutoGen.Columns
	if savedPreset.Paths[0].AutoGen.HeaderRow != 2 || len(savedColumns) != 2 ||
		savedColumns[1].Enabled || savedColumns[1].Name != "renamed_b" ||
		savedColumns[1].Filter != ">=1&&<=2" {
		t.Fatalf("saved autoGen was not restored: %#v", savedPreset.Paths[0].AutoGen)
	}

	if err = os.WriteFile(
		sourcePath,
		[]byte("generated table\nb,c\n3,4\n5,6\n"),
		0o600,
	); err != nil {
		t.Fatal(err)
	}
	result, err = searchCollectionFiles(
		root, root, result.Preset, map[string]string{}, runTestCollectionRegexSearch)
	if err != nil {
		t.Fatal(err)
	}
	columns := result.Entries[0].Columns
	if len(columns) != 2 || columns[0].Source != "b" || columns[0].Enabled ||
		columns[0].Name != "renamed_b" || columns[0].Filter != ">=1&&<=2" ||
		columns[1].Source != "c" ||
		!columns[1].Enabled || columns[1].Name != "c" {
		t.Fatalf("changed table columns were not incrementally merged: %#v", columns)
	}
}

func TestCollectionTableIndexColumnPersistsAndClearsWhenMissing(t *testing.T) {
	root := t.TempDir()
	sourcePath := filepath.Join(root, "capture.csv")
	if err := os.WriteFile(
		sourcePath,
		[]byte("Sample,SigA\n2,10\n4,20\n"),
		0o600,
	); err != nil {
		t.Fatal(err)
	}
	preset, err := normalizeCollectionPreset(map[string]any{
		"paths": []any{map[string]any{
			"usrGen": map[string]any{
				"folder": ".", "grepKeys": `^capture\.csv$`,
			},
			"autoGen": map[string]any{
				"importMode": "table", "headerRow": 1, "delimiter": "comma",
				"indexColumn": "Sample",
				"columns": []any{
					map[string]any{"source": "Sample", "enabled": true, "name": "Sample"},
					map[string]any{"source": "SigA", "enabled": true, "name": "SigA"},
				},
			},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	result, err := searchCollectionFiles(
		root, root, preset, map[string]string{}, runTestCollectionRegexSearch)
	if err != nil {
		t.Fatal(err)
	}
	entry := result.Entries[0]
	if !result.Ready || entry.IndexColumn != "Sample" ||
		len(entry.OutputNames) != 1 || entry.OutputNames[0] != "SigA" ||
		result.Preset.Paths[0].AutoGen.IndexColumn != "Sample" {
		t.Fatalf("selected index column was not preserved: %#v %#v", entry, result.Preset.Paths[0])
	}
	savedPath, err := saveCollectionPreset("indexed.json", root, result.Preset)
	if err != nil {
		t.Fatal(err)
	}
	saved, _, err := loadCollectionPreset(savedPath, root)
	if err != nil {
		t.Fatal(err)
	}
	if saved.Paths[0].AutoGen.IndexColumn != "Sample" {
		t.Fatalf("saved index column = %q, expected Sample", saved.Paths[0].AutoGen.IndexColumn)
	}

	if err = os.WriteFile(sourcePath, []byte("Tick,SigA\n0,30\n1,40\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	result, err = searchCollectionFiles(
		root, root, result.Preset, map[string]string{}, runTestCollectionRegexSearch)
	if err != nil {
		t.Fatal(err)
	}
	if result.Entries[0].IndexColumn != "" ||
		result.Preset.Paths[0].AutoGen.IndexColumn != "" {
		t.Fatalf("missing generated index column was not cleared: %#v", result.Preset.Paths[0])
	}
}

func TestCollectionTablePreviewAppliesColumnFilters(t *testing.T) {
	lines := []string{
		"CurSt,Value",
		"0,zero-a",
		"0,zero-b",
		"0,zero-c",
		"0,zero-d",
		"0,zero-e",
		"1,one",
		"2,two",
		"3,three",
	}
	columns, rows, truncated, err := collectionTablePreview(
		lines,
		1,
		"comma",
		[]string{"CurSt", "Value"},
		[]collectionColumnConfig{
			{Source: "CurSt", Enabled: false, Name: "CurSt", Filter: ">=1&&<=2"},
			{Source: "Value", Enabled: true, Name: "Value"},
		},
	)
	if err != nil {
		t.Fatal(err)
	}
	if truncated || len(columns) != 2 || len(rows) != 2 {
		t.Fatalf("unexpected filtered preview shape: %#v %#v", columns, rows)
	}
	if rows[0][0] != "1" || rows[0][1] != "one" ||
		rows[1][0] != "2" || rows[1][1] != "two" {
		t.Fatalf("preview did not apply CurSt filter: %#v", rows)
	}
}

func TestCollectionPreviewPreservesNumericFilterPrecision(t *testing.T) {
	for _, tc := range []struct {
		filter, value string
		want          bool
	}{
		{"=18446744073709551615", "18446744073709551614", false},
		{"<18446744073709551615", "18446744073709551614", true},
		{"!=1.000000000000000012", "1.000000000000000011", true},
		{">0", "1e-400", true},
		{"<=0", "-1e-400", true},
		{"=1e345", "10e344", true},
		{"=10", "010", true},
		{">=1&&<=2", "1.00", true},
		{"=ready", "ready", true},
	} {
		groups, err := compileCollectionPreviewFilter(tc.filter, "data")
		if err != nil {
			t.Fatal(err)
		}
		if got := collectionPreviewFilterMatches(tc.value, groups); got != tc.want {
			t.Errorf("%q with filter %q: got %v, want %v", tc.value, tc.filter, got, tc.want)
		}
	}
}

func TestCollectionCSVRedetectsStaleSingleModeAndBuildsPreview(t *testing.T) {
	root := t.TempDir()
	sourcePath := filepath.Join(root, "SeqMany.csv")
	content := "\n\n\nSigA,SigB,CurSt\n" +
		"0.128411,0.933530,0\n" +
		"0.933530,0.933530,0\n" +
		"1.678996,0.933530,0\n" +
		"1.134207,1.604885,1\n" +
		"1.107732,1.604885,1\n" +
		"1.503390,1.604885,1\n"
	if err := os.WriteFile(sourcePath, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	preset, err := normalizeCollectionPreset(map[string]any{
		"vars": []any{},
		"paths": []any{map[string]any{
			"usrGen": map[string]any{
				"folder": ".", "grepKeys": "SeqMany.*",
			},
			"autoGen": map[string]any{
				"importMode": "single", "delimiter": "comma",
				"parser": "parse_single_column", "hasSeq": false,
			},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	result, err := searchCollectionFiles(
		root, root, preset, map[string]string{}, runTestCollectionRegexSearch)
	if err != nil {
		t.Fatal(err)
	}
	entry := result.Entries[0]
	if !result.Ready || entry.ImportMode != "table" || entry.HeaderRow != 4 ||
		len(entry.Columns) != 3 || len(entry.PreviewColumns) != 3 ||
		len(entry.PreviewRows) != collectionPreviewRowLimit {
		t.Fatalf("CSV was not redetected as a previewable table: %#v", entry)
	}
	if entry.PreviewColumns[0] != "SigA" || entry.PreviewRows[0][0] != "0.128411" ||
		entry.PreviewRows[0][2] != "0" {
		t.Fatalf("unexpected CSV preview: %#v %#v", entry.PreviewColumns, entry.PreviewRows)
	}
	if result.Preset.Paths[0].AutoGen.ImportMode != "table" ||
		result.Preset.Paths[0].AutoGen.Parser != "parse_table_data" {
		t.Fatalf("table autoGen was not refreshed: %#v", result.Preset.Paths[0].AutoGen)
	}
}

func TestCollectionSearchSignatureIgnoresAutoGenEdits(t *testing.T) {
	preset, err := normalizeCollectionPreset(map[string]any{
		"paths": []any{map[string]any{
			"usrGen": map[string]any{
				"folder": ".", "grepKeys": `^capture\.csv$`,
			},
			"autoGen": map[string]any{},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	before := collectionSearchSignature("root", preset, map[string]string{})
	preset.Paths[0].AutoGen = collectionRuleConfig{
		ImportMode: "table", HeaderRow: 2, Delimiter: "comma",
		Columns: []collectionColumnConfig{{Source: "a", Enabled: false, Name: "renamed"}},
	}
	preset.Paths[0] = effectiveCollectionPresetPath(
		preset.Paths[0].UsrGen, preset.Paths[0].AutoGen)
	after := collectionSearchSignature("root", preset, map[string]string{})
	if before != after {
		t.Fatal("autoGen edits invalidated the cached file search")
	}
}

func TestCollectionSearchSignatureIgnoresHasSeqParsingEdit(t *testing.T) {
	withoutSequence := false
	withSequence := true
	preset := collectionPreset{
		Vars: []string{},
		Paths: []collectionPresetPath{effectiveCollectionPresetPath(
			collectionRuleConfig{
				Folder: ".", GrepKeys: `^signal\.txt$`, Name: "signal",
				ImportMode: "single", HasSeq: &withoutSequence,
			},
			collectionRuleConfig{},
		)},
	}
	before := collectionSearchSignature("root", preset, map[string]string{})
	rule := preset.Paths[0]
	rule.UsrGen.HasSeq = &withSequence
	rule.AutoGen.HasSeq = &withSequence
	preset.Paths[0] = effectiveCollectionPresetPath(rule.UsrGen, rule.AutoGen)
	after := collectionSearchSignature("root", preset, map[string]string{})
	if before != after {
		t.Fatal("hasSeq parsing edit invalidated unchanged file matches")
	}
}

func TestCollectionSingleFilePreviewTracksHasSeqToggle(t *testing.T) {
	root := t.TempDir()
	sourcePath := filepath.Join(root, "signal.txt")
	content := "seq value\n0 10\n2 20\n"
	if err := os.WriteFile(sourcePath, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	preset, err := normalizeCollectionPreset(map[string]any{
		"vars": []any{},
		"paths": []any{map[string]any{
			"usrGen": map[string]any{
				"folder": ".", "grepKeys": `^signal\.txt$`, "name": "signal",
				"importMode": "single", "hasSeq": false,
			},
			"autoGen": map[string]any{},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	result, err := searchCollectionFiles(
		root, root, preset, map[string]string{}, runTestCollectionRegexSearch)
	if err != nil {
		t.Fatal(err)
	}
	instance := &service{
		config:                 config{rootDir: root},
		collectionSearchCache:  make(map[string]collectionSearchCacheEntry),
		collectionPreviewCache: make(map[string]collectionSinglePreviewIndex),
	}
	result = instance.rememberCollectionSearch(result)

	toggled := result.Preset
	toggled.Paths = append([]collectionPresetPath{}, result.Preset.Paths...)
	rule := toggled.Paths[0]
	withSequence := true
	rule.UsrGen.HasSeq = &withSequence
	rule.AutoGen.HasSeq = &withSequence
	toggled.Paths[0] = effectiveCollectionPresetPath(rule.UsrGen, rule.AutoGen)

	preview, err := instance.previewCollectionSingleFile(
		root, toggled, map[string]string{}, result.SearchToken, 0, 1, 3)
	if err != nil {
		t.Fatal(err)
	}
	lines, ok := preview["lines"].([]collectionSinglePreviewLine)
	if !ok || len(lines) != 3 || lines[0].Text != "value" ||
		lines[1].Text != "10" || lines[2].Text != "20" {
		t.Fatalf("hasSeq preview did not hide the sequence column: %#v", preview["lines"])
	}
	if hidden, _ := preview["sequenceColumnHidden"].(bool); !hidden {
		t.Fatalf("hasSeq preview was not marked as sequence-column hidden: %#v", preview)
	}
	rawPreview, err := instance.previewCollectionSingleFile(
		root, result.Preset, map[string]string{}, result.SearchToken, 0, 1, 3)
	if err != nil {
		t.Fatal(err)
	}
	rawLines, ok := rawPreview["lines"].([]collectionSinglePreviewLine)
	if !ok || len(rawLines) != 3 || rawLines[0].Text != "seq value" ||
		rawLines[1].Text != "0 10" || rawLines[2].Text != "2 20" {
		t.Fatalf("automatic-index preview did not keep the full file: %#v", rawPreview["lines"])
	}
	if hidden, _ := rawPreview["sequenceColumnHidden"].(bool); hidden {
		t.Fatalf("automatic-index preview unexpectedly hid the first column: %#v", rawPreview)
	}
	_, prepared, err := prepareCollectionEntry(
		toggled.Paths[0], result.Entries[0].Matches[0], 0)
	if err != nil {
		t.Fatal(err)
	}
	if !prepared.HasSeq || prepared.Parser != "parse_index_data" {
		t.Fatalf("hasSeq parser was not refreshed: %#v", prepared)
	}
}

func TestCollectionSingleFilePreviewHidesQuotedCSVSequenceColumn(t *testing.T) {
	lines := []collectionSinglePreviewLine{
		{Number: 1, Text: `0,"value,with,commas",tail`},
		{Number: 2, Text: "# preview comment"},
	}
	result := collectionSinglePreviewWithoutSequenceColumn(lines, "comma", "signal.csv")
	if result[0].Text != `"value,with,commas",tail` {
		t.Fatalf("quoted CSV preview was corrupted: %q", result[0].Text)
	}
	if result[1].Text != lines[1].Text {
		t.Fatalf("preview comments should remain unchanged: %q", result[1].Text)
	}
}

func TestCollectionRedetectsSequenceFromStaleGeneratedSettings(t *testing.T) {
	file := filepath.Join(t.TempDir(), "indexed.txt")
	if err := os.WriteFile(file, []byte("8000000 10\n8000001 11\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	withoutSequence := false
	generated := collectionRuleConfig{ImportMode: "single", HasSeq: &withoutSequence, Parser: "parse_single_column"}
	match := collectionFileMatch{Path: file, FileName: "indexed.txt"}
	user := collectionRuleConfig{Name: "signal"}
	_, entry, err := prepareCollectionEntry(effectiveCollectionPresetPath(user, generated), match, 0)
	if err != nil || !entry.HasSeq || entry.Parser != "parse_index_data" {
		t.Fatalf("stale autoGen blocked detection: %#v, %v", entry, err)
	}
	user.HasSeq = &withoutSequence
	_, entry, err = prepareCollectionEntry(effectiveCollectionPresetPath(user, generated), match, 0)
	if err != nil || entry.HasSeq || entry.Parser != "parse_single_column" {
		t.Fatalf("explicit user choice was not preserved: %#v, %v", entry, err)
	}
}

func TestCollectionSingleColumnAutoGenCanBeSearchedAgain(t *testing.T) {
	root := t.TempDir()
	sourcePath := filepath.Join(root, "SeqConvOutC.txt")
	if err := os.WriteFile(sourcePath, []byte("0.128411\n0.933530\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	preset, err := normalizeCollectionPreset(map[string]any{
		"vars": []any{},
		"paths": []any{map[string]any{
			"usrGen": map[string]any{
				"folder": ".", "grepKeys": "SeqConvOutC.*", "name": "SeqConvOutC",
			},
			"autoGen": map[string]any{},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	first, err := searchCollectionFiles(
		root, root, preset, map[string]string{}, runTestCollectionRegexSearch)
	if err != nil {
		t.Fatal(err)
	}
	if !first.Ready || first.ResultCount != 1 ||
		first.Preset.Paths[0].AutoGen.Delimiter != "single" {
		t.Fatalf("unexpected first search result: %#v", first)
	}

	encoded, err := json.Marshal(first.Preset)
	if err != nil {
		t.Fatal(err)
	}
	var generatedValue map[string]any
	if err = json.Unmarshal(encoded, &generatedValue); err != nil {
		t.Fatal(err)
	}
	generatedPreset, err := normalizeCollectionPreset(generatedValue)
	if err != nil {
		t.Fatalf("generated single-column preset could not be parsed again: %v", err)
	}
	second, err := searchCollectionFiles(
		root, root, generatedPreset, map[string]string{}, runTestCollectionRegexSearch)
	if err != nil {
		t.Fatal(err)
	}
	if !second.Ready || second.ResultCount != 1 ||
		len(second.Entries) != 1 || second.Entries[0].Status != "matched" {
		t.Fatalf("second search lost the original match: %#v", second)
	}
}

func TestCollectionAutoGenDelimiterCompatibility(t *testing.T) {
	for _, delimiter := range []string{"single", "unknown", "Comma"} {
		preset, err := normalizeCollectionPreset(map[string]any{
			"paths": []any{map[string]any{
				"usrGen": map[string]any{
					"folder": ".", "grepKeys": "signal.*",
				},
				"autoGen": map[string]any{"delimiter": delimiter},
			}},
		})
		if err != nil {
			t.Fatalf("generated delimiter %q was rejected: %v", delimiter, err)
		}
		if preset.Paths[0].AutoGen.Delimiter != strings.ToLower(delimiter) {
			t.Fatalf("generated delimiter %q was not normalized: %#v", delimiter, preset.Paths[0])
		}
	}

	preset, err := normalizeCollectionPreset(map[string]any{
		"paths": []any{map[string]any{
			"usrGen": map[string]any{
				"folder": ".", "grepKeys": "signal.*",
			},
			"autoGen": map[string]any{"delimiter": "legacy-generated-value"},
		}},
	})
	if err != nil || preset.Paths[0].AutoGen.Delimiter != "" {
		t.Fatalf("unknown generated delimiter was not migrated: %#v %v", preset, err)
	}

	_, err = normalizeCollectionPreset(map[string]any{
		"paths": []any{map[string]any{
			"usrGen": map[string]any{
				"folder": ".", "grepKeys": "signal.*",
				"delimiter": "user-unsupported-value",
			},
			"autoGen": map[string]any{},
		}},
	})
	if err == nil || !strings.Contains(err.Error(), "user-unsupported-value") {
		t.Fatalf("unsupported user delimiter did not produce a useful error: %v", err)
	}
}

func TestCollectionVariablesDefaultMissingAndBlankValuesToZero(t *testing.T) {
	preset := collectionPreset{Vars: []string{"channel", "case", "slot"}}
	values, err := normalizeCollectionVariables(map[string]any{
		"channel": "A",
		"case":    " ",
	}, preset)
	if err != nil {
		t.Fatal(err)
	}
	if values["channel"] != "A" || values["case"] != "0" || values["slot"] != "0" {
		t.Fatalf("normalized variables = %#v", values)
	}
	pattern, err := expandCollectionTemplate(
		`f"^\d{{2}}_{case}_{slot}$"`,
		preset,
		values,
		true,
	)
	if err != nil {
		t.Fatal(err)
	}
	if pattern != `^\d{2}_0_0$` {
		t.Fatalf("expanded Python f-string = %q", pattern)
	}
}

func TestCollectionSearchDefaultsToFirstSortedMatch(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"ch_A_10.txt", "ch_A_11.txt"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("0\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	preset, err := normalizeCollectionPreset(collectionPresetValue(
		[]any{"channel"},
		map[string]any{
			"folder":   ".",
			"grepKeys": `^ch_${channel}_.*\.txt$`,
			"hasSeq":   false,
			"name":     "${channel}_signal",
		},
	))
	if err != nil {
		t.Fatal(err)
	}
	result, err := searchCollectionFiles(
		root, root, preset, map[string]string{"channel": "A"},
		runTestCollectionRegexSearch,
	)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Ready || result.ResultCount != 1 || len(result.Entries) != 1 ||
		result.Entries[0].Status != "multiple" ||
		len(result.Entries[0].Matches) != 2 {
		t.Fatalf("multiple matches should remain importable: %#v", result)
	}
	if result.Entries[0].Matches[0].FileName != "ch_A_10.txt" {
		t.Fatalf("first sorted match = %q", result.Entries[0].Matches[0].FileName)
	}
	if err := validateCachedCollectionFiles(result); err != nil {
		t.Fatalf("multiple-match result should remain valid in the search cache: %v", err)
	}
}

func TestCollectionSearchAllowsMissingRulesWhenAnotherRuleMatches(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(
		filepath.Join(root, "found.txt"),
		[]byte("0\n"),
		0o600,
	); err != nil {
		t.Fatal(err)
	}
	preset, err := normalizeCollectionPreset(collectionPresetValue(
		[]any{},
		map[string]any{
			"folder": ".", "grepKeys": `^missing\.txt$`,
			"hasSeq": false, "name": "missing",
		},
		map[string]any{
			"folder": ".", "grepKeys": `^found\.txt$`,
			"hasSeq": false, "name": "found",
		},
		map[string]any{
			"folder": "not-there", "grepKeys": `^ignored\.txt$`,
			"hasSeq": false, "name": "missing_folder",
		},
	))
	if err != nil {
		t.Fatal(err)
	}
	result, err := searchCollectionFiles(
		root, root, preset, map[string]string{}, runTestCollectionRegexSearch)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Ready || result.ResultCount != 1 ||
		len(result.Entries) != 3 ||
		result.Entries[0].Status != "missing" ||
		result.Entries[1].Status != "matched" ||
		result.Entries[2].Status != "folder-missing" {
		t.Fatalf("missing rules blocked a matched subset: %#v", result)
	}
	if err = validateCachedCollectionFiles(result); err != nil {
		t.Fatalf("matched subset should remain importable: %v", err)
	}
}

func TestCollectionVariableValuesAreRegexEscaped(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"sig_A+B.txt", "sig_AAB.txt"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("0\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	preset, err := normalizeCollectionPreset(collectionPresetValue(
		[]any{"id"},
		map[string]any{
			"folder":   ".",
			"grepKeys": `^sig_{id}\.txt$`,
			"hasSeq":   false,
			"name":     `{id}`,
		},
	))
	if err != nil {
		t.Fatal(err)
	}
	result, err := searchCollectionFiles(
		root, root, preset, map[string]string{"id": "A+B"},
		runTestCollectionRegexSearch,
	)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Ready || result.Entries[0].Matches[0].FileName != "sig_A+B.txt" {
		t.Fatalf("variable value was treated as regex syntax: %#v", result)
	}
}

func TestCollectionSearchUsesPythonReSyntax(t *testing.T) {
	workingDirectory, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	manager := newImportManager(filepath.Dir(filepath.Dir(workingDirectory)))
	if python := manager.pythonRuntime(); !python.Available {
		t.Skip("Python runtime is not available")
	}
	root := t.TempDir()
	for _, name := range []string{"capture_AB_AB.txt", "capture_AB_CD.txt"} {
		if err = os.WriteFile(filepath.Join(root, name), []byte("0\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	preset, err := normalizeCollectionPreset(collectionPresetValue(
		[]any{},
		map[string]any{
			"folder":   ".",
			"grepKeys": `(?<=^capture_)(?P<word>[A-Z]+)_(?P=word)\.txt$`,
			"hasSeq":   false,
			"name":     "python_re_signal",
		},
	))
	if err != nil {
		t.Fatal(err)
	}
	result, err := searchCollectionFiles(
		root,
		root,
		preset,
		map[string]string{},
		manager.runCollectionRegexSearch,
	)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Ready || len(result.Entries) != 1 ||
		len(result.Entries[0].Matches) != 1 ||
		result.Entries[0].Matches[0].FileName != "capture_AB_AB.txt" {
		t.Fatalf("Python re syntax did not match as expected: %#v", result)
	}
}

func TestCollectionPythonSearchDoesNotEnterSubdirectories(t *testing.T) {
	workingDirectory, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	manager := newImportManager(filepath.Dir(filepath.Dir(workingDirectory)))
	if python := manager.pythonRuntime(); !python.Available {
		t.Skip("Python runtime is not available")
	}
	root := t.TempDir()
	nested := filepath.Join(root, "nested")
	if err = os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(
		filepath.Join(nested, "nested-only.txt"),
		[]byte("1\n"),
		0o600,
	); err != nil {
		t.Fatal(err)
	}
	preset, err := normalizeCollectionPreset(collectionPresetValue(
		[]any{},
		map[string]any{
			"folder": ".", "grepKeys": `^nested-only\.txt$`,
			"hasSeq": false, "name": "nested_only",
		},
	))
	if err != nil {
		t.Fatal(err)
	}
	result, err := searchCollectionFiles(
		root,
		root,
		preset,
		map[string]string{},
		manager.runCollectionRegexSearch,
	)
	if err != nil {
		t.Fatal(err)
	}
	if result.Ready || result.ResultCount != 0 ||
		len(result.Entries) != 1 || result.Entries[0].Status != "missing" {
		t.Fatalf("Python search entered a subdirectory: %#v", result)
	}
}

func TestCollectionPresetSaveAndLoad(t *testing.T) {
	root := t.TempDir()
	preset, err := normalizeCollectionPreset(collectionPresetValue(
		[]any{"case"},
		map[string]any{
			"folder":   "data",
			"grepKeys": `^${case}\.txt$`,
			"hasSeq":   true,
			"name":     "signal_${case}",
		},
	))
	if err != nil {
		t.Fatal(err)
	}
	presetPath, err := saveCollectionPreset("collection.json", root, preset)
	if err != nil {
		t.Fatal(err)
	}
	loaded, loadedPath, err := loadCollectionPreset(presetPath, root)
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Clean(loadedPath) != filepath.Clean(presetPath) ||
		len(loaded.Vars) != 1 || len(loaded.Paths) != 1 ||
		loaded.Paths[0].Name != "signal_${case}" {
		t.Fatalf("unexpected loaded preset: %#v (%s)", loaded, loadedPath)
	}
	raw, err := os.ReadFile(presetPath)
	if err != nil {
		t.Fatal(err)
	}
	var ordered map[string]json.RawMessage
	if err = json.Unmarshal(raw, &ordered); err != nil {
		t.Fatal(err)
	}
	if _, ok := ordered["vars"]; !ok {
		t.Fatal("saved preset is missing vars")
	}
	if _, ok := ordered["paths"]; !ok {
		t.Fatal("saved preset is missing paths")
	}
}

func TestCollectionPresetDocumentLoadsInvalidJSON(t *testing.T) {
	root := t.TempDir()
	presetText := "{\n  \"vars\": [],\n  \"paths\": [}\n"
	presetPath := filepath.Join(root, "invalid.json")
	if err := os.WriteFile(presetPath, []byte(presetText), 0o600); err != nil {
		t.Fatal(err)
	}

	document, loadedPath, err := loadCollectionPresetDocument(presetPath, root)
	if err != nil {
		t.Fatal(err)
	}
	if document.Valid || document.Text != presetText || document.PresetError == "" {
		t.Fatalf("invalid preset was not returned as editable text: %#v", document)
	}
	if document.ErrorLine != 3 || document.ErrorColumn < 1 {
		t.Fatalf("unexpected JSON error location: line %d column %d", document.ErrorLine, document.ErrorColumn)
	}
	if !samePath(loadedPath, presetPath) {
		t.Fatalf("unexpected loaded path: %q", loadedPath)
	}
	if _, _, err = loadCollectionPreset(presetPath, root); err == nil {
		t.Fatal("strict preset loading should still reject invalid JSON")
	}
}

func TestCollectionSearchScansSharedFolderOnce(t *testing.T) {
	root := t.TempDir()
	for name, content := range map[string]string{
		"first.txt":   "0\n",
		"second.txt":  "1\n",
		"ignored.log": "2\n",
	} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	preset, err := normalizeCollectionPreset(collectionPresetValue(
		[]any{},
		map[string]any{
			"folder": ".", "grepKeys": `^first\.txt$`,
			"hasSeq": false, "name": "first",
		},
		map[string]any{
			"folder": ".", "grepKeys": `^second\.txt$`,
			"hasSeq": false, "name": "second",
		},
	))
	if err != nil {
		t.Fatal(err)
	}
	result, err := searchCollectionFiles(
		root, root, preset, map[string]string{}, runTestCollectionRegexSearch)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Ready || result.ResultCount != 2 {
		t.Fatalf("unexpected result: %#v", result)
	}
	if result.ScanCount != 1 {
		t.Fatalf("shared folder was scanned %d times", result.ScanCount)
	}
	if result.VisitedFiles != 3 {
		t.Fatalf("visited %d files, want 3", result.VisitedFiles)
	}
}

func TestCollectionSearchScansNestedFoldersSeparately(t *testing.T) {
	root := t.TempDir()
	nested := filepath.Join(root, "nested")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	for path, content := range map[string]string{
		filepath.Join(root, "root.txt"):     "0\n",
		filepath.Join(nested, "nested.txt"): "1\n",
	} {
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	preset, err := normalizeCollectionPreset(collectionPresetValue(
		[]any{},
		map[string]any{
			"folder": ".", "grepKeys": `^root\.txt$`,
			"hasSeq": false, "name": "root",
		},
		map[string]any{
			"folder": "nested", "grepKeys": `^nested\.txt$`,
			"hasSeq": false, "name": "nested",
		},
	))
	if err != nil {
		t.Fatal(err)
	}
	result, err := searchCollectionFiles(
		root, root, preset, map[string]string{}, runTestCollectionRegexSearch)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Ready || result.ScanCount != 2 || result.VisitedFiles != 2 {
		t.Fatalf("nested folders were not scanned separately: %#v", result)
	}
}

func TestCollectionSearchDoesNotEnterSubdirectories(t *testing.T) {
	root := t.TempDir()
	nested := filepath.Join(root, "nested")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(
		filepath.Join(nested, "nested-only.txt"),
		[]byte("1\n"),
		0o600,
	); err != nil {
		t.Fatal(err)
	}
	preset, err := normalizeCollectionPreset(collectionPresetValue(
		[]any{},
		map[string]any{
			"folder": ".", "grepKeys": `^nested-only\.txt$`,
			"hasSeq": false, "name": "root_search",
		},
	))
	if err != nil {
		t.Fatal(err)
	}
	result, err := searchCollectionFiles(
		root, root, preset, map[string]string{}, runTestCollectionRegexSearch)
	if err != nil {
		t.Fatal(err)
	}
	if result.Ready || result.ResultCount != 0 ||
		len(result.Entries) != 1 || result.Entries[0].Status != "missing" {
		t.Fatalf("root folder search entered a subdirectory: %#v", result)
	}
}

func TestCollectionSearchCacheValidatesMatchedFile(t *testing.T) {
	root := t.TempDir()
	sourcePath := filepath.Join(root, "signal.txt")
	if err := os.WriteFile(sourcePath, []byte("0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	preset, err := normalizeCollectionPreset(collectionPresetValue(
		[]any{},
		map[string]any{
			"folder": ".", "grepKeys": `^signal\.txt$`,
			"hasSeq": false, "name": "signal",
		},
	))
	if err != nil {
		t.Fatal(err)
	}
	result, err := searchCollectionFiles(
		root, root, preset, map[string]string{}, runTestCollectionRegexSearch)
	if err != nil {
		t.Fatal(err)
	}
	instance := &service{
		config:                config{rootDir: root},
		collectionSearchCache: make(map[string]collectionSearchCacheEntry),
	}
	result = instance.rememberCollectionSearch(result)
	cached, err := instance.cachedCollectionSearch(
		result.SearchToken, root, preset, map[string]string{})
	if err != nil || cached.ResultCount != 1 {
		t.Fatalf("cached result was not reusable: %#v (%v)", cached, err)
	}
	if err = os.WriteFile(sourcePath, []byte("changed\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err = instance.cachedCollectionSearch(
		result.SearchToken, root, preset, map[string]string{}); err == nil {
		t.Fatal("changed matched file reused a stale search result")
	}
}

func TestCollectionSingleFilePreviewUsesSparseLineIndex(t *testing.T) {
	root := t.TempDir()
	sourcePath := filepath.Join(root, "signal.txt")
	var content strings.Builder
	for line := 1; line <= 600; line++ {
		fmt.Fprintf(&content, "line-%03d\n", line)
	}
	if err := os.WriteFile(sourcePath, []byte(content.String()), 0o600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(sourcePath)
	if err != nil {
		t.Fatal(err)
	}
	indexed, err := buildCollectionSinglePreviewIndex(collectionFileMatch{
		Path: sourcePath, RelativePath: "signal.txt", FileName: "signal.txt",
		Size: info.Size(), ModifiedAt: info.ModTime().UTC().Format(timeFormatRFC3339Nano),
	})
	if err != nil {
		t.Fatal(err)
	}
	if indexed.totalLines != 600 || len(indexed.checkpoints) < 3 {
		t.Fatalf("unexpected sparse index: lines=%d checkpoints=%#v",
			indexed.totalLines, indexed.checkpoints)
	}
	lines, err := readCollectionSinglePreviewRange(indexed, 514, 5)
	if err != nil {
		t.Fatal(err)
	}
	if len(lines) != 5 || lines[0].Number != 514 || lines[0].Text != "line-514" ||
		lines[4].Number != 518 || lines[4].Text != "line-518" {
		t.Fatalf("unexpected sparse preview range: %#v", lines)
	}
}

func TestCollectionSingleFilePreviewReturnsTotalAndRequestedLines(t *testing.T) {
	root := t.TempDir()
	sourcePath := filepath.Join(root, "signal.txt")
	if err := os.WriteFile(sourcePath, []byte("zero\none\ntwo\nthree\nfour\nsix"), 0o600); err != nil {
		t.Fatal(err)
	}
	preset, err := normalizeCollectionPreset(collectionPresetValue(
		[]any{},
		map[string]any{
			"folder": ".", "grepKeys": `^signal\.txt$`,
			"hasSeq": false, "name": "signal",
		},
	))
	if err != nil {
		t.Fatal(err)
	}
	result, err := searchCollectionFiles(
		root, root, preset, map[string]string{}, runTestCollectionRegexSearch)
	if err != nil {
		t.Fatal(err)
	}
	instance := &service{
		config:                 config{rootDir: root},
		collectionSearchCache:  make(map[string]collectionSearchCacheEntry),
		collectionPreviewCache: make(map[string]collectionSinglePreviewIndex),
	}
	result = instance.rememberCollectionSearch(result)
	preview, err := instance.previewCollectionSingleFile(
		root, result.Preset, map[string]string{}, result.SearchToken, 0, 2, 3)
	if err != nil {
		t.Fatal(err)
	}
	if intValue(preview["totalLines"], 0) != 6 ||
		intValue(preview["displayedCount"], 0) != 3 ||
		!boolValue(preview["hasMore"], false) {
		t.Fatalf("unexpected single preview metadata: %#v", preview)
	}
	lines, ok := preview["lines"].([]collectionSinglePreviewLine)
	if !ok || len(lines) != 3 || lines[0].Number != 2 || lines[0].Text != "one" ||
		lines[2].Number != 4 || lines[2].Text != "three" {
		t.Fatalf("unexpected single preview lines: %#v", preview["lines"])
	}
	if _, err = instance.previewCollectionSingleFile(
		root, result.Preset, map[string]string{}, result.SearchToken, 0, 7, 1,
	); err == nil || !strings.Contains(err.Error(), "不能超过文件总行数") {
		t.Fatalf("out-of-range preview returned an unclear error: %v", err)
	}
}

func TestCollectionSingleFileQuickPreviewSkipsFullIndex(t *testing.T) {
	root := t.TempDir()
	sourcePath := filepath.Join(root, "signal.txt")
	if err := os.WriteFile(sourcePath, []byte("zero\none\ntwo\nthree\nfour\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	preset, err := normalizeCollectionPreset(collectionPresetValue(
		[]any{},
		map[string]any{
			"folder": ".", "grepKeys": `^signal\.txt$`,
			"hasSeq": false, "name": "signal",
		},
	))
	if err != nil {
		t.Fatal(err)
	}
	result, err := searchCollectionFiles(
		root, root, preset, map[string]string{}, runTestCollectionRegexSearch)
	if err != nil {
		t.Fatal(err)
	}
	instance := &service{
		config:                 config{rootDir: root},
		collectionSearchCache:  make(map[string]collectionSearchCacheEntry),
		collectionPreviewCache: make(map[string]collectionSinglePreviewIndex),
	}
	result = instance.rememberCollectionSearch(result)
	preview, err := instance.previewCollectionSingleFile(
		root, result.Preset, map[string]string{}, result.SearchToken, 0, 1, 3, true)
	if err != nil {
		t.Fatal(err)
	}
	if boolValue(preview["totalLinesKnown"], true) ||
		intValue(preview["displayedCount"], 0) != 3 ||
		!boolValue(preview["hasMore"], false) {
		t.Fatalf("unexpected quick preview metadata: %#v", preview)
	}
	lines, ok := preview["lines"].([]collectionSinglePreviewLine)
	if !ok || len(lines) != 3 || lines[0].Number != 1 || lines[0].Text != "zero" ||
		lines[2].Number != 3 || lines[2].Text != "two" {
		t.Fatalf("unexpected quick preview lines: %#v", preview["lines"])
	}
	if len(instance.collectionPreviewCache) != 0 {
		t.Fatalf("quick preview unexpectedly built a full-file index: %#v",
			instance.collectionPreviewCache)
	}
}

func TestCollectionImportProgressTracksCompletedFiles(t *testing.T) {
	instance := &service{
		collectionImportJobs: make(map[string]collectionImportProgress),
	}
	token, err := instance.beginCollectionImportProgress("import-test-1")
	if err != nil {
		t.Fatal(err)
	}
	instance.setCollectionImportProgressTotal(token, 3)
	instance.recordCollectionImportProgress(token, collectionImportEntryResult{
		updates: []map[string]any{{"signal": "I"}, {"signal": "Q"}},
	})
	instance.recordCollectionImportProgress(token, collectionImportEntryResult{
		err: fmt.Errorf("parse failed"),
	})

	progress, err := instance.collectionImportProgressSnapshot(token)
	if err != nil {
		t.Fatal(err)
	}
	if progress.Phase != "parsing" || progress.TotalFiles != 3 ||
		progress.CompletedFiles != 2 || progress.SuccessfulFiles != 1 ||
		progress.FailedFiles != 1 || progress.SignalCount != 2 || progress.Done {
		t.Fatalf("unexpected in-flight import progress: %#v", progress)
	}

	instance.finishCollectionImportProgress(token, nil)
	progress, err = instance.collectionImportProgressSnapshot(token)
	if err != nil {
		t.Fatal(err)
	}
	if !progress.Done || progress.Phase != "complete" || progress.Error != "" {
		t.Fatalf("unexpected completed import progress: %#v", progress)
	}
}

func TestCollectionImportProgressRejectsInvalidToken(t *testing.T) {
	instance := &service{
		collectionImportJobs: make(map[string]collectionImportProgress),
	}
	if _, err := instance.beginCollectionImportProgress("invalid token"); err == nil {
		t.Fatal("invalid progress token was accepted")
	}
	if _, err := instance.collectionImportProgressSnapshot(""); err == nil {
		t.Fatal("empty progress token returned a snapshot")
	}
}

func TestCollectionImportProgressCanBeCancelled(t *testing.T) {
	instance := &service{
		collectionImportJobs: make(map[string]collectionImportProgress),
	}
	token, jobContext, err := instance.beginCollectionImportProgressContext(
		context.Background(), "import-cancel-1")
	if err != nil {
		t.Fatal(err)
	}
	progress, err := instance.cancelCollectionImport(token)
	if err != nil {
		t.Fatal(err)
	}
	if !progress.Cancelled || progress.Phase != "cancelling" || progress.Done {
		t.Fatalf("unexpected cancelling import progress: %#v", progress)
	}
	select {
	case <-jobContext.Done():
	case <-time.After(time.Second):
		t.Fatal("collection import context was not cancelled")
	}

	instance.finishCollectionImportProgress(token, context.Canceled)
	progress, err = instance.collectionImportProgressSnapshot(token)
	if err != nil {
		t.Fatal(err)
	}
	if !progress.Done || !progress.Cancelled || progress.Phase != "cancelled" ||
		progress.Error != "" {
		t.Fatalf("unexpected cancelled import progress: %#v", progress)
	}
}
