package main

import (
	"context"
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
