package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	importMaxOutputBytes  = 64 * 1024 * 1024
	importMaxWaveColumns  = 10 * 1000 * 1000
	importSampleLineLimit = 5
)

type pythonRuntime struct {
	Available  bool     `json:"available"`
	Command    string   `json:"-"`
	PrefixArgs []string `json:"-"`
	Version    string   `json:"version"`
	Error      string   `json:"error"`
	hasNumPy   bool
}

type importMapping struct {
	File        string
	Signal      string
	Parser      string
	Options     map[string]any
	SourcePath  string
	DisplayPath string
}

type importScheme struct {
	ID          string
	Version     int
	Name        string
	Description string
	Mappings    []importMapping
}

type importCatalog struct {
	Schemes []map[string]any `json:"schemes"`
	Invalid []map[string]any `json:"invalid"`
	byID    map[string]importScheme
}

type importManager struct {
	tempDir       string
	rootDir       string
	importRootDir string
	schemeDir     string
	fileProcPath  string
	pythonOnce    sync.Once
	python        pythonRuntime
}

type outputLimit struct {
	mu       sync.Mutex
	used     int
	maximum  int
	exceeded bool
}

type limitedOutputBuffer struct {
	buffer *bytes.Buffer
	limit  *outputLimit
}

func (writer *limitedOutputBuffer) Write(data []byte) (int, error) {
	writer.limit.mu.Lock()
	defer writer.limit.mu.Unlock()
	remaining := writer.limit.maximum - writer.limit.used
	if remaining <= 0 {
		writer.limit.exceeded = true
		return 0, errors.New("import output limit exceeded")
	}
	toWrite := len(data)
	if toWrite > remaining {
		toWrite = remaining
		writer.limit.exceeded = true
	}
	written, err := writer.buffer.Write(data[:toWrite])
	writer.limit.used += written
	if err != nil {
		return written, err
	}
	if toWrite < len(data) {
		return written, errors.New("import output limit exceeded")
	}
	return written, nil
}

func newImportManager(rootDir string) *importManager {
	importRoot := filepath.Join(rootDir, "inc", "import")
	return &importManager{
		rootDir:       rootDir,
		importRootDir: importRoot,
		schemeDir:     filepath.Join(importRoot, "Scheme"),
		fileProcPath:  filepath.Join(importRoot, "inc", "fileProc.py"),
	}
}

func (m *importManager) probePython(command string, prefix []string) *pythonRuntime {
	if filepath.IsAbs(command) {
		info, err := os.Stat(command)
		if err != nil || info.IsDir() {
			return nil
		}
	} else if _, err := exec.LookPath(command); err != nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	args := append(append([]string{}, prefix...), "-c",
		`import sys, importlib.util; print("%d.%d.%d" % sys.version_info[:3]); print(importlib.util.find_spec("numpy") is not None)`)
	output, err := exec.CommandContext(ctx, command, args...).Output()
	if err != nil {
		return nil
	}
	version := strings.TrimSpace(string(output))
	match := regexp.MustCompile(`^(\d+)\.(\d+)\.(\d+)`).FindStringSubmatch(version)
	if len(match) != 4 {
		return nil
	}
	major, _ := strconv.Atoi(match[1])
	minor, _ := strconv.Atoi(match[2])
	if major < 3 || (major == 3 && minor < 6) {
		return nil
	}
	return &pythonRuntime{
		Available: true, Command: command, PrefixArgs: append([]string{}, prefix...),
		Version:  match[1] + "." + match[2] + "." + match[3],
		hasNumPy: strings.HasSuffix(version, "\nTrue"),
	}
}

func (m *importManager) pythonRuntime() pythonRuntime {
	m.pythonOnce.Do(func() {
		type candidate struct {
			command string
			prefix  []string
			fixed   bool
		}
		candidates := make([]candidate, 0)
		if configured := strings.TrimSpace(os.Getenv("VWD_PYTHON_EXE")); configured != "" {
			candidates = append(candidates, candidate{command: configured, fixed: true})
		}
		if runtime.GOOS == "windows" {
			candidates = append(candidates,
				candidate{command: filepath.Join(m.importRootDir, "python-runtime", "python.exe"), fixed: true},
				candidate{command: "py.exe", prefix: []string{"-3"}},
				candidate{command: "python.exe"},
				candidate{command: "python3.exe"},
			)
		} else {
			candidates = append(candidates,
				candidate{command: filepath.Join(m.importRootDir, "python-runtime", "bin", "python3"), fixed: true},
				candidate{command: "python3"},
				candidate{command: "python"},
			)
		}
		// The launcher and PATH can resolve to different installations. Prefer
		// one that supports NPY, but keep the first usable one for text imports.
		for _, item := range candidates {
			if found := m.probePython(item.command, item.prefix); found != nil {
				if item.fixed || found.hasNumPy {
					m.python = *found
					return
				}
				if !m.python.Available {
					m.python = *found
				}
			}
		}
		if m.python.Available {
			return
		}
		m.python = pythonRuntime{
			Available: false, Version: "", Error: "Python 3.6 or newer was not found",
		}
	})
	return m.python
}

func pathInside(rootPath, targetPath string) bool {
	relative, err := filepath.Rel(rootPath, targetPath)
	if err != nil {
		return false
	}
	return relative == "." ||
		(relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator)) &&
			!filepath.IsAbs(relative))
}

// Keep remembered project paths usable after moving import into inc.
func relocateLegacyImportPath(sourcePath, rootDir string) string {
	legacyRoot := filepath.Join(rootDir, "import")
	if !pathInside(legacyRoot, sourcePath) {
		return sourcePath
	}
	if _, err := os.Stat(legacyRoot); !errors.Is(err, os.ErrNotExist) {
		return sourcePath
	}
	importRoot := filepath.Join(rootDir, "inc", "import")
	if info, err := os.Stat(importRoot); err != nil || !info.IsDir() {
		return sourcePath
	}
	relative, err := filepath.Rel(legacyRoot, sourcePath)
	if err != nil {
		return sourcePath
	}
	return filepath.Join(importRoot, relative)
}

