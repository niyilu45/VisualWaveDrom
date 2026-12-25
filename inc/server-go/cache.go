package main

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
)

// The pointer lives outside the movable database. A pending choice is applied
// only while no process from this installation can be using the old location.
type cacheLocation struct {
	Installation string  `json:"installation,omitempty"`
	Parent       string  `json:"parent"`
	Next         *string `json:"next,omitempty"`
}

func cacheLocationPath(root string) string {
	return filepath.Join(root, ".tmp", "cache-"+runtime.GOOS+".json")
}

func cacheInstallation(root string) string {
	id := sha256.Sum256([]byte(normalizedPath(canonicalExistingPath(root))))
	return fmt.Sprintf("VisualWaveDrom-%x", id[:8])
}

func writeCacheLocation(root string, loc cacheLocation) error {
	loc.Installation = cacheInstallation(root)
	return writeJSONAtomically(cacheLocationPath(root), loc)
}

func readCacheLocation(root string) (cacheLocation, error) {
	var location cacheLocation
	f, err := os.Open(cacheLocationPath(root))
	if errors.Is(err, os.ErrNotExist) {
		return location, nil
	}
	if err != nil {
		return location, err
	}
	defer f.Close()
	err = decodeSingleJSON(io.LimitReader(f, 32768), &location)
	// A portable copy must not execute the original's pending move or expect
	// its disk to be attached. Older settings did not carry an installation ID.
	if err == nil && location.Installation != "" && location.Installation != cacheInstallation(root) {
		return cacheLocation{}, nil
	}
	return location, err
}

func cacheDirectory(cfg config, parent string) (string, error) {
	if parent == "" {
		return filepath.Join(cfg.rootDir, ".tmp"), nil
	}
	if !filepath.IsAbs(parent) || containsControl(parent) {
		return "", errors.New("请填写本机的绝对目录路径")
	}
	dir := filepath.Join(parent, cacheInstallation(cfg.rootDir))
	if pathInside(cfg.rootDir, dir) || pathInside(cfg.waveDir, dir) {
		return "", errors.New("请选择工具目录和波形库以外的文件夹")
	}
	if err := plainToolPath(dir); err != nil {
		return "", err
	}
	return dir, nil
}

func loadCacheDirectory(cfg *config) (cacheLocation, error) {
	loc, err := readCacheLocation(cfg.rootDir)
	if err != nil {
		return loc, err
	}
	dir, err := cacheDirectory(*cfg, loc.Parent)
	if err != nil {
		return loc, err
	}
	if loc.Parent != "" {
		// Never create an empty replacement for an unplugged cache disk.
		if _, err = os.Stat(operationsPath(dir)); err != nil {
			return loc, fmt.Errorf("configured cache unavailable, reconnect its disk: %w", err)
		}
	}
	cfg.tempDir, cfg.statePath = dir, filepath.Join(dir, ".visualwavedrom-state.json")
	return loc, nil
}

type cacheUsage struct {
	Bytes  int64 `json:"bytes"`
	Unused int64 `json:"unused"`
	Free   int64 `json:"free"`
}

func measureCache(dir string) (cacheUsage, error) {
	var usage cacheUsage
	if available, err := cacheFreeBytes(dir); err == nil {
		usage.Free = available
	} else {
		usage.Free = -1
	}
	db, err := openOperations(dir)
	if err != nil {
		return usage, err
	}
	defer db.Close()
	err = db.QueryRow("SELECT page_count * page_size, freelist_count * page_size FROM pragma_page_count, pragma_page_size, pragma_freelist_count").Scan(&usage.Bytes, &usage.Unused)
	return usage, err
}

const cacheReserve = 64 << 20

func checkCacheSpace(dir string, size int64) error {
	if dir != "" {
		if free, err := cacheFreeBytes(dir); err == nil && free-size < cacheReserve {
			return errors.New("磁盘空间不足，请在设置 → 缓存管理中清理缓存或更换目录")
		}
	}
	return nil
}

