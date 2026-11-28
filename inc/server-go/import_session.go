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
	lines []string
	npy   map[string]any
	err   error
}

type collectionReadScope struct {
	sources map[string]collectionSourceRead
	parser  *importParserSession
}

func newCollectionReadScope() *collectionReadScope {
	return &collectionReadScope{sources: make(map[string]collectionSourceRead)}
}

func (scope *collectionReadScope) text(path string) ([]string, error) {
	key := collectionPathKey(canonicalExistingPath(path))
	if source, ok := scope.sources[key]; ok {
		return source.lines, source.err
	}
	lines, err := readCollectionPreviewLines(path)
	scope.sources[key] = collectionSourceRead{lines: lines, err: err}
	return lines, err
}

func (scope *collectionReadScope) prepare(rule collectionPresetPath, match collectionFileMatch, manager *importManager) (collectionPresetPath, collectionSearchEntry, error) {
	if !isNPYFile(match.Path) {
		lines, err := scope.text(match.Path)
		if err != nil {
			return rule, collectionSearchEntry{}, err
		}
		return prepareCollectionTextEntry(rule, match, 0, lines)
	}
	if manager == nil {
		return rule, collectionSearchEntry{}, errors.New("NPY preview requires the local import service")
	}
	key := collectionPathKey(canonicalExistingPath(match.Path))
	source, found := scope.sources[key]
	if !found {
		source.npy, source.err = manager.npyPreview(match.Path, false, 1, 5)
		scope.sources[key] = source
	}
	if source.err != nil {
		return rule, collectionSearchEntry{}, source.err
	}
	preview := cloneJSONValue(source.npy, map[string]any{}).(map[string]any)
	info, _ := preview["npy"].(map[string]any)
	if npyHasSequence(rule) {
		shape, _ := info["shape"].([]any)
		width := intValue(info["arrayLength"], 1)
		if len(shape) < 2 || width < 2 {
			return rule, collectionSearchEntry{}, errors.New("NPY first-column sequence requires at least two columns")
		}
		info["arrayLength"] = width - 1
	}
	return npyCollectionEntryFromPreview(rule, match, preview)
}

func importSampleForContext(ctx context.Context, path string) ([]string, error) {
	if ctx != nil {
		if scope, ok := ctx.Value(collectionReadScopeKey{}).(*collectionReadScope); ok {
			lines, err := scope.text(path)
			if len(lines) > importSampleLineLimit {
				lines = lines[:importSampleLineLimit]
			}
			return lines, err
		}
	}
	return readImportSampleLines(path)
}

// A session belongs to one physical source file and dies with that import job.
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
	ctx, cancel := context.WithCancel(ctx)
	command := exec.CommandContext(ctx, python.Command, append(append([]string{}, python.PrefixArgs...), m.fileProcPath, "--mode", "session")...)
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
		key := collectionPathKey(canonicalExistingPath(entry.Matches[0].Path))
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
	entries []collectionSearchEntry, group []int, results []collectionImportEntryResult, progressToken string, python pythonRuntime) {
	path := canonicalExistingPath(entries[group[0]].Matches[0].Path)
	before, groupErr := os.Stat(path)
	scope := newCollectionReadScope()
	defer clear(scope.sources)
	ctx = context.WithValue(ctx, collectionReadScopeKey{}, scope)
	if groupErr == nil && len(group) > 1 {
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
					update["dly"] = preset.Paths[ruleIndex].UsrGen.Dly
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
