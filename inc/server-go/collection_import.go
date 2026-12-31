package main

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"math"
	"math/big"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	collectionPresetMaxBytes          = 1024 * 1024
	collectionMaxVariables            = 64
	collectionMaxVisitedFiles         = 100000
	collectionMaxMatchesPerPath       = 100
	collectionMaxTotalColumns         = 20 * 1000 * 1000
	collectionSearchCacheLimit        = 32
	collectionParserWorkers           = 8
	collectionCompactNumericThreshold = 2000
	collectionSearchCacheTTL          = 10 * time.Minute
	collectionPresetInnerType         = "VisualWaveDrom.BatchWaveImportPreset"
	collectionPresetScanLimit         = 100000
	collectionPresetResultLimit       = 2000
	collectionPreviewRowLimit         = 5
	collectionPreviewColumnLimit      = 32
	collectionPreviewCellLimit        = 120
	collectionMaxFilterLength         = 512
	collectionSinglePreviewLines      = 5
	collectionSinglePreviewMax        = 200
	collectionSinglePreviewRunes      = 2000
	collectionSingleIndexStride       = 256
	collectionSingleIndexLimit        = 32
	collectionSingleIndexTTL          = 10 * time.Minute
	collectionImportProgressTTL       = 10 * time.Minute
	collectionImportProgressMax       = 32
)

var collectionVariableNamePattern = regexp.MustCompile(`^[\p{L}_][\p{L}\p{N}_.-]*$`)
var collectionPythonVariableNamePattern = regexp.MustCompile(`^[\p{L}_][\p{L}\p{N}_]*$`)
var collectionTemplateVariablePattern = regexp.MustCompile(
	`\$\{([\p{L}_][\p{L}\p{N}_.-]*)\}|\{\{([\p{L}_][\p{L}\p{N}_.-]*)\}\}|\{([\p{L}_][\p{L}\p{N}_.-]*)\}`,
)
var collectionUnresolvedVariablePattern = regexp.MustCompile(
	`\$\{[\p{L}_][\p{L}\p{N}_.-]*\}|\{\{[\p{L}_][\p{L}\p{N}_.-]*\}\}|\{[\p{L}_][\p{L}\p{N}_.-]*\}`,
)
var collectionImportProgressTokenPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)

type collectionPresetPath struct {
	UsrGen  collectionRuleConfig     `json:"usrGen"`
	AutoGen collectionRuleConfig     `json:"autoGen"`
	Formula *collectionFormulaConfig `json:"-"`

	// Effective values keep the search/import code and legacy tests simple.
	Folder      string                   `json:"-"`
	GrepKeys    string                   `json:"-"`
	HasSeq      bool                     `json:"-"`
	Name        string                   `json:"-"`
	ImportMode  string                   `json:"-"`
	HeaderRow   int                      `json:"-"`
	IndexColumn string                   `json:"-"`
	Delimiter   string                   `json:"-"`
	Parser      string                   `json:"-"`
	Columns     []collectionColumnConfig `json:"-"`
	SchemaHash  string                   `json:"-"`
	Tbl         map[string]string        `json:"-"`
}

type collectionFormulaConfig struct {
	Cycle0  string `json:"cycle0,omitempty"`
	Cycle05 string `json:"cycle05,omitempty"`
}

type collectionColumnConfig struct {
	Source  string `json:"source"`
	Enabled bool   `json:"enabled"`
	Name    string `json:"name,omitempty"`
	Filter  string `json:"filter,omitempty"`
}

type collectionRuleConfig struct {
	Dly             *collectionOffset        `json:"dly,omitempty"`
	MultiWave       []string                 `json:"multiWave,omitempty"`
	MultiWaveScales map[string]float64       `json:"multiWaveScales,omitempty"`
	Folder          string                   `json:"folder,omitempty"`
	GrepKeys        string                   `json:"grepKeys,omitempty"`
	Name            string                   `json:"name,omitempty"`
	Tag             string                   `json:"tag,omitempty"`
	ImportMode      string                   `json:"importMode,omitempty"`
	HeaderRow       int                      `json:"headerRow,omitempty"`
	IndexColumn     string                   `json:"indexColumn,omitempty"`
	Delimiter       string                   `json:"delimiter,omitempty"`
	HasSeq          *bool                    `json:"hasSeq,omitempty"`
	Parser          string                   `json:"parser,omitempty"`
	Columns         []collectionColumnConfig `json:"columns,omitempty"`
	SchemaHash      string                   `json:"schemaHash,omitempty"`
	Tbl             map[string]string        `json:"tbl,omitempty"`
	Formula         *collectionFormulaConfig `json:"formula,omitempty"`
}

type collectionPreset struct {
	DelaySummary map[string]float64           `json:"delaySummary,omitempty"`
	SignalDelays map[string]*collectionOffset `json:"signalDelays,omitempty"`
	CommDly      float64                      `json:"commDly,omitempty"`
	Vars         []string                     `json:"vars"`
	Paths        []collectionPresetPath       `json:"paths"`
}

type collectionPresetFile struct {
	InnerType string `json:"InnerType"`
	collectionPreset
}

type collectionPresetDocument struct {
	Text        string
	Preset      collectionPreset
	Valid       bool
	PresetError string
	ErrorLine   int
	ErrorColumn int
}

type collectionPresetDiscoveryEntry struct {
	RelativePath string `json:"relativePath"`
	FileName     string `json:"fileName"`
	Size         int64  `json:"size"`
	ModifiedAt   string `json:"modifiedAt"`
}

type collectionPresetDiscoveryResult struct {
	SearchPath   string                           `json:"searchPath"`
	Entries      []collectionPresetDiscoveryEntry `json:"entries"`
	ResultCount  int                              `json:"resultCount"`
	VisitedFiles int                              `json:"visitedFiles"`
	SkippedFiles int                              `json:"skippedFiles,omitempty"`
	Truncated    bool                             `json:"truncated,omitempty"`
	DurationMS   int64                            `json:"durationMs"`
}

type collectionFileMatch struct {
	Path         string `json:"path"`
	RelativePath string `json:"relativePath"`
	FileName     string `json:"fileName"`
	Size         int64  `json:"size"`
	ModifiedAt   string `json:"modifiedAt"`
}

func (match collectionFileMatch) sameVersion(info os.FileInfo) bool {
	return info.Mode().IsRegular() && info.Size() == match.Size &&
		info.ModTime().UTC().Format(timeFormatRFC3339Nano) == match.ModifiedAt
}

type collectionSearchEntry struct {
	Index            int                      `json:"index"`
	SourceIndex      int                      `json:"sourceIndex,omitempty"`
	Expanded         bool                     `json:"expanded,omitempty"`
	CombinationIndex int                      `json:"combinationIndex,omitempty"`
	Variables        map[string]string        `json:"variables,omitempty"`
	NameSuffix       string                   `json:"nameSuffix,omitempty"`
	Folder           string                   `json:"folder"`
	SearchPath       string                   `json:"searchPath"`
	GrepKeys         string                   `json:"grepKeys"`
	ResolvedPattern  string                   `json:"resolvedPattern"`
	HasSeq           bool                     `json:"hasSeq"`
	Name             string                   `json:"name"`
	ImportMode       string                   `json:"importMode"`
	Formula          *collectionFormulaConfig `json:"formula,omitempty"`
	HeaderRow        int                      `json:"headerRow,omitempty"`
	IndexColumn      string                   `json:"indexColumn,omitempty"`
	Delimiter        string                   `json:"delimiter,omitempty"`
	Parser           string                   `json:"parser,omitempty"`
	Columns          []collectionColumnConfig `json:"columns,omitempty"`
	SchemaHash       string                   `json:"schemaHash,omitempty"`
	OutputNames      []string                 `json:"outputNames,omitempty"`
	SingleLayouts    *collectionSingleLayouts `json:"singleLayouts,omitempty"`
	ComplexDetected  bool                     `json:"complexDetected,omitempty"`
	ComplexSources   []string                 `json:"complexSources,omitempty"`
	PreviewColumns   []string                 `json:"previewColumns,omitempty"`
	PreviewRows      [][]string               `json:"previewRows,omitempty"`
	PreviewTruncated bool                     `json:"previewTruncated,omitempty"`
	NPY              map[string]any           `json:"npy,omitempty"`
	AutoGenChanged   bool                     `json:"autoGenChanged,omitempty"`
	Status           string                   `json:"status"`
	Message          string                   `json:"message,omitempty"`
	Matches          []collectionFileMatch    `json:"matches"`
}

func collectionTableComplexSources(
	lines []string,
	headerRow int,
	delimiter string,
	headers []string,
	configuredColumns []collectionColumnConfig,
	indexColumn string,
) ([]string, error) {
	headerIndexes := make(map[string]int, len(headers))
	for index, header := range headers {
		headerIndexes[header] = index
	}
	filters := make([]collectionPreviewFilter, 0)
	selected := make([]collectionColumnConfig, 0, len(configuredColumns))
	for _, column := range configuredColumns {
		columnIndex, found := headerIndexes[column.Source]
		if !found {
			continue
		}
		if strings.TrimSpace(column.Filter) != "" {
			groups, err := compileCollectionPreviewFilter(column.Filter, column.Source)
			if err != nil {
				return nil, err
			}
			filters = append(filters, collectionPreviewFilter{
				columnIndex: columnIndex,
				groups:      groups,
			})
		}
		if column.Enabled && column.Source != indexColumn {
			selected = append(selected, column)
		}
	}
	complexSources := make(map[string]bool)
	for index := headerRow; index < len(lines); index++ {
		line := strings.TrimSpace(lines[index])
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, "//") {
			continue
		}
		values := collectionSplitColumns(lines[index], delimiter)
		matches := true
		for _, filter := range filters {
			value := ""
			if filter.columnIndex < len(values) {
				value = values[filter.columnIndex]
			}
			if !collectionPreviewFilterMatches(value, filter.groups) {
				matches = false
				break
			}
		}
		if !matches {
			continue
		}
		for _, column := range selected {
			columnIndex := headerIndexes[column.Source]
			if columnIndex < len(values) && looksComplexLiteral(values[columnIndex]) {
				complexSources[column.Source] = true
			}
		}
	}
	result := make([]string, 0, len(complexSources))
	for _, column := range selected {
		if complexSources[column.Source] {
			result = append(result, column.Source)
		}
	}
	return result, nil
}

type collectionSearchResult struct {
	RootPath     string                  `json:"rootPath"`
	Preset       collectionPreset        `json:"preset"`
	Variables    map[string]string       `json:"variables"`
	Entries      []collectionSearchEntry `json:"entries"`
	ResultCount  int                     `json:"resultCount"`
	Ready        bool                    `json:"ready"`
	SearchToken  string                  `json:"searchToken,omitempty"`
	ScanCount    int                     `json:"scanCount"`
	VisitedFiles int                     `json:"visitedFiles"`
	DurationMS   int64                   `json:"durationMs"`
	RegexEngine  string                  `json:"regexEngine"`
}

type collectionCompiledRule struct {
	entryIndex int
	searchPath string
	pattern    string
}

type collectionRegexSearchRule struct {
	EntryIndex int    `json:"entryIndex"`
	SearchPath string `json:"searchPath"`
	Pattern    string `json:"pattern"`
}

type collectionRegexSearchRequest struct {
	RootPath          string                      `json:"rootPath"`
	ScanRoots         []string                    `json:"scanRoots"`
	Rules             []collectionRegexSearchRule `json:"rules"`
	MaxVisitedFiles   int                         `json:"maxVisitedFiles"`
	MaxMatchesPerRule int                         `json:"maxMatchesPerRule"`
}

type collectionRegexMatchGroup struct {
	EntryIndex int      `json:"entryIndex"`
	Paths      []string `json:"paths"`
}

type collectionRegexSearchResponse struct {
	VisitedFiles int                         `json:"visitedFiles"`
	Matches      []collectionRegexMatchGroup `json:"matches"`
}

type collectionRegexSearchRunner func(
	request collectionRegexSearchRequest,
) (collectionRegexSearchResponse, error)

type collectionSearchCacheEntry struct {
	createdAt time.Time
	signature string
	result    collectionSearchResult
}

type collectionSinglePreviewIndex struct {
	createdAt   time.Time
	sourcePath  string
	size        int64
	modifiedAt  string
	totalLines  int
	checkpoints []int64
}

type collectionSinglePreviewLine struct {
	Number    int    `json:"number"`
	Text      string `json:"text"`
	Truncated bool   `json:"truncated,omitempty"`
}

type collectionImportEntryResult struct {
	updates []map[string]any
	file    map[string]any
	err     error
}

type collectionFileImportFailure struct {
	Index        int    `json:"index"`
	RelativePath string `json:"relativePath"`
	Message      string `json:"message"`
}

type collectionFileImportErrors []collectionFileImportFailure

func (failures collectionFileImportErrors) Error() string {
	return fmt.Sprintf("%d 项文件解析失败，波形未写入", len(failures))
}

type collectionImportProgress struct {
	ProgressToken   string `json:"progressToken"`
	Phase           string `json:"phase"`
	TotalFiles      int    `json:"totalFiles"`
	CompletedFiles  int    `json:"completedFiles"`
	SuccessfulFiles int    `json:"successfulFiles"`
	FailedFiles     int    `json:"failedFiles"`
	SignalCount     int    `json:"signalCount"`
	Done            bool   `json:"done"`
	Cancelled       bool   `json:"cancelled,omitempty"`
	Error           string `json:"error,omitempty"`
	DurationMS      int64  `json:"durationMs"`
	startedAt       time.Time
	updatedAt       time.Time
	cancel          context.CancelFunc
}

func anyList(value any) ([]any, bool) {
	switch typed := value.(type) {
	case []any:
		return typed, true
	case []string:
		result := make([]any, len(typed))
		for index, item := range typed {
			result[index] = item
		}
		return result, true
	default:
		return nil, false
	}
}

func collectionOptionalString(
	raw map[string]any,
	key string,
	fieldPath string,
) (string, error) {
	value, supplied := raw[key]
	if !supplied || value == nil {
		return "", nil
	}
	text, ok := value.(string)
	if !ok {
		return "", fmt.Errorf("%s.%s must be a string", fieldPath, key)
	}
	return strings.TrimSpace(text), nil
}

func collectionOptionalInt(
	raw map[string]any,
	key string,
	fieldPath string,
) (int, error) {
	value, supplied := raw[key]
	if !supplied || value == nil {
		return 0, nil
	}
	var parsed int
	switch typed := value.(type) {
	case float64:
		parsed = int(typed)
		if float64(parsed) != typed {
			return 0, fmt.Errorf("%s.%s must be an integer", fieldPath, key)
		}
	case int:
		parsed = typed
	case json.Number:
		value64, err := typed.Int64()
		if err != nil {
			return 0, fmt.Errorf("%s.%s must be an integer", fieldPath, key)
		}
		parsed = int(value64)
	default:
		return 0, fmt.Errorf("%s.%s must be an integer", fieldPath, key)
	}
	if parsed < 0 {
		return 0, fmt.Errorf("%s.%s must not be negative", fieldPath, key)
	}
	return parsed, nil
}

func normalizeCollectionColumns(
	value any,
	renamesValue any,
	fieldPath string,
) ([]collectionColumnConfig, error) {
	if value == nil {
		return nil, nil
	}
	rawColumns, ok := anyList(value)
	if !ok {
		return nil, fmt.Errorf("%s.columns must be an array", fieldPath)
	}
	renames := map[string]string{}
	if renamesValue != nil {
		rawRenames, renameOK := renamesValue.(map[string]any)
		if !renameOK {
			return nil, fmt.Errorf("%s.renames must be an object", fieldPath)
		}
		for source, rawName := range rawRenames {
			name, nameOK := rawName.(string)
			if !nameOK {
				return nil, fmt.Errorf("%s.renames.%s must be a string", fieldPath, source)
			}
			renames[source] = strings.TrimSpace(name)
		}
	}
	columns := make([]collectionColumnConfig, 0, len(rawColumns))
	seenSources := make(map[string]bool)
	for index, rawColumn := range rawColumns {
		column := collectionColumnConfig{Enabled: true}
		switch typed := rawColumn.(type) {
		case string:
			column.Source = strings.TrimSpace(typed)
			column.Name = renames[column.Source]
		case map[string]any:
			source, sourceOK := typed["source"].(string)
			if !sourceOK {
				return nil, fmt.Errorf("%s.columns[%d].source must be a string", fieldPath, index)
			}
			column.Source = strings.TrimSpace(source)
			if enabled, supplied := typed["enabled"]; supplied {
				value, enabledOK := enabled.(bool)
				if !enabledOK {
					return nil, fmt.Errorf("%s.columns[%d].enabled must be true or false", fieldPath, index)
				}
				column.Enabled = value
			}
			if name, supplied := typed["name"]; supplied {
				value, nameOK := name.(string)
				if !nameOK {
					return nil, fmt.Errorf("%s.columns[%d].name must be a string", fieldPath, index)
				}
				column.Name = strings.TrimSpace(value)
			}
			if filter, supplied := typed["filter"]; supplied {
				value, filterOK := filter.(string)
				if !filterOK {
					return nil, fmt.Errorf("%s.columns[%d].filter must be a string", fieldPath, index)
				}
				column.Filter = strings.TrimSpace(value)
				if utf8.RuneCountInString(column.Filter) > collectionMaxFilterLength {
					return nil, fmt.Errorf(
						"%s.columns[%d].filter cannot exceed %d characters",
						fieldPath, index, collectionMaxFilterLength,
					)
				}
			}
		default:
			return nil, fmt.Errorf("%s.columns[%d] must be a string or object", fieldPath, index)
		}
		if column.Source == "" {
			return nil, fmt.Errorf("%s.columns[%d].source must not be empty", fieldPath, index)
		}
		if seenSources[column.Source] {
			return nil, fmt.Errorf("%s.columns contains duplicate source %s", fieldPath, column.Source)
		}
		if column.Name == "" {
			column.Name = column.Source
		}
		if _, err := normalizeSignalName(column.Name); err != nil {
			return nil, fmt.Errorf("%s.columns[%d].name: %w", fieldPath, index, err)
		}
		seenSources[column.Source] = true
		columns = append(columns, column)
	}
	return columns, nil
}

