package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestRowTableHeaderAndSelection(t *testing.T) {
	for _, test := range []struct {
		requested, actual int
		delimiter         string
	}{
		{0, 2, ","}, {0, 9, "\t"}, {49, 49, ","},
	} {
		text := "\uFEFF" + strings.Repeat("# Capture\r\n", test.actual-1) +
			strings.ReplaceAll("ignore,cycle,IQ,v,备注\r\n0,2,1+2j,7,NA\r\n0,5,3-4j,7,NA\r\n", ",", test.delimiter)
		sample, row, names, err := readImportTableHeader(strings.NewReader(text), "input.txt", test.requested)
		if err != nil || row != test.actual || strings.Join(names, ",") != "ignore,cycle,IQ,v,备注" ||
			len(sample) > 5 || len(sample) == 0 || sample[0] != "# Capture" {
			t.Fatalf("row=%d names=%q sample=%q err=%v", row, names, sample, err)
		}
	}
	for _, invalid := range [][]any{{}, {"a", "a"}, {"cycle"}, {" "}, {123}} {
		if _, err := rowTableOptions(2, "cycle", invalid); err == nil {
			t.Errorf("accepted invalid column selection %v", invalid)
		}
	}
	for _, invalid := range []any{"0", 0, "x", 1000001, 1.5} {
		if _, err := rowTableOptions(invalid, "", nil); err == nil {
			t.Errorf("accepted invalid header %v", invalid)
		}
	}
	options, err := rowTableOptions("49", "cycle", []any{"IQ", "v"})
	if err != nil || options.HeaderRow != 49 || len(options.Columns) != 2 || options.Columns[0].Source != "IQ" ||
		!options.Columns[1].Enabled || options.IndexColumn != "cycle" {
		t.Fatalf("options=%+v err=%v", options, err)
	}
}

func TestServiceResponsesDoNotUseBrowserCache(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"VisualWaveDrom.html", "scope.js", "wave.sqlite"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("sample data"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	instance := &service{config: config{rootDir: root, htmlName: "VisualWaveDrom.html", tempDir: filepath.Join(root, ".tmp")}}
	handler := instance.routes()
	for _, test := range []struct {
		path, method string
		status       int
	}{
		{"/", http.MethodGet, http.StatusOK},
		{"/scope.js?v=1", http.MethodGet, http.StatusOK},
		{"/wave.sqlite", http.MethodGet, http.StatusOK},
		{"/api/import-wave-analyze", http.MethodPost, http.StatusBadRequest},
		{"/api/health", http.MethodGet, http.StatusOK},
	} {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest(test.method, test.path, strings.NewReader("{")))
		if response.Code != test.status || response.Header().Get("Cache-Control") != "no-store" ||
			response.Header().Get("Clear-Site-Data") != "" {
			t.Errorf("%s: status=%d headers=%v", test.path, response.Code, response.Header())
		}
	}
}

func TestLinuxBrowserCommandsIncludeDesktopFallbacks(t *testing.T) {
	commands := browserCommands("linux", "http://127.0.0.1:4173/VisualWaveDrom.html", "")
	expected := []string{"xdg-open", "gio", "sensible-browser", "kde-open5", "kde-open", "gnome-open"}
	if len(commands) != len(expected) {
		t.Fatalf("expected %d browser commands, got %d", len(expected), len(commands))
	}
	for index, name := range expected {
		if len(commands[index]) == 0 || commands[index][0] != name {
			t.Fatalf("browser command %d = %#v, expected %q", index, commands[index], name)
		}
	}
}

func TestBrowserLauncherDetectsImmediateFailure(t *testing.T) {
	var command []string
	if runtime.GOOS == "windows" {
		command = []string{"cmd.exe", "/c", "exit", "7"}
	} else {
		command = []string{"sh", "-c", "exit 7"}
	}
	if err := launchBrowserCommand(command, time.Second); err == nil {
		t.Fatal("expected immediate browser launcher failure")
	}
}

func TestPruneExpiredClientsRemovesOnlyStaleLeases(t *testing.T) {
	now := time.Date(2026, 7, 30, 12, 0, 0, 0, time.UTC)
	instance := &service{
		clients: map[string]clientLease{
			"active": {
				token:    "active-token",
				lastSeen: now.Add(-clientLeaseTimeout / 2),
			},
			"stale": {
				token:    "stale-token",
				lastSeen: now.Add(-clientLeaseTimeout),
			},
		},
	}
	instance.pruneExpiredClientsLocked(now)
	if _, found := instance.clients["stale"]; found {
		t.Fatal("stale client lease was not removed")
	}
	if _, found := instance.clients["active"]; !found {
		t.Fatal("active client lease was removed")
	}
}