// A legacy file keeps its space after DELETE. Do not attempt an in-place
// conversion on a nearly full disk: VACUUM may need twice the original size.
func compactOperations(dir string, manual bool) error {
	usage, err := measureCache(dir)
	if err != nil || usage.Unused == 0 || (!manual && usage.Unused < 4<<20) {
		return err
	}
	if usage.Free < 2*usage.Bytes+cacheReserve {
		if manual {
			return errors.New("当前磁盘空间不足以安全压缩旧缓存，请改用其他磁盘的缓存目录")
		}
		return nil
	}
	db, err := openOperations(dir)
	if err != nil {
		return err
	}
	defer db.Close()
	_, err = db.Exec("PRAGMA auto_vacuum=FULL; VACUUM")
	return err
}

func cacheDestination(cfg config, parent string, needed int64) (string, error) {
	dir, err := cacheDirectory(cfg, parent)
	if err != nil {
		return "", err
	}
	if err = os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	for _, suffix := range []string{"", "-wal", "-shm", "-journal"} {
		if _, e := os.Lstat(operationsPath(dir) + suffix); !errors.Is(e, os.ErrNotExist) {
			return "", errors.New("目标位置已有缓存或不可访问，请选择其他目录")
		}
	}
	if free, e := cacheFreeBytes(dir); e != nil {
		return "", e
	} else if free < needed+cacheReserve {
		return "", errors.New("目标磁盘空间不足，迁移后至少需保留 64 MiB")
	}
	return dir, nil
}

