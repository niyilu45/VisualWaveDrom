package main

import (
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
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

func TestCacheRetryInterruptedMove(t *testing.T) {
	cfg := isolatedCache(t)
	s, err := newService(cfg)
	if err != nil {
		t.Fatal(err)
	}
	s.rememberLibraryName("before-interruption")
	parent := t.TempDir()
	res, err := s.cacheStatus("save", parent)
	if err != nil {
		t.Fatal(err)
	}
	target := res["target"].(string)
	stage := filepath.Join(target, ".cache-move-2431")
	other := filepath.Join(target, ".cache-move-2432")
	for _, dir := range []string{stage, other} {
		toolTestWrite(t, dir, "operations.sqlite", "interrupted copy")
		toolTestWrite(t, dir, "operations.sqlite-journal", "incomplete journal")
	}
	toolTestWrite(t, stage, "keep.txt", "not cache")
	if err = writeJSONAtomically(cacheLocationPath(cfg.rootDir), map[string]any{
		"installation": cacheInstallation(cfg.rootDir), "parent": "", "next": parent, "stage": filepath.Base(stage),
	}); err != nil {
		t.Fatal(err)
	}
	unlock, err := prepareCache(&cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	if cfg.tempDir != target || cfg.cacheWarning != "" {
		t.Fatal("failed to retry", cfg.tempDir, cfg.cacheWarning)
	}
	s.config = cfg
	if s.readRecentLibraryName() != "before-interruption" {
		t.Fatal("lost original state")
	}
	for _, file := range []string{operationsPath(stage), operationsPath(stage) + "-journal"} {
		if _, e := os.Lstat(file); !os.IsNotExist(e) {
			t.Error("interrupted move left cache data", file, e)
		}
	}
	for _, file := range []string{operationsPath(other), operationsPath(other) + "-journal", filepath.Join(stage, "keep.txt")} {
		if _, e := os.Stat(file); e != nil {
			t.Fatal("unrelated file removed", file, e)
		}
	}
}

func TestCacheRecoverPublishedCopy(t *testing.T) {
	for _, state := range []string{"published", "switched", "source changed", "target changed", "journal", "unpublished", "switched new data"} {
		t.Run(state, func(t *testing.T) {
			cfg := isolatedCache(t)
			from, parent := cfg.tempDir, t.TempDir()
			to, err := cacheDirectory(cfg, parent)
			if err != nil {
				t.Fatal(err)
			}
			if err = os.MkdirAll(to, 0700); err != nil {
				t.Fatal(err)
			}
			if err = os.MkdirAll(from, 0700); err != nil {
				t.Fatal(err)
			}
			oldDB, newDB := operationsPath(from), operationsPath(to)
			if err = writeOperationRecord(from, "keep", "unsaved"); err != nil {
				t.Fatal(err)
			}
			db, err := openOperations(from)
			if err != nil {
				t.Fatal(err)
			}
			_, err = db.Exec("INSERT INTO undo_snapshots VALUES ('open','owner',7,zeroblob(65536))")
			if err == nil {
				_, err = db.Exec("VACUUM INTO ?", newDB)
			}
			db.Close()
			if err != nil {
				t.Fatal(err)
			}
			fingerprint := func(file string) string {
				h, e := hashToolFile(file)
				if e != nil {
					t.Fatal(e)
				}
				return h
			}
			switchDone := strings.HasPrefix(state, "switched")
			record := map[string]any{
				"installation": cacheInstallation(cfg.rootDir), "parent": "", "next": parent,
				"stage": ".cache-move-361", "move": map[string]string{"source": fingerprint(oldDB), "target": fingerprint(newDB)},
			}
			if switchDone {
				delete(record, "next")
				delete(record, "stage")
				record["parent"], record["previous"] = parent, ""
			}
			if err = writeJSONAtomically(cacheLocationPath(cfg.rootDir), record); err != nil {
				t.Fatal(err)
			}
			switch state {
			case "source changed":
				err = writeOperationRecord(from, "keep", "updated")
			case "target changed", "switched new data":
				err = writeOperationRecord(to, "keep", "updated")
			case "journal":
				toolTestWrite(t, to, "operations.sqlite-journal", "in use")
			case "unpublished":
				toolTestWrite(t, filepath.Join(to, ".cache-move-361"), "operations.sqlite", "unpublished")
			}
			if err != nil {
				t.Fatal(err)
			}
			beforeOld, beforeNew := fingerprint(oldDB), fingerprint(newDB)
			unlock, err := prepareCache(&cfg)
			if err != nil {
				t.Fatal(err)
			}
			defer unlock()
			if state != "published" && state != "switched" {
				if fingerprint(oldDB) != beforeOld || fingerprint(newDB) != beforeNew {
					t.Fatal("changed or unconfirmed files were not preserved")
				}
				if (cfg.tempDir == to) != switchDone || cfg.cacheWarning == "" {
					t.Fatalf("wrong fallback: %s %q", cfg.tempDir, cfg.cacheWarning)
				}
				return
			}
			if cfg.tempDir != to || cfg.cacheWarning != "" {
				t.Fatalf("did not finish migration: %s %q", cfg.tempDir, cfg.cacheWarning)
			}
			if _, err = os.Stat(oldDB); !os.IsNotExist(err) {
				t.Fatal("original not retired", err)
			}
			if fingerprint(newDB) != beforeNew {
				t.Fatal("published database rewritten")
			}
			var result string
			if err = readOperationRecord(to, "keep", &result); err != nil || result != "unsaved" {
				t.Fatal("lost draft", result, err)
			}
			db, err = openOperations(to)
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			var bytes int
			if err = db.QueryRow("SELECT length(payload) FROM undo_snapshots WHERE id=7").Scan(&bytes); err != nil || bytes != 65536 {
				t.Fatal("lost undo", bytes, err)
			}
		})
	}
}

func TestCacheReopenAfterActivation(t *testing.T) {
	cfg := isolatedCache(t)
	s, err := newService(cfg)
	if err != nil {
		t.Fatal(err)
	}
	s.rememberLibraryName("ready")
	for _, parent := range []string{t.TempDir(), ""} {
		old := operationsPath(cfg.tempDir)
		if _, err = s.cacheStatus("save", parent); err != nil {
			t.Fatal(err)
		}
		pending, err := readCacheLocation(cfg.rootDir)
		if err != nil || pending.Next == nil || *pending.Next != parent {
			t.Fatal(pending, err)
		}
		// Complete publication but stop before prepareCache retires the old file.
		if err = moveCache(cfg, pending); err != nil {
			t.Fatal(err)
		}
		loc, err := readCacheLocation(cfg.rootDir)
		if err != nil || loc.Move == nil || loc.Previous == nil || loc.Parent != parent {
			t.Fatal(loc, err)
		}
		if _, err = os.Stat(old); err != nil {
			t.Fatal(err)
		}
		for i := 0; i < 2; i++ {
			release, e := prepareCache(&cfg)
			if e != nil {
				t.Fatal(e)
			}
			release()
			current, e := readCacheLocation(cfg.rootDir)
			if e != nil || current.Parent != parent || current.Previous != nil || current.Move != nil || cfg.cacheWarning != "" {
				t.Fatal(current, e, cfg.cacheWarning)
			}
			if _, e = os.Stat(old); !os.IsNotExist(e) {
				t.Fatal("unexpected duplicate", old, e)
			}
			s.config = cfg
			if s.readRecentLibraryName() != "ready" {
				t.Fatal("lost state after restart")
			}
		}
	}
}

func TestCacheStageGuards(t *testing.T) {
	cfg := isolatedCache(t)
	parent := t.TempDir()
	loc := cacheLocation{Next: &parent, Stage: ".cache-move-104"}
	if err := writeCacheLocation(cfg.rootDir, loc); err != nil {
		t.Fatal(err)
	}
	target, err := cacheDirectory(cfg, parent)
	if err != nil {
		t.Fatal(err)
	}
	stage := filepath.Join(target, loc.Stage)
	toolTestWrite(t, stage, "operations.sqlite", "only surviving copy")
	if unlock, e := prepareCache(&cfg); e == nil {
		unlock()
		t.Fatal("created empty source for interrupted move")
	}
	toolTestWrite(t, cfg.tempDir, "operations.sqlite", "")
	if unlock, e := prepareCache(&cfg); e == nil {
		unlock()
		t.Fatal("used truncated source for interrupted move")
	}
	discardCacheStage(target, filepath.Join("..", filepath.Base(target), loc.Stage))
	if data, e := os.ReadFile(operationsPath(stage)); e != nil || string(data) != "only surviving copy" {
		t.Fatal("lost recovery copy", e)
	}
	toolTestWrite(t, target, ".cache-move-105", "not a directory")
	discardCacheStage(target, ".cache-move-105")
	if _, err = os.Stat(filepath.Join(target, ".cache-move-105")); err != nil {
		t.Fatal(err)
	}
	if os.Symlink(stage, filepath.Join(target, ".cache-move-106")) == nil {
		discardCacheStage(target, ".cache-move-106")
		if _, err = os.Stat(operationsPath(stage)); err != nil {
			t.Fatal("followed symlink", err)
		}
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

func TestCacheDraftChunkEdits(t *testing.T) {
	dir := t.TempDir()
	file := draftLibraryPath(dir, "partial", "sample.sqlite")
	store := newSQLiteStore()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	db, err := openOperations(dir)
	check(err)
	check(db.Close())
	const prefix = `{"signal":[{"name":"data","wave":"`
	const tail = `"}]}`
	original := prefix + strings.Repeat("0", 8<<20) + tail
	check(store.writeLibrary(file, testLibrary(original)))
	db, err = store.open(file, false)
	check(err)
	defer db.Close()
	changed := original[:5<<20] + "1" + original[(5<<20)+1:]
	doc, err := prepareDocument(testLibrary(changed).Documents[0], 0)
	check(err)
	tx, err := db.Begin()
	check(err)
	defer tx.Rollback()
	if !samePath(tx.draftDir, dir) {
		t.Fatal("draft space check not on the cache volume", tx.draftDir)
	}
	// Less than a whole buffer is available. Only the changed chunk counts.
	check(checkDraftChunkBudget(tx, doc, documentChunkSize))
	for _, budget := range []int64{documentChunkSize - 1, -1} {
		if err = checkDraftChunkBudget(tx, doc, budget); err != errCacheSpace {
			t.Fatalf("wrong draft admission for %d bytes: %v", budget, err)
		}
	}
	var before, after int
	check(tx.QueryRow("SELECT total_changes()").Scan(&before))
	started := time.Now()
	check(writePreparedDocument(tx, doc, false))
	check(tx.QueryRow("SELECT total_changes()").Scan(&after))
	journal, err := os.Stat(operationsPath(dir) + "-journal")
	check(err)
	t.Logf("chunks=%d written_rows=%d journal_bytes=%d write=%s",
		len(doc.ContentChunks), after-before, journal.Size(), time.Since(started))
	// Only the document metadata and the single modified chunk may change.
	if after-before != 2 {
		t.Errorf("rewrote unchanged chunks: %d changed rows", after-before)
	}
	check(checkDraftChunkBudget(tx, doc, 0))
	// A legacy writer split the same text a character earlier. The draft
	// still reads correctly, but replacing these two chunks costs space.
	first, second := doc.ContentChunks[0], doc.ContentChunks[1]
	_, err = tx.Exec("UPDATE vwd_document_chunks SET content_chunk=CASE chunk_index WHEN 0 THEN ? ELSE ? END WHERE chunk_index IN (0,1)",
		first[:len(first)-1], first[len(first)-1:]+second)
	check(err)
	if err = checkDraftChunkBudget(tx, doc, 2*documentChunkSize-1); err != errCacheSpace {
		t.Fatalf("legacy chunk boundaries ignored: %v", err)
	}
	check(checkDraftChunkBudget(tx, doc, 2*documentChunkSize))
	check(writePreparedDocument(tx, doc, false))
	check(tx.Commit())
	for _, content := range []string{changed, changed[:documentChunkThreshold+100] + tail,
		prefix + "01" + tail, prefix + strings.Repeat("1", documentChunkThreshold) + tail} {
		result, err := store.updateDocument(file, "wave-one", nil, map[string]any{"content": content})
		check(err)
		if result.Status != 200 {
			t.Fatal(result.Status)
		}
		saved, err := store.readDocument(file, "wave-one")
		check(err)
		var chunks int
		check(db.QueryRow("SELECT COUNT(*) FROM vwd_document_chunks").Scan(&chunks))
		wantChunks, _ := splitDocumentContent(content)
		if saved["content"] != content || chunks != len(wantChunks) {
			t.Fatalf("invalid draft after resize: %d bytes, %d chunks", len(content), chunks)
		}
	}
}

func TestCacheDraftOutOfSpace(t *testing.T) {
	dir := t.TempDir()
	store := newSQLiteStore()
	file := draftLibraryPath(dir, "full", "sample.sqlite")
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	ops, err := openOperations(dir)
	check(err)
	_, err = ops.Exec("INSERT INTO undo_snapshots VALUES ('session','owner',1,'undo data')")
	check(err)
	check(ops.Close())
	const tail = `"}]}`
	const head = `{"signal":[{"wave":"`
	original := head + strings.Repeat("0", documentChunkThreshold) + tail
	check(store.writeLibrary(file, testLibrary(original)))
	db, err := store.open(file, false)
	check(err)
	defer db.Close()
	// Force SQLite to stop partway through the extension without filling a disk.
	var pages int
	check(db.QueryRow("PRAGMA page_count").Scan(&pages))
	_, err = db.Exec("PRAGMA max_page_count=" + strconv.Itoa(pages+16))
	check(err)
	next := head + strings.Repeat("1", 4<<20) + tail
	doc, err := prepareDocument(testLibrary(next).Documents[0], 0)
	check(err)
	doc.Revision = 1
	tx, err := db.Begin()
	check(err)
	defer tx.Rollback()
	err = writePreparedDocument(tx, doc, false)
	if err == nil || !strings.Contains(err.Error(), "disk is full") {
		t.Fatalf("expected SQLite disk-full error, got %v", err)
	}
	_ = tx.Rollback()
	check(db.Close())
	saved, err := store.readDocument(file, "wave-one")
	check(err)
	if saved["content"] != original || intValue(saved["revision"], -1) != 0 {
		t.Fatal("failed extension committed a partial draft or changed the revision")
	}
	ops, err = openOperations(dir)
	check(err)
	defer ops.Close()
	var undo string
	check(ops.QueryRow("SELECT payload FROM undo_snapshots WHERE session='session' AND id=1").Scan(&undo))
	if undo != "undo data" {
		t.Fatal("undo payload changed")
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
