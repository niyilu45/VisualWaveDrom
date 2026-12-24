package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/iotest"
)

func TestTomlExportStream(t *testing.T) {
	dir := t.TempDir()
	service := &service{}
	data := strings.Repeat("x", (64<<10)-1) + "测📡\n"
	data = strings.Repeat(data, 130)
	target := filepath.Join(dir, "参数 +%# 测试.toml")
	oversize := httptest.NewRequest(http.MethodPost, "/api/parameter-export-toml", nil)
	oversize.Header.Set("Content-Type", "application/toml")
	oversize.Header.Set("X-VWD-Toml-Path", url.PathEscape(target))
	oversize.ContentLength = maxTomlExportBytes + 1
	rejected := httptest.NewRecorder()
	service.handleParameterTomlExport(rejected, oversize)
	if rejected.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected oversize request to be rejected, got %d", rejected.Code)
	}
	post := func(path string, body io.Reader, overwrite bool, status int) map[string]any {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, "/api/parameter-export-toml", body)
		req.Header.Set("Content-Type", "application/toml;charset=utf-8")
		req.Header.Set("X-VWD-Toml-Path", url.PathEscape(path))
		if overwrite {
			req.Header.Set("X-VWD-Toml-Overwrite", "1")
		}
		w := httptest.NewRecorder()
		service.handleParameterTomlExport(w, req)
		var result map[string]any
		if w.Code != status || json.Unmarshal(w.Body.Bytes(), &result) != nil {
			t.Fatalf("HTTP %d %s", w.Code, w.Body)
		}
		return result
	}
	post(target, strings.NewReader(data), false, 200)
	body := strings.NewReader(data + "more")
	if result := post(target, body, false, 200); result["requiresOverwrite"] != true || body.Len() != 0 {
		t.Fatal("expected overwrite confirmation after consuming the request")
	}
	post(target, io.MultiReader(strings.NewReader(data), iotest.ErrReader(io.ErrUnexpectedEOF)), true, 400)
	post(target, strings.NewReader(data+"\xe5\xad"), true, 400)
	post(target, strings.NewReader("bad\xff"), true, 400)
	post(filepath.Join(dir, "new.toml"), strings.NewReader(data+"\xf0"), false, 400)
	post(filepath.Join(dir, "wrong.txt"), strings.NewReader("bad"), false, 400)
	if got, err := os.ReadFile(target); err != nil || !bytes.Equal(got, []byte(data)) {
		t.Fatal("partial, invalid or unconfirmed upload changed original", err)
	}
	const next = "波形 = \"四字节📡\"\n"
	post(target, iotest.OneByteReader(strings.NewReader(next)), true, 200)
	if got, err := os.ReadFile(target); err != nil || string(got) != next {
		t.Fatal("one-byte reads corrupted UTF-8", err)
	}
	if files, err := os.ReadDir(dir); err != nil || len(files) != 1 {
		t.Fatal("export left partial files", files, err)
	}
}
