package main

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

const maxTomlExportBytes = 128 << 20

// Keep only the partial code point at the end of a read, never the whole export.
func writeTomlUTF8(file *os.File, content io.Reader) error {
	buf := make([]byte, 64<<10)
	carry := 0
	for {
		n, err := content.Read(buf[carry:])
		if err != nil && err != io.EOF {
			return err
		}
		data := buf[:carry+n]
		end := len(data)
		if err == nil && end > 0 {
			start := end - 1
			for start > 0 && !utf8.RuneStart(data[start]) {
				start--
			}
			if !utf8.FullRune(data[start:]) {
				end = start
			}
		}
		if !utf8.Valid(data[:end]) {
			return errors.New("TOML 内容必须为有效 UTF-8 文本")
		}
		if _, writeErr := file.Write(data[:end]); writeErr != nil {
			return writeErr
		}
		if err == io.EOF {
			return nil
		}
		carry = copy(buf, data[end:])
	}
}

// A new export must not overwrite a file without a second, explicit confirmation.
func saveParameterToml(path string, content io.Reader, overwrite bool) (bool, error) {
	info, err := os.Lstat(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return false, err
	}
	if info != nil && !info.Mode().IsRegular() {
		return false, errors.New("保存路径不是普通文件，请选择其他 TOML 文件")
	}
	if info != nil && !overwrite {
		return true, nil
	}
	var file *os.File
	if overwrite {
		file, err = os.CreateTemp(filepath.Dir(path), ".vwd-toml-*.tmp")
	} else {
		file, err = os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
		if errors.Is(err, os.ErrExist) {
			return true, nil
		}
	}
	if err != nil {
		return false, err
	}
	name := file.Name()
	completed := false
	defer func() {
		if !completed || overwrite {
			_ = os.Remove(name)
		}
	}()
	if err = writeTomlUTF8(file, content); err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err == nil && overwrite {
		if info != nil {
			err = os.Chmod(name, info.Mode().Perm())
		}
		if err == nil {
			err = os.Rename(name, path)
		}
	}
	completed = err == nil
	return false, err
}

func (s *service) handleParameterTomlExport(writer http.ResponseWriter, request *http.Request) {
	var input struct {
		Action        string `json:"action"`
		Path          string `json:"path"`
		Content       string `json:"content"`
		Overwrite     bool   `json:"overwrite"`
		ReplaceSpaces bool   `json:"replaceSpaces"`
	}
	var content io.Reader
	mediaType, _, _ := strings.Cut(request.Header.Get("Content-Type"), ";")
	if strings.EqualFold(strings.TrimSpace(mediaType), "application/toml") {
		target, err := url.PathUnescape(request.Header.Get("X-VWD-Toml-Path"))
		if err != nil || !utf8.ValidString(target) || target == "" {
			sendJSON(writer, 400, map[string]any{"error": "无效的 TOML 保存路径"})
			return
		}
		if request.ContentLength > maxTomlExportBytes {
			sendJSON(writer, 413, map[string]any{"error": "展开后的 TOML 超过 128 MiB"})
			return
		}
		input.Action, input.Path = "save", target
		input.Overwrite = request.Header.Get("X-VWD-Toml-Overwrite") == "1"
		content = http.MaxBytesReader(writer, request.Body, maxTomlExportBytes)
	} else {
		if err := decodeJSONBody(writer, request, 8*1024*1024, &input); err != nil {
			sendJSON(writer, 400, map[string]any{"error": err.Error()})
			return
		}
		content = strings.NewReader(input.Content)
	}
	if input.Action != "pick" && input.Action != "save" {
		sendJSON(writer, 400, map[string]any{"error": "Invalid TOML export action"})
		return
	}
	path, err := absoluteLocalPathInput(input.Path, s.config.rootDir)
	if err != nil || !strings.EqualFold(filepath.Ext(path), ".toml") {
		sendJSON(writer, 400, map[string]any{"error": "请指定以 .toml 结尾的保存路径"})
		return
	}
	if input.Action == "pick" {
		selected, canceled, pickErr := pickLocalPathNative("save-toml", path)
		if errors.Is(pickErr, errNativePathPickerUnavailable) {
			sendJSON(writer, 200, map[string]any{"ok": true, "manual": true, "path": path})
			return
		}
		if pickErr != nil {
			sendJSON(writer, 400, map[string]any{"error": pickErr.Error()})
			return
		}
		info, _ := os.Lstat(selected)
		sendJSON(writer, 200, map[string]any{"ok": true, "path": selected, "cancelled": canceled, "exists": info != nil})
		return
	}
	if input.ReplaceSpaces {
		path = filepath.Join(filepath.Dir(path), strings.ReplaceAll(filepath.Base(path), " ", "_"))
	}
	exists, err := saveParameterToml(path, content, input.Overwrite)
	if exists || err != nil {
		// A response sent before the upload finishes can be lost on a closed connection.
		_, _ = io.Copy(io.Discard, content)
	}
	if err != nil {
		sendJSON(writer, 400, map[string]any{"error": fmt.Sprintf("无法保存 TOML：%v", err)})
		return
	}
	sendJSON(writer, 200, map[string]any{"ok": true, "path": path, "requiresOverwrite": exists})
}
