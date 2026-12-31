package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sync"
	"time"
)

type collectionReadScopeKey struct{}

type collectionSourceRead struct {
	text collectionTextPreview
	npy  map[string]any
	err  error
}

type collectionReadScope struct {
	sources map[string]collectionSourceRead
	parser  *importParserSession
	worker  *importBatchWorker
	// Set only for a group of rules importing one physical file.
	sourcePath string
	sourceInfo os.FileInfo
}

func importSourceInfo(ctx context.Context, path string) (os.FileInfo, error) {
	if ctx != nil {
		if scope, ok := ctx.Value(collectionReadScopeKey{}).(*collectionReadScope); ok &&
			scope.sourceInfo != nil && scope.sourcePath == path {
			return scope.sourceInfo, nil
		}
	}
	return os.Stat(path)
}

func newCollectionReadScope() *collectionReadScope {
	return &collectionReadScope{sources: make(map[string]collectionSourceRead)}
}

func (scope *collectionReadScope) text(path string, headerRow int) (collectionTextPreview, error) {
	key := collectionPathKey(path)
	if source, ok := scope.sources[key]; ok && source.err == nil && (headerRow < collectionPreviewLines || source.text.headerStart == headerRow) {
		return source.text, source.err
	}
	lines, err := readCollectionPreviewLines(path, headerRow)
	scope.sources[key] = collectionSourceRead{text: lines, err: err}
	return lines, err
}

func (scope *collectionReadScope) prepare(rule collectionPresetPath, match collectionFileMatch, manager *importManager) (collectionPresetPath, collectionSearchEntry, error) {
	if !isNPYFile(match.Path) {
		lines, err := scope.text(match.Path, rule.HeaderRow)
		if err != nil {
			return rule, collectionSearchEntry{}, err
		}
		return prepareCollectionTextEntry(rule, match, 0, lines)
	}
	if manager == nil {
		return rule, collectionSearchEntry{}, errors.New("NPY preview requires the local import service")
	}
	key := collectionPathKey(match.Path)
	source, found := scope.sources[key]
	if !found {
		source.npy, source.err = manager.npyPreview(match.Path, false, 1, 5)
		scope.sources[key] = source
	}
	if source.err != nil {
		return rule, collectionSearchEntry{}, source.err
	}
	preview := cloneJSONValue(source.npy, map[string]any{}).(map[string]any)
	return npyCollectionEntryFromPreview(rule, match, preview)
}

func importSampleForContext(ctx context.Context, path string) ([]string, error) {
	if ctx != nil {
		if scope, ok := ctx.Value(collectionReadScopeKey{}).(*collectionReadScope); ok {
			preview, err := scope.text(path, 0)
			lines := preview.lines
			if len(lines) > importSampleLineLimit {
				lines = lines[:importSampleLineLimit]
			}
			return lines, err
		}
	}
	return readImportSampleLines(path)
}

// Each worker belongs to one import and handles its files sequentially.
// Custom parsers keep the isolated process they had before batching.
type importBatchWorker struct {
	parser *importParserSession
}

func (w *importBatchWorker) close() {
	if w.parser != nil {
		w.parser.close()
		w.parser = nil
	}
}

func (w *importBatchWorker) run(ctx context.Context, m *importManager, mapping importMapping, python pythonRuntime) (map[string]any, error) {
	if w.parser == nil {
		session, err := m.startParserProcess(ctx, python, "batch")
		if err != nil {
			return nil, err
		}
		w.parser = session
	}
	result, err := w.parser.run(mapping)
	if err != nil {
		// Do not send another file down a possibly interrupted pipe.
		w.close()
	}
	return result, err
}

type importParserSession struct {
	command *exec.Cmd
	input   io.WriteCloser
	output  io.ReadCloser
	reader  *bufio.Reader
	cancel  context.CancelFunc
	mu      sync.Mutex
	loads   map[string]int
}

func (m *importManager) startParserSession(ctx context.Context, python pythonRuntime) (*importParserSession, error) {
	return m.startParserProcess(ctx, python, "session")
}

func (m *importManager) startParserProcess(ctx context.Context, python pythonRuntime, mode string) (*importParserSession, error) {
	ctx, cancel := context.WithCancel(ctx)
	command := exec.CommandContext(ctx, python.Command, append(append([]string{}, python.PrefixArgs...), m.fileProcPath, "--mode", mode)...)
	command.Dir = m.rootDir
	input, err := command.StdinPipe()
	if err != nil {
		cancel()
		return nil, err
	}
	output, err := command.StdoutPipe()
	if err != nil {
		input.Close()
		cancel()
		return nil, err
	}
	if err = command.Start(); err != nil {
		input.Close()
		output.Close()
		cancel()
		return nil, err
	}
	return &importParserSession{command: command, input: input, output: output, reader: bufio.NewReader(output), cancel: cancel}, nil
}

