package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

func isNPYFile(path string) bool { return strings.EqualFold(filepath.Ext(path), ".npy") }

func npyHasSequence(rule collectionPresetPath) bool {
	return rule.UsrGen.HasSeq != nil && *rule.UsrGen.HasSeq
}

func (m *importManager) npyPreview(path string, hasSeq bool, start, count int) (map[string]any, error) {
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > importMaxUploadBytes {
		return nil, errors.New("NPY file is unavailable or exceeds 128 MB")
	}
	python := m.pythonRuntime()
	if !python.Available {
		return nil, errors.New(python.Error)
	}
	return m.runParser(importMapping{Parser: "preview_npy_data", SourcePath: path,
		Options: map[string]any{"hasIndex": hasSeq, "startLine": start, "lineCount": count}}, python)
}

func prepareNPYCollectionEntry(rule collectionPresetPath, match collectionFileMatch, manager *importManager) (collectionPresetPath, collectionSearchEntry, error) {
	entry := collectionSearchEntry{Index: -1, ImportMode: "single", Parser: "parse_npy_data", Delimiter: "tab", Name: rule.Name}
	if manager == nil {
		return rule, entry, errors.New("NPY preview requires the local import service")
	}
	if rule.UsrGen.ImportMode == "table" {
		return rule, entry, errors.New("NPY uses the first axis as time; use single import mode instead of table")
	}
	entry.HasSeq = npyHasSequence(rule)
	preview, err := manager.npyPreview(match.Path, entry.HasSeq, 1, 5)
	if err != nil {
		return rule, entry, err
	}
	return npyCollectionEntryFromPreview(rule, match, preview)
}

func npyCollectionEntryFromPreview(rule collectionPresetPath, match collectionFileMatch, preview map[string]any) (collectionPresetPath, collectionSearchEntry, error) {
	entry := collectionSearchEntry{Index: -1, ImportMode: "single", Parser: "parse_npy_data", Delimiter: "tab", Name: rule.Name, HasSeq: npyHasSequence(rule)}
	if rule.UsrGen.ImportMode == "table" {
		return rule, entry, errors.New("NPY uses the first axis as time; use single import mode instead of table")
	}
	var err error
	entry.NPY, _ = preview["npy"].(map[string]any)
	entry.ComplexDetected = boolValue(entry.NPY["complexDetected"], false)
	if entry.Name == "" {
		entry.Name = collectionDefaultSignalName(match.FileName)
	}
	if entry.Name, err = normalizeSignalName(entry.Name); err != nil {
		return rule, entry, err
	}
	shape, _ := entry.NPY["shape"].([]any)
	width := 1
	for i := 1; i < len(shape); i++ {
		width *= intValue(shape[i], 1)
	}
	if entry.HasSeq && width < 2 {
		return rule, entry, errors.New("NPY first-column sequence requires at least two columns")
	}
	indexedWidth := (width - 1) * intValue(entry.NPY["firstIndexRows"], 1)
	if err := entry.setSingleOutputs(collectionSingleLayouts{
		Automatic: collectionSingleLayout{width, entry.ComplexDetected},
		Indexed:   collectionSingleLayout{indexedWidth, entry.ComplexDetected},
	}); err != nil {
		return rule, entry, err
	}
	if entry.HasSeq {
		width = indexedWidth
	}
	entry.NPY["arrayLength"] = width
	generated := collectionRuleConfig{ImportMode: "single", Parser: "parse_npy_data", Delimiter: "tab", HasSeq: &entry.HasSeq,
		SchemaHash: collectionSchemaHash("npy", stringValue(entry.NPY["dtype"]), []string{fmt.Sprint(width)})}
	entry.SchemaHash = generated.SchemaHash
	return effectiveCollectionPresetPath(rule.UsrGen, generated), entry, nil
}

func (s *service) parseNPYCollectionEntry(ctx context.Context, rule collectionPresetPath, entry collectionSearchEntry, match collectionFileMatch) collectionImportEntryResult {
	python := s.imports.pythonRuntime()
	if !python.Available {
		return collectionImportEntryResult{err: errors.New(python.Error)}
	}
	mapping := importMapping{SourcePath: match.Path, DisplayPath: match.RelativePath, Parser: "parse_npy_data", Options: map[string]any{
		"hasIndex": npyHasSequence(rule), "groupRepeatedSequence": npyHasSequence(rule), "tbl": rule.Tbl,
		"compactNumericData": true, "sparseIndexedData": true, "compactNumericThreshold": collectionCompactNumericThreshold}}
	result, err := s.imports.runParserContext(ctx, mapping, python)
	if err != nil {
		return collectionImportEntryResult{err: fmt.Errorf("%s: %w", match.RelativePath, err)}
	}
	updates, err := importUpdates(mapping, result, entry.Name)
	if err != nil {
		return collectionImportEntryResult{err: err}
	}
	for _, update := range updates {
		update["createIfMissing"] = true
	}
	return collectionImportEntryResult{updates: updates, file: map[string]any{
		"path": match.Path, "relativePath": match.RelativePath, "signal": entry.Name,
		"hasSeq": npyHasSequence(rule), "importMode": "single", "parser": "parse_npy_data", "updateCount": len(updates), "matchCount": len(entry.Matches)}}
}
