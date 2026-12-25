package main

import (
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func isolatedCache(t *testing.T) config {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("APPDATA", dir)
	t.Setenv("XDG_CONFIG_HOME", dir)
	return restartTestConfig(t)
}

func TestCacheMoveAndRecover(t *testing.T) {
	cfg := isolatedCache(t)
	lock, err := prepareCache(&cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { lock() }()
	first, err := newService(cfg)
	if err != nil {
		t.Fatal(err)
	}
	working, err := first.ensureWorkingLibrary(cfg.configuredLibrary)
	if err != nil {
		t.Fatal(err)
	}
	lib, err := first.store.readLibrary(working, false)
	if err != nil {
		t.Fatal(err)
	}
	const draft = `{"signal":[{"name":"unfinished","wave":"p..."}]}`
	lib.Documents[0]["content"] = draft
	if err = first.store.writeLibrary(working, lib); err != nil {
		t.Fatal(err)
	}
	cfg.openURL = first.recoveryDetails()["url"]
	first.rememberLibraryName("remembered")
	db, err := openOperations(cfg.tempDir)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec("INSERT INTO undo_snapshots VALUES(?,?,3,zeroblob(200000))", filepath.Base(first.workingDir), "a")
	db.Close()
	if err != nil {
		t.Fatal(err)
	}
	parent := filepath.Join(t.TempDir(), "new folder 缓存")
	res, err := first.cacheStatus("save", parent)
	if err != nil || res["pending"] != true {
		t.Fatal(res, err)
	}
	second := cfg
	unlock, err := prepareCache(&second)
	if err != nil {
		t.Fatal(err)
	}
	unlock()
	if second.tempDir != cfg.tempDir {
		t.Fatal("migrated while running")
	}
	original := cfg.tempDir
	lock()
	lock = func() {}
	cfg.cacheWarning = ""
	release, err := prepareCache(&cfg)
	if err != nil {
		t.Fatal(err)
	}
	lock = release
	if cfg.tempDir != res["target"] || cfg.cacheWarning != "" {
		t.Fatal(cfg.tempDir, cfg.cacheWarning, res)
	}
	if _, err = os.Stat(operationsPath(original)); !os.IsNotExist(err) {
		t.Fatal("old copy left behind")
	}
	recovered, err := newService(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if recovered.imports.tempDir != cfg.tempDir || recovered.readRecentLibraryName() != "remembered" {
		t.Fatal("import/recent library path")
	}
	doc, err := recovered.store.readLibrary(recovered.workingLibraries[normalizedPath(cfg.configuredLibrary)], false)
	if err != nil || doc.Documents[0]["content"] != draft {
		t.Fatal("lost draft", err)
	}
	if _, err = os.Stat(cfg.configuredLibrary); !os.IsNotExist(err) {
		t.Fatal("formal library modified")
	}
	if _, err = recovered.cacheStatus("clean", ""); err != nil {
		t.Fatal(err)
	}
	db, err = openOperations(cfg.tempDir)
	if err != nil {
		t.Fatal(err)
	}
	var n int
	err = db.QueryRow("SELECT length(payload) FROM undo_snapshots WHERE id=3").Scan(&n)
	db.Close()
	if err != nil || n != 200000 {
		t.Fatal("lost undo", err)
	}
	w := httptest.NewRecorder()
	recovered.serveStatic(w, httptest.NewRequest("GET", "http://localhost/.tmp/"+filepath.Base(cacheLocationPath(cfg.rootDir)), nil))
	if w.Code != 404 {
		t.Fatal("exposed settings")
	}
	if _, err = recovered.cacheStatus("save", original); err != nil {
		t.Fatal(err)
	}
	lock()
	lock = func() {}
	release, err = prepareCache(&cfg)
	if err != nil {
		t.Fatal(err)
	}
	lock = release
	if cfg.tempDir != original {
		t.Fatal("reset failed", cfg.tempDir, cfg.cacheWarning)
	}
	if _, err = newService(cfg); err != nil {
		t.Fatal(err)
	}
}

func TestCachePortableCopy(t *testing.T) {
	cfg := isolatedCache(t)
	original, err := newService(cfg)
	if err != nil {
		t.Fatal(err)
	}
	dest := t.TempDir()
	status, err := original.cacheStatus("save", dest)
	if err != nil {
		t.Fatal(err)
	}
	checkCopy := func(t *testing.T) {
		other := restartTestConfig(t)
		settings, err := os.ReadFile(cacheLocationPath(cfg.rootDir))
		if err != nil {
			t.Fatal(err)
		}
		toolTestWrite(t, other.tempDir, filepath.Base(cacheLocationPath(cfg.rootDir)), string(settings))
		unlock, err := prepareCache(&other)
		if err != nil {
			t.Fatal("portable copy did not start", err)
		}
		defer unlock()
		if other.tempDir != filepath.Join(other.rootDir, ".tmp") || other.cacheWarning != "" {
			t.Fatal("copied tool inherited another installation's cache", other.tempDir, other.cacheWarning)
		}
	}
	t.Run("pending", checkCopy)
	unlock, err := prepareCache(&cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	if cfg.tempDir != status["target"] {
		t.Fatal(cfg.cacheWarning)
	}
	t.Run("active", checkCopy)
	// The same installation with a missing drive must not silently start a
	// separate operations database or redirect its old recovery links.
	loc, err := readCacheLocation(cfg.rootDir)
	if err != nil {
		t.Fatal(err)
	}
	loc.Parent = filepath.Join(dest, "offline")
	if err = writeJSONAtomically(cacheLocationPath(cfg.rootDir), loc); err != nil {
		t.Fatal(err)
	}
	if stop, err := prepareCache(&cfg); err == nil {
		stop()
		t.Fatal("missing cache accepted")
	}
	if _, err = os.Stat(loc.Parent); !os.IsNotExist(err) {
		t.Fatal("lost cache replaced")
	}
}

func TestCacheBindLegacyLocation(t *testing.T) {
	cfg := isolatedCache(t)
	parent := t.TempDir()
	before, err := cacheDirectory(cfg, parent)
	if err != nil {
		t.Fatal(err)
	}
	if err = writeJSONAtomically(cacheLocationPath(cfg.rootDir), cacheLocation{Parent: parent}); err != nil {
		t.Fatal(err)
	}
	if stop, err := prepareCache(&cfg); err == nil {
		stop()
		t.Fatal("missing legacy cache accepted")
	}
	if loc, err := readCacheLocation(cfg.rootDir); err != nil || loc.Installation != "" {
		t.Fatal("unavailable legacy cache was rebound", loc, err)
	}
	toolTestWrite(t, before, "operations.sqlite", "existing")
	stop, err := prepareCache(&cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	loc, err := readCacheLocation(cfg.rootDir)
	if err != nil || loc.Installation != cacheInstallation(cfg.rootDir) || loc.Parent != parent || cfg.tempDir != before {
		t.Fatal("legacy cache location changed or not upgraded", loc, err)
	}
}

func TestCacheCleanup(t *testing.T) {
	cfg := isolatedCache(t)
	s, err := newService(cfg)
	if err != nil {
		t.Fatal(err)
	}
	db, err := openOperations(cfg.tempDir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var mode int
	if err = db.QueryRow("PRAGMA auto_vacuum").Scan(&mode); err != nil || mode != 1 {
		t.Fatal("new cache does not shrink", err, mode)
	}
	const alloc = "INSERT INTO undo_snapshots VALUES ('dead','old',1,zeroblob(6291456));DELETE FROM undo_snapshots WHERE session='dead';"
	if _, err = db.Exec(alloc); err != nil {
		t.Fatal(err)
	}
	u, err := measureCache(cfg.tempDir)
	if err != nil || u.Bytes > 1<<20 {
		t.Fatal("delete did not shrink", u, err)
	}
	if _, err = db.Exec("PRAGMA auto_vacuum=NONE;VACUUM;" + alloc); err != nil {
		t.Fatal(err)
	}
	u, err = measureCache(cfg.tempDir)
	if err != nil || u.Unused < 5<<20 {
		t.Fatal(u, err)
	}
	v, _ := toolRecordPath()
	toolTestWrite(t, filepath.Dir(v), filepath.Base(v), "keep")
	files := []string{v + ".1234.tmp", filepath.Join(cfg.tempDir, "version-check-12-34.exe"), filepath.Join(cfg.tempDir, "version-check-456ABC"),
		filepath.Join(cfg.tempDir, "version-check-999-88.exe"), filepath.Join(cfg.tempDir, "custom.sqlite"), filepath.Join(cfg.tempDir, "version-check-backup.exe")}
	for i, file := range files {
		toolTestWrite(t, filepath.Dir(file), filepath.Base(file), "other")
		if i != 3 {
			old := time.Now().Add(-48 * time.Hour)
			if err = os.Chtimes(file, old, old); err != nil {
				t.Fatal(err)
			}
		}
	}
	if _, err = s.cacheStatus("clean", ""); err != nil {
		t.Fatal(err)
	}
	u, err = measureCache(cfg.tempDir)
	if err != nil || u.Bytes > 1<<20 {
		t.Fatal("legacy space not released", u, err)
	}
	for i, file := range append(files, v) {
		if _, e := os.Stat(file); (i < 3) != os.IsNotExist(e) {
			t.Fatal(i, file, e)
		}
	}
}

func TestCacheRejectConflict(t *testing.T) {
	cfg := isolatedCache(t)
	s, err := newService(cfg)
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"relative", cfg.rootDir, cfg.waveDir} {
		if _, err = s.cacheStatus("save", bad); err == nil {
			t.Fatal("accepted", bad)
		}
	}
	req := httptest.NewRequest("POST", "http://localhost/api/cache", strings.NewReader(`{"action":"clean"}`))
	w := httptest.NewRecorder()
	s.handleCache(w, req)
	if w.Code != 403 {
		t.Fatal(w.Code)
	}
	dir := t.TempDir()
	res, err := s.cacheStatus("save", dir)
	if err != nil {
		t.Fatal(err)
	}
	path := operationsPath(res["target"].(string))
	if err = os.WriteFile(path, []byte("do not overwrite"), 0600); err != nil {
		t.Fatal(err)
	}
	lock, err := prepareCache(&cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer lock()
	if cfg.tempDir != s.config.tempDir || cfg.cacheWarning == "" {
		t.Fatal("wrong fallback")
	}
	if b, e := os.ReadFile(path); e != nil || string(b) != "do not overwrite" {
		t.Fatal("overwrote existing file")
	}
}

func TestCacheReserveAndInterruptedImport(t *testing.T) {
	cfg := isolatedCache(t)
	if err := os.MkdirAll(cfg.tempDir, 0700); err != nil {
		t.Fatal(err)
	}
	if checkCacheSpace(cfg.tempDir, 1<<62) == nil {
		t.Fatal("impossible write accepted")
	}
	for _, name := range []string{"visualwavedrom-import-245", "visualwavedrom-table-import-123", "visualwavedrom-import-23", "personal"} {
		folder := filepath.Join(cfg.tempDir, name)
		toolTestWrite(t, folder, "data.txt", "saved")
		if name == "visualwavedrom-import-23" {
			toolTestWrite(t, folder, "keep.txt", "other")
		}
		old := time.Now().Add(-48 * time.Hour)
		for _, p := range []string{filepath.Join(folder, "data.txt"), folder} {
			if err := os.Chtimes(p, old, old); err != nil {
				t.Fatal(err)
			}
		}
	}
	if expiredCacheBytes(cfg, false) != 10 || expiredCacheBytes(cfg, true) != 10 || expiredCacheBytes(cfg, true) != 0 {
		t.Fatal("cleanup estimate mismatch")
	}
	for _, name := range []string{"visualwavedrom-import-23", "personal"} {
		if _, err := os.Stat(filepath.Join(cfg.tempDir, name, "data.txt")); err != nil {
			t.Fatal(err)
		}
	}
}
