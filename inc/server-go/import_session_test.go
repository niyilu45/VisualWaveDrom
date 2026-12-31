package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func sharedImportTestManager(t *testing.T) *importManager {
	t.Helper()
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	manager := newImportManager(root)
	if python := manager.pythonRuntime(); !python.Available {
		t.Skip(python.Error)
	}
	return manager
}

func sharedImportRun(t *testing.T, manager *importManager, folder string, paths []any) map[string]any {
	t.Helper()
	preset, err := normalizeCollectionPreset(map[string]any{"paths": paths, "commDly": 2})
	if err != nil {
		t.Fatal(err)
	}
	search, err := searchCollectionFiles(folder, manager.rootDir, preset, map[string]string{}, runTestCollectionRegexSearch, manager)
	if err != nil {
		t.Fatal(err)
	}
	instance := &service{config: config{rootDir: manager.rootDir}, imports: manager}
	search = instance.rememberCollectionSearch(search)
	result, err := instance.importCollectionFiles(context.Background(), folder, search.Preset, map[string]string{}, search.SearchToken, "")
	if err != nil {
		t.Fatal(err)
	}
	return result
}

func TestCollectionSignalDelayRoundTrip(t *testing.T) {
	input := map[string]any{
		"delaySummary": map[string]any{"rx": -1.5, "tx": 3},
		"signalDelays": map[string]any{"sig_I": 0, "sig_Q": "{$tx}"},
		"paths": []any{
			map[string]any{"usrGen": map[string]any{"name": "sig", "grepKeys": "iq.txt", "dly": "{$rx}"}},
			map[string]any{"usrGen": map[string]any{"name": "other", "grepKeys": "other.txt"}},
			map[string]any{"usrGen": map[string]any{"name": "both", "multiWave": []any{"sig_I", "sig_Q"}, "dly": 0.5}},
		},
	}
	preset, err := normalizeCollectionPreset(input)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	path, err := saveCollectionPreset(filepath.Join(dir, "delays.json"), dir, preset)
	if err != nil {
		t.Fatal(err)
	}
	restored, _, err := loadCollectionPreset(path, dir)
	if err != nil {
		t.Fatal(err)
	}
	if restored.signalDelay("sig_I", 0) != 0 || restored.signalDelay("sig_Q", 0) != 3 ||
		restored.signalDelay("sig", 0) != -1.5 || restored.signalDelay("other", 1) != 0 ||
		restored.signalDelay("both", 2) != 0.5 || restored.SignalDelays["sig_Q"].ref != "{$tx}" ||
		restored.Paths[0].UsrGen.Dly.ref != "{$rx}" {
		t.Fatal("independent signal delays or their references lost on reload")
	}
	for _, invalid := range []any{"{$missing}", 0.25, nil} {
		input["signalDelays"] = map[string]any{"sig_I": invalid}
		if _, err := normalizeCollectionPreset(input); err == nil {
			t.Fatalf("accepted invalid signal delay %v", invalid)
		}
	}
}