func (session *importParserSession) close() {
	session.input.Close()
	session.cancel()
	session.output.Close()
	_ = session.command.Wait()
}

func (session *importParserSession) run(mapping importMapping) (map[string]any, error) {
	session.mu.Lock()
	defer session.mu.Unlock()
	timer := time.AfterFunc(60*time.Second, func() { session.cancel(); session.output.Close() })
	defer timer.Stop()
	request, err := json.Marshal(map[string]any{"file": mapping.SourcePath, "parser": mapping.Parser, "options": mapping.Options})
	if err != nil {
		return nil, err
	}
	if _, err = session.input.Write(append(request, '\n')); err != nil {
		return nil, err
	}
	var buffer bytes.Buffer
	for {
		part, readErr := session.reader.ReadSlice('\n')
		if buffer.Len()+len(part) > importMaxOutputBytes {
			session.cancel()
			return nil, errors.New("shared parser output exceeds import limit")
		}
		buffer.Write(part)
		if readErr == nil {
			break
		}
		if readErr != bufio.ErrBufferFull {
			return nil, fmt.Errorf("shared parser stopped: %w", readErr)
		}
	}
	var response struct {
		OK     bool           `json:"ok"`
		Result map[string]any `json:"result"`
		Error  string         `json:"error"`
		Loads  map[string]int `json:"sourceLoads"`
	}
	if err = json.Unmarshal(buffer.Bytes(), &response); err != nil {
		return nil, err
	}
	if !response.OK {
		return nil, errors.New(response.Error)
	}
	session.loads = response.Loads
	return response.Result, nil
}

func groupCollectionImports(entries []collectionSearchEntry) [][]int {
	groups := make([][]int, 0, len(entries))
	indices := make(map[string]int)
	for index, entry := range entries {
		if len(entry.Matches) == 0 {
			continue // A preview can also contain formulas and unmatched rules.
		}
		// Matches already store canonical paths from the validated scan.
		key := collectionPathKey(entry.Matches[0].Path)
		group, ok := indices[key]
		if !ok {
			group = len(groups)
			indices[key] = group
			groups = append(groups, nil)
		}
		groups[group] = append(groups[group], index)
	}
	return groups
}

func unchangedImportSource(before os.FileInfo, path string) bool {
	after, err := os.Stat(path)
	return err == nil && os.SameFile(before, after) && before.Size() == after.Size() && before.ModTime().Equal(after.ModTime())
}

func (s *service) parseCollectionImportGroup(ctx context.Context, catalog importCatalog, search collectionSearchResult, preset collectionPreset,
	entries []collectionSearchEntry, group []int, results []collectionImportEntryResult, progressToken string, python pythonRuntime, worker *importBatchWorker) {
	match := entries[group[0]].Matches[0]
	path := canonicalExistingPath(match.Path)
	before, groupErr := os.Stat(path)
	// A group may wait in the worker queue after validation. Check its snapshot
	// again on entry, and reject the entire group if it changes before completion.
	if groupErr == nil && (path != match.Path || !match.sameVersion(before)) {
		groupErr = errors.New("文件在搜索后发生变化，请重新搜索后导入")
	}
	scope := newCollectionReadScope()
	scope.worker = worker
	scope.sourcePath = path
	scope.sourceInfo = before
	defer clear(scope.sources)
	ctx = context.WithValue(ctx, collectionReadScopeKey{}, scope)
	if groupErr == nil && len(group) > 1 {
		if worker != nil {
			worker.close()
		}
		scope.parser, groupErr = s.imports.startParserSession(ctx, python)
		if scope.parser != nil {
			defer scope.parser.close()
		}
	}
	for _, index := range group {
		if ctx.Err() != nil {
			return
		}
		entry := entries[index]
		result := collectionImportEntryResult{err: groupErr}
		ruleIndex := collectionEntryRuleIndex(entry)
		if groupErr == nil {
			if ruleIndex < 0 || ruleIndex >= len(preset.Paths) {
				result.err = errors.New("collection rule index is invalid")
			} else {
				result = s.parseCollectionEntry(ctx, catalog, search, entry, preset.Paths[ruleIndex])
				for _, update := range result.updates {
					update["commDly"] = preset.CommDly
					update["dly"] = preset.signalDelay(stringValue(update["signal"]), ruleIndex)
					if tag := preset.Paths[ruleIndex].UsrGen.Tag; tag != "" {
						update["tag"] = tag
					}
				}
				if result.file != nil && scope.parser != nil {
					result.file["sourceLoads"] = scope.parser.loads
				}
			}
		}
		results[index] = result
		s.recordCollectionImportProgress(progressToken, result)
	}
	if groupErr == nil && !unchangedImportSource(before, path) {
		for _, index := range group {
			results[index] = collectionImportEntryResult{err: errors.New("文件在导入过程中发生变化，请重新搜索后导入")}
		}
	}
}