func TestResolvePastedImportPathAcceptsQuotedAndRelativePaths(t *testing.T) {
	root := t.TempDir()
	sourcePath := filepath.Join(root, "sample data.csv")
	if err := os.WriteFile(sourcePath, []byte("0,1\n1,0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	expectedInfo, err := os.Stat(sourcePath)
	if err != nil {
		t.Fatal(err)
	}
	for _, supplied := range []string{
		`"` + sourcePath + `"`,
		"'sample data.csv'",
	} {
		resolved, info, resolveErr := resolvePastedImportPath(supplied, root)
		if resolveErr != nil {
			t.Fatalf("resolve %q: %v", supplied, resolveErr)
		}
		if filepath.Clean(resolved) != filepath.Clean(sourcePath) {
			t.Fatalf("resolve %q = %q, expected %q", supplied, resolved, sourcePath)
		}
		if !os.SameFile(expectedInfo, info) {
			t.Fatalf("resolve %q returned different file info", supplied)
		}
	}
}

func TestImportSampleLinesSupportsLinuxAndWindowsNewlines(t *testing.T) {
	lines := importSampleLinesFromBytes([]byte("a\r\nb\nc\rd\ne\nf\n"))
	expected := []string{"a", "b", "c", "d", "e"}
	if len(lines) != len(expected) {
		t.Fatalf("sample line count = %d, expected %d", len(lines), len(expected))
	}
	for index, value := range expected {
		if lines[index] != value {
			t.Fatalf("sample line %d = %q, expected %q", index, lines[index], value)
		}
	}
}

func TestDecimalSingleColumnSampleUsesSingleColumnParser(t *testing.T) {
	analysis := analyzeImportSample("SeqConvInA.txt", []string{
		"0.814724", "0.905792", "0.126987", "0.913376", "0.632359",
	})
	if parser := stringValue(analysis["recommendedParser"]); parser != "parse_single_column" {
		t.Fatalf("recommended parser = %q, expected parse_single_column", parser)
	}
	if explicit, _ := analysis["explicitIndex"].(bool); explicit {
		t.Fatal("decimal single-column data must not be treated as an explicit index")
	}
}

func TestComplexSampleWithoutIndexUsesIQChannels(t *testing.T) {
	analysis := analyzeImportSample("complex.csv", []string{
		"1.25,-2.5", "2.5,-1.25", "3.75,0",
	}, false)
	if parser := stringValue(analysis["recommendedParser"]); parser != "parse_single_column" {
		t.Fatalf("recommended parser = %q, expected parse_single_column", parser)
	}
	if explicit, _ := analysis["explicitIndex"].(bool); explicit {
		t.Fatal("unchecked sequence option must use automatic row numbering")
	}
	if complexDetected, _ := analysis["complexDetected"].(bool); !complexDetected {
		t.Fatal("two data columns must be detected as complex I/Q data")
	}
}

func TestParenthesizedComplexImport(t *testing.T) {
	for _, value := range []string{"(3+4j)", "(-5 - 12i)", "(-6J)", "(+j)", "(1.2e-8-9.0e+3j)", "(1,2)"} {
		if !looksComplexLiteral(value) {
			t.Errorf("missed complex sample %q", value)
		}
	}
	for _, value := range []string{"(idle)", "(1)", "(3+4)", "(1+2j", "3+4j)", "()"} {
		if looksComplexLiteral(value) {
			t.Errorf("incorrectly split label %q", value)
		}
	}
	lines := []string{"0 11", "1 (3.000e+00+4.000e+00j)", "2 ( -5 -12i )", "3 (-6J)", "4 12"}
	analysis := analyzeImportSample("rx.txt", lines)
	if !boolValue(analysis["complexDetected"], false) || !boolValue(analysis["hasIndex"], false) ||
		intValue(analysis["columnCount"], 0) != 2 {
		t.Errorf("expected index and one complex column: %v", analysis)
	}
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	manager := newImportManager(filepath.Dir(filepath.Dir(wd)))
	python := manager.pythonRuntime()
	if !python.Available {
		t.Skip("Python runtime is not available")
	}
	source := filepath.Join(t.TempDir(), "rx.txt")
	if err = os.WriteFile(source, []byte(strings.Join(lines, "\n")), 0600); err != nil {
		t.Fatal(err)
	}
	mapping := importMapping{SourcePath: source, Parser: "parse_index_data", Options: map[string]any{"hasIndex": true}}
	result, err := manager.runParser(mapping, python)
	if err != nil {
		t.Fatal(err)
	}
	updates, err := importUpdates(mapping, result, "rx")
	if err != nil || len(updates) != 2 {
		t.Fatalf("missing I/Q channels: %v, %v", updates, err)
	}
	for i, expected := range []string{"11,3,-5,0,12", "0,4,-12,-6,0"} {
		data, ok := updates[i]["data"].([]string)
		if !ok || strings.Join(data, ",") != expected {
			t.Errorf("channel %d: %v, want %s", i, updates[i]["data"], expected)
		}
	}
}

func TestComplexSampleWithIndexUsesIndexedParser(t *testing.T) {
	analysis := analyzeImportSample("complex.tsv", []string{
		"index\tI\tQ", "4\t1.25\t-2.5", "8\t2.5\t-1.25",
	}, true)
	if parser := stringValue(analysis["recommendedParser"]); parser != "parse_tsv_index_data" {
		t.Fatalf("recommended parser = %q, expected parse_tsv_index_data", parser)
	}
	if explicit, _ := analysis["explicitIndex"].(bool); !explicit {
		t.Fatal("checked sequence option must use the first column as the index")
	}
	if complexDetected, _ := analysis["complexDetected"].(bool); !complexDetected {
		t.Fatal("indexed I/Q columns must be detected as complex data")
	}
	if headerLikely, _ := analysis["headerLikely"].(bool); !headerLikely {
		t.Fatal("index/I/Q heading must be detected")
	}
}

func TestPresetValueTableAddsLabelsWithoutChangingSamples(t *testing.T) {
	workingDirectory, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	manager := newImportManager(filepath.Dir(filepath.Dir(workingDirectory)))
	python := manager.pythonRuntime()
	if !python.Available {
		t.Skip("Python runtime is not available")
	}
	sourcePath := filepath.Join(t.TempDir(), "state.txt")
	if err = os.WriteFile(sourcePath, []byte("0\n1\n1\n0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	result, err := manager.runParser(importMapping{
		Parser:      "parse_single_column",
		SourcePath:  sourcePath,
		DisplayPath: "state.txt",
		Options: map[string]any{
			"hasIndex": false,
			"tbl":      map[string]string{"1": "abc"},
		},
	}, python)
	if err != nil {
		t.Fatal(err)
	}
	if wave := stringValue(result["wave"]); wave != "0=.0" {
		t.Fatalf("mapped wave = %q, expected %q", wave, "0=.0")
	}
	labels, ok := result["data"].([]string)
	if !ok || len(labels) != 1 || labels[0] != "1:abc" {
		t.Fatalf("mapped labels = %#v, expected [1:abc]", result["data"])
	}
	samples, ok := result["samples"].([]any)
	if !ok || len(samples) != 4 || intValue(samples[0], -1) != 0 ||
		intValue(samples[1], -1) != 1 || intValue(samples[2], -1) != 1 ||
		intValue(samples[3], -1) != 0 {
		t.Fatalf("mapped samples changed: %#v", result["samples"])
	}

	unmatched, err := manager.runParser(importMapping{
		Parser:      "parse_single_column",
		SourcePath:  sourcePath,
		DisplayPath: "state.txt",
		Options: map[string]any{
			"hasIndex": false,
			"tbl":      map[string]string{"2": "unused"},
		},
	}, python)
	if err != nil {
		t.Fatal(err)
	}
	if wave := stringValue(unmatched["wave"]); wave != "01.0" {
		t.Fatalf("unmatched value table changed the wave: %q", wave)
	}
	if labels, ok = unmatched["data"].([]string); !ok || len(labels) != 0 {
		t.Fatalf("unmatched value table added labels: %#v", unmatched["data"])
	}
}

func TestSingleColumnDataDigitsAndWaveCodes(t *testing.T) {
	workingDirectory, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	manager := newImportManager(filepath.Dir(filepath.Dir(workingDirectory)))
	python := manager.pythonRuntime()
	if !python.Available {
		t.Skip("Python runtime is not available")
	}
	path := filepath.Join(t.TempDir(), "digits.txt")
	if err := os.WriteFile(path, []byte("0\n1\n2\n3\n3\n4\n5\n6\n7\n8\n9\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct{ mode, wave, labels string }{
		{"auto", "01==.======", "23456789"},
		{"wave", "0123.456789", ""},
		{"data", "====.======", "0123456789"},
	} {
		result, err := manager.runParser(importMapping{
			Parser:      "parse_single_column",
			SourcePath:  path,
			DisplayPath: "digits.txt",
			Options:     map[string]any{"valueMode": test.mode},
		}, python)
		if err != nil {
			t.Fatal(err)
		}
		labels, ok := result["data"].([]string)
		if !ok || result["wave"] != test.wave || strings.Join(labels, "") != test.labels {
			t.Errorf("%s: wave = %v, labels = %#v", test.mode, result["wave"], result["data"])
		}
	}
}

func TestLargeNumericImportCanOmitDuplicatedDataLabels(t *testing.T) {
	workingDirectory, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	manager := newImportManager(filepath.Dir(filepath.Dir(workingDirectory)))
	python := manager.pythonRuntime()
	if !python.Available {
		t.Skip("Python runtime is not available")
	}
	sourcePath := filepath.Join(t.TempDir(), "numeric.txt")
	if err = os.WriteFile(sourcePath, []byte("10\n11\n12\n13\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	result, err := manager.runParser(importMapping{
		Parser:      "parse_single_column",
		SourcePath:  sourcePath,
		DisplayPath: "numeric.txt",
		Options: map[string]any{
			"hasIndex":                false,
			"compactNumericData":      true,
			"compactNumericThreshold": 4,
		},
	}, python)
	if err != nil {
		t.Fatal(err)
	}
	labels, ok := result["data"].([]string)
	if !ok || len(labels) != 0 {
		t.Fatalf("compact numeric labels = %#v, expected an empty array", result["data"])
	}
	samples, ok := result["samples"].([]any)
	if !ok || len(samples) != 4 {
		t.Fatalf("compact numeric samples = %#v, expected four values", result["samples"])
	}
}

func TestImportDetectsLargeAndRepeatedSequenceNumbers(t *testing.T) {
	for _, lines := range [][]string{
		{"8000000 10", "8000001 11", "8000010 12"},
		{"8000000 10", "8000000 11", "8000001 12", "8000001 13"},
	} {
		analysis := analyzeImportSample("signal.txt", lines)
		if !boolValue(analysis["hasIndex"], false) || !boolValue(analysis["indexValid"], false) {
			t.Fatalf("sequence was not detected: %#v", analysis)
		}
	}
	analysis := analyzeImportSample("signal.txt", []string{"2 10", "1 20"})
	if boolValue(analysis["hasIndex"], false) {
		t.Fatal("descending values were detected as sequence numbers")
	}
}

func TestIndexedImportAllowsGapsAndKeepsUnknownEnds(t *testing.T) {
	workingDirectory, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	manager := newImportManager(filepath.Dir(filepath.Dir(workingDirectory)))
	python := manager.pythonRuntime()
	if !python.Available {
		t.Skip("Python runtime is not available")
	}
	sourcePath := filepath.Join(t.TempDir(), "monotonic-gaps.txt")
	if err = os.WriteFile(sourcePath, []byte("2 10\n5 20\n9 30\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	result, err := manager.runParser(importMapping{
		Parser:      "parse_index_data",
		SourcePath:  sourcePath,
		DisplayPath: "monotonic-gaps.txt",
		Options: map[string]any{
			"hasIndex":     true,
			"targetLength": 12,
		},
	}, python)
	if err != nil {
		t.Fatal(err)
	}
	if wave := stringValue(result["wave"]); wave != "x.=..=...=x." {
		t.Fatalf("indexed gap wave = %q, expected %q", wave, "x.=..=...=x.")
	}
	samples, ok := result["samples"].([]any)
	if !ok || len(samples) != 12 {
		t.Fatalf("indexed gap samples = %#v, expected 12 samples", result["samples"])
	}
	expected := []any{nil, nil, 10, 10, 10, 20, 20, 20, 20, 30, nil, nil}
	for index, value := range expected {
		if value == nil {
			if samples[index] != nil {
				t.Fatalf("indexed gap sample %d = %#v, expected unknown", index, samples[index])
			}
			continue
		}
		if intValue(samples[index], -1) != value.(int) {
			t.Fatalf("indexed gap sample %d = %#v, expected %d", index, samples[index], value)
		}
	}
}

func TestTableImportPassesPresetValueTable(t *testing.T) {
	workingDirectory, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	manager := newImportManager(filepath.Dir(filepath.Dir(workingDirectory)))
	if python := manager.pythonRuntime(); !python.Available {
		t.Skip("Python runtime is not available")
	}
	sourcePath := filepath.Join(t.TempDir(), "states.csv")
	if err = os.WriteFile(sourcePath, []byte("State\n0\n1\n1\n0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	result, err := manager.runTableLocalFileWithOptions(sourcePath, tableImportOptions{
		HeaderRow: 1,
		Delimiter: "comma",
		Tbl:       map[string]string{"1": "active"},
	})
	if err != nil {
		t.Fatal(err)
	}
	updates, ok := result["updates"].([]map[string]any)
	if !ok || len(updates) != 1 {
		t.Fatalf("unexpected table updates: %#v", result["updates"])
	}
	labels, ok := updates[0]["data"].([]string)
	if !ok || len(labels) != 3 || labels[0] != "0" ||
		labels[1] != "1:active" || labels[2] != "0" {
		t.Fatalf("table labels = %#v, expected [0 1:active 0]", updates[0]["data"])
	}
	table, ok := updates[0]["tbl"].(map[string]string)
	if !ok || table["1"] != "active" {
		t.Fatalf("table mapping metadata was not returned: %#v", updates[0]["tbl"])
	}
	samples, ok := updates[0]["samples"].([]any)
	if !ok || len(samples) != 4 || intValue(samples[0], -1) != 0 ||
		intValue(samples[1], -1) != 1 || intValue(samples[2], -1) != 1 ||
		intValue(samples[3], -1) != 0 {
		t.Fatalf("table samples changed: %#v", updates[0]["samples"])
	}
}

func TestTableImportUsesSelectedHeaderAndSplitsComplexSignals(t *testing.T) {
	workingDirectory, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	manager := newImportManager(filepath.Dir(filepath.Dir(workingDirectory)))
	if python := manager.pythonRuntime(); !python.Available {
		t.Skip("Python runtime is not available")
	}
	sourcePath := filepath.Join(t.TempDir(), "signals.csv")
	data := "generated table\nclk,bus,iq\n0,wifi,1+2j\n1,proj,3-4j\n0,done,5+0j\n"
	if err = os.WriteFile(sourcePath, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
	result, err := manager.runTableLocalFile(sourcePath, 2)
	if err != nil {
		t.Fatal(err)
	}
	updates, ok := result["updates"].([]map[string]any)
	if !ok {
		t.Fatalf("table updates have unexpected type: %T", result["updates"])
	}
	expectedNames := []string{"clk", "bus", "iq_I", "iq_Q"}
	if len(updates) != len(expectedNames) {
		t.Fatalf("update count = %d, expected %d", len(updates), len(expectedNames))
	}
	for index, expected := range expectedNames {
		if name := stringValue(updates[index]["signal"]); name != expected {
			t.Fatalf("update %d signal = %q, expected %q", index, name, expected)
		}
	}
	if pointCount := intValue(result["pointCount"], 0); pointCount != 3 {
		t.Fatalf("point count = %d, expected 3", pointCount)
	}
	if !boolValue(result["complexDetected"], false) {
		t.Fatal("complex table column was not detected")
	}
}

func TestTableImportOnlyParsesEnabledColumnsAndAppliesNames(t *testing.T) {
	workingDirectory, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	manager := newImportManager(filepath.Dir(filepath.Dir(workingDirectory)))
	if python := manager.pythonRuntime(); !python.Available {
		t.Skip("Python runtime is not available")
	}
	sourcePath := filepath.Join(t.TempDir(), "signals.csv")
	data := "clk,bus,iq\n0,wifi,1+2j\n1,proj,3-4j\n"
	if err = os.WriteFile(sourcePath, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
	result, err := manager.runTableLocalFileWithOptions(sourcePath, tableImportOptions{
		HeaderRow: 1,
		Delimiter: "comma",
		Columns: []collectionColumnConfig{
			{Source: "clk", Enabled: false, Name: "clk"},
			{Source: "bus", Enabled: true, Name: "payload"},
			{Source: "iq", Enabled: true, Name: "feedback"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	updates, ok := result["updates"].([]map[string]any)
	if !ok {
		t.Fatalf("table updates have unexpected type: %T", result["updates"])
	}
	expected := []string{"payload", "feedback_I", "feedback_Q"}
	if len(updates) != len(expected) {
		t.Fatalf("update count = %d, expected %d", len(updates), len(expected))
	}
	for index, name := range expected {
		if actual := stringValue(updates[index]["signal"]); actual != name {
			t.Fatalf("update %d signal = %q, expected %q", index, actual, name)
		}
	}
}

func TestTableImportUsesSelectedIndexColumn(t *testing.T) {
	workingDirectory, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	manager := newImportManager(filepath.Dir(filepath.Dir(workingDirectory)))
	if python := manager.pythonRuntime(); !python.Available {
		t.Skip("Python runtime is not available")
	}
	sourcePath := filepath.Join(t.TempDir(), "indexed-signals.csv")
	data := "Sample,SigA,Flag\n2,10,1\n4,20,0\n"
	if err = os.WriteFile(sourcePath, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
	result, err := manager.runTableLocalFileWithOptions(sourcePath, tableImportOptions{
		HeaderRow:   1,
		IndexColumn: "Sample",
		Delimiter:   "comma",
		Columns: []collectionColumnConfig{
			{Source: "Sample", Enabled: true, Name: "Sample"},
			{Source: "SigA", Enabled: true, Name: "SigA"},
			{Source: "Flag", Enabled: true, Name: "Flag"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if actual := stringValue(result["indexColumn"]); actual != "Sample" {
		t.Fatalf("index column = %q, expected Sample", actual)
	}
	updates, ok := result["updates"].([]map[string]any)
	if !ok || len(updates) != 2 {
		t.Fatalf("index column should not produce a signal: %#v", result["updates"])
	}
	if stringValue(updates[0]["signal"]) != "SigA" ||
		stringValue(updates[1]["signal"]) != "Flag" {
		t.Fatalf("unexpected indexed signal names: %#v", updates)
	}
	if wave := stringValue(updates[0]["wave"]); wave != "x.=.=" {
		t.Fatalf("indexed SigA wave = %q, expected %q", wave, "x.=.=")
	}
	if wave := stringValue(updates[1]["wave"]); wave != "x.1.0" {
		t.Fatalf("indexed Flag wave = %q, expected %q", wave, "x.1.0")
	}
	samples, ok := updates[0]["samples"].([]any)
	if !ok || len(samples) != 5 || samples[0] != nil || samples[1] != nil ||
		intValue(samples[2], 0) != 10 || intValue(samples[3], 0) != 10 ||
		intValue(samples[4], 0) != 20 {
		t.Fatalf("indexed samples = %#v, expected [nil nil 10 10 20]", updates[0]["samples"])
	}
}

func TestTableImportRejectsInvalidSelectedIndexColumnValue(t *testing.T) {
	workingDirectory, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	manager := newImportManager(filepath.Dir(filepath.Dir(workingDirectory)))
	if python := manager.pythonRuntime(); !python.Available {
		t.Skip("Python runtime is not available")
	}
	sourcePath := filepath.Join(t.TempDir(), "invalid-index.csv")
	if err = os.WriteFile(sourcePath, []byte("Sample,SigA\n0.5,10\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err = manager.runTableLocalFileWithOptions(sourcePath, tableImportOptions{
		HeaderRow:   1,
		IndexColumn: "Sample",
		Delimiter:   "comma",
	})
	if err == nil || !strings.Contains(err.Error(), "invalid sequence number") {
		t.Fatalf("invalid selected index value returned an unclear error: %v", err)
	}
}

func TestTableImportFiltersRowsUsingDisabledControlColumn(t *testing.T) {
	workingDirectory, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	manager := newImportManager(filepath.Dir(filepath.Dir(workingDirectory)))
	if python := manager.pythonRuntime(); !python.Available {
		t.Skip("Python runtime is not available")
	}
	sourcePath := filepath.Join(t.TempDir(), "signals.csv")
	data := "Value,CurSt\n10,0\n11,1\n12,2\n13,3\n"
	if err = os.WriteFile(sourcePath, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
	result, err := manager.runTableLocalFileWithOptions(sourcePath, tableImportOptions{
		HeaderRow: 1,
		Delimiter: "comma",
		Columns: []collectionColumnConfig{
			{Source: "Value", Enabled: true, Name: "Value"},
			{Source: "CurSt", Enabled: false, Name: "CurSt", Filter: ">=1&&<=2"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if pointCount := intValue(result["pointCount"], 0); pointCount != 2 {
		t.Fatalf("filtered point count = %d, expected 2", pointCount)
	}
	if filtered := intValue(result["filteredOutRowCount"], 0); filtered != 2 {
		t.Fatalf("filtered row count = %d, expected 2", filtered)
	}
	updates, ok := result["updates"].([]map[string]any)
	if !ok || len(updates) != 1 || stringValue(updates[0]["signal"]) != "Value" {
		t.Fatalf("unexpected filtered updates: %#v", result["updates"])
	}
	labels, ok := updates[0]["data"].([]string)
	if !ok || len(labels) != 2 || labels[0] != "11" || labels[1] != "12" {
		t.Fatalf("filtered values = %#v, expected [11 12]", updates[0]["data"])
	}
	if wave := stringValue(updates[0]["wave"]); wave != "==" {
		t.Fatalf("filtered wave = %q, expected densely reindexed data %q", wave, "==")
	}
	samples, ok := updates[0]["samples"].([]any)
	if !ok || len(samples) != 2 || intValue(samples[0], 0) != 11 ||
		intValue(samples[1], 0) != 12 {
		t.Fatalf("filtered samples = %#v, expected [11 12]", updates[0]["samples"])
	}
}

func TestTableImportDoesNotExtendFilteredUnindexedContinuationData(t *testing.T) {
	workingDirectory, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	manager := newImportManager(filepath.Dir(filepath.Dir(workingDirectory)))
	if python := manager.pythonRuntime(); !python.Available {
		t.Skip("Python runtime is not available")
	}
	sourcePath := filepath.Join(t.TempDir(), "long-filtered-signals.csv")
	data := "Value,Wave,Keep\n" + strings.Repeat("7,x,0\n", 10000) +
		"7,1,1\n" + strings.Repeat("7,.,1\n", 9)
	if err = os.WriteFile(sourcePath, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
	result, err := manager.runTableLocalFileWithOptions(sourcePath, tableImportOptions{
		HeaderRow: 1,
		Delimiter: "comma",
		Columns: []collectionColumnConfig{
			{Source: "Value", Enabled: true, Name: "Value"},
			{Source: "Wave", Enabled: true, Name: "Wave"},
			{Source: "Keep", Enabled: false, Name: "Keep", Filter: "=1"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	updates, ok := result["updates"].([]map[string]any)
	if !ok || len(updates) != 2 {
		t.Fatalf("unexpected long filtered updates: %#v", result["updates"])
	}
	if pointCount := intValue(updates[0]["pointCount"], 0); pointCount != 10 {
		t.Fatalf("filtered point count = %d, expected 10", pointCount)
	}
	if wave := stringValue(updates[0]["wave"]); wave != "=........." {
		t.Fatalf("filtered continuation wave = %q, expected %q", wave, "=.........")
	}
	samples, ok := updates[0]["samples"].([]any)
	if !ok || len(samples) != 10 {
		t.Fatalf("filtered samples length = %d, expected 10", len(samples))
	}
	for index, sample := range samples {
		if intValue(sample, 0) != 7 {
			t.Fatalf("filtered sample %d = %#v, expected 7", index, sample)
		}
	}
	if wave := stringValue(updates[1]["wave"]); wave != "1........." {
		t.Fatalf("filtered literal continuation wave = %q, expected %q", wave, "1.........")
	}
}

func TestTableImportRecognizesMultiStateIntegerColumnAsData(t *testing.T) {
	workingDirectory, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	manager := newImportManager(filepath.Dir(filepath.Dir(workingDirectory)))
	if python := manager.pythonRuntime(); !python.Available {
		t.Skip("Python runtime is not available")
	}
	sourcePath := filepath.Join(t.TempDir(), "states.csv")
	data := "CurSt\n1\n1\n2\n2\n"
	if err = os.WriteFile(sourcePath, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
	result, err := manager.runTableLocalFile(sourcePath, 1)
	if err != nil {
		t.Fatal(err)
	}
	updates, ok := result["updates"].([]map[string]any)
	if !ok || len(updates) != 1 {
		t.Fatalf("unexpected state updates: %#v", result["updates"])
	}
	if wave := stringValue(updates[0]["wave"]); wave != "=.=." {
		t.Fatalf("CurSt wave = %q, expected data waveform %q", wave, "=.=.")
	}
	labels, ok := updates[0]["data"].([]string)
	if !ok || len(labels) != 2 || labels[0] != "1" || labels[1] != "2" {
		t.Fatalf("CurSt labels = %#v, expected [1 2]", updates[0]["data"])
	}
	if kind := stringValue(updates[0]["sampleKind"]); kind != "bus" {
		t.Fatalf("CurSt sample kind = %q, expected bus", kind)
	}

	filtered, err := manager.runTableLocalFileWithOptions(sourcePath, tableImportOptions{
		HeaderRow: 1,
		Delimiter: "comma",
		Columns: []collectionColumnConfig{
			{Source: "CurSt", Enabled: true, Name: "CurSt", Filter: "=1"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	filteredUpdates, ok := filtered["updates"].([]map[string]any)
	if !ok || len(filteredUpdates) != 1 {
		t.Fatalf("unexpected filtered state updates: %#v", filtered["updates"])
	}
	if wave := stringValue(filteredUpdates[0]["wave"]); wave != "=." {
		t.Fatalf("filtered CurSt wave = %q, expected retained continuation data %q", wave, "=.")
	}
	if kind := stringValue(filteredUpdates[0]["sampleKind"]); kind != "bus" {
		t.Fatalf("filtered CurSt sample kind = %q, expected bus", kind)
	}
}

func TestTableImportUsesContinuationForAdjacentEqualValues(t *testing.T) {
	workingDirectory, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	manager := newImportManager(filepath.Dir(filepath.Dir(workingDirectory)))
	if python := manager.pythonRuntime(); !python.Available {
		t.Skip("Python runtime is not available")
	}
	sourcePath := filepath.Join(t.TempDir(), "repeated-signals.csv")
	data := "CurSt,BusState,StateName\n0,10,IDLE\n0,10,IDLE\n1,20,RUN\n1,20,RUN\n"
	if err = os.WriteFile(sourcePath, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
	result, err := manager.runTableLocalFile(sourcePath, 1)
	if err != nil {
		t.Fatal(err)
	}
	updates, ok := result["updates"].([]map[string]any)
	if !ok || len(updates) != 3 {
		t.Fatalf("unexpected repeated-value updates: %#v", result["updates"])
	}
	if wave := stringValue(updates[0]["wave"]); wave != "0.1." {
		t.Fatalf("CurSt wave = %q, expected %q", wave, "0.1.")
	}
	for _, index := range []int{1, 2} {
		if wave := stringValue(updates[index]["wave"]); wave != "=.=." {
			t.Fatalf("update %d wave = %q, expected %q", index, wave, "=.=.")
		}
	}
	if labels, ok := updates[1]["data"].([]string); !ok || len(labels) != 2 || labels[0] != "10" || labels[1] != "20" {
		t.Fatalf("BusState data = %#v, expected [10 20]", updates[1]["data"])
	}
	if labels, ok := updates[2]["data"].([]string); !ok || len(labels) != 2 || labels[0] != "IDLE" || labels[1] != "RUN" {
		t.Fatalf("StateName data = %#v, expected [IDLE RUN]", updates[2]["data"])
	}
}

func TestTableImportRejectsInvalidColumnFilter(t *testing.T) {
	workingDirectory, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	manager := newImportManager(filepath.Dir(filepath.Dir(workingDirectory)))
	if python := manager.pythonRuntime(); !python.Available {
		t.Skip("Python runtime is not available")
	}
	sourcePath := filepath.Join(t.TempDir(), "signals.csv")
	if err = os.WriteFile(sourcePath, []byte("CurSt\n1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err = manager.runTableLocalFileWithOptions(sourcePath, tableImportOptions{
		HeaderRow: 1,
		Delimiter: "comma",
		Columns: []collectionColumnConfig{
			{Source: "CurSt", Enabled: true, Name: "CurSt", Filter: ">=ready"},
		},
	})
	if err == nil || !strings.Contains(err.Error(), "filter for CurSt requires a numeric value") {
		t.Fatalf("invalid filter returned an unclear error: %v", err)
	}
}

func TestSameRunningServiceRequiresCurrentAPIVersion(t *testing.T) {
	root := t.TempDir()
	instance := &service{config: config{
		rootDir: root, htmlName: "VisualWaveDrom.html",
		configuredName: "test-library", waveDir: filepath.Join(root, "Wave"),
	}}
	info := map[string]any{
		"app": appID, "htmlName": instance.config.htmlName,
		"currentLibrary": instance.config.configuredName,
		"rootDir":        root, "libraryDir": instance.config.waveDir,
	}
	if instance.sameRunningService(info) {
		t.Fatal("service without an API version must not be reused")
	}
	info["serviceAPIVersion"] = serviceAPIVersion - 1
	if instance.sameRunningService(info) {
		t.Fatal("service with an older API version must not be reused")
	}
	info["serviceAPIVersion"] = serviceAPIVersion
	if instance.sameRunningService(info) {
		t.Fatal("service without system preset support must not be reused")
	}
	info["systemPresetConfig"] = true
	if !instance.sameRunningService(info) {
		t.Fatal("service with the current API version should be reused")
	}
}

func TestWaveDocumentTransfer(t *testing.T) {
	// Split a multibyte character across the first output block. The raw
	// editor text, including an unfinished JSON value, must survive unchanged.
	body := strings.Repeat(" ", documentChunkThreshold-1) + "信号\r\n\"n\":9007199254740993,\n"
	doc := map[string]any{"name": "wave\n1", "revision": 9, "content": body}
	request := httptest.NewRequest(http.MethodGet, "/api/wave-document", nil)
	request.Header.Set("Accept", waveDocumentMediaType)
	response := httptest.NewRecorder()
	sendWaveDocument(response, request, "lib", "库", doc)
	header, content, ok := bytes.Cut(response.Body.Bytes(), []byte{'\n'})
	if !ok || response.Header().Get("Content-Type") != waveDocumentMediaType ||
		response.Result().ContentLength != int64(response.Body.Len()) || string(content) != body {
		t.Fatal("bad document framing or altered body")
	}
	var info struct {
		LibraryID    string
		File         string
		ContentBytes int
		Document     map[string]any
	}
	if err := json.Unmarshal(header, &info); err != nil {
		t.Fatal(err)
	}
	if info.LibraryID != "lib" || info.File != "库" || info.ContentBytes != len(body) ||
		info.Document["name"] != doc["name"] || info.Document["revision"] != float64(9) || info.Document["content"] != nil {
		t.Fatal("missing metadata or duplicated document body")
	}
	request.Header.Set("X-VWD-Binary", "1")
	binary := httptest.NewRecorder()
	sendWaveDocument(binary, request, "lib", "库", doc)
	if binary.Header().Get("Content-Type") != "application/octet-stream" ||
		binary.Header().Get("X-VWD-Document") != waveDocumentMediaType ||
		binary.Result().ContentLength != int64(response.Body.Len()) ||
		!bytes.Equal(binary.Body.Bytes(), response.Body.Bytes()) {
		t.Fatal("binary transfer must preserve the exact document frame")
	}
	for _, item := range []struct {
		accept string
		data   map[string]any
	}{
		{"*/*", doc},
		{waveDocumentMediaType, map[string]any{"content": "small"}},
		{waveDocumentMediaType, map[string]any{"deferred": true}},
	} {
		request.Header.Set("Accept", item.accept)
		response = httptest.NewRecorder()
		sendWaveDocument(response, request, "lib", "库", item.data)
		var result struct{ Document map[string]any }
		if response.Header().Get("X-VWD-Document") != "" ||
			!strings.HasPrefix(response.Header().Get("Content-Type"), "application/json") ||
			json.Unmarshal(response.Body.Bytes(), &result) != nil ||
			result.Document["content"] != item.data["content"] || result.Document["deferred"] != item.data["deferred"] {
			t.Fatal("legacy, small and summary reads must stay JSON")
		}
	}
	if doc["content"] != body {
		t.Fatal("sending changed the original document")
	}
}

func TestWaveDocumentReadCancellation(t *testing.T) {
	store := newSQLiteStore()
	file := filepath.Join(t.TempDir(), "library.sqlite")
	content := `{"signal":[{"name":"信号","wave":"` + strings.Repeat("10", documentChunkThreshold) + `"}]}`
	if err := store.writeLibrary(file, testLibrary(content)); err != nil {
		t.Fatal(err)
	}
	db, err := store.open(file, false)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if doc, err := readStoredDocument(ctx, db, "wave-one", false); doc != nil || !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled read returned a document: %v, error: %v", doc != nil, err)
	}
	// Leave a chunk cursor open. Cancellation alone must free the store's
	// single connection for the next chart, without draining the old one.
	ctx, cancel = context.WithCancel(context.Background())
	defer cancel()
	tx, err := db.beginRead(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	rows, err := tx.Query("SELECT content_chunk FROM vwd_document_chunks WHERE document_name=? ORDER BY chunk_index", "wave-one")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	if !rows.Next() {
		t.Fatalf("missing first chunk: %v", rows.Err())
	}
	cancel()
	deadline, stop := context.WithTimeout(context.Background(), 3*time.Second)
	defer stop()
	if err := db.PingContext(deadline); err != nil {
		t.Fatalf("canceled cursor still holds the connection: %v", err)
	}
	if rows.Next() || !errors.Is(rows.Err(), context.Canceled) {
		t.Fatalf("chunk cursor did not stop: %v", rows.Err())
	}
	doc, err := readStoredDocument(context.Background(), db, "wave-one", false)
	if err != nil || doc["content"] != content {
		t.Fatalf("opening the same document after cancellation: %v", err)
	}
}

func TestWaveDocumentFrameValidation(t *testing.T) {
	for _, sample := range []struct {
		name, frame string
	}{
		{"missing header", "{}"},
		{"overlong header", strings.Repeat(" ", 64*1024) + "{\"expectedRevision\":1,\"contentBytes\":2,\"document\":{}}\n{}"},
		{"invalid metadata", "{\"expectedRevision\":1,\"contentBytes\":2,\"document\":{}} {}\n{}"},
		{"missing document", "{\"expectedRevision\":1,\"contentBytes\":2}\n{}"},
		{"duplicate content", "{\"expectedRevision\":1,\"contentBytes\":2,\"document\":{\"content\":\"other\"}}\n{}"},
		{"negative length", "{\"expectedRevision\":1,\"contentBytes\":-1,\"document\":{}}\n{}"},
		{"excessive length", "{\"expectedRevision\":1,\"contentBytes\":268435456,\"document\":{}}\n{}"},
		{"missing revision", "{\"contentBytes\":2,\"document\":{}}\n{}"},
		{"truncated", "{\"expectedRevision\":1,\"contentBytes\":3,\"document\":{}}\n{}"},
		{"trailing bytes", "{\"expectedRevision\":1,\"contentBytes\":2,\"document\":{}}\n{} "},
		{"broken UTF-8", "{\"expectedRevision\":1,\"contentBytes\":3,\"document\":{}}\n\"\xff\""},
	} {
		t.Run(sample.name, func(t *testing.T) {
			for _, length := range []int64{int64(len(sample.frame)), -1} {
				req := httptest.NewRequest(http.MethodPatch, "/", strings.NewReader(sample.frame))
				req.ContentLength = length
				req.Header.Set("Content-Type", waveDocumentMediaType)
				if err := decodeWaveDocumentPatch(httptest.NewRecorder(), req, make(map[string]any)); err == nil {
					t.Fatalf("accepted malformed frame, HTTP length %d", length)
				}
			}
		})
	}
}

func TestWaveDocumentFramedPatch(t *testing.T) {
	cfg := restartTestConfig(t)
	app, err := newService(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer app.cleanupTemporaryFiles()
	server := httptest.NewServer(app.routes())
	defer server.Close()
	summary := requestJSON(t, http.MethodGet, server.URL+"/api/wave-library?summary=1", nil)
	id := summary["libraryId"].(string)
	doc := summary["documents"].([]any)[0].(map[string]any)
	name := doc["name"].(string)
	rev := intValue(doc["revision"], 0)
	url := server.URL + "/api/wave-document"
	content := " \r\n{\"title\":\"时序\\\"测试\",\"signal\":[],\"description\":\"" +
		strings.Repeat("0.", documentChunkThreshold) + "汉\U00020000\",\"n\":9007199254740993}\n"
	header, err := json.Marshal(map[string]any{
		"libraryId": id, "waveId": name, "expectedRevision": rev, "contentBytes": len(content),
		"document": map[string]any{"hscale": 1.5, "waveEditMode": "insert"},
	})
	if err != nil {
		t.Fatal(err)
	}
	frame := string(header) + "\n" + content
	patch := func(body string, status int, chunked bool) {
		t.Helper()
		req, err := http.NewRequest(http.MethodPatch, url+"?ack=1", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", waveDocumentMediaType)
		if chunked {
			req.ContentLength = -1
		}
		res, err := server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if !strings.Contains(res.Header.Get("Accept-Patch"), waveDocumentMediaType) {
			t.Fatal("document upload format not advertised")
		}
		if res.StatusCode != status {
			msg, _ := io.ReadAll(io.LimitReader(res.Body, 256))
			t.Fatalf("PATCH got %d, want %d: %s", res.StatusCode, status, msg)
		}
		if status == http.StatusOK {
			var ack struct {
				Document map[string]any
			}
			if err := json.NewDecoder(res.Body).Decode(&ack); err != nil ||
				intValue(ack.Document["revision"], -1) != rev+1 || ack.Document["content"] != nil {
				t.Fatal("invalid framed PATCH acknowledgement", err)
			}
		}
	}
	patch(frame[:len(frame)-1], 400, false)
	patch(frame, 200, false)
	patch(frame, 409, true)
	got := requestJSON(t, http.MethodGet, url+"?libraryId="+urlQueryEscape(id)+"&waveId="+urlQueryEscape(name), nil)
	updated := got["document"].(map[string]any)
	if updated["content"] != content || updated["hscale"] != 1.5 || updated["waveEditMode"] != "insert" ||
		intValue(updated["revision"], -1) != rev+1 {
		t.Fatal("framed PATCH changed content, metadata or revision")
	}
}

func TestWaveDocumentHTTPRoundTrip(t *testing.T) {
	root := t.TempDir()
	htmlName := "VisualWaveDrom.html"
	if err := os.WriteFile(filepath.Join(root, htmlName), []byte("<!doctype html><title>test</title>"), 0o644); err != nil {
		t.Fatal(err)
	}
	libraryPath := filepath.Join(root, "Wave", "test-library", "library.sqlite")
	if err := newSQLiteStore().writeLibrary(libraryPath, testLibrary(defaultWaveDocument)); err != nil {
		t.Fatal(err)
	}
	tempDir := filepath.Join(root, ".tmp")
	configuration := config{
		rootDir: root, htmlName: htmlName, htmlPath: filepath.Join(root, htmlName),
		configuredLibrary: libraryPath, configuredName: "test-library",
		waveDir: filepath.Join(root, "Wave"), tempDir: tempDir,
		statePath: filepath.Join(tempDir, ".visualwavedrom-state.json"),
		noOpen:    true, port: 0,
	}
	instance, err := newService(configuration)
	if err != nil {
		t.Fatal(err)
	}
	defer instance.cleanupTemporaryFiles()
	server := httptest.NewServer(instance.routes())
	defer server.Close()

	info := requestJSON(t, http.MethodGet, server.URL+"/api/server-info", nil)
	if info["systemPresetConfig"] != true || intValue(info["serviceAPIVersion"], 0) != serviceAPIVersion {
		t.Fatalf("service must advertise current preset support: %#v", info)
	}

	summary := requestJSON(t, http.MethodGet,
		server.URL+"/api/wave-library?summary=1&file=test-library", nil)
	documents := summary["documents"].([]any)
	if len(documents) != 1 {
		t.Fatalf("expected one default document, got %d", len(documents))
	}
	waveID := documents[0].(map[string]any)["name"].(string)
	libraryID := summary["libraryId"].(string)
	loaded := requestJSON(t, http.MethodGet, server.URL+"/api/wave-document?libraryId="+
		urlQueryEscape(libraryID)+"&waveId="+urlQueryEscape(waveID), nil)
	document := loaded["document"].(map[string]any)
	sourceBefore, err := instance.store.readDocument(libraryPath, waveID)
	if err != nil {
		t.Fatal(err)
	}
	payload := map[string]any{
		"libraryId": libraryID, "waveId": waveID,
		"expectedRevision": document["revision"],
		"document": map[string]any{
			"content": document["content"], "hscale": 1.5, "waveEditMode": "modify",
		},
	}
	saved := requestJSON(t, http.MethodPatch, server.URL+"/api/wave-document", payload)
	if saved["ok"] != true {
		t.Fatalf("unexpected save response: %#v", saved)
	}
	savedDocument := saved["document"].(map[string]any)
	if savedDocument["hscale"] != 1.5 || intValue(savedDocument["revision"], -1) != 1 {
		t.Fatalf("document was not updated: %#v", savedDocument)
	}
	sourceUnsaved, err := instance.store.readDocument(libraryPath, waveID)
	if err != nil {
		t.Fatal(err)
	}
	if sourceUnsaved["hscale"] != sourceBefore["hscale"] ||
		intValue(sourceUnsaved["revision"], -1) != intValue(sourceBefore["revision"], -1) {
		t.Fatalf("editing changed the Wave source before explicit save: %#v", sourceUnsaved)
	}
	workingPath := instance.libraryPathByID(libraryID)
	if relative, relativeErr := filepath.Rel(tempDir, workingPath); relativeErr != nil ||
		strings.HasPrefix(relative, "..") {
		t.Fatalf("working library is outside .tmp: %q", workingPath)
	}
	committed := requestJSON(t, http.MethodPost, server.URL+"/api/wave-library-commit",
		map[string]any{"libraryId": libraryID})
	if committed["ok"] != true {
		t.Fatalf("unexpected commit response: %#v", committed)
	}
	sourceSaved, err := instance.store.readDocument(libraryPath, waveID)
	if err != nil {
		t.Fatal(err)
	}
	if sourceSaved["hscale"] != 1.5 || intValue(sourceSaved["revision"], -1) != 1 {
		t.Fatalf("explicit save did not update the Wave source: %#v", sourceSaved)
	}
	if _, err = os.Stat(filepath.Join(root, "Wave", ".visualwavedrom-state.json")); !os.IsNotExist(err) {
		t.Fatalf("runtime state leaked into Wave: %v", err)
	}
	payload["expectedRevision"] = 1
	ack := requestJSON(t, http.MethodPatch, server.URL+"/api/wave-document?ack=1", payload)
	metadata := ack["document"].(map[string]any)
	if _, exists := metadata["content"]; exists || intValue(metadata["revision"], -1) != 2 || metadata["name"] != waveID {
		t.Fatalf("expected compact acknowledgement, got %#v", metadata)
	}
	stillLoaded := requestJSON(t, http.MethodGet, server.URL+"/api/wave-document?libraryId="+
		urlQueryEscape(libraryID)+"&waveId="+urlQueryEscape(waveID), nil)
	if stillLoaded["document"].(map[string]any)["content"] != document["content"] {
		t.Fatal("compact acknowledgement changed stored content")
	}
}

func TestNewLibraryStaysInTemporaryWorkspaceUntilExplicitSave(t *testing.T) {
	root := t.TempDir()
	htmlName := "VisualWaveDrom.html"
	if err := os.WriteFile(filepath.Join(root, htmlName), []byte("<!doctype html><title>test</title>"), 0o644); err != nil {
		t.Fatal(err)
	}
	libraryPath := filepath.Join(root, "Wave", "new-library", "library.sqlite")
	tempDir := filepath.Join(root, ".tmp")
	instance, err := newService(config{
		rootDir: root, htmlName: htmlName, htmlPath: filepath.Join(root, htmlName),
		configuredLibrary: libraryPath, configuredName: "new-library",
		waveDir: filepath.Join(root, "Wave"), tempDir: tempDir,
		statePath: filepath.Join(tempDir, ".visualwavedrom-state.json"),
		noOpen:    true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer instance.cleanupTemporaryFiles()
	if _, err = os.Stat(libraryPath); !os.IsNotExist(err) {
		t.Fatalf("service startup created a formal Wave library: %v", err)
	}
	server := httptest.NewServer(instance.routes())
	defer server.Close()
	info := requestJSON(t, http.MethodGet, server.URL+"/api/server-info", nil)
	libraryID := stringValue(info["currentLibraryId"])
	if libraryID == "" {
		t.Fatal("temporary default library has no id")
	}
	requestJSON(t, http.MethodGet, server.URL+"/api/wave-library?libraryId="+urlQueryEscape(libraryID), nil)
	if _, err = os.Stat(libraryPath); !os.IsNotExist(err) {
		t.Fatalf("reading the temporary library created a formal Wave library: %v", err)
	}
	loaded := requestJSON(t, http.MethodGet, server.URL+"/api/wave-library?libraryId="+
		urlQueryEscape(libraryID), nil)
	documents, ok := loaded["documents"].([]any)
	if !ok || len(documents) == 0 {
		t.Fatalf("temporary default library has no document: %#v", loaded)
	}
	document := documents[0].(map[string]any)
	waveID := stringValue(document["name"])
	requestJSON(t, http.MethodPatch, server.URL+"/api/wave-document", map[string]any{
		"libraryId": libraryID, "waveId": waveID,
		"expectedRevision": document["revision"],
		"document": map[string]any{
			"name": waveID, "content": document["content"], "hscale": 2,
			"waveEditMode": document["waveEditMode"], "savedAt": isoNow(),
		},
	})
	requestJSON(t, http.MethodGet, server.URL+"/api/wave-libraries", nil)
	reloaded := requestJSON(t, http.MethodGet, server.URL+"/api/wave-document?libraryId="+
		urlQueryEscape(libraryID)+"&waveId="+urlQueryEscape(waveID), nil)
	reloadedDocument := reloaded["document"].(map[string]any)
	if reloadedDocument["hscale"] != 2.0 {
		t.Fatalf("library listing reset the temporary draft: %#v", reloadedDocument)
	}
	committed := requestJSON(t, http.MethodPost, server.URL+"/api/wave-library-commit",
		map[string]any{"libraryId": libraryID})
	if committed["ok"] != true || !instance.store.isLibraryFile(libraryPath) {
		t.Fatalf("explicit save did not create the formal library: %#v", committed)
	}
}

func requestJSON(t *testing.T, method, address string, payload any) map[string]any {
	t.Helper()
	var body io.Reader
	if payload != nil {
		data, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		body = bytes.NewReader(data)
	}
	request, err := http.NewRequest(method, address, body)
	if err != nil {
		t.Fatal(err)
	}
	if payload != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	var result map[string]any
	if err = json.NewDecoder(response.Body).Decode(&result); err != nil {
		t.Fatal(err)
	}
	if response.StatusCode >= 400 {
		t.Fatalf("HTTP %d: %#v", response.StatusCode, result)
	}
	return result
}

func urlQueryEscape(value string) string {
	return url.QueryEscape(value)
}