func TestSharedTextFileDifferentSequenceModes(t *testing.T) {
	manager := sharedImportTestManager(t)
	folder := t.TempDir()
	file := filepath.Join(folder, "same.txt")
	if err := os.WriteFile(file, []byte("0 10\n2 20\n4 30\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(folder, "other.txt"), []byte("10\n20\n"), 0600); err != nil {
		t.Fatal(err)
	}
	rule := func(name string, seq bool, delay int) any {
		return map[string]any{"usrGen": map[string]any{
			"grepKeys": `^same\.txt$`, "name": name, "hasSeq": seq, "dly": delay}}
	}
	paths := []any{rule("indexed", true, 1), map[string]any{"usrGen": map[string]any{"grepKeys": `^other\.txt$`, "name": "other", "hasSeq": false}}, rule("copy", true, -3), rule("automatic", false, 0)}
	result := sharedImportRun(t, manager, folder, paths)
	if result["uniqueFileCount"] != 2 || result["reusedFileCount"] != 2 {
		t.Fatalf("groups: %#v", result)
	}
	updates := result["updates"].([]map[string]any)
	names := []string{}
	for _, update := range updates {
		names = append(names, stringValue(update["signal"]))
	}
	if !reflect.DeepEqual(names, []string{"indexed", "other", "copy", "automatic_I", "automatic_Q"}) {
		t.Fatal(names)
	}
	if !reflect.DeepEqual(updates[0]["samples"], []any{float64(10), float64(10), float64(20), float64(20), float64(30)}) {
		t.Fatal(updates[0])
	}
	if !reflect.DeepEqual(updates[3]["samples"], []any{float64(0), float64(2), float64(4)}) {
		t.Fatal(updates[3])
	}
	if updates[0]["dly"] != float64(1) || updates[2]["dly"] != float64(-3) {
		t.Fatal("delay options leaked")
	}
	files := result["files"].([]map[string]any)
	for _, index := range []int{0, 2, 3} {
		if files[index]["sourceLoads"].(map[string]int)["text"] != 1 {
			t.Fatal(files[index])
		}
	}
	if err := os.WriteFile(file, []byte("0 100\n2 200\n4 300\n"), 0600); err != nil {
		t.Fatal(err)
	}
	second := sharedImportRun(t, manager, folder, paths)["updates"].([]map[string]any)
	if second[0]["samples"].([]any)[0] != float64(100) {
		t.Fatal("a later import reused stale file contents")
	}
}

func TestSharedBatchWorkerReadsFreshDataAndRecovers(t *testing.T) {
	manager := sharedImportTestManager(t)
	python := manager.pythonRuntime()
	worker := &importBatchWorker{}
	defer worker.close()
	ctx := context.WithValue(context.Background(), collectionReadScopeKey{}, &collectionReadScope{worker: worker})
	path := filepath.Join(t.TempDir(), "采样.txt")
	mapping := importMapping{SourcePath: path, Parser: "parse_single_column", Options: map[string]any{"hasIndex": false}}
	check := func(value int) {
		t.Helper()
		if err := os.WriteFile(path, []byte(fmt.Sprintf("%d\n", value)), 0600); err != nil {
			t.Fatal(err)
		}
		result, err := manager.runParserContext(ctx, mapping, python)
		if err != nil || !reflect.DeepEqual(result["samples"], []any{float64(value)}) {
			t.Fatalf("sample %d: %v %#v", value, err, result)
		}
	}
	check(12)
	first := worker.parser
	check(45)
	if first == nil || worker.parser != first {
		t.Fatal("built-in parser process not reused")
	}
	missing := mapping
	missing.SourcePath += ".missing"
	if _, err := manager.runParserContext(ctx, missing, python); err == nil || worker.parser != nil || first.command.ProcessState == nil {
		t.Fatal("failed parser process was not retired")
	}
	check(77)
}

func TestSharedBatchIndependentFilesKeepPresetOrder(t *testing.T) {
	manager := sharedImportTestManager(t)
	folder := t.TempDir()
	const count = collectionParserWorkers + 4
	var paths []any
	for i := 0; i <= count; i++ {
		id := i % count
		if i < count {
			file := filepath.Join(folder, fmt.Sprintf("case%d.txt", id))
			if err := os.WriteFile(file, []byte(fmt.Sprintf("%d\n%d\n", id+10, id+20)), 0600); err != nil {
				t.Fatal(err)
			}
		}
		paths = append(paths, map[string]any{"usrGen": map[string]any{
			"grepKeys": fmt.Sprintf("^case%d[.]txt$", id), "name": fmt.Sprintf("signal%d", i), "hasSeq": false,
		}})
	}
	result := sharedImportRun(t, manager, folder, paths)
	updates := result["updates"].([]map[string]any)
	if len(updates) != count+1 || result["uniqueFileCount"] != count || result["reusedFileCount"] != 1 {
		t.Fatalf("unexpected update count: %d, files: %v", len(updates), result["uniqueFileCount"])
	}
	for i, update := range updates {
		want := []any{float64(i%count + 10), float64(i%count + 20)}
		if update["signal"] != fmt.Sprintf("signal%d", i) || !reflect.DeepEqual(update["samples"], want) {
			t.Fatalf("update %d: %#v", i, update)
		}
	}
}

func TestSharedMatchChecksEveryRuleFolder(t *testing.T) {
	root := canonicalExistingPath(t.TempDir())
	path := filepath.Join(root, "same.txt")
	if err := os.WriteFile(path, []byte("1\n"), 0600); err != nil {
		t.Fatal(err)
	}
	rules := []collectionCompiledRule{{entryIndex: 0, searchPath: root}, {entryIndex: 1, searchPath: root}}
	run := func(request collectionRegexSearchRequest) (collectionRegexSearchResponse, error) {
		return collectionRegexSearchResponse{VisitedFiles: 1, Matches: []collectionRegexMatchGroup{
			{EntryIndex: 0, Paths: []string{path}}, {EntryIndex: 1, Paths: []string{path}},
		}}, nil
	}
	result := collectionSearchResult{Entries: make([]collectionSearchEntry, 2)}
	if err := scanCollectionFiles(root, rules, &result, run); err != nil {
		t.Fatal(err)
	}
	if len(result.Entries[1].Matches) != 1 || !reflect.DeepEqual(result.Entries[0].Matches, result.Entries[1].Matches) {
		t.Fatal("repeated match lost the original metadata")
	}
	rules[1].searchPath = filepath.Join(root, "other")
	if err := scanCollectionFiles(root, rules, &result, run); err == nil {
		t.Fatal("second rule accepted a cached match from another directory")
	}
}

func TestSharedSourceChangedWhileQueued(t *testing.T) {
	root := canonicalExistingPath(t.TempDir())
	path := filepath.Join(root, "same.txt")
	if err := os.WriteFile(path, []byte("1\n"), 0600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	match := collectionFileMatch{Path: path, Size: info.Size(), ModifiedAt: info.ModTime().UTC().Format(timeFormatRFC3339Nano)}
	search := collectionSearchResult{RootPath: root, Ready: true, ResultCount: 2, Entries: []collectionSearchEntry{
		{Matches: []collectionFileMatch{match}}, {Matches: []collectionFileMatch{match}},
	}}
	if err := validateCachedCollectionFiles(search); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("1\n2\n"), 0600); err != nil {
		t.Fatal(err)
	}
	results := make([]collectionImportEntryResult, 2)
	instance := &service{}
	instance.parseCollectionImportGroup(context.Background(), importCatalog{}, search, collectionPreset{},
		search.Entries, []int{0, 1}, results, "", pythonRuntime{}, nil)
	for _, row := range results {
		if row.err == nil || !strings.Contains(row.err.Error(), "重新搜索") || len(row.updates) != 0 {
			t.Fatalf("expected a request to repeat the search, got %+v", row)
		}
	}
}

func TestCollectionFirstArrayLongerThanPreview(t *testing.T) {
	folder := t.TempDir()
	path := filepath.Join(folder, "array.txt")
	input := "\uFEFF# samples\n" + strings.Repeat("2 10\n", 300) + strings.Repeat("3 20\n", 300)
	if err := os.WriteFile(path, []byte(input), 0600); err != nil {
		t.Fatal(err)
	}
	scope := newCollectionReadScope()
	match := collectionFileMatch{Path: path, FileName: "array.txt"}
	for _, indexed := range []bool{true, false} {
		rule := effectiveCollectionPresetPath(collectionRuleConfig{Name: "arr", HasSeq: &indexed}, collectionRuleConfig{})
		_, entry, err := scope.prepare(rule, match, nil)
		if err != nil {
			t.Fatal(err)
		}
		if indexed && (len(entry.OutputNames) != 300 || entry.OutputNames[299] != "arr_299") {
			t.Fatal(entry.OutputNames)
		}
		if !indexed && !reflect.DeepEqual(entry.OutputNames, []string{"arr_I", "arr_Q"}) {
			t.Fatal(entry.OutputNames)
		}
	}
}

func TestCollectionRegexSearchUTF8(t *testing.T) {
	t.Setenv("PYTHONIOENCODING", "gbk")
	manager := sharedImportTestManager(t)
	folder := filepath.Join(t.TempDir(), "数据 目录")
	if err := os.Mkdir(folder, 0700); err != nil {
		t.Fatal(err)
	}
	name := "信号.txt"
	if err := os.WriteFile(filepath.Join(folder, name), []byte("1\n"), 0600); err != nil {
		t.Fatal(err)
	}
	result, err := manager.runCollectionRegexSearch(collectionRegexSearchRequest{
		RootPath: folder, ScanRoots: []string{folder},
		Rules:           []collectionRegexSearchRule{{SearchPath: folder, Pattern: `^信号\.txt$`}},
		MaxVisitedFiles: 10, MaxMatchesPerRule: 10,
	})
	if err != nil || len(result.Matches) != 1 || len(result.Matches[0].Paths) != 1 ||
		filepath.Base(result.Matches[0].Paths[0]) != name {
		t.Fatalf("Unicode regex search: %#v, %v", result, err)
	}
}

func TestCollectionRegexBucketsPreservePythonMatches(t *testing.T) {
	manager := sharedImportTestManager(t)
	root := t.TempDir()
	sub := filepath.Join(root, "sub")
	if err := os.Mkdir(sub, 0700); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"ch.txt", "ch1.txt", "ch10.txt", "other.bin", "sub/ch1.txt"} {
		if err := os.WriteFile(filepath.Join(root, path), []byte("1\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	cases := []struct{ dir, pattern, want string }{
		{root, "^ch1[.]txt$", "ch1.txt"},
		{root, "^ch10[.]txt$", "ch10.txt"},
		{root, "^ch1[.]txt$", "ch1.txt"},
		{sub, "^ch1[.]txt$", "ch1.txt"},
		{root, "^ch9?[.]txt$", "ch.txt"},
		{root, "^ch9*[.]txt$", "ch.txt"},
		{root, "^ch9{0}[.]txt$", "ch.txt"},
		{root, "^absent$|^other", "other.bin"},
		{root, "(?i)^CH1[.]TXT$", "ch1.txt"},
		{root, "(?x)^ch 10", "ch10.txt"},
		{root, "her[.]bin$", "other.bin"},
		{root, "^ch(?!1)[.]txt$", "ch.txt"},
	}
	req := collectionRegexSearchRequest{
		RootPath: root, ScanRoots: []string{root, sub},
		MaxVisitedFiles: 5, MaxMatchesPerRule: 1,
	}
	for i, tc := range cases {
		req.Rules = append(req.Rules, collectionRegexSearchRule{EntryIndex: i, SearchPath: tc.dir, Pattern: tc.pattern})
	}
	res, err := manager.runCollectionRegexSearch(req)
	if err != nil || res.VisitedFiles != 5 || len(res.Matches) != len(cases) {
		t.Fatalf("regex search: %+v, %v", res, err)
	}
	for i, tc := range cases {
		got := res.Matches[i]
		if got.EntryIndex != i || len(got.Paths) != 1 || collectionPathKey(got.Paths[0]) != collectionPathKey(filepath.Join(tc.dir, tc.want)) {
			t.Fatalf("pattern %q in %s: %+v, want %s", tc.pattern, tc.dir, got, tc.want)
		}
	}
}

func TestParallelPreviewKeepsRuleOrderAndErrors(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"a", "b", "c"} {
		if err := os.WriteFile(filepath.Join(root, name+".txt"), []byte("0 1\n1 2\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	rules := []any{}
	for i, name := range []string{"a", "missing", "c", "b", "a", "c"} {
		cfg := map[string]any{"grepKeys": "^" + name + "[.]txt$", "name": fmt.Sprintf("sig%d", i), "importMode": "single", "hasSeq": i == 0}
		if i == 2 {
			cfg["headerRow"], cfg["importMode"] = 99, "table"
		}
		rules = append(rules, map[string]any{"usrGen": cfg})
	}
	preset, err := normalizeCollectionPreset(map[string]any{"paths": rules})
	if err != nil {
		t.Fatal(err)
	}
	res, err := searchCollectionFiles(root, root, preset, nil, runTestCollectionRegexSearch)
	if err != nil || res.ResultCount != 4 || len(res.Entries) != len(rules) {
		t.Fatalf("preview: %d matches, %v", res.ResultCount, err)
	}
	for i, status := range []string{"matched", "missing", "config-error", "matched", "matched", "matched"} {
		entry := res.Entries[i]
		if entry.Index != i || entry.Status != status || entry.HasSeq != (i == 0) || entry.Name != fmt.Sprintf("sig%d", i) {
			t.Fatalf("preview %d: %+v", i, entry)
		}
	}
}

func TestSharedCSVColumnOptionsAndUTF8(t *testing.T) {
	t.Setenv("PYTHONIOENCODING", "gbk")
	manager := sharedImportTestManager(t)
	folder := t.TempDir()
	if err := os.WriteFile(filepath.Join(folder, "same.csv"), []byte("time,a,b\n0,10,20\n1,11,21\n"), 0600); err != nil {
		t.Fatal(err)
	}
	rule := func(name, source string) any {
		return map[string]any{"usrGen": map[string]any{"grepKeys": `^same\.csv$`, "importMode": "table", "headerRow": 1,
			"columns": []any{map[string]any{"source": "time", "enabled": false}, map[string]any{"source": "a", "enabled": source == "a", "name": name}, map[string]any{"source": "b", "enabled": source == "b", "name": name}}}}
	}
	result := sharedImportRun(t, manager, folder, []any{rule("甲", "a"), rule("乙", "b")})
	updates := result["updates"].([]map[string]any)
	if len(updates) != 2 || updates[0]["signal"] != "甲" || updates[1]["signal"] != "乙" {
		t.Fatal(updates)
	}
	for _, file := range result["files"].([]map[string]any) {
		if file["sourceLoads"].(map[string]int)["text"] != 1 {
			t.Fatal(file)
		}
	}
	if !reflect.DeepEqual(updates[1]["samples"], []any{float64(20), float64(21)}) {
		t.Fatal(updates[1])
	}
}

func TestSharedNPYDifferentSequenceModesAndRelease(t *testing.T) {
	manager := sharedImportTestManager(t)
	python := manager.pythonRuntime()
	if err := exec.Command(python.Command, append(python.PrefixArgs, "-c", "import numpy")...).Run(); err != nil {
		t.Skip("NumPy unavailable")
	}
	folder := t.TempDir()
	path := filepath.Join(folder, "same.npy")
	if output, err := exec.Command(python.Command, append(python.PrefixArgs, "-c", "import numpy as n,sys; n.save(sys.argv[1],n.array([[0,10],[2,20],[4,30]]))", path)...).CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, output)
	}
	rule := func(name string, seq bool) any {
		return map[string]any{"usrGen": map[string]any{"grepKeys": `^same\.npy$`, "name": name, "hasSeq": seq}}
	}
	result := sharedImportRun(t, manager, folder, []any{rule("array", false), rule("sequence", true)})
	updates := result["updates"].([]map[string]any)
	if len(updates) != 3 || updates[0]["signal"] != "array_0" || updates[2]["signal"] != "sequence" {
		t.Fatal(updates)
	}
	if !reflect.DeepEqual(updates[2]["samples"], []any{float64(10), float64(10), float64(20), float64(20), float64(30)}) {
		t.Fatal(updates[2])
	}
	for _, file := range result["files"].([]map[string]any) {
		if file["sourceLoads"].(map[string]int)["npy"] != 1 {
			t.Fatal(file)
		}
	}
	if err := os.Rename(path, path+".closed"); err != nil {
		t.Fatalf("NPY file is still held open after import: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	session, err := manager.startParserSession(ctx, python)
	if err != nil {
		t.Fatal(err)
	}
	cancel()
	session.close()
	if session.command.ProcessState == nil {
		t.Fatal("cancelled parser session was not reaped")
	}
}

func TestSharedParserErrorKeepsRawSourceAvailable(t *testing.T) {
	manager := sharedImportTestManager(t)
	folder := t.TempDir()
	path := filepath.Join(folder, "invalid-sequence.txt")
	if err := os.WriteFile(path, []byte("0.5 10\n1.5 20\n"), 0600); err != nil {
		t.Fatal(err)
	}
	session, err := manager.startParserSession(context.Background(), manager.pythonRuntime())
	if err != nil {
		t.Fatal(err)
	}
	defer session.close()
	_, err = session.run(importMapping{SourcePath: path, Parser: "parse_index_data", Options: map[string]any{"hasIndex": true}})
	if err == nil {
		t.Fatal("invalid sequence was accepted")
	}
	result, err := session.run(importMapping{SourcePath: path, Parser: "parse_single_column", Options: map[string]any{"hasIndex": false}})
	if err != nil || !boolValue(result["complexDetected"], false) || session.loads["text"] != 1 {
		t.Fatalf("%v %#v %#v", err, result, session.loads)
	}
}

func TestSharedParserCancellationInterruptsRead(t *testing.T) {
	manager := sharedImportTestManager(t)
	path := filepath.Join(t.TempDir(), "waiting.py")
	if err := os.WriteFile(path, []byte("import sys,time\nfor line in sys.stdin.buffer:\n time.sleep(30)\n"), 0600); err != nil {
		t.Fatal(err)
	}
	manager.fileProcPath = path
	ctx, cancel := context.WithCancel(context.Background())
	session, err := manager.startParserSession(ctx, manager.pythonRuntime())
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { _, err := session.run(importMapping{Parser: "waiting"}); done <- err }()
	time.Sleep(100 * time.Millisecond)
	cancel()
	select {
	case err := <-done:
		if err == nil {
			t.Error("cancelled parser returned success")
		}
	case <-time.After(3 * time.Second):
		session.close()
		t.Fatal("cancel did not interrupt parser read")
	}
	session.close()
	if session.command.ProcessState == nil {
		t.Fatal("parser process was not reaped")
	}
}