func (m *importManager) resolveSource(fileName string) (string, error) {
	sourceName := strings.TrimSpace(fileName)
	if sourceName == "" || filepath.IsAbs(sourceName) ||
		strings.ContainsAny(sourceName, "\x00\r\n") {
		return "", fmt.Errorf("invalid import source file: %s", sourceName)
	}
	slashPath := strings.TrimPrefix(strings.ReplaceAll(sourceName, `\`, "/"), "./")
	for _, prefix := range []string{"inc/import/", "import/"} {
		if strings.HasPrefix(strings.ToLower(slashPath), prefix) {
			slashPath = slashPath[len(prefix):]
			break
		}
	}
	resolved, err := filepath.Abs(filepath.Join(m.importRootDir, filepath.FromSlash(slashPath)))
	if err != nil || !pathInside(m.importRootDir, resolved) {
		return "", fmt.Errorf("import source must stay inside the import folder: %s", sourceName)
	}
	info, err := os.Stat(resolved)
	if err != nil || info.IsDir() {
		return "", fmt.Errorf("import source file not found: %s", sourceName)
	}
	realRoot := canonicalExistingPath(m.importRootDir)
	realSource := canonicalExistingPath(resolved)
	if !pathInside(realRoot, realSource) {
		return "", fmt.Errorf("import source must stay inside the import folder: %s", sourceName)
	}
	return realSource, nil
}

func mapSlice(value any) ([]map[string]any, bool) {
	items, ok := value.([]any)
	if !ok {
		return nil, false
	}
	result := make([]map[string]any, 0, len(items))
	for _, item := range items {
		mapping, ok := item.(map[string]any)
		if !ok {
			return nil, false
		}
		result = append(result, mapping)
	}
	return result, true
}

func (m *importManager) normalizeScheme(raw map[string]any, schemeID string) (importScheme, error) {
	var rawMappings []map[string]any
	var ok bool
	for _, key := range []string{"mappings", "imports", "entries"} {
		if rawMappings, ok = mapSlice(raw[key]); ok {
			break
		}
	}
	if !ok || len(rawMappings) == 0 {
		return importScheme{}, errors.New("import scheme must contain at least one mapping")
	}
	parserPattern := regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
	seenSignals := make(map[string]bool)
	mappings := make([]importMapping, 0, len(rawMappings))
	for index, rawMapping := range rawMappings {
		signal := strings.TrimSpace(stringValue(rawMapping["signal"]))
		parser := strings.TrimSpace(stringValue(rawMapping["parser"]))
		if parser == "" {
			parser = strings.TrimSpace(stringValue(rawMapping["function"]))
		}
		fileName := strings.TrimSpace(stringValue(rawMapping["file"]))
		if signal == "" {
			return importScheme{}, fmt.Errorf("mapping %d is missing signal", index+1)
		}
		if seenSignals[signal] {
			return importScheme{}, fmt.Errorf("signal is mapped more than once: %s", signal)
		}
		seenSignals[signal] = true
		if !parserPattern.MatchString(parser) {
			return importScheme{}, fmt.Errorf("mapping %d has an invalid parser function", index+1)
		}
		options := make(map[string]any)
		if rawOptions := rawMapping["options"]; rawOptions != nil {
			var optionsOK bool
			options, optionsOK = rawOptions.(map[string]any)
			if !optionsOK {
				return importScheme{}, fmt.Errorf("mapping %d options must be an object", index+1)
			}
		}
		sourcePath, err := m.resolveSource(fileName)
		if err != nil {
			return importScheme{}, err
		}
		displayPath, _ := filepath.Rel(m.rootDir, sourcePath)
		mappings = append(mappings, importMapping{
			File: fileName, Signal: signal, Parser: parser, Options: options,
			SourcePath: sourcePath, DisplayPath: filepath.ToSlash(displayPath),
		})
	}
	version := intValue(raw["version"], 1)
	name := strings.TrimSpace(stringValue(raw["name"]))
	if name == "" {
		name = strings.TrimSuffix(schemeID, filepath.Ext(schemeID))
	}
	return importScheme{
		ID: schemeID, Version: version, Name: name,
		Description: strings.TrimSpace(stringValue(raw["description"])), Mappings: mappings,
	}, nil
}

func (m *importManager) schemePath(schemeID string) (string, error) {
	requested := strings.TrimSpace(schemeID)
	if requested == "" || filepath.Base(requested) != requested ||
		!strings.EqualFold(filepath.Ext(requested), ".json") || containsControl(requested) {
		return "", errors.New("invalid import scheme id")
	}
	schemePath := filepath.Join(m.schemeDir, requested)
	info, err := os.Stat(schemePath)
	if err != nil || info.IsDir() {
		return "", fmt.Errorf("import scheme not found: %s", requested)
	}
	realRoot := canonicalExistingPath(m.schemeDir)
	realPath := canonicalExistingPath(schemePath)
	if !pathInside(realRoot, realPath) {
		return "", fmt.Errorf("import scheme must stay inside inc/import/Scheme: %s", requested)
	}
	return realPath, nil
}

func (m *importManager) loadScheme(schemeID string) (importScheme, error) {
	schemePath, err := m.schemePath(schemeID)
	if err != nil {
		return importScheme{}, err
	}
	data, err := os.ReadFile(schemePath)
	if err != nil {
		return importScheme{}, err
	}
	var raw map[string]any
	if err = json.Unmarshal(data, &raw); err != nil {
		return importScheme{}, err
	}
	return m.normalizeScheme(raw, filepath.Base(schemePath))
}

func publicScheme(scheme importScheme) map[string]any {
	mappings := make([]map[string]any, 0, len(scheme.Mappings))
	for index, mapping := range scheme.Mappings {
		mappings = append(mappings, map[string]any{
			"mappingIndex": index, "file": mapping.DisplayPath, "signal": mapping.Signal,
			"parser": mapping.Parser, "options": cloneJSONValue(mapping.Options, map[string]any{}),
		})
	}
	return map[string]any{
		"id": scheme.ID, "version": scheme.Version, "name": scheme.Name,
		"description": scheme.Description, "mappings": mappings,
	}
}

func (m *importManager) listSchemes() importCatalog {
	catalog := importCatalog{Schemes: []map[string]any{}, Invalid: []map[string]any{}, byID: make(map[string]importScheme)}
	entries, err := os.ReadDir(m.schemeDir)
	if err != nil {
		return catalog
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
	for _, entry := range entries {
		if entry.IsDir() || !strings.EqualFold(filepath.Ext(entry.Name()), ".json") {
			continue
		}
		scheme, loadErr := m.loadScheme(entry.Name())
		if loadErr != nil {
			catalog.Invalid = append(catalog.Invalid, map[string]any{
				"id": entry.Name(), "error": loadErr.Error(),
			})
			continue
		}
		catalog.Schemes = append(catalog.Schemes, publicScheme(scheme))
		catalog.byID[scheme.ID] = scheme
	}
	return catalog
}

func countDelimitedColumns(line string, delimiter rune) int {
	count := 1
	quoted := false
	characters := []rune(line)
	for index := 0; index < len(characters); index++ {
		character := characters[index]
		if character == '"' {
			if quoted && index+1 < len(characters) && characters[index+1] == '"' {
				index++
			} else {
				quoted = !quoted
			}
		} else if !quoted && character == delimiter {
			count++
		}
	}
	return count
}

func splitSampleColumns(line, delimiter string) []string {
	switch delimiter {
	case "tab", "comma":
		// Parse quotes and empty boundary fields before trimming, just as fileProc does.
		reader := csv.NewReader(strings.NewReader(line))
		if delimiter == "tab" {
			reader.Comma = '\t'
		}
		reader.LazyQuotes = true
		reader.FieldsPerRecord = -1
		parts, err := reader.Read()
		if err != nil {
			return []string{strings.TrimSpace(line)}
		}
		for index := range parts {
			parts[index] = strings.TrimSpace(parts[index])
		}
		return parts
	case "whitespace":
		// NumPy-style complex literals can contain spaces inside one column.
		if strings.Contains(line, "(") {
			line = importSpacedComplex.ReplaceAllStringFunc(line, func(s string) string {
				return strings.Join(strings.Fields(s), "")
			})
		}
		return strings.Fields(line)
	default:
		return []string{strings.TrimSpace(line)}
	}
}

func boolValue(value any, fallback bool) bool {
	switch typed := value.(type) {
	case bool:
		return typed
	case string:
		parsed, err := strconv.ParseBool(strings.TrimSpace(typed))
		if err == nil {
			return parsed
		}
	}
	return fallback
}

const importDecimal = `(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?`

var importNumber = regexp.MustCompile(`^[+-]?` + importDecimal + `$`)
var importComplex = regexp.MustCompile(`^[+-]?(?:` + importDecimal + `[+-])?(?:` + importDecimal + `)?[iIjJ]$`)
var importSpacedComplex = regexp.MustCompile(`\([+\-0-9.eE\s]*[iIjJ]\s*\)`)
var importComplexPair = regexp.MustCompile(`^[(\[]\s*[+-]?` + importDecimal + `\s*[,;]\s*[+-]?` + importDecimal + `\s*[)\]]$`)

func looksComplexLiteral(value string) bool {
	text := strings.TrimSpace(value)
	if len(text) >= 2 && text[0] == '(' && text[len(text)-1] == ')' {
		if importComplexPair.MatchString(text) {
			return true
		}
		return importComplex.MatchString(strings.Join(strings.Fields(text[1:len(text)-1]), ""))
	}
	if text == "" {
		return false
	}
	switch text[len(text)-1] {
	case 'i', 'I', 'j', 'J':
		return importComplex.MatchString(strings.Join(strings.Fields(text), ""))
	case ')', ']':
		return importComplexPair.MatchString(text)
	}
	return false
}

func likelyImportHeader(row []string) bool {
	if len(row) >= 2 &&
		strings.EqualFold(strings.TrimSpace(row[0]), "i") &&
		strings.EqualFold(strings.TrimSpace(row[1]), "q") {
		return true
	}
	headerNames := map[string]bool{
		"index": true, "idx": true, "sequence": true, "seq": true, "time": true,
		"sample": true, "value": true, "data": true, "real": true, "imag": true,
	}
	for _, value := range row {
		if headerNames[strings.ToLower(strings.TrimSpace(value))] {
			return true
		}
	}
	return false
}

func analyzeImportSample(fileName string, suppliedLines []string, hasIndexOverride ...bool) map[string]any {
	firstLines := append([]string{}, suppliedLines...)
	if len(firstLines) > importSampleLineLimit {
		firstLines = firstLines[:importSampleLineLimit]
	}
	meaningful := make([]string, 0, len(firstLines))
	for _, line := range firstLines {
		trimmed := strings.TrimSpace(line)
		if trimmed != "" && !strings.HasPrefix(trimmed, "#") &&
			!strings.HasPrefix(trimmed, "//") {
			meaningful = append(meaningful, trimmed)
		}
	}
	hasIndex := len(hasIndexOverride) > 0 && hasIndexOverride[0]
	if len(meaningful) == 0 {
		recommendedParser := "parse_single_column"
		if hasIndex {
			recommendedParser = "parse_index_data"
		}
		return map[string]any{
			"firstLines": firstLines, "meaningfulLineCount": 0, "delimiter": "unknown",
			"delimiterLabel": "无法判断", "columnCount": 0, "dataColumnCount": 0,
			"explicitIndex": hasIndex, "hasIndex": hasIndex, "complexDetected": false,
			"headerLikely": false, "recommendedParser": recommendedParser,
			"reason": "前 5 行没有可分析的数据，请检查文件内容",
		}
	}

	delimiter := "single"
	tabCount := 0
	commaCount := 0
	for _, line := range meaningful {
		if countDelimitedColumns(line, '\t') > 1 {
			tabCount++
		}
		if countDelimitedColumns(line, ',') > 1 {
			commaCount++
		}
	}
	extension := strings.ToLower(filepath.Ext(fileName))
	if tabCount > 0 && tabCount >= commaCount {
		delimiter = "tab"
	} else if commaCount > 0 {
		delimiter = "comma"
	} else {
		for _, line := range meaningful {
			if len(strings.Fields(line)) > 1 {
				delimiter = "whitespace"
				break
			}
		}
		if delimiter == "single" && extension == ".csv" {
			delimiter = "comma"
		} else if delimiter == "single" && extension == ".tsv" {
			delimiter = "tab"
		}
	}

	rows := make([][]string, len(meaningful))
	columnCount := 0
	for index, line := range meaningful {
		rows[index] = splitSampleColumns(line, delimiter)
		if len(rows[index]) > columnCount {
			columnCount = len(rows[index])
		}
	}
	indexPattern := regexp.MustCompile(`^\+?\d+$`)
	if len(hasIndexOverride) == 0 {
		hasIndex = columnCount > 1
		previousIndex := -1
		for _, row := range rows {
			if len(row) < 2 || !indexPattern.MatchString(strings.TrimSpace(row[0])) {
				hasIndex = false
				break
			}
			value, err := strconv.Atoi(strings.TrimPrefix(strings.TrimSpace(row[0]), "+"))
			if err != nil || value < previousIndex {
				hasIndex = false
				break
			}
			previousIndex = value
		}
	}

	headerLikely := len(rows) > 1 && likelyImportHeader(rows[0])
	if hasIndex && len(rows) > 1 &&
		!indexPattern.MatchString(strings.TrimSpace(rows[0][0])) {
		headerLikely = true
		for _, row := range rows[1:] {
			if len(row) < 2 || !indexPattern.MatchString(strings.TrimSpace(row[0])) {
				headerLikely = likelyImportHeader(rows[0])
				break
			}
		}
	}
	dataRows := rows
	if headerLikely {
		dataRows = rows[1:]
	}
	indexValid := true
	if hasIndex {
		previousIndex := -1
		for _, row := range dataRows {
			if len(row) < 2 || !indexPattern.MatchString(strings.TrimSpace(row[0])) {
				indexValid = false
				break
			}
			value, err := strconv.Atoi(strings.TrimPrefix(strings.TrimSpace(row[0]), "+"))
			if err != nil || value < previousIndex {
				indexValid = false
				break
			}
			previousIndex = value
		}
	}

	dataColumnCount := columnCount
	if hasIndex && dataColumnCount > 0 {
		dataColumnCount--
	}
	complexDetected := dataColumnCount >= 2
	for _, row := range dataRows {
		dataColumns := row
		if hasIndex {
			if len(row) < 2 {
				continue
			}
			dataColumns = row[1:]
		}
		if len(dataColumns) == 1 && looksComplexLiteral(dataColumns[0]) {
			complexDetected = true
			break
		}
	}

	recommendedParser := "parse_single_column"
	if hasIndex {
		recommendedParser = "parse_index_data"
		if delimiter == "comma" {
			recommendedParser = "parse_csv_index_data"
		} else if delimiter == "tab" {
			recommendedParser = "parse_tsv_index_data"
		}
	}
	labels := map[string]string{
		"single": "单列", "comma": "逗号分隔", "tab": "Tab 分隔",
		"whitespace": "空白分隔",
	}
	details := []string{labels[delimiter], fmt.Sprintf("%d 列", columnCount)}
	if hasIndex {
		details = append(details, "第一列按序号读取")
		if !indexValid {
			details = append(details, "序号格式需要检查")
		}
	} else {
		details = append(details, "按数据行从 0 自动编号")
	}
	if complexDetected {
		details = append(details, "检测到复数，将拆分为 I/Q 两路")
	}
	if headerLikely {
		details = append(details, "首行可能是表头")
	}
	return map[string]any{
		"firstLines": firstLines, "meaningfulLineCount": len(meaningful),
		"delimiter": delimiter, "delimiterLabel": labels[delimiter],
		"columnCount": columnCount, "dataColumnCount": dataColumnCount,
		"explicitIndex": hasIndex, "hasIndex": hasIndex, "indexValid": indexValid,
		"complexDetected": complexDetected, "headerLikely": headerLikely,
		"recommendedParser": recommendedParser,
		"reason": "检测到" + strings.Join(details, "；") +
			"；建议使用 " + recommendedParser,
	}
}

func parserCompatibilityScore(parser, recommended string) int {
	if parser == recommended {
		return 100
	}
	if parser == "parse_index_data" {
		return 75
	}
	if recommended == "parse_index_data" &&
		(parser == "parse_csv_index_data" || parser == "parse_tsv_index_data") {
		return 45
	}
	return 10
}

func recommendScheme(schemes []map[string]any, analysis map[string]any) map[string]any {
	var recommended map[string]any
	recommendedParser := stringValue(analysis["recommendedParser"])
	delimiter := stringValue(analysis["delimiter"])
	headerLikely, _ := analysis["headerLikely"].(bool)
	for _, scheme := range schemes {
		mappings, _ := scheme["mappings"].([]map[string]any)
		if mappings == nil {
			if rawMappings, ok := scheme["mappings"].([]any); ok {
				for _, raw := range rawMappings {
					if mapping, ok := raw.(map[string]any); ok {
						mappings = append(mappings, mapping)
					}
				}
			}
		}
		for index, mapping := range mappings {
			parser := stringValue(mapping["parser"])
			score := parserCompatibilityScore(parser, recommendedParser)
			options, _ := mapping["options"].(map[string]any)
			if headerLikely && intValue(options["skipRows"], 0) > 0 {
				score += 8
			}
			if (delimiter == "comma" && stringValue(options["delimiter"]) == "comma") ||
				(delimiter == "tab" && stringValue(options["delimiter"]) == "tab") {
				score += 5
			}
			if recommended == nil || score > intValue(recommended["score"], 0) {
				mappingIndex := intValue(mapping["mappingIndex"], index)
				recommended = map[string]any{
					"schemeId": scheme["id"], "schemeName": scheme["name"],
					"mappingIndex": mappingIndex, "parser": parser, "score": score,
				}
			}
		}
	}
	return recommended
}

func normalizeSampleLines(payload map[string]any) []string {
	lines := make([]string, 0)
	if supplied, ok := payload["sampleLines"].([]string); ok {
		lines = append(lines, supplied...)
	} else if supplied, ok := payload["sampleLines"].([]any); ok {
		for _, line := range supplied {
			lines = append(lines, stringValue(line))
		}
	} else {
		lines = strings.Split(stringValue(payload["sampleText"]), "\n")
	}
	if len(lines) > importSampleLineLimit {
		lines = lines[:importSampleLineLimit]
	}
	for index, line := range lines {
		if len(line) > 4096 {
			lines[index] = line[:4096]
		}
	}
	return lines
}

func (m *importManager) analyzeRequest(payload map[string]any) map[string]any {
	catalog := m.listSchemes()
	var analysis map[string]any
	if rawHasIndex, supplied := payload["hasIndex"]; supplied {
		analysis = analyzeImportSample(
			stringValue(payload["fileName"]),
			normalizeSampleLines(payload),
			boolValue(rawHasIndex, false),
		)
	} else {
		analysis = analyzeImportSample(
			stringValue(payload["fileName"]),
			normalizeSampleLines(payload),
		)
	}
	return map[string]any{
		"analysis": analysis, "recommended": recommendScheme(catalog.Schemes, analysis),
		"schemes": catalog.Schemes, "invalid": catalog.Invalid,
	}
}

func normalizeParserSignalResult(result map[string]any) error {
	wave, waveOK := result["wave"].(string)
	data, dataOK := result["data"].([]any)
	if !waveOK || !dataOK {
		return errors.New("Python parser result must contain wave and data")
	}
	if len([]rune(wave)) > importMaxWaveColumns {
		return fmt.Errorf("imported waveform exceeds %d columns", importMaxWaveColumns)
	}
	if points, ok := result["changePoints"].(map[string]any); ok {
		total := intValue(points["totalSamples"], 0)
		if total < 1 || total > importMaxWaveColumns || intValue(points["sampleStep"], 0) != 1 {
			return fmt.Errorf("invalid indexed waveform length; maximum is %d columns", importMaxWaveColumns)
		}
	}
	normalizedData := make([]string, len(data))
	for index, value := range data {
		normalizedData[index] = stringValue(value)
	}
	result["data"] = normalizedData
	return nil
}

func normalizeCompletedParserResult(result map[string]any) error {
	if raw, exists := result["arrayElements"]; exists {
		rawElements, ok := raw.([]any)
		if !ok || len(rawElements) < 2 {
			return errors.New("array parser result must contain at least two elements")
		}
		elements := make([]map[string]any, 0, len(rawElements))
		for index, rawElement := range rawElements {
			element, ok := rawElement.(map[string]any)
			if !ok || element["arrayElements"] != nil ||
				boolValue(element["complexDetected"], false) != boolValue(result["complexDetected"], false) {
				return fmt.Errorf("invalid array parser element %d", index)
			}
			if err := normalizeCompletedParserResult(element); err != nil {
				return fmt.Errorf("array element %d: %w", index, err)
			}
			elements = append(elements, element)
		}
		result["arrayElements"] = elements
		return nil
	}
	if !boolValue(result["complexDetected"], false) {
		return normalizeParserSignalResult(result)
	}
	rawChannels, ok := result["channels"].([]any)
	if !ok || len(rawChannels) != 2 {
		return errors.New("complex parser result must contain I and Q channels")
	}
	channels := make([]map[string]any, 0, len(rawChannels))
	seenSuffixes := make(map[string]bool)
	for _, rawChannel := range rawChannels {
		channel, ok := rawChannel.(map[string]any)
		if !ok {
			return errors.New("complex parser channel must be an object")
		}
		suffix := stringValue(channel["suffix"])
		if (suffix != "_I" && suffix != "_Q") || seenSuffixes[suffix] {
			return errors.New("complex parser channels must use unique _I and _Q suffixes")
		}
		if err := normalizeParserSignalResult(channel); err != nil {
			return err
		}
		seenSuffixes[suffix] = true
		channels = append(channels, channel)
	}
	result["channels"] = channels
	return nil
}

func normalizeTableParserResult(result map[string]any) error {
	rawSignals, ok := result["signals"].([]any)
	if !ok || len(rawSignals) == 0 {
		return errors.New("table parser result must contain signals")
	}
	signals := make([]map[string]any, 0, len(rawSignals))
	seenNames := make(map[string]bool)
	for _, rawSignal := range rawSignals {
		signal, ok := rawSignal.(map[string]any)
		if !ok {
			return errors.New("table parser signal must be an object")
		}
		name, err := normalizeSignalName(stringValue(signal["name"]))
		if err != nil {
			return fmt.Errorf("table header: %w", err)
		}
		if seenNames[name] {
			return fmt.Errorf("table header signal name is duplicated: %s", name)
		}
		if err = normalizeCompletedParserResult(signal); err != nil {
			return fmt.Errorf("signal %s: %w", name, err)
		}
		signal["name"] = name
		seenNames[name] = true
		signals = append(signals, signal)
	}
	result["signals"] = signals
	return nil
}
func (m *importManager) runCollectionRegexSearch(
	request collectionRegexSearchRequest,
) (collectionRegexSearchResponse, error) {
	python := m.pythonRuntime()
	if !python.Available {
		return collectionRegexSearchResponse{}, errors.New(python.Error)
	}
	if info, err := os.Stat(m.fileProcPath); err != nil || info.IsDir() {
		return collectionRegexSearchResponse{}, fmt.Errorf("file parser was not found: %s", m.fileProcPath)
	}
	input, err := json.Marshal(request)
	if err != nil {
		return collectionRegexSearchResponse{}, err
	}
	args := append(append([]string{}, python.PrefixArgs...),
		m.fileProcPath, "--mode", "regex-search")
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	command := exec.CommandContext(ctx, python.Command, args...)
	command.Dir = m.rootDir
	command.Stdin = bytes.NewReader(input)
	var stdout, stderr bytes.Buffer
	limit := &outputLimit{maximum: importMaxOutputBytes}
	command.Stdout = &limitedOutputBuffer{buffer: &stdout, limit: limit}
	command.Stderr = &limitedOutputBuffer{buffer: &stderr, limit: limit}
	err = command.Run()
	if ctx.Err() == context.DeadlineExceeded {
		return collectionRegexSearchResponse{},
			errors.New("Python regex search timed out after 120 seconds")
	}
	if limit.exceeded {
		return collectionRegexSearchResponse{},
			fmt.Errorf("regex search output is larger than %d bytes", importMaxOutputBytes)
	}
	if err != nil {
		detail := strings.TrimSpace(stderr.String())
		if detail == "" {
			detail = strings.TrimSpace(stdout.String())
		}
		if detail == "" {
			detail = err.Error()
		}
		return collectionRegexSearchResponse{}, errors.New(detail)
	}
	var response collectionRegexSearchResponse
	if err = json.Unmarshal(stdout.Bytes(), &response); err != nil {
		return collectionRegexSearchResponse{},
			fmt.Errorf("Python regex matcher returned invalid JSON: %w", err)
	}
	return response, nil
}

func (m *importManager) runParser(mapping importMapping, python pythonRuntime) (map[string]any, error) {
	return m.runParserContext(context.Background(), mapping, python)
}

func (m *importManager) runParserContext(
	parent context.Context,
	mapping importMapping,
	python pythonRuntime,
) (map[string]any, error) {
	if parent == nil {
		parent = context.Background()
	}
	if err := parent.Err(); err != nil {
		return nil, err
	}
	scope, _ := parent.Value(collectionReadScopeKey{}).(*collectionReadScope)
	if scope == nil || (scope.parser == nil && scope.worker == nil) {
		return m.runIsolatedParser(parent, mapping, python)
	}
	var result map[string]any
	var err error
	if scope.parser != nil {
		result, err = scope.parser.run(mapping)
	} else {
		switch mapping.Parser {
		case "parse_index_data", "parse_csv_index_data", "parse_tsv_index_data", "parse_single_column", "parse_table_data", "parse_npy_data":
			result, err = scope.worker.run(parent, m, mapping, python)
		default:
			scope.worker.close()
			return m.runIsolatedParser(parent, mapping, python)
		}
	}
	if err != nil {
		return nil, err
	}
	return normalizePythonParserResult(mapping, result)
}

func (m *importManager) runIsolatedParser(parent context.Context, mapping importMapping, python pythonRuntime) (map[string]any, error) {
	if info, err := os.Stat(m.fileProcPath); err != nil || info.IsDir() {
		return nil, fmt.Errorf("file parser was not found: %s", m.fileProcPath)
	}
	optionsJSON, err := json.Marshal(mapping.Options)
	if err != nil {
		return nil, err
	}
	args := append(append([]string{}, python.PrefixArgs...),
		m.fileProcPath, "--parser", mapping.Parser, "--file", mapping.SourcePath,
		"--options-json", string(optionsJSON))
	ctx, cancel := context.WithTimeout(parent, 60*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, python.Command, args...)
	command.Dir = m.rootDir
	var stdout, stderr bytes.Buffer
	limit := &outputLimit{maximum: importMaxOutputBytes}
	command.Stdout = &limitedOutputBuffer{buffer: &stdout, limit: limit}
	command.Stderr = &limitedOutputBuffer{buffer: &stderr, limit: limit}
	err = command.Run()
	if errors.Is(ctx.Err(), context.Canceled) {
		return nil, context.Canceled
	}
	if ctx.Err() == context.DeadlineExceeded {
		return nil, errors.New("Python parser timed out after 60 seconds")
	}
	if limit.exceeded {
		return nil, fmt.Errorf("import output is larger than %d bytes", importMaxOutputBytes)
	}
	if err != nil {
		detail := strings.TrimSpace(stderr.String())
		if detail == "" {
			detail = strings.TrimSpace(stdout.String())
		}
		if detail == "" {
			detail = err.Error()
		}
		return nil, errors.New(detail)
	}
	var result map[string]any
	if err = json.Unmarshal(stdout.Bytes(), &result); err != nil {
		return nil, fmt.Errorf("Python parser returned invalid JSON: %w", err)
	}
	return normalizePythonParserResult(mapping, result)
}

func normalizePythonParserResult(mapping importMapping, result map[string]any) (map[string]any, error) {
	if mapping.Parser == "preview_npy_data" && boolValue(result["npyPreview"], false) {
		return result, nil
	}
	if boolValue(result["tableDetected"], false) {
		if err := normalizeTableParserResult(result); err != nil {
			return nil, err
		}
		return result, nil
	}
	if err := normalizeCompletedParserResult(result); err != nil {
		return nil, err
	}
	return result, nil
}

func importUpdate(mapping importMapping, result map[string]any, signalName string) map[string]any {
	samples := result["samples"]
	if samples == nil {
		samples = []any{}
	}
	update := map[string]any{
		"signal": signalName, "wave": result["wave"], "data": result["data"],
		"sourceFile": mapping.DisplayPath, "parser": mapping.Parser,
		"pointCount":    intValue(result["pointCount"], 0),
		"firstIndex":    intValue(result["firstIndex"], 0),
		"lastIndex":     intValue(result["lastIndex"], 0),
		"explicitIndex": result["explicitIndex"], "sampleKind": stringValue(result["sampleKind"]),
		"samples": samples,
	}
	if table, supplied := mapping.Options["tbl"]; supplied && table != nil {
		update["tbl"] = table
	}
	if points, ok := result["changePoints"].(map[string]any); ok {
		update["changePoints"] = points
		update["sparseImport"] = result["sparseImport"]
	}
	return update
}

func importUpdates(
	mapping importMapping,
	result map[string]any,
	signalName string,
) ([]map[string]any, error) {
	if elements, ok := result["arrayElements"].([]map[string]any); ok {
		updates := make([]map[string]any, 0, len(elements))
		for index, element := range elements {
			elementUpdates, err := importUpdates(mapping, element, signalName)
			if err != nil {
				return nil, err
			}
			for _, update := range elementUpdates {
				group := stringValue(update["signal"])
				name, err := normalizeSignalName(group + "_" + strconv.Itoa(index))
				if err != nil {
					return nil, err
				}
				update["signal"] = name
				update["arrayGroup"] = map[string]any{"name": group, "index": index, "length": len(elements)}
				updates = append(updates, update)
			}
		}
		return updates, nil
	}
	if !boolValue(result["complexDetected"], false) {
		return []map[string]any{importUpdate(mapping, result, signalName)}, nil
	}
	channels, ok := result["channels"].([]map[string]any)
	if !ok || len(channels) != 2 {
		return nil, errors.New("complex parser result is missing I/Q channels")
	}
	updates := make([]map[string]any, 0, len(channels))
	for _, channel := range channels {
		suffix := stringValue(channel["suffix"])
		if suffix != "_I" && suffix != "_Q" {
			return nil, errors.New("complex parser returned an invalid channel suffix")
		}
		update := importUpdate(mapping, channel, signalName+suffix)
		update["complexDetected"] = true
		update["complexComponent"] = stringValue(channel["component"])
		updates = append(updates, update)
	}
	return updates, nil
}

func tableImportUpdates(mapping importMapping, result map[string]any) ([]map[string]any, error) {
	signals, ok := result["signals"].([]map[string]any)
	if !ok || len(signals) == 0 {
		return nil, errors.New("table parser result is missing signals")
	}
	updates := make([]map[string]any, 0, len(signals))
	seenNames := make(map[string]bool)
	for _, signal := range signals {
		baseName := stringValue(signal["name"])
		signalUpdates, err := importUpdates(mapping, signal, baseName)
		if err != nil {
			return nil, err
		}
		for _, update := range signalUpdates {
			name := stringValue(update["signal"])
			if seenNames[name] {
				return nil, fmt.Errorf("table creates duplicate signal name: %s", name)
			}
			seenNames[name] = true
			update["createIfMissing"] = true
			updates = append(updates, update)
		}
	}
	return updates, nil
}

func (m *importManager) runScheme(schemeID string) (map[string]any, error) {
	python := m.pythonRuntime()
	if !python.Available {
		return nil, errors.New(python.Error)
	}
	scheme, err := m.loadScheme(schemeID)
	if err != nil {
		return nil, err
	}
	updates := make([]map[string]any, 0, len(scheme.Mappings))
	for _, mapping := range scheme.Mappings {
		result, runErr := m.runParser(mapping, python)
		if runErr != nil {
			return nil, runErr
		}
		mappingUpdates, updateErr := importUpdates(mapping, result, mapping.Signal)
		if updateErr != nil {
			return nil, updateErr
		}
		updates = append(updates, mappingUpdates...)
	}
	return map[string]any{
		"scheme": publicScheme(scheme), "pythonVersion": python.Version, "updates": updates,
	}, nil
}

func resolvePastedImportPath(rawPath, baseDir string) (string, os.FileInfo, error) {
	value := strings.TrimSpace(rawPath)
	if len(value) >= 2 {
		first, last := value[0], value[len(value)-1]
		if (first == '"' && last == '"') || (first == '\'' && last == '\'') {
			value = strings.TrimSpace(value[1 : len(value)-1])
		}
	}
	if value == "" {
		return "", nil, errors.New("waveform data file path is required")
	}
	if strings.HasPrefix(strings.ToLower(value), "file:") {
		parsed, err := url.Parse(value)
		if err != nil || !strings.EqualFold(parsed.Scheme, "file") {
			return "", nil, errors.New("invalid waveform data file URL")
		}
		decodedPath, decodeErr := url.PathUnescape(parsed.EscapedPath())
		if decodeErr != nil {
			return "", nil, errors.New("invalid waveform data file URL")
		}
		if parsed.Host != "" && !strings.EqualFold(parsed.Host, "localhost") {
			if runtime.GOOS != "windows" {
				return "", nil, errors.New("remote file URLs are not supported")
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
			return "", nil, fmt.Errorf("could not resolve home directory: %w", err)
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
		return "", nil, fmt.Errorf("invalid waveform data file path: %w", err)
	}
	resolved = relocateLegacyImportPath(resolved, baseDir)
	info, err := os.Stat(resolved)
	if err != nil {
		return "", nil, fmt.Errorf("waveform data file was not found: %s", resolved)
	}
	if !info.Mode().IsRegular() {
		return "", nil, errors.New("waveform data path must point to a regular file")
	}
	if info.Size() == 0 {
		return "", nil, errors.New("waveform data file is empty")
	}
	if info.Size() > importMaxUploadBytes {
		return "", nil, errors.New("waveform data file exceeds 128 MB")
	}
	return filepath.Clean(resolved), info, nil
}

func importSampleLinesFromBytes(data []byte) []string {
	text := strings.ReplaceAll(string(data), "\r\n", "\n")
	text = strings.ReplaceAll(text, "\r", "\n")
	lines := strings.Split(text, "\n")
	if len(lines) > importSampleLineLimit {
		lines = lines[:importSampleLineLimit]
	}
	return lines
}

func importTableHeaderRow(value any, minimum int) (int, error) {
	if value == nil || value == "" {
		return minimum, nil
	}
	if text, ok := value.(string); ok {
		value = json.Number(text) // Multipart-free file uploads pass the row in the URL.
	}
	row, ok := integerValue(value)
	if !ok || row < minimum || row > 1000000 {
		return 0, errors.New("标题栏行号必须是 1 到 1000000 之间的整数")
	}
	return row, nil
}

// Match the CR, LF and CRLF records used by Python's splitlines().
func splitImportLines(data []byte, atEOF bool) (int, []byte, error) {
	if i := bytes.IndexAny(data, "\r\n"); i >= 0 {
		end := i + 1
		if data[i] == '\r' {
			if end == len(data) && !atEOF {
				return 0, nil, nil
			}
			if end < len(data) && data[end] == '\n' {
				end++
			}
		}
		return end, data[:i], nil
	}
	if atEOF && len(data) > 0 {
		return len(data), data, nil
	}
	return 0, nil, nil
}

// Keep physical line numbers (including blank lines and comments). A manually
// chosen header may be far past the preview; retain only that line and the sample.
func readImportTableHeader(reader io.Reader, fileName string, row int) ([]string, int, []string, error) {
	limit := 35 // Same 32 header candidates and three look-ahead rows as preset import.
	if row > 0 {
		limit = max(row, importSampleLineLimit)
	}
	scanner := bufio.NewScanner(reader)
	scanner.Split(splitImportLines)
	scanner.Buffer(make([]byte, 64*1024), 1024*1024)
	lines := make([]string, 0, 35)
	var header string
	for n := 1; n <= limit && scanner.Scan(); n++ {
		if n == row {
			header = strings.TrimPrefix(scanner.Text(), "\uFEFF")
		}
		if row == 0 || n <= importSampleLineLimit {
			lines = append(lines, strings.TrimPrefix(scanner.Text(), "\uFEFF"))
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, 0, nil, err
	}
	sample := lines[:min(len(lines), importSampleLineLimit)]
	if row == 0 {
		if candidate, ok := detectCollectionHeader(lines, fileName, 0, "auto"); ok {
			return sample, candidate.HeaderRow, candidate.Headers, nil
		}
		row = 1
		if len(lines) > 0 {
			header = lines[0]
		}
	}
	text := strings.TrimSpace(header)
	if text == "" || strings.HasPrefix(text, "#") || strings.HasPrefix(text, "//") {
		return sample, row, nil, nil
	}
	return sample, row, collectionSplitColumns(header, collectionDelimiterForLine(header, fileName)), nil
}

func readImportSampleLines(sourcePath string) ([]string, error) {
	file, err := os.Open(sourcePath)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, 64*1024))
	if err != nil {
		return nil, err
	}
	return importSampleLinesFromBytes(data), nil
}

func safeUploadName(fileName string) string {
	name := filepath.Base(fileName)
	invalid := regexp.MustCompile(`[\x00-\x1f<>:"/\\|?*]`)
	name = invalid.ReplaceAllString(name, "_")
	runes := []rune(name)
	if len(runes) > 180 {
		name = string(runes[:180])
	}
	if name == "" || name == "." || name == ".." {
		return "waveform-data.txt"
	}
	return name
}

func normalizeSignalName(value string) (string, error) {
	name := strings.TrimSpace(value)
	if name == "" {
		return "", errors.New("signal name is required")
	}
	if len([]rune(name)) > 256 || strings.IndexFunc(name, func(r rune) bool { return r < 0x20 }) >= 0 {
		return "", errors.New("signal name is invalid")
	}
	return name, nil
}

func (m *importManager) runSourceFile(
	schemeID string,
	mappingIndex int,
	signalName string,
	sourcePath string,
	displayName string,
	hasIndex bool,
	optionOverrides map[string]any,
) (map[string]any, error) {
	scheme, err := m.loadScheme(schemeID)
	if err != nil {
		return nil, err
	}
	return m.runSourceFileContext(
		context.Background(), scheme, mappingIndex, signalName, sourcePath,
		displayName, hasIndex, optionOverrides,
	)
}

func (m *importManager) runSourceFileContext(
	ctx context.Context,
	scheme importScheme,
	mappingIndex int,
	signalName string,
	sourcePath string,
	displayName string,
	hasIndex bool,
	optionOverrides map[string]any,
) (map[string]any, error) {
	python := m.pythonRuntime()
	if !python.Available {
		return nil, errors.New(python.Error)
	}
	info, err := importSourceInfo(ctx, sourcePath)
	if err != nil || !info.Mode().IsRegular() {
		return nil, errors.New("waveform data file is not available")
	}
	if info.Size() == 0 {
		return nil, errors.New("waveform data file is empty")
	}
	if info.Size() > importMaxUploadBytes {
		return nil, errors.New("waveform data file exceeds 128 MB")
	}
	if mappingIndex < 0 || mappingIndex >= len(scheme.Mappings) {
		return nil, errors.New("invalid import scheme mapping")
	}
	signalName, err = normalizeSignalName(signalName)
	if err != nil {
		return nil, err
	}
	lines, err := importSampleForContext(ctx, sourcePath)
	if err != nil {
		return nil, err
	}
	displayName = filepath.Base(strings.TrimSpace(displayName))
	if displayName == "" || displayName == "." {
		displayName = filepath.Base(sourcePath)
	}
	analysis := analyzeImportSample(displayName, lines, hasIndex)
	source := scheme.Mappings[mappingIndex]
	options := cloneJSONValue(source.Options, map[string]any{}).(map[string]any)
	options["hasIndex"] = hasIndex
	for key, value := range optionOverrides {
		options[key] = value
	}
	headerLikely, _ := analysis["headerLikely"].(bool)
	if _, supplied := options["skipRows"]; headerLikely && !supplied {
		options["skipRows"] = 1
	}
	effective := source
	effective.SourcePath = sourcePath
	effective.DisplayPath = displayName
	effective.Options = options
	result, err := m.runParserContext(ctx, effective, python)
	if err != nil {
		return nil, err
	}
	updates, err := importUpdates(effective, result, signalName)
	if err != nil {
		return nil, err
	}
	for _, update := range updates {
		update["createIfMissing"] = true
	}
	return map[string]any{
		"scheme": publicScheme(scheme), "mappingIndex": mappingIndex,
		"parser": source.Parser, "pythonVersion": python.Version, "analysis": analysis,
		"baseSignalName": signalName, "complexDetected": boolValue(result["complexDetected"], false),
		"updates": updates,
	}, nil
}

type tableImportOptions struct {
	HeaderRow          int
	IndexColumn        string
	Delimiter          string
	Columns            []collectionColumnConfig
	Tbl                map[string]string
	CompactNumericData bool
	SparseIndexedData  bool
}

func rowTableOptions(rawRow any, indexColumn string, selection any) (tableImportOptions, error) {
	headerRow, err := importTableHeaderRow(rawRow, 1)
	if err != nil {
		return tableImportOptions{}, err
	}
	options := tableImportOptions{HeaderRow: headerRow, IndexColumn: strings.TrimSpace(indexColumn)}
	if selection == nil {
		return options, nil // Older clients imported every column.
	}
	columns, ok := selection.([]any)
	if !ok || len(columns) == 0 || len(columns) > 4096 {
		return options, errors.New("请选择 1 到 4096 个信号列")
	}
	seen := make(map[string]bool)
	for _, column := range columns {
		raw, _ := column.(string)
		name := strings.TrimSpace(raw)
		if name == "" || name == options.IndexColumn || seen[name] {
			return options, fmt.Errorf("信号列不能为空、重复或与序号列相同：%s", name)
		}
		seen[name] = true
		options.Columns = append(options.Columns, collectionColumnConfig{Source: name, Enabled: true})
	}
	return options, nil
}

func (m *importManager) runTableSourceFileWithOptions(
	sourcePath string,
	displayName string,
	tableOptions tableImportOptions,
) (map[string]any, error) {
	return m.runTableSourceFileWithOptionsContext(
		context.Background(), sourcePath, displayName, tableOptions,
	)
}

func (m *importManager) runTableSourceFileWithOptionsContext(
	ctx context.Context,
	sourcePath string,
	displayName string,
	tableOptions tableImportOptions,
) (map[string]any, error) {
	python := m.pythonRuntime()
	if !python.Available {
		return nil, errors.New(python.Error)
	}
	info, err := importSourceInfo(ctx, sourcePath)
	if err != nil || !info.Mode().IsRegular() {
		return nil, errors.New("waveform table file is not available")
	}
	if info.Size() == 0 {
		return nil, errors.New("waveform table file is empty")
	}
	if info.Size() > importMaxUploadBytes {
		return nil, errors.New("waveform table file exceeds 128 MB")
	}
	if tableOptions.HeaderRow < 1 {
		return nil, errors.New("table header row must be at least 1")
	}
	displayName = filepath.Base(strings.TrimSpace(displayName))
	if displayName == "" || displayName == "." {
		displayName = filepath.Base(sourcePath)
	}
	mapping := importMapping{
		Parser:      "parse_table_data",
		SourcePath:  sourcePath,
		DisplayPath: displayName,
		Options: map[string]any{
			"headerRow":  tableOptions.HeaderRow,
			"hasIndex":   false,
			"maxColumns": importMaxWaveColumns,
		},
	}
	if tableOptions.CompactNumericData {
		mapping.Options["compactNumericData"] = true
		mapping.Options["compactNumericThreshold"] = collectionCompactNumericThreshold
	}
	if tableOptions.SparseIndexedData {
		mapping.Options["sparseIndexedData"] = true
	}
	if strings.TrimSpace(tableOptions.IndexColumn) != "" {
		mapping.Options["indexColumn"] = strings.TrimSpace(tableOptions.IndexColumn)
	}
	if strings.TrimSpace(tableOptions.Delimiter) != "" {
		mapping.Options["delimiter"] = tableOptions.Delimiter
	}
	if tableOptions.Columns != nil {
		mapping.Options["columns"] = tableOptions.Columns
	}
	if len(tableOptions.Tbl) > 0 {
		mapping.Options["tbl"] = tableOptions.Tbl
	}
	result, err := m.runParserContext(ctx, mapping, python)
	if err != nil {
		return nil, err
	}
	if !boolValue(result["tableDetected"], false) {
		return nil, errors.New("Python parser did not return a waveform table")
	}
	updates, err := tableImportUpdates(mapping, result)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"importMode":          "table",
		"headerRow":           tableOptions.HeaderRow,
		"indexColumn":         strings.TrimSpace(tableOptions.IndexColumn),
		"delimiter":           tableOptions.Delimiter,
		"parser":              mapping.Parser,
		"pythonVersion":       python.Version,
		"pointCount":          intValue(result["pointCount"], 0),
		"unfilteredRowCount":  intValue(result["unfilteredRowCount"], 0),
		"filteredOutRowCount": intValue(result["filteredOutRowCount"], 0),
		"tableSignalCount":    len(result["signals"].([]map[string]any)),
		"complexDetected":     boolValue(result["complexDetected"], false),
		"complexSignalNames":  result["complexSignalNames"],
		"updates":             updates,
	}, nil
}

func (m *importManager) runTableSourceFile(
	sourcePath string,
	displayName string,
	headerRow int,
) (map[string]any, error) {
	return m.runTableSourceFileWithOptions(
		sourcePath,
		displayName,
		tableImportOptions{HeaderRow: headerRow},
	)
}

func (m *importManager) runUploaded(
	schemeID string,
	mappingIndex int,
	signalName string,
	fileName string,
	data []byte,
	hasIndex bool,
) (map[string]any, error) {
	if len(data) == 0 {
		return nil, errors.New("uploaded waveform data file is empty")
	}
	if len(data) > importMaxUploadBytes {
		return nil, errors.New("uploaded waveform data file exceeds 128 MB")
	}
	uploadedName := safeUploadName(fileName)
	if err := checkCacheSpace(m.tempDir, int64(len(data))); err != nil {
		return nil, err
	}
	tempDirectory, err := os.MkdirTemp(m.tempDir, "visualwavedrom-import-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tempDirectory)
	tempPath := filepath.Join(tempDirectory, uploadedName)
	if err = os.WriteFile(tempPath, data, 0o600); err != nil {
		return nil, err
	}
	return m.runSourceFile(
		schemeID, mappingIndex, signalName, tempPath, uploadedName, hasIndex, nil)
}

func (m *importManager) runTableUploaded(
	fileName string,
	data []byte,
	options tableImportOptions,
) (map[string]any, error) {
	if len(data) == 0 {
		return nil, errors.New("uploaded waveform table file is empty")
	}
	if len(data) > importMaxUploadBytes {
		return nil, errors.New("uploaded waveform table file exceeds 128 MB")
	}
	uploadedName := safeUploadName(fileName)
	if err := checkCacheSpace(m.tempDir, int64(len(data))); err != nil {
		return nil, err
	}
	tempDirectory, err := os.MkdirTemp(m.tempDir, "visualwavedrom-table-import-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tempDirectory)
	tempPath := filepath.Join(tempDirectory, uploadedName)
	if err = os.WriteFile(tempPath, data, 0o600); err != nil {
		return nil, err
	}
	return m.runTableSourceFileWithOptions(tempPath, uploadedName, options)
}

func (m *importManager) runLocalFile(
	schemeID string,
	mappingIndex int,
	signalName string,
	sourcePath string,
	hasIndex bool,
) (map[string]any, error) {
	return m.runSourceFile(
		schemeID,
		mappingIndex,
		signalName,
		sourcePath,
		filepath.Base(sourcePath),
		hasIndex,
		nil,
	)
}

func (m *importManager) runLocalFileWithOptions(
	schemeID string,
	mappingIndex int,
	signalName string,
	sourcePath string,
	hasIndex bool,
	options map[string]any,
) (map[string]any, error) {
	return m.runSourceFile(
		schemeID,
		mappingIndex,
		signalName,
		sourcePath,
		filepath.Base(sourcePath),
		hasIndex,
		options,
	)
}

func (m *importManager) runTableLocalFile(
	sourcePath string,
	headerRow int,
) (map[string]any, error) {
	return m.runTableSourceFile(sourcePath, filepath.Base(sourcePath), headerRow)
}

func (m *importManager) runTableLocalFileWithOptions(
	sourcePath string,
	options tableImportOptions,
) (map[string]any, error) {
	return m.runTableLocalFileWithOptionsContext(context.Background(), sourcePath, options)
}

func (m *importManager) runTableLocalFileWithOptionsContext(
	ctx context.Context,
	sourcePath string,
	options tableImportOptions,
) (map[string]any, error) {
	return m.runTableSourceFileWithOptionsContext(
		ctx,
		sourcePath,
		filepath.Base(sourcePath),
		options,
	)
}