// Draft table names depend on the session and source library, not the cache
// path. Only the recovery map needs rebasing after a cross-volume copy.
func rebaseDrafts(from, to, stage string) error {
	db, err := openOperations(stage)
	if err != nil {
		return err
	}
	defer db.Close()
	var integrity string
	if err = db.QueryRow("PRAGMA quick_check").Scan(&integrity); err != nil {
		return err
	}
	if integrity != "ok" {
		return errors.New("缓存副本校验失败")
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	rows, err := tx.Query("SELECT key,value FROM operation_records WHERE key GLOB 'session:*'")
	if err != nil {
		return err
	}
	defer rows.Close()
	updates := make(map[string]string)
	for rows.Next() {
		var key, raw string
		if err = rows.Scan(&key, &raw); err != nil {
			return err
		}
		var state serverRestartState
		if err = json.Unmarshal([]byte(raw), &state); err != nil {
			return err
		}
		for src, ref := range state.WorkingLibraries {
			session := strings.TrimPrefix(key, "session:")
			if !samePath(ref, draftLibraryPath(from, session, src)) {
				return errors.New("恢复记录与原缓存不匹配，无法安全迁移")
			}
			state.WorkingLibraries[src] = draftLibraryPath(to, session, src)
		}
		data, e := json.Marshal(state)
		if e != nil {
			return e
		}
		updates[key] = string(data)
	}
	if err = rows.Err(); err != nil {
		return err
	}
	for key, raw := range updates {
		if _, err = tx.Exec("UPDATE operation_records SET value=? WHERE key=?", raw, key); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func moveCache(cfg config, loc cacheLocation) error {
	from := cfg.tempDir
	if err := migrateLegacyOperations(cfg); err != nil {
		return err
	}
	usage, err := measureCache(from)
	if err != nil {
		return err
	}
	to, err := cacheDestination(cfg, *loc.Next, usage.Bytes-usage.Unused)
	if err != nil {
		return err
	}
	oldPath, newPath := operationsPath(from), operationsPath(to)
	if err = plainToolPath(oldPath); err != nil {
		return err
	}
	stage, err := os.MkdirTemp(to, ".cache-move-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	src, err := openOperations(from)
	if err != nil {
		return err
	}
	// VACUUM INTO copies only live pages. Leave the source authoritative
	// until the new database and recovery records have both been verified.
	_, err = src.Exec("PRAGMA auto_vacuum=FULL")
	if err == nil {
		_, err = src.Exec("VACUUM INTO ?", operationsPath(stage))
	}
	src.Close()
	if err != nil {
		return err
	}
	if err = rebaseDrafts(from, to, stage); err != nil {
		return err
	}
	if _, e := os.Lstat(newPath); !errors.Is(e, os.ErrNotExist) {
		return errors.New("目标缓存已经存在")
	}
	if err = os.Rename(operationsPath(stage), newPath); err != nil {
		return err
	}
	if err = writeCacheLocation(cfg.rootDir, cacheLocation{Parent: *loc.Next}); err != nil {
		_ = os.Remove(newPath)
		return err
	}
	if err = os.Remove(oldPath); err != nil {
		log.Printf("Old cache retained: %v", err)
	}
	return nil
}

// Serialize activation with version updates and other launches. Keep the
// shared lock until after shutdown cleanup, including when started via a link.
func prepareCache(cfg *config) (func(), error) {
	root := cfg.rootDir
	if lock, err := toolInstallationLock(root, true); err == nil {
		loc, err := loadCacheDirectory(cfg)
		if err == nil {
			expiredCacheBytes(*cfg, true)
			// Bind a legacy location only after its operations DB was found.
			if loc.Parent != "" && loc.Installation == "" && loc.Next == nil {
				if e := writeCacheLocation(root, loc); e != nil {
					log.Printf("could not bind legacy cache location: %v", e)
				}
			}
		}
		if err == nil && loc.Next != nil {
			if err = moveCache(*cfg, loc); err != nil {
				cfg.cacheWarning = "迁移未完成，仍使用原缓存：" + err.Error()
				log.Print(cfg.cacheWarning)
			}
		}
		lock()
	}
	unlock, err := toolInstallationLock(root, false)
	if err != nil {
		return nil, err
	}
	if _, err = loadCacheDirectory(cfg); err != nil {
		unlock()
		return nil, err
	}
	return unlock, nil
}

var oldLauncher = regexp.MustCompile(`^version-check-([0-9]+-[0-9]+\.exe|[A-Za-z0-9]{6})$`)
var oldVersionWrite = regexp.MustCompile(`^tool-version\.json\.[0-9]+\.tmp$`)
var oldImport = regexp.MustCompile(`^visualwavedrom-(table-)?import-[0-9]+$`)

// Interrupted launchers and atomic metadata writes can leave temporary files.
// Never recursively remove a cache directory: it can contain recovery data.
func expiredCacheBytes(cfg config, remove bool) int64 {
	var released int64
	cutoff := time.Now().Add(-24 * time.Hour)
	visit := func(file string, entry os.DirEntry) {
		info, err := entry.Info()
		if err == nil && info.Mode().IsRegular() && info.ModTime().Before(cutoff) &&
			(!remove || os.Remove(file) == nil) {
			released += info.Size()
		}
	}
	clean := func(dir string, pattern *regexp.Regexp, uploads bool) {
		if plainToolPath(dir) != nil {
			return
		}
		entries, _ := os.ReadDir(dir)
		for _, entry := range entries {
			if pattern != nil && pattern.MatchString(entry.Name()) {
				visit(filepath.Join(dir, entry.Name()), entry)
				continue
			}
			if !uploads || !entry.IsDir() || !oldImport.MatchString(entry.Name()) {
				continue
			}
			// Each interrupted upload has a private directory with a single file.
			folder := filepath.Join(dir, entry.Name())
			if info, e := entry.Info(); e != nil || !info.ModTime().Before(cutoff) || plainToolPath(folder) != nil {
				continue
			}
			files, e := os.ReadDir(folder)
			if e != nil || len(files) > 1 {
				continue
			}
			if len(files) == 1 {
				visit(filepath.Join(folder, files[0].Name()), files[0])
			}
			if remove {
				_ = os.Remove(folder)
			}
		}
	}
	defaultDir := filepath.Join(cfg.rootDir, ".tmp")
	clean(defaultDir, oldLauncher, true)
	if !samePath(defaultDir, cfg.tempDir) {
		clean(cfg.tempDir, nil, true)
	}
	if file, err := toolRecordPath(); err == nil {
		clean(filepath.Dir(file), oldVersionWrite, false)
	}
	return released
}

func (s *service) handleCache(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Action    string `json:"action"`
		Directory string `json:"directory"`
	}
	if r.Method != http.MethodGet {
		origin, err := url.Parse(r.Header.Get("Origin"))
		if r.Method != http.MethodPost || err != nil || origin.Scheme != "http" || origin.Host != r.Host || s.versionToken == "" || r.Header.Get("X-VWD-Version-Token") != s.versionToken {
			http.Error(w, "local confirmation required", http.StatusForbidden)
			return
		}
		if err = decodeJSONBody(w, r, 16384, &input); err != nil || input.Action == "" {
			http.Error(w, "invalid cache request", 400)
			return
		}
	}
	if input.Action == "pick" {
		dir, cancel, err := pickLocalPathNative("tool-folder", input.Directory)
		if err != nil {
			sendJSON(w, 400, map[string]string{"error": err.Error()})
			return
		}
		sendJSON(w, 200, map[string]any{"directory": dir, "canceled": cancel})
		return
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	status, err := s.cacheStatus(input.Action, input.Directory)
	if err != nil {
		sendJSON(w, 400, map[string]string{"error": err.Error()})
		return
	}
	sendJSON(w, 200, status)
}

func (s *service) cacheStatus(action, directory string) (map[string]any, error) {
	cfg := s.config
	loc, err := readCacheLocation(cfg.rootDir)
	if err != nil {
		return nil, err
	}
	usage, err := measureCache(cfg.tempDir)
	if err != nil {
		return nil, err
	}
	fallback := filepath.Join(cfg.rootDir, ".tmp")
	released := int64(0)
	var warning string
	if loc.Next != nil {
		warning = cfg.cacheWarning
	}
	switch action {
	case "save":
		parent := strings.TrimSpace(directory)
		if parent != "" {
			parent = filepath.Clean(parent)
			if samePath(parent, fallback) {
				parent = ""
			}
		}
		loc.Next = nil
		if parent != loc.Parent && (parent == "" || loc.Parent == "" || !samePath(parent, loc.Parent)) {
			target, e := cacheDestination(cfg, parent, usage.Bytes-usage.Unused)
			if e != nil {
				return nil, e
			}
			test, e := os.CreateTemp(target, ".write-test-")
			if e != nil {
				return nil, e
			}
			test.Close()
			if e = os.Remove(test.Name()); e != nil {
				return nil, e
			}
			loc.Next = &parent
		}
		if err = writeCacheLocation(cfg.rootDir, loc); err != nil {
			return nil, err
		}
		warning = ""
	case "clean":
		released = expiredCacheBytes(cfg, true)
		if e := compactOperations(cfg.tempDir, true); e != nil {
			warning = e.Error()
		}
		before := usage.Bytes
		usage, err = measureCache(cfg.tempDir)
		if err != nil {
			return nil, err
		}
		released += max(int64(0), before-usage.Bytes)
	case "":
	default:
		return nil, errors.New("invalid cache action")
	}
	parent := loc.Parent
	if loc.Next != nil {
		parent = *loc.Next
	}
	target, err := cacheDirectory(cfg, parent)
	if err != nil {
		warning = err.Error()
		target = parent
	}
	expired := expiredCacheBytes(cfg, false)
	if usage.Free >= 0 && usage.Free < cacheReserve && warning == "" {
		warning = "磁盘可用空间不足 64 MiB，请清理缓存或更换目录。"
	}
	usage.Bytes += expired
	usage.Unused += expired
	if parent == "" {
		parent = fallback
	}
	return map[string]any{"token": s.versionToken, "current": cfg.tempDir, "default": fallback, "directory": parent, "target": target,
		"pending": loc.Next != nil, "usage": usage, "released": released, "warning": warning}, nil
}