func collectionDelay(raw map[string]any, key, field string) (float64, error) {
	value, supplied := raw[key]
	if !supplied {
		return 0, nil
	}
	number := floatValue(value, math.NaN())
	if math.IsNaN(number) || math.Abs(number) > 10000000 || math.Trunc(number*2) != number*2 {
		return 0, fmt.Errorf("%s must be a multiple of 0.5 cycle within ±10000000", field)
	}
	return number, nil
}

// Keep the reference when saving a preset, but only send resolved cycles to the waveform.
type collectionOffset struct {
	cycles float64
	ref    string
}

func (offset collectionOffset) MarshalJSON() ([]byte, error) {
	if offset.ref != "" {
		return json.Marshal(offset.ref)
	}
	return json.Marshal(offset.cycles)
}

func (preset collectionPreset) parseOffset(raw map[string]any, key, field string) (*collectionOffset, error) {
	if ref, ok := raw[key].(string); ok {
		if len(ref) > 3 && strings.HasPrefix(ref, "{$") && strings.HasSuffix(ref, "}") {
			if cycles, found := preset.DelaySummary[ref[2:len(ref)-1]]; found {
				return &collectionOffset{cycles: cycles, ref: ref}, nil
			}
		}
		return nil, fmt.Errorf("%s: 无效的时延参数 %q", field, ref)
	}
	cycles, err := collectionDelay(raw, key, field)
	if err != nil {
		return nil, err
	}
	return &collectionOffset{cycles: cycles}, nil
}

func (preset *collectionPreset) readOffsets(raw map[string]any) error {
	for _, field := range []string{"delaySummary", "signalDelays"} {
		value, supplied := raw[field]
		if !supplied {
			continue
		}
		items, ok := value.(map[string]any)
		if !ok {
			return fmt.Errorf("%s 必须是字典", field)
		}
		if field == "delaySummary" {
			preset.DelaySummary = make(map[string]float64, len(items))
		} else {
			preset.SignalDelays = make(map[string]*collectionOffset, len(items))
		}
		for name := range items {
			if name == "" || strings.TrimSpace(name) != name || (field == "delaySummary" && strings.ContainsAny(name, "{}")) {
				return fmt.Errorf("%s 中的名称无效：%q", field, name)
			}
			if field == "delaySummary" {
				n, err := collectionDelay(items, name, field+"."+name)
				if err != nil {
					return err
				}
				preset.DelaySummary[name] = n
			} else {
				offset, err := preset.parseOffset(items, name, field+"."+name)
				if err != nil {
					return err
				}
				preset.SignalDelays[name] = offset
			}
		}
	}
	return nil
}

func (preset collectionPreset) signalDelay(signal string, rule int) float64 {
	if offset := preset.SignalDelays[signal]; offset != nil {
		return offset.cycles
	}
	if offset := preset.Paths[rule].UsrGen.Dly; offset != nil {
		return offset.cycles
	}
	return 0
}

func normalizeCollectionRuleConfig(
	raw map[string]any,
	fieldPath string,
	autoGenerated bool,
) (collectionRuleConfig, error) {
	config := collectionRuleConfig{}
	var err error
	if !autoGenerated {
		if config.Tag, err = collectionOptionalString(raw, "tag", fieldPath); err != nil {
			return config, err
		}
		if sources, present := raw["multiWave"]; present {
			encoded, err := json.Marshal(sources)
			if err != nil || json.Unmarshal(encoded, &config.MultiWave) != nil || len(config.MultiWave) == 0 {
				return config, fmt.Errorf("%s.multiWave must be a list of signal names", fieldPath)
			}
			if scales, ok := raw["multiWaveScales"]; ok {
				encoded, err := json.Marshal(scales)
				if err != nil || json.Unmarshal(encoded, &config.MultiWaveScales) != nil {
					return config, fmt.Errorf("%s.multiWaveScales must map names to numbers", fieldPath)
				}
			}
		}
	}
	if config.Folder, err = collectionOptionalString(raw, "folder", fieldPath); err != nil {
		return config, err
	}
	if config.GrepKeys, err = collectionOptionalString(raw, "grepKeys", fieldPath); err != nil {
		return config, err
	}
	if config.Name, err = collectionOptionalString(raw, "name", fieldPath); err != nil {
		return config, err
	}
	if config.ImportMode, err = collectionOptionalString(raw, "importMode", fieldPath); err != nil {
		return config, err
	}
	config.ImportMode = strings.ToLower(config.ImportMode)
	if config.ImportMode != "" && config.ImportMode != "single" && config.ImportMode != "table" {
		return config, fmt.Errorf("%s.importMode must be single or table", fieldPath)
	}
	if config.HeaderRow, err = collectionOptionalInt(raw, "headerRow", fieldPath); err != nil {
		return config, err
	}
	if config.IndexColumn, err = collectionOptionalString(raw, "indexColumn", fieldPath); err != nil {
		return config, err
	}
	if utf8.RuneCountInString(config.IndexColumn) > 256 {
		return config, fmt.Errorf("%s.indexColumn cannot exceed 256 characters", fieldPath)
	}
	if config.Delimiter, err = collectionOptionalString(raw, "delimiter", fieldPath); err != nil {
		return config, err
	}
	if len(config.Delimiter) > 1 {
		normalizedDelimiter := strings.ToLower(config.Delimiter)
		allowed := map[string]bool{
			"auto": true, "comma": true, "csv": true, "tab": true,
			"tsv": true, "whitespace": true, "space": true, "single": true,
			"unknown": true,
		}
		if !allowed[normalizedDelimiter] {
			if autoGenerated {
				config.Delimiter = ""
			} else {
				return config, fmt.Errorf(
					"%s.delimiter %q is not supported", fieldPath, config.Delimiter)
			}
		} else {
			config.Delimiter = normalizedDelimiter
		}
	}
	if config.Parser, err = collectionOptionalString(raw, "parser", fieldPath); err != nil {
		return config, err
	}
	if config.SchemaHash, err = collectionOptionalString(raw, "schemaHash", fieldPath); err != nil {
		return config, err
	}
	if rawHasSeq, supplied := raw["hasSeq"]; supplied {
		hasSeq, ok := rawHasSeq.(bool)
		if !ok {
			return config, fmt.Errorf("%s.hasSeq must be true or false", fieldPath)
		}
		config.HasSeq = &hasSeq
	}
	if rawTable, supplied := raw["tbl"]; supplied {
		table, ok := rawTable.(map[string]any)
		if !ok {
			return config, fmt.Errorf("%s.tbl must be an object", fieldPath)
		}
		config.Tbl = make(map[string]string, len(table))
		for rawValue, rawKeyword := range table {
			keyword, keywordOK := rawKeyword.(string)
			if !keywordOK {
				return config, fmt.Errorf("%s.tbl[%q] must be a string", fieldPath, rawValue)
			}
			config.Tbl[rawValue] = keyword
		}
	}
	config.Columns, err = normalizeCollectionColumns(raw["columns"], raw["renames"], fieldPath)
	if err != nil {
		return config, err
	}
	return config, nil
}

func effectiveCollectionPresetPath(
	usrGen collectionRuleConfig,
	autoGen collectionRuleConfig,
) collectionPresetPath {
	effective := collectionPresetPath{UsrGen: usrGen, AutoGen: autoGen}
	effective.Formula = usrGen.Formula
	effective.Folder = usrGen.Folder
	if effective.Folder == "" {
		effective.Folder = autoGen.Folder
	}
	if effective.Folder == "" {
		effective.Folder = "."
	}
	effective.GrepKeys = usrGen.GrepKeys
	if effective.GrepKeys == "" {
		effective.GrepKeys = autoGen.GrepKeys
	}
	effective.Name = usrGen.Name
	if effective.Name == "" {
		effective.Name = autoGen.Name
	}
	effective.ImportMode = usrGen.ImportMode
	if effective.ImportMode == "" {
		effective.ImportMode = autoGen.ImportMode
	}
	effective.HeaderRow = usrGen.HeaderRow
	if effective.HeaderRow == 0 {
		effective.HeaderRow = autoGen.HeaderRow
	}
	effective.IndexColumn = usrGen.IndexColumn
	if effective.IndexColumn == "" {
		effective.IndexColumn = autoGen.IndexColumn
	}
	effective.Delimiter = usrGen.Delimiter
	if effective.Delimiter == "" {
		effective.Delimiter = autoGen.Delimiter
	}
	effective.Parser = usrGen.Parser
	if effective.Parser == "" {
		effective.Parser = autoGen.Parser
	}
	effective.SchemaHash = usrGen.SchemaHash
	if effective.SchemaHash == "" {
		effective.SchemaHash = autoGen.SchemaHash
	}
	if usrGen.HasSeq != nil {
		effective.HasSeq = *usrGen.HasSeq
	} else if autoGen.HasSeq != nil {
		effective.HasSeq = *autoGen.HasSeq
	}
	if len(usrGen.Columns) > 0 {
		effective.Columns = append([]collectionColumnConfig{}, usrGen.Columns...)
	} else {
		effective.Columns = append([]collectionColumnConfig{}, autoGen.Columns...)
	}
	if len(usrGen.Tbl) > 0 {
		effective.Tbl = maps.Clone(usrGen.Tbl)
	} else if len(autoGen.Tbl) > 0 {
		effective.Tbl = maps.Clone(autoGen.Tbl)
	}
	return effective
}

func parseCollectionPythonFString(template string) (string, bool) {
	text := strings.TrimSpace(template)
	if len(text) < 3 {
		return text, false
	}
	quoteIndex := -1
	lower := strings.ToLower(text)
	if lower[0] == 'f' && (text[1] == '"' || text[1] == '\'') {
		quoteIndex = 1
	} else if len(text) >= 4 &&
		((lower[:2] == "fr") || (lower[:2] == "rf")) &&
		(text[2] == '"' || text[2] == '\'') {
		quoteIndex = 2
	}
	if quoteIndex < 0 || text[len(text)-1] != text[quoteIndex] {
		return text, false
	}
	return text[quoteIndex+1 : len(text)-1], true
}

func extractCollectionTemplateVariables(template string) []string {
	result := []string{}
	seen := make(map[string]bool)
	if body, isFString := parseCollectionPythonFString(template); isFString {
		for index := 0; index < len(body); index++ {
			if body[index] != '{' {
				continue
			}
			if index+1 < len(body) && body[index+1] == '{' {
				index++
				continue
			}
			endOffset := strings.IndexByte(body[index+1:], '}')
			if endOffset < 0 {
				break
			}
			end := index + 1 + endOffset
			name := strings.TrimSpace(body[index+1 : end])
			if collectionPythonVariableNamePattern.MatchString(name) && !seen[name] {
				seen[name] = true
				result = append(result, name)
			}
			index = end
		}
		return result
	}
	for _, match := range collectionTemplateVariablePattern.FindAllStringSubmatch(template, -1) {
		for groupIndex := 1; groupIndex < len(match); groupIndex++ {
			name := match[groupIndex]
			if name == "" || seen[name] {
				continue
			}
			seen[name] = true
			result = append(result, name)
			break
		}
	}
	return result
}

func normalizeCollectionFormula(value any, fieldPath string) (*collectionFormulaConfig, error) {
	raw := map[string]any{}
	if text, ok := value.(string); ok {
		raw["cycle0"] = text
	} else {
		var valid bool
		raw, valid = value.(map[string]any)
		if !valid {
			return nil, fmt.Errorf("%s must be an object", fieldPath)
		}
	}
	readExpression := func(keys ...string) (string, error) {
		for _, key := range keys {
			value, supplied := raw[key]
			if !supplied || value == nil {
				continue
			}
			text, ok := value.(string)
			if !ok {
				return "", fmt.Errorf("%s.%s must be a string", fieldPath, key)
			}
			if len(text) > 65536 {
				return "", fmt.Errorf("%s.%s is too long", fieldPath, key)
			}
			return text, nil
		}
		return "", nil
	}
	cycle0, err := readExpression("cycle0", "0 cycle", "at0")
	if err != nil {
		return nil, err
	}
	cycle05, err := readExpression("cycle05", "cycle0_5", "0.5 cycle", "at05")
	if err != nil {
		return nil, err
	}
	return &collectionFormulaConfig{Cycle0: cycle0, Cycle05: cycle05}, nil
}

func normalizeCollectionPreset(value any) (collectionPreset, error) {
	raw, ok := value.(map[string]any)
	if !ok {
		return collectionPreset{}, errors.New("preset must be a JSON object")
	}
	rawVars := []any{}
	if rawValue, supplied := raw["vars"]; supplied {
		rawVars, ok = anyList(rawValue)
		if !ok {
			return collectionPreset{}, errors.New(
				"vars must be an array or may be omitted for automatic extraction",
			)
		}
	}
	if len(rawVars) > collectionMaxVariables {
		return collectionPreset{}, fmt.Errorf("vars cannot contain more than %d items", collectionMaxVariables)
	}
	preset := collectionPreset{
		Vars:  make([]string, 0, len(rawVars)),
		Paths: []collectionPresetPath{},
	}
	commDly, delayErr := collectionDelay(raw, "commDly", "commDly")
	if delayErr != nil {
		return collectionPreset{}, delayErr
	}
	preset.CommDly = commDly
	if err := preset.readOffsets(raw); err != nil {
		return collectionPreset{}, err
	}
	declaredVariables := make([]string, 0, len(rawVars))
	seenDeclaredVariables := make(map[string]bool)
	for index, rawVariable := range rawVars {
		name, ok := rawVariable.(string)
		name = strings.TrimSpace(name)
		if !ok || name == "" || !collectionVariableNamePattern.MatchString(name) {
			return collectionPreset{}, fmt.Errorf("vars[%d] is not a valid variable name", index)
		}
		if seenDeclaredVariables[name] {
			return collectionPreset{}, fmt.Errorf("vars contains duplicate variable %s", name)
		}
		seenDeclaredVariables[name] = true
		declaredVariables = append(declaredVariables, name)
	}
	referencedVariables := []string{}
	seenReferencedVariables := make(map[string]bool)
	collectReferencedVariables := func(template string) error {
		for _, variableName := range extractCollectionTemplateVariables(template) {
			if seenReferencedVariables[variableName] {
				continue
			}
			if len(referencedVariables) >= collectionMaxVariables {
				return fmt.Errorf(
					"preset templates cannot contain more than %d variables",
					collectionMaxVariables,
				)
			}
			seenReferencedVariables[variableName] = true
			referencedVariables = append(referencedVariables, variableName)
		}
		return nil
	}

	rawPaths, ok := anyList(raw["paths"])
	if !ok {
		return collectionPreset{}, errors.New("paths must be an array")
	}
	// One explicit path produces at least one rule. Apply the same budget
	// here and after variable expansion, regardless of how the preset was written.
	if len(rawPaths) > collectionMaxExpandedRules {
		return collectionPreset{}, fmt.Errorf("paths 最多支持 %d 条，当前为 %d 条", collectionMaxExpandedRules, len(rawPaths))
	}
	for index, rawPath := range rawPaths {
		entry, ok := rawPath.(map[string]any)
		if !ok {
			return collectionPreset{}, fmt.Errorf("paths[%d] must be an object", index)
		}
		usrRaw := map[string]any{}
		autoRaw := map[string]any{}
		_, nestedUsr := entry["usrGen"]
		_, nestedAuto := entry["autoGen"]
		if nestedUsr || nestedAuto {
			if rawUsr, supplied := entry["usrGen"]; supplied {
				var valid bool
				usrRaw, valid = rawUsr.(map[string]any)
				if !valid {
					return collectionPreset{}, fmt.Errorf("paths[%d].usrGen must be an object", index)
				}
			}
			if rawAuto, supplied := entry["autoGen"]; supplied {
				var valid bool
				autoRaw, valid = rawAuto.(map[string]any)
				if !valid {
					return collectionPreset{}, fmt.Errorf("paths[%d].autoGen must be an object", index)
				}
			}
			if value, supplied := entry["tbl"]; supplied {
				if _, nested := usrRaw["tbl"]; !nested {
					usrRaw["tbl"] = value
				}
			}
		} else {
			// Legacy presets are migrated without changing their single-signal behavior.
			for _, key := range []string{"folder", "grepKeys", "name", "tag", "tbl", "dly"} {
				if value, supplied := entry[key]; supplied {
					usrRaw[key] = value
				}
			}
			autoRaw["importMode"] = "single"
			if value, supplied := entry["hasSeq"]; supplied {
				usrRaw["hasSeq"] = value
				autoRaw["hasSeq"] = value
			}
		}
		var formula *collectionFormulaConfig
		rawFormula, formulaSupplied := usrRaw["formula"]
		formulaPath := fmt.Sprintf("paths[%d].usrGen.formula", index)
		if !formulaSupplied {
			rawFormula, formulaSupplied = entry["formula"]
			formulaPath = fmt.Sprintf("paths[%d].formula", index)
		}
		if formulaSupplied {
			var formulaErr error
			formula, formulaErr = normalizeCollectionFormula(rawFormula, formulaPath)
			if formulaErr != nil {
				return collectionPreset{}, formulaErr
			}
		}
		usrGen, configErr := normalizeCollectionRuleConfig(
			usrRaw, fmt.Sprintf("paths[%d].usrGen", index), false)
		if configErr != nil {
			return collectionPreset{}, configErr
		}
		if _, supplied := usrRaw["dly"]; supplied {
			usrGen.Dly, configErr = preset.parseOffset(usrRaw, "dly", fmt.Sprintf("paths[%d].usrGen.dly", index))
			if configErr != nil {
				return collectionPreset{}, configErr
			}
		}
		autoGen, configErr := normalizeCollectionRuleConfig(
			autoRaw, fmt.Sprintf("paths[%d].autoGen", index), true)
		if configErr != nil {
			return collectionPreset{}, configErr
		}
		if formula != nil || len(usrGen.MultiWave) > 0 {
			if formula != nil && len(usrGen.MultiWave) > 0 {
				return collectionPreset{}, fmt.Errorf("paths[%d] contains both formula and multiWave", index)
			}
			usrGen.Formula = formula
			if usrGen.Name == "" {
				return collectionPreset{}, fmt.Errorf(
					"paths[%d].usrGen.name must be a non-empty signal name", index)
			}
			if len(usrGen.Name) > 256 {
				return collectionPreset{}, fmt.Errorf("paths[%d].usrGen.name is too long", index)
			}
			if _, nameErr := normalizeSignalName(usrGen.Name); nameErr != nil {
				return collectionPreset{}, fmt.Errorf("paths[%d].usrGen.name: %w", index, nameErr)
			}
			effective := effectiveCollectionPresetPath(usrGen, autoGen)
			effective.ImportMode = "formula"
			preset.Paths = append(preset.Paths, effective)
			continue
		}
		if usrGen.Folder == "" {
			usrGen.Folder = "."
		}
		if usrGen.GrepKeys == "" {
			return collectionPreset{}, fmt.Errorf(
				"paths[%d].usrGen.grepKeys must be a non-empty regex string", index)
		}
		if len(usrGen.Folder) > 2048 || len(usrGen.GrepKeys) > 4096 ||
			len(usrGen.Name) > 256 {
			return collectionPreset{}, fmt.Errorf("paths[%d] contains an overlong value", index)
		}
		if usrGen.Name != "" {
			if _, nameErr := normalizeSignalName(usrGen.Name); nameErr != nil {
				return collectionPreset{}, fmt.Errorf("paths[%d].usrGen.name: %w", index, nameErr)
			}
		}
		for _, template := range []string{usrGen.Folder, usrGen.GrepKeys, usrGen.Name} {
			if collectErr := collectReferencedVariables(template); collectErr != nil {
				return collectionPreset{}, collectErr
			}
		}
		preset.Paths = append(
			preset.Paths,
			effectiveCollectionPresetPath(usrGen, autoGen),
		)
	}
	addedVariables := make(map[string]bool)
	for _, name := range declaredVariables {
		if !seenReferencedVariables[name] || addedVariables[name] {
			continue
		}
		addedVariables[name] = true
		preset.Vars = append(preset.Vars, name)
	}
	for _, name := range referencedVariables {
		if addedVariables[name] {
			continue
		}
		addedVariables[name] = true
		preset.Vars = append(preset.Vars, name)
	}
	return preset, nil
}

