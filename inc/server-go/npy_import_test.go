package main

import (
	"context"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestNPYCollectionSearchPreviewAndImport(t *testing.T) {
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	manager := newImportManager(root)
	python := manager.pythonRuntime()
	if !python.Available {
		t.Skip(python.Error)
	}
	probe := exec.Command(python.Command, append(python.PrefixArgs, "-c", "import numpy")...)
	if err := probe.Run(); err != nil {
		t.Skip("NumPy is not installed in this test runtime")
	}
	folder := t.TempDir()
	script := `import numpy as n, sys, os
p=sys.argv[1]
n.save(os.path.join(p,'real.npy'),n.array([0,1,2,2,9],dtype='>i4'))
n.save(os.path.join(p,'array.npy'),n.asfortranarray([[1.,2.],[3.,4.]]))
n.save(os.path.join(p,'complex.npy'),n.array([1+2j,3-4j]))
n.save(os.path.join(p,'indexed.npy'),n.array([[100000,2],[100002,4]]))
n.save(os.path.join(p,'grouped.npy'),n.array([[1,2],[1,3],[3,4],[3,5]],dtype='>i4'))
n.save(os.path.join(p,'partial.npy'),n.array([complex(n.nan,3),complex(7,n.inf)]))
n.save(os.path.join(p,'unsafe.npy'),n.array([object()],dtype=object))
`
	command := exec.Command(python.Command, append(python.PrefixArgs, "-c", script, folder)...)
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("fixture: %v: %s", err, output)
	}
	for _, test := range []struct {
		name     string
		sequence bool
		signals  int
	}{
		{"real", false, 1}, {"array", false, 2}, {"complex", false, 2}, {"indexed", true, 1},
		{"grouped", true, 2}, {"partial", false, 2},
	} {
		t.Run(test.name, func(t *testing.T) {
			preset, err := normalizeCollectionPreset(map[string]any{"paths": []any{map[string]any{"usrGen": map[string]any{
				"folder": ".", "grepKeys": "^" + test.name + `\.npy$`, "name": test.name, "hasSeq": test.sequence}}}})
			if err != nil {
				t.Fatal(err)
			}
			result, err := searchCollectionFiles(folder, root, preset, map[string]string{}, runTestCollectionRegexSearch, manager)
			if err != nil || len(result.Entries) != 1 || result.Entries[0].Status != "matched" {
				t.Fatalf("search: %v %#v", err, result)
			}
			entry := result.Entries[0]
			if entry.Parser != "parse_npy_data" || entry.NPY == nil || len(entry.OutputNames) != test.signals {
				t.Fatalf("entry: %#v", entry)
			}
			instance := &service{config: config{rootDir: root}, imports: manager}
			result = instance.rememberCollectionSearch(result)
			preview, err := instance.previewCollectionSingleFile(folder, result.Preset, map[string]string{}, result.SearchToken, 0, 1, 5)
			if err != nil || intValue(preview["totalLines"], 0) < 2 {
				t.Fatalf("preview: %v %#v", err, preview)
			}
			parsed := instance.parseCollectionEntry(context.Background(), manager.listSchemes(), result, entry, result.Preset.Paths[0])
			if parsed.err != nil || len(parsed.updates) != test.signals {
				t.Fatalf("import: %v %#v", parsed.err, parsed.updates)
			}
			for index, update := range parsed.updates {
				if stringValue(update["signal"]) != entry.OutputNames[index] {
					t.Fatalf("name mismatch: %#v %#v", update, entry.OutputNames)
				}
			}
			if test.name == "real" && stringValue(parsed.updates[0]["wave"]) != "===.=" {
				t.Fatalf("values treated as WaveDrom symbols: %#v", parsed.updates)
			}
			if test.name == "indexed" && parsed.updates[0]["changePoints"] == nil {
				t.Fatal("large leading unknown span was materialized")
			}
			if test.name == "partial" && (parsed.updates[0]["wave"] != "x=" || parsed.updates[1]["wave"] != "=x") {
				t.Fatalf("valid complex components lost: %#v", parsed.updates)
			}
		})
	}
	preset, _ := normalizeCollectionPreset(map[string]any{"paths": []any{map[string]any{"usrGen": map[string]any{"grepKeys": `^unsafe\.npy$`, "name": "unsafe"}}}})
	result, err := searchCollectionFiles(folder, root, preset, map[string]string{}, runTestCollectionRegexSearch, manager)
	if err != nil || result.Entries[0].Status != "config-error" {
		t.Fatalf("unsafe object array: %v %#v", err, result)
	}
}