func normalizeCollectionVariables(
	value any,
	preset collectionPreset,
) (map[string]string, error) {
	raw := map[string]any{}
	if value != nil {
		var ok bool
		raw, ok = value.(map[string]any)
		if !ok {
			return nil, errors.New("variables must be an object")
		}
	}
	result := make(map[string]string, len(preset.Vars))
	for _, name := range preset.Vars {
		rawValue, supplied := raw[name]
		text := ""
		if supplied {
			var ok bool
			text, ok = rawValue.(string)
			if !ok {
				return nil, fmt.Errorf("variable %s must be a string", name)
			}
			text = strings.TrimSpace(text)
		}
		if text == "" {
			text = "0"
		}
		if len(text) > 512 {
			return nil, fmt.Errorf("variable %s is too long", name)
		}
		result[name] = text
	}
	return result, nil
}

func renderCollectionPythonFString(
	body string,
	preset collectionPreset,
	values map[string]string,
	regexValues bool,
) (string, error) {
	knownVariables := make(map[string]bool, len(preset.Vars))
	for _, name := range preset.Vars {
		knownVariables[name] = true
	}
	var result strings.Builder
	result.Grow(len(body))
	for index := 0; index < len(body); {
		if index+1 < len(body) && body[index:index+2] == "{{" {
			result.WriteByte('{')
			index += 2
			continue
		}
		if index+1 < len(body) && body[index:index+2] == "}}" {
			result.WriteByte('}')
			index += 2
			continue
		}
		if body[index] != '{' {
			result.WriteByte(body[index])
			index++
			continue
		}
		endOffset := strings.IndexByte(body[index+1:], '}')
		if endOffset < 0 {
			return "", errors.New("unterminated Python f-string placeholder")
		}
		end := index + 1 + endOffset
		name := strings.TrimSpace(body[index+1 : end])
		if !collectionPythonVariableNamePattern.MatchString(name) {
			return "", fmt.Errorf(
				"unsupported Python f-string expression {%s}; use a variable name",
				name,
			)
		}
		if !knownVariables[name] {
			return "", fmt.Errorf("unresolved preset variable {%s}", name)
		}
		value := strings.TrimSpace(values[name])
		if value == "" {
			value = "0"
		}
		if regexValues {
			value = regexp.QuoteMeta(value)
		}
		result.WriteString(value)
		index = end + 1
	}
	return result.String(), nil
}

func expandCollectionTemplate(
	template string,
	preset collectionPreset,
	values map[string]string,
	regexValues bool,
) (string, error) {
	if body, isFString := parseCollectionPythonFString(template); isFString {
		return renderCollectionPythonFString(body, preset, values, regexValues)
	}
	result := template
	for _, name := range preset.Vars {
		value := strings.TrimSpace(values[name])
		if value == "" {
			value = "0"
		}
		if regexValues {
			value = regexp.QuoteMeta(value)
		}
		for _, placeholder := range []string{
			"${" + name + "}",
			"{{" + name + "}}",
			"{" + name + "}",
		} {
			result = strings.ReplaceAll(result, placeholder, value)
		}
	}
	if unresolved := collectionUnresolvedVariablePattern.FindString(result); unresolved != "" {
		return "", fmt.Errorf("unresolved preset variable %s", unresolved)
	}
	return result, nil
}

func normalizeLocalPathInput(rawPath, baseDir string) (string, error) {
	path, err := absoluteLocalPathInput(rawPath, baseDir)
	if err != nil {
		return "", err
	}
	return relocateLegacyImportPath(path, baseDir), nil
}

func absoluteLocalPathInput(rawPath, baseDir string) (string, error) {
	value := strings.TrimSpace(rawPath)
	if len(value) >= 2 {
		first, last := value[0], value[len(value)-1]
		if (first == '"' && last == '"') || (first == '\'' && last == '\'') {
			value = strings.TrimSpace(value[1 : len(value)-1])
		}
	}
	if value == "" {
		return "", errors.New("local path is required")
	}
	if strings.HasPrefix(strings.ToLower(value), "file:") {
		parsed, err := url.Parse(value)
		if err != nil || !strings.EqualFold(parsed.Scheme, "file") {
			return "", errors.New("invalid local file URL")
		}
		decodedPath, decodeErr := url.PathUnescape(parsed.EscapedPath())
		if decodeErr != nil {
			return "", errors.New("invalid local file URL")
		}
		if parsed.Host != "" && !strings.EqualFold(parsed.Host, "localhost") {
			if runtime.GOOS != "windows" {
				return "", errors.New("remote file URLs are not supported")
			}
			value = `\\` + parsed.Host + filepath.FromSlash(decodedPath)
		} else {
			value = filepath.FromSlash(decodedPath)
			if runtime.GOOS == "windows" && len(value) >= 3 &&
				(value[0] == '\\' || value[0] == '/') && value[2] == ':' {
				value = value[1:]
			}
		}
	}
	if value == "~" || strings.HasPrefix(value, "~/") || strings.HasPrefix(value, `~\`) {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", fmt.Errorf("could not resolve home directory: %w", err)
		}
		if value == "~" {
			value = home
		} else {
			value = filepath.Join(home, filepath.FromSlash(value[2:]))
		}
	}
	if !filepath.IsAbs(value) {
		value = filepath.Join(baseDir, value)
	}
	resolved, err := filepath.Abs(value)
	if err != nil {
		return "", fmt.Errorf("invalid local path: %w", err)
	}
	return resolved, nil
}

func resolveCollectionRoot(rawPath, baseDir string) (string, error) {
	resolved, err := normalizeLocalPathInput(rawPath, baseDir)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return "", fmt.Errorf("data folder was not found: %s", resolved)
	}
	if !info.IsDir() {
		return "", errors.New("data folder path must point to a directory")
	}
	return canonicalExistingPath(resolved), nil
}

func resolveCollectionPresetFile(rawPath, baseDir string) (string, error) {
	resolved, _, err := resolvePastedImportPath(rawPath, baseDir)
	if err != nil {
		return "", err
	}
	if !strings.EqualFold(filepath.Ext(resolved), ".json") {
		return "", errors.New("preset file must use the .json extension")
	}
	return resolved, nil
}

func collectionJSONErrorLocation(data []byte, err error) (int, int) {
	var syntaxError *json.SyntaxError
	if !errors.As(err, &syntaxError) {
		return 0, 0
	}
	offset := int(syntaxError.Offset) - 1
	if offset < 0 {
		offset = 0
	}
	if offset > len(data) {
		offset = len(data)
	}
	line, column := 1, 1
	for index := 0; index < offset; index++ {
		if data[index] == '\n' {
			line, column = line+1, 1
		} else {
			column++
		}
	}
	return line, column
}

func loadCollectionPresetDocument(
	rawPath string,
	baseDir string,
) (collectionPresetDocument, string, error) {
	presetPath, err := resolveCollectionPresetFile(rawPath, baseDir)
	if err != nil {
		return collectionPresetDocument{}, "", err
	}
	info, err := os.Stat(presetPath)
	if err != nil {
		return collectionPresetDocument{}, "", err
	}
	if info.Size() > collectionPresetMaxBytes {
		return collectionPresetDocument{}, "", errors.New("preset JSON cannot exceed 1 MB")
	}
	data, err := os.ReadFile(presetPath)
	if err != nil {
		return collectionPresetDocument{}, "", err
	}
	text := strings.TrimPrefix(string(data), "\uFEFF")
	document := collectionPresetDocument{Text: text}
	jsonData := []byte(text)
	var raw map[string]any
	if err = json.Unmarshal(jsonData, &raw); err != nil {
		document.PresetError = fmt.Sprintf("preset JSON is invalid: %v", err)
		document.ErrorLine, document.ErrorColumn = collectionJSONErrorLocation(jsonData, err)
		return document, presetPath, nil
	}
	preset, err := normalizeCollectionPreset(raw)
	if err != nil {
		document.PresetError = err.Error()
		return document, presetPath, nil
	}
	document.Preset = preset
	document.Valid = true
	return document, presetPath, nil
}

func loadCollectionPreset(rawPath, baseDir string) (collectionPreset, string, error) {
	document, presetPath, err := loadCollectionPresetDocument(rawPath, baseDir)
	if err != nil {
		return collectionPreset{}, "", err
	}
	if !document.Valid {
		return collectionPreset{}, "", errors.New(document.PresetError)
	}
	return document.Preset, presetPath, nil
}

func saveCollectionPreset(
	rawPath string,
	baseDir string,
	preset collectionPreset,
) (string, error) {
	resolved, err := normalizeLocalPathInput(rawPath, baseDir)
	if err != nil {
		return "", err
	}
	if !strings.EqualFold(filepath.Ext(resolved), ".json") {
		resolved += ".json"
	}
	if info, statErr := os.Stat(resolved); statErr == nil && info.IsDir() {
		return "", errors.New("preset save path points to a directory")
	}
	stored := collectionPresetFile{
		InnerType:        collectionPresetInnerType,
		collectionPreset: preset,
	}
	if err = writeJSONAtomically(resolved, stored); err != nil {
		return "", err
	}
	return resolved, nil
}

func isDiscoverableCollectionPreset(path string) bool {
	info, err := os.Stat(path)
	if err != nil {
		return false
	}
	if !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > collectionPresetMaxBytes {
		return false
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	data = bytes.TrimPrefix(data, []byte("\xef\xbb\xbf"))
	var marker struct {
		InnerType string `json:"InnerType"`
	}
	if err = json.Unmarshal(data, &marker); err != nil {
		return false
	}
	if innerType := strings.TrimSpace(marker.InnerType); innerType != "" {
		return innerType == collectionPresetInnerType
	}

	// Handwritten and older presets can lack the marker. Validate their rules
	// before listing them, rather than treating any JSON with paths as a preset.
	var raw map[string]any
	if err = json.Unmarshal(data, &raw); err != nil {
		return false
	}
	preset, err := normalizeCollectionPreset(raw)
	return err == nil && len(preset.Paths) > 0
}

func discoverCollectionPresets(
	rawRootPath string,
	baseDir string,
) (collectionPresetDiscoveryResult, error) {
	startedAt := time.Now()
	result := collectionPresetDiscoveryResult{
		Entries: []collectionPresetDiscoveryEntry{},
	}
	rootPath, err := resolveCollectionRoot(rawRootPath, baseDir)
	if err != nil {
		return result, err
	}
	result.SearchPath = rootPath
	scanLimitReached := errors.New("collection preset scan limit reached")
	err = filepath.WalkDir(rootPath, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			if samePath(path, rootPath) {
				return walkErr
			}
			result.SkippedFiles++
			if entry != nil && entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if entry.Type()&os.ModeSymlink != 0 {
			return nil
		}
		if entry.IsDir() {
			return nil
		}
		result.VisitedFiles++
		if result.VisitedFiles > collectionPresetScanLimit {
			result.Truncated = true
			return scanLimitReached
		}
		if !strings.EqualFold(filepath.Ext(entry.Name()), ".json") {
			return nil
		}
		if !isDiscoverableCollectionPreset(path) {
			return nil
		}
		if len(result.Entries) >= collectionPresetResultLimit {
			result.Truncated = true
			return scanLimitReached
		}
		info, infoErr := entry.Info()
		if infoErr != nil {
			result.SkippedFiles++
			return nil
		}
		relativePath, relativeErr := filepath.Rel(rootPath, path)
		if relativeErr != nil || relativePath == "." || relativePath == ".." ||
			strings.HasPrefix(relativePath, ".."+string(os.PathSeparator)) {
			result.SkippedFiles++
			return nil
		}
		result.Entries = append(result.Entries, collectionPresetDiscoveryEntry{
			RelativePath: filepath.ToSlash(relativePath),
			FileName:     entry.Name(),
			Size:         info.Size(),
			ModifiedAt:   info.ModTime().UTC().Format(timeFormatRFC3339Nano),
		})
		return nil
	})
	if err != nil && !errors.Is(err, scanLimitReached) {
		return collectionPresetDiscoveryResult{}, err
	}
	sort.Slice(result.Entries, func(left, right int) bool {
		return strings.ToLower(result.Entries[left].RelativePath) <
			strings.ToLower(result.Entries[right].RelativePath)
	})
	result.ResultCount = len(result.Entries)
	result.DurationMS = time.Since(startedAt).Milliseconds()
	return result, nil
}

func resolveDiscoveredCollectionPreset(
	rawRootPath string,
	rawRelativePath string,
	baseDir string,
) (string, string, error) {
	presetPath, normalizedRelative, err := resolveDiscoveredCollectionPresetFile(
		rawRootPath, rawRelativePath, baseDir)
	if err != nil {
		return "", "", err
	}
	if !isDiscoverableCollectionPreset(presetPath) {
		return "", "", errors.New("selected file is not a batch waveform import preset")
	}
	return presetPath, normalizedRelative, nil
}

func resolveDiscoveredCollectionPresetFile(
	rawRootPath string,
	rawRelativePath string,
	baseDir string,
) (string, string, error) {
	rootPath, err := resolveCollectionRoot(rawRootPath, baseDir)
	if err != nil {
		return "", "", err
	}
	relativePath := filepath.Clean(filepath.FromSlash(strings.TrimSpace(rawRelativePath)))
	if relativePath == "." || filepath.IsAbs(relativePath) || filepath.VolumeName(relativePath) != "" {
		return "", "", errors.New("preset relative path is invalid")
	}
	candidate := canonicalExistingPath(filepath.Join(rootPath, relativePath))
	containedPath, err := filepath.Rel(rootPath, candidate)
	if err != nil || containedPath == ".." || strings.HasPrefix(containedPath, ".."+string(os.PathSeparator)) {
		return "", "", errors.New("preset path is outside the search folder")
	}
	presetPath, err := resolveCollectionPresetFile(candidate, baseDir)
	if err != nil {
		return "", "", err
	}
	normalizedRelative, err := filepath.Rel(rootPath, presetPath)
	if err != nil || normalizedRelative == ".." ||
		strings.HasPrefix(normalizedRelative, ".."+string(os.PathSeparator)) {
		return "", "", errors.New("preset path is outside the search folder")
	}
	return presetPath, filepath.ToSlash(normalizedRelative), nil
}

func loadDiscoveredCollectionPresetDocument(
	rawRootPath string,
	rawRelativePath string,
	baseDir string,
) (collectionPresetDocument, string, string, error) {
	presetPath, relativePath, err := resolveDiscoveredCollectionPresetFile(
		rawRootPath, rawRelativePath, baseDir)
	if err != nil {
		return collectionPresetDocument{}, "", "", err
	}
	document, resolvedPath, err := loadCollectionPresetDocument(presetPath, baseDir)
	if err != nil {
		return collectionPresetDocument{}, "", "", err
	}
	return document, resolvedPath, relativePath, nil
}

func loadDiscoveredCollectionPreset(
	rawRootPath string,
	rawRelativePath string,
	baseDir string,
) (collectionPreset, string, string, error) {
	presetPath, relativePath, err := resolveDiscoveredCollectionPreset(
		rawRootPath, rawRelativePath, baseDir)
	if err != nil {
		return collectionPreset{}, "", "", err
	}
	preset, resolvedPath, err := loadCollectionPreset(presetPath, baseDir)
	if err != nil {
		return collectionPreset{}, "", "", err
	}
	return preset, resolvedPath, relativePath, nil
}

const timeFormatRFC3339Nano = "2006-01-02T15:04:05.999999999Z07:00"

func collectionPathKey(value string) string {
	value = filepath.Clean(value)
	if runtime.GOOS == "windows" {
		return strings.ToLower(value)
	}
	return value
}

func collectionScanRoots(rules []collectionCompiledRule) []string {
	unique := make(map[string]string)
	for _, rule := range rules {
		unique[collectionPathKey(rule.searchPath)] = rule.searchPath
	}
	candidates := make([]string, 0, len(unique))
	for _, searchPath := range unique {
		candidates = append(candidates, searchPath)
	}
	sort.Slice(candidates, func(left, right int) bool {
		return collectionPathKey(candidates[left]) < collectionPathKey(candidates[right])
	})
	return candidates
}

func collectionFileInFolder(folderPath, filePath string) bool {
	return collectionPathKey(filepath.Dir(filePath)) == collectionPathKey(folderPath)
}

var errCollectionFileOutsideRoot = errors.New("a matched file moved outside the selected data folder")

type collectionFileProbe struct {
	path string
	info os.FileInfo
	err  error
}

// Resolving a path can require a filesystem round trip for every directory.
// Probe distinct paths concurrently, then validate in preset order.
func probeCollectionFiles(root string, files map[string]*collectionFileProbe) {
	queue := make([]*collectionFileProbe, 0, len(files))
	for raw := range files {
		file := &collectionFileProbe{path: raw}
		files[raw] = file
		queue = append(queue, file)
	}
	workers := min(runtime.GOMAXPROCS(0), collectionParserWorkers, len(queue))
	var wg sync.WaitGroup
	for start := range workers {
		wg.Go(func() {
			for i := start; i < len(queue); i += workers {
				file := queue[i]
				file.path = canonicalExistingPath(file.path)
				if !pathInside(root, file.path) {
					file.err = errCollectionFileOutsideRoot
					continue
				}
				file.info, file.err = os.Stat(file.path)
			}
		})
	}
	wg.Wait()
}

func scanCollectionFiles(
	rootPath string,
	rules []collectionCompiledRule,
	result *collectionSearchResult,
	runner collectionRegexSearchRunner,
) error {
	scanRoots := collectionScanRoots(rules)
	result.ScanCount = len(scanRoots)
	if len(rules) == 0 {
		return nil
	}
	if runner == nil {
		return errors.New("Python regex matcher is not available")
	}
	requestRules := make([]collectionRegexSearchRule, len(rules))
	rulesByEntry := make(map[int]collectionCompiledRule, len(rules))
	for index, rule := range rules {
		requestRules[index] = collectionRegexSearchRule{
			EntryIndex: rule.entryIndex,
			SearchPath: rule.searchPath,
			Pattern:    rule.pattern,
		}
		rulesByEntry[rule.entryIndex] = rule
	}
	response, err := runner(collectionRegexSearchRequest{
		RootPath: rootPath, ScanRoots: scanRoots, Rules: requestRules,
		MaxVisitedFiles:   collectionMaxVisitedFiles,
		MaxMatchesPerRule: collectionMaxMatchesPerPath,
	})
	if err != nil {
		return err
	}
	if response.VisitedFiles < 0 || response.VisitedFiles > collectionMaxVisitedFiles {
		return errors.New("Python regex matcher returned an invalid visited file count")
	}
	result.VisitedFiles = response.VisitedFiles
	seenGroups := make(map[int]bool)
	files := make(map[string]*collectionFileProbe)
	for _, group := range response.Matches {
		_, found := rulesByEntry[group.EntryIndex]
		if !found || seenGroups[group.EntryIndex] {
			return errors.New("Python regex matcher returned an invalid rule result")
		}
		seenGroups[group.EntryIndex] = true
		if len(group.Paths) > collectionMaxMatchesPerPath {
			return fmt.Errorf(
				"paths[%d] matched more than %d files",
				result.Entries[group.EntryIndex].Index,
				collectionMaxMatchesPerPath,
			)
		}
		for _, rawPath := range group.Paths {
			files[rawPath] = nil
		}
	}
	if len(seenGroups) != len(rules) {
		return errors.New("Python regex matcher returned incomplete rule results")
	}
	probeCollectionFiles(rootPath, files)
	matches := make(map[string]collectionFileMatch, len(files))
	for _, group := range response.Matches {
		rule := rulesByEntry[group.EntryIndex]
		seenPaths := make(map[string]bool, len(group.Paths))
		for _, rawPath := range group.Paths {
			file := files[rawPath]
			path := file.path
			pathKey := collectionPathKey(path)
			if seenPaths[pathKey] || !collectionFileInFolder(rule.searchPath, path) {
				return errors.New("Python regex matcher returned an invalid file path")
			}
			seenPaths[pathKey] = true
			if match, known := matches[rawPath]; known {
				result.Entries[group.EntryIndex].Matches = append(result.Entries[group.EntryIndex].Matches, match)
				continue
			}
			if file.err != nil {
				return file.err
			}
			info := file.info
			if !info.Mode().IsRegular() {
				return fmt.Errorf("matched path is not a regular file: %s", path)
			}
			relative, relativeErr := filepath.Rel(rootPath, path)
			if relativeErr != nil {
				relative = filepath.Base(path)
			}
			match := collectionFileMatch{
				Path: path, RelativePath: filepath.ToSlash(relative),
				FileName: filepath.Base(path), Size: info.Size(),
				ModifiedAt: info.ModTime().UTC().Format(timeFormatRFC3339Nano),
			}
			matches[rawPath] = match
			result.Entries[group.EntryIndex].Matches = append(result.Entries[group.EntryIndex].Matches, match)
		}
	}
	return nil
}

type collectionHeaderCandidate struct {
	HeaderRow int
	Delimiter string
	Headers   []string
	Score     int
}

type collectionTextPreview struct {
	lines          []string
	firstIndexRows int
	headerStart    int
	headerLines    []string
}

const collectionPreviewLines = 256

func readCollectionPreviewLines(sourcePath string, headerRow int) (collectionTextPreview, error) {
	var preview collectionTextPreview
	if headerRow > 1000000 {
		return preview, errors.New("标题行不能超过 1000000")
	}
	if headerRow >= collectionPreviewLines {
		preview.headerStart = headerRow
	}
	file, err := os.Open(sourcePath)
	if err != nil {
		return preview, err
	}
	defer file.Close()
	scanner := bufio.NewScanner(file)
	scanner.Split(splitImportLines)
	scanner.Buffer(make([]byte, 64*1024), 512*1024)
	// The first indexed group can exceed the table preview. Count it in the
	// same scan, retaining only the bounded preview, even for shared files.
	firstIndex, counting := -1, true
	limit := collectionPreviewLines
	if preview.headerStart > 0 {
		// Retain the head for automatic detection and a bounded window at the requested row.
		limit = preview.headerStart + collectionPreviewLines - 1
	}
	for n := 1; (n <= limit || counting) && scanner.Scan(); n++ {
		if !counting && n > collectionPreviewLines && n < preview.headerStart {
			continue
		}
		line := strings.TrimPrefix(scanner.Text(), "\uFEFF")
		if n <= collectionPreviewLines {
			preview.lines = append(preview.lines, line)
		}
		if preview.headerStart > 0 && n >= preview.headerStart && n <= limit {
			preview.headerLines = append(preview.headerLines, line)
		}
		if !counting {
			continue
		}
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, "//") {
			continue
		}
		end := strings.IndexAny(line, " \t,;")
		if end < 1 {
			counting = false
			continue
		}
		index, err := strconv.Atoi(line[:end])
		if err != nil || index < 0 || (firstIndex >= 0 && index != firstIndex) {
			counting = false
			continue
		}
		firstIndex = index
		preview.firstIndexRows++
		counting = preview.firstIndexRows <= 10000
	}
	return preview, scanner.Err()
}

func collectionSinglePreviewCacheKey(match collectionFileMatch) string {
	return canonicalExistingPath(match.Path) + "\x00" +
		strconv.FormatInt(match.Size, 10) + "\x00" + match.ModifiedAt
}

func buildCollectionSinglePreviewIndex(
	match collectionFileMatch,
) (collectionSinglePreviewIndex, error) {
	sourcePath := canonicalExistingPath(match.Path)
	file, err := os.Open(sourcePath)
	if err != nil {
		return collectionSinglePreviewIndex{}, err
	}
	defer file.Close()

	buffer := make([]byte, 64*1024)
	checkpoints := []int64{0}
	totalLines := 0
	offset := int64(0)
	hasBytes := false
	lastByte := byte(0)
	for {
		count, readErr := file.Read(buffer)
		if count > 0 {
			hasBytes = true
			lastByte = buffer[count-1]
			for index, value := range buffer[:count] {
				if value != '\n' {
					continue
				}
				totalLines++
				if totalLines%collectionSingleIndexStride == 0 {
					checkpoints = append(checkpoints, offset+int64(index)+1)
				}
			}
			offset += int64(count)
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			return collectionSinglePreviewIndex{}, readErr
		}
	}
	if hasBytes && lastByte != '\n' {
		totalLines++
	}
	return collectionSinglePreviewIndex{
		createdAt: time.Now(), sourcePath: sourcePath,
		size: match.Size, modifiedAt: match.ModifiedAt,
		totalLines: totalLines, checkpoints: checkpoints,
	}, nil
}

func (s *service) collectionSinglePreviewIndex(
	match collectionFileMatch,
) (collectionSinglePreviewIndex, error) {
	key := collectionSinglePreviewCacheKey(match)
	now := time.Now()
	s.collectionPreviewMu.Lock()
	if cached, found := s.collectionPreviewCache[key]; found &&
		now.Sub(cached.createdAt) <= collectionSingleIndexTTL {
		s.collectionPreviewMu.Unlock()
		return cached, nil
	}
	s.collectionPreviewMu.Unlock()

	indexed, err := buildCollectionSinglePreviewIndex(match)
	if err != nil {
		return collectionSinglePreviewIndex{}, err
	}
	s.collectionPreviewMu.Lock()
	defer s.collectionPreviewMu.Unlock()
	if s.collectionPreviewCache == nil {
		s.collectionPreviewCache = make(map[string]collectionSinglePreviewIndex)
	}
	for cacheKey, cached := range s.collectionPreviewCache {
		if now.Sub(cached.createdAt) > collectionSingleIndexTTL {
			delete(s.collectionPreviewCache, cacheKey)
		}
	}
	for len(s.collectionPreviewCache) >= collectionSingleIndexLimit {
		oldestKey := ""
		var oldestTime time.Time
		for cacheKey, cached := range s.collectionPreviewCache {
			if oldestKey == "" || cached.createdAt.Before(oldestTime) {
				oldestKey = cacheKey
				oldestTime = cached.createdAt
			}
		}
		if oldestKey == "" {
			break
		}
		delete(s.collectionPreviewCache, oldestKey)
	}
	s.collectionPreviewCache[key] = indexed
	return indexed, nil
}

func readCollectionSinglePreviewLine(
	reader *bufio.Reader,
) (string, bool, bool, error) {
	const captureByteLimit = 16 * 1024
	data := make([]byte, 0, 512)
	found := false
	truncated := false
	for {
		fragment, err := reader.ReadSlice('\n')
		if len(fragment) > 0 {
			found = true
			remaining := captureByteLimit - len(data)
			if remaining > 0 {
				copyCount := len(fragment)
				if copyCount > remaining {
					copyCount = remaining
				}
				data = append(data, fragment[:copyCount]...)
			}
			if len(fragment) > remaining {
				truncated = true
			}
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if errors.Is(err, io.EOF) {
			if !found {
				return "", false, false, nil
			}
			break
		}
		if err != nil {
			return "", false, false, err
		}
		break
	}
	text := strings.TrimSuffix(string(data), "\n")
	text = strings.TrimSuffix(text, "\r")
	text = strings.ToValidUTF8(text, "\uFFFD")
	runes := []rune(text)
	if len(runes) > collectionSinglePreviewRunes {
		text = string(runes[:collectionSinglePreviewRunes])
		truncated = true
	}
	if truncated {
		text += "..."
	}
	return text, true, truncated, nil
}

func readCollectionSinglePreviewHead(
	sourcePath string,
	lineCount int,
) ([]collectionSinglePreviewLine, bool, error) {
	file, err := os.Open(sourcePath)
	if err != nil {
		return nil, false, err
	}
	defer file.Close()
	reader := bufio.NewReaderSize(file, 64*1024)
	lines := make([]collectionSinglePreviewLine, 0, lineCount)
	for lineNumber := 1; lineNumber <= lineCount+1; lineNumber++ {
		text, found, truncated, readErr := readCollectionSinglePreviewLine(reader)
		if readErr != nil {
			return nil, false, readErr
		}
		if !found {
			return lines, false, nil
		}
		if lineNumber > lineCount {
			return lines, true, nil
		}
		lines = append(lines, collectionSinglePreviewLine{
			Number: lineNumber, Text: text, Truncated: truncated,
		})
	}
	return lines, false, nil
}

func readCollectionSinglePreviewRange(
	indexed collectionSinglePreviewIndex,
	startLine int,
	lineCount int,
) ([]collectionSinglePreviewLine, error) {
	if indexed.totalLines == 0 {
		return []collectionSinglePreviewLine{}, nil
	}
	checkpoint := (startLine - 1) / collectionSingleIndexStride
	if checkpoint < 0 || checkpoint >= len(indexed.checkpoints) {
		return nil, errors.New("单文件预览起始行超出范围")
	}
	file, err := os.Open(indexed.sourcePath)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	if _, err = file.Seek(indexed.checkpoints[checkpoint], io.SeekStart); err != nil {
		return nil, err
	}
	reader := bufio.NewReaderSize(file, 64*1024)
	currentLine := checkpoint*collectionSingleIndexStride + 1
	for currentLine < startLine {
		_, found, _, readErr := readCollectionSinglePreviewLine(reader)
		if readErr != nil {
			return nil, readErr
		}
		if !found {
			return nil, errors.New("单文件预览起始行超出范围")
		}
		currentLine++
	}
	lines := make([]collectionSinglePreviewLine, 0, lineCount)
	for len(lines) < lineCount && currentLine <= indexed.totalLines {
		text, found, truncated, readErr := readCollectionSinglePreviewLine(reader)
		if readErr != nil {
			return nil, readErr
		}
		if !found {
			break
		}
		lines = append(lines, collectionSinglePreviewLine{
			Number: currentLine, Text: text, Truncated: truncated,
		})
		currentLine++
	}
	return lines, nil
}

func collectionSinglePreviewDelimiter(delimiter, line, fileName string) string {
	delimiter = strings.ToLower(strings.TrimSpace(delimiter))
	switch delimiter {
	case "csv":
		return "comma"
	case "tsv":
		return "tab"
	case "space":
		return "whitespace"
	case "", "auto", "unknown":
		return collectionDelimiterForLine(line, fileName)
	default:
		return delimiter
	}
}

func joinCollectionSinglePreviewColumns(columns []string, delimiter string) string {
	switch delimiter {
	case "comma":
		var output strings.Builder
		writer := csv.NewWriter(&output)
		if err := writer.Write(columns); err != nil {
			return strings.Join(columns, ",")
		}
		writer.Flush()
		if writer.Error() != nil {
			return strings.Join(columns, ",")
		}
		return strings.TrimSuffix(strings.TrimSuffix(output.String(), "\n"), "\r")
	case "tab":
		return strings.Join(columns, "\t")
	case "whitespace":
		return strings.Join(columns, " ")
	default:
		if utf8.RuneCountInString(delimiter) == 1 {
			return strings.Join(columns, delimiter)
		}
		return strings.Join(columns, " ")
	}
}

func collectionSinglePreviewWithoutSequenceColumn(
	lines []collectionSinglePreviewLine,
	delimiter string,
	fileName string,
) []collectionSinglePreviewLine {
	result := make([]collectionSinglePreviewLine, len(lines))
	copy(result, lines)
	for index := range result {
		trimmed := strings.TrimSpace(result[index].Text)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") ||
			strings.HasPrefix(trimmed, "//") {
			continue
		}
		effectiveDelimiter := collectionSinglePreviewDelimiter(
			delimiter, result[index].Text, fileName)
		columns := collectionSplitColumns(result[index].Text, effectiveDelimiter)
		if len(columns) <= 1 {
			result[index].Text = ""
			continue
		}
		result[index].Text = joinCollectionSinglePreviewColumns(
			columns[1:], effectiveDelimiter)
	}
	return result
}

func collectionDelimiterForLine(line, fileName string) string {
	if countDelimitedColumns(line, '\t') > 1 {
		return "tab"
	}
	if countDelimitedColumns(line, ',') > 1 {
		return "comma"
	}
	if len(strings.Fields(line)) > 1 {
		return "whitespace"
	}
	switch strings.ToLower(filepath.Ext(fileName)) {
	case ".csv":
		return "comma"
	case ".tsv":
		return "tab"
	default:
		return "single"
	}
}

func collectionSplitColumns(line, delimiter string) []string {
	delimiter = strings.ToLower(strings.TrimSpace(delimiter))
	switch delimiter {
	case "csv":
		delimiter = "comma"
	case "tsv":
		delimiter = "tab"
	case "space":
		delimiter = "whitespace"
	}
	if len(delimiter) == 1 && delimiter != " " {
		parts := strings.Split(strings.TrimSpace(line), delimiter)
		for index := range parts {
			parts[index] = strings.TrimSpace(parts[index])
		}
		return parts
	}
	return splitSampleColumns(line, delimiter)
}

func collectionHeaderNameError(headers []string, row int) error {
	seen := make(map[string]bool, len(headers))
	for column, name := range headers {
		if name == "" {
			return fmt.Errorf("第 %d 行第 %d 列缺少信号名，请修改标题行", row, column+1)
		}
		if seen[name] {
			return fmt.Errorf("第 %d 行信号名重复：%s，请修改标题行", row, name)
		}
		seen[name] = true
	}
	return nil
}

// Identify the header before rejecting malformed names. Otherwise the first
// textual sample can silently become the header and overwrite unrelated signals.
func collectionLooksLikeHeader(headers []string) bool {
	if len(headers) < 2 {
		return false
	}
	textual := 0
	for _, header := range headers {
		if header != "" && !importNumber.MatchString(header) && (len(header) == 1 || !looksComplexLiteral(header)) {
			textual++
		}
	}
	return textual > 0 && textual*2 >= len(headers)
}

func collectionHeaderAt(
	lines []string,
	fileName string,
	headerRow int,
	delimiter string,
) (collectionHeaderCandidate, bool) {
	if headerRow < 1 || headerRow > len(lines) {
		return collectionHeaderCandidate{}, false
	}
	line := lines[headerRow-1]
	trimmed := strings.TrimSpace(line)
	if trimmed == "" || strings.HasPrefix(trimmed, "#") || strings.HasPrefix(trimmed, "//") {
		return collectionHeaderCandidate{}, false
	}
	if delimiter == "" || delimiter == "auto" {
		delimiter = collectionDelimiterForLine(line, fileName)
	}
	if delimiter == "single" {
		return collectionHeaderCandidate{}, false
	}
	headers := collectionSplitColumns(line, delimiter)
	if !collectionLooksLikeHeader(headers) {
		return collectionHeaderCandidate{}, false
	}
	matchingRows := 0
	for index := headerRow; index < len(lines) && matchingRows < 3; index++ {
		candidate := strings.TrimSpace(lines[index])
		if candidate == "" || strings.HasPrefix(candidate, "#") ||
			strings.HasPrefix(candidate, "//") {
			continue
		}
		if len(collectionSplitColumns(lines[index], delimiter)) == len(headers) {
			matchingRows++
		}
	}
	if matchingRows == 0 {
		return collectionHeaderCandidate{}, false
	}
	return collectionHeaderCandidate{
		HeaderRow: headerRow,
		Delimiter: delimiter,
		Headers:   headers,
		Score:     matchingRows*4 + len(headers),
	}, true
}

func detectCollectionHeader(
	lines []string,
	fileName string,
	preferredRow int,
	preferredDelimiter string,
) (collectionHeaderCandidate, bool) {
	if preferredRow > 0 {
		if candidate, ok := collectionHeaderAt(
			lines, fileName, preferredRow, preferredDelimiter); ok {
			candidate.Score += 100
			return candidate, true
		}
	}
	best := collectionHeaderCandidate{}
	limit := len(lines)
	if limit > 32 {
		limit = 32
	}
	for index := 0; index < limit; index++ {
		candidate, ok := collectionHeaderAt(lines, fileName, index+1, "auto")
		if !ok {
			continue
		}
		if index == 0 {
			candidate.Score++
		}
		if strings.EqualFold(filepath.Ext(fileName), ".csv") &&
			candidate.Delimiter == "comma" {
			candidate.Score += 2
		}
		if strings.EqualFold(filepath.Ext(fileName), ".tsv") &&
			candidate.Delimiter == "tab" {
			candidate.Score += 2
		}
		if candidate.Score > best.Score {
			best = candidate
		}
	}
	return best, best.Score > 0
}

func collectionSchemaHash(mode, delimiter string, headers []string) string {
	payload := mode + "\x00" + delimiter + "\x00" + strings.Join(headers, "\x00")
	sum := sha256.Sum256([]byte(payload))
	return fmt.Sprintf("%x", sum[:8])
}

func mergeCollectionColumns(
	headers []string,
	existing []collectionColumnConfig,
	enableNew bool,
) []collectionColumnConfig {
	bySource := make(map[string]collectionColumnConfig, len(existing))
	for _, column := range existing {
		bySource[column.Source] = column
	}
	merged := make([]collectionColumnConfig, 0, len(headers))
	for _, source := range headers {
		column, found := bySource[source]
		if !found {
			column = collectionColumnConfig{Source: source, Enabled: enableNew, Name: source}
		}
		column.Source = source
		if strings.TrimSpace(column.Name) == "" {
			column.Name = source
		}
		merged = append(merged, column)
	}
	return merged
}

func collectionDefaultSignalName(fileName string) string {
	name := strings.TrimSuffix(filepath.Base(fileName), filepath.Ext(fileName))
	name = strings.TrimSpace(name)
	if name == "" {
		return "signal"
	}
	return name
}

func collectionPreviewCell(value string) string {
	runes := []rune(strings.TrimSpace(value))
	if len(runes) <= collectionPreviewCellLimit {
		return string(runes)
	}
	return string(runes[:collectionPreviewCellLimit]) + "..."
}

type collectionPreviewFilterClause struct {
	operator       string
	operand        string
	operandNumber  float64
	operandNumeric bool
}

type collectionPreviewFilter struct {
	columnIndex int
	groups      [][]collectionPreviewFilterClause
}

func collectionFilterNumber(value string) (float64, bool) {
	text := strings.TrimSpace(value)
	number, err := strconv.ParseFloat(text, 64)
	if errors.Is(err, strconv.ErrRange) {
		return number, collectionFilterDecimal(text) != nil
	}
	return number, err == nil && !math.IsNaN(number) && !math.IsInf(number, 0)
}

func collectionFilterDecimal(text string) *big.Rat {
	// Rat otherwise treats a leading zero on an integer as octal.
	if !strings.ContainsAny(text, ".eE") {
		text += ".0"
	}
	value, _ := new(big.Rat).SetString(strings.ReplaceAll(text, "_", ""))
	return value
}

func collectionFilterOperand(value string) (string, error) {
	text := strings.TrimSpace(value)
	if len(text) < 2 || text[0] != text[len(text)-1] ||
		(text[0] != '\'' && text[0] != '"') {
		return text, nil
	}
	if text[0] == '"' {
		var decoded string
		if err := json.Unmarshal([]byte(text), &decoded); err != nil {
			return "", errors.New("filter contains an invalid quoted value")
		}
		return decoded, nil
	}
	body := text[1 : len(text)-1]
	body = strings.ReplaceAll(body, `\'`, `'`)
	body = strings.ReplaceAll(body, `\\`, `\`)
	return body, nil
}

func compileCollectionPreviewFilter(
	expression string,
	source string,
) ([][]collectionPreviewFilterClause, error) {
	text := strings.TrimSpace(expression)
	if text == "" {
		return nil, nil
	}
	groups := make([][]collectionPreviewFilterClause, 0)
	for _, rawGroup := range strings.Split(text, "||") {
		if strings.TrimSpace(rawGroup) == "" {
			return nil, fmt.Errorf("filter for %s contains an empty OR condition", source)
		}
		clauses := make([]collectionPreviewFilterClause, 0)
		for _, rawClause := range strings.Split(rawGroup, "&&") {
			clauseText := strings.TrimSpace(rawClause)
			if clauseText == "" {
				return nil, fmt.Errorf("filter for %s contains an empty AND condition", source)
			}
			operator := "=="
			operandText := clauseText
			for _, candidate := range []string{"==", "!=", ">=", "<=", ">", "<", "="} {
				if strings.HasPrefix(clauseText, candidate) {
					operator = candidate
					operandText = strings.TrimSpace(clauseText[len(candidate):])
					break
				}
			}
			if operandText == "" {
				return nil, fmt.Errorf("filter for %s is missing a comparison value", source)
			}
			operand, err := collectionFilterOperand(operandText)
			if err != nil {
				return nil, err
			}
			operandNumber, operandNumeric := collectionFilterNumber(operand)
			if (operator == ">" || operator == ">=" || operator == "<" || operator == "<=") &&
				!operandNumeric {
				return nil, fmt.Errorf(
					"filter for %s requires a numeric value after %s", source, operator)
			}
			clauses = append(clauses, collectionPreviewFilterClause{
				operator: operator, operand: operand,
				operandNumber: operandNumber, operandNumeric: operandNumeric,
			})
		}
		groups = append(groups, clauses)
	}
	return groups, nil
}

func collectionPreviewFilterClauseMatches(
	value string,
	clause collectionPreviewFilterClause,
) bool {
	valueText := strings.TrimSpace(value)
	valueNumber, valueNumeric := collectionFilterNumber(valueText)
	numeric := valueNumeric && clause.operandNumeric
	order := cmp.Compare(valueNumber, clause.operandNumber)
	// Distinct decimal values can round to the same float64. Resolve only
	// ties in exact arithmetic to match the Python import filter.
	if numeric && order == 0 && valueText != clause.operand &&
		(len(valueText) > 15 || len(clause.operand) > 15 || math.Abs(valueNumber) < 1e-307) {
		left, right := collectionFilterDecimal(valueText), collectionFilterDecimal(clause.operand)
		if left != nil && right != nil {
			order = left.Cmp(right)
		}
	}
	if clause.operator == "=" || clause.operator == "==" || clause.operator == "!=" {
		matched := valueText == clause.operand
		if numeric {
			matched = order == 0
		}
		if clause.operator == "!=" {
			return !matched
		}
		return matched
	}
	if !numeric {
		return false
	}
	switch clause.operator {
	case ">":
		return order > 0
	case ">=":
		return order >= 0
	case "<":
		return order < 0
	default:
		return order <= 0
	}
}

func collectionPreviewFilterMatches(value string, groups [][]collectionPreviewFilterClause) bool {
	for _, group := range groups {
		matched := true
		for _, clause := range group {
			if !collectionPreviewFilterClauseMatches(value, clause) {
				matched = false
				break
			}
		}
		if matched {
			return true
		}
	}
	return false
}

func collectionTablePreview(
	lines []string,
	headerRow int,
	delimiter string,
	headers []string,
	configuredColumns []collectionColumnConfig,
) ([]string, [][]string, bool, error) {
	columnCount := len(headers)
	truncated := columnCount > collectionPreviewColumnLimit
	if columnCount > collectionPreviewColumnLimit {
		columnCount = collectionPreviewColumnLimit
	}
	columns := make([]string, columnCount)
	for index := 0; index < columnCount; index++ {
		columns[index] = collectionPreviewCell(headers[index])
	}
	headerIndexes := make(map[string]int, len(headers))
	for index, header := range headers {
		headerIndexes[header] = index
	}
	filters := make([]collectionPreviewFilter, 0)
	for _, column := range configuredColumns {
		if strings.TrimSpace(column.Filter) == "" {
			continue
		}
		columnIndex, found := headerIndexes[column.Source]
		if !found {
			return nil, nil, false, fmt.Errorf(
				"selected table column is missing: %s", column.Source)
		}
		groups, err := compileCollectionPreviewFilter(column.Filter, column.Source)
		if err != nil {
			return nil, nil, false, err
		}
		filters = append(filters, collectionPreviewFilter{
			columnIndex: columnIndex,
			groups:      groups,
		})
	}
	rows := make([][]string, 0, collectionPreviewRowLimit)
	for index := headerRow; index < len(lines) && len(rows) < collectionPreviewRowLimit; index++ {
		line := strings.TrimSpace(lines[index])
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, "//") {
			continue
		}
		values := collectionSplitColumns(lines[index], delimiter)
		matches := true
		for _, filter := range filters {
			value := ""
			if filter.columnIndex < len(values) {
				value = values[filter.columnIndex]
			}
			if !collectionPreviewFilterMatches(value, filter.groups) {
				matches = false
				break
			}
		}
		if !matches {
			continue
		}
		row := make([]string, columnCount)
		for column := 0; column < columnCount && column < len(values); column++ {
			row[column] = collectionPreviewCell(values[column])
		}
		rows = append(rows, row)
	}
	return columns, rows, truncated, nil
}

func prepareCollectionEntry(
	rule collectionPresetPath,
	match collectionFileMatch,
	forcedHeaderRow int,
	managers ...*importManager,
) (collectionPresetPath, collectionSearchEntry, error) {
	if isNPYFile(match.Path) {
		var manager *importManager
		if len(managers) > 0 {
			manager = managers[0]
		}
		return prepareNPYCollectionEntry(rule, match, manager)
	}
	headerRow := rule.HeaderRow
	if forcedHeaderRow > 0 {
		headerRow = forcedHeaderRow
	}
	lines, err := readCollectionPreviewLines(match.Path, headerRow)
	if err != nil {
		return rule, collectionSearchEntry{}, err
	}
	return prepareCollectionTextEntry(rule, match, forcedHeaderRow, lines)
}

type collectionSingleLayout struct {
	Width   int  `json:"width"`
	Complex bool `json:"complex"`
}

type collectionSingleLayouts struct {
	Automatic collectionSingleLayout `json:"automatic"`
	Indexed   collectionSingleLayout `json:"indexed"`
}

func (entry *collectionSearchEntry) setSingleOutputs(layouts collectionSingleLayouts) error {
	entry.SingleLayouts = &layouts
	layout := layouts.Automatic
	if entry.HasSeq {
		layout = layouts.Indexed
	}
	if layout.Width < 1 || layout.Width > 10000 {
		return fmt.Errorf("invalid array length %d; expected 1 to 10000 elements per time point", layout.Width)
	}
	entry.ComplexDetected = layout.Complex
	names := []string{entry.Name}
	if layout.Complex {
		names = []string{entry.Name + "_I", entry.Name + "_Q"}
	}
	entry.OutputNames = make([]string, 0, layout.Width*len(names))
	for index := 0; index < layout.Width; index++ {
		for _, name := range names {
			if layout.Width > 1 {
				name += "_" + strconv.Itoa(index)
			}
			entry.OutputNames = append(entry.OutputNames, name)
		}
	}
	return nil
}

func prepareCollectionTextEntry(rule collectionPresetPath, match collectionFileMatch, forcedHeaderRow int, preview collectionTextPreview) (collectionPresetPath, collectionSearchEntry, error) {
	lines := preview.lines
	prepared := rule
	entry := collectionSearchEntry{
		Index: -1, Name: rule.Name, HasSeq: rule.HasSeq,
		IndexColumn: rule.IndexColumn,
		Columns:     []collectionColumnConfig{}, OutputNames: []string{},
	}
	preferredRow := rule.HeaderRow
	if forcedHeaderRow > 0 {
		preferredRow = forcedHeaderRow
	}
	header, tableDetected := detectCollectionHeader(
		lines, match.FileName, preferredRow, rule.Delimiter)
	previewRow := header.HeaderRow
	if preferredRow > 0 && preferredRow == preview.headerStart {
		if late, ok := collectionHeaderAt(preview.headerLines, match.FileName, 1, rule.Delimiter); ok {
			lines, header, tableDetected = preview.headerLines, late, true
			previewRow, header.HeaderRow = 1, preferredRow
		}
	}
	mode := rule.UsrGen.ImportMode
	if forcedHeaderRow > 0 || (rule.UsrGen.HeaderRow > 0 && mode != "single") {
		mode = "table"
		entry.ImportMode, entry.HeaderRow = mode, preferredRow
		if !tableDetected || header.HeaderRow != preferredRow {
			return rule, entry, fmt.Errorf("第 %d 行不是有效标题行或下方无匹配数据，请修改标题行", preferredRow)
		}
	} else if mode == "" {
		if tableDetected {
			mode = "table"
		} else {
			mode = "single"
		}
	}
	if mode == "table" {
		entry.ImportMode, entry.HeaderRow = mode, header.HeaderRow
		if !tableDetected {
			return rule, entry, errors.New("无法识别表格标题行，请修改标题行")
		}
		if err := collectionHeaderNameError(header.Headers, header.HeaderRow); err != nil {
			return rule, entry, err
		}
		// A hand-written columns list selects a subset; autoGen is a remembered schema.
		columns := mergeCollectionColumns(header.Headers, rule.Columns, len(rule.UsrGen.Columns) == 0)
		indexColumn := strings.TrimSpace(rule.IndexColumn)
		if indexColumn != "" {
			found := false
			for _, headerName := range header.Headers {
				if headerName == indexColumn {
					found = true
					break
				}
			}
			if !found {
				if strings.TrimSpace(rule.UsrGen.IndexColumn) != "" {
					return rule, entry, fmt.Errorf(
						"selected table index column is missing: %s", indexColumn)
				}
				indexColumn = ""
			}
		}
		autoGen := rule.AutoGen
		autoGen.ImportMode = "table"
		autoGen.HeaderRow = header.HeaderRow
		autoGen.Delimiter = header.Delimiter
		autoGen.Parser = "parse_table_data"
		autoGen.Columns = columns
		autoGen.IndexColumn = indexColumn
		autoGen.SchemaHash = collectionSchemaHash("table", header.Delimiter, header.Headers)
		autoGen.HasSeq = nil
		prepared = effectiveCollectionPresetPath(rule.UsrGen, autoGen)
		prepared.Columns = columns
		entry.Name = rule.Name
		if entry.Name == "" {
			entry.Name = collectionDefaultSignalName(match.FileName)
		}
		entry.ImportMode = "table"
		entry.HeaderRow = header.HeaderRow
		entry.IndexColumn = indexColumn
		entry.Delimiter = header.Delimiter
		entry.Parser = autoGen.Parser
		entry.Columns = columns
		entry.SchemaHash = autoGen.SchemaHash
		previewColumns, previewRows, previewTruncated, previewErr := collectionTablePreview(
			lines, previewRow, header.Delimiter, header.Headers, columns)
		if previewErr != nil {
			return rule, entry, previewErr
		}
		entry.PreviewColumns = previewColumns
		entry.PreviewRows = previewRows
		entry.PreviewTruncated = previewTruncated
		complexSources, complexErr := collectionTableComplexSources(
			lines, previewRow, header.Delimiter, header.Headers, columns, indexColumn)
		if complexErr != nil {
			return rule, entry, complexErr
		}
		entry.ComplexDetected = len(complexSources) > 0
		entry.ComplexSources = complexSources
		complexSourceSet := make(map[string]bool, len(complexSources))
		for _, source := range complexSources {
			complexSourceSet[source] = true
		}
		for _, column := range columns {
			if column.Enabled && column.Source != indexColumn {
				if complexSourceSet[column.Source] {
					entry.OutputNames = append(
						entry.OutputNames, column.Name+"_I", column.Name+"_Q")
				} else {
					entry.OutputNames = append(entry.OutputNames, column.Name)
				}
			}
		}
		if len(entry.OutputNames) == 0 {
			return rule, entry, errors.New(
				"select at least one waveform signal column besides the index column")
		}
	} else {
		// Generated settings are hints; only an explicit user choice disables detection.
		hasSeqConfigured := rule.UsrGen.HasSeq != nil
		var analysis map[string]any
		if hasSeqConfigured {
			analysis = analyzeImportSample(match.FileName, lines, rule.HasSeq)
		} else {
			analysis = analyzeImportSample(match.FileName, lines)
		}
		hasSeq := boolValue(analysis["hasIndex"], rule.HasSeq)
		if hasSeqConfigured {
			hasSeq = rule.HasSeq
		}
		autoGen := rule.AutoGen
		autoGen.ImportMode = "single"
		autoGen.HeaderRow = 0
		autoGen.IndexColumn = ""
		autoGen.Delimiter = stringValue(analysis["delimiter"])
		autoGen.Parser = stringValue(analysis["recommendedParser"])
		autoGen.Columns = nil
		autoGen.SchemaHash = collectionSchemaHash(
			"single", autoGen.Delimiter,
			[]string{fmt.Sprintf("%d", intValue(analysis["columnCount"], 0))},
		)
		autoGen.HasSeq = &hasSeq
		prepared = effectiveCollectionPresetPath(rule.UsrGen, autoGen)
		entry.Name = rule.Name
		if entry.Name == "" {
			entry.Name = collectionDefaultSignalName(match.FileName)
		}
		if normalized, nameErr := normalizeSignalName(entry.Name); nameErr == nil {
			entry.Name = normalized
		} else {
			return rule, entry, nameErr
		}
		entry.HasSeq = hasSeq
		entry.ImportMode = "single"
		entry.Delimiter = autoGen.Delimiter
		entry.Parser = autoGen.Parser
		entry.SchemaHash = autoGen.SchemaHash
		automatic, indexed := analysis, analyzeImportSample(match.FileName, lines, !hasSeq)
		if hasSeq {
			automatic, indexed = indexed, automatic
		}
		if err := entry.setSingleOutputs(collectionSingleLayouts{
			Automatic: collectionSingleLayout{1, boolValue(automatic["complexDetected"], false)},
			Indexed:   collectionSingleLayout{max(1, preview.firstIndexRows), boolValue(indexed["complexDetected"], false)},
		}); err != nil {
			return rule, entry, err
		}
	}
	before, _ := json.Marshal(rule.AutoGen)
	after, _ := json.Marshal(prepared.AutoGen)
	entry.AutoGenChanged = string(before) != string(after)
	return prepared, entry, nil
}

// A variable expansion can match tables with different headers. Remember
// choices by source, not a copy of whichever file happened to come last.
func expandedTableConfig(config collectionRuleConfig, rule collectionPresetPath, tables []*collectionSearchEntry) collectionRuleConfig {
	mixed := false
	for _, table := range tables {
		if table.SchemaHash != config.SchemaHash {
			mixed = true
			break
		}
	}
	if !mixed {
		return config
	}
	config.SchemaHash = ""
	config.Columns = nil
	sources := make(map[string]bool)
	for _, table := range tables {
		for _, column := range table.Columns {
			sources[column.Source] = true
		}
	}
	if sources[rule.IndexColumn] {
		config.IndexColumn = rule.IndexColumn
	}
	// Use the submitted choices, not stale copies from the preview cache.
	// Unmodified columns will come from each file's header.
	for _, column := range rule.Columns {
		if sources[column.Source] && (!column.Enabled || column.Name != column.Source || column.Filter != "") {
			config.Columns = append(config.Columns, column)
		}
	}
	return config
}

// Each file owns a read scope, even when different rules interpret its first
// column differently. Only the ordered pass below publishes detected schemas.
func prepareCollectionPreviews(entries []collectionSearchEntry, preset collectionPreset, manager *importManager) []collectionRuleConfig {
	generated := make([]collectionRuleConfig, len(entries))
	prepare := func(index int, reads *collectionReadScope) {
		entry := &entries[index]
		sourceIndex := collectionEntryRuleIndex(*entry)
		runtimeRule := preset.Paths[sourceIndex]
		runtimeRule.Name = entry.Name
		if runtimeRule.Name == "" {
			runtimeRule.Name = collectionDefaultSignalName(entry.Matches[0].FileName) + entry.NameSuffix
		}
		preparedRule, preparedEntry, prepareErr := reads.prepare(runtimeRule, entry.Matches[0], manager)
		if prepareErr != nil {
			entry.Status = "config-error"
			entry.Message = prepareErr.Error()
			entry.ImportMode = runtimeRule.ImportMode
			entry.HeaderRow = runtimeRule.HeaderRow
			if preparedEntry.ImportMode == "table" {
				entry.ImportMode = "table"
				entry.HeaderRow = preparedEntry.HeaderRow
			}
			entry.IndexColumn = runtimeRule.IndexColumn
			entry.Delimiter = runtimeRule.Delimiter
			entry.Parser = runtimeRule.Parser
			entry.Columns = runtimeRule.Columns
			return
		}
		generated[index] = preparedRule.AutoGen
		entry.Name = preparedEntry.Name
		entry.HasSeq = preparedEntry.HasSeq
		entry.ImportMode = preparedEntry.ImportMode
		entry.HeaderRow = preparedEntry.HeaderRow
		entry.IndexColumn = preparedEntry.IndexColumn
		entry.Delimiter = preparedEntry.Delimiter
		entry.Parser = preparedEntry.Parser
		entry.Columns = preparedEntry.Columns
		entry.SchemaHash = preparedEntry.SchemaHash
		entry.OutputNames = preparedEntry.OutputNames
		entry.SingleLayouts = preparedEntry.SingleLayouts
		suffixCollectionTableNames(entry)
		entry.ComplexDetected = preparedEntry.ComplexDetected
		entry.ComplexSources = preparedEntry.ComplexSources
		entry.PreviewColumns = preparedEntry.PreviewColumns
		entry.PreviewRows = preparedEntry.PreviewRows
		entry.PreviewTruncated = preparedEntry.PreviewTruncated
		entry.NPY = preparedEntry.NPY
		entry.AutoGenChanged = preparedEntry.AutoGenChanged
	}

	groups := groupCollectionImports(entries)
	workers := min(runtime.GOMAXPROCS(0), collectionParserWorkers, len(groups))
	var wg sync.WaitGroup
	var numpy sync.Mutex // NPY preview starts a separate interpreter.
	for start := range workers {
		wg.Go(func() {
			for i := start; i < len(groups); i += workers {
				group := groups[i]
				npy := isNPYFile(entries[group[0]].Matches[0].Path)
				if npy {
					numpy.Lock()
				}
				reads := newCollectionReadScope()
				for _, index := range group {
					prepare(index, reads)
				}
				if npy {
					numpy.Unlock()
				}
			}
		})
	}
	wg.Wait()
	return generated
}

func searchCollectionFiles(
	rawRootPath string,
	baseDir string,
	preset collectionPreset,
	variables map[string]string,
	runner collectionRegexSearchRunner,
	managers ...*importManager,
) (collectionSearchResult, error) {
	startedAt := time.Now()
	var manager *importManager
	if len(managers) > 0 {
		manager = managers[0]
	}
	rootPath, err := resolveCollectionRoot(rawRootPath, baseDir)
	if err != nil {
		return collectionSearchResult{}, err
	}
	result := collectionSearchResult{
		RootPath: rootPath, Preset: preset, Variables: variables,
		Entries:     []collectionSearchEntry{},
		RegexEngine: "python-re",
	}
	options, err := collectionVariableOptions(preset, variables)
	if err != nil {
		return collectionSearchResult{}, err
	}
	rules := make([]collectionCompiledRule, 0, len(preset.Paths))
	resolvedFolders := make(map[string]string)
	defaults := make(map[string]string, len(options))
	for name, candidates := range options {
		defaults[name] = candidates[0]
	}
	for index, rule := range preset.Paths {
		names := preset.Vars
		if rule.Formula == nil {
			used := make(map[string]bool)
			for _, name := range extractCollectionTemplateVariables(rule.GrepKeys) {
				used[name] = true
			}
			names = nil
			for _, name := range preset.Vars {
				if used[name] {
					names = append(names, name)
				}
			}
		}
		combinations, err := expandCollectionVariables(names, options)
		if err != nil {
			return collectionSearchResult{}, fmt.Errorf("paths[%d]: %w", index, err)
		}
		if len(result.Entries)+len(combinations) > collectionMaxExpandedRules {
			return collectionSearchResult{}, fmt.Errorf("展开后的搜索规则最多支持 %d 条，请缩小候选范围", collectionMaxExpandedRules)
		}
		for combinationIndex, combination := range combinations {
			values := maps.Clone(defaults)
			maps.Copy(values, combination.values)
			if rule.Formula != nil {
				signalName, expandErr := expandCollectionTemplate(
					rule.Name, preset, values, false)
				if expandErr != nil {
					return collectionSearchResult{}, fmt.Errorf("paths[%d].name: %w", index, expandErr)
				}
				signalName, expandErr = normalizeSignalName(signalName + combination.suffix)
				if expandErr != nil {
					return collectionSearchResult{}, fmt.Errorf("paths[%d].name: %w", index, expandErr)
				}
				result.Entries = append(result.Entries, collectionSearchEntry{
					Index: len(result.Entries), SourceIndex: index,
					CombinationIndex: combinationIndex, Variables: combination.values, NameSuffix: combination.suffix,
					Name: signalName, ImportMode: "formula",
					Formula: rule.Formula, OutputNames: []string{signalName},
					Status: "formula", Matches: []collectionFileMatch{},
				})
				result.ResultCount++
				continue
			}
			folder, expandErr := expandCollectionTemplate(rule.Folder, preset, values, false)
			if expandErr != nil {
				return collectionSearchResult{}, fmt.Errorf("paths[%d].folder: %w", index, expandErr)
			}
			patternText, expandErr := expandCollectionTemplate(
				rule.GrepKeys, preset, values, true)
			if expandErr != nil {
				return collectionSearchResult{}, fmt.Errorf("paths[%d].grepKeys: %w", index, expandErr)
			}
			signalName := ""
			if rule.Name != "" {
				signalName, expandErr = expandCollectionTemplate(rule.Name, preset, values, false)
				if expandErr != nil {
					return collectionSearchResult{}, fmt.Errorf("paths[%d].name: %w", index, expandErr)
				}
				signalName, expandErr = normalizeSignalName(signalName + combination.suffix)
				if expandErr != nil {
					return collectionSearchResult{}, fmt.Errorf("paths[%d].name: %w", index, expandErr)
				}
			}
			if strings.TrimSpace(folder) == "" {
				folder = "."
			}
			if filepath.IsAbs(folder) {
				return collectionSearchResult{}, fmt.Errorf("paths[%d].folder must be relative", index)
			}
			searchPath, pathErr := filepath.Abs(filepath.Join(rootPath, filepath.FromSlash(folder)))
			if pathErr != nil || !pathInside(rootPath, searchPath) {
				return collectionSearchResult{}, fmt.Errorf("paths[%d].folder leaves the selected data folder", index)
			}
			entry := collectionSearchEntry{
				Index: len(result.Entries), SourceIndex: index,
				CombinationIndex: combinationIndex, Variables: combination.values, NameSuffix: combination.suffix,
				Folder: folder, SearchPath: searchPath,
				GrepKeys: rule.GrepKeys, ResolvedPattern: patternText,
				HasSeq: rule.HasSeq, Name: signalName, Matches: []collectionFileMatch{},
			}
			resolved, known := resolvedFolders[searchPath]
			if !known {
				if info, statErr := os.Stat(searchPath); statErr == nil && info.IsDir() {
					resolved = canonicalExistingPath(searchPath)
					if !pathInside(rootPath, resolved) {
						return collectionSearchResult{}, fmt.Errorf("paths[%d].folder resolves outside the selected folder", index)
					}
				}
				resolvedFolders[searchPath] = resolved
			}
			if resolved == "" {
				entry.Status = "folder-missing"
				entry.Message = "搜索目录不存在"
				result.Entries = append(result.Entries, entry)
				continue
			}
			entry.SearchPath = resolved
			entryIndex := len(result.Entries)
			result.Entries = append(result.Entries, entry)
			rules = append(rules, collectionCompiledRule{
				entryIndex: entryIndex, searchPath: resolved, pattern: patternText,
			})
		}
	}
	if len(result.Entries) != len(preset.Paths) {
		for i := range result.Entries {
			result.Entries[i].Expanded = true
		}
	}
	if err = scanCollectionFiles(rootPath, rules, &result, runner); err != nil {
		return collectionSearchResult{}, fmt.Errorf("collection search failed: %w", err)
	}
	// Never use an earlier match's detected schema to parse its siblings.
	result.Preset.Paths = append([]collectionPresetPath{}, preset.Paths...)
	expandedTables := make(map[int][]*collectionSearchEntry)
	for _, entry := range result.Entries {
		sort.Slice(entry.Matches, func(left, right int) bool {
			return entry.Matches[left].RelativePath < entry.Matches[right].RelativePath
		})
	}
	generated := prepareCollectionPreviews(result.Entries, preset, manager)
	for index := range result.Entries {
		entry := &result.Entries[index]
		if entry.Status == "formula" || entry.Status == "config-error" {
			continue
		}
		switch len(entry.Matches) {
		case 0:
			if entry.Status != "folder-missing" {
				entry.Status = "missing"
				entry.Message = "没有找到匹配文件"
			}
		case 1:
			entry.Status = "matched"
		default:
			entry.Status = "multiple"
			entry.Message = "匹配到多个文件，默认选择排序后的第一个文件"
		}
		if len(entry.Matches) == 0 {
			continue
		}
		sourceIndex := collectionEntryRuleIndex(*entry)
		result.Preset.Paths[sourceIndex] = effectiveCollectionPresetPath(
			preset.Paths[sourceIndex].UsrGen,
			generated[index],
		)
		if entry.Expanded && entry.ImportMode == "table" {
			expandedTables[sourceIndex] = append(expandedTables[sourceIndex], entry)
		}
		result.ResultCount++
	}
	for index, tables := range expandedTables {
		rule := result.Preset.Paths[index]
		if len(tables) > 1 && rule.ImportMode == "table" {
			result.Preset.Paths[index] = effectiveCollectionPresetPath(
				rule.UsrGen, expandedTableConfig(rule.AutoGen, preset.Paths[index], tables))
		}
	}
	result.Ready = result.ResultCount > 0

	nameEntries := make(map[string][]int)
	for index, entry := range result.Entries {
		if entry.Status == "matched" || entry.Status == "multiple" {
			for _, name := range entry.OutputNames {
				nameEntries[name] = append(nameEntries[name], index)
			}
		}
	}
	for name, indexes := range nameEntries {
		if len(indexes) < 2 {
			continue
		}
		result.Ready = false
		for _, index := range indexes {
			result.Entries[index].Status = "duplicate-name"
			result.Entries[index].Message = "多条规则生成了相同信号名：" + name
		}
	}
	result.DurationMS = time.Since(startedAt).Milliseconds()
	return result, nil
}

func collectionSearchSignature(
	rootPath string,
	preset collectionPreset,
	variables map[string]string,
) string {
	type searchRule struct {
		Folder   string                   `json:"folder"`
		GrepKeys string                   `json:"grepKeys"`
		Name     string                   `json:"name"`
		Formula  *collectionFormulaConfig `json:"formula,omitempty"`
	}
	rules := make([]searchRule, len(preset.Paths))
	for index, rule := range preset.Paths {
		rules[index] = searchRule{
			Folder: rule.Folder, GrepKeys: rule.GrepKeys, Name: rule.Name,
			Formula: rule.Formula,
		}
	}
	payload := struct {
		RootPath  string            `json:"rootPath"`
		Vars      []string          `json:"vars"`
		Rules     []searchRule      `json:"rules"`
		Variables map[string]string `json:"variables"`
	}{
		RootPath: rootPath, Vars: preset.Vars, Rules: rules, Variables: variables,
	}
	data, _ := json.Marshal(payload)
	sum := sha256.Sum256(data)
	return fmt.Sprintf("%x", sum[:])
}

func (s *service) rememberCollectionSearch(
	result collectionSearchResult,
) collectionSearchResult {
	now := time.Now()
	token := stableID("collection-search")
	result.SearchToken = token
	entry := collectionSearchCacheEntry{
		createdAt: now,
		signature: collectionSearchSignature(result.RootPath, result.Preset, result.Variables),
		result:    result,
	}
	s.collectionSearchMu.Lock()
	defer s.collectionSearchMu.Unlock()
	if s.collectionSearchCache == nil {
		s.collectionSearchCache = make(map[string]collectionSearchCacheEntry)
	}
	for key, cached := range s.collectionSearchCache {
		if now.Sub(cached.createdAt) > collectionSearchCacheTTL {
			delete(s.collectionSearchCache, key)
		}
	}
	for len(s.collectionSearchCache) >= collectionSearchCacheLimit {
		oldestKey := ""
		var oldestTime time.Time
		for key, cached := range s.collectionSearchCache {
			if oldestKey == "" || cached.createdAt.Before(oldestTime) {
				oldestKey = key
				oldestTime = cached.createdAt
			}
		}
		if oldestKey == "" {
			break
		}
		delete(s.collectionSearchCache, oldestKey)
	}
	s.collectionSearchCache[token] = entry
	return result
}

func validateCachedCollectionFiles(
	result collectionSearchResult,
	requireReady ...bool,
) error {
	mustBeReady := len(requireReady) == 0 || requireReady[0]
	if mustBeReady && !result.Ready {
		return errors.New("cached search results are incomplete")
	}
	matches := make([]collectionFileMatch, 0, len(result.Entries))
	formulaCount := 0
	files := make(map[string]*collectionFileProbe)
	for _, entry := range result.Entries {
		if entry.Status == "formula" && entry.ImportMode == "formula" {
			formulaCount++
			continue
		}
		if entry.Status == "missing" || entry.Status == "folder-missing" {
			if len(entry.Matches) != 0 {
				return errors.New("cached skipped search result contains a match")
			}
			continue
		}
		if len(entry.Matches) < 1 {
			return errors.New("cached search results are incomplete")
		}
		match := entry.Matches[0]
		matches = append(matches, match)
		files[match.Path] = nil
	}
	selectedCount := len(matches) + formulaCount
	if selectedCount == 0 || (mustBeReady && selectedCount != result.ResultCount) {
		return errors.New("cached search result count is invalid")
	}
	probeCollectionFiles(result.RootPath, files)
	for _, match := range matches {
		file := files[match.Path]
		if file.err == errCollectionFileOutsideRoot {
			return file.err
		}
		if file.err != nil || !file.info.Mode().IsRegular() {
			return fmt.Errorf("matched file is no longer available: %s", match.RelativePath)
		}
		if !match.sameVersion(file.info) {
			return fmt.Errorf("matched file changed after searching: %s", match.RelativePath)
		}
	}
	return nil
}

func (s *service) cachedCollectionSearch(
	token string,
	rawRootPath string,
	preset collectionPreset,
	variables map[string]string,
	requireReady ...bool,
) (collectionSearchResult, error) {
	token = strings.TrimSpace(token)
	if token == "" {
		return collectionSearchResult{}, errors.New("search token is missing; search again")
	}
	rootPath, err := resolveCollectionRoot(rawRootPath, s.config.rootDir)
	if err != nil {
		return collectionSearchResult{}, err
	}
	signature := collectionSearchSignature(rootPath, preset, variables)
	s.collectionSearchMu.Lock()
	cached, found := s.collectionSearchCache[token]
	if found && time.Since(cached.createdAt) > collectionSearchCacheTTL {
		delete(s.collectionSearchCache, token)
		found = false
	}
	s.collectionSearchMu.Unlock()
	if !found {
		return collectionSearchResult{}, errors.New("search results expired; search again")
	}
	if cached.signature != signature {
		return collectionSearchResult{}, errors.New("folder, variables, or preset changed; search again")
	}
	if err = validateCachedCollectionFiles(cached.result, requireReady...); err != nil {
		return collectionSearchResult{}, fmt.Errorf("%w; search again", err)
	}
	return cached.result, nil
}

func (s *service) parseCollectionEntry(
	ctx context.Context,
	catalog importCatalog,
	search collectionSearchResult,
	entry collectionSearchEntry,
	rule collectionPresetPath,
) collectionImportEntryResult {
	if err := ctx.Err(); err != nil {
		return collectionImportEntryResult{err: err}
	}
	match := entry.Matches[0]
	scope, _ := ctx.Value(collectionReadScopeKey{}).(*collectionReadScope)
	if scope != nil && scope.sourcePath != "" {
		match.Path = scope.sourcePath
	} else {
		match.Path = canonicalExistingPath(match.Path)
	}
	sourcePath := match.Path
	if !pathInside(search.RootPath, sourcePath) {
		return collectionImportEntryResult{
			err: errors.New("a matched file moved outside the selected data folder"),
		}
	}
	rule.Name = entry.Name
	if isNPYFile(sourcePath) {
		return s.parseNPYCollectionEntry(ctx, rule, entry, match)
	}
	var preparedRule collectionPresetPath
	var preparedEntry collectionSearchEntry
	var err error
	if scope != nil {
		preparedRule, preparedEntry, err = scope.prepare(rule, match, s.imports)
	} else {
		preparedRule, preparedEntry, err = prepareCollectionEntry(rule, match, 0)
	}
	if err != nil {
		return collectionImportEntryResult{err: fmt.Errorf("%s: %w", match.RelativePath, err)}
	}
	var result map[string]any
	var parser any
	var analysis map[string]any
	if preparedEntry.ImportMode == "table" {
		result, err = s.imports.runTableLocalFileWithOptionsContext(
			ctx,
			sourcePath,
			tableImportOptions{
				HeaderRow:          preparedRule.HeaderRow,
				IndexColumn:        preparedRule.IndexColumn,
				Delimiter:          preparedRule.Delimiter,
				Columns:            preparedRule.Columns,
				Tbl:                preparedRule.Tbl,
				CompactNumericData: true,
				SparseIndexedData:  true,
			},
		)
		parser = "parse_table_data"
		analysis = map[string]any{
			"importMode": "table", "headerRow": preparedRule.HeaderRow,
			"indexColumn": preparedRule.IndexColumn,
			"delimiter":   preparedRule.Delimiter,
		}
	} else {
		lines, readErr := importSampleForContext(ctx, sourcePath)
		if readErr != nil {
			return collectionImportEntryResult{err: readErr}
		}
		analysis = analyzeImportSample(match.FileName, lines, preparedRule.HasSeq)
		recommended := recommendScheme(catalog.Schemes, analysis)
		if recommended == nil {
			return collectionImportEntryResult{
				err: fmt.Errorf("no parser preset can process %s", match.RelativePath),
			}
		}
		parser = recommended["parser"]
		// Use the same validated scheme snapshot that produced the recommendation.
		// runSourceFileContext copies its options before applying per-signal overrides.
		scheme, ok := catalog.byID[stringValue(recommended["schemeId"])]
		if !ok {
			return collectionImportEntryResult{err: fmt.Errorf("missing parser preset for %s", match.RelativePath)}
		}
		result, err = s.imports.runSourceFileContext(
			ctx,
			scheme,
			intValue(recommended["mappingIndex"], -1),
			preparedEntry.Name,
			sourcePath,
			match.FileName,
			preparedRule.HasSeq,
			map[string]any{
				"tbl":                     preparedRule.Tbl,
				"compactNumericData":      true,
				"sparseIndexedData":       true,
				"compactNumericThreshold": collectionCompactNumericThreshold,
				"groupRepeatedSequence":   preparedRule.HasSeq,
			},
		)
	}
	if err != nil {
		return collectionImportEntryResult{
			err: fmt.Errorf("%s: %w", match.RelativePath, err),
		}
	}
	fileUpdates, _ := result["updates"].([]map[string]any)
	if preparedEntry.ImportMode == "table" && entry.NameSuffix != "" {
		for _, update := range fileUpdates {
			update["signal"] = stringValue(update["signal"]) + entry.NameSuffix
		}
	}
	if len(fileUpdates) == 0 {
		return collectionImportEntryResult{
			err: fmt.Errorf("%s produced no signal updates", match.RelativePath),
		}
	}
	return collectionImportEntryResult{
		updates: fileUpdates,
		file: map[string]any{
			"path": match.Path, "relativePath": match.RelativePath,
			"signal": preparedEntry.Name, "hasSeq": preparedRule.HasSeq,
			"importMode": preparedEntry.ImportMode,
			"parser":     parser, "analysis": analysis,
			"updateCount": len(fileUpdates), "matchCount": len(entry.Matches),
		},
	}
}

func normalizeCollectionImportProgressToken(raw string) (string, error) {
	token := strings.TrimSpace(raw)
	if token == "" {
		return "", nil
	}
	if !collectionImportProgressTokenPattern.MatchString(token) {
		return "", errors.New("collection import progress token is invalid")
	}
	return token, nil
}

func (s *service) pruneCollectionImportProgressLocked(now time.Time) {
	for token, progress := range s.collectionImportJobs {
		if now.Sub(progress.updatedAt) > collectionImportProgressTTL {
			if progress.cancel != nil {
				progress.cancel()
			}
			delete(s.collectionImportJobs, token)
		}
	}
	for len(s.collectionImportJobs) >= collectionImportProgressMax {
		oldestToken := ""
		var oldestAt time.Time
		for token, progress := range s.collectionImportJobs {
			if oldestToken == "" || progress.updatedAt.Before(oldestAt) {
				oldestToken = token
				oldestAt = progress.updatedAt
			}
		}
		if oldestToken == "" {
			break
		}
		if progress := s.collectionImportJobs[oldestToken]; progress.cancel != nil {
			progress.cancel()
		}
		delete(s.collectionImportJobs, oldestToken)
	}
}

func (s *service) beginCollectionImportProgress(rawToken string) (string, error) {
	token, _, err := s.beginCollectionImportProgressContext(context.Background(), rawToken)
	return token, err
}

func (s *service) beginCollectionImportProgressContext(
	parent context.Context,
	rawToken string,
) (string, context.Context, error) {
	token, err := normalizeCollectionImportProgressToken(rawToken)
	if err != nil || token == "" {
		return token, parent, err
	}
	if parent == nil {
		parent = context.Background()
	}
	jobContext, cancel := context.WithCancel(parent)
	now := time.Now()
	s.collectionImportMu.Lock()
	defer s.collectionImportMu.Unlock()
	if s.collectionImportJobs == nil {
		s.collectionImportJobs = make(map[string]collectionImportProgress)
	}
	s.pruneCollectionImportProgressLocked(now)
	if previous, found := s.collectionImportJobs[token]; found && previous.cancel != nil {
		previous.cancel()
	}
	s.collectionImportJobs[token] = collectionImportProgress{
		ProgressToken: token,
		Phase:         "preparing",
		startedAt:     now,
		updatedAt:     now,
		cancel:        cancel,
	}
	return token, jobContext, nil
}

func (s *service) setCollectionImportProgressTotal(token string, total int) {
	if token == "" {
		return
	}
	s.collectionImportMu.Lock()
	defer s.collectionImportMu.Unlock()
	progress, found := s.collectionImportJobs[token]
	if !found || progress.Cancelled {
		return
	}
	progress.TotalFiles = total
	progress.Phase = "parsing"
	progress.updatedAt = time.Now()
	s.collectionImportJobs[token] = progress
}

func (s *service) recordCollectionImportProgress(
	token string,
	result collectionImportEntryResult,
) {
	if token == "" {
		return
	}
	s.collectionImportMu.Lock()
	defer s.collectionImportMu.Unlock()
	progress, found := s.collectionImportJobs[token]
	if !found || progress.Cancelled {
		return
	}
	progress.CompletedFiles++
	if result.err != nil {
		progress.FailedFiles++
	} else {
		progress.SuccessfulFiles++
		progress.SignalCount += len(result.updates)
	}
	progress.updatedAt = time.Now()
	s.collectionImportJobs[token] = progress
}

func (s *service) finishCollectionImportProgress(token string, importErr error) {
	if token == "" {
		return
	}
	now := time.Now()
	s.collectionImportMu.Lock()
	defer s.collectionImportMu.Unlock()
	progress, found := s.collectionImportJobs[token]
	if !found {
		return
	}
	progress.Done = true
	if progress.Cancelled || errors.Is(importErr, context.Canceled) {
		progress.Cancelled = true
		progress.Phase = "cancelled"
		progress.Error = ""
	} else if importErr != nil {
		progress.Phase = "error"
		progress.Error = importErr.Error()
	} else {
		progress.Phase = "complete"
	}
	if progress.cancel != nil {
		progress.cancel()
	}
	progress.cancel = nil
	progress.DurationMS = now.Sub(progress.startedAt).Milliseconds()
	progress.updatedAt = now
	s.collectionImportJobs[token] = progress
}

func (s *service) cancelCollectionImport(
	rawToken string,
) (collectionImportProgress, error) {
	token, err := normalizeCollectionImportProgressToken(rawToken)
	if err != nil {
		return collectionImportProgress{}, err
	}
	if token == "" {
		return collectionImportProgress{}, errors.New("collection import progress token is required")
	}
	s.collectionImportMu.Lock()
	progress, found := s.collectionImportJobs[token]
	if !found {
		s.collectionImportMu.Unlock()
		return collectionImportProgress{}, errors.New("collection import progress was not found")
	}
	if progress.Done {
		s.collectionImportMu.Unlock()
		return progress, nil
	}
	progress.Cancelled = true
	progress.Phase = "cancelling"
	progress.updatedAt = time.Now()
	cancel := progress.cancel
	s.collectionImportJobs[token] = progress
	s.collectionImportMu.Unlock()
	if cancel != nil {
		cancel()
	}
	return progress, nil
}

func (s *service) collectionImportProgressSnapshot(
	rawToken string,
) (collectionImportProgress, error) {
	token, err := normalizeCollectionImportProgressToken(rawToken)
	if err != nil {
		return collectionImportProgress{}, err
	}
	if token == "" {
		return collectionImportProgress{}, errors.New("collection import progress token is required")
	}
	now := time.Now()
	s.collectionImportMu.Lock()
	defer s.collectionImportMu.Unlock()
	if s.collectionImportJobs == nil {
		return collectionImportProgress{}, errors.New("collection import progress was not found")
	}
	progress, found := s.collectionImportJobs[token]
	if !found || now.Sub(progress.updatedAt) > collectionImportProgressTTL {
		if found {
			if progress.cancel != nil {
				progress.cancel()
			}
			delete(s.collectionImportJobs, token)
		}
		return collectionImportProgress{}, errors.New("collection import progress was not found")
	}
	if !progress.Done {
		progress.DurationMS = now.Sub(progress.startedAt).Milliseconds()
	}
	return progress, nil
}

func (s *service) importCollectionFiles(
	ctx context.Context,
	rawRootPath string,
	preset collectionPreset,
	variables map[string]string,
	searchToken string,
	progressToken string,
) (map[string]any, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	startedAt := time.Now()
	search, err := s.cachedCollectionSearch(
		searchToken, rawRootPath, preset, variables, false)
	if err != nil {
		return nil, err
	}
	if err = ctx.Err(); err != nil {
		return nil, err
	}
	importEntries := make([]collectionSearchEntry, 0, search.ResultCount)
	formulaCount := 0
	for _, entry := range search.Entries {
		if entry.ImportMode == "formula" && entry.Status == "formula" {
			formulaCount++
		} else if len(entry.Matches) > 0 {
			importEntries = append(importEntries, entry)
		}
	}
	if len(importEntries) == 0 && formulaCount == 0 {
		return nil, errors.New("search did not find any files to import")
	}
	s.setCollectionImportProgressTotal(progressToken, len(importEntries))
	if len(importEntries) == 0 {
		return map[string]any{
			"rootPath": search.RootPath, "preset": preset, "variables": variables,
			"search": search, "files": []map[string]any{}, "updates": []map[string]any{},
			"skippedCount": len(search.Entries) - formulaCount,
			"formulaCount": formulaCount, "workerCount": 0, "parseDurationMs": int64(0),
			"durationMs": time.Since(startedAt).Milliseconds(),
		}, nil
	}
	catalog := s.imports.listSchemes()
	if len(catalog.Schemes) == 0 {
		return nil, errors.New("inc/import/Scheme does not contain a usable parser preset")
	}
	python := s.imports.pythonRuntime()
	if !python.Available {
		return nil, errors.New(python.Error)
	}
	entryResults := make([]collectionImportEntryResult, len(importEntries))
	groups := groupCollectionImports(importEntries)
	workerCount := min(runtime.GOMAXPROCS(0), collectionParserWorkers, len(groups))
	parseStartedAt := time.Now()
	jobs := make(chan int)
	var workers sync.WaitGroup
	for workerIndex := 0; workerIndex < workerCount; workerIndex++ {
		workers.Add(1)
		go func() {
			defer workers.Done()
			var worker *importBatchWorker
			if len(groups) > workerCount {
				worker = &importBatchWorker{}
				defer worker.close()
			}
			for {
				var index int
				var ok bool
				select {
				case <-ctx.Done():
					return
				case index, ok = <-jobs:
					if !ok {
						return
					}
				}
				s.parseCollectionImportGroup(ctx, catalog, search, preset, importEntries, groups[index], entryResults, progressToken, python, worker)
			}
		}()
	}
enqueueJobs:
	for index := range groups {
		select {
		case <-ctx.Done():
			break enqueueJobs
		case jobs <- index:
		}
	}
	close(jobs)
	workers.Wait()
	if err = ctx.Err(); err != nil {
		return nil, err
	}
	parseDurationMS := time.Since(parseStartedAt).Milliseconds()
	var failures collectionFileImportErrors
	for index, result := range entryResults {
		if result.err != nil {
			entry := importEntries[index]
			path := entry.Matches[0].RelativePath
			message := strings.TrimPrefix(result.err.Error(), path+": ")
			failures = append(failures, collectionFileImportFailure{entry.Index, path, message})
		}
	}
	if len(failures) > 0 {
		return nil, failures
	}

	updates := make([]map[string]any, 0, len(importEntries))
	files := make([]map[string]any, 0, len(importEntries))
	updateNames := make(map[string]bool)
	totalColumns := 0
	for _, entryResult := range entryResults {
		for _, update := range entryResult.updates {
			name := stringValue(update["signal"])
			if updateNames[name] {
				return nil, fmt.Errorf("multiple imported files generate signal %s", name)
			}
			updateNames[name] = true
			totalColumns += utf8.RuneCountInString(stringValue(update["wave"]))
			if totalColumns > collectionMaxTotalColumns {
				return nil, fmt.Errorf(
					"collection import exceeds %d total waveform columns",
					collectionMaxTotalColumns,
				)
			}
			updates = append(updates, update)
		}
		files = append(files, entryResult.file)
	}
	return map[string]any{
		"rootPath": search.RootPath, "preset": preset, "variables": variables,
		"search": search, "files": files, "updates": updates,
		"skippedCount":    len(search.Entries) - len(importEntries) - formulaCount,
		"formulaCount":    formulaCount,
		"uniqueFileCount": len(groups), "reusedFileCount": len(importEntries) - len(groups),
		"workerCount": workerCount, "parseDurationMs": parseDurationMS,
		"durationMs": time.Since(startedAt).Milliseconds(),
	}, nil
}

func (s *service) previewCollectionEntry(
	rawRootPath string,
	preset collectionPreset,
	variables map[string]string,
	searchToken string,
	ruleIndex int,
	headerRow int,
) (map[string]any, error) {
	if ruleIndex < 0 {
		return nil, errors.New("preview rule index is invalid")
	}
	if headerRow < 1 {
		return nil, errors.New("标题行必须大于或等于 1")
	}
	search, err := s.cachedCollectionSearch(
		searchToken, rawRootPath, preset, variables, false)
	if err != nil {
		return nil, err
	}
	var cachedEntry *collectionSearchEntry
	for index := range search.Entries {
		if search.Entries[index].Index == ruleIndex && len(search.Entries[index].Matches) > 0 {
			cachedEntry = &search.Entries[index]
			break
		}
	}
	if cachedEntry == nil {
		return nil, errors.New("该规则没有可预览的匹配文件")
	}
	sourceIndex := collectionEntryRuleIndex(*cachedEntry)
	if sourceIndex < 0 || sourceIndex >= len(preset.Paths) {
		return nil, errors.New("preview source rule index is invalid")
	}
	runtimeRule := preset.Paths[sourceIndex]
	runtimeRule.Name = cachedEntry.Name
	preparedRule, preparedEntry, err := prepareCollectionEntry(
		runtimeRule, cachedEntry.Matches[0], headerRow, s.imports)
	if err != nil {
		return nil, err
	}
	userConfig := preset.Paths[sourceIndex].UsrGen
	if userConfig.HeaderRow > 0 {
		userConfig.HeaderRow = preparedRule.AutoGen.HeaderRow
	}
	if cachedEntry.Expanded && preparedEntry.ImportMode == "table" {
		tables := []*collectionSearchEntry{&preparedEntry}
		for i := range search.Entries {
			other := &search.Entries[i]
			if other != cachedEntry && collectionEntryRuleIndex(*other) == sourceIndex && other.ImportMode == "table" {
				tables = append(tables, other)
			}
		}
		preparedRule.AutoGen = expandedTableConfig(preparedRule.AutoGen, runtimeRule, tables)
	}
	preset.Paths[sourceIndex] = effectiveCollectionPresetPath(
		userConfig,
		preparedRule.AutoGen,
	)
	entry := *cachedEntry
	entry.Name = preparedEntry.Name
	entry.HasSeq = preparedEntry.HasSeq
	entry.ImportMode = preparedEntry.ImportMode
	entry.HeaderRow = preparedEntry.HeaderRow
	entry.IndexColumn = preparedEntry.IndexColumn
	entry.Delimiter = preparedEntry.Delimiter
	entry.Parser = preparedEntry.Parser
	entry.Columns = preparedEntry.Columns
	entry.SchemaHash = preparedEntry.SchemaHash
	entry.OutputNames = preparedEntry.OutputNames
	entry.SingleLayouts = preparedEntry.SingleLayouts
	entry.ComplexDetected = preparedEntry.ComplexDetected
	entry.ComplexSources = preparedEntry.ComplexSources
	suffixCollectionTableNames(&entry)
	entry.PreviewColumns = preparedEntry.PreviewColumns
	entry.PreviewRows = preparedEntry.PreviewRows
	entry.PreviewTruncated = preparedEntry.PreviewTruncated
	entry.NPY = preparedEntry.NPY
	entry.AutoGenChanged = preparedEntry.AutoGenChanged
	if len(entry.Matches) == 1 {
		entry.Status = "matched"
	} else {
		entry.Status = "multiple"
	}
	entry.Message = ""
	return map[string]any{
		"ok": true, "preset": preset, "entry": entry,
	}, nil
}

func (s *service) previewCollectionSingleFile(
	rawRootPath string,
	preset collectionPreset,
	variables map[string]string,
	searchToken string,
	ruleIndex int,
	startLine int,
	lineCount int,
	quickMode ...bool,
) (map[string]any, error) {
	if ruleIndex < 0 {
		return nil, errors.New("单文件预览规则序号无效")
	}
	if startLine == 0 {
		startLine = 1
	}
	if lineCount == 0 {
		lineCount = collectionSinglePreviewLines
	}
	if startLine < 1 {
		return nil, errors.New("起始行必须是大于或等于 1 的整数")
	}
	if lineCount < 1 || lineCount > collectionSinglePreviewMax {
		return nil, fmt.Errorf("显示行数必须介于 1 和 %d 之间", collectionSinglePreviewMax)
	}
	search, err := s.cachedCollectionSearch(
		searchToken, rawRootPath, preset, variables, false)
	if err != nil {
		return nil, err
	}
	var selected *collectionSearchEntry
	for index := range search.Entries {
		if search.Entries[index].Index == ruleIndex && len(search.Entries[index].Matches) > 0 {
			selected = &search.Entries[index]
			break
		}
	}
	if selected == nil {
		return nil, errors.New("该规则没有可预览的匹配文件")
	}
	if selected.ImportMode != "single" {
		return nil, errors.New("只有单波形文件支持文本范围预览")
	}
	sourceIndex := collectionEntryRuleIndex(*selected)
	if sourceIndex < 0 || sourceIndex >= len(preset.Paths) {
		return nil, errors.New("单文件预览原始规则序号无效")
	}
	match := selected.Matches[0]
	if isNPYFile(match.Path) {
		preview, err := s.imports.npyPreview(match.Path, npyHasSequence(preset.Paths[sourceIndex]), startLine, lineCount)
		if err != nil {
			return nil, err
		}
		preview["ok"], preview["index"] = true, ruleIndex
		preview["path"], preview["relativePath"] = match.Path, match.RelativePath
		return preview, nil
	}
	quick := len(quickMode) > 0 && quickMode[0] && startLine == 1
	if quick {
		lines, hasMore, readErr := readCollectionSinglePreviewHead(match.Path, lineCount)
		if readErr != nil {
			return nil, fmt.Errorf("读取文件快速预览失败：%w", readErr)
		}
		sequenceColumnHidden := preset.Paths[sourceIndex].HasSeq
		if sequenceColumnHidden {
			delimiter := preset.Paths[sourceIndex].Delimiter
			if strings.TrimSpace(delimiter) == "" {
				delimiter = selected.Delimiter
			}
			lines = collectionSinglePreviewWithoutSequenceColumn(
				lines, delimiter, match.FileName)
		}
		return map[string]any{
			"ok": true, "index": ruleIndex,
			"path": match.Path, "relativePath": match.RelativePath,
			"totalLines": 0, "totalLinesKnown": false, "startLine": startLine,
			"lineCount": lineCount, "displayedCount": len(lines),
			"hasMore":              hasMore,
			"sequenceColumnHidden": sequenceColumnHidden,
			"lines":                lines,
		}, nil
	}
	indexed, err := s.collectionSinglePreviewIndex(match)
	if err != nil {
		return nil, fmt.Errorf("读取文件行索引失败：%w", err)
	}
	if indexed.totalLines > 0 && startLine > indexed.totalLines {
		return nil, fmt.Errorf("起始行不能超过文件总行数 %d", indexed.totalLines)
	}
	lines, err := readCollectionSinglePreviewRange(indexed, startLine, lineCount)
	if err != nil {
		return nil, fmt.Errorf("读取文件预览失败：%w", err)
	}
	sequenceColumnHidden := preset.Paths[sourceIndex].HasSeq
	if sequenceColumnHidden {
		delimiter := preset.Paths[sourceIndex].Delimiter
		if strings.TrimSpace(delimiter) == "" {
			delimiter = selected.Delimiter
		}
		lines = collectionSinglePreviewWithoutSequenceColumn(
			lines, delimiter, match.FileName)
	}
	return map[string]any{
		"ok": true, "index": ruleIndex,
		"path": match.Path, "relativePath": match.RelativePath,
		"totalLines": indexed.totalLines, "startLine": startLine,
		"lineCount": lineCount, "displayedCount": len(lines),
		"hasMore":              startLine+len(lines)-1 < indexed.totalLines,
		"sequenceColumnHidden": sequenceColumnHidden,
		"lines":                lines,
	}, nil
}

const lastCollectionUseKey = "collection-preset-use:last"
const lastCollectionSnapshotKey = "collection-preset-use:last-snapshot"

type collectionPresetUse struct {
	RootPath                     string            `json:"rootPath"`
	PresetSearchPath             string            `json:"presetSearchPath"`
	PresetPath                   string            `json:"presetPath"`
	OriginalPresetPath           string            `json:"originalPresetPath"`
	DiscoveredPresetRelativePath string            `json:"discoveredPresetRelativePath"`
	PresetText                   string            `json:"presetText"`
	Variables                    map[string]string `json:"variables"`
}

func saveCollectionUse(db *libraryDB, key string, state collectionPresetUse, imported bool) error {
	data, err := json.Marshal(state)
	if err != nil {
		return err
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	ref, _ := json.Marshal(key)
	if imported {
		// Normally the last import points directly at the wave's own record.
		if _, err = tx.Exec("DELETE FROM operation_records WHERE key=?", lastCollectionSnapshotKey); err != nil {
			return err
		}
		if _, err = tx.Exec("INSERT OR REPLACE INTO operation_records(key,value) VALUES(?,?)", lastCollectionUseKey, string(ref)); err != nil {
			return err
		}
	} else {
		// Saving a preset is not an import. If this wave owns the fallback,
		// move its old record aside before replacing it. Keep at most one.
		if _, err = tx.Exec(`UPDATE OR REPLACE operation_records SET key=?
WHERE key=? AND (SELECT value FROM operation_records WHERE key=?)=?`,
			lastCollectionSnapshotKey, key, lastCollectionUseKey, string(ref)); err != nil {
			return err
		}
		snapshot, _ := json.Marshal(lastCollectionSnapshotKey)
		if _, err = tx.Exec("UPDATE operation_records SET value=? WHERE key=? AND value=?", string(snapshot), lastCollectionUseKey, string(ref)); err != nil {
			return err
		}
	}
	if _, err = tx.Exec("INSERT OR REPLACE INTO operation_records(key,value) VALUES(?,?)", key, string(data)); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *service) handleCollectionPresetUse(writer http.ResponseWriter, action string, payload map[string]any) {
	libraryID, waveID := stringValue(payload["libraryId"]), stringValue(payload["waveId"])
	if libraryID == "" || waveID == "" || len(libraryID) > 512 || len(waveID) > 512 || strings.ContainsRune(libraryID+waveID, '\x00') {
		sendJSON(writer, 400, map[string]any{"error": "缺少有效的波形库或波形图标识"})
		return
	}
	key := fmt.Sprintf("collection-preset-use:%x", sha256.Sum256([]byte(libraryID+"\x00"+waveID)))
	var state collectionPresetUse
	db, err := openOperations(s.config.tempDir)
	if err != nil {
		sendJSON(writer, 500, map[string]any{"error": err.Error()})
		return
	}
	defer db.Close()
	if action == "read-use" {
		// Resolve the reference and its content in one consistent SQLite read.
		var found, value string
		err := db.QueryRow(`SELECT key,value FROM operation_records WHERE key=COALESCE(
  (SELECT key FROM operation_records WHERE key=?),
  (SELECT json_extract(value, '$') FROM operation_records WHERE key=?))`, key, lastCollectionUseKey).Scan(&found, &value)
		if err == nil {
			err = json.Unmarshal([]byte(value), &state)
		}
		if errors.Is(err, sql.ErrNoRows) {
			sendJSON(writer, 200, map[string]any{"state": nil, "scoped": false})
		} else if err != nil {
			sendJSON(writer, 500, map[string]any{"error": err.Error()})
		} else {
			sendJSON(writer, 200, map[string]any{"state": state, "scoped": found == key})
		}
		return
	}
	data, err := json.Marshal(payload["state"])
	if err != nil || json.Unmarshal(data, &state) != nil || len(state.PresetText) > collectionPresetMaxBytes ||
		state.PresetText == "" || len(state.Variables) > collectionMaxVariables {
		sendJSON(writer, 400, map[string]any{"error": "预设导入配置无效或超过大小限制"})
		return
	}
	if err := saveCollectionUse(db, key, state, boolValue(payload["lastImport"], false)); err != nil {
		sendJSON(writer, 500, map[string]any{"error": err.Error()})
		return
	}
	sendJSON(writer, 200, map[string]any{"ok": true})
}

// Keep the response valid JSON for ordinary clients. Opted-in browsers can
// parse one signal per line without buffering a second copy of the full batch.
func sendCollectionImport(writer http.ResponseWriter, request *http.Request, result map[string]any) {
	updates, _ := result["updates"].([]map[string]any)
	if request.Header.Get("X-VWD-Import-Rows") != "1" || len(updates) < 8 {
		sendJSON(writer, http.StatusOK, result)
		return
	}
	meta := maps.Clone(result)
	delete(meta, "updates")
	header, err := json.Marshal(meta)
	if err != nil {
		sendJSON(writer, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writer.Header().Set("Content-Type", "application/json; charset=utf-8")
	writer.Header().Set("X-Content-Type-Options", "nosniff")
	writer.Header().Set("X-VWD-Import-Rows", strconv.Itoa(len(updates)))
	out := bufio.NewWriterSize(writer, 64*1024)
	out.Write(header[:len(header)-1])
	out.WriteString(",\"updates\":[\n")
	encoder := json.NewEncoder(out)
	for i, row := range updates {
		if request.Context().Err() != nil {
			return
		}
		if i != 0 {
			out.WriteByte(',')
		}
		if err := encoder.Encode(row); err != nil {
			// Do not close a partial document: a client must reject it.
			return
		}
	}
	out.WriteString("]}\n")
	out.Flush()
}

func (s *service) handleImportCollection(writer http.ResponseWriter, request *http.Request) {
	payload := make(map[string]any)
	if err := decodeJSONBody(writer, request, 2*1024*1024, &payload); err != nil {
		sendJSON(writer, 400, map[string]any{"error": err.Error()})
		return
	}
	action := strings.ToLower(strings.TrimSpace(stringValue(payload["action"])))
	switch action {
	case "read-use", "remember-use":
		s.handleCollectionPresetUse(writer, action, payload)
	case "pick":
		kind := strings.TrimSpace(stringValue(payload["kind"]))
		initialPath := strings.TrimSpace(stringValue(payload["initialPath"]))
		if initialPath == "" {
			switch kind {
			case "preset":
				initialPath = filepath.Join(s.config.rootDir, "inc", "import", "SchemeCollection")
			case "save-preset":
				initialPath = filepath.Join(
					s.config.rootDir, "inc", "import", "SchemeCollection", "preset.json")
			default:
				initialPath = s.config.rootDir
			}
		}
		if resolved, err := normalizeLocalPathInput(initialPath, s.config.rootDir); err == nil {
			initialPath = resolved
		}
		selected, cancelled, err := pickLocalPathNative(kind, initialPath)
		if err != nil {
			if errors.Is(err, errNativePathPickerUnavailable) {
				message := "当前 Linux 桌面无法打开原生文件窗口，请直接在页面中输入本地路径"
				if kind == "save-preset" {
					message = "当前 Linux 桌面无法打开保存窗口，请修改页面中的预设路径后再次保存"
				}
				sendJSON(writer, 200, map[string]any{
					"ok": true, "manual": true, "path": initialPath,
					"cancelled": false, "message": message, "detail": err.Error(),
				})
				return
			}
			sendJSON(writer, 400, map[string]any{"error": err.Error()})
			return
		}
		sendJSON(writer, 200, map[string]any{
			"ok": true, "path": selected, "cancelled": cancelled,
		})
	case "load":
		document, presetPath, err := loadCollectionPresetDocument(
			stringValue(payload["presetPath"]), s.config.rootDir)
		if err != nil {
			sendJSON(writer, 400, map[string]any{"error": err.Error()})
			return
		}
		response := map[string]any{
			"ok": true, "presetPath": presetPath,
			"presetText": document.Text, "presetValid": document.Valid,
		}
		if document.Valid {
			response["preset"] = document.Preset
		} else {
			response["presetError"] = document.PresetError
			response["errorLine"] = document.ErrorLine
			response["errorColumn"] = document.ErrorColumn
		}
		sendJSON(writer, 200, response)
	case "system-preset-config":
		settings, err := readSystemPresetSettings(s.config.rootDir)
		if err != nil {
			settings.Error = err.Error()
			sendJSON(writer, http.StatusBadRequest, settings)
			return
		}
		sendJSON(writer, http.StatusOK, settings)
	case "scan-presets":
		result, err := discoverCollectionPresets(
			stringValue(payload["searchPath"]), s.config.rootDir)
		if err != nil {
			sendJSON(writer, 400, map[string]any{"error": err.Error()})
			return
		}
		sendJSON(writer, 200, result)
	case "load-discovered":
		document, presetPath, relativePath, err := loadDiscoveredCollectionPresetDocument(
			stringValue(payload["searchPath"]),
			stringValue(payload["relativePath"]),
			s.config.rootDir,
		)
		if err != nil {
			sendJSON(writer, 400, map[string]any{"error": err.Error()})
			return
		}
		response := map[string]any{
			"ok": true, "presetPath": presetPath,
			"relativePath": relativePath, "presetText": document.Text,
			"presetValid": document.Valid,
		}
		if document.Valid {
			response["preset"] = document.Preset
		} else {
			response["presetError"] = document.PresetError
			response["errorLine"] = document.ErrorLine
			response["errorColumn"] = document.ErrorColumn
		}
		sendJSON(writer, 200, response)
	case "save":
		preset, err := normalizeCollectionPreset(payload["preset"])
		if err != nil {
			sendJSON(writer, 400, map[string]any{"error": err.Error()})
			return
		}
		presetPath, err := saveCollectionPreset(
			stringValue(payload["presetPath"]), s.config.rootDir, preset)
		if err != nil {
			sendJSON(writer, 400, map[string]any{"error": err.Error()})
			return
		}
		sendJSON(writer, 200, map[string]any{
			"ok": true, "presetPath": presetPath, "preset": preset,
		})
	case "import-progress":
		progress, err := s.collectionImportProgressSnapshot(
			stringValue(payload["progressToken"]))
		if err != nil {
			sendJSON(writer, 404, map[string]any{"error": err.Error()})
			return
		}
		sendJSON(writer, 200, map[string]any{"ok": true, "progress": progress})
	case "cancel-import":
		progress, err := s.cancelCollectionImport(
			stringValue(payload["progressToken"]))
		if err != nil {
			sendJSON(writer, 404, map[string]any{"error": err.Error()})
			return
		}
		sendJSON(writer, 200, map[string]any{
			"ok": true, "cancelled": true, "progress": progress,
		})
	case "search", "preview", "single-preview", "import":
		preset, err := normalizeCollectionPreset(payload["preset"])
		if err != nil {
			sendJSON(writer, 400, map[string]any{"error": err.Error()})
			return
		}
		variables, err := normalizeCollectionVariables(payload["variables"], preset)
		if err != nil {
			sendJSON(writer, 400, map[string]any{"error": err.Error()})
			return
		}
		if action == "search" {
			result, searchErr := searchCollectionFiles(
				stringValue(payload["rootPath"]),
				s.config.rootDir,
				preset,
				variables,
				s.imports.runCollectionRegexSearch,
				s.imports,
			)
			if searchErr != nil {
				sendJSON(writer, 400, map[string]any{"error": searchErr.Error()})
				return
			}
			result = s.rememberCollectionSearch(result)
			sendJSON(writer, 200, result)
			return
		}
		if action == "preview" {
			result, previewErr := s.previewCollectionEntry(
				stringValue(payload["rootPath"]),
				preset,
				variables,
				stringValue(payload["searchToken"]),
				intValue(payload["index"], -1),
				intValue(payload["headerRow"], 0),
			)
			if previewErr != nil {
				sendJSON(writer, 400, map[string]any{"error": previewErr.Error()})
				return
			}
			sendJSON(writer, 200, result)
			return
		}
		if action == "single-preview" {
			result, previewErr := s.previewCollectionSingleFile(
				stringValue(payload["rootPath"]),
				preset,
				variables,
				stringValue(payload["searchToken"]),
				intValue(payload["index"], -1),
				intValue(payload["startLine"], 1),
				intValue(payload["lineCount"], collectionSinglePreviewLines),
				boolValue(payload["quick"], false),
			)
			if previewErr != nil {
				sendJSON(writer, 400, map[string]any{"error": previewErr.Error()})
				return
			}
			sendJSON(writer, 200, result)
			return
		}
		progressToken, importContext, progressErr := s.beginCollectionImportProgressContext(
			request.Context(),
			stringValue(payload["progressToken"]))
		if progressErr != nil {
			sendJSON(writer, 400, map[string]any{"error": progressErr.Error()})
			return
		}
		result, importErr := s.importCollectionFiles(
			importContext,
			stringValue(payload["rootPath"]),
			preset,
			variables,
			stringValue(payload["searchToken"]),
			progressToken,
		)
		s.finishCollectionImportProgress(progressToken, importErr)
		if importErr != nil {
			if errors.Is(importErr, context.Canceled) {
				sendJSON(writer, 409, map[string]any{
					"error": "import cancelled", "cancelled": true,
				})
				return
			}
			response := map[string]any{"error": importErr.Error()}
			var failures collectionFileImportErrors
			if errors.As(importErr, &failures) {
				response["fileErrors"] = failures
			}
			sendJSON(writer, 400, response)
			return
		}
		if progressToken != "" {
			if progress, snapshotErr := s.collectionImportProgressSnapshot(progressToken); snapshotErr == nil {
				result["progress"] = progress
			}
		}
		result["ok"] = true
		sendCollectionImport(writer, request, result)
	default:
		sendJSON(writer, 400, map[string]any{"error": "unknown collection import action"})
	}
}
