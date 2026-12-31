(function (global) {
'use strict';

if (typeof document === 'undefined' && typeof global.importScripts === 'function'
    && !global.VisualWaveDromFormula) {
  try {
    global.importScripts('visualwavedrom-formula.js?v=stream-formula-v1');
  } catch (_error) { /* surfaced when a formula is configured */ }
}

const FormulaEngine = global.VisualWaveDromFormula || null;

if (typeof document === 'undefined' && typeof global.importScripts === 'function') {
  global.importScripts('visualwavedrom-json-bigdata.js?v=number-scan-v1');
  global.importScripts('visualwavedrom-scope-compare-core.js?v=compare-scalar-v1');
}
const scopeJson = global.VisualWaveDromJsonBigData || (typeof require === 'function'
  ? require('./visualwavedrom-json-bigdata.js') : null);
let comparison = null;
let retainedComparisonSessions = null;
let comparisonGeneration = 0;
let comparisonProgress = null;

let activeSession = null;
let retainedNavigation = null;
let sessionGeneration = 0;
let latestWindowGeneration = 0;
const DEFAULT_ROW_HEIGHT = 42;
const DEFAULT_MULTI_WAVE_ROW_HEIGHT = 68;
const MIN_ANALOG_ROW_HEIGHT = 28;
const MAX_ANALOG_ROW_HEIGHT = 480;

function windowPixelBudget(width) {
  return Math.max(1, Math.floor(finiteNumber(width) || 1));
}

function finiteNumber(value) {
  if (value == null || (typeof value === 'string' && !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function scopeInput(content) {
  const codec = scopeJson.createWaveEditCodec([content]);
  const source = codec.parse(content, true);
  if (codec === JSON) return { source, exactNumbers: false };
  // Keep bus values exact, but preserve numeric types for timing and configuration.
  function unpack(value, label) {
    if (typeof value === 'string') {
      const raw = codec.numberText(value);
      return raw == null ? value : label ? raw : Number(raw);
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) value[i] = unpack(value[i], label);
    } else if (value && typeof value === 'object') {
      for (const key of Object.keys(value)) {
        value[key] = unpack(value[key], key === 'data' || key === 'values' || key === 'samples');
      }
    }
    return value;
  }
  return { source: unpack(source, false), exactNumbers: true };
}

// Reparse only when a number could not round-trip. Display strings and
// parameter substitutions must not replace the original JSON on save.
function editableScopeSource(payload) {
  if (!activeSession.exactNumbers) return { source: copyScopeSource(activeSession.source), codec: JSON };
  const text = activeSession.originalContent;
  const codec = scopeJson.createWaveEditCodec([text, JSON.stringify([payload.signalNames, payload.outputTitle])]);
  return { source: codec.parse(text, true), codec };
}

// Save edits on a fresh tree, sharing immutable sample buffers until serialization.
function copyScopeSource(original) {
  function copyEntry(entry) {
    if (Array.isArray(entry)) return entry.map(copyEntry);
    if (!entry || typeof entry !== 'object') return entry;
    const copy = { ...entry };
    if (Array.isArray(entry.children)) copy.children = entry.children.map(copyEntry);
    if (entry.scope && typeof entry.scope === 'object') copy.scope = { ...entry.scope };
    return copy;
  }
  const source = { ...original, signal: copyEntry(original.signal) };
  if (original.head && typeof original.head === 'object') source.head = copyEntry(original.head);
  if (original.scope && typeof original.scope === 'object') source.scope = { ...original.scope };
  return source;
}

function own(object, key) {
  return Object.prototype.hasOwnProperty.call(object || {}, key);
}

function normalizeMultiWaveDefinition(value) {
  const candidate = Array.isArray(value)
    ? value
    : (value && Array.isArray(value.signals) ? value.signals : []);
  const seen = new Set();
  return candidate.map((name) => String(name == null ? '' : name).trim())
    .filter((name) => {
      if (!name || seen.has(name)) return false;
      seen.add(name);
      return true;
    });
}

function normalizeMultiWaveScales(scales) {
  if (!scales || typeof scales !== 'object' || Array.isArray(scales)) return {};
  return Object.fromEntries(Object.entries(scales).filter(
    ([name, scale]) => name && Number.isFinite(scale) && scale !== 1
  ));
}

function scaledMultiWaveValue(value, scale) {
  if (!Number.isFinite(value)) return null;
  const scaled = value * scale;
  return Number.isFinite(scaled) ? scaled : null;
}

function visibleMultiWaveSources(session, row, hidden = session.transient?.multiWaveHidden) {
  const excluded = new Set(own(hidden, row.rowId) ? hidden[row.rowId] : []);
  return row.multiWave.sources.filter(source => source.rowIndex >= 0 && !excluded.has(source.name));
}

function multiWaveAnalogSeries(session, row, formats = {}, hidden) {
  return visibleMultiWaveSources(session, row, hidden).map(source => {
    const sourceRow = session.rows[source.rowIndex];
    return { source, sourceRow, analog: analogRowForFormat(sourceRow, formats[source.rowIndex]) };
  });
}

function multiWaveRange(series) {
  let min = Infinity, max = -Infinity;
  for (const { source, analog } of series) {
    const range = analog.range;
    if (!range) continue;
    const first = scaledMultiWaveValue(range.min, source.scale);
    const last = scaledMultiWaveValue(range.max, source.scale);
    if (first == null || last == null) continue;
    min = Math.min(min, first, last);
    max = Math.max(max, first, last);
  }
  return analogRange([min, max]);
}

function flattenSignals(signals, rows, path, groups) {
  const result = rows || [];
  const basePath = path || [];
  const groupStack = groups || [];
  if (!Array.isArray(signals)) return result;
  signals.forEach((entry, index) => {
    const entryPath = basePath.concat(index);
    if (Array.isArray(entry)) {
      if (typeof entry[0] === 'string' || typeof entry[0] === 'number') {
        flattenSignals(entry.slice(1), result, entryPath.concat('group'), groupStack.concat(String(entry[0])));
      } else {
        // A group with no label has no offset to skip when saving back by path.
        flattenSignals(entry, result, entryPath, groupStack);
      }
      return;
    }
    if (!entry || typeof entry !== 'object') return;
    const hasChildren = Array.isArray(entry.children);
    const hasSignalField = ['name', 'wave', 'node', 'data', 'period', 'phase']
      .some((key) => own(entry, key));
    if (!hasChildren || hasSignalField) {
      result.push({
        source: entry,
        path: entryPath,
        groups: groupStack.slice(),
        name: String(entry.name == null ? '' : entry.name)
      });
    }
    if (hasChildren) {
      flattenSignals(entry.children, result, entryPath.concat('children'), groupStack);
    }
  });
  return result;
}

function getScopeSignalConfig(source, row, rowIndex) {
  const topScope = source && source.scope && typeof source.scope === 'object'
    ? source.scope
    : null;
  const signals = topScope && topScope.signals && typeof topScope.signals === 'object'
    ? topScope.signals
    : null;
  if (!signals) return null;
  if (!Array.isArray(signals) && own(signals, row.name) && signals[row.name]) return signals[row.name];
  return own(signals, rowIndex) ? signals[rowIndex] || null : null;
}

function getAnalogSamples(source, row, rowIndex, hasOtherData) {
  const signal = row.source || {};
  const localScope = signal.scope && typeof signal.scope === 'object' ? signal.scope : null;
  const globalScope = getScopeSignalConfig(source, row, rowIndex);
  const candidate = localScope && Array.isArray(localScope.samples)
    ? localScope.samples
    : (Array.isArray(signal.samples)
      ? signal.samples
      : (globalScope && Array.isArray(globalScope.samples) ? globalScope.samples : null));
  if (!candidate) return null;
  const values = new Float64Array(candidate.length);
  let exactSamples = null, previousToken = null;
  let validCount = 0;
  let previousValue = Number.NaN;
  let hasPreviousValue = false;
  for (let index = 0; index < candidate.length; index += 1) {
    const rawValue = candidate[index];
    const continuation = typeof rawValue === 'string' && rawValue.trim() === '.';
    const value = continuation && hasPreviousValue
      ? previousValue
      : finiteNumber(rawValue);
    values[index] = value == null ? Number.NaN : value;
    // Keep the typed array for analog rendering. Only store extra tokens at
    // positions where converting the sample back to text would lose digits.
    if (!continuation) {
      previousToken = value != null && typeof rawValue === 'string' && rawValue.trim() !== String(value)
        ? rawValue.trim() : null;
    }
    if (previousToken != null) (exactSamples ||= [])[index] = previousToken;
    if (Number.isFinite(values[index])) validCount += 1;
    previousValue = values[index];
    hasPreviousValue = true;
  }
  // An all-x trace still has a duration. Do not let an empty numeric
  // placeholder supersede a real wave, value list or sparse source, though.
  if (!values.length || (!validCount && hasOtherData)) return null;
  return { samples: values, exactSamples };
}

function busSample(row, index) {
  return row.exactSamples?.[index] ?? row.samples[index];
}

// Index held numeric levels without allocating a second trace. Abandon the
// index early on busy signals. The sample array remains the source of truth.
function sparseSampleStarts(samples, step) {
  if (samples.length < 4096) return null;
  const limit = Math.min(4096, samples.length >>> 5);
  const starts = [0];
  for (let i = 1; i < samples.length; i++) {
    const value = samples[i], previous = samples[i - 1];
    if (value === previous || (Number.isNaN(value) && Number.isNaN(previous))) continue;
    if (starts.length >= limit) return null;
    starts.push(i * step);
  }
  return starts;
}

function getScopeValues(source, row, rowIndex) {
  const signal = row.source || {};
  const localScope = signal.scope && typeof signal.scope === 'object' ? signal.scope : null;
  const globalScope = getScopeSignalConfig(source, row, rowIndex);
  const candidate = localScope && Array.isArray(localScope.values)
    ? localScope.values
    : (Array.isArray(signal.values)
      ? signal.values
      : (globalScope && Array.isArray(globalScope.values) ? globalScope.values : null));
  if (!candidate || !candidate.length) return null;
  const values = [];
  let previous = 'x';
  candidate.forEach((rawValue) => {
    const continuation = typeof rawValue === 'string' && rawValue.trim() === '.';
    const value = continuation ? previous : (rawValue == null || rawValue === '' ? 'x' : rawValue);
    values.push(value);
    previous = value;
  });
  return values;
}

function getScopeChangePoints(source, row, rowIndex) {
  if (!FormulaEngine || typeof FormulaEngine.normalizeChangePoints !== 'function') return null;
  const signal = row.source || {};
  const localScope = signal.scope && typeof signal.scope === 'object' ? signal.scope : null;
  const globalScope = getScopeSignalConfig(source, row, rowIndex);
  const candidate = localScope && localScope.changePoints
    ? localScope.changePoints
    : (signal.changePoints || (globalScope && globalScope.changePoints));
  if (!candidate) return null;
  const normalized = FormulaEngine.normalizeChangePoints(candidate);
  return normalized.totalSamples > 0 ? normalized : null;
}

function normalizeSampleStep(value, fallback) {
  const requested = finiteNumber(value);
  if (requested == null || requested <= 0) return fallback || 1;
  return Math.max(0.5, Math.round(requested * 2) / 2);
}

function rowSampleStep(row) {
  return normalizeSampleStep(row && row.sampleStep, 1);
}

function hasClockRanges(row) {
  return Array.isArray(row?.clockRanges) && row.clockRanges.length > 0;
}

function rowCursorStep(row) {
  if (rowSampleStep(row) % 1 !== 0) return 0.5;
  return hasClockRanges(row) ? 0.5 : 1;
}

function sessionCursorStep() {
  // Measurement precision is independent of the selected signal's sample step.
  // Whole-cycle signals still read the value of the containing cycle.
  return 0.5;
}

function lastCursorColumn(total, step = sessionCursorStep()) {
  // Subtracting an epsilon from a large RTL timestamp can round back to the exclusive end.
  const last = (Math.ceil(total / step) - 1) * step;
  return Math.max(0, last < total ? last : total - 1);
}

function sampleColumn(row, sampleIndex) {
  return Math.max(0, Number(sampleIndex) || 0) * rowSampleStep(row);
}

function sampledColumnCount(row) {
  if (!row) return 0;
  if (row.samples) return row.samples.length * rowSampleStep(row);
  if (row.changePoints) {
    return Number(row.changePoints.totalSamples || 0) * rowSampleStep(row);
  }
  return 0;
}

function normalizeAnalogFormat(candidate, fallbackType) {
  const source = candidate && typeof candidate === 'object' ? candidate : {};
  const supported = ['unsigned', 'signed', 'ufixed', 'sfixed', 'float'];
  const requestedType = String(
    source.type || source.numericType || source.dataType || fallbackType || 'unsigned'
  ).toLowerCase();
  const type = supported.indexOf(requestedType) >= 0 ? requestedType : (fallbackType || 'unsigned');
  let bitWidth = clamp(Math.floor(finiteNumber(source.bitWidth) || 32), 1, 64);
  if (type === 'float') bitWidth = bitWidth <= 32 ? 32 : 64;
  const fractionalBits = clamp(
    Math.floor(finiteNumber(source.fractionalBits) || 0),
    0,
    Math.max(0, bitWidth - 1)
  );
  const requestedInterpolation = String(
    source.interpolation || source.analogInterpolation || 'continuous'
  ).toLowerCase();
  const interpolation = requestedInterpolation === 'discrete'
    || requestedInterpolation === 'step'
    ? 'discrete'
    : 'continuous';
  const format = { type, bitWidth, fractionalBits, interpolation };
  ['displayMin', 'displayMax'].forEach(key => {
    const value = finiteNumber(source[key]);
    if (value != null) format[key] = value;
  });
  return format;
}

function resolveAnalogDisplayRange(candidate, format) {
  let min = finiteNumber(candidate && candidate.min), max = finiteNumber(candidate && candidate.max);
  if (min == null || max == null || min > max) {
    min = -1;
    max = 1;
  } else if (min < 0 && max > 0) {
    max = Math.max(-min, max);
    min = -max;
  } else if (min < 0) {
    max = 0;
  } else {
    min = 0;
    max = max || 1;
  }
  const lower = finiteNumber(format && format.displayMin), upper = finiteNumber(format && format.displayMax);
  if (lower != null && upper != null) return upper > lower && Number.isFinite(upper - lower) ? { min: lower, max: upper } : { min, max };
  const span = Math.max(1e-12, max - min, Math.abs(lower == null ? upper || 0 : lower) * 1e-6);
  if (lower != null) { min = lower; if (!(max > min)) max = min + span; }
  if (upper != null) { max = upper; if (!(max > min)) min = max - span; }
  return { min, max };
}

function normalizeBusFormat(candidate) {
  const source = candidate && typeof candidate === 'object' ? candidate : {};
  const requestedRadix = finiteNumber(
    source.busRadix == null ? source.radix : source.busRadix
  );
  const radix = [2, 8, 10, 16].indexOf(requestedRadix) >= 0 ? requestedRadix : 10;
  const widthValue = source.busBitWidth == null ? source.bitWidth : source.busBitWidth;
  const bitWidth = clamp(Math.floor(finiteNumber(widthValue) || 32), 1, 65536);
  const signedValue = source.busSigned == null ? source.signed : source.busSigned;
  const signedText = String(signedValue == null ? '' : signedValue).toLowerCase();
  const signed = signedValue === true || signedText === 'true' || signedText === 'signed';
  return { radix, bitWidth, signed };
}

function normalizeScopeColor(value) {
  const color = String(value == null ? '' : value).trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(color)) return color;
  if (/^#[0-9a-f]{3}$/.test(color)) {
    return '#' + color.slice(1).split('').map((character) => character + character).join('');
  }
  return '';
}

function overlayBackgroundRange(ranges, start, end, color) {
  const next = [];
  ranges.forEach((range) => {
    if (range.end <= start || range.start >= end) {
      next.push(range);
      return;
    }
    if (range.start < start) {
      next.push({ start: range.start, end: start, color: range.color });
    }
    if (range.end > end) {
      next.push({ start: end, end: range.end, color: range.color });
    }
  });
  if (color && end > start) next.push({ start, end, color });
  next.sort((left, right) => left.start - right.start || left.end - right.end);
  return next.reduce((merged, range) => {
    const previous = merged[merged.length - 1];
    if (previous && previous.color === range.color && previous.end === range.start) {
      previous.end = range.end;
    } else {
      merged.push(range);
    }
    return merged;
  }, []);
}

function normalizeBackgroundRanges(candidate, totalColumns) {
  const maximum = Math.max(1, Math.ceil(finiteNumber(totalColumns) || 1));
  let ranges = [];
  (Array.isArray(candidate) ? candidate : []).forEach((range) => {
    if (!range || typeof range !== 'object') return;
    const color = normalizeScopeColor(range.color);
    if (!color) return;
    const start = clamp(Math.floor(finiteNumber(range.start) || 0), 0, maximum);
    const end = clamp(Math.ceil(finiteNumber(range.end) || 0), start, maximum);
    if (end <= start) return;
    ranges = overlayBackgroundRange(ranges, start, end, color);
  });
  return ranges;
}

function normalizeRowStyle(candidate, totalColumns) {
  const source = candidate && typeof candidate === 'object' ? candidate : {};
  return {
    waveColor: normalizeScopeColor(source.waveColor),
    backgroundColor: normalizeScopeColor(source.backgroundColor),
    backgroundRanges: normalizeBackgroundRanges(source.backgroundRanges, totalColumns)
  };
}

function normalizeRowHeight(value) {
  return clamp(
    Math.round(finiteNumber(value) || DEFAULT_ROW_HEIGHT),
    MIN_ANALOG_ROW_HEIGHT,
    MAX_ANALOG_ROW_HEIGHT
  );
}

function getAnalogFormat(source, row, rowIndex, dataRow, range) {
  const signal = row.source || {};
  const localScope = signal.scope && typeof signal.scope === 'object' ? signal.scope : null;
  const globalScope = getScopeSignalConfig(source, row, rowIndex);
  const scopeConfig = localScope || globalScope;
  const hasFormula = !!(
    scopeConfig
    && scopeConfig.formula
    && typeof scopeConfig.formula === 'object'
  );
  const hasSamples = dataRow.samples || localScope?.sparseImport?.numeric === true;
  const configuredType = scopeConfig && (scopeConfig.type || scopeConfig.numericType || scopeConfig.dataType);
  const fallback = hasSamples || hasFormula || range.floating ? 'float'
    : (range.negative ? 'signed' : 'unsigned');
  const format = normalizeAnalogFormat(scopeConfig, configuredType ? 'unsigned' : fallback);
  if (!configuredType && scopeConfig?.bitWidth == null && format.type !== 'float') {
    const width = inferredIntegerWidth(range, range.negative);
    // Mixed signed/uint64 decimal samples can require 65 bits. Prefer an
    // approximate magnitude on the analog axis over wrapping through zero.
    if (width > 64) format.type = 'float';
    format.bitWidth = Math.min(64, width);
  }
  return format;
}

// Use the original token for wide integers: Number rounds uint64 max up to 2^64.
function busNumber(value) {
  const number = finiteNumber(value);
  if (number != null && (!Number.isInteger(number) || Number.isSafeInteger(number))) return number;
  if (number == null && (typeof value !== 'string' || !/^\s*[+\-\d]/.test(value))) return null;
  const integer = parseIntegerToken(value);
  if (integer == null) return number;
  return integer >= Number.MIN_SAFE_INTEGER && integer <= Number.MAX_SAFE_INTEGER
    ? Number(integer) : integer;
}

// Use the same scan for bus and analog defaults, without expanding sparse gaps.
function numericRange(row) {
  const values = row.scopeValues || row.changePoints?.values || row.samples;
  if (!values && row.segments instanceof DigitalRuns) {
    return { min: 0, max: row.segments.codes.includes(1) ? 1 : 0, floating: false, negative: false };
  }
  const candidates = values || row.segments || [];
  let min = 0, max = 0, floating = false, negative = false;
  for (let index = 0; index < candidates.length; index += 1) {
    const value = values === row.samples && values ? busSample(row, index)
      : values ? candidates[index] : candidates[index].value;
    const number = busNumber(value);
    if (number == null) continue;
    if (typeof number === 'number' && (!Number.isInteger(number) || (typeof value === 'string'
        && /[.eE]/.test(value) && !/^\s*[+-]?0x/i.test(value)))) {
      floating = true;
      if (number < 0) negative = true;
      continue;
    }
    if (number < min) min = number;
    if (number > max) max = number;
  }
  return { min, max, floating, negative: negative || min < 0 };
}

function inferredIntegerWidth(range, signed) {
  if (range.min >= -2147483648 && range.max <= (signed ? 2147483647 : 4294967295)) return 32;
  const positiveBits = range.max.toString(2).length + Number(signed);
  const negativeBits = (~BigInt(range.min)).toString(2).length + 1;
  return Math.min(65536, Math.max(64, positiveBits, negativeBits));
}

function getBusFormat(source, row, rowIndex, range) {
  const signal = row.source || {};
  const localScope = signal.scope && typeof signal.scope === 'object' ? signal.scope : null;
  const globalScope = getScopeSignalConfig(source, row, rowIndex);
  const config = localScope || globalScope || {};
  const format = normalizeBusFormat(config);
  if (config.busSigned == null && config.signed == null) format.signed = range.negative;
  if (config.busBitWidth == null && config.bitWidth == null) {
    format.bitWidth = inferredIntegerWidth(range, format.signed);
  }
  return format;
}

function normalizeValueTable(candidate) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return {};
  const table = {};
  Object.keys(candidate).forEach((key) => {
    if (candidate[key] == null) return;
    table[String(key).trim()] = String(candidate[key]);
  });
  return table;
}

function inferredValueTable(labels) {
  const table = {};
  (labels || []).forEach((label) => {
    const text = String(label == null ? '' : label);
    const separator = text.indexOf(':');
    if (separator <= 0) return;
    const rawValue = text.slice(0, separator).trim();
    if (!rawValue) return;
    table[rawValue] = text.slice(separator + 1);
  });
  return table;
}

function getValueTable(source, row, rowIndex, inferred) {
  const signal = row.source || {};
  const localScope = signal.scope && typeof signal.scope === 'object' ? signal.scope : null;
  const globalScope = getScopeSignalConfig(source, row, rowIndex);
  if (localScope && Object.prototype.hasOwnProperty.call(localScope, 'tbl')) {
    return normalizeValueTable(localScope.tbl);
  }
  if (Object.prototype.hasOwnProperty.call(signal, 'tbl')) {
    return normalizeValueTable(signal.tbl);
  }
  if (globalScope && Object.prototype.hasOwnProperty.call(globalScope, 'tbl')) {
    return normalizeValueTable(globalScope.tbl);
  }
  return normalizeValueTable(inferred);
}

function parseIntegerToken(value) {
  let token = String(value == null ? '' : value).trim().replace(/_/g, '');
  if (!token || /^(x|z)$/i.test(token)) return null;
  let negative = false;
  if (token[0] === '+' || token[0] === '-') {
    negative = token[0] === '-';
    token = token.slice(1);
  }
  if (!/^(?:0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|\d+)$/.test(token)) return null;
  try {
    const parsed = BigInt(token);
    return negative ? -parsed : parsed;
  } catch (_error) {
    return null;
  }
}

function interpretBusInteger(integer, format) {
  return format.signed
    ? BigInt.asIntN(format.bitWidth, integer)
    : BigInt.asUintN(format.bitWidth, integer);
}

// Call only for safe integers and widths 1..32. Bitwise shifts preserve
// exactly the same low bits as BigInt.asIntN / asUintN in that range.
function interpretLowBits(value, width, signed) {
  const shift = 32 - width;
  return signed ? (value << shift) >> shift : (value << shift) >>> shift;
}

function formatBusValue(value, candidate) {
  const text = String(value == null ? '' : value).trim();
  if (!text || /^(x|z)$/i.test(text)) return text.toLowerCase();
  const integer = parseIntegerToken(text);
  if (integer == null) return text;
  const format = normalizeBusFormat(candidate);
  const interpreted = interpretBusInteger(integer, format);
  const negative = interpreted < 0n;
  const magnitude = negative ? -interpreted : interpreted;
  let digits = magnitude.toString(format.radix);
  if (format.radix === 16) digits = digits.toUpperCase();
  if (!negative && format.radix !== 10 && format.bitWidth <= 1024) {
    const groupSize = format.radix === 2 ? 1 : (format.radix === 8 ? 3 : 4);
    digits = digits.padStart(Math.ceil(format.bitWidth / groupSize), '0');
  }
  const prefix = format.radix === 2
    ? '0b'
    : (format.radix === 8 ? '0o' : (format.radix === 16 ? '0x' : ''));
  return (negative ? '-' : '') + prefix + digits;
}

function mappedValueTableEntry(value, valueTable) {
  if (!valueTable || typeof valueTable !== 'object') return { found: false, value: '' };
  const rawValue = String(value == null ? '' : value).trim();
  const key = global.VisualWaveDromScopeCompareCore.valueTableKey(valueTable, rawValue);
  if (key != null) return { found: true, value: String(valueTable[key]) };
  return { found: false, value: '' };
}

function formatMappedBusValue(value, candidate, valueTable) {
  const formatted = formatBusValue(value, candidate);
  const mapped = mappedValueTableEntry(value, valueTable);
  return mapped.found ? formatted + ':' + mapped.value : formatted;
}

function floatFromBits(rawValue, bitWidth) {
  const width = bitWidth <= 32 ? 32 : 64;
  const buffer = new ArrayBuffer(width / 8);
  const view = new DataView(buffer);
  if (width === 32) {
    view.setUint32(0, Number(BigInt.asUintN(32, rawValue)), false);
    return view.getFloat32(0, false);
  }
  view.setBigUint64(0, BigInt.asUintN(64, rawValue), false);
  return view.getFloat64(0, false);
}

function parseAnalogValue(value, analogFormat) {
  const format = normalizeAnalogFormat(analogFormat);
  return parseAnalogValueNormalized(value, format);
}

function parseAnalogValueNormalized(value, format) {
  if (format.type !== 'float' && typeof value === 'string' && /^[+-]?\d{1,15}$/.test(value)) {
    value = Number(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return Number.NaN;
    if (format.type === 'float') return value;
    if (format.bitWidth <= 32 && Number.isSafeInteger(value)) {
      const signed = format.type === 'signed' || format.type === 'sfixed';
      const raw = interpretLowBits(value, format.bitWidth, signed);
      return format.type === 'ufixed' || format.type === 'sfixed'
        ? raw / 2 ** format.fractionalBits : raw;
    }
  }
  const token = String(value == null ? '' : value).trim().replace(/_/g, '');
  if (!token || /^(x|z)$/i.test(token)) return Number.NaN;
  if (format.type === 'float') {
    if (/^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(token)) {
      const numeric = Number(token);
      return Number.isFinite(numeric) ? numeric : Number.NaN;
    }
    const bits = parseIntegerToken(token);
    return bits == null ? Number.NaN : floatFromBits(bits, format.bitWidth);
  }
  const integer = parseIntegerToken(token);
  if (integer == null) return Number.NaN;
  const raw = format.type === 'signed' || format.type === 'sfixed'
    ? BigInt.asIntN(format.bitWidth, integer)
    : BigInt.asUintN(format.bitWidth, integer);
  const numeric = Number(raw);
  if (!Number.isFinite(numeric)) return Number.NaN;
  return format.type === 'ufixed' || format.type === 'sfixed'
    ? numeric / Math.pow(2, format.fractionalBits)
    : numeric;
}

function conditionSeparatorLength(expression, index, separator) {
  if (separator === ',') return /[,，]/.test(expression[index]) ? 1 : 0;
  const symbol = separator === 'or' ? '||' : '&&';
  const pair = expression.slice(index, index + 2);
  if (pair === symbol || pair === (separator === 'or' ? '｜｜' : '＆＆')) return 2;

  const word = separator.toLowerCase();
  if (expression.slice(index, index + word.length).toLowerCase() !== word) return 0;
  const previous = index > 0 ? expression[index - 1] : '';
  const next = expression[index + word.length] || '';
  const isIdentifierCharacter = (character) => /[A-Za-z0-9_]/.test(character);
  return !isIdentifierCharacter(previous) && !isIdentifierCharacter(next)
    ? word.length
    : 0;
}

function splitConditionParts(expression, separator) {
  const parts = [];
  let start = 0;
  let quote = '';
  let escaped = false;
  for (let index = 0; index < expression.length; index += 1) {
    const character = expression[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = '';
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    const separatorLength = conditionSeparatorLength(expression, index, separator);
    if (separatorLength > 0) {
      parts.push(expression.slice(start, index));
      start = index + separatorLength;
      index += separatorLength - 1;
    }
  }
  if (quote) throw new Error('条件中的引号没有闭合');
  parts.push(expression.slice(start));
  return parts;
}

function conditionLiteral(rawValue, mode) {
  const raw = String(rawValue == null ? '' : rawValue).trim();
  if (!raw) throw new Error('条件比较值不能为空');
  const first = raw[0];
  const last = raw[raw.length - 1];
  const quoted = raw.length >= 2
    && (first === '"' || first === "'")
    && last === first;
  let text = quoted
    ? raw.slice(1, -1).replace(/\\(['"\\])/g, '$1')
    : raw;
  // IMEs and copied labels may use full-width digits or a mathematical minus.
  // Keep quoted values and nonnumeric signal labels byte-for-byte literal.
  if (!quoted && /[\u2212\uff01-\uff5e]/.test(text)) {
    const ascii = text.replace(/\u2212/g, '-').replace(/[\uff01-\uff5e]/g,
      ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
    if (global.VisualWaveDromScopeCompareCore?.numericParts(ascii)) text = ascii;
  }
  return {
    text,
    quoted,
    number: mode === 'bus' ? busNumber(text) : finiteNumber(text)
  };
}

// Keep the usual six decimal places, but preserve significant digits on
// small signals and avoid multiplying large readings beyond safe precision.
function analogReadout(value) {
  const magnitude = Math.abs(value);
  if (magnitude === 0 || magnitude >= 1e9) return value;
  return magnitude < 0.1 ? Number(value.toPrecision(6)) : Math.round(value * 1e6) / 1e6;
}

function matchesAnalogReadout(value, target) {
  if (value === target) return true;
  // Most samples in a long trace are not close enough to need formatting.
  return target !== 0 && Math.abs(value - target) <= Math.abs(target) * 0.000006
    && analogReadout(value) === target;
}

const busIntegerLiteral = /^[+-]?(?:\d+|0x[\da-f]+|0b[01]+|0o[0-7]+)$/i;
const CONDITION_LENGTH_LIMIT = 256;

function compileConditionAtom(rawAtom, mode, busFormat, multiWave) {
  const atom = String(rawAtom || '').trim().replace(/^(?:value\s*)?[<>!=＜＞！＝≥≤≠]+/i,
    op => op.normalize('NFKC').replace('≥', '>=').replace('≤', '<=').replace('≠', '!='));
  if (!atom) throw new Error('条件中存在空表达式');
  if (/[()]/.test(atom)) throw new Error('条件暂不支持括号');
  const match = atom.match(/^(?:value\s*)?(==|!=|>=|<=|>|<|=)?\s*(.+)$/i);
  if (!match) throw new Error('无法解析条件：' + atom);
  const operator = match[1] === '=' || !match[1] ? '==' : match[1];
  const expected = conditionLiteral(match[2], mode);
  const numericOperator = /^(>|>=|<|<=)$/.test(operator);
  const exact = mode === 'bus' && (numericOperator || !expected.quoted)
    ? global.VisualWaveDromScopeCompareCore?.numericParts(expected.text.trim()) : null;
  const simpleNumber = exact && Number.isFinite(expected.number)
    && global.VisualWaveDromScopeCompareCore.compareNumbers(
      global.VisualWaveDromScopeCompareCore.numericParts(String(expected.number)), exact) === 0;
  const limit = busFormat && 2 ** (busFormat.bitWidth - Number(busFormat.signed));
  const minimum = busFormat?.signed ? -limit : 0;
  if ((mode === 'analog' || numericOperator) && expected.number == null && !exact) {
    throw new Error('数值条件需要有效数字：' + atom);
  }
  if (mode === 'digital' && !/^[01xzhHlL]$/.test(expected.text)) {
    throw new Error('数字信号条件支持 0、1、x、z、h、l');
  }
  function testConditionAtom(actualValue) {
    if (exact) {
      // A numeric query uses the displayed bus value, before the optional :label.
      // Only decode big integers when a sample needs wrapping or exact comparison.
      let value = actualValue;
      let inlineLabel = false;
      if (typeof value === 'string') {
        const colon = value.indexOf(':');
        // formatBusValue leaves a literal "255:ready" unchanged, unlike a
        // numeric 255 whose table label is appended after bit-width conversion.
        if (colon > 0) {
          inlineLabel = true;
          value = value.slice(0, colon).trim();
        }
        if (/^[+-]?\d{1,15}$/.test(value)) value = Number(value);
      }
      const safe = Number.isSafeInteger(value);
      // Packed-array tooltips contain raw values, without a display width.
      const inRange = !busFormat || (safe && value >= minimum && value < limit);
      let order;
      if (simpleNumber && Number.isFinite(value) && !Number.isInteger(value)) {
        order = value - expected.number;
      } else if (simpleNumber && safe && (inRange || inlineLabel || busFormat.bitWidth <= 32)) {
        if (!inRange && !inlineLabel) value = interpretLowBits(value, busFormat.bitWidth, busFormat.signed);
        order = value - expected.number;
      } else {
        if (!inRange && !inlineLabel) {
          const integer = parseIntegerToken(value);
          if (integer != null) value = interpretBusInteger(integer, busFormat);
        }
        const actual = global.VisualWaveDromScopeCompareCore.numericParts(String(value).trim());
        if (!actual) return operator === '!=';
        order = global.VisualWaveDromScopeCompareCore.compareNumbers(actual, exact);
      }
      if (operator === '>') return order > 0;
      if (operator === '>=') return order >= 0;
      if (operator === '<') return order < 0;
      if (operator === '<=') return order <= 0;
      return operator === '!=' ? order !== 0 : order === 0;
    }
    if (numericOperator || mode === 'analog') {
      const actual = mode === 'bus' ? busNumber(actualValue) : finiteNumber(actualValue);
      if (actual == null) return false;
      if (operator === '>') return actual > expected.number;
      if (operator === '>=') return actual >= expected.number;
      if (operator === '<') return actual < expected.number;
      if (operator === '<=') return actual <= expected.number;
      // Overlays show the full scaled value, allowing only multiplication noise.
      const equal = multiWave
        ? Math.abs(actual - expected.number) <= Math.abs(expected.number) * Number.EPSILON
        : matchesAnalogReadout(actual, expected.number);
      return operator === '!=' ? !equal : equal;
    }
    let actual = String(actualValue == null ? '' : actualValue);
    let target = expected.text;
    if (mode === 'digital') {
      actual = normalizedDigitalState(actual, 'x');
      target = normalizedDigitalState(target, '');
    } else if (!expected.quoted) {
      const actualNumber = mode === 'bus' ? busNumber(actual) : finiteNumber(actual);
      if (actualNumber != null && expected.number != null) {
        const equal = actualNumber === expected.number;
        return operator === '!=' ? !equal : equal;
      }
    }
    const equal = actual === target;
    return operator === '!=' ? !equal : equal;
  }
  // A numeric lookup includes the first value. Logical predicates still
  // require an actual transition from false to true.
  testConditionAtom.matchFirst = operator === '==' && !expected.quoted
    && (expected.number != null || !!exact);
  if (testConditionAtom.matchFirst && simpleNumber && !busFormat) {
    testConditionAtom.rawNumber = expected.number;
  }
  return testConditionAtom;
}

// A pasted bus readout is one value, even when its table label contains
// separators. Match the displayed number first, then disambiguate aliases.
function busReadoutCondition(source, busFormat, row, array) {
  const colon = source.indexOf(':');
  if (colon < 0 && source.length <= CONDITION_LENGTH_LIMIT) return null;
  if (colon >= 0 && source.length - colon - 1 > CONDITION_LENGTH_LIMIT) return null;
  const number = colon < 0 ? source : source.slice(0, colon);
  // A 65536-bit signed binary value can also include '-' and '0b'.
  if (number.length > 65539 || (number.length > CONDITION_LENGTH_LIMIT && !busIntegerLiteral.test(number))
      || !global.VisualWaveDromScopeCompareCore.numericParts(number)) return null;
  const matchesNumber = compileConditionAtom(number, 'bus', busFormat);
  if (colon < 0) return matchesNumber;
  const label = source.slice(colon + 1);
  const table = row.valueTable;
  const matches = value => {
    if (!matchesNumber(value)) return false;
    const separator = typeof value === 'string' ? value.indexOf(':') : -1;
    if (separator > 0) return value.slice(separator + 1).trimEnd() === label;
    const mapped = mappedValueTableEntry(value, table);
    return mapped.found && mapped.value.trimEnd() === label;
  };
  if (/[，,()'"&|＆｜]|\b(?:and|or)\b/i.test(label)) {
    // Imported value lists and sparse runs can contain literal labels without
    // a table. Only consume separators if this readout exists on this signal.
    const cache = row.conditionTransitionCache || (row.conditionTransitionCache = new Map());
    const key = 'readout\0' + [busFormat?.bitWidth, busFormat?.signed, source].join(':');
    if (!cache.has(key)) {
      // Apply the display width to real samples, not to table keys: "255.0"
      // can label an 8-bit 255, which reads back as -1 on a signed bus.
      let first = null;
      for (const signal of array?.members || [row]) {
        const series = conditionSeries(signal, 'bus', null, !!array);
        for (let i = 0; i < series.count; i++) {
          if (!matches(series.valueAt(i))) continue;
          first = series.columnAt(i);
          break;
        }
        if (first != null) break;
      }
      if (cache.size >= 16) cache.delete(cache.keys().next().value);
      cache.set(key, first);
    }
    if (cache.get(key) == null) return null;
    if (!array) matches.firstColumn = cache.get(key);
  }
  return matches;
}

function compileCondition(expression, mode, busFormat, row, array) {
  const source = String(expression == null ? '' : expression).trim();
  if (!source) throw new Error('条件不能为空');
  if (mode === 'bus') {
    const matches = busReadoutCondition(source, busFormat, row, array);
    if (matches) return Object.assign(value => matches(value), {
      matchFirst: true, sequence: [matches], firstColumn: matches.firstColumn
    });
  }
  if (source.length > CONDITION_LENGTH_LIMIT) throw new Error('条件长度不能超过 ' + CONDITION_LENGTH_LIMIT + ' 个字符');
  const sequenceParts = splitConditionParts(source, ',');
  if (sequenceParts.length > 16) throw new Error('连续条件不能超过 16 个采样点');
  let atomCount = 0;
  let groupCount = 0;
  const sequence = sequenceParts.map((sequencePart) => {
    const orParts = splitConditionParts(sequencePart, 'or');
    groupCount += orParts.length;
    if (groupCount > 32) throw new Error('条件组合数量过多');
    const groups = orParts.map((orPart) => {
      const andParts = splitConditionParts(orPart, 'and');
      atomCount += andParts.length;
      if (atomCount > 64) throw new Error('条件组合数量过多');
      return andParts.map((atom) => compileConditionAtom(atom, mode, busFormat, !!row.multiWave));
    });
    if (groups.length === 1 && groups[0].length === 1) return groups[0][0];
    return function testSequenceItem(value) {
      return groups.some((group) => group.every((test) => test(value)));
    };
  });
  const testCondition = value => sequence[0](value);
  testCondition.matchFirst = sequence[0].matchFirst;
  testCondition.sequence = sequence;
  return testCondition;
}

function stateKind(character) {
  if (/[2-9=]/.test(character)) return 'bus';
  return 'digital';
}

function normalizedDigitalState(character, previous) {
  const value = String(character == null ? '' : character).toLowerCase();
  if (value === '1' || value === 'h') return '1';
  if (value === '0' || value === 'l') return '0';
  if (value === 'z') return 'z';
  if (value === 'x') return 'x';
  return previous || 'x';
}

function pushSegment(segments, segment) {
  if (!(segment.end > segment.start)) return;
  const last = segments[segments.length - 1];
  if (last
      && Math.abs(last.end - segment.start) < 1e-9
      && last.kind === segment.kind
      && last.value === segment.value
      && last.state === segment.state) {
    last.end = segment.end;
    return;
  }
  segments.push(segment);
}

// All consumers see the same half-open runs. Large digital lanes keep a
// single boundary array, shared with the edge navigator, and one byte per run.
const digitalStates = '01xz';
class DigitalRuns {
  constructor(starts, codes, end) {
    this.length = codes.length;
    this.codes = new Uint8Array(codes);
    starts.push(end);
    // Float32 represents half cycles exactly only up to 2^23 cycles.
    this.starts = end <= 0x800000 ? new Float32Array(starts) : new Float64Array(starts);
  }

  indexAt(column) {
    let low = 0, high = this.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.starts[mid + 1] <= column) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  at(index) {
    if (index < 0) index += this.length;
    if (index < 0 || index >= this.length) return undefined;
    const state = digitalStates[this.codes[index]];
    return { start: this.starts[index], end: this.starts[index + 1], kind: 'digital', state, value: state };
  }

  *[Symbol.iterator]() {
    for (let i = 0; i < this.length; i++) yield this.at(i);
  }
}

function pushClockRange(ranges, column, symbol) {
  const last = ranges[ranges.length - 1];
  if (last && last.end === column && last.symbol === symbol) {
    last.end = column + 1;
    return;
  }
  const offset = last ? last.offset + (last.end - last.start) : 0;
  ranges.push({ start: column, end: column + 1, symbol, offset });
}

function busLabelText(value) {
  if (value == null) return '';
  if (!Array.isArray(value)) return String(value);
  const attrs = value[1];
  const start = value[0] !== 'tspan' ? 0
    : attrs && typeof attrs === 'object' && !Array.isArray(attrs) ? 2 : 1;
  return value.slice(start).map(busLabelText).join('');
}

function parseWaveSegments(signal, valueSegments, timing) {
  const wave = String(signal.wave || '');
  const labels = Array.isArray(signal.data) ? signal.data.map(busLabelText)
    : typeof signal.data === 'string' ? signal.data.match(/\S+/g) || [] : [];
  // A sampled source replaces the WaveDrom geometry, but still uses its
  // label table and original extent.
  if (valueSegments) {
    return { wave, ...valueSegments, clockRanges: [], gaps: [], valueTable: inferredValueTable(labels) };
  }
  const compact = wave.length >= 1024 && !/[2-9=]/.test(wave);
  const segments = [];
  const transitions = [];
  const clockRanges = [];
  const gaps = [];
  let dataIndex = 0;
  let current = { kind: 'digital', state: 'x', value: 'x' };
  let clockMode = '';

  let skipInitial = false;
  function append(start, end, next, continuation) {
    if (compact) {
      if (!segments.length) skipInitial = !!continuation;
      if (!segments.length || current.state !== next.state) {
        segments.push(digitalStates.indexOf(next.state));
        transitions.push(start);
      }
      current = next;
      return;
    }
    const changed = current.kind !== next.kind
      || current.state !== next.state
      || current.value !== next.value;
    if ((!segments.length && !continuation) || (segments.length && changed)) {
      transitions.push(start);
    }
    current = next;
    pushSegment(segments, {
      start,
      end,
      kind: next.kind,
      state: next.state,
      value: next.value
    });
  }

  function emit(start, end, next, continuation) {
    if (timing) {
      start = start * timing.period - timing.phase;
      end = end * timing.period - timing.phase;
      // Clipped symbols still set the state for a leading continuation.
      if (end <= 0) { current = next; return; }
      if (start < 0) { start = 0; continuation = true; }
    }
    append(start, end, next, continuation);
  }

  function emitClock(column, symbol) {
    const positive = symbol === 'p' || symbol === 'P';
    emit(column, column + 0.5, positive ? high : low);
    emit(column + 0.5, column + 1, positive ? low : high);
    pushClockRange(clockRanges, column, symbol);
  }

  const high = { kind: 'digital', state: '1', value: '1' };
  const low = { kind: 'digital', state: '0', value: '0' };
  if (timing?.phase < 0) append(0, -timing.phase, current, true);
  for (let column = 0; column < wave.length; column += 1) {
    const character = wave[column];
    const lower = character.toLowerCase();
    if (character === '|') {
      const center = timing ? (column + 0.5) * timing.period - timing.phase : column + 0.5;
      if (center >= 0) gaps.push(center);
    }
    if ((character === '.' || character === '|') && clockMode) {
      emitClock(column, clockMode);
      continue;
    }
    if (character === '.' || character === ' ' || character === '|') {
      emit(column, column + 1, current, true);
      continue;
    }
    if (lower === 'p' || lower === 'n') {
      clockMode = character;
      emitClock(column, character);
      continue;
    }
    clockMode = '';
    if (stateKind(character) === 'bus') {
      const label = labels[dataIndex] == null ? character : labels[dataIndex];
      dataIndex += 1;
      emit(column, column + 1, { kind: 'bus', state: 'bus', value: label });
      continue;
    }
    const state = normalizedDigitalState(character, current.state);
    emit(column, column + 1, { kind: 'digital', state, value: state });
  }

  if (timing) {
    for (const range of clockRanges) {
      range.start = range.start * timing.period - timing.phase;
      range.end = range.end * timing.period - timing.phase;
      range.period = timing.period;
    }
  }
  const runs = compact && segments.length ? new DigitalRuns(transitions, segments, timing?.end ?? wave.length) : null;
  if (!segments.length) {
    segments.push({ start: 0, end: 1, kind: 'digital', state: 'x', value: 'x' });
  }
  return {
    wave,
    segments: runs || segments,
    transitions: runs ? runs.starts.subarray(skipInitial ? 1 : 0, runs.length) : transitions,
    clockRanges,
    gaps,
    valueTable: inferredValueTable(labels)
  };
}

function scopeValueDisplay(value) {
  const text = String(value == null || value === '' ? 'x' : value);
  const state = normalizedDigitalState(text, 'x');
  if (/^(0|1|x|z)$/i.test(text)) {
    return { kind: 'digital', state, value: state };
  }
  return { kind: 'bus', state: 'bus', value: text };
}

function segmentsFromScopeValues(values, sampleStep) {
  const step = normalizeSampleStep(sampleStep, 1);
  const segments = [];
  const transitions = [];
  (Array.isArray(values) ? values : []).forEach((value, index) => {
    const display = scopeValueDisplay(value);
    const start = index * step;
    const end = start + step;
    const previous = segments[segments.length - 1];
    if (previous && previous.kind === display.kind
        && previous.state === display.state && previous.value === display.value
        && Math.abs(previous.end - start) < 1e-9) {
      previous.end = end;
      return;
    }
    transitions.push(start);
    segments.push({
      start,
      end,
      kind: display.kind,
      state: display.state,
      value: display.value
    });
  });
  if (!segments.length) {
    segments.push({ start: 0, end: 1, kind: 'digital', state: 'x', value: 'x' });
  }
  return { segments, transitions };
}

// Imported points are normalized in getScopeChangePoints; derived points
// already come from the same normalizer or the formula compressor.
function segmentsFromChangePoints(changePoints) {
  const step = normalizeSampleStep(changePoints.sampleStep, 0.5);
  const segments = [];
  const transitions = [];
  if (changePoints.indices[0] > 0) {
    segments.push({ start: 0, end: changePoints.indices[0] * step, kind: 'digital', state: 'x', value: 'x' });
  }
  for (let point = 0; point < changePoints.indices.length; point += 1) {
    const start = changePoints.indices[point] * step;
    const endIndex = point + 1 < changePoints.indices.length
      ? changePoints.indices[point + 1]
      : changePoints.totalSamples;
    const end = Math.max(start + step, endIndex * step);
    const display = scopeValueDisplay(changePoints.values[point]);
    transitions.push(start);
    pushSegment(segments, {
      start,
      end,
      kind: display.kind,
      state: display.state,
      value: display.value
    });
  }
  if (!segments.length) {
    segments.push({ start: 0, end: 1, kind: 'digital', state: 'x', value: 'x' });
  }
  return { segments, transitions };
}

function numericSamplesFromChangePoints(changePoints, format) {
  const length = Math.max(0, Math.floor(Number(changePoints.totalSamples) || 0));
  if (!length) return null;
  const samples = new Float64Array(length);
  samples.fill(Number.NaN);
  for (let point = 0; point < changePoints.indices.length; point += 1) {
    const start = clamp(Math.floor(Number(changePoints.indices[point]) || 0), 0, length);
    const end = point + 1 < changePoints.indices.length
      ? clamp(Math.floor(Number(changePoints.indices[point + 1]) || 0), start, length)
      : length;
    samples.fill(
      parseAnalogValueNormalized(changePoints.values[point], format),
      start,
      end
    );
  }
  return samples;
}

function setFormulaOutput(row, values, changePoints, sampleStep) {
  // Bus, comparison and formula dependencies need raw values, not the current analog decoding.
  row.waveTiming = null;
  row.sampleStep = sampleStep;
  row.changePoints = changePoints || null;
  row.scopeValues = changePoints ? null : values;
  const generated = changePoints
    ? segmentsFromChangePoints(changePoints)
    : segmentsFromScopeValues(values, sampleStep);
  row.segments = generated.segments;
  row.transitions = generated.transitions;
  row.clockRanges = [];
  row.gaps = [];
  row.samples = null;
  row.exactSamples = null;
  row.analogLevels = [];
  row.range = null;
  row.analogCache = new Map();
  row.sampleTransitionCache = new Map();
  row.conditionTransitionCache = new Map();
}

// Group several samples per entry: the immutable source doubles as level 0.
const ANALOG_GROUP_SIZE = 8;
function ensureAnalogLevels(row) {
  const {samples, analogLevels: levels} = row;
  if (levels.length || !samples?.length) return;
  let level = { size: 1, mins: samples, maxs: samples };
  levels.push(level);
  while (level.mins.length > 1024) {
    const length = Math.ceil(level.mins.length / ANALOG_GROUP_SIZE);
    const mins = new Float64Array(length);
    const maxs = new Float64Array(length);
    const unknowns = new Uint8Array(length);
    for (let index = 0; index < length; index += 1) {
      let min = Infinity, max = -Infinity;
      const end = Math.min(level.mins.length, (index + 1) * ANALOG_GROUP_SIZE);
      for (let i = index * ANALOG_GROUP_SIZE; i < end; i++) {
        const low = level.mins[i];
        if (!Number.isFinite(low)) {
          unknowns[index] = 1;
          continue;
        }
        if (low < min) min = low;
        if (level.maxs[i] > max) max = level.maxs[i];
        if (level.unknowns?.[i]) unknowns[index] = 1;
      }
      mins[index] = min === Infinity ? NaN : min;
      maxs[index] = max === -Infinity ? NaN : max;
    }
    level = { size: level.size * ANALOG_GROUP_SIZE, mins, maxs, unknowns };
    levels.push(level);
  }
}

function analogRange(samples) {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < samples.length; index += 1) {
    const value = samples[index];
    if (!Number.isFinite(value)) continue;
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  return Number.isFinite(min) ? { min, max } : null;
}

const BASE_ROW_CACHE_FIELDS = [
  'mode', 'detectedMode', 'wave', 'waveTiming', 'segments', 'transitions',
  'clockRanges', 'gaps', 'samples', 'exactSamples', 'scopeValues', 'changePoints', 'sampleStep',
  'initialTransition', 'analogLevels', 'range', 'busFormat', 'valueTable',
  'analogFormat', 'rowHeight', 'unit', 'sampleTransitionCache',
  'analogCache', 'conditionTransitionCache', 'sourceVersion'
];

function cacheBaseRow(row) {
  const cached = { sourceName: row.sourceName };
  BASE_ROW_CACHE_FIELDS.forEach((field) => { cached[field] = row[field]; });
  return cached;
}

// Display order can differ from source order, including when a row is hidden.
function fallbackSignalName(rowId, displayIndex) {
  const source = /^source:(\d+)$/.exec(rowId);
  return 'signal_' + ((source ? Number(source[1]) : displayIndex) + 1);
}

function restoreCachedBaseRow(flatRow, rowIndex, configuredName, cached) {
  const rowId = flatRow.rowId || ('source:' + rowIndex);
  const restored = {
    index: rowIndex,
    rowId,
    transient: !!flatRow.transient,
    source: flatRow.source,
    path: flatRow.path,
    groups: flatRow.groups,
    sourceName: flatRow.name,
    name: configuredName || fallbackSignalName(rowId, rowIndex),
    sampleTransitionCache: new Map(),
    analogCache: new Map(),
    conditionTransitionCache: new Map()
  };
  BASE_ROW_CACHE_FIELDS.forEach((field) => { restored[field] = cached[field]; });
  return restored;
}

function baseRowColumnCount(row) {
  return Math.max(
    row.waveTiming?.end ?? row.wave.length,
    row.samples ? row.samples.length * row.sampleStep : 0,
    row.scopeValues ? row.scopeValues.length * row.sampleStep : 0,
    row.changePoints
      ? Number(row.changePoints.totalSamples || 0) * row.sampleStep
      : 0,
    1
  );
}

function formulaValuesForLength(values, halfCount) {
  if (!Array.isArray(values)) return null;
  if (values.length === halfCount) return values;
  const normalized = new Array(halfCount).fill('x');
  const limit = Math.min(values.length, halfCount);
  for (let index = 0; index < limit; index += 1) normalized[index] = values[index];
  return normalized;
}

function createFormulaReusePlan(rows, analysis, totalColumns, previousSession) {
  const halfCount = Math.max(2, Math.ceil(totalColumns) * 2);
  const rowsById = new Map(rows.map((row) => [String(row.rowId), row]));
  const previousRowsById = new Map(
    previousSession && Array.isArray(previousSession.rows)
      ? previousSession.rows.map((row) => [String(row.rowId), row])
      : []
  );
  const reuseOutputs = Object.create(null);
  const reuseKnownCounts = Object.create(null);
  const reusePreviousRows = new Map();
  const sourceCacheNames = new Set();
  const recomputeNames = new Set();

  analysis.items.forEach((item) => {
    if (!item.valid) return;
    const row = rowsById.get(String(item.id));
    if (!row) {
      recomputeNames.add(item.name);
      return;
    }
    const formulaKey = normalizedFormulaKey(item.formula);
    let cachedValues = null;
    let cachedKnownCount = 0;
    const previousRow = previousRowsById.get(String(item.id));
    if (previousRow && previousRow.name === row.name && previousRow.formula
        && previousRow.formula.valid
        && normalizedFormulaKey(previousRow.formula) === formulaKey
        && Array.isArray(previousRow.scopeValues)) {
      cachedValues = formulaValuesForLength(previousRow.scopeValues, halfCount);
      cachedKnownCount = Number(previousRow.formula.outputKnownCount);
      if (!Number.isFinite(cachedKnownCount)) {
        cachedKnownCount = formulaKnownValueCount(previousRow.scopeValues);
      }
      reusePreviousRows.set(String(item.id), previousRow);
    }

    if (!cachedValues) {
      const sourceScope = row.source && row.source.scope
        && typeof row.source.scope === 'object' ? row.source.scope : null;
      const sourceFormula = sourceScope && sourceScope.formula;
      const sourceKnownCount = formulaKnownValueCount(row.scopeValues);
      if (sourceFormula && normalizedFormulaKey(sourceFormula) === formulaKey
          && sourceKnownCount > 0) {
        cachedValues = formulaValuesForLength(row.scopeValues, halfCount);
        cachedKnownCount = sourceKnownCount;
        sourceCacheNames.add(item.name);
      }
    }

    if (cachedValues) {
      reuseOutputs[item.name] = cachedValues;
      reuseKnownCounts[item.name] = cachedKnownCount;
    } else {
      recomputeNames.add(item.name);
    }
  });

  let changed = true;
  while (changed) {
    changed = false;
    analysis.items.forEach((item) => {
      if (!item.valid || recomputeNames.has(item.name)) return;
      if (!item.dependencies.some((name) => recomputeNames.has(name))) return;
      recomputeNames.add(item.name);
      delete reuseOutputs[item.name];
      delete reuseKnownCounts[item.name];
      reusePreviousRows.delete(String(item.id));
      sourceCacheNames.delete(item.name);
      changed = true;
    });
  }

  return {
    reuseOutputs,
    reuseKnownCounts,
    reusePreviousRows,
    sourceCacheNames,
    recomputeNames
  };
}

const FORMULA_DERIVED_ROW_FIELDS = [
  'segments', 'transitions', 'clockRanges', 'gaps', 'samples',
  'scopeValues', 'changePoints', 'sampleStep', 'initialTransition', 'analogLevels', 'range',
  'sampleTransitionCache', 'analogCache', 'conditionTransitionCache'
];

function restoreFormulaDerivedRow(row, cachedRow, values) {
  FORMULA_DERIVED_ROW_FIELDS.forEach((field) => { row[field] = cachedRow[field]; });
  row.scopeValues = values;
}

// A display sort or packed array can change row.index without changing the
// source document. Resolve duplicate names in source order, also within presets.
function scopeReferenceIndex(rows) {
  const first = new Map(), overrides = new Map();
  const duplicates = [];
  const position = row => row.rowId?.startsWith('source:') ? Number(row.rowId.slice(7)) : Infinity;
  const presetOf = row => row.importPreset ?? row.source?.scope?.importPreset;
  rows.forEach(row => {
    const name = row.name;
    const prior = first.get(name);
    if (!prior || position(row) < position(prior)) {
      first.set(name, row);
      if (prior) duplicates.push(prior);
    } else duplicates.push(row);
  });
  duplicates.forEach(row => {
    const name = row.name;
    const preset = presetOf(row);
    if (!preset || preset === presetOf(first.get(name))) return;
    if (!overrides.has(preset)) overrides.set(preset, new Map());
    const owned = overrides.get(preset);
    if (!owned.has(name) || position(row) < position(owned.get(name))) owned.set(name, row);
  });
  return { first, overrides };
}

// Decide which original row owns a reference before applying any renames.
// A later, preset-owned row may intentionally keep the old name.
function scopeRenamePlan(rows) {
  const { first, overrides } = scopeReferenceIndex(rows);
  const common = new Map(), plans = new Map();
  for (const [name, row] of first) {
    if (row.nextName != null && row.nextName !== name) common.set(name, row.nextName);
  }
  for (const [preset, owned] of overrides) {
    const changes = new Map(common);
    for (const [name, row] of owned) {
      if (row.nextName != null && row.nextName !== name) changes.set(name, row.nextName);
      else changes.delete(name);
    }
    plans.set(preset, changes);
  }
  return preset => plans.get(preset) || common;
}

function scopeRowRenames(plan, state, id) {
  if (typeof plan !== 'function') return plan;
  const binding = id.startsWith('source:') && state.sourceBindings?.[Number(id.slice(7))];
  return plan(binding?.importPreset);
}

// The array engine keys input vectors by name. Qualify only ambiguous raw
// inputs in its private plan, never the user's expression or derived outputs.
function bindPresetFormulaInputs(rows, definitions, sources, analysis) {
  if (!sources.overrides.size) return definitions;
  const byId = new Map(rows.map(row => [row.rowId, row]));
  const primary = new Map(), aliases = new Map();
  let bound;
  analysis.items.forEach((item, i) => {
    if (!item.valid) return;
    const consumer = byId.get(item.id);
    const owned = sources.overrides.get(consumer.source.scope?.importPreset);
    const renames = new Map();
    for (const name of item.references) {
      if (item.dependencies.includes(name)) continue;
      const row = name === item.name ? consumer : owned?.get(name) || sources.first.get(name);
      if (!row) continue;
      // Keep the original cache key when all readers agree, even if their
      // input moved below an unrelated copy of the same name.
      if (!primary.has(name)) primary.set(name, row);
      if (primary.get(name) === row) continue;
      if (!aliases.has(row)) {
        // Moving a group must not change unchanged formulas' cache keys.
        let key = '__vwd_input_' + name;
        while (sources.first.has(key) || analysis.items.some(entry => entry.error.includes(key))) key += '_';
        aliases.set(row, key);
        sources.first.set(key, row);
      }
      renames.set(name, aliases.get(row));
    }
    if (!renames.size) return;
    bound ||= definitions.slice();
    bound[i] = { ...definitions[i], formula: FormulaEngine.renameFormulaReferences(item.formula, renames) };
  });
  for (const [name, row] of primary) sources.first.set(name, row);
  return bound || definitions;
}

function configureMultiWaveRows(rows, transient, totalColumns) {
  const definitions = new Map();
  rows.forEach((row) => {
    const sourceScope = row.source && row.source.scope
      && typeof row.source.scope === 'object' ? row.source.scope : null;
    const raw = transient.multiWaves && own(transient.multiWaves, row.rowId)
      ? transient.multiWaves[row.rowId]
      : (sourceScope && sourceScope.multiWave);
    if (raw == null) return;
    const rawScales = own(transient.multiWaveScales, row.rowId)
      ? transient.multiWaveScales[row.rowId] : sourceScope?.multiWaveScales;
    definitions.set(String(row.rowId), {
      signals: normalizeMultiWaveDefinition(raw), scales: normalizeMultiWaveScales(rawScales)
    });
  });
  if (!definitions.size) return;

  const { first, overrides } = scopeReferenceIndex(rows.filter(row => !definitions.has(String(row.rowId))));

  rows.forEach((row) => {
    const definition = definitions.get(String(row.rowId));
    if (!definition) return;
    const { signals, scales } = definition;
    const owned = overrides.get(row.source?.scope?.importPreset);
    const sources = [];
    let sampleStep = 1;
    let sampleCount = 0;
    const units = new Set();
    signals.forEach((name) => {
      const sourceRow = owned?.get(name) ?? first.get(name);
      const scale = own(scales, name) ? scales[name] : 1;
      if (!sourceRow) {
        sources.push({ name, rowId: '', rowIndex: -1, scale });
        return;
      }
      sources.push({
        name: sourceRow.name,
        rowId: String(sourceRow.rowId),
        rowIndex: sourceRow.index,
        scale
      });
    });
    row.multiWave = { signals: signals.slice(), sources, scales };
    const series = multiWaveAnalogSeries({ rows, transient, rawTotalColumns: totalColumns }, row);
    for (const { sourceRow, analog } of series) {
      sampleStep = Math.min(sampleStep, rowSampleStep(analog));
      sampleCount = Math.max(sampleCount, analog.samples?.length || 0);
      if (sourceRow.unit) units.add(String(sourceRow.unit));
    }
    row.mode = 'analog';
    row.detectedMode = 'analog';
    row.sampleStep = sampleStep;
    row.multiWaveSampleCount = sampleCount;
    row.range = multiWaveRange(series);
    row.analogFormat = normalizeAnalogFormat(row.analogFormat, 'float');
    row.rowHeight = Math.max(
      DEFAULT_MULTI_WAVE_ROW_HEIGHT,
      normalizeRowHeight(row.rowHeight)
    );
    row.unit = units.size === 1 ? Array.from(units)[0] : '';
  });
}

// source:N is local to one revision. Keep only the fields needed to match rows
// and invalidate overrides, never a second copy of the sampled data.
function scopeSourceBindings(signals) {
  return signals.map(signal => {
    const scope = signal.scope;
    const entry = { name: String(signal.name ?? '') };
    if (typeof scope?.importPreset === 'string' && scope.importPreset) entry.importPreset = scope.importPreset;
    if (scope?.formula) entry.formula = JSON.stringify(scope.formula);
    if (scope?.multiWave) entry.multi = JSON.stringify([scope.multiWave, scope.multiWaveScales]);
    if (scope?.commDly || scope?.dly) entry.delay = [scope.commDly || 0, scope.dly || 0].join(':');
    return entry;
  });
}

function matchScopeSourceRows(previous, bindings) {
  // A copied row can keep the imported name but not its preset. Reserve exact
  // matches first so retiring the original cannot transfer its draft to the copy.
  const positions = new Map();
  function enqueue(map, name, index) {
    if (!map.has(name)) map.set(name, { indices: [], next: 0 });
    map.get(name).indices.push(index);
  }
  bindings.forEach(({ name, importPreset }, index) => {
    if (!positions.has(importPreset)) positions.set(importPreset, new Map());
    enqueue(positions.get(importPreset), name, index);
  });
  const replacements = new Map();
  const pending = new Map();
  (previous || []).forEach((old, index) => {
    const queue = positions.get(old?.importPreset)?.get(old?.name);
    const next = queue && queue.indices[queue.next++];
    if (next != null) replacements.set(index, next);
    else enqueue(pending, old?.name, index);
  });
  // A different preset can intentionally overwrite a signal. Preserve the
  // original name-order fallback for those rows and older untagged sessions.
  if (pending.size && replacements.size < bindings.length) {
    const claimed = new Set(replacements.values());
    bindings.forEach(({ name }, next) => {
      if (claimed.has(next)) return;
      const queue = pending.get(name);
      const index = queue && queue.indices[queue.next++];
      if (index != null) replacements.set(index, next);
    });
  }
  return replacements;
}

function bindScopeSourceRows(state, signals) {
  bindScopeRows(state, scopeSourceBindings(signals));
}

function bindScopeRows(state, bindings) {
  const previous = state.sourceBindings;
  state.sourceBindings = bindings;
  if (!Array.isArray(previous) || (previous.length === bindings.length && bindings.every((row, i) =>
    row.name === previous[i]?.name && row.importPreset === previous[i].importPreset && row.formula === previous[i].formula &&
    row.multi === previous[i].multi && row.delay === previous[i].delay))) return;

  const replacements = new Map();
  const invalid = new Map();
  matchScopeSourceRows(previous, bindings).forEach((next, index) => {
    const old = previous[index];
    const id = 'source:' + index;
    replacements.set(id, 'source:' + next);
    const current = bindings[next];
    if (old.formula !== current.formula || old.multi !== current.multi || old.delay !== current.delay) {
      invalid.set(id, {
        formulas: old.formula !== current.formula || old.multi !== current.multi,
        multiWaves: old.multi !== current.multi || old.formula !== current.formula,
        multiWaveHidden: old.multi !== current.multi,
        multiWaveScales: old.multi !== current.multi,
        delays: old.delay !== current.delay
      });
    }
  });
  reindexScopeRows(state, replacements, invalid);
}

function reindexScopeRows(state, replacements, invalid = new Map()) {
  const moved = id => String(id).startsWith('source:') ? replacements.get(id) : id;
  for (const key of ['formulas', 'multiWaves', 'multiWaveScales', 'multiWaveHidden', 'signalNames', 'delays']) {
    const updated = {};
    for (const [id, value] of Object.entries(state[key] || {})) {
      const next = moved(id);
      if (next && !invalid.get(id)?.[key]) updated[next] = value;
    }
    state[key] = updated;
  }
  for (const key of ['rowOrder', 'hiddenRows']) {
    state[key] = Array.isArray(state[key]) ? state[key].map(moved).filter(Boolean) : [];
  }
}

// The main window resolves expressions from a normally parsed copy. Retain
// numeric labels even when a sibling expression in the same row was resolved.
function mergeParameterLabels(original, resolved) {
  if (Array.isArray(original) && Array.isArray(resolved)) {
    return resolved.map((item, index) => mergeParameterLabels(original[index], item));
  }
  return typeof resolved === 'number' && typeof original === 'string' ? original : resolved;
}

async function createSession(content, transientState, previousSession, parameterData) {
  const originalContent = String(content || '{}');
  const reusableSession = previousSession
    && previousSession.originalContent === originalContent ? previousSession : null;
  const { source, exactNumbers } = reusableSession || scopeInput(originalContent);
  if (reusableSession) parameterData = reusableSession.parameterData;
  const previousBaseRows = reusableSession && reusableSession.baseRowsById instanceof Map
    ? reusableSession.baseRowsById
    : new Map();
  const transient = transientState && typeof transientState === 'object' ? { ...transientState } : {};
  const flat = flattenSignals(source.signal, []);
  if (!reusableSession && transient.sourceBindings) {
    bindScopeSourceRows(transient, flat.map(row => row.source));
  }
  flat.forEach((row, sourceIndex) => {
    row.rowId = 'source:' + sourceIndex;
    row.sourceIndex = sourceIndex;
    // Keep the session source editable. Only the sampled row and its formula cache
    // key should see the resolved labels, including after a transient row reorder.
    if (parameterData && own(parameterData, sourceIndex)) {
      row.source = { ...row.source, data: exactNumbers
        ? mergeParameterLabels(row.source.data, parameterData[sourceIndex])
        : parameterData[sourceIndex] };
    }
  });
  (Array.isArray(transient.extraSignals) ? transient.extraSignals : []).forEach((extra, index) => {
    if (!extra || typeof extra !== 'object') return;
    const id = String(extra.id || ('extra-' + index));
    const rowId = id.indexOf('extra:') === 0 ? id : ('extra:' + id);
    const multiWave = transient.multiWaves && own(transient.multiWaves, rowId)
      ? normalizeMultiWaveDefinition(transient.multiWaves[rowId])
      : [];
    const scope = { numericType: 'float', bitWidth: 32, fractionalBits: 0 };
    if (multiWave.length || (transient.multiWaves && own(transient.multiWaves, rowId))) {
      scope.mode = 'analog';
      scope.multiWave = multiWave;
      scope.rowHeight = DEFAULT_MULTI_WAVE_ROW_HEIGHT;
    }
    flat.push({
      source: {
        name: String(extra.name || ''),
        wave: '',
        scope
      },
      path: null,
      groups: [],
      name: String(extra.name || ''),
      transient: true,
      rowId,
      sourceIndex: -1
    });
  });
  const hiddenRows = new Set((Array.isArray(transient.hiddenRows) ? transient.hiddenRows : [])
    .map((rowId) => String(rowId || '')).filter(Boolean));
  const flatById = new Map(flat.map((row) => [String(row.rowId), row]));
  const orderedFlat = [];
  const appended = new Set();
  (Array.isArray(transient.rowOrder) ? transient.rowOrder : []).forEach((candidate) => {
    const rowId = String(candidate || '');
    const row = flatById.get(rowId);
    if (!row || hiddenRows.has(rowId) || appended.has(rowId)) return;
    orderedFlat.push(row);
    appended.add(rowId);
  });
  flat.forEach((row) => {
    const rowId = String(row.rowId);
    if (hiddenRows.has(rowId) || appended.has(rowId)) return;
    orderedFlat.push(row);
    appended.add(rowId);
  });
  let totalColumns = 1;
  // Identical unlabeled clocks can have millions of half-cycle segments.
  // Only share read-only geometry within this load, not row settings or samples.
  const waveGeometry = new Map();
  const rows = orderedFlat.map((row, rowIndex) => {
    const rowId = row.rowId || ('source:' + rowIndex);
    const sourceIndex = Number.isInteger(row.sourceIndex) ? row.sourceIndex : rowIndex;
    const configuredName = transient.signalNames && own(transient.signalNames, rowId)
      ? String(transient.signalNames[rowId] == null ? '' : transient.signalNames[rowId])
      : row.name;
    const cachedBase = previousBaseRows.get(String(rowId));
    if (cachedBase && cachedBase.sourceName === row.name) {
      const restored = restoreCachedBaseRow(row, rowIndex, configuredName, cachedBase);
      totalColumns = Math.max(totalColumns, baseRowColumnCount(restored));
      return restored;
    }
    const scopeValues = getScopeValues(source, row, sourceIndex);
    const changePoints = getScopeChangePoints(source, row, sourceIndex);
    const localScope = row.source.scope && typeof row.source.scope === 'object'
      ? row.source.scope
      : null;
    const globalScope = getScopeSignalConfig(source, row, sourceIndex);
    const sampleStep = normalizeSampleStep(
      changePoints?.sampleStep ?? localScope?.sampleStep ?? row.source.sampleStep ?? globalScope?.sampleStep,
      1
    );
    const sampleData = getAnalogSamples(source, row, sourceIndex, !!(row.source.wave || scopeValues || changePoints));
    const timing = !scopeValues && !changePoints && !sampleData
      ? FormulaEngine?.nativeWaveTiming?.(row.source) : null;
    let parsedWave;
    if (scopeValues || changePoints) {
      const valueSegments = changePoints
        ? segmentsFromChangePoints(changePoints)
        : segmentsFromScopeValues(scopeValues, sampleStep);
      parsedWave = parseWaveSegments(row.source, valueSegments);
    } else if (row.source.data?.length) {
      parsedWave = parseWaveSegments(row.source, null, timing);
    } else {
      const wave = String(row.source.wave || '');
      const geometryKey = timing ? timing.period + ':' + timing.phase + ':' + wave : wave;
      parsedWave = waveGeometry.get(geometryKey);
      if (!parsedWave) {
        parsedWave = parseWaveSegments(row.source, null, timing);
        waveGeometry.set(geometryKey, parsedWave);
      }
    }
    const analogSamples = sampleData?.samples || null;
    const requestedMode = String(
      (localScope && localScope.mode) || (globalScope && globalScope.mode) || ''
    );
    const detectedMode = 'bus';
    const mode = requestedMode === 'analog' ? 'analog' : detectedMode;
    const plainSamples = analogSamples && !sampleData.exactSamples && !scopeValues && !changePoints;
    const runs = plainSamples ? sparseSampleStarts(analogSamples, sampleStep) : null;
    const rangeSamples = runs ? Float64Array.from(runs, start => analogSamples[start / sampleStep]) : analogSamples;
    const sampleRange = rangeSamples ? analogRange(rangeSamples) : null;
    const dataRow = { samples: rangeSamples, exactSamples: sampleData?.exactSamples,
      scopeValues, changePoints, segments: parsedWave.segments };
    // Raw samples already default to float. If they fit either 32-bit bus
    // setting we only need their sign; wide and exact tokens still need decoding.
    let range;
    if (plainSamples && sampleRange && sampleRange.min >= -2147483648 && sampleRange.max <= 2147483647) {
      range = { ...sampleRange, negative: sampleRange.min < 0 };
    } else {
      range = analogSamples || scopeValues || changePoints
        ? numericRange(dataRow)
        : (parsedWave.numericRange ||= numericRange(dataRow));
    }
    const analogFormat = getAnalogFormat(source, row, sourceIndex, dataRow, range);
    // Keep raw values for the bus. Decode them only for the requested analog format.
    const rowColumns = Math.max(
      timing?.end ?? parsedWave.wave.length,
      analogSamples ? analogSamples.length * sampleStep : 0,
      scopeValues ? scopeValues.length * sampleStep : 0,
      changePoints ? changePoints.totalSamples * sampleStep : 0,
      1
    );
    totalColumns = Math.max(totalColumns, rowColumns);
    const initialTransition = !parsedWave.wave.length || parsedWave.transitions[0] === 0;
    const sampleTransitionCache = new Map();
    if (analogSamples && scopeValues) sampleTransitionCache.set('numeric', parsedWave.transitions);
    if (runs) {
      sampleTransitionCache.set('runs', runs);
      sampleTransitionCache.set('numeric', initialTransition ? runs : runs.slice(1));
    }
    return {
      index: rowIndex,
      rowId,
      transient: !!row.transient,
      source: row.source,
      path: row.path,
      groups: row.groups,
      sourceName: row.name,
      name: configuredName || fallbackSignalName(rowId, rowIndex),
      mode,
      detectedMode,
      wave: parsedWave.wave,
      waveTiming: timing,
      segments: parsedWave.segments,
      transitions: parsedWave.transitions,
      clockRanges: parsedWave.clockRanges,
      gaps: parsedWave.gaps,
      samples: analogSamples,
      exactSamples: sampleData?.exactSamples,
      scopeValues,
      changePoints,
      sampleStep: timing ? (Number.isInteger(timing.period) && Number.isInteger(timing.phase)
        && !parsedWave.clockRanges.length ? 1 : 0.5) : sampleStep,
      initialTransition,
      sampleTransitionCache,
      conditionTransitionCache: new Map(),
      analogLevels: [],
      range: sampleRange,
      busFormat: getBusFormat(source, row, sourceIndex, range),
      valueTable: getValueTable(source, row, sourceIndex, parsedWave.valueTable),
      analogFormat,
      analogCache: new Map(),
      sourceVersion: '',
      rowHeight: normalizeRowHeight(localScope && localScope.rowHeight),
      unit: String(
        (localScope && localScope.unit)
        || row.source.unit
        || ''
      )
    };
  });
  const baseRowsById = new Map(previousBaseRows);
  rows.forEach((row) => baseRowsById.set(String(row.rowId), cacheBaseRow(row)));

  const formulaDefinitions = [];
  rows.forEach((row) => {
    const sourceScope = row.source && row.source.scope && typeof row.source.scope === 'object'
      ? row.source.scope
      : null;
    const formula = transient.formulas && transient.formulas[row.rowId]
      ? transient.formulas[row.rowId]
      : (sourceScope && sourceScope.formula);
    if (!formula) return;
    formulaDefinitions.push({ id: row.rowId, name: row.name, formula });
  });
  let formulaAnalysis = null;
  let formulaEvaluation = null;
  if (formulaDefinitions.length) {
    if (!FormulaEngine) throw new Error('Scope formula engine is unavailable');
    const signalNames = rows.map((row) => row.name);
    formulaAnalysis = FormulaEngine.analyzeDefinitions(formulaDefinitions, signalNames);
    const sources = scopeReferenceIndex(rows);
    const sourceRows = sources.first;
    const inputs = bindPresetFormulaInputs(rows, formulaDefinitions, sources, formulaAnalysis);
    const inputNames = inputs === formulaDefinitions ? signalNames : Array.from(sourceRows.keys());
    const analysis = inputs === formulaDefinitions ? formulaAnalysis : FormulaEngine.analyzeDefinitions(inputs, inputNames);
    const sourceVersions = Object.create(null);
    const halfCount = Math.max(2, Math.ceil(totalColumns) * 2);
    const requiredSources = new Set();
    analysis.items.forEach((item) => {
      if (!item.valid) return;
      const formulaDependencies = new Set(item.dependencies || []);
      item.references.forEach((name) => {
        if (!formulaDependencies.has(name)) requiredSources.add(name);
      });
    });
    requiredSources.forEach((name) => {
      const sourceRow = sourceRows.get(name);
      if (!sourceRow) return;
      if (!sourceRow.sourceVersion) {
        sourceRow.sourceVersion = FormulaEngine
          && typeof FormulaEngine.sourceVersionForSignal === 'function'
          ? FormulaEngine.sourceVersionForSignal(FormulaEngine.resolveSignalSource(
            source, sourceRow.source, orderedFlat[sourceRow.index].sourceIndex
          ))
          : String(sourceRow.name || '');
        const cachedBase = baseRowsById.get(String(sourceRow.rowId));
        if (cachedBase) cachedBase.sourceVersion = sourceRow.sourceVersion;
      }
      sourceVersions[name] = String(sourceRow.sourceVersion || '');
    });
    const resolveSourceSamples = (name, length = halfCount) => {
      const sourceRow = sourceRows.get(name);
      if (!sourceRow) return null;
      const values = new Array(length);
      for (let halfIndex = 0; halfIndex < length; halfIndex += 1) {
        const value = sourceValueAtHalfIndex(sourceRow, halfIndex);
        values[halfIndex] = FormulaEngine.isUnknown(value) ? 'x' : value;
      }
      return values;
    };
    const cacheEntries = Object.create(null);
    rows.forEach((row) => {
      const localScope = row.source && row.source.scope
        && typeof row.source.scope === 'object' ? row.source.scope : null;
      if (!localScope || !localScope.derivedCache) return;
      const restored = FormulaEngine.restoreDerivedCacheEntry(localScope.derivedCache, {
        name: row.name,
        values: row.scopeValues,
        changePoints: row.changePoints,
        knownCount: Number(localScope.derivedCache.knownCount || 0)
      });
      if (restored) cacheEntries[row.name] = restored;
    });
    const evaluationOptions = {
      analysis,
      resolveSourceSamples,
      resolveSourcePoints(name, limit) {
        const row = sourceRows.get(name);
        if (row?.scopeValues) return FormulaEngine.compressChangePoints(row.scopeValues, rowSampleStep(row), limit);
        if (row?.changePoints) return row.changePoints;
        if (row?.samples?.length) {
          return FormulaEngine.compressChangePoints(row.samples, rowSampleStep(row), limit, row.exactSamples);
        }
        return FormulaEngine.nativeWavePoints(row?.source, limit);
      },
      sourceVersions,
      cacheEntries,
      totalColumns,
      sampleStep: 0.5,
      parallel: true,
      workerUrl: 'visualwavedrom-formula-eval-worker.js?v=stream-formula-v1'
    };
    formulaEvaluation = typeof FormulaEngine.evaluateDefinitionsLayeredAsync === 'function'
      ? await FormulaEngine.evaluateDefinitionsLayeredAsync(
        inputs,
        inputNames,
        evaluationOptions
      )
      : FormulaEngine.evaluateDerivedDefinitions(
        inputs,
        inputNames,
        evaluationOptions
      );
    const analysisById = new Map(formulaAnalysis.items.map((item) => [item.id, item]));
    rows.forEach((row) => {
      const item = analysisById.get(row.rowId);
      if (!item) return;
      const entry = formulaEvaluation.entries && formulaEvaluation.entries[row.name];
      const knownCount = Number(formulaEvaluation.knownCounts[row.name] || 0);
      row.formula = {
        enabled: true,
        valid: item.valid,
        error: item.error,
        references: item.references,
        dependencies: item.dependencies,
        libraries: item.libraries,
        cycle0: item.formula.cycle0,
        cycle05: item.formula.cycle05,
        preview: entry && Array.isArray(entry.values)
          ? entry.values.slice(0, 12)
          : (entry && entry.changePoints ? entry.changePoints.values.slice(0, 12) : []),
        evaluationMode: entry ? entry.evaluationMode : 'none',
        valueSource: entry && entry.cacheHit ? 'derived-cache' : 'computed',
        computedKnownCount: knownCount,
        cachedKnownCount: entry && entry.cacheHit ? knownCount : 0,
        outputKnownCount: knownCount,
        cacheVersion: entry ? entry.version : '',
        dependencyVersions: entry && inputs !== formulaDefinitions
          ? Object.fromEntries(Object.entries(entry.dependencyVersions).map(([name, version]) =>
            [sourceRows.get(name)?.name ?? name, version]))
          : entry ? entry.dependencyVersions : {}
      };
      if (!item.valid || !entry) return;
      setFormulaOutput(row, entry.values, entry.changePoints, Number(entry.sampleStep || 0.5));
    });
  }
  if (false && formulaDefinitions.length) {
    if (!FormulaEngine) throw new Error('示波器公式模块未加载');
    const signalNames = rows.map((row) => row.name);
    formulaAnalysis = FormulaEngine.analyzeDefinitions(formulaDefinitions, signalNames);
    const sourceRows = new Map();
    rows.forEach((row) => {
      if (!sourceRows.has(row.name)) sourceRows.set(row.name, row);
    });
    const cachedFormulaRows = new Map();
    rows.forEach((row) => {
      const sourceScope = row.source && row.source.scope
        && typeof row.source.scope === 'object' ? row.source.scope : null;
      const sourceFormula = sourceScope && sourceScope.formula;
      const activeFormula = transient.formulas && transient.formulas[row.rowId]
        ? transient.formulas[row.rowId]
        : sourceFormula;
      if (!sourceFormula || !activeFormula || !Array.isArray(row.scopeValues)) return;
      if (normalizedFormulaKey(sourceFormula) !== normalizedFormulaKey(activeFormula)) return;
      if (formulaKnownValueCount(row.scopeValues) < 1) return;
      if (!cachedFormulaRows.has(row.name)) cachedFormulaRows.set(row.name, row);
    });
    const reusePlan = createFormulaReusePlan(
      rows,
      formulaAnalysis,
      totalColumns,
      reusableSession
    );
    const evaluated = FormulaEngine.evaluateDefinitions(formulaDefinitions, signalNames, {
      analysis: formulaAnalysis,
      totalColumns,
      reuseOutputs: reusePlan.reuseOutputs,
      reuseKnownCounts: reusePlan.reuseKnownCounts,
      recomputeNames: reusePlan.recomputeNames,
      sourceIsConsumerIndependent: true,
      resolveSource: (name, halfIndex) => {
        const sourceRow = sourceRows.get(name);
        return sourceRow ? sourceValueAtHalfIndex(sourceRow, halfIndex) : FormulaEngine.UNKNOWN;
      },
      resolveGeneratedFallback: (name, halfIndex) => {
        const cachedRow = cachedFormulaRows.get(name);
        return cachedRow
          ? sourceValueAtHalfIndex(cachedRow, halfIndex)
          : FormulaEngine.UNKNOWN;
      }
    });
    const reusedNames = new Set(evaluated.reusedNames || []);
    const vectorizedNames = new Set(evaluated.vectorizedNames || []);
    const scalarNames = new Set(evaluated.scalarNames || []);
    const analysisById = new Map(formulaAnalysis.items.map((item) => [item.id, item]));
    rows.forEach((row) => {
      const item = analysisById.get(row.rowId);
      if (!item) return;
      row.formula = {
        enabled: true,
        valid: item.valid,
        error: item.error,
        references: item.references,
        dependencies: item.dependencies,
        libraries: item.libraries,
        cycle0: item.formula.cycle0,
        cycle05: item.formula.cycle05,
        preview: [],
        evaluationMode: reusedNames.has(row.name)
          ? 'reused'
          : (vectorizedNames.has(row.name) ? 'vector' : (scalarNames.has(row.name) ? 'scalar' : 'none'))
      };
      const computedValues = evaluated.outputs[row.name];
      if (!item.valid || !Array.isArray(computedValues)) return;
      const previousFormulaRow = reusePlan.reusePreviousRows.get(String(row.rowId));
      if (reusedNames.has(row.name) && previousFormulaRow) {
        restoreFormulaDerivedRow(row, previousFormulaRow, computedValues);
        row.formula.valueSource = 'session-cache';
        row.formula.computedKnownCount = Number(evaluated.knownCounts[row.name] || 0);
        row.formula.cachedKnownCount = row.formula.computedKnownCount;
        row.formula.outputKnownCount = row.formula.computedKnownCount;
        row.formula.preview = computedValues.slice(0, 12);
        return;
      }
      const cachedValues = Array.isArray(row.scopeValues) ? row.scopeValues : null;
      const computedKnownCount = Number.isFinite(Number(evaluated.knownCounts[row.name]))
        ? Number(evaluated.knownCounts[row.name])
        : formulaKnownValueCount(computedValues);
      const cachedKnownCount = formulaKnownValueCount(cachedValues);
      const canUseCached = cachedFormulaRows.get(row.name) === row;
      const useCached = computedKnownCount < 1 && cachedKnownCount > 0 && canUseCached;
      const values = useCached ? cachedValues.slice() : computedValues;
      const reusedImportCache = reusedNames.has(row.name)
        && reusePlan.sourceCacheNames.has(row.name);
      row.formula.valueSource = useCached || reusedImportCache ? 'import-cache' : 'computed';
      row.formula.computedKnownCount = computedKnownCount;
      row.formula.cachedKnownCount = cachedKnownCount;
      row.formula.outputKnownCount = useCached ? cachedKnownCount : computedKnownCount;
      row.formula.preview = values.slice(0, 12);
      setFormulaOutput(row, values, null, 0.5);
    });
  }
  // Infer signedness and width from the formula output, not the empty source row.
  rows.forEach((row) => {
    if (!row.formula) return;
    const flatRow = flatById.get(String(row.rowId));
    row.busFormat = getBusFormat(source, flatRow, flatRow.sourceIndex, numericRange(row));
  });
  configureMultiWaveRows(rows, transient, totalColumns);
  const { groups: arrays, displayRows } = scopeArrayGroups(rows);
  totalColumns = Math.max(1, Math.ceil(totalColumns));
  const scope = source.scope && typeof source.scope === 'object' ? source.scope : {};
  const samplePeriod = finiteNumber(scope.samplePeriod) || 1;
  const timeUnit = String(scope.timeUnit || 'cycle');
  return applySessionDelays({
    source,
    originalContent,
    exactNumbers,
    parameterData,
    transient,
    formulaAnalysis,
    formulaStats: formulaEvaluation ? {
      cacheStats: formulaEvaluation.cacheStats || null,
      layers: formulaEvaluation.layers || [],
      parallelWorkerCount: Number(formulaEvaluation.parallelWorkerCount || 0),
      evaluationDurationMs: Number(formulaEvaluation.evaluationDurationMs || 0)
    } : null,
    baseRowsById,
    rows: displayRows,
    arrays,
    totalColumns,
    rawTotalColumns: totalColumns,
    samplePeriod,
    timeUnit,
    title: String(
      source.title
      || (source.head && source.head.text)
      || 'Untitled waveform'
    )
  }, transient.delays);
}

function normalizedScopeDelay(value) {
  return typeof value === 'number' && Math.abs(value) <= 10000000 && Number.isInteger(value * 2) ? value : 0;
}

function scopeDelayPair(source) {
  const commDly = normalizedScopeDelay(source?.commDly);
  const dly = normalizedScopeDelay(source?.dly);
  return { commDly, dly, offset: commDly + dly };
}

function rowDelay(session, row) {
  return row ? session.delays?.[row.index]?.offset || 0 : 0;
}

function multiWaveDelay(session, parent, member) {
  const group = session.delays[parent.index];
  const signal = session.delays[member.index];
  return (group.commDly || signal.commDly) + group.dly + signal.dly;
}

function applySessionDelays(session, overrides, base) {
  const previousDelays = session.delays;
  const previousBoundaries = session.arrayBoundaries;
  const previousTotal = session.totalColumns;
  session.delays = session.rows.map((row) => own(overrides, row.rowId)
    ? scopeDelayPair(overrides[row.rowId])
    : base?.[row.index] || scopeDelayPair(row.source.scope));
  // Packed arrays have no independent delay; their components keep their own offsets.
  session.arrays.forEach((group, index) => {
    const first = session.delays[group.members[0].index];
    session.delays[index] = group.members.every((row) => rowDelay(session, row) === first.offset)
      ? first : scopeDelayPair(null);
  });
  session.arrayBoundaries = new Map();
  // The raw extent is still needed for formula/sample lookup, not as a floor for the viewport.
  session.totalColumns = Math.ceil(session.rows.reduce(
    (total, row) => Math.max(total, comparisonLength(row, session)), 1
  ));
  // A delay edit reuses the same groups and samples. The boundary list also
  // includes the viewport extent, so reuse it only on the same time axis.
  if (previousBoundaries?.size && previousTotal === session.totalColumns) {
    previousBoundaries.forEach((times, group) => {
      if (group.members.every(row => previousDelays[row.index].offset === rowDelay(session, row))) {
        session.arrayBoundaries.set(group, times);
      }
    });
  }
  return session;
}

function scopeArrayGroups(rows) {
  const candidates = new Map();
  rows.forEach((row) => {
    const group = row.source.scope?.arrayGroup;
    if (!group || typeof group.name !== 'string' || !group.name
        || !Number.isInteger(group.length) || group.length < 2 || group.length > rows.length
        || !Number.isInteger(group.index) || group.index < 0 || group.index >= group.length) return;
    const key = JSON.stringify([group.name, group.length]);
    if (!candidates.has(key)) candidates.set(key, { name: group.name, members: new Array(group.length) });
    const candidate = candidates.get(key);
    if (candidate.members[group.index]) candidate.duplicate = true;
    candidate.members[group.index] = row;
  });
  const groups = new Map();
  const groupByRow = new Map();
  candidates.forEach((group) => {
    if (group.duplicate || group.members.includes(undefined)) return;
    group.members.forEach((row) => groupByRow.set(row, group));
  });
  if (!groupByRow.size) return { groups, displayRows: rows };

  const displayRows = [];
  const placed = new Set();
  rows.forEach((row) => {
    const group = groupByRow.get(row);
    if (!group) {
      displayRows.push(row);
      return;
    }
    if (placed.has(group)) return;
    placed.add(group);
    const anchor = displayRows.length;
    const first = group.members[0];
    const metadata = { name: group.name, anchor, length: group.members.length };
    displayRows.push({
      index: anchor, rowId: 'array:' + group.name, name: group.name, sourceName: group.name,
      source: { scope: first.source.scope, tag: first.source.tag }, path: null, groups: first.groups, mode: 'bus',
      detectedMode: 'bus', wave: '', segments: [], transitions: [], clockRanges: [],
      gaps: [], sampleStep: first.sampleStep, busFormat: first.busFormat,
      analogFormat: first.analogFormat, arrayGroup: { ...metadata, index: -1 }
    });
    group.members.forEach((member, index) => {
      member.arrayGroup = { ...metadata, index };
      displayRows.push(member);
    });
    groups.set(anchor, group);
  });
  const indexes = new Map(displayRows.map((row, index) => [row.rowId, index]));
  displayRows.forEach((row, index) => {
    row.index = index;
    row.multiWave?.sources.forEach((source) => {
      source.rowIndex = indexes.get(source.rowId) ?? -1;
    });
  });
  return { groups, displayRows };
}

function scopeArraySample(row, column, session) {
  column -= rowDelay(session, row);
  if (column < 0 || column >= rawComparisonLength(row)) return 'x';
  const value = sourceValueAtHalfIndex(row, column * 2);
  return value == null || value === '' || value === FormulaEngine?.UNKNOWN ? 'x' : value;
}

function scopeArrayBoundaries(group, total, session) {
  if (session.arrayBoundaries.has(group)) return session.arrayBoundaries.get(group);
  // Dense members repeatedly mark the same half cycles. Limit scratch space
  // to 8 MiB and never size it by the leading gap of a sparse capture.
  const dense = total <= 4 * 1024 * 1024 && group.members.every(row => !row.waveTiming)
    && group.members.some(row => (row.sampleTransitionCache.get('runs')?.length
      || row.samples?.length || row.segments.length) * 2 >= total);
  const marked = dense ? new Uint8Array(total * 2) : null;
  // Integer and half-cycle slots fill independently when members are shifted.
  const missing = [total - 1, total];
  const boundaries = dense ? null : new Set([0, total]);
  // A tuple changes precisely when any component changes. Cache only those
  // times, not another full copy of the imported samples or tuple strings.
  group.members.forEach((row) => {
    const delay = rowDelay(session, row);
    if (marked && !missing[delay % 1 ? 1 : 0]
        && (rowCursorStep(row) === 1 || (!missing[0] && !missing[1]))) return;
    const add = (column) => {
      const shifted = column + delay;
      if (shifted <= 0 || shifted >= total) return;
      if (!marked) {
        boundaries.add(shifted);
        return;
      }
      const slot = shifted * 2;
      if (!marked[slot]) {
        marked[slot] = 1;
        missing[slot & 1]--;
      }
    };
    if (row.samples && !row.changePoints && !row.scopeValues) {
      let previous = null;
      const step = rowSampleStep(row);
      const runs = row.sampleTransitionCache.get('runs');
      if (runs) {
        if (Number.isFinite(row.samples[0])) add(0);
        for (let i = 1; i < runs.length; i++) add(runs[i]);
        if (Number.isFinite(row.samples[row.samples.length - 1])) add(row.samples.length * step);
        return;
      }
      for (let index = 0; index < row.samples.length; index += 1) {
        const sample = Number.isFinite(row.samples[index]) ? busSample(row, index) : null;
        if (sample !== previous) add(index * step);
        previous = sample;
      }
      if (previous != null) add(row.samples.length * step);
      return;
    }
    let previous = 'x';
    for (const segment of row.segments) {
      const value = segment.kind === 'bus' ? segment.value : segment.state;
      if (value !== previous) add(segment.start);
      previous = value;
    }
    if (previous !== 'x' && row.segments.length) add(row.segments.at(-1).end);
  });
  const sorted = marked ? [0] : Array.from(boundaries).sort((a, b) => a - b);
  if (marked) {
    for (let i = 1; i < marked.length; i++) if (marked[i]) sorted.push(i / 2);
    sorted.push(total);
  }
  session.arrayBoundaries.set(group, sorted);
  return sorted;
}

function packedArrayWindow(group, start, end, width, total, session) {
  if (group.members.some(row => rowDelay(session, row) < 0)) {
    end = Math.min(end, group.members.reduce((last, row) => Math.max(last, comparisonLength(row, session)), 0));
    if (end <= start) return { kind: 'segments', items: [], packedArray: true };
  }
  const boundaries = scopeArrayBoundaries(group, total, session);
  const after = (position, inclusive = true) => {
    let lo = 0;
    let hi = boundaries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (boundaries[mid] < position || inclusive && boundaries[mid] === position) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const first = after(start) - 1;
  const last = after(end, false) - 1;
  const items = [];
  if (last - first < windowPixelBudget(width)) {
    for (let index = first; index <= last; index += 1) {
      items.push({
        start: Math.max(start, boundaries[index]),
        end: Math.min(end, boundaries[index + 1]),
        kind: 'bus', state: 'bus', value: String(index)
      });
    }
    return { kind: 'segments', items, packedArray: true };
  }
  const count = Math.floor(width);
  for (let pixel = 0; pixel < count; pixel += 1) {
    const left = start + (end - start) * pixel / count;
    const right = start + (end - start) * (pixel + 1) / count;
    const from = after(left) - 1;
    const to = after(right, false) - 1;
    const changes = Math.max(0, to - from);
    items.push({
      start: left, end: right, bus: true, value: changes ? '*' : String(from), changes,
      eventStart: changes ? boundaries[from + 1] : null,
      eventEnd: changes ? boundaries[to] : null
    });
  }
  return { kind: 'buckets', items, packedArray: true };
}

function changePointValue(value) {
  return value == null || value === 'x' || value === 'X' ? FormulaEngine.UNKNOWN : value;
}

function sourceValueAtHalfIndex(row, halfIndex) {
  if (!row || halfIndex < 0) return FormulaEngine ? FormulaEngine.UNKNOWN : null;
  const column = halfIndex / 2;
  if (Array.isArray(row.scopeValues)) {
    const index = Math.floor((column + 1e-9) / rowSampleStep(row));
    return index >= 0 && index < row.scopeValues.length
      ? row.scopeValues[index]
      : (FormulaEngine ? FormulaEngine.UNKNOWN : null);
  }
  if (row.changePoints && FormulaEngine
      && typeof FormulaEngine.changePointValueAt === 'function') {
    const sampleIndex = Math.floor((column + 1e-9) / rowSampleStep(row));
    const { indices, values, totalSamples } = row.changePoints;
    if (sampleIndex >= totalSamples) return FormulaEngine.UNKNOWN;
    let low = 0, high = indices.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (indices[mid] <= sampleIndex) low = mid + 1;
      else high = mid;
    }
    return changePointValue(values[low - 1]);
  }
  if (row.samples && row.samples.length) {
    const index = sampleIndexForColumn(row, column);
    const value = index >= 0 ? row.samples[index] : Number.NaN;
    return Number.isFinite(value) ? busSample(row, index) : (FormulaEngine ? FormulaEngine.UNKNOWN : null);
  }
  // segmentAt clamps to the last segment for drawing; a formula cannot sample past the end.
  const segment = segmentAt(row, column + 1e-7);
  if (!segment || column >= segment.end) return FormulaEngine ? FormulaEngine.UNKNOWN : null;
  return segment.kind === 'bus' ? segment.value : segment.state;
}

function formulaKnownValueCount(values) {
  if (!Array.isArray(values)) return 0;
  return values.reduce((count, value) => (
    value != null && value !== '' && String(value).toLowerCase() !== 'x'
      ? count + 1
      : count
  ), 0);
}

function normalizedFormulaKey(value) {
  if (!FormulaEngine) return '';
  try {
    const normalized = FormulaEngine.normalizeDefinition(value);
    return String(normalized.cycle0 || '') + '\u0000' + String(normalized.cycle05 || '');
  } catch (_error) {
    return '';
  }
}

function findFirstSegment(segments, position) {
  if (segments instanceof DigitalRuns) return segments.indexAt(position);
  let low = 0;
  let high = segments.length - 1;
  let answer = segments.length;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (segments[middle].end > position) {
      answer = middle;
      high = middle - 1;
    } else {
      low = middle + 1;
    }
  }
  return answer;
}

function firstEvent(events, column) {
  let low = 0, high = events.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (events[middle] < column) low = middle + 1;
    else high = middle;
  }
  return low;
}

function pointEventsInWindow(events, start, end, width) {
  if (!events?.length) return [];
  const first = firstEvent(events, start), stop = firstEvent(events, end);
  const count = stop - first;
  const limit = windowPixelBudget(width);
  if (count <= limit) return events.slice(first, stop);
  const result = [];
  for (let index = 0; index < limit; index += 1) {
    result.push(events[first + Math.floor(index * count / limit)]);
  }
  return result;
}

// Each clock range contributes one edge per cycle. Sample by ordinal so
// discontinuous clock bursts retain the same marks as a full edge list.
function clockEdgesInWindow(ranges, start, end, width) {
  if (!ranges?.length) return [];
  let index = findFirstSegment(ranges, start);
  if (index === ranges.length) return [];
  const ordinal = (range, column) => range.offset + Math.ceil(
    clamp(column - range.start, 0, range.end - range.start) / (range.period || 1)
  );
  const first = ordinal(ranges[index], start);
  const last = ranges[Math.min(ranges.length - 1, findFirstSegment(ranges, end))];
  const count = ordinal(last, end) - first;
  const limit = Math.min(count, windowPixelBudget(width));
  const result = [];
  for (let i = 0; i < limit; i++) {
    const edge = first + Math.floor(i * count / limit);
    while (index + 1 < ranges.length && ranges[index + 1].offset <= edge) index++;
    const range = ranges[index];
    result.push({
      column: range.start + (edge - range.offset) * (range.period || 1),
      edge: range.symbol.toLowerCase() === 'p' ? 'rising' : 'falling',
      marked: range.symbol === range.symbol.toUpperCase()
    });
  }
  return result;
}

function displaySegmentForMode(row, segment, column, mode, formatBus) {
  if (mode === 'bus') {
    let rawValue;
    if (row.samples && row.samples.length) {
      const sampleIndex = discreteSampleIndexForColumn(row, column);
      const sample = sampleIndex >= 0 ? row.samples[sampleIndex] : Number.NaN;
      if (!Number.isFinite(sample)) {
        return { kind: 'digital', state: 'x', value: 'x' };
      }
      rawValue = String(busSample(row, sampleIndex));
    } else if (segment.kind === 'bus') {
      rawValue = String(segment.value == null ? '' : segment.value);
    } else {
      const state = normalizedDigitalState(segment.state, 'x');
      if (state === 'x') return { kind: 'digital', state: 'x', value: 'x' };
      rawValue = state;
    }
    return {
      kind: 'bus',
      state: 'bus',
      value: formatBus(rawValue)
    };
  }
  if (!row.samples || !row.samples.length || mode === 'analog') return segment;
  const sampleIndex = discreteSampleIndexForColumn(row, column);
  const sample = sampleIndex >= 0 ? row.samples[sampleIndex] : Number.NaN;
  if (mode === 'digital') {
    const state = Number.isFinite(sample) && (sample === 0 || sample === 1)
      ? String(sample)
      : 'x';
    return { kind: 'digital', state, value: state };
  }
  return segment;
}

// Dense decimal comparisons can emit the worker's packed run format
// directly, without allocating a formatted string and an object per sample.
function packedComparisonSamples(row, start, end, width, busFormat) {
  if (!row.samples || row.exactSamples || Object.keys(row.valueTable || {}).length) return null;
  const step = rowSampleStep(row);
  const first = Math.floor(start / step), limit = Math.ceil(end / step);
  const count = limit - first;
  if (count < 256 || count > windowPixelBudget(width) || limit > row.samples.length) return null;
  const format = normalizeBusFormat(busFormat);
  if (format.radix !== 10 || format.bitWidth > 32) return null;
  const numbers = new Float64Array(count * 2 + 1);
  let used = 0, last;
  for (let i = first; i < limit; i++) {
    const value = row.samples[i];
    if (Number.isFinite(value) && !Number.isSafeInteger(value)) return null;
    const current = Number.isFinite(value) ? interpretLowBits(value, format.bitWidth, format.signed) : NaN;
    // Merge by displayed value, including runs of unknowns and masked bits.
    if (Object.is(current, last)) continue;
    numbers[used++] = i === first ? start : i * step;
    numbers[used++] = last = current;
  }
  numbers[used] = end;
  return { packedBus: true, length: used / 2,
    numbers: used + 1 < numbers.length / 2 ? numbers.slice(0, used + 1) : numbers.subarray(0, used + 1) };
}

function sampledSegmentsInWindow(row, start, end, mode, formatBus) {
  const selected = [];
  const sampleCount = row.samples ? row.samples.length : 0;
  const step = rowSampleStep(row);
  const firstIndex = Math.max(0, Math.floor(start / step));
  const lastIndex = Math.min(sampleCount, Math.ceil(end / step));
  for (let index = firstIndex; index < lastIndex; index += 1) {
    const sampleStart = index * step;
    const visibleStart = Math.max(start, sampleStart);
    const visibleEnd = Math.min(end, sampleStart + step);
    if (!(visibleEnd > visibleStart)) continue;
    const sample = row.samples[index];
    let display;
    if (!Number.isFinite(sample)) {
      display = { kind: 'digital', state: 'x', value: 'x' };
    } else if (mode === 'bus') {
      display = {
        kind: 'bus',
        state: 'bus',
        value: formatBus(String(busSample(row, index)))
      };
    } else {
      const state = sample === 0 || sample === 1 ? String(sample) : 'x';
      display = { kind: 'digital', state, value: state };
    }
    pushSegment(selected, {
      start: visibleStart,
      end: visibleEnd,
      kind: display.kind,
      state: display.state,
      value: display.value
    });
  }
  const coveredColumns = sampledColumnCount(row);
  if (end > coveredColumns) {
    pushSegment(selected, {
      start: Math.max(start, coveredColumns),
      end,
      kind: 'digital',
      state: 'x',
      value: 'x'
    });
  }
  return selected;
}

// Four numbers per pixel. Send each distinct formatted label only once per
// row, keeping wide integers and mapped text intact across the worker boundary.
function busPixelBuffer(count, start, end) {
  return { numbers: new Float64Array(count * 4), busLabels: ['', '*'], sampled: true, start, end, delay: 0 };
}

function writeBusPixel(buffer, indices, pixel, flags, changes, first, last, value) {
  let label = !value ? 0 : value === '*' ? 1 : indices.get(value);
  if (label === undefined) {
    label = buffer.busLabels.push(value) - 1;
    indices.set(value, label);
  }
  const p = pixel * 4;
  const numbers = buffer.numbers;
  numbers[p] = changes * 32 + flags;
  numbers[p + 1] = first;
  numbers[p + 2] = last;
  numbers[p + 3] = label;
}

// Retain exact integers only when they fit the viewport's scroll budget.
// A mixed pixel by itself cannot answer a point query.
function compactReadout(row, start, end, limit) {
  if (!limit || !row.range || row.exactSamples || Object.keys(row.valueTable || {}).length) return;
  const { min, max } = row.range;
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || max - min > 65535) return;
  const step = rowSampleStep(row);
  const first = Math.max(0, Math.floor(start / step));
  const count = Math.min(row.samples.length, Math.ceil(end / step)) - first;
  const ArrayType = max - min < 256 ? Uint8Array : Uint16Array;
  if (count <= 0 || count * ArrayType.BYTES_PER_ELEMENT > limit) return;
  const values = new ArrayType(count);
  for (let i = 0; i < count; i++) {
    const value = row.samples[i + first];
    values[i] = value - min;
    if (values[i] + min !== value) return;
  }
  return { first, step, min, values };
}

function sampledBucketsInWindow(row, start, end, width, mode, formatBus, busFormat, compact) {
  const bucketCount = Math.max(1, Math.floor(width));
  const span = end - start;
  const sampleCount = row.samples ? row.samples.length : 0;
  const step = rowSampleStep(row);
  const coveredEnd = sampleCount * step;
  // Compare unmapped numbers by displayed bits before formatting. Mixed
  // pixels don't need individual labels. Keep exact tokens for wide buses.
  const format = mode === 'bus' && normalizeBusFormat(busFormat);
  const numeric = format && format.bitWidth <= 32 && !row.exactSamples
    && row.range?.min >= Number.MIN_SAFE_INTEGER && row.range.max <= Number.MAX_SAFE_INTEGER
    && !Object.keys(row.valueTable || {}).length;
  const transitions = transitionColumnsForMode(row, mode);
  const epsilon = 1e-7;
  let transitionLow = 0;
  let transitionHigh = transitions.length;
  while (transitionLow < transitionHigh) {
    const transitionMiddle = (transitionLow + transitionHigh) >> 1;
    if (transitions[transitionMiddle] < start - epsilon) {
      transitionLow = transitionMiddle + 1;
    } else {
      transitionHigh = transitionMiddle;
    }
  }
  let transitionIndex = transitionLow;
  while (transitionIndex < transitions.length && transitions[transitionIndex] <= epsilon) transitionIndex++;
  const labelIndices = compact && format ? new Map() : null;
  const buckets = labelIndices ? busPixelBuffer(bucketCount, start, end) : [];
  for (let pixel = 0; pixel < bucketCount; pixel += 1) {
    const bucketStart = start + span * pixel / bucketCount;
    const bucketEnd = start + span * (pixel + 1) / bucketCount;
    let sampleIndex = Math.max(0, Math.floor(bucketStart / step));
    let high = false;
    let low = false;
    // A shorter row can end inside a pixel without an explicit X sample.
    let unknown = bucketEnd > coveredEnd;
    let bus = false;
    let value = '';
    let firstValue, firstKey;
    let binary = !unknown;
    let changes = 0;
    let eventStart = null;
    let eventEnd = null;

    for (;;) {
      const sample = sampleIndex < sampleCount ? row.samples[sampleIndex] : Number.NaN;
      if (!Number.isFinite(sample)) {
        unknown = true;
        binary = false;
      } else if (mode === 'bus') {
        if (sample === 1) high = true;
        else if (sample === 0) low = true;
        else binary = false;
        if (value !== '*') {
          const key = numeric
            ? (Number.isInteger(sample) ? interpretLowBits(sample, format.bitWidth, format.signed) : sample)
            : formatBus(String(busSample(row, sampleIndex)));
          if (!bus) {
            firstKey = key;
            firstValue = sample;
          } else if (key !== firstKey) value = '*';
        }
        bus = true;
      } else if (sample === 1) {
        high = true;
      } else if (sample === 0) {
        low = true;
      } else {
        unknown = true;
      }
      if (transitionIndex >= transitions.length || transitions[transitionIndex] >= bucketEnd - epsilon) break;
      const transition = transitions[transitionIndex++];
      changes++;
      if (eventStart == null) eventStart = transition;
      eventEnd = transition;
      sampleIndex = Math.floor((transition + epsilon) / step);
    }
    if (bus && value !== '*') value = numeric ? formatBus(String(firstValue)) : firstKey;
    if (labelIndices) {
      const flags = (high ? 1 : 0) | (low ? 2 : 0) | (unknown ? 4 : 0) | (bus ? 8 : 0) | (bus && binary ? 16 : 0);
      writeBusPixel(buckets, labelIndices, pixel, flags, changes, eventStart, eventEnd, value);
      continue;
    }
    buckets.push({
      start: bucketStart,
      end: bucketEnd,
      high,
      low,
      unknown,
      bus,
      value,
      binary: bus && binary,
      changes,
      eventStart,
      eventEnd
    });
  }
  return buckets;
}

function busLabelFormatter(row, busFormat) {
  const format = normalizeBusFormat(busFormat);
  const table = row.valueTable && Object.keys(row.valueTable).length ? row.valueTable : null;
  const decimal = !table && format.radix === 10 && format.bitWidth <= 32;
  const labels = new Map();
  return (raw) => {
    const cached = labels.get(raw);
    if (cached !== undefined) return cached;
    // Decimal runs are often all distinct. Up to 15 digits are exactly
    // representable; reuse the same low-bit interpretation as the pixel path.
    if (decimal && /^[+-]?\d{1,15}$/.test(raw)) {
      const label = String(interpretLowBits(Number(raw), format.bitWidth, format.signed));
      if (labels.size < 64) labels.set(raw, label);
      return label;
    }
    const label = table ? formatMappedBusValue(raw, format, table) : formatBusValue(raw, format);
    if (labels.size < 2048) labels.set(raw, label);
    return label;
  };
}

function busMaskValue(known, labels) {
  return !known ? '' : known === 1 ? labels[0] : known === 2 ? labels[1] : known === 8 ? labels[2] : '*';
}

// At overview scale, aggregate the four digital states without allocating
// a display object for every half cycle. Keep the first/last edge per pixel.
function digitalBuckets(row, first, start, end, width, formatBus, compact) {
  const runs = row.segments;
  const { starts, codes } = runs;
  const pixels = windowPixelBudget(width);
  let limit = firstEvent(starts, end);
  // The terminal boundary starts a virtual X when another lane is longer.
  if (limit > runs.length && codes[runs.length - 1] === 2) limit--;
  if (limit - first <= pixels) return null;
  const labels = formatBus && ['0', '1', 'z'].map(formatBus);
  if (labels && (labels.some(label => !label) || new Set(labels).size < 3)) return null;
  // The bus renderer only needs the state mask and the outermost events.
  // Keep coordinates at double precision and send formatted labels once per row.
  const numbers = compact && labels ? new Float64Array(pixels * 3) : null;
  const result = numbers ? { numbers, busLabels: labels, start, end, delay: 0 } : [];
  const span = end - start;
  const period = row.waveTiming?.period || 1;
  const clocks = numbers && span >= 4 * pixels * period && row.clockRanges;
  let clockIndex = clocks?.length ? findFirstSegment(clocks, start) : 0;
  let clock = clocks && clocks[clockIndex];
  let index = first;
  for (let x = 0; x < pixels; x++) {
    const left = start + span * x / pixels;
    const right = start + span * (x + 1) / pixels;
    // Inside one clock burst every half cycle is an edge. At a burst
    // boundary resume the exact run scan (including any gaps and X states).
    while (clock && left >= clock.end) clock = clocks[++clockIndex];
    if (clock && left >= clock.start && right <= clock.end) {
      const firstHalf = Math.floor((left - clock.start + 1e-7) * 2 / period) + 1;
      const lastHalf = Math.ceil((right - clock.start - 1e-7) * 2 / period) - 1;
      numbers[x * 3] = (lastHalf - firstHalf + 1) * 16 + 3;
      numbers[x * 3 + 1] = clock.start + firstHalf * period / 2;
      numbers[x * 3 + 2] = clock.start + lastHalf * period / 2;
      index = -1;
      continue;
    }
    if (index < 0) index = runs.indexAt(left);
    while (index + 1 < limit && starts[index + 1] <= left) index++;
    let mask = 1 << (codes[index] ?? 2);
    let from = index + 1;
    while (index + 1 < limit && starts[index + 1] < right) {
      mask |= 1 << (codes[++index] ?? 2);
    }
    let to = index;
    if (starts[from] <= left + 1e-7) from++;
    if (starts[to] >= right - 1e-7) to--;
    const changes = Math.max(0, to - from + 1);
    if (numbers) {
      numbers[x * 3] = changes * 16 + mask;
      if (changes) {
        numbers[x * 3 + 1] = starts[from];
        numbers[x * 3 + 2] = starts[to];
      }
      continue;
    }
    // Bits 0..3 represent 0, 1, X and Z respectively. Only X is unknown on a bus.
    const known = labels ? mask & 11 : 0;
    const value = busMaskValue(known, labels);
    result.push({
      start: left, end: right, high: !labels && !!(mask & 2), low: !labels && !!(mask & 1),
      unknown: !!(mask & (labels ? 4 : 12)), bus: !!known, value, changes,
      eventStart: changes ? starts[from] : null, eventEnd: changes ? starts[to] : null
    });
  }
  return result;
}

// The visitor consumes the bucket immediately. Reuse one object instead of
// allocating one per pixel, and coalesce consecutive quiet pixels of a run.
function visitBusPixels(items, visit) {
  const { numbers, busLabels: labels, sampled, start, end, delay, leading, trailing } = items;
  const stride = sampled ? 4 : 3;
  const flagCount = sampled ? 32 : 16;
  const pixels = numbers.length / stride;
  const span = end - start;
  const bucket = { high: false, low: false };
  let left = start + delay;
  // An unchanging X (mask 4, zero edges) continues the delay padding.
  // A separate stroke would restart the hatch pattern at the seam.
  const joinLeft = leading && numbers[0] === 4;
  const joinRight = trailing && numbers[numbers.length - stride] === 4;
  if (leading && !joinLeft) visit(leading);
  for (let x = 0; x < pixels; x++) {
    const p = x * stride, code = numbers[p];
    const mask = code & (flagCount - 1);
    const changes = (code - mask) / flagCount;
    if (!changes) {
      while (x + 1 < pixels && numbers[(x + 1) * stride] === code
          && (!sampled || numbers[(x + 1) * stride + 3] === numbers[p + 3])) x++;
    }
    bucket.start = left;
    bucket.end = start + span * (x + 1) / pixels + delay;
    if (joinRight && x === pixels - 1) bucket.end = trailing.end;
    if (joinLeft && p === 0) {
      visit({ start: leading.start, end: bucket.end, unknown: true });
      left = bucket.end;
      continue;
    }
    bucket.unknown = !!(mask & 4);
    if (sampled) {
      bucket.high = !!(mask & 1);
      bucket.low = !!(mask & 2);
      bucket.bus = !!(mask & 8);
      bucket.binary = !!(mask & 16);
      bucket.value = labels[numbers[p + 3]];
    } else {
      bucket.bus = !!(mask & 11);
      bucket.value = busMaskValue(mask & 11, labels);
    }
    bucket.changes = changes;
    bucket.eventStart = changes ? numbers[p + 1] + delay : null;
    bucket.eventEnd = changes ? numbers[p + 2] + delay : null;
    visit(bucket);
    left = bucket.end;
  }
  if (trailing && !joinRight) visit(trailing);
}

// A bus label may change with radix, bit width, signedness or a mapping.
// Remember only run boundaries, not the formatted strings or source rows.
const busRunIndexes = new WeakMap();
function busRunIndex(row, first, stop, busFormat, formatBus) {
  const runs = row.segments;
  const { radix, bitWidth, signed } = normalizeBusFormat(busFormat);
  const cached = busRunIndexes.get(runs);
  if (cached && cached.radix === radix && cached.bitWidth === bitWidth
      && cached.signed === signed && cached.table === row.valueTable
      && cached.first <= first && cached.stop >= stop) return cached;
  // A close-up should never force decoding a mostly offscreen trace.
  if ((stop - first) * 2 >= runs.length) { first = 0; stop = runs.length; }
  const index = { first, stop, radix, bitWidth, signed, table: row.valueTable, repeats: 0 };
  const codes = new Uint8Array(stop - first);
  let previous, known;
  for (let i = first; i < stop; i++) {
    const segment = runs[i];
    const display = displaySegmentForMode(row, segment, segment.start, 'bus', formatBus);
    const value = display.kind === 'bus' ? display.value : null;
    if (value === '' || (i > first && segment.start !== runs[i - 1].end)) {
      busRunIndexes.set(runs, index);
      return index;
    }
    // Bits 4/8 are the existing X/bus flags. Distinguish displayed
    // transitions from label changes across an intervening X.
    let code = value === null ? 4 : 8;
    if (value === previous) index.repeats++;
    else code |= 1;
    if (value !== null) {
      if (known !== value) code |= 2;
      known = value;
    }
    codes[i - first] = code;
    previous = value;
  }
  index.codes = codes;
  busRunIndexes.set(runs, index);
  return index;
}

function packedRunBuckets(row, first, start, end, width, busFormat, formatBus) {
  const runs = row.segments, pixels = windowPixelBudget(width);
  if (runs.length - first <= pixels || runs.length < 1024) return null;
  let stop = findFirstSegment(runs, end);
  if (stop < runs.length && runs[stop].start < end) stop++;
  if (stop - first <= pixels) return null;
  const index = busRunIndex(row, first, stop, busFormat, formatBus);
  if (!index.codes || stop - first - index.repeats <= pixels) return null;
  const buffer = busPixelBuffer(pixels, start, end), labels = new Map();
  const span = end - start, tail = runs[stop - 1].end;
  for (let x = 0; x < pixels; x++) {
    const left = start + span * x / pixels, right = start + span * (x + 1) / pixels;
    while (first < stop && runs[first].end <= left) first++;
    let flags = 0, changes = 0, from = 0, to = 0, label = -1, mixed = false;
    for (let i = first; i < stop && runs[i].start < right; i++) {
      const code = index.codes[i - index.first];
      flags |= code & 12;
      if (code & 8) {
        if (label < 0) label = i;
        else if (code & 2) mixed = true;
      }
      const at = runs[i].start;
      if ((code & 1) && at > left + 1e-7 && at < right - 1e-7) {
        if (!changes) from = at;
        changes++;
        to = at;
      }
    }
    // Only append X for a shorter lane. The last pixel can round past end.
    if (end > tail && right > tail) {
      flags |= 4;
      if (tail > left + 1e-7 && tail < right - 1e-7 && (index.codes[stop - 1 - index.first] & 8)) {
        if (!changes) from = tail;
        changes++;
        to = tail;
      }
    }
    const value = mixed ? '*' : label < 0 ? '' : displaySegmentForMode(row, runs[label], left, 'bus', formatBus).value;
    writeBusPixel(buffer, labels, x, flags, changes, from, to, value);
  }
  return buffer;
}

function rowSegmentsInWindow(row, start, end, width, mode, busFormat, options) {
  const decorations = mode === 'bus' && options.omitBusDecorations ? {} : {
    clockEdges: clockEdgesInWindow(row.clockRanges, start, end, width),
    gaps: pointEventsInWindow(row.gaps, start, end, width)
  };
  const formatBus = mode === 'bus' ? busLabelFormatter(row, busFormat) : null;
  let selected;
  if (row.samples && row.samples.length && mode !== 'analog') {
    const visibleSampleCount = Math.max(
      0,
      Math.min(row.samples.length, Math.ceil(end / rowSampleStep(row)))
        - Math.max(0, Math.floor(start / rowSampleStep(row)))
    );
    if (visibleSampleCount > windowPixelBudget(width)) {
      const items = sampledBucketsInWindow(row, start, end, width, mode, formatBus, busFormat,
        options.omitBusDecorations && options.compactBusPixels);
      if (items.sampled && options.readoutBytes) {
        items.readout = compactReadout(row, start, end, Math.min(options.readoutBytes, items.numbers.byteLength / 8));
      }
      return Object.assign({ kind: 'buckets', items }, decorations);
    }
    selected = sampledSegmentsInWindow(row, start, end, mode, formatBus);
  } else {
    selected = [];
    const first = findFirstSegment(row.segments, start);
    if (row.segments instanceof DigitalRuns) {
      const buckets = digitalBuckets(row, first, start, end, width, formatBus,
        options.omitBusDecorations && options.compactBusPixels);
      if (buckets) return { kind: 'buckets', items: buckets, ...decorations };
    } else if (formatBus && options.omitBusDecorations && options.compactBusPixels) {
      const buckets = packedRunBuckets(row, first, start, end, width, busFormat, formatBus);
      if (buckets) return { kind: 'buckets', items: buckets };
    }
    for (let index = first; index < row.segments.length; index += 1) {
      const segment = row.segments.at(index);
      if (segment.start >= end) break;
      const visibleStart = Math.max(start, segment.start);
      const visibleEnd = Math.min(end, segment.end);
      const display = displaySegmentForMode(
        row,
        segment,
        visibleStart + 1e-7,
        mode,
        formatBus
      );
      pushSegment(selected, {
        start: visibleStart,
        end: visibleEnd,
        kind: display.kind,
        state: display.state,
        value: display.value
      });
    }
    const coveredEnd = selected.length ? selected[selected.length - 1].end : start;
    if (coveredEnd < end) {
      pushSegment(selected, {
        start: coveredEnd,
        end,
        kind: 'digital',
        state: 'x',
        value: 'x'
      });
    }
  }
  if (selected.length <= windowPixelBudget(width)) {
    return Object.assign({ kind: 'segments', items: selected }, decorations);
  }

  const bucketCount = Math.max(1, Math.floor(width));
  const span = end - start;
  const labelIndices = formatBus && options.omitBusDecorations && options.compactBusPixels ? new Map() : null;
  const buckets = labelIndices ? busPixelBuffer(bucketCount, start, end) : [];
  let segmentIndex = 0;
  for (let pixel = 0; pixel < bucketCount; pixel += 1) {
    const bucketStart = start + span * pixel / bucketCount;
    const bucketEnd = start + span * (pixel + 1) / bucketCount;
    while (segmentIndex < selected.length && selected[segmentIndex].end <= bucketStart) {
      segmentIndex += 1;
    }
    let cursor = segmentIndex;
    let high = false;
    let low = false;
    let unknown = false;
    let bus = false;
    let value = '';
    let changes = 0;
    let eventStart = null;
    let eventEnd = null;
    while (cursor < selected.length && selected[cursor].start < bucketEnd) {
      const segment = selected[cursor];
      if (segment.kind === 'bus') {
        bus = true;
        if (!value) value = segment.value;
        else if (value !== segment.value) value = '*';
      } else if (segment.state === '1') high = true;
      else if (segment.state === '0') low = true;
      else unknown = true;
      if (segment.start > bucketStart + 1e-7 && segment.start < bucketEnd - 1e-7) {
        changes += 1;
        if (eventStart == null) eventStart = segment.start;
        eventEnd = segment.start;
      }
      cursor += 1;
    }
    if (labelIndices) {
      const flags = (high ? 1 : 0) | (low ? 2 : 0) | (unknown ? 4 : 0) | (bus ? 8 : 0);
      writeBusPixel(buckets, labelIndices, pixel, flags, changes, eventStart, eventEnd, value);
      continue;
    }
    buckets.push({
      start: bucketStart,
      end: bucketEnd,
      high,
      low,
      unknown,
      bus,
      value,
      changes,
      eventStart,
      eventEnd
    });
  }
  return Object.assign({ kind: 'buckets', items: buckets }, decorations);
}

function sampleIndexForColumn(row, column) {
  if (!row.samples || !row.samples.length) return -1;
  const step = rowSampleStep(row);
  let position = Math.max(0, finiteNumber(column) || 0) / step;
  const nearestBoundary = Math.round(position);
  if (nearestBoundary < row.samples.length
      && Math.abs(position - nearestBoundary) <= 1e-7) {
    position = nearestBoundary;
  }
  const index = Math.floor(position);
  return index < row.samples.length ? index : -1;
}

function discreteSampleIndexForColumn(row, column) {
  return sampleIndexForColumn(row, column);
}

function appendAnalogUnknownRange(ranges, start, end) {
  if (!(end > start)) return;
  const previous = ranges[ranges.length - 1];
  if (previous && start <= previous[1] + 1e-7) {
    previous[1] = Math.max(previous[1], end);
    return;
  }
  ranges.push([start, end]);
}

function analogSampleBoundary(row, sampleIndex, sampleCount, totalColumns) {
  if (sampleIndex <= 0 || sampleCount <= 0) return 0;
  return clamp(sampleColumn(row, sampleIndex), 0, totalColumns);
}

function analogExtremeSampleIndex(row, levelIndex, bucketIndex, useMinimum) {
  let currentLevelIndex = levelIndex;
  let currentBucketIndex = bucketIndex;
  while (currentLevelIndex > 0) {
    const level = row.analogLevels[currentLevelIndex];
    const values = useMinimum ? level.mins : level.maxs;
    const target = values[currentBucketIndex];
    const childLevel = row.analogLevels[currentLevelIndex - 1];
    const childValues = useMinimum ? childLevel.mins : childLevel.maxs;
    const last = Math.min(childValues.length, (currentBucketIndex + 1) * ANALOG_GROUP_SIZE) - 1;
    currentBucketIndex *= ANALOG_GROUP_SIZE;
    while (currentBucketIndex < last && childValues[currentBucketIndex] !== target) currentBucketIndex++;
    currentLevelIndex -= 1;
  }
  return currentBucketIndex;
}

function analogBucketStats(row, startIndex, endIndex) {
  const result = {
    min: Number.POSITIVE_INFINITY,
    max: Number.NEGATIVE_INFINITY,
    minIndex: -1,
    maxIndex: -1,
    unknown: false
  };
  // For a few samples per pixel, finding aligned blocks and descending
  // again to recover the first extreme costs more than scanning once.
  if (endIndex - startIndex <= ANALOG_GROUP_SIZE * ANALOG_GROUP_SIZE) {
    const samples = row.samples;
    for (let i = startIndex; i < endIndex; i++) {
      const value = samples[i];
      if (!Number.isFinite(value)) { result.unknown = true; continue; }
      if (value < result.min) { result.min = value; result.minIndex = i; }
      if (value > result.max) { result.max = value; result.maxIndex = i; }
    }
    return result;
  }
  let cursor = startIndex;
  while (cursor < endIndex) {
    let levelIndex = 0;
    for (let candidate = row.analogLevels.length - 1; candidate > 0; candidate -= 1) {
      const size = row.analogLevels[candidate].size;
      if (cursor % size === 0 && cursor + size <= endIndex) {
        levelIndex = candidate;
        break;
      }
    }
    const level = row.analogLevels[levelIndex];
    const bucketIndex = Math.floor(cursor / level.size);
    const min = level.mins[bucketIndex];
    const max = level.maxs[bucketIndex];
    if (level.unknowns ? level.unknowns[bucketIndex] : !Number.isFinite(min)) result.unknown = true;
    if (Number.isFinite(min) && min < result.min) {
      result.min = min;
      result.minIndex = analogExtremeSampleIndex(row, levelIndex, bucketIndex, true);
    }
    if (Number.isFinite(max) && max > result.max) {
      result.max = max;
      result.maxIndex = analogExtremeSampleIndex(row, levelIndex, bucketIndex, false);
    }
    cursor += level.size;
  }
  return result;
}

// Walk complete blocks of known or unknown samples, stopping before a change.
function analogRunEnd(row, first, end) {
  const known = Number.isFinite(row.samples[first]);
  let cursor = first + 1;
  while (cursor < end && Number.isFinite(row.samples[cursor]) === known) {
    let size = 1;
    for (let i = 1; i < row.analogLevels.length; i++) {
      const level = row.analogLevels[i];
      if (cursor % level.size || cursor + level.size > end) break;
      const index = cursor / level.size;
      if (known ? level.unknowns[index] : Number.isFinite(level.mins[index])) break;
      size = level.size;
    }
    cursor += size;
  }
  return cursor;
}

// Keep first/last, extrema and breaks in time order. The caller maps
// indices to either uniform samples or the actual times of sparse runs.
function visitAnalogBucket(row, firstIndex, nextIndex, point, unknown) {
  const stats = analogBucketStats(row, firstIndex, nextIndex);
  const early = Math.min(stats.minIndex, stats.maxIndex);
  const late = Math.max(stats.minIndex, stats.maxIndex);
  const mixed = stats.unknown && stats.minIndex >= 0;
  let cursor = firstIndex, gaps = 0;
  while (cursor < nextIndex) {
    const stop = mixed ? analogRunEnd(row, cursor, nextIndex) : nextIndex;
    const last = stop - 1;
    if (!Number.isFinite(row.samples[cursor])) {
      unknown(cursor, stop);
      // Bound work for alternating x/data within a pixel. Skip only after
      // a break, and never skip either extreme or the final sample.
      if (++gaps >= 2 && stop < nextIndex) {
        cursor = early >= stop ? early : late >= stop ? late : nextIndex - 1;
        continue;
      }
    } else {
      point(cursor);
      if (early > cursor && early < last) point(early);
      if (late > cursor && late < last && late !== early) point(late);
      if (last > cursor) point(last);
    }
    cursor = stop;
  }
}

function analogWindow(row, start, end, width, totalColumns, pack) {
  const { samples } = row;
  const step = rowSampleStep(row);
  const startIndex = clamp(Math.floor(start / step), 0, samples.length);
  const endIndex = clamp(Math.ceil(end / step), startIndex, samples.length);
  const span = endIndex - startIndex;
  const bucketCount = Math.min(span, windowPixelBudget(width));
  const decimated = span > bucketCount;
  const unknowns = [];
  // Write directly into the transferable buffer. Four points normally cover
  // both ends and extrema; mixed known/unknown buckets can need more.
  let numbers = pack && bucketCount >= 256
    ? new Float64Array(2 * Math.min(span, 4 * bucketCount)) : null;
  const pairs = numbers ? null : [];
  let used = 0;
  const point = index => {
    const value = samples[index];
    const column = index * step;
    if (!numbers) {
      pairs.push([column, Number.isFinite(value) ? value : null]);
      return;
    }
    if (used === numbers.length) {
      const larger = new Float64Array(used * 2);
      larger.set(numbers);
      numbers = larger;
    }
    numbers[used++] = column;
    numbers[used++] = Number.isFinite(value) ? value : NaN;
  };
  const unknown = (first, stop) => {
    appendAnalogUnknownRange(unknowns,
      analogSampleBoundary(row, first, samples.length, totalColumns),
      analogSampleBoundary(row, stop, samples.length, totalColumns));
    point(first);
    if (stop - first > 1) point(stop - 1);
  };
  if (decimated) {
    ensureAnalogLevels(row);
    let first = startIndex;
    for (let bucket = 1; bucket <= bucketCount; bucket++) {
      const stop = startIndex + Math.floor(span * bucket / bucketCount);
      visitAnalogBucket(row, first, stop, point, unknown);
      first = stop;
    }
  } else {
    for (let i = startIndex; i < endIndex; i++) {
      if (Number.isFinite(samples[i])) point(i);
      else unknown(i, i + 1);
    }
  }
  const sampleEnd = Math.min(end, sampledColumnCount(row), totalColumns);
  appendAnalogUnknownRange(unknowns, Math.max(start, sampledColumnCount(row)), end);
  const items = numbers
    ? { numbers: used === numbers.length ? numbers : numbers.slice(0, used), values: null, stride: 2 }
    : pairs;
  const data = { kind: 'points', items, unknowns, range: row.range,
    interpolation: row.stepInterpolation ? 'step' : 'linear', sampleEnd };
  // The window is half-open. Finish the last visible segment without
  // adding a sample to the buffer or drawing into an unknown interval.
  if (!row.stepInterpolation && endIndex > startIndex && Number.isFinite(samples[endIndex - 1])) {
    const left = samples[endIndex - 1], right = samples[endIndex];
    data.endValue = Number.isFinite(right)
      ? interpolateAnalog(left, right, sampleEnd / step - (endIndex - 1)) : left;
  }
  if (decimated) Object.assign(data, { decimated, bucketCount });
  return data;
}

function sparseAnalogValueAt(row, column) {
  if (column < 0) return Number.NaN;
  const index = findFirstSegment(row.segments, column);
  return column >= (row.segments.at(index)?.start ?? Infinity) ? row.sparseAnalog[index] : Number.NaN;
}

function interpolateAnalog(left, right, fraction) {
  if (fraction <= 0) return left;
  if (fraction >= 1) return right;
  const delta = right - left;
  // Finite endpoints of opposite sign can have an infinite difference.
  return Number.isFinite(delta) ? left + delta * fraction
    : left * (1 - fraction) + right * fraction;
}

function sparseAnalogWindow(row, start, end, width) {
  const items = [], unknowns = [], runs = row.segments;
  const first = findFirstSegment(runs, start);
  // Rendering uses exact half-open intervals, unlike cursor edge snapping.
  function stopBefore(time) {
    const index = findFirstSegment(runs, time);
    return runs.at(index)?.start < time ? index + 1 : index;
  }
  const stop = stopBefore(end);
  const pixels = windowPixelBudget(width);
  const decimated = stop - first > pixels;
  const step = rowSampleStep(row);
  function unknown(i, next) {
    const from = Math.max(start, runs.at(i).start);
    items.push([from, null]);
    appendAnalogUnknownRange(unknowns, from, Math.min(end, runs.at(next - 1).end));
  }
  function point(i) {
    const run = runs.at(i), value = row.sparseAnalog[i];
    if (!Number.isFinite(value)) return unknown(i, i + 1);
    const from = Math.max(start, run.start), to = Math.min(end, run.end);
    const next = row.sparseAnalog[i + 1];
    const ramp = !row.stepInterpolation && Number.isFinite(next) && runs.at(i + 1).start === run.end;
    const holdEnd = ramp ? run.end - step : run.end;
    const at = x => ramp && x > holdEnd ? interpolateAnalog(value, next, (x - holdEnd) / step) : value;
    items.push([from, at(from)]);
    if (holdEnd > from && holdEnd < to) items.push([holdEnd, value]);
    if (!decimated || !ramp || to === end) items.push([to, at(to)]);
  }
  if (decimated) {
    // Index changes, not cycles: a long initial x or a held value costs
    // one entry. Group by time so a distant cluster keeps its true position.
    const index = row.sparseIndex ||= { samples: row.sparseAnalog, analogLevels: [] };
    ensureAnalogLevels(index);
    const span = end - start;
    for (let i = first; i < stop;) {
      const pixel = Math.max(0, Math.floor((runs.at(i).start - start) / span * pixels));
      const boundary = start + (pixel + 1) / pixels * span;
      const next = clamp(stopBefore(boundary), i + 1, stop);
      visitAnalogBucket(index, i, next, point, unknown);
      i = next;
    }
  } else {
    for (let i = first; i < stop; i++) point(i);
  }
  const covered = stop > first ? Math.min(end, runs.at(stop - 1).end) : start;
  appendAnalogUnknownRange(unknowns, covered, end);
  return { kind: 'points', interpolation: 'linear', items, unknowns, range: row.range, sampleEnd: covered, decimated };
}

function delayedRowWindow(row, start, end, width, mode, total, busFormat, delay, sourceLength, options = {}) {
  if (!delay && mode === 'bus' && options.type === 'compare-window' && options.packWindow
      && options.compactBusSegments && options.omitBusDecorations) {
    const items = packedComparisonSamples(row, start, end, width, busFormat);
    if (items) return { kind: 'segments', items };
  }
  const analog = mode === 'analog' && (row.samples || row.sparseAnalog);
  const render = (from, to, pixels) => row.sparseAnalog && mode === 'analog'
    ? sparseAnalogWindow(row, from, to, pixels)
    : analog ? analogWindow(row, from, to, pixels, Math.max(1, total - delay), options.packWindow)
      : rowSegmentsInWindow(row, from, to, pixels, mode, busFormat, options);
  if (!delay) return render(start, end, width);
  const first = Math.max(start, delay);
  const last = Math.min(end, sourceLength + delay);
  const valid = last > first;
  const data = valid ? render(first - delay, last - delay, width * (last - first) / (end - start))
    : { kind: analog ? 'points' : 'segments', items: [], interpolation: row.stepInterpolation ? 'step' : 'linear' };
  if (analog) {
    const unknowns = [];
    if (!valid && delay > 0) appendAnalogUnknownRange(unknowns, start, end);
    else if (valid) {
      appendAnalogUnknownRange(unknowns, start, first);
      const packed = data.items.numbers;
      if (packed) {
        for (let i = 0; i < packed.length; i += 2) packed[i] += delay;
      } else {
        for (const item of data.items) item[0] += delay;
      }
      for (const [left, right] of data.unknowns || []) {
        appendAnalogUnknownRange(unknowns, Math.max(first, left + delay), Math.min(last, right + delay));
      }
      if (delay > 0) appendAnalogUnknownRange(unknowns, last, end);
      data.sampleEnd += delay;
    }
    data.unknowns = unknowns;
    return data;
  }
  if (data.items.busLabels) {
    data.items.delay = delay;
    if (first > start) data.items.leading = { start, end: first, unknown: true };
    if (delay > 0 && last < end) data.items.trailing = { start: last, end, unknown: true };
    return data;
  }
  for (const item of data.items) {
    item.start += delay;
    item.end += delay;
    if (Number.isFinite(item.eventStart)) item.eventStart += delay;
    if (Number.isFinite(item.eventEnd)) item.eventEnd += delay;
  }
  const unknown = (start, end) => data.kind === 'buckets'
    ? { start, end, unknown: true }
    : { start, end, kind: 'digital', state: 'x', value: 'x' };
  if (!valid && delay > 0) data.items.push(unknown(start, end));
  else if (valid) {
    if (first > start) data.items.unshift(unknown(start, first));
    if (delay > 0 && last < end) data.items.push(unknown(last, end));
  }
  if (data.gaps) data.gaps = data.gaps.map((column) => column + delay);
  if (data.clockEdges) data.clockEdges = data.clockEdges.map((edge) => ({ ...edge, column: edge.column + delay }));
  return data;
}

async function createWindow(payload, session = activeSession, comparisonCancelled) {
  if (!session) throw new Error('Scope session has not been prepared');
  const lifecycle = sessionGeneration;
  const generation = Math.max(0, Math.floor(finiteNumber(payload.windowGeneration) || 0));
  // Comparisons own their snapshots. A reload in the main scope must not
  // cancel a comparison frame that may be showing two unrelated documents.
  const cancelled = comparisonCancelled || (() => lifecycle !== sessionGeneration || generation < latestWindowGeneration);
  const total = session.totalColumns;
  const start = clamp(finiteNumber(payload.start) || 0, 0, Math.max(0, total - 1e-6));
  const end = clamp(finiteNumber(payload.end) || total, start + 1e-6, total);
  const width = clamp(Math.floor(finiteNumber(payload.width) || 1000), 32, 8192);
  const rowStart = clamp(Math.floor(finiteNumber(payload.rowStart) || 0), 0, session.rows.length);
  const rowEnd = clamp(
    Math.ceil(finiteNumber(payload.rowEnd) || session.rows.length),
    rowStart,
    session.rows.length
  );
  const hasRequestedRows = Array.isArray(payload.rowIndices);
  const requestedRows = hasRequestedRows
    ? Array.from(new Set(payload.rowIndices.map((value) => Math.floor(Number(value)))
      .filter((value) => Number.isInteger(value)
        && value >= 0
        && value < session.rows.length)))
    : null;
  const rowIndices = requestedRows || Array.from(
    { length: Math.max(0, rowEnd - rowStart) },
    (_value, index) => rowStart + index
  );
  const hiddenArrays = new Set(payload.hiddenArrayElements || []);
  const filteredRows = new Set(payload.filteredRows || []);
  const rows = [];
  // Yield by elapsed work, not every two rows: timer clamping alone used to
  // cost several frames for a tall viewport of cheap, compressed rows.
  const sliceBudget = comparisonCancelled ? 8 : 5;
  // Only the background refill can accept a prefix and request the rest.
  // Bound both computation and the size of each reply, including packed data.
  const partial = payload.allowPartialRows && payload.windowPriority === 'background' && !comparisonCancelled;
  const itemCount = data => data.items?.numbers?.length ?? data.items?.length ?? 0;
  let remainingItems = 32768;
  let sliceStarted = performance.now();
  for (let rowOffset = 0; rowOffset < rowIndices.length; rowOffset += 1) {
    if (cancelled()) {
      return {
        cancelled: true,
        generation,
        latestGeneration: latestWindowGeneration,
        start,
        end,
        width,
        rowStart,
        rowEnd,
        rows: []
      };
    }
    if (partial && rows.length) {
      const data = rows[rows.length - 1].data;
      remainingItems -= data.series
        ? data.series.reduce((size, entry) => size + itemCount(entry.data), 0)
        : itemCount(data);
      if (remainingItems <= 0 || performance.now() - sliceStarted >= sliceBudget) break;
    }
    const index = rowIndices[rowOffset];
    if (filteredRows.has(index)) continue;
    const row = session.rows[index];
    const array = row.arrayGroup;
    if (array && (array.index < 0 || hiddenArrays.has(array.anchor))) {
      rows.push({
        index, mode: 'bus',
        data: array.index < 0
          ? packedArrayWindow(session.arrays.get(index), start, end, width, total, session)
          : { kind: 'segments', items: [], packedArray: true }
      });
      continue;
    }
    const mode = row.multiWave
      ? 'analog'
      : (payload.modes && payload.modes[index] || row.mode);
    if (row.multiWave) {
      const entries = multiWaveAnalogSeries(session, row, payload.analogFormats, payload.multiWaveHidden);
      const range = resolveAnalogDisplayRange(multiWaveRange(entries), payload.analogFormats?.[index] || row.analogFormat);
      const series = entries.map(({ source, sourceRow, analog }) => {
        const delay = multiWaveDelay(session, row, sourceRow);
        const data = delayedRowWindow(analog, start, end, width, 'analog', total, null,
          delay, sourceLengthForDelay(sourceRow, session, delay));
        if (source.scale !== 1 && data.kind === 'points') {
          for (const point of data.items) point[1] = scaledMultiWaveValue(point[1], source.scale);
          if (Number.isFinite(data.endValue)) data.endValue = scaledMultiWaveValue(data.endValue, source.scale);
        }
        data.range = range;
        return {
          name: source.name,
          rowId: source.rowId,
          sourceRowIndex: source.rowIndex,
          data
        };
      });
      rows.push({
        index,
        mode: 'analog',
        data: { kind: 'multi-analog', range, series }
      });
    } else {
      const analogRow = mode === 'analog'
        ? analogRowForFormat(row, payload.analogFormats && payload.analogFormats[index])
        : row;
      const delay = rowDelay(session, row);
      const data = delayedRowWindow(analogRow, start, end, width, mode, total,
        payload.busFormats && payload.busFormats[index] || row.busFormat, delay, sourceLengthForDelay(row, session, delay),
        payload);
      if (mode === 'analog') data.range = resolveAnalogDisplayRange(analogRow.range,
        payload.analogFormats && payload.analogFormats[index] || row.analogFormat);
      rows.push({ index, mode, data });
    }
    if (!partial && rowOffset + 1 < rowIndices.length && performance.now() - sliceStarted >= sliceBudget) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      sliceStarted = performance.now();
    }
  }
  return { cancelled: false, generation, start, end, width, rowStart, rowEnd, rows };
}

function segmentAt(row, column) {
  const index = findFirstSegment(row.segments, column);
  return row.segments.at(Math.min(index, row.segments.length - 1));
}

function singleFormulaSamplePhase(row) {
  const formula = row.formula;
  if (!formula || !formula.valid) return -1;
  const cycle0 = !!String(formula.cycle0 || '').trim();
  const cycle05 = !!String(formula.cycle05 || '').trim();
  return cycle0 === cycle05 ? -1 : (cycle0 ? 0 : 1);
}

function cacheAnalogRow(row, key, derived) {
  const cache = row.analogCache;
  if (cache) {
    if (cache.size >= 2) cache.delete(cache.keys().next().value);
    cache.set(key, derived);
  }
  return derived;
}

function useStepInterpolation(row, format) {
  return format.interpolation === 'discrete' || hasClockRanges(row);
}

function analogRowForFormat(row, requestedFormat) {
  const format = normalizeAnalogFormat(requestedFormat || row.analogFormat, 'unsigned');
  const stepInterpolation = useStepInterpolation(row, format);
  const formulaPhase = singleFormulaSamplePhase(row);
  const singleFormulaPhase = formulaPhase >= 0;
  const sourceValues = Array.isArray(row.scopeValues) ? row.scopeValues : null;
  const rawSamples = !sourceValues && !row.changePoints && row.samples?.length ? row.samples : null;
  if (rawSamples && format.type === 'float' && !singleFormulaPhase) {
    return Object.assign({}, row, {
      stepInterpolation,
      analogFormat: format
    });
  }
  const key = format.type + ':' + format.bitWidth + ':' + format.fractionalBits + ':' + format.interpolation;
  if (row.analogCache && row.analogCache.has(key)) return row.analogCache.get(key);
  // Long periods and leading offsets must not allocate a sample per absent cycle.
  const sparseWave = row.waveTiming && row.waveTiming.end > 4 * row.segments.length * rowSampleStep(row);
  const sparsePoints = row.changePoints && (row.source.scope?.sparseImport
    || (!sourceValues && row.changePoints.totalSamples > 4 * row.segments.length));
  if ((!row.formula && (sparseWave || sparsePoints))
      || (row.formula && sparsePoints && row.changePoints.totalSamples >= 262144)) {
    let segments = row.segments;
    let sparseAnalog = Float64Array.from(segments, (run) => parseAnalogValueNormalized(run.value, format));
    if (singleFormulaPhase && !stepInterpolation) {
      // The missing half-sample differs from a held bus only immediately
      // before a change. Split that half-cycle, not the entire duration.
      const runs = [], values = [];
      for (let i = 0; i < segments.length; i++) {
        const run = segments[i], left = sparseAnalog[i], right = sparseAnalog[i + 1];
        if (i + 1 < segments.length && Number.isFinite(left) && left !== right) {
          const middle = run.end - 0.5;
          if (middle > run.start) {
            runs.push({ start: run.start, end: middle });
            values.push(left);
          }
          runs.push({ start: middle, end: run.end });
          values.push(left / 2 + right / 2);
        } else {
          runs.push(run);
          values.push(left);
        }
      }
      segments = runs;
      sparseAnalog = Float64Array.from(values);
    }
    const derived = { ...row, segments, sparseAnalog, stepInterpolation, range: analogRange(sparseAnalog), analogFormat: format };
    return cacheAnalogRow(row, key, derived);
  }
  const changePointSamples = !sourceValues && row.changePoints
    ? numericSamplesFromChangePoints(row.changePoints, format)
    : null;
  const values = sourceValues || rawSamples;
  const waveEnd = row.waveTiming?.end ?? row.wave.length;
  const sampleStep = values || changePointSamples || row.waveTiming
    ? rowSampleStep(row)
    : (hasClockRanges(row) ? 0.5 : 1);
  const samples = changePointSamples || new Float64Array(values
    ? Math.max(1, values.length)
    : Math.max(1, Math.ceil(waveEnd / sampleStep)));
  if (values) {
    const exact = rawSamples && format.type !== 'float' ? row.exactSamples : null;
    for (let index = 0; index < values.length; index++) {
      const value = values[index];
      // Convert exact wide integers before applying the requested bit width.
      const token = exact?.[index];
      samples[index] = parseAnalogValueNormalized(
        token && !Number.isSafeInteger(value) && Number.isInteger(value) ? token : value, format);
    }
  } else if (row.segments instanceof DigitalRuns) {
    const { codes, starts } = row.segments;
    const levels = Array.from(digitalStates, state => parseAnalogValueNormalized(state, format));
    let run = 0;
    for (let i = 0; i < samples.length; i++) {
      if (starts[run + 1] <= i * sampleStep) run++;
      samples[i] = levels[codes[run]];
    }
  } else if (!changePointSamples) {
    samples.fill(Number.NaN);
    const sourceLength = Math.min(
      samples.length,
      Math.ceil(waveEnd / sampleStep)
    );
    let segmentIndex = 0;
    for (let sampleIndex = 0; sampleIndex < sourceLength; sampleIndex += 1) {
      const column = sampleIndex * sampleStep;
      while (segmentIndex < row.segments.length
          && row.segments[segmentIndex].end <= column + 1e-7) {
        segmentIndex += 1;
      }
      const segment = row.segments[Math.min(segmentIndex, row.segments.length - 1)];
      if (!segment) continue;
      samples[sampleIndex] = parseAnalogValueNormalized(
        segment.kind === 'bus' ? segment.value : segment.state,
        format
      );
    }
  }
  if (singleFormulaPhase && !stepInterpolation) {
    const emptyPhase = 1 - formulaPhase;
    // Missing formula phases have no sample: interpolate only between real samples.
    for (let index = emptyPhase; index < samples.length; index += 2) {
      const left = index > 0 ? samples[index - 1] : Number.NaN;
      const right = index + 1 < samples.length ? samples[index + 1] : left;
      samples[index] = Number.isFinite(left) && Number.isFinite(right)
        ? left / 2 + right / 2
        : Number.NaN;
    }
  }
  const derived = Object.assign({}, row, {
    samples,
    sampleStep,
    stepInterpolation,
    analogLevels: [],
    range: analogRange(samples),
    analogFormat: format
  });
  return cacheAnalogRow(row, key, derived);
}

function labelPoints(payload) {
  if (!activeSession) return [];
  const formats = payload.analogFormats || {}, points = [];
  (payload.queries || []).forEach(query => {
    const row = activeSession.rows[query.rowIndex], column = finiteNumber(query.column);
    if (!row || column == null || column < 0 || column >= activeSession.totalColumns) return;
    const series = row.multiWave
      ? multiWaveAnalogSeries(activeSession, row, formats, payload.multiWaveHidden) : null;
    const range = series ? multiWaveRange(series) : null;
    const sources = series
      ? series.filter(({ source }) => !Array.isArray(query.sources) || query.sources.includes(source.rowId))
      : [{ sourceRow: row, source: null, analog: analogRowForFormat(row, formats[row.index]) }];
    sources.forEach(entry => {
      const { analog, sourceRow, source } = entry;
      const delay = source ? multiWaveDelay(activeSession, row, sourceRow) : rowDelay(activeSession, row);
      const step = rowSampleStep(analog), position = (column - delay) / step, index = Math.floor(position);
      if (index < 0 || (!analog.sparseAnalog && (!analog.samples || index >= analog.samples.length))) return;
      const left = analog.sparseAnalog ? sparseAnalogValueAt(analog, index * step) : analog.samples[index];
      const right = analog.sparseAnalog ? sparseAnalogValueAt(analog, (index + 1) * step) : analog.samples[index + 1];
      const fraction = position - index;
      if (!Number.isFinite(left)) return;
      const rawValue = analog.stepInterpolation || !Number.isFinite(right) ? left : left * (1 - fraction) + right * fraction;
      const value = scaledMultiWaveValue(rawValue, source?.scale ?? 1);
      if (value == null) return;
      points.push({ id: query.id || '', rowIndex: row.index, rowId: row.rowId, column, value,
        sourceRowId: source ? source.rowId : '', name: source ? source.name : row.name,
        range: resolveAnalogDisplayRange(range || analog.range, formats[row.index] || row.analogFormat) });
    });
  });
  return points;
}

function clockSymbolAt(row, column) {
  const ranges = row.clockRanges || [];
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const range = ranges[middle];
    if (column < range.start) high = middle - 1;
    else if (column >= range.end) low = middle + 1;
    else return range.symbol;
  }
  return '';
}

function gapAtColumn(row, column) {
  const gaps = row.gaps || [];
  const target = column + 0.5;
  let low = 0;
  let high = gaps.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const difference = gaps[middle] - target;
    if (Math.abs(difference) < 1e-7) return true;
    if (difference < 0) low = middle + 1;
    else high = middle - 1;
  }
  return false;
}

function lttbIndexes(samples, threshold, timeAt) {
  const length = samples ? samples.length : 0;
  if (!length) return [];
  if (threshold >= length) return Array.from({ length }, (_, i) => i);
  if (threshold <= 2) {
    return threshold <= 1 ? [0] : [0, length - 1];
  }
  const sampled = [0];
  const every = (length - 2) / (threshold - 2);
  let a = 0;
  for (let bucket = 0; bucket < threshold - 2; bucket += 1) {
    const avgStart = Math.floor((bucket + 1) * every) + 1;
    const avgEnd = Math.min(length, Math.floor((bucket + 2) * every) + 1);
    let avgX = 0;
    let avgY = 0;
    let avgCount = 0;
    for (let index = avgStart; index < avgEnd; index += 1) {
      if (!Number.isFinite(samples[index])) continue;
      avgX += timeAt ? timeAt(index) : index;
      avgY += samples[index];
      avgCount += 1;
    }
    if (!avgCount) {
      avgX = timeAt ? (timeAt(avgStart) + timeAt(avgEnd - 1)) / 2 : (avgStart + avgEnd - 1) / 2;
      avgY = Number.isFinite(samples[a]) ? samples[a] : 0;
      avgCount = 1;
    }
    avgX /= avgCount;
    avgY /= avgCount;

    const rangeStart = Math.floor(bucket * every) + 1;
    const rangeEnd = Math.min(length - 1, Math.floor((bucket + 1) * every) + 1);
    const pointAX = timeAt ? timeAt(a) : a;
    const pointAY = Number.isFinite(samples[a]) ? samples[a] : 0;
    let maxArea = -1;
    let nextA = rangeStart;
    for (let index = rangeStart; index < rangeEnd; index += 1) {
      const pointY = Number.isFinite(samples[index]) ? samples[index] : pointAY;
      const area = Math.abs(
        (pointAX - avgX) * (pointY - pointAY)
        - (pointAX - (timeAt ? timeAt(index) : index)) * (avgY - pointAY)
      );
      if (area > maxArea) {
        maxArea = area;
        nextA = index;
      }
    }
    sampled.push(nextA);
    a = nextA;
  }
  sampled.push(length - 1);
  return sampled;
}

function evenlyReducedColumns(columns, target) {
  if (columns.length <= target) return columns.slice();
  if (target <= 1) return columns.length ? [columns[0]] : [];
  const selected = [];
  for (let index = 0; index < target; index += 1) {
    selected.push(columns[Math.round(index * (columns.length - 1) / (target - 1))]);
  }
  return Array.from(new Set(selected));
}

function distributedCandidateColumns(entries, target, rangeStart, rangeEnd) {
  if (target <= 0 || !entries.length) return [];
  const span = Math.max(1, rangeEnd - rangeStart);
  const buckets = new Array(target);
  entries.forEach((entry) => {
    const column = entry[0];
    const score = entry[1];
    const bucketIndex = clamp(
      Math.floor((column - rangeStart) * target / span),
      0,
      target - 1
    );
    const center = rangeStart + (bucketIndex + 0.5) * span / target;
    const distance = Math.abs(column - center);
    const previous = buckets[bucketIndex];
    if (!previous
        || score > previous.score
        || (score === previous.score && distance < previous.distance)
        || (score === previous.score && distance === previous.distance
          && column < previous.column)) {
      buckets[bucketIndex] = { column, score, distance };
    }
  });
  return buckets.filter(Boolean).map((entry) => entry.column);
}

function transitionRange(row, mode, start, end) {
  const events = transitionColumnsForMode(row, mode);
  return { events, first: firstEvent(events, start), stop: firstEvent(events, end) };
}

function addTransitionCandidates(row, mode, start, end, delay, budget, add, format) {
  const { events, first, stop } = transitionRange(row, mode, start - delay, end - delay);
  const count = stop - first;
  const limit = Math.max(32, budget * 2);
  if (count <= limit) {
    const continuous = mode === 'analog' && !useStepInterpolation(row, format || row.analogFormat);
    const step = rowSampleStep(row);
    for (let i = first; i < stop; i++) {
      add(events[i] + delay, 12000);
      if (continuous) add(events[i] + delay - step, 1100);
    }
  } else {
    // Sample adjacent edges in dense bursts so a regular clock cannot alias to one level.
    const pairs = Math.floor(limit / 2);
    for (let i = 0; i < pairs; i++) {
      const index = first + Math.floor(i * (count - 2) / (pairs - 1));
      add(events[index] + delay, 1000);
      add(events[index + 1] + delay, 1000);
    }
  }
}

// Sparse inputs carry one value per run, not per cycle. Keep real timestamps
// when computing the triangle areas, including the run crossing the left edge.
function analogSlice(row, start, end, delay) {
  const step = rowSampleStep(row);
  if (row.sparseAnalog) {
    const runs = row.segments;
    const first = findFirstSegment(runs, start - delay);
    let stop = findFirstSegment(runs, end - delay);
    if (runs.at(stop)?.start < end - delay) stop++;
    return {
      values: row.sparseAnalog.subarray(first, stop),
      column: i => Math.max(start, runs.at(first + i).start + delay),
      last: i => Math.min(end, runs.at(first + i).end + delay) - step
    };
  }
  const first = clamp(Math.ceil((start - delay) / step), 0, row.samples.length);
  const stop = clamp(Math.ceil((end - delay) / step), first, row.samples.length);
  return { values: row.samples.subarray(first, stop), column: i => (first + i) * step + delay };
}

function addAnalogCandidates(row, start, end, delay, budget, add) {
  const { values, column, last } = analogSlice(row, start, end, delay);
  if (!values.length) return;
  const changes = [];
  const limit = Math.max(32, budget * 2);
  let low = -1, high = -1;
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (changes.length <= limit && (!i || !Object.is(value, values[i - 1]))) changes.push(i);
    if (!Number.isFinite(value)) continue;
    if (low < 0 || value < values[low]) low = i;
    if (high < 0 || value > values[high]) high = i;
  }
  if (low < 0) return;
  const step = rowSampleStep(row);
  if (changes.length <= limit) {
    for (const index of changes) {
      const x = column(index);
      add(x, 11000);
      // Hold the previous level up to the sample preceding a narrow pulse.
      if (!row.stepInterpolation) add(x - step, 1100);
    }
  } else {
    for (const i of lttbIndexes(values, Math.min(values.length, budget), last ? column : null)) {
      add(column(i), 700);
    }
  }
  // LTTB can pick only one candidate in a bucket containing both extremes.
  for (const i of [low, high]) {
    const x = column(i);
    add(x, 14000);
    if (low !== high) {
      add(x - step, 1100);
      add(x + step, 1100);
    }
  }
}

function simplifyStep(session, method) {
  if (method === 'uniform') return 1;
  return session.rows.some(row => comparisonStep(row, session) === 0.5) ? 0.5 : 1;
}

function chooseColumns(payload, rangeStart, rangeEnd, step) {
  const { targetPoints, lockedColumns, modes, analogFormats } = payload;
  const method = payload.method || 'event-preserving';
  const length = (rangeEnd - rangeStart) / step;
  const target = Math.min(length, Math.max(2, Math.floor(finiteNumber(targetPoints) || 100)));
  // Every retained point expands into values, labels, decorations and an editable
  // snapshot for each row. Reject oversized requests before allocating any of it.
  const limit = Math.min(1000000, Math.floor(2000000 / Math.max(1, activeSession.rows.length)));
  if (target > limit) throw new Error('简化数据量过大，请缩小范围或将目标点数设为 ' + limit + ' 以内');
  const locked = new Set((lockedColumns || []).filter(column =>
    Number.isFinite(column) && column >= rangeStart && column < rangeEnd));
  if (locked.size > target) throw new Error('所选范围有 ' + locked.size + ' 个保留关键点，请增加目标点数或取消部分关键点');
  if (target === length && Array.from(locked).every(column => Number.isInteger(column / step))) {
    return Array.from({ length }, (_, i) => rangeStart + i * step);
  }

  const includeTransitions = method === 'event-preserving' || method === 'transitions';
  const includeAnalog = method === 'event-preserving' || method === 'lttb';
  const scores = new Map();
  function add(column, score) {
    if (column >= rangeStart && column < rangeEnd && !locked.has(column)) {
      scores.set(column, Math.max(scores.get(column) || 0, score));
    }
  }
  add(rangeStart, 16000);
  add(rangeEnd - step, 16000);

  const budget = Math.max(8, Math.floor(target / Math.max(1, activeSession.rows.length)));
  activeSession.rows.forEach(row => {
    const mode = modes?.[row.index] || row.mode;
    const delay = rowDelay(activeSession, row);
    if (row.multiWave) return; // Its components already participate on their own rows.
    if (includeAnalog && mode === 'analog') {
      const analog = analogRowForFormat(row, analogFormats?.[row.index]);
      addAnalogCandidates(analog, rangeStart, rangeEnd, delay, budget, add);
    } else if (includeTransitions) {
      addTransitionCandidates(row, mode, rangeStart, rangeEnd, delay, budget, add, analogFormats?.[row.index]);
    } else return;
    // A shorter signal becomes unknown before the end of this snapshot.
    const end = comparisonLength(row, activeSession);
    if (end > rangeStart && end < rangeEnd) add(end, 11000);
  });

  for (let i = 0; i < target; i++) {
    add(rangeStart + Math.round(i * (length - 1) / (target - 1)) * step, 300);
  }
  const entries = Array.from(scores).sort((a, b) => a[0] - b[0]);
  const selected = new Set(locked);
  // Allocate the strongest candidates first. Spread ties over time, never
  // displace a locked point with an end point or another signal's events.
  const tiers = new Map();
  for (const [column, score] of entries) {
    if (score < 10000) continue;
    if (!tiers.has(score)) tiers.set(score, []);
    tiers.get(score).push(column);
  }
  for (const score of [...tiers.keys()].sort((a, b) => b - a)) {
    if (selected.size === target) break;
    for (const col of evenlyReducedColumns(tiers.get(score), target - selected.size)) selected.add(col);
  }
  if (selected.size < target) {
    const candidates = entries.filter(([, score]) => score < 10000);
    for (const col of distributedCandidateColumns(candidates, target - selected.size, rangeStart, rangeEnd)) {
      selected.add(col);
    }
    // Several important points can share one bucket. Fill remaining slots
    // by score before considering additional uniform samples.
    if (selected.size < target) {
      for (const [col] of candidates.sort((a, b) => b[1] - a[1])) {
        selected.add(col);
        if (selected.size === target) break;
      }
    }
  }
  return Array.from(selected).sort((a, b) => a - b);
}

function displayStateAtColumn(row, column, mode, analogFormat, session = activeSession, delay = rowDelay(session, row), hidden, formats) {
  if (row.multiWave) {
    return visibleMultiWaveSources(session, row, hidden).map((source) => {
      const sourceRow = session.rows[source.rowIndex];
      const value = scaledMultiWaveValue(displayStateAtColumn(
        sourceRow, column, 'analog', formats?.[source.rowIndex] || sourceRow.analogFormat,
        session, multiWaveDelay(session, row, sourceRow)
      ), source.scale);
      return source.name + '=' + (value == null ? 'x' : String(value));
    }).join(' · ');
  }
  const raw = column - delay;
  if (raw < 0 || raw >= sourceLengthForDelay(row, session, delay)) return mode === 'digital' ? 'x' : null;
  return stateAtColumn(row, raw, mode, analogFormat, session);
}

function stateAtColumn(row, column, mode, analogFormat, session = activeSession) {
  if (mode === 'analog') {
    const singleFormulaPhase = singleFormulaSamplePhase(row) >= 0;
    if (!singleFormulaPhase && Array.isArray(row.scopeValues) && row.scopeValues.length) {
      const index = Math.floor((Math.max(0, column) + 1e-9) / rowSampleStep(row));
      if (index < 0 || index >= row.scopeValues.length) return null;
      const format = normalizeAnalogFormat(analogFormat || row.analogFormat, 'unsigned');
      const directValue = parseAnalogValueNormalized(row.scopeValues[index], format);
      return Number.isFinite(directValue) ? directValue : null;
    }
    const analogRow = analogRowForFormat(row, analogFormat);
    if (analogRow.sparseAnalog) {
      const value = sparseAnalogValueAt(analogRow, column);
      return Number.isFinite(value) ? value : null;
    }
    const index = sampleIndexForColumn(analogRow, column);
    const value = analogRow.samples[index];
    return Number.isFinite(value) ? value : null;
  }
  const segment = segmentAt(row, column + 1e-7);
  if (row.samples && row.samples.length) {
    const sampleIndex = discreteSampleIndexForColumn(row, column);
    const sample = sampleIndex >= 0 ? row.samples[sampleIndex] : Number.NaN;
    if (mode === 'digital') {
      return Number.isFinite(sample) && (sample === 0 || sample === 1)
        ? String(sample)
        : 'x';
    }
    if (mode === 'bus') {
      if (!Number.isFinite(sample)) return null;
      return String(busSample(row, sampleIndex));
    }
  }
  if (!segment) return mode === 'bus' ? null : 'x';
  if (mode === 'bus') {
    return segment.kind === 'bus'
      ? String(segment.value == null ? '' : segment.value)
      : (normalizedDigitalState(segment.state, 'x') === 'x'
          ? null
          : normalizedDigitalState(segment.state, 'x'));
  }
  return normalizedDigitalState(segment.state, 'x');
}

function inspectCursor(payload) {
  if (!activeSession) throw new Error('Scope session has not been prepared');
  const column = clamp(
    finiteNumber(payload.column) || 0,
    0,
    lastCursorColumn(activeSession.totalColumns)
  );
  const modes = payload.modes || {};
  const busFormats = payload.busFormats || {};
  const analogFormats = payload.analogFormats || {};
  const filteredRows = new Set(payload.filteredRows || []);
  const rows = Array.isArray(payload.rowIndices)
    ? payload.rowIndices.map(index => activeSession.rows[index])
    : activeSession.rows;
  return {
    column,
    rows: rows.filter(row => row && !filteredRows.has(row.index)).map((row) => {
      if (row.arrayGroup?.index < 0) {
        const group = activeSession.arrays.get(row.arrayGroup.anchor);
        return {
          index: row.index, mode: 'bus', value: 'arr',
          arrayValues: group.members.map((member) => scopeArraySample(member, column, activeSession))
        };
      }
      const mode = modes[row.index] || row.mode;
      const value = displayStateAtColumn(row, column, mode, analogFormats[row.index],
        activeSession, undefined, payload.multiWaveHidden, analogFormats);
      return {
        index: row.index,
        mode,
        value: mode === 'bus'
          ? formatMappedBusValue(
            value,
            busFormats[row.index] || row.busFormat,
            row.valueTable
          )
          : value,
        symbol: mode === 'digital' ? clockSymbolAt(row, column - rowDelay(activeSession, row)) : ''
      };
    })
  };
}

function sampleTransitionKey(value, mode) {
  if (!Number.isFinite(value)) return null;
  if (mode === 'digital') {
    return value === 0 || value === 1 ? value : null;
  }
  return value;
}

function transitionColumnsForMode(row, mode) {
  if (row.multiWave && activeSession) {
    if (Array.isArray(row.multiWaveTransitions)) return row.multiWaveTransitions;
    const columns = [];
    row.multiWave.sources.forEach((source) => {
      const sourceRow = activeSession.rows[source.rowIndex];
      if (!sourceRow) return;
      transitionColumnsForMode(sourceRow, 'analog').forEach((column) => columns.push(column));
    });
    row.multiWaveTransitions = Array.from(new Set(columns)).sort((left, right) => left - right);
    return row.multiWaveTransitions;
  }
  if (!row.samples || !row.samples.length) return row.transitions || [];
  const exact = mode === 'bus' && row.exactSamples;
  const cacheKey = exact ? 'exact' : mode === 'digital' ? 'digital' : 'numeric';
  if (row.sampleTransitionCache && row.sampleTransitionCache.has(cacheKey)) {
    return row.sampleTransitionCache.get(cacheKey);
  }
  const transitions = [];
  if (row.initialTransition !== false) transitions.push(0);
  let previous = exact?.[0] ?? sampleTransitionKey(row.samples[0], mode);
  for (let index = 1; index < row.samples.length; index += 1) {
    const current = exact?.[index] ?? sampleTransitionKey(row.samples[index], mode);
    if (current !== previous) transitions.push(sampleColumn(row, index));
    previous = current;
  }
  if (row.sampleTransitionCache) row.sampleTransitionCache.set(cacheKey, transitions);
  return transitions;
}

// At large absolute cycles, adding an epsilon can leave the column unchanged.
// Choose the inclusive/exclusive bound explicitly for either search direction.
function directionalIndex(count, columnAt, column, direction, includeStart) {
  const upperBound = (direction > 0) !== !!includeStart;
  let low = 0, high = count;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    const difference = columnAt(middle) - column;
    if (upperBound ? difference <= 1e-7 : difference < -1e-7) low = middle + 1;
    else high = middle;
  }
  return direction > 0 ? low : low - 1;
}

function directionalSortedColumn(transitions, column, direction, includeStart = false) {
  const index = directionalIndex(transitions.length, i => transitions[i], column, direction, includeStart);
  return transitions[index] ?? null;
}

function nearestSortedColumn(columns, column) {
  if (!columns || !columns.length) return null;
  let low = 0;
  let high = columns.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (columns[middle] < column) low = middle + 1;
    else high = middle;
  }
  if (low <= 0) return columns[0];
  if (low >= columns.length) return columns[columns.length - 1];
  const before = columns[low - 1];
  const after = columns[low];
  return Math.abs(column - before) <= Math.abs(after - column) ? before : after;
}

function segmentMatchesValue(segment, mode, target) {
  if (mode === 'bus') return String(segment.value == null ? '' : segment.value) === target;
  return normalizedDigitalState(segment.state, 'x') === target;
}

function segmentValueColumn(row, column, direction, mode, target) {
  const epsilon = 1e-7;
  if (direction > 0) {
    let index = findFirstSegment(row.segments, column + epsilon);
    for (; index < row.segments.length; index += 1) {
      const segment = row.segments.at(index);
      if (segment.start <= column + epsilon) continue;
      if (segmentMatchesValue(segment, mode, target)) return segment.start;
    }
    return null;
  }
  let index = findFirstSegment(row.segments, Math.max(0, column - epsilon));
  if (index >= row.segments.length) index = row.segments.length - 1;
  for (; index >= 0; index -= 1) {
    const segment = row.segments.at(index);
    if (segment.start >= column - epsilon) continue;
    if (segmentMatchesValue(segment, mode, target)) return segment.start;
  }
  return null;
}

function analogValueColumn(row, column, direction, target, analogFormat, session) {
  const targetNumber = finiteNumber(target);
  if (targetNumber == null) return null;
  const analogRow = analogRowForFormat(row, analogFormat);
  if (analogRow.sparseAnalog) {
    return conditionEdgeColumn(conditionSeries(row, 'analog', analogFormat), column, direction,
      (value) => Number.isFinite(value) && matchesAnalogReadout(value, targetNumber));
  }
  if (!analogRow.samples || !analogRow.samples.length) return null;
  const step = direction > 0 ? 1 : -1;
  const currentIndex = clamp(
    Math.floor((finiteNumber(column) || 0) / rowSampleStep(analogRow)),
    direction > 0 ? -1 : 0,
    analogRow.samples.length
  );
  for (
    let index = currentIndex + step;
    index >= 0 && index < analogRow.samples.length;
    index += step
  ) {
    const value = analogRow.samples[index];
    if (!Number.isFinite(value) || !matchesAnalogReadout(value, targetNumber)) continue;
    return sampleColumn(analogRow, index);
  }
  return null;
}

function segmentConditionValue(segment, mode) {
  if (mode === 'bus') return String(segment.value == null ? '' : segment.value);
  return normalizedDigitalState(segment.state, 'x');
}

function snapCursor(payload) {
  if (!activeSession) throw new Error('Scope session has not been prepared');
  const rowIndex = clamp(
    Math.floor(finiteNumber(payload.rowIndex) || 0),
    0,
    Math.max(0, activeSession.rows.length - 1)
  );
  const row = activeSession.rows[rowIndex];
  if (!row) return { rowIndex: 0, column: 0, source: 'column' };
  const cursorStep = sessionCursorStep(activeSession);
  const maximum = lastCursorColumn(activeSession.totalColumns, cursorStep);
  const column = clamp(finiteNumber(payload.column) || 0, 0, maximum);
  const mode = payload.mode || row.mode;
  const candidates = [];

  if (mode !== 'analog') {
    const delay = rowDelay(activeSession, row);
    const transition = nearestSortedColumn(transitionColumnsForMode(row, mode), column - delay);
    if (transition != null) candidates.push({ column: transition + delay, source: 'transition' });
  }

  candidates.push({
    column: clamp(Math.round(column / cursorStep) * cursorStep, 0, maximum),
    source: cursorStep <= 0.5 + 1e-9 ? 'half-cycle' : 'cycle'
  });
  const valid = candidates.filter((candidate) => (
    Number.isFinite(candidate.column)
    && candidate.column >= 0
    && candidate.column <= maximum
  ));
  valid.sort((left, right) => (
    Math.abs(left.column - column) - Math.abs(right.column - column)
  ));
  const selected = valid[0] || { column: 0, source: 'column' };
  return {
    rowIndex,
    requestedColumn: column,
    column: selected.column,
    source: selected.source
  };
}

// The displayed bus may come from samples alone, with no corresponding WaveDrom
// cells. Keep compressed rows as runs, even for very large leading x regions.
function conditionSeries(row, mode, analogFormat, packed = false) {
  if (row.retainedSeries) return { ...row.retainedSeries };
  const analog = mode === 'analog' ? analogRowForFormat(row, analogFormat) : null;
  // Match scopeArraySample's preference for the source over decoded samples.
  const rawSegments = packed && (row.scopeValues || row.changePoints);
  const samples = analog ? analog.samples : rawSegments ? null : row.samples;
  if (samples?.length && !analog?.sparseAnalog) {
    const step = rowSampleStep(analog || row);
    const runs = row.sampleTransitionCache.get('runs');
    if (runs && (mode === 'bus' || (analog && samples === row.samples))) {
      return {
        count: runs.length, step, end: samples.length * step, runs,
        indexAt: column => retainedPointIndex(runs, column),
        columnAt: index => runs[index],
        valueAt(index) {
          const value = samples[runs[index] / step];
          return analog || Number.isFinite(value) ? value : 'x';
        }
      };
    }
    return {
      count: samples.length, step, end: samples.length * step,
      indexAt: column => Math.floor(column / step),
      columnAt: index => index * step,
      valueAt(index) {
        const value = samples[index];
        if (analog) return value;
        if (!Number.isFinite(value) || (mode === 'digital' && value !== 0 && value !== 1)) return 'x';
        return mode === 'bus' ? busSample(row, index) : String(value);
      }
    };
  }
  const segments = analog?.segments || row.segments;
  const packedDigital = segments instanceof DigitalRuns;
  return {
    count: segments.length, segments,
    step: row.changePoints || row.scopeValues ? rowSampleStep(row) : rowCursorStep(row),
    end: segments.at(-1)?.end || 0,
    indexAt: column => findFirstSegment(segments, column),
    columnAt: index => packedDigital ? segments.starts[index] : segments[index].start,
    valueAt: index => analog ? analog.sparseAnalog[index]
      : packedDigital ? digitalStates[segments.codes[index]] : segmentConditionValue(segments[index], mode)
  };
}

function conditionMatchesAt(series, column, end, test) {
  if (column < 0 || column >= end) return false;
  const index = series.indexAt(column);
  return column < series.end && index >= 0 && index < series.count && test(series.valueAt(index));
}

function conditionEdgeColumn(series, column, direction, test, matchFirst = false, includeStart = false) {
  const index = directionalIndex(series.count, series.columnAt, column, direction, includeStart);
  const start = matchFirst ? 0 : 1;
  const first = direction > 0 ? Math.max(start, index) : index;
  if (first < start || first >= series.count) return null;
  const read = test ? i => test(series.valueAt(i)) : series.valueAt;
  const initial = test ? false : undefined;
  let matched = direction > 0 ? (first > 0 ? read(first - 1) : initial) : read(first);
  for (let i = first; i >= start && i < series.count; i += direction) {
    const other = direction > 0 ? read(i) : i > 0 ? read(i - 1) : initial;
    const changed = matched !== other;
    if (changed && (!test || (direction > 0 ? other : matched))) return series.columnAt(i);
    matched = other;
  }
  return null;
}

function conditionSequenceColumn(series, column, direction, sequence, phase, end, includeStart) {
  // A formula with only one populated phase has one actual sample per cycle.
  const step = phase < 0 ? series.step : 1;
  const origin = phase < 0 ? 0 : phase * 0.5;
  const last = Math.ceil((Math.min(series.end, end) - origin) / step) - sequence.length;
  if (last < 0) return null;
  if (!Number.isSafeInteger(last + 1)) throw new Error('连续条件的采样范围超出可精确定位的上限');
  let start = directionalIndex(last + 1, index => origin + index * step, column, direction, includeStart);
  while (start >= 0 && start <= last) {
    let offset = 0;
    for (; offset < sequence.length; offset++) {
      const index = series.indexAt(origin + (start + offset) * step);
      if (sequence[offset](series.valueAt(index))) continue;
      // This same offset will keep failing until it leaves the current run.
      const run = series.segments?.at(index);
      if (!run && !series.runs) start += direction;
      else if (direction > 0) {
        const right = run ? run.end : series.runs[index + 1] ?? series.end;
        start = Math.ceil((right - origin) / step) - offset;
      } else {
        const left = run ? run.start : series.runs[index];
        start = Math.ceil((left - origin) / step) - offset - 1;
      }
      break;
    }
    if (offset === sequence.length) return origin + start * step;
  }
  return null;
}

function conditionRisingColumn(row, series, column, options, format, end, scale) {
  const {direction, mode, expression, bus, test, includeStart} = options;
  // The readout check already found this edge. Do not rescan a long prefix.
  if (direction > 0 && (test.firstColumn > column || (includeStart && test.firstColumn === column))) {
    return test.firstColumn;
  }
  const sequence = test.sequence.length > 1;
  const cache = row.conditionTransitionCache || (row.conditionTransitionCache = new Map());
  if (options.packed) {
    // A different element often wins the jump. For each member retain just
    // the last searched interval, not every transition of every element.
    const previous = cache.get('packed');
    if (!includeStart && previous && previous.expression === expression && previous.direction === direction
        && previous.end === end && direction * (column - previous.from) >= 0
        && (previous.hit == null || direction * (previous.hit - column) > 0)) {
      return previous.hit;
    }
    const hit = sequence
      ? conditionSequenceColumn(series, column, direction, test.sequence, singleFormulaSamplePhase(row), end, includeStart)
      : conditionEdgeColumn(series, column, direction, test, test.matchFirst, includeStart);
    if (!includeStart) {
      if (!previous && cache.size >= 16) cache.delete(cache.keys().next().value);
      cache.set('packed', { expression, direction, end, from: column, hit });
    }
    return hit;
  }
  if (sequence) return conditionSequenceColumn(series, column, direction,
    test.sequence, singleFormulaSamplePhase(row), end, includeStart);
  const matchFirst = test.matchFirst;
  const formatKey = format
    ? [format.type, format.bitWidth, format.fractionalBits, format.interpolation, scale].join(':')
    : bus ? [bus.bitWidth, bus.signed].join(':') : '';
  const cacheKey = mode + '\u0000' + formatKey + '\u0000' + expression;
  if (!cache.has(cacheKey)) {
    if (series.count > 4096) return conditionEdgeColumn(series, column, direction, test, matchFirst, includeStart);
    const transitions = [];
    let previous = series.count > 0 && test(series.valueAt(0));
    if (matchFirst && previous) transitions.push(series.columnAt(0));
    for (let i = 1; i < series.count; i++) {
      const current = test(series.valueAt(i));
      if (!previous && current) transitions.push(series.columnAt(i));
      previous = current;
    }
    if (cache.size >= 16) cache.delete(cache.keys().next().value);
    cache.set(cacheKey, transitions);
  }
  return directionalSortedColumn(cache.get(cacheKey), column, direction, includeStart);
}

function findSignalCondition(row, options, delay, analogFormat, scale) {
  const {session, column, direction, mode, includeStart, test} = options;
  const format = mode === 'analog' ? normalizeAnalogFormat(analogFormat || row.analogFormat, 'unsigned') : null;
  const series = conditionSeries(row, mode, format, options.packed);
  // Transform only visited samples, never the shared source or its cached data.
  if (scale != null && scale !== 1) {
    const read = series.valueAt;
    series.valueAt = index => scaledMultiWaveValue(read(index), scale);
  }
  const end = session.leftShiftSourceEnds && delay < 0 ? sourceLengthForDelay(row, session, delay) : Infinity;
  const rawColumn = Math.min(column - delay, end);
  if (!test) {
    // Compare the displayed signal: different raw samples can become a
    // single run after bit-width conversion, and value labels can split it.
    const read = series.valueAt;
    if (mode === 'bus') {
      const formatBus = busLabelFormatter(row, options.bus);
      series.valueAt = index => formatBus(read(index));
    } else if (mode === 'analog') {
      series.valueAt = index => sampleTransitionKey(read(index), mode);
    }
    const first = row.samples?.length ? row.initialTransition !== false : row.transitions[0] === 0;
    const edge = conditionEdgeColumn(series, rawColumn, direction, null, first);
    return edge != null && edge < end && edge + delay >= 0 ? {column: edge + delay} : {};
  }
  // With no cursor the viewport may start inside a held value. Recover its
  // actual leading edge; subsequent jumps must still advance to another run.
  const firstValue = includeStart && direction > 0 && column > 0
    && test.matchFirst && test.sequence.length === 1 && conditionMatchesAt(series, rawColumn, end, test);
  const search = firstValue ? { ...options, direction: -1 } : options;
  // Left-shifting can clip a matching run; its first visible value still counts.
  const clippedStart = -delay;
  const matchesZero = () => delay < 0 && test.matchFirst && test.sequence.length === 1
    && conditionMatchesAt(series, clippedStart, end, test);
  let target = includeStart && column === 0 && matchesZero()
    ? clippedStart
    : conditionRisingColumn(row, series, rawColumn, search, format, end, scale);
  if (search.direction < 0 && column > 0 && (target == null || target < clippedStart) && matchesZero()) {
    target = clippedStart;
  }
  if (target != null && target >= clippedStart && target < end && target + delay < session.totalColumns) {
    return {column: target + delay};
  }
  return {currentMatches: !includeStart && test.sequence.length === 1
    && conditionMatchesAt(series, rawColumn, end, test)};
}

function retainedPointIndex(columns, column) {
  let low = 0, high = columns.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (columns[middle] <= column) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

function navigateRetainedPoints(payload) {
  // Search consecutive retained samples, not consecutive original cycles.
  // A cursor between two retained points must be able to reach either one.
  const startedAt = Date.now();
  const {columns, values, mode} = payload.retained;
  const count = columns.length;
  const index = retainedPointIndex(columns, payload.column);
  const series = {
    count, end: count, step: 1, indexAt: Math.floor, columnAt: i => i,
    valueAt: i => mode === 'analog' ? finiteNumber(values[i])
      : values[i] == null || values[i] === '' ? 'x' : values[i]
  };
  const row = {retainedSeries: series, transitions: [0],
    valueTable: activeSession?.rows[payload.rowIndex]?.valueTable};
  const bus = mode === 'bus' ? normalizeBusFormat(payload.busFormat) : null;
  const expression = payload.condition;
  const options = {
    session: {totalColumns: count}, mode, bus, expression,
    direction: payload.direction < 0 ? -1 : 1, includeStart: payload.includeStart,
    column: columns[index] === payload.column ? index : index + 0.5,
    test: expression ? compileCondition(expression, mode, bus, row) : null
  };
  let result;
  const steps = clamp(Math.floor(payload.count || 1), 1, 32);
  for (let i = 0; i < steps; i++) {
    const hit = findSignalCondition(row, options, 0);
    if (hit.column == null) {
      if (!result) result = {found: false, currentMatches: hit.currentMatches};
      break;
    }
    result = {found: true, column: columns[hit.column], value: series.valueAt(hit.column)};
    options.column = hit.column;
    options.includeStart = false;
  }
  return {...result, source: 'simplified', rowIndex: payload.rowIndex, lookupMs: Date.now() - startedAt};
}

function navigateCursor(payload, session = activeSession) {
  if (payload.retained) return navigateRetainedPoints(payload);
  let result = navigateOneCursorStep(payload, session);
  // Key repeats arriving during a lookup share one round trip. Stop on the
  // last actual hit, even if there are fewer edges than requested.
  const count = Math.min(32, Math.floor(payload.count || 1));
  if (result.found && count > 1) {
    const next = { ...payload, includeStart: false };
    for (let i = 1; i < count; i++) {
      next.column = result.column;
      const hit = navigateOneCursorStep(next, session);
      if (!hit.found) break;
      hit.lookupMs += result.lookupMs;
      result = hit;
    }
  }
  return result;
}

function navigateOneCursorStep(payload, session) {
  if (!session || !session.rows.length) return { found: false };
  const startedAt = Date.now();
  const rowIndex = clamp(
    Math.floor(finiteNumber(payload.rowIndex) || 0),
    0,
    Math.max(0, session.rows.length - 1)
  );
  const row = session.rows[rowIndex];
  const column = clamp(
    finiteNumber(payload.column) || 0,
    0,
    lastCursorColumn(session.totalColumns)
  );
  const direction = Number(payload.direction) < 0 ? -1 : 1;
  const delay = rowDelay(session, row);
  const trimTail = session.leftShiftSourceEnds && delay < 0;
  const sourceEnd = trimTail ? sourceLengthForDelay(row, session, delay) : Infinity;
  const rawColumn = Math.min(column - delay, sourceEnd);
  const array = row.arrayGroup?.index < 0 ? session.arrays.get(rowIndex) : null;
  const mode = array ? 'bus' : row.multiWave ? 'analog' : payload.mode || row.mode;
  const analogFormat = payload.analogFormat;
  const kind = String(payload.kind || 'edge');
  let targetColumn = null;
  let memberIndex;
  if (array && kind === 'edge') {
    targetColumn = directionalSortedColumn(scopeArrayBoundaries(array, session.totalColumns, session), column, direction);
  } else if (kind === 'value' && !row.multiWave && !array) {
    if (mode === 'analog') {
      targetColumn = analogValueColumn(row, rawColumn, direction, payload.value, analogFormat, session);
    } else {
      const target = mode === 'bus'
        ? String(payload.value == null ? '' : payload.value)
        : normalizedDigitalState(payload.value, '');
      targetColumn = segmentValueColumn(row, rawColumn, direction, mode, target);
    }
    if (targetColumn != null) targetColumn += delay;
  } else if (kind === 'condition' || kind === 'edge' || row.multiWave || array) {
    const bus = mode === 'bus' && !array ? normalizeBusFormat(payload.busFormat || row.busFormat) : null;
    const expression = kind === 'value' ? payload.value : payload.condition;
    const test = kind === 'edge' ? null : compileCondition(expression, mode, bus, row, array);
    const options = {session, column, direction, mode, packed: !!array, includeStart: payload.includeStart,
      expression, bus, test};
    let currentMatches = false;
    if (row.multiWave || array) {
      // Sequences stay on a single trace. Compare hits after each element's delay.
      const sources = array ? array.members : visibleMultiWaveSources(session, row, payload.multiWaveHidden);
      const rawNumber = array && test.sequence.length === 1 ? test.sequence[0].rawNumber : null;
      for (const source of sources) {
        const member = array ? source : session.rows[source.rowIndex];
        if (rawNumber != null && member.range && member.samples && !member.exactSamples
            && !member.scopeValues && !member.changePoints
            && (rawNumber < member.range.min || rawNumber > member.range.max)) continue;
        const match = array
          ? findSignalCondition(member, options, rowDelay(session, member))
          : findSignalCondition(member, options, multiWaveDelay(session, row, member),
            payload.analogFormats?.[source.rowIndex], source.scale);
        if (match.currentMatches) currentMatches = true;
        if (match.column != null && (targetColumn == null || direction * match.column < direction * targetColumn)) {
          targetColumn = match.column;
          if (array) memberIndex = member.arrayGroup.index;
        }
      }
    } else {
      const match = findSignalCondition(row, options, delay, analogFormat);
      targetColumn = match.column;
      currentMatches = match.currentMatches;
    }
    if (targetColumn == null && currentMatches) {
      return { found: false, currentMatches: true, rowIndex, column, lookupMs: Date.now() - startedAt };
    }
  }
  if (targetColumn == null || targetColumn < 0 || targetColumn >= session.totalColumns
      || (!array && !row.multiWave && targetColumn >= sourceEnd + delay)) {
    return { found: false, rowIndex, column, lookupMs: Date.now() - startedAt };
  }
  return {
    found: true,
    rowIndex,
    column: targetColumn,
    memberIndex,
    value: array ? 'arr' : displayStateAtColumn(row, targetColumn, mode, analogFormat, session, undefined,
      payload.multiWaveHidden, payload.analogFormats),
    source: row.samples && row.samples.length ? 'samples' : 'wave',
    lookupMs: Date.now() - startedAt
  };
}

function signalAtPath(source, path) {
  let cursor = source.signal;
  for (let index = 0; index < path.length; index += 1) {
    const part = path[index];
    if (part === 'group') {
      cursor = Array.isArray(cursor) ? cursor.slice(1) : cursor;
      continue;
    }
    if (part === 'children') {
      cursor = cursor.children;
      continue;
    }
    cursor = cursor[part];
    if (Array.isArray(cursor) && path[index + 1] === 'group') {
      cursor = cursor.slice(1);
      index += 1;
    }
  }
  return cursor;
}

function requestedSignalName(payload, row) {
  const names = payload && Array.isArray(payload.signalNames) ? payload.signalNames : null;
  if (names && Object.prototype.hasOwnProperty.call(names, row.index)) {
    return String(names[row.index] == null ? '' : names[row.index]);
  }
  return String(row.sourceName == null ? '' : row.sourceName);
}

// Bind to row objects before editing: a key may denote either a name or a flat index.
function captureSignalConfigs(source) {
  const configs = source?.scope?.signals;
  if (!configs || typeof configs !== 'object') return null;
  const bindings = new Map();
  flattenSignals(source.signal).forEach((row, index) => {
    const named = !Array.isArray(configs) && own(configs, row.name) && !!configs[row.name];
    const config = getScopeSignalConfig(source, row, index);
    if (config) bindings.set(row.source, { config, named, key: named ? row.name : String(index) });
  });
  return bindings;
}

function restoreSignalConfigs(source, bindings) {
  if (!bindings) return;
  const configs = source.scope?.signals;
  const rows = flattenSignals(source.signal);
  const positional = rows.map(row => bindings.get(row.source)?.config ?? null);
  let signals = positional;
  if (configs && !Array.isArray(configs)) {
    const keyed = Object.assign(Object.create(null), configs);
    for (const { key } of bindings.values()) {
      if (key != null) delete keyed[key];
    }
    rows.forEach((row, index) => {
      const binding = bindings.get(row.source);
      if (binding) keyed[binding.named && row.name ? row.name : index] = binding.config;
    });
    // Duplicate names and numeric names can shadow a positional key.
    const candidate = { scope: { signals: keyed } };
    if (rows.every((row, index) => getScopeSignalConfig(candidate, row, index) === positional[index])) {
      signals = keyed;
    }
  }
  // Import previews can share the original document's scope object.
  source.scope = { ...source.scope, signals };
}

// Return just the changed fields so the main editor can keep the rest of the JSON intact.
function scopeReferenceEdits(scope, renames) {
  if (!scope || !renames.size) return null;
  const edits = {};
  if (scope.formula) {
    const formula = FormulaEngine.renameFormulaReferences(scope.formula, renames);
    if (formula !== scope.formula) edits.formula = formula;
  }
  const multi = scope.multiWave;
  const members = Array.isArray(multi) ? multi : multi?.signals;
  if (Array.isArray(members)) {
    const rename = name => renames.get(String(name).trim()) ?? name;
    if (members.some(name => rename(name) !== name)) {
      const signals = members.map(rename);
      edits.multiWave = Array.isArray(multi) ? signals : { ...multi, signals };
    }
    const scales = scope.multiWaveScales;
    if (scales && typeof scales === 'object' && !Array.isArray(scales)
        && Object.keys(scales).some(name => renames.has(name))) {
      edits.multiWaveScales = Object.fromEntries(Object.entries(scales)
        .map(([name, scale]) => [rename(name), scale]));
    }
  }
  return Object.keys(edits).length ? edits : null;
}

function renameTransientReferences(state, plan) {
  for (const id of Object.keys(state.formulas || {})) {
    const renames = scopeRowRenames(plan, state, id);
    state.formulas[id] = FormulaEngine.renameFormulaReferences(state.formulas[id], renames);
  }
  let changed = false;
  for (const id of Object.keys(state.multiWaves || {})) {
    const renames = scopeRowRenames(plan, state, id);
    const edits = scopeReferenceEdits({
      multiWave: state.multiWaves[id], multiWaveScales: state.multiWaveScales?.[id]
    }, renames);
    if (!edits) continue;
    if (edits.multiWave) state.multiWaves[id] = normalizeMultiWaveDefinition(edits.multiWave);
    if (edits.multiWaveScales) state.multiWaveScales[id] = edits.multiWaveScales;
    const hidden = state.multiWaveHidden?.[id];
    if (hidden) {
      state.multiWaveHidden[id] = normalizeMultiWaveDefinition(hidden.map(name => renames.get(name) ?? name));
    }
    changed = true;
  }
  return changed;
}

function applySignalNames(source, payload) {
  const edits = activeSession.rows.filter(row => !row.transient && Array.isArray(row.path)
    && requestedSignalName(payload, row) !== row.sourceName);
  if (!edits.length) return;
  const bindings = Array.isArray(source.scope?.signals) ? null : captureSignalConfigs(source);
  const rows = flattenSignals(source.signal);
  edits.forEach((row) => {
    const target = signalAtPath(source, row.path);
    const name = requestedSignalName(payload, row);
    if (name) target.name = name;
    else delete target.name;
  });
  restoreSignalConfigs(source, bindings);
  // Resolve against original names once, even for swaps and duplicate signal names.
  const plan = scopeRenamePlan(rows.map((row, index) => ({
    name: row.name || ('signal_' + (index + 1)),
    nextName: String(row.source.name ?? '') || ('signal_' + (index + 1)),
    importPreset: row.source.scope?.importPreset
  })));
  for (const row of rows) {
    // Only update persisted definitions, never copy temporary oscilloscope formulas.
    const edits = scopeReferenceEdits(row.source.scope, plan(row.source.scope?.importPreset));
    if (edits) Object.assign(row.source.scope, edits);
  }
}

function buildWaveFromValues(mode, values, format, symbols, gaps, outputLabels) {
  if (!values.length) return { wave: '' };
  if (mode === 'analog') {
    // This text is the main timing diagram's data, not a rounded cursor
    // readout. Distinct retained values must remain distinct cells.
    return buildWaveFromValues('bus', values.map(finiteNumber), String);
  }
  if (mode === 'bus') {
    const data = [];
    let wave = '';
    let previous = null;
    let needsRawValues = false;
    values.forEach((rawValue) => {
      const unknown = rawValue == null || rawValue === '';
      const value = unknown ? '' : format(rawValue);
      if (outputLabels) outputLabels.push(value);
      if (!unknown && value !== String(rawValue)) needsRawValues = true;
      const stateKey = unknown ? 'unknown' : ('value:' + value);
      if (stateKey === previous) {
        wave += '.';
      } else if (unknown) {
        wave += 'x';
      } else {
        wave += '=';
        data.push(value);
      }
      previous = stateKey;
    });
    return { wave, data, needsRawValues };
  }
  let previous = null;
  let previousClock = '';
  let wave = '';
  values.forEach((value, index) => {
    const clock = symbols && /^[pPnN]$/.test(symbols[index] || '')
      ? symbols[index]
      : '';
    if (clock) {
      wave += previousClock === clock
        ? (gaps && gaps[index] ? '|' : '.')
        : clock;
      previousClock = clock;
      previous = null;
      return;
    }
    const state = normalizedDigitalState(value, previous || 'x');
    wave += !previousClock && state === previous ? '.' : state;
    previousClock = '';
    previous = state;
  });
  return { wave };
}

function removeConnectionMetadata(source) {
  const rows = flattenSignals(source.signal, []);
  rows.forEach((row) => {
    delete row.source.node;
  });
  delete source.edge;
  delete source.edgeOptions;
}

function mappedBackgroundRanges(ranges, columnMap) {
  if (!Array.isArray(columnMap)) return ranges;
  let mapped = [];
  let rangeIndex = 0;
  for (let index = 0; index < columnMap.length; index += 1) {
    const sourceColumn = finiteNumber(columnMap[index]);
    if (sourceColumn == null) continue;
    while (rangeIndex < ranges.length && ranges[rangeIndex].end <= sourceColumn) {
      rangeIndex += 1;
    }
    const range = ranges[rangeIndex];
    const color = range && sourceColumn >= range.start && sourceColumn < range.end
      ? range.color
      : '';
    if (color) mapped = overlayBackgroundRange(mapped, index, index + 1, color);
  }
  return mapped;
}

function applyRowStyle(target, candidate, totalColumns, columnMap) {
  if (!target || typeof target !== 'object') return;
  const style = normalizeRowStyle(candidate, totalColumns);
  const hadScope = target.scope && typeof target.scope === 'object';
  const scope = Object.assign({}, hadScope ? target.scope : {});
  if (style.waveColor) scope.waveColor = style.waveColor;
  else delete scope.waveColor;
  if (style.backgroundColor) scope.backgroundColor = style.backgroundColor;
  else delete scope.backgroundColor;
  const ranges = mappedBackgroundRanges(style.backgroundRanges, columnMap);
  if (ranges.length) scope.backgroundRanges = ranges;
  else delete scope.backgroundRanges;
  if (hadScope || Object.keys(scope).length) target.scope = scope;
  else delete target.scope;
}

function applyRowDisplayConfig(target, row, rowIndex, payload, keepAuto = false, inherited) {
  if (!target || typeof target !== 'object') return;
  const source = payload || {};
  const scope = Object.assign(
    {},
    target.scope && typeof target.scope === 'object' ? target.scope : {}
  );
  const delays = activeSession.delays[rowIndex];
  for (const key of ['commDly', 'dly']) {
    if (delays?.[key]) scope[key] = delays[key];
    else delete scope[key];
  }
  const requestedMode = source.modes && source.modes[rowIndex];
  const requestedModeText = String(requestedMode || '');
  const mode = requestedModeText === 'analog'
    ? 'analog'
    : (/^(digital|bus)$/.test(requestedModeText) ? 'bus' : row.mode);
  if (mode !== row.detectedMode || mode !== row.mode || own(scope, 'mode')) {
    scope.mode = mode;
  } else {
    delete scope.mode;
  }
  if (mode === 'bus') {
    const format = normalizeBusFormat(
      source.busFormats && source.busFormats[rowIndex] || row.busFormat
    );
    scope.busRadix = format.radix;
    // Style-only saves must not turn inferred widths or signs into permanent overrides.
    if (!keepAuto || scope.busBitWidth != null || inherited?.busBitWidth != null
        || inherited?.bitWidth != null || format.bitWidth !== row.busFormat.bitWidth) {
      scope.busBitWidth = format.bitWidth;
    }
    if (!keepAuto || scope.busSigned != null || scope.signed != null || inherited?.busSigned != null
        || inherited?.signed != null || format.signed !== row.busFormat.signed) {
      scope.busSigned = format.signed;
    }
  }
  if (mode === 'analog') {
    const format = normalizeAnalogFormat(
      source.analogFormats && source.analogFormats[rowIndex] || row.analogFormat,
      row.samples ? 'float' : 'unsigned'
    );
    if (!keepAuto || scope.numericType || scope.type || scope.dataType || inherited?.numericType
        || inherited?.type || inherited?.dataType || format.type !== row.analogFormat.type) {
      scope.numericType = format.type;
    }
    if (own(scope, 'type')) scope.type = format.type;
    if (own(scope, 'dataType')) scope.dataType = format.type;
    if (!keepAuto || scope.bitWidth != null || inherited?.bitWidth != null || format.bitWidth !== row.analogFormat.bitWidth) {
      scope.bitWidth = format.bitWidth;
    }
    scope.fractionalBits = format.fractionalBits;
    scope.interpolation = format.interpolation;
  }
  const displayFormat = normalizeAnalogFormat(source.analogFormats && source.analogFormats[rowIndex] || row.analogFormat);
  ['displayMin', 'displayMax'].forEach(key => {
    if (displayFormat[key] != null) scope[key] = displayFormat[key];
    else delete scope[key];
  });
  const rowHeight = normalizeRowHeight(
    source.rowHeights && source.rowHeights[rowIndex] != null
      ? source.rowHeights[rowIndex]
      : row.rowHeight
  );
  if (rowHeight !== DEFAULT_ROW_HEIGHT) scope.rowHeight = rowHeight;
  else delete scope.rowHeight;
  if (Object.keys(scope).length) target.scope = scope;
  else delete target.scope;
}

function rowDisplayChanged(row, payload) {
  const index = row.index;
  const scope = row.source.scope;
  const savedDelay = scopeDelayPair(scope);
  const delay = activeSession.delays[index];
  if (delay.commDly !== savedDelay.commDly || delay.dly !== savedDelay.dly) return true;
  if (payload.modes?.[index] && payload.modes[index] !== row.mode) return true;
  const height = payload.rowHeights?.[index];
  if (height != null && normalizeRowHeight(height) !== row.rowHeight) return true;
  const bus = payload.busFormats?.[index], analog = payload.analogFormats?.[index];
  if (bus && JSON.stringify(normalizeBusFormat(bus)) !== JSON.stringify(row.busFormat)) return true;
  if (analog && JSON.stringify(normalizeAnalogFormat(analog)) !== JSON.stringify(row.analogFormat)) return true;
  const style = payload.rowStyles?.[index];
  return style && JSON.stringify(normalizeRowStyle(style, activeSession.totalColumns))
    !== JSON.stringify(normalizeRowStyle(scope, activeSession.totalColumns));
}

function buildStyledSource(payload) {
  if (!activeSession) throw new Error('Scope session has not been prepared');
  const { source, codec } = editableScopeSource(payload);
  applySignalNames(source, payload);
  const bindings = captureSignalConfigs(source);
  const rowStyles = payload.rowStyles || {};
  activeSession.rows.forEach((row) => {
    if (row.transient || !Array.isArray(row.path)) return;
    // A rename must not materialize auto-detected formats or shadow global settings.
    if (!rowDisplayChanged(row, payload)) return;
    const target = signalAtPath(source, row.path);
    if (!target || typeof target !== 'object') return;
    const inherited = target.scope ? null : bindings?.get(target)?.config;
    applyRowStyle(target, rowStyles[row.index] || target.scope, activeSession.totalColumns, null);
    applyRowDisplayConfig(target, row, row.index, payload, true, inherited);
  });
  return codec.stringify(source, null, 2);
}

// A simplified row is a snapshot. Old input buffers take precedence over wave/data
// on reload, and offsets and formulas have already been evaluated on the source axis.
function clearSampleData(signal) {
  for (const key of ['samples', 'values', 'changePoints', 'sampleStep']) delete signal[key];
}

function clearSampleScope(scope) {
  clearSampleData(scope);
  for (const key of ['commDly', 'dly', 'sparseImport', 'formula', 'derivedCache']) delete scope[key];
}

function omitSnapshotRows(entries, removed) {
  const result = [];
  for (const entry of entries) {
    if (Array.isArray(entry)) {
      const group = omitSnapshotRows(entry, removed);
      const label = typeof group[0] === 'string' || typeof group[0] === 'number';
      if (group.length > (label ? 1 : 0)) result.push(group);
    } else if (Array.isArray(entry?.children)) {
      const children = omitSnapshotRows(entry.children, removed);
      if (!removed.has(entry)) result.push({ ...entry, children });
      else if (children.length) result.push({ children });
    } else if (!removed.has(entry)) {
      result.push(entry);
    }
  }
  return result;
}

function buildSimplifiedContent(model, options, includeLabels = false) {
  const { source, codec } = editableScopeSource(options);
  applySignalNames(source, options);
  removeConnectionMetadata(source);
  const outputTitle = String(options.outputTitle || model.title || (activeSession.title + ' - display'));
  source.title = outputTitle;
  if (source.head && typeof source.head === 'object' && source.head.text) {
    source.head.text = outputTitle;
  }
  const byTarget = new Map();
  model.rows.forEach((rowModel, rowIndex) => {
    const rowMeta = activeSession.rows[rowIndex];
    if (rowModel.rowId != null && rowModel.rowId !== rowMeta?.rowId) {
      throw new Error('信号顺序已改变，请重新生成简化实例');
    }
    if (!rowMeta || rowMeta.transient || !Array.isArray(rowMeta.path)) return;
    const target = signalAtPath(source, rowMeta.path);
    if (!target || typeof target !== 'object') return;
    byTarget.set(target, rowModel);
    clearSampleData(target);
    // Each retained point now occupies one cell on the shared snapshot axis.
    delete target.period;
    delete target.phase;
    const built = buildWaveFromValues(
      rowModel.mode,
      rowModel.values,
      rowModel.mode === 'bus'
        ? busLabelFormatter(rowMeta, options.busFormats?.[rowIndex] || rowMeta.busFormat)
        : null,
      rowModel.symbols,
      rowModel.gaps,
      includeLabels ? rowModel.labels : null
    );
    target.wave = built.wave;
    if (built.data && built.data.length) target.data = built.data;
    else delete target.data;
    applyRowStyle(
      target,
      options.rowStyles?.[rowIndex] || target.scope,
      activeSession.totalColumns,
      model.columns
    );
    applyRowDisplayConfig(target, rowMeta, rowIndex, options);
    const scope = target.scope || (target.scope = {});
    clearSampleScope(scope);
    scope.mode = rowModel.mode;
    if (rowModel.mode === 'analog' && !rowMeta.multiWave) {
      // These are decoded readings, not fixed-point words.
      scope.samples = rowModel.values.map(finiteNumber);
      scope.numericType = 'float';
      delete scope.type;
      delete scope.dataType;
      delete scope.fractionalBits;
      if (rowMeta.unit) scope.unit = rowMeta.unit;
    } else if (rowModel.mode === 'bus' && built.needsRawValues) {
      // Keep the raw bus value behind a formatted label (radix, tbl or signed).
      scope.values = rowModel.values;
    }
  });
  let flat = flattenSignals(source.signal);
  // Removing a row in the viewer must not destroy it in the source document.
  // Only a newly saved instance drops it and compacts the associated config indices.
  const removed = new Set(flat.filter(row => !byTarget.has(row.source)).map(row => row.source));
  const configs = source.scope?.signals;
  if (configs && typeof configs === 'object') {
    const projected = removed.size ? [] : Array.isArray(configs) ? configs.slice() : { ...configs };
    for (const [index, row] of flat.entries()) {
      const config = getScopeSignalConfig(source, row, index);
      if (removed.has(row.source)) {
        if (!options.displayInstance) projected.push(config);
        continue;
      }
      const key = removed.size ? projected.length
        : !Array.isArray(configs) && own(configs, row.name) && configs[row.name] ? row.name : index;
      if (config && typeof config === 'object') {
        projected[key] = { ...config };
        clearSampleScope(projected[key]);
      } else if (removed.size) projected.push(null);
    }
    source.scope.signals = projected;
  }
  if (options.displayInstance && removed.size) {
    source.signal = omitSnapshotRows(source.signal, removed);
    flat = flat.filter(row => !removed.has(row.source));
  }
  const savedRows = flat.map(row => byTarget.get(row.source));
  source.scopeInstance = {
    kind: 'VisualWaveDromScopeInstance',
    version: 1,
    sourceWaveId: String(options.sourceWaveId || ''),
    sourceRevision: Number(options.sourceRevision || 0),
    createdAt: new Date().toISOString(),
    method: String(options.method || 'event-preserving'),
    targetPoints: model.columns.length,
    originalPoints: activeSession.totalColumns,
    rangeStart: model.rangeStart,
    rangeEnd: model.rangeEnd,
    columnMap: model.columns.slice(),
    displayModes: savedRows.map((row) => row?.mode || null),
    busFormats: savedRows.map((row) => (
      row?.mode === 'bus'
        ? normalizeBusFormat(options.busFormats?.[row.index] || activeSession.rows[row.index].busFormat)
        : null
    )),
    analogFormats: savedRows.map((row) => (
      row?.mode === 'analog' ? normalizeAnalogFormat({ ...row.analogFormat, type: 'float', fractionalBits: 0 }) : null
    ))
  };
  source.scope = Object.assign({}, source.scope || {}, {
    samplePeriod: activeSession.samplePeriod,
    timeUnit: activeSession.timeUnit
  });
  return codec.stringify(source, null, 2);
}

function calculateAnalogMaxError(columns, rows, analogFormats) {
  if (!columns || columns.length < 2) return null;
  let maximumError = 0, measured = false;
  activeSession.rows.forEach(row => {
    const model = rows[row.index];
    if (model.mode !== 'analog' || row.multiWave) return;
    const analog = analogRowForFormat(row, analogFormats?.[row.index]);
    const step = rowSampleStep(analog);
    const final = columns[columns.length - 1];
    const { values, column, last } = analogSlice(analog, columns[0], final + step, rowDelay(activeSession, row));
    let left = 0;
    function measure(x, actual) {
      if (x > final || !Number.isFinite(actual)) return;
      while (left + 1 < columns.length && columns[left + 1] <= x) left++;
      const start = columns[left];
      let estimate = model.values[left];
      if (!Number.isFinite(estimate)) return;
      if (start < x && !analog.stepInterpolation) {
        const next = model.values[left + 1];
        if (!Number.isFinite(next)) return;
        estimate = interpolateAnalog(estimate, next, (x - start) / (columns[left + 1] - start));
      }
      maximumError = Math.max(maximumError, Math.abs(actual - estimate));
      measured = true;
    }
    for (let i = 0; i < values.length; i++) {
      const from = column(i);
      measure(from, values[i]);
      if (!last || !Number.isFinite(values[i])) continue;
      // Within a held run, the error of a linear or stepped approximation
      // peaks at the ends or around a retained point, never in the middle.
      const to = Math.min(final, last(i));
      while (columns[left + 1] <= to) {
        const knot = columns[left + 1];
        if (knot - step > from) measure(knot - step, values[i]);
        measure(knot, values[i]);
      }
      if (to > from) measure(to, values[i]);
    }
  });
  return measured ? analogReadout(maximumError) : null;
}

function createSimplifiedModel(payload) {
  const rangeStart = clamp(
    Math.floor(finiteNumber(payload.rangeStart) || 0),
    0,
    Math.max(0, activeSession.totalColumns - 1)
  );
  const rangeEnd = clamp(
    Math.ceil(finiteNumber(payload.rangeEnd) || activeSession.totalColumns),
    rangeStart + 1,
    activeSession.totalColumns
  );
  const retained = payload.retainedPoints;
  const step = simplifyStep(activeSession, payload.method);
  const originalPoints = (rangeEnd - rangeStart) / step;
  const columns = retained?.columns?.length ? retained.columns : chooseColumns(payload, rangeStart, rangeEnd, step);
  const modes = payload.modes || {};
  const analogFormats = payload.analogFormats || {};
  const rows = activeSession.rows.map((row) => {
    const mode = modes[row.index] || row.mode;
    const analogFormat = normalizeAnalogFormat(
      analogFormats[row.index] || row.analogFormat,
      row.samples ? 'float' : 'unsigned'
    );
    const values = columns.map((column) => displayStateAtColumn(
      row,
      column,
      mode,
      analogFormat,
      activeSession, undefined, payload.multiWaveHidden, analogFormats
    ));
    const modelRow = {
      index: row.index,
      rowId: row.rowId,
      name: requestedSignalName(payload, row),
      mode,
      values,
      analogFormat,
      stepInterpolation: mode === 'analog' && useStepInterpolation(row, analogFormat),
      symbols: [],
      gaps: columns.map((column) => gapAtColumn(row, column - rowDelay(activeSession, row))),
      // A label is a view of a sample. Never use a truncated display string
      // as the input for a later width, sign or radix change.
      valueTable: payload.modelOnly && mode === 'bus' ? row.valueTable : undefined
    };
    // Full simplify responses also expose the exported text per point.
    if (!payload.modelOnly) modelRow.labels = [];
    const edits = retained?.edits?.[row.rowId];
    if (edits) {
      modelRow.edits = edits;
      columns.forEach((column, i) => {
        const edit = edits[column];
        if (!edit) return;
        modelRow.values[i] = mode === 'analog' ? finiteNumber(edit.value) : edit.value;
      });
    }
    return modelRow;
  });
  const model = {
    title: String(payload.outputTitle || (activeSession.title + ' - 展示实例')),
    rangeStart,
    rangeEnd,
    columns,
    rows
  };
  const content = payload.modelOnly ? undefined : buildSimplifiedContent(model, payload, true);
  let busTransitions = 0;
  activeSession.rows.forEach((row) => {
    const mode = modes[row.index] || row.mode;
    if (mode === 'analog') return;
    const delay = rowDelay(activeSession, row);
    const { first, stop } = transitionRange(row, mode, rangeStart - delay, rangeEnd - delay);
    busTransitions += stop - first;
  });
  const analogMaxError = calculateAnalogMaxError(columns, rows, analogFormats);
  return {
    model,
    content,
    metrics: {
      originalPoints,
      simplifiedPoints: columns.length,
      compressionRatio: columns.length / originalPoints,
      busTransitions,
      analogMaxError
    }
  };
}

function prepareResponse(session = activeSession) {
  return {
    title: session.title,
    totalColumns: session.totalColumns,
    simplifyStep: simplifyStep(session),
    samplePeriod: session.samplePeriod,
    timeUnit: session.timeUnit,
    cursorStep: sessionCursorStep(session),
    formulaStats: session.formulaStats || null,
    rows: session.rows.map((row) => ({
      index: row.index,
      rowId: row.rowId,
      transient: !!row.transient,
      name: row.name,
      sourceName: row.sourceName,
      tag: typeof row.source?.tag === 'string' ? row.source.tag.trim() : '',
      delayKey: session.comparisonDelayKeys?.[row.index],
      importPreset: comparisonPreset(row),
      groups: row.groups,
      mode: row.mode,
      detectedMode: row.detectedMode,
      unit: row.unit,
      range: row.range,
      busFormat: row.busFormat,
      analogFormat: row.analogFormat,
      rowHeight: row.rowHeight,
      style: normalizeRowStyle(row.source.scope, session.totalColumns),
      formula: row.formula || null,
      multiWave: row.multiWave || null,
      arrayGroup: row.arrayGroup || null,
      delays: session.delays[row.index],
      sampleStep: rowSampleStep(row),
      cursorStep: rowCursorStep(row),
      sampleCount: row.multiWave
        ? Number(row.multiWaveSampleCount || 0)
        : (row.changePoints
          ? Number(row.changePoints.totalSamples || 0)
          : (Array.isArray(row.scopeValues)
        ? row.scopeValues.length
        : (row.samples ? row.samples.length : row.wave.length)))
    }))
  };
}

function rawComparisonLength(row) {
  if (!row) return 0;
  if (row.scopeValues) return row.scopeValues.length * rowSampleStep(row);
  if (row.changePoints) return row.changePoints.totalSamples * rowSampleStep(row);
  if (row.samples) return row.samples.length * rowSampleStep(row);
  return row.waveTiming?.end ?? row.wave.length;
}

function knownSourceEnd(row, length) {
  if (!row.scopeValues && !row.changePoints && row.samples?.length) {
    const runs = row.sampleTransitionCache.get('runs');
    if (runs) return Number.isFinite(row.samples.at(-1)) ? length : runs.at(-1);
    // Skip large padded sample runs using the existing min/max levels.
    const levels = row.analogLevels || [];
    const samples = levels.at(-1)?.maxs || row.samples;
    let index = samples.length - 1;
    while (index >= 0 && !Number.isFinite(samples[index])) index -= 1;
    if (index < 0) return 0;
    for (let level = levels.length - 2; level >= 0; level -= 1) {
      const children = levels[level].maxs;
      const first = index * ANALOG_GROUP_SIZE;
      index = Math.min(first + ANALOG_GROUP_SIZE, children.length) - 1;
      while (index > first && !Number.isFinite(children[index])) index--;
    }
    return Math.min(length, (index + 1) * rowSampleStep(row));
  }
  for (let index = row.segments.length - 1; index >= 0; index -= 1) {
    const segment = row.segments.at(index);
    if (segment.kind !== 'digital' || segment.state !== 'x') return Math.min(length, segment.end);
  }
  return 0;
}

function sourceLengthForDelay(row, session, delay) {
  const ends = session.leftShiftSourceEnds;
  if (ends && delay < 0) return ends[row.index] ?? (ends[row.index] = knownSourceEnd(row, rawComparisonLength(row)));
  return rawComparisonLength(row);
}

function comparisonLength(row, session) {
  if (!row) return 0;
  if (row.multiWave) return Math.max(0, ...row.multiWave.sources.map((item) => {
    const member = session.rows[item.rowIndex];
    if (!member) return 0;
    const delay = multiWaveDelay(session, row, member);
    return sourceLengthForDelay(member, session, delay) + delay;
  }));
  const delay = rowDelay(session, row);
  return Math.max(0, sourceLengthForDelay(row, session, delay) + delay);
}

function comparisonValue(row, column, session, delay = rowDelay(session, row)) {
  if (!row) return null;
  if (row.multiWave) return row.multiWave.sources.map((item) => {
    const member = session.rows[item.rowIndex];
    return member ? comparisonValue(member, column, session, multiWaveDelay(session, row, member)) : null;
  });
  const raw = column - delay;
  return raw < 0 || raw >= sourceLengthForDelay(row, session, delay) ? null : sourceValueAtHalfIndex(row, raw * 2);
}

function comparisonPreset(row) {
  const preset = row.source?.scope?.importPreset;
  return typeof preset === 'string' ? preset : '';
}

function comparisonDelayKeys(rows) {
  // source:N is only a position. Match duplicates in order, independently of
  // suffixes reserved by the other diagram, and retain IDs for temporary rows.
  const counts = new Map();
  return rows.map(row => {
    if (row.transient || row.arrayGroup?.index === -1) return row.rowId;
    const name = row.sourceName ?? row.name;
    const preset = comparisonPreset(row);
    const group = JSON.stringify([name, preset]);
    const occurrence = counts.get(group) || 0;
    counts.set(group, occurrence + 1);
    return JSON.stringify([name, occurrence, preset]);
  });
}

function comparisonWithDelays(session, overrides) {
  const base = session.comparisonBaseDelays || session.delays;
  const keys = session.comparisonDelayKeys || comparisonDelayKeys(session.rows);
  const resolved = Object.create(null);
  if (overrides) session.rows.forEach((row, index) => {
    const dly = overrides.signals?.[keys[index]];
    if (dly == null && overrides.commDly == null) return;
    resolved[row.rowId] = {
      commDly: overrides.commDly ?? base[index].commDly,
      dly: dly ?? base[index].dly
    };
  });
  return applySessionDelays({ ...session, comparisonBaseDelays: base, comparisonDelayKeys: keys,
    leftShiftSourceEnds: session.leftShiftSourceEnds || [] }, resolved, base);
}

function comparisonSourceOffsets(row, session) {
  if (!row.multiWave) return [rowDelay(session, row)];
  return row.multiWave.sources.map((item) => {
    const member = session.rows[item.rowIndex];
    return member ? multiWaveDelay(session, row, member) : 0;
  });
}

function comparisonStep(row, session) {
  if (!row) return 1;
  if (comparisonSourceOffsets(row, session).some((delay) => delay % 1)) return 0.5;
  if (row.multiWave?.sources.some((item) => rowCursorStep(session.rows[item.rowIndex]) === 0.5)) return 0.5;
  return rowCursorStep(row);
}

function canSkipComparisonSamples(row) {
  return !row.multiWave && !row.scopeValues
    && (!row.samples || !!row.changePoints || row.sampleTransitionCache.has('runs'));
}

function useComparisonBoundaries(a, b, left, right) {
  if (a.changePoints && !a.scopeValues || b.changePoints && !b.scopeValues) return true;
  if (a.multiWave || b.multiWave) {
    const hasGaps = (row, session) => row.multiWave?.sources.some(({rowIndex}) => {
      const member = session.rows[rowIndex];
      return member && (canSkipComparisonSamples(member) || multiWaveDelay(session, row, member) > 0);
    });
    return hasGaps(a, left) || hasGaps(b, right);
  }
  if (!canSkipComparisonSamples(a) || !canSkipComparisonSamples(b)) return false;
  const step = Math.min(comparisonStep(a, left), comparisonStep(b, right), 1);
  const savings = row => rawComparisonLength(row) >= 4 * step
    * Math.max(1, row.changePoints?.indices.length ?? row.sampleTransitionCache.get('runs')?.length ?? row.segments.length);
  return savings(a) && savings(b);
}

// Each pair is visited in chronological order. Read a point and its next
// boundary together, without searching both arrays again for every sample.
function comparisonPointReader(row, session, delay = rowDelay(session, row)) {
  if (row.multiWave) {
    const members = row.multiWave.sources.map(({ rowIndex }) => {
      const member = session.rows[rowIndex];
      if (!member) return null;
      const offset = multiWaveDelay(session, row, member);
      return comparisonPointReader(member, session, offset) || {
        read(column) {
          this.next = comparisonNextBoundary(member, column, session, offset);
          return comparisonValue(member, column, session, offset);
        }
      };
    });
    // Only the comparison loop sees this tuple. Inspector values are read
    // separately, so a new tuple is not needed on every half cycle.
    const tuple = new Array(members.length).fill(null);
    return {
      next: 0,
      read(column) {
        if (column < this.next) return tuple;
        this.next = Infinity;
        for (let i = 0; i < members.length; i++) {
          const reader = members[i];
          if (!reader) continue;
          tuple[i] = reader.read(column);
          this.next = Math.min(this.next, reader.next);
        }
        return tuple;
      }
    };
  }
  if (!row.changePoints || row.scopeValues) return null;
  const { indices, values } = row.changePoints;
  const end = sourceLengthForDelay(row, session, delay) + delay;
  const step = rowSampleStep(row);
  let index = -1, value = null;
  return {
    next: delay,
    read(column) {
      if (column < this.next) return value;
      if (column >= end) {
        this.next = Infinity;
        value = null;
        return value;
      }
      // A negative delay may clip a long prefix. Seek once, then advance
      // one change at a time even when the other signal is sampled faster.
      if (index < 0 || (index + 2 < indices.length && indices[index + 2] * step + delay <= column)) {
        index = retainedPointIndex(indices, Math.floor((column - delay + 1e-9) / step));
      } else index++;
      this.next = index + 1 < indices.length ? Math.min(end, indices[index + 1] * step + delay) : end;
      value = changePointValue(values[index]);
      return value;
    }
  };
}

function comparisonNextBoundary(row, column, session, delay = rowDelay(session, row)) {
  if (!row) return Infinity;
  if (row.multiWave) {
    // A tuple is constant until the first member starts, changes or ends.
    let next = Infinity;
    for (const source of row.multiWave.sources) {
      const member = session.rows[source.rowIndex];
      if (!member) continue;
      const offset = multiWaveDelay(session, row, member);
      next = Math.min(next, comparisonNextBoundary(member, column, session, offset));
      if (next <= column) break;
    }
    return next;
  }
  const raw = column - delay;
  const length = sourceLengthForDelay(row, session, delay);
  if (raw >= length) return Infinity;
  if (raw < 0) return delay;
  if (!canSkipComparisonSamples(row)) return column;
  // Cached run starts are in cycles, unlike the sample indices in changePoints.
  const runs = row.sampleTransitionCache.get('runs');
  if (runs) return Math.min(length, runs[retainedPointIndex(runs, raw) + 1] ?? length) + delay;
  const indices = row.changePoints?.indices;
  if (!indices) {
    // Ordinary WaveDrom data (including the half-cycles of clocks) already has runs.
    const segment = row.segments.at(findFirstSegment(row.segments, raw + 1e-7));
    return Math.min(length, segment?.end ?? length) + delay;
  }
  const step = rowSampleStep(row);
  const next = retainedPointIndex(indices, Math.floor((raw + 1e-9) / step)) + 1;
  return (next < indices.length ? Math.min(length, indices[next] * step) : length) + delay;
}

async function startComparison(request) {
  if (!activeSession) throw new Error('示波器尚未加载完成');
  const generation = ++comparisonGeneration;
  const reusableLeft = request.reuseLeft ? (retainedComparisonSessions || comparison)?.left : null;
  const reusableRight = request.reuseRight ? (retainedComparisonSessions || comparison)?.right : null;
  retainedComparisonSessions = comparison = null;
  if ((request.reuseLeft && !reusableLeft) || (request.reuseRight && !reusableRight)) {
    throw new Error('比较数据已失效，请重新加载');
  }
  comparisonProgress = { phase: '正在解析比较图并计算公式', fraction: 0 };
  const check = () => { if (generation !== comparisonGeneration) throw new Error('比较已取消'); };
  let left = reusableLeft;
  if (!left) {
    const source = request.leftDocument
      ? await createSession(request.leftDocument.content, request.leftDocument.transientState, null, request.leftParameterData)
      : request.currentContent ? await createSession(request.currentContent, null) : activeSession;
    check();
    left = Object.assign({}, source, { rows: source.rows.map((row, index) => Object.assign({}, row, {
      name: Array.isArray(request.currentNames) ? String(request.currentNames[index] || row.name) : row.name
    })) });
  }
  left = comparisonWithDelays(left, request.leftDelays);
  const right = comparisonWithDelays(reusableRight ||
    await createSession(request.content, request.transient, null, request.rightParameterData), request.rightDelays);
  check();
  const result = await global.VisualWaveDromScopeCompareCore.compare(left, right, {
    single: request.single === true,
    length: comparisonLength,
    value: comparisonValue,
    reader: comparisonPointReader,
    next: comparisonNextBoundary,
    useBoundaries: (a, b) => useComparisonBoundaries(a, b, left, right),
    start: (row, session) => row.multiWave ? 0 : rowDelay(session, row),
    step: comparisonStep,
    padded: (a, b) => !!(a && (a.source.scope?.sparseImport || comparisonSourceOffsets(a, left).some(Boolean))
      || b && (b.source.scope?.sparseImport || comparisonSourceOffsets(b, right).some(Boolean))),
    check,
    progress: (progress) => { comparisonProgress = Object.assign({ phase: '正在逐列比较' }, progress); }
  });
  check();
  comparison = Object.assign(result, { left, right, generation });
  return {
    generation, total: result.total, errorCount: result.errors.length,
    pairs: result.pairs.map(({ intervals, ...pair }) => pair),
    left: prepareResponse(left), right: prepareResponse(right)
  };
}

async function comparisonWindow(request) {
  const snapshot = comparison;
  const cancelled = () => !snapshot || comparison !== snapshot || request.generation !== snapshot.generation
    || request.windowToken != null && request.windowToken <= (snapshot.cancelledWindowToken || 0);
  if (cancelled()) return { cancelled: true };
  const pairIndices = request.pairIndices || [];
  if (!request.pairIndices) {
    const end = Math.min(request.rowEnd ?? snapshot.pairs.length, snapshot.pairs.length);
    for (let i = Math.max(0, request.rowStart || 0); i < end; i++) {
      const { name } = snapshot.pairs[i];
      if (!request.collapsedPairs?.has(name) && !request.filteredPairs?.has(name)) pairIndices.push(i);
    }
  }
  const data = [];
  for (const side of ['left', 'right']) {
    const session = snapshot[side];
    const window = request.start >= session.totalColumns ? { rows: [] } : await createWindow(Object.assign({}, request, {
      rowIndices: pairIndices.map(index => snapshot.pairs[index][side]).filter(index => index >= 0),
      modes: request[side + 'Modes'], busFormats: request[side + 'BusFormats'], analogFormats: request[side + 'AnalogFormats']
    }), session, cancelled);
    if (cancelled() || window.cancelled) return { cancelled: true };
    data.push(window);
  }
  const width = clamp(Math.ceil(Number(request.width) || 1000), 32, 8192);
  const span = Math.max(1e-9, request.end - request.start);
  const errors = [];
  const errorBounds = [];
  let sliceStarted = performance.now();
  for (const pair of pairIndices) {
    if (cancelled()) return { cancelled: true };
    const runs = snapshot.pairs[pair].intervals;
    const first = runs.firstEndingAfter(request.start);
    const limit = runs.startCount(request.end, false);
    if (request.compactDifferences && limit - first >= 128 && limit - first <= width * 2) {
      // Transfer only the visible half-cycle ticks, never detach the index
      // used by difference navigation and later windows.
      errorBounds.push({ pair, ticks: runs.bounds.slice(first * 2, limit * 2) });
    } else if (limit - first <= width * 2) {
      for (let index = first; index < limit; index++) {
        errors.push({ pair, start: runs.startAt(index), end: runs.endAt(index) });
      }
    } else {
      // Sample display pixels only; keep exact intervals for inspection and navigation.
      let firstPixel = -1, index = first;
      for (let x = 0; x <= width; x += 1) {
        const left = request.start + x / width * span;
        const right = request.start + (x + 1) / width * span;
        if (index < limit && runs.endAt(index) <= left) index = runs.firstEndingAfter(left);
        const hit = x < width && index < limit && runs.startAt(index) < right;
        if (hit && firstPixel < 0) firstPixel = x;
        if (!hit && firstPixel >= 0) {
          errors.push({ pair, start: request.start + firstPixel / width * span, end: left, bucketWidth: span / width });
          firstPixel = -1;
        }
      }
    }
    if (performance.now() - sliceStarted >= 8) {
      await new Promise(resolve => setTimeout(resolve, 0));
      sliceStarted = performance.now();
    }
  }
  if (cancelled()) return { cancelled: true };
  const result = { left: data[0], right: data[1], errors };
  if (errorBounds.length) result.errorBounds = errorBounds;
  return result;
}

function swapComparison(generation) {
  if (!comparison || comparison.generation !== generation) throw new Error('比较数据已失效，请重新加载');
  // Keep pair and interval order so the current viewport and error indexes stay valid.
  comparison.generation = ++comparisonGeneration;
  [comparison.left, comparison.right] = [comparison.right, comparison.left];
  comparison.pairs.forEach(pair => {
    [pair.left, pair.right] = [pair.right, pair.left];
    pair.diagnostics = [pair.diagnostics[1], pair.diagnostics[0]];
  });
  return { generation: comparison.generation };
}

function comparisonError(pair, at, position) {
  const { intervals, left, right } = comparison.pairs[pair];
  const start = intervals.startAt(at);
  const column = position ?? start;
  const error = {
    pair, start, end: intervals.endAt(at), reason: intervals.reasonAt(at),
    index: comparison.errors.rank(start, pair),
    leftValue: comparisonValue(comparison.left.rows[left], column, comparison.left),
    rightValue: comparisonValue(comparison.right.rows[right], column, comparison.right)
  };
  if (position != null) error.position = position;
  return error;
}

function findComparisonDifference(request) {
  if (!comparison || request.generation !== comparison.generation) return null;
  const { pairs } = comparison;
  const previous = request.direction < 0;
  let column = Number(request.column);
  let remaining = clamp(Math.floor(request.count || 1), 1, 32);
  let selected = null;
  // Merge only the requested stops. Long differences on one row must not
  // hide short runs on another, and a tied cycle is visited just once.
  while (remaining-- > 0) {
    let best = null;
    for (let pair = 0; pair < pairs.length; pair++) {
      const { intervals, name } = pairs[pair];
      if (!intervals.length) continue;
      let at = previous ? intervals.startCount(column, false) - 1
        : intervals.startCount(column, request.hasCursor || !!selected);
      // A change in reason (value -> length) does not start a new run.
      while (at > 0 && at < intervals.length && intervals.endAt(at - 1) === intervals.startAt(at)) {
        at += previous ? -1 : 1;
      }
      if (at < 0 || at >= intervals.length) continue;
      const start = intervals.startAt(at);
      if (!best || (previous ? start > best.start : start < best.start)
          || (start === best.start && best.hidden && !request.filteredPairs?.has(name))) {
        best = { pair, at, start, hidden: request.filteredPairs?.has(name) };
      }
    }
    if (!best) break;
    selected = best;
    column = best.start;
  }
  if (!selected) return null;
  const { pair, at } = selected;
  const intervals = pairs[pair].intervals;
  const error = comparisonError(pair, at);
  let end = error.end;
  for (let i = at + 1; i < intervals.length && intervals.startAt(i) === end; i++) end = intervals.endAt(i);
  return { ...error, runStart: error.start, runEnd: end };
}

function inspectComparison(request) {
  if (!comparison || request.generation !== comparison.generation) return null;
  const pair = comparison.pairs[request.pair];
  if (!pair) return null;
  const position = Math.floor(Number(request.column) * 2) / 2;
  if (!Number.isFinite(position) || position < 0 || position >= comparison.total) return null;
  const at = pair.intervals.firstEndingAfter(position);
  if (at < pair.intervals.length && position >= pair.intervals.startAt(at)) {
    return comparisonError(request.pair, at, position);
  }
  // Dense views merge runs into pixel buckets. A click in a bucket may
  // land on an equal sample. Only inspect its two neighbouring runs.
  const marker = request.marker;
  if (!marker || !(marker.start < marker.end)) return null;
  const runs = pair.intervals;
  const before = at > 0 && runs.endAt(at - 1) > marker.start ? runs.endAt(at - 1) - 0.5 : -Infinity;
  const after = at < runs.length && runs.startAt(at) < marker.end ? runs.startAt(at) : Infinity;
  const target = marker.column ?? position;
  if (Number.isFinite(before) && target - before <= after - target) {
    return comparisonError(request.pair, at - 1, before);
  }
  return Number.isFinite(after) ? comparisonError(request.pair, at, after) : null;
}

function comparisonSignalsAtColumn(request) {
  if (!comparison || request.generation !== comparison.generation) return null;
  const column = request.column;
  if (!Number.isFinite(column) || column < 0 || column >= comparison.total) return [];
  const names = [];
  for (const pair of comparison.pairs) {
    const at = pair.intervals.firstEndingAfter(column);
    if (at < pair.intervals.length && pair.intervals.startAt(at) <= column) names.push(pair.name);
  }
  return names;
}

async function handleRequest(message) {
  const request = message || {};
  const requestId = request.requestId;
  try {
    let result;
    if (request.type === 'dispose') {
      sessionGeneration += 1; comparisonGeneration += 1; latestWindowGeneration += 1;
      retainedNavigation = null;
      activeSession = retainedComparisonSessions = comparison = comparisonProgress = null;
      result = { cancelled: true };
    } else if (request.type === 'compare-start') {
      result = await startComparison(request);
    } else if (request.type === 'compare-swap') {
      result = swapComparison(request.generation);
    } else if (request.type === 'compare-close') {
      comparisonGeneration += 1;
      const sessions = comparison || retainedComparisonSessions;
      retainedComparisonSessions = sessions && (request.keepLeft || request.keepRight) ? {
        left: request.keepLeft ? sessions.left : null,
        right: request.keepRight ? sessions.right : null
      } : null;
      comparison = comparisonProgress = null;
      result = { cancelled: true };
    } else if (request.type === 'compare-progress') {
      result = comparisonProgress;
    } else if (request.type === 'compare-window') {
      result = await comparisonWindow(request);
    } else if (request.type === 'compare-cancel-window') {
      if (comparison && comparison.generation === request.generation) {
        comparison.cancelledWindowToken = Math.max(comparison.cancelledWindowToken || 0, request.token);
      }
      result = { cancelled: true };
    } else if (request.type === 'compare-inspect') {
      result = inspectComparison(request);
    } else if (request.type === 'compare-current-differences') {
      result = comparisonSignalsAtColumn(request);
    } else if (request.type === 'compare-navigate') {
      result = comparison && comparison.generation === request.generation
        ? navigateCursor(request, comparison[request.side === 'right' ? 'right' : 'left'])
        : { found: false };
    } else if (request.type === 'compare-error') {
      const hit = comparison && comparison.generation === request.generation
        ? comparison.errors.locate(request.index) : null;
      result = hit ? comparisonError(hit.pair, hit.at) : null;
    } else if (request.type === 'compare-difference') {
      result = findComparisonDifference(request);
    } else if (request.type === 'cancel-window') {
      latestWindowGeneration = Math.max(
        latestWindowGeneration,
        Math.max(0, Math.floor(finiteNumber(request.windowGeneration) || 0))
      );
      result = { cancelled: true, latestGeneration: latestWindowGeneration };
    } else if (request.type === 'prepare') {
      retainedNavigation = null;
      const generation = ++sessionGeneration;
      latestWindowGeneration = 0;
      const session = await createSession(request.content, request.transient, null, request.parameterData);
      if (generation !== sessionGeneration) return { requestId, ok: true, result: { cancelled: true } };
      activeSession = session;
      result = prepareResponse();
    } else if (request.type === 'formulas') {
      if (!activeSession) throw new Error('Scope session has not been prepared');
      const generation = ++sessionGeneration;
      const session = await createSession(
        activeSession.originalContent,
        request.transient,
        activeSession
      );
      if (generation !== sessionGeneration) return { requestId, ok: true, result: { cancelled: true } };
      activeSession = session;
      result = prepareResponse();
    } else if (request.type === 'window') {
      latestWindowGeneration = Math.max(
        latestWindowGeneration,
        Math.max(0, Math.floor(finiteNumber(request.windowGeneration) || 0))
      );
      result = await createWindow(request);
    } else if (request.type === 'set-delays') {
      if (!activeSession) throw new Error('Scope session has not been prepared');
      sessionGeneration += 1;
      latestWindowGeneration = 0;
      activeSession = applySessionDelays({ ...activeSession,
        transient: { ...activeSession.transient, delays: request.delays } }, request.delays);
      result = { totalColumns: activeSession.totalColumns, delays: activeSession.delays,
        simplifyStep: simplifyStep(activeSession) };
    } else if (request.type === 'label-points') {
      result = labelPoints(request);
    } else if (request.type === 'inspect') {
      result = inspectCursor(request);
    } else if (request.type === 'snap') {
      result = snapCursor(request);
    } else if (request.type === 'style-source') {
      result = { content: buildStyledSource(request) };
    } else if (request.type === 'release-retained') {
      retainedNavigation = null;
    } else if (request.type === 'navigate') {
      if (request.retained?.id != null) {
        if (request.retained.columns) retainedNavigation = request.retained;
        else if (retainedNavigation?.id !== request.retained.id) throw new Error('简化数据已变化，请重新跳转');
        else request.retained = retainedNavigation;
      }
      result = navigateCursor(request);
      if (result.found && request.readout) {
        result.readout = inspectCursor({
          ...request.readout, column: result.column, multiWaveHidden: request.multiWaveHidden
        });
      }
    } else if (request.type === 'simplify') {
      result = createSimplifiedModel(request);
    } else if (request.type === 'build') {
      if (!activeSession) throw new Error('Scope session has not been prepared');
      result = {
        content: buildSimplifiedContent(request.model, request),
        model: request.model
      };
    } else {
      throw new Error('Unsupported scope worker request: ' + String(request.type || ''));
    }
    return { requestId, ok: true, result };
  } catch (error) {
    return {
      requestId,
      ok: false,
      error: error && error.message ? error.message : String(error)
    };
  }
}

// Transfer only newly allocated display buffers. The source arrays and the
// worker's session caches must remain usable for cursor queries and redraws.
function visitWindowSeries(result, visit) {
  const walk = (window) => {
    for (const row of window.rows) {
      if (row.data.kind === 'multi-analog') {
        for (const series of row.data.series) visit(series.data);
      } else {
        visit(row.data, row.mode);
      }
    }
  };
  if (result.rows) walk(result);
  else {
    walk(result.left);
    walk(result.right);
  }
}

// Adjacent runs share each boundary: [start, value, start, value, ..., end].
// Only encode labels that round-trip exactly. NaN represents a digital X,
// not a bus label containing "x" or "NaN".
function packBusSegments(items) {
  const numbers = new Float64Array(2 * items.length + 1);
  let start = items[0].start;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.start !== start) return null;
    let value;
    if (item.kind === 'bus' && item.state === 'bus') {
      value = Number(item.value);
      if (!Number.isFinite(value) || String(value) !== item.value) return null;
    } else if (item.kind === 'digital' && item.state === 'x' && item.value === 'x') {
      value = NaN;
    } else return null;
    numbers[2 * i] = start;
    numbers[2 * i + 1] = value;
    start = item.end;
  }
  numbers[2 * items.length] = start;
  return { numbers, packedBus: true, length: items.length };
}

function readBusSegment(numbers, index, cell) {
  const p = index * 2;
  const value = numbers[p + 1];
  const unknown = Number.isNaN(value);
  cell.start = numbers[p];
  cell.end = numbers[p + 2];
  cell.kind = unknown ? 'digital' : 'bus';
  cell.state = unknown ? 'x' : 'bus';
  // The painter only needs text for cells wide enough to show a label.
  cell.value = unknown ? 'x' : value;
  return cell;
}

function packWindowSeries(data, transfers, compactBus) {
  const { kind, items } = data;
  if (items?.numbers) {
    transfers.push(items.numbers.buffer);
    if (items.readout) transfers.push(items.readout.values.buffer);
    return;
  }
  if (!items || items.length < 256) return;
  if (compactBus && kind === 'segments' && !data.packedArray) {
    const packed = packBusSegments(items);
    if (packed) {
      data.items = packed;
      transfers.push(packed.numbers.buffer);
      return;
    }
  }
  const points = kind === 'points';
  const buckets = kind === 'buckets';
  if (!points && !buckets && kind !== 'segments') return;

  // Keep coordinates at double precision, including fractional delays. Leave
  // formatted strings alone: a numeric conversion would lose 64-bit labels.
  const stride = points ? 2 : buckets ? 6 : 3;
  const numbers = new Float64Array(items.length * stride);
  const values = points ? null : new Array(items.length);
  for (let i = 0, p = 0; i < items.length; i++, p += stride) {
    const item = items[i];
    if (points) {
      numbers[p] = item[0];
      numbers[p + 1] = item[1] ?? NaN;
      continue;
    }
    numbers[p] = item.start;
    numbers[p + 1] = item.end;
    values[i] = item.value;
    if (buckets) {
      numbers[p + 2] = (item.high ? 1 : 0) | (item.low ? 2 : 0) | (item.unknown ? 4 : 0)
        | (item.bus ? 8 : 0) | (item.binary ? 16 : 0) | (item.binary != null ? 32 : 0);
      // Delay padding has no change count or bus metadata.
      numbers[p + 3] = item.changes ?? -1;
      numbers[p + 4] = item.eventStart ?? NaN;
      numbers[p + 5] = item.eventEnd ?? NaN;
    } else {
      if (item.kind === 'bus' && item.state === 'bus') numbers[p + 2] = 1;
      else if (item.kind !== 'digital' || item.state !== item.value) return;
    }
  }
  data.items = { numbers, values, stride };
  transfers.push(numbers.buffer);
}

function unpackWindowSeries(data) {
  const packed = data.items;
  if (!packed?.numbers || packed.busLabels) return;
  const { numbers, values, stride } = packed;
  if (packed.packedBus) {
    data.items = Array.from({ length: packed.length }, (_, i) => {
      const cell = readBusSegment(numbers, i, {});
      cell.value = String(cell.value);
      return cell;
    });
    return;
  }
  const items = new Array(numbers.length / stride);
  for (let i = 0, p = 0; i < items.length; i++, p += stride) {
    const start = numbers[p], end = numbers[p + 1];
    if (data.kind === 'points') {
      items[i] = [start, Number.isNaN(end) ? null : end];
    } else if (data.kind === 'segments') {
      const value = values[i];
      items[i] = numbers[p + 2]
        ? { start, end, kind: 'bus', state: 'bus', value }
        : { start, end, kind: 'digital', state: value, value };
    } else {
      const flags = numbers[p + 2], changes = numbers[p + 3];
      if (changes < 0) {
        items[i] = { start, end, unknown: true };
        continue;
      }
      const bucket = { start, end, bus: !!(flags & 8), value: values[i], changes,
        eventStart: changes ? numbers[p + 4] : null, eventEnd: changes ? numbers[p + 5] : null };
      if (!data.packedArray) {
        bucket.high = !!(flags & 1);
        bucket.low = !!(flags & 2);
        bucket.unknown = !!(flags & 4);
        if (flags & 32) bucket.binary = !!(flags & 16);
      }
      items[i] = bucket;
    }
  }
  data.items = items;
}

function unpackWindowResult(result, keepDisplayBuffers = false) {
  visitWindowSeries(result, data => {
    if (keepDisplayBuffers && (data.kind === 'points' || data.items?.packedBus)) return;
    unpackWindowSeries(data);
  });
}

if (typeof document === 'undefined' && global && typeof global.postMessage === 'function') {
  global.addEventListener('message', (event) => {
    const request = event.data || {};
    void handleRequest(request).then((response) => {
      const transfers = [];
      if (request.packWindow && (request.type === 'window' || request.type === 'compare-window')
          && response.ok && !response.result.cancelled) {
        for (const group of response.result.errorBounds || []) transfers.push(group.ticks.buffer);
        visitWindowSeries(response.result, (data, mode) =>
          packWindowSeries(data, transfers, request.compactBusSegments && mode === 'bus'));
        if (transfers.length) response.packedWindow = true;
      }
      if (!transfers.length) return global.postMessage(response);
      try {
        global.postMessage(response, transfers);
      } catch (_error) {
        // Older hosts may reject a transfer list but still clone typed arrays.
        global.postMessage(response);
      }
    }).catch((error) => {
      global.postMessage({ requestId: request.requestId, ok: false, error: String(error.message || error) });
    });
  });
} else if (global) {
  global.VisualWaveDromScopeWorkerCore = {
    handleRequest,
    formatBusValue,
    formatMappedBusValue,
    analogReadout,
    busLabelFormatter,
    ensureAnalogLevels,
    visitAnalogBucket,
    retainedPointIndex,
    lastCursorColumn,
    unpackWindowResult,
    readBusSegment,
    visitBusPixels,
    captureSignalConfigs,
    restoreSignalConfigs,
    fallbackSignalName,
    scopeReferenceEdits,
    renameTransientReferences,
    scopeSourceBindings,
    scopeReferenceIndex,
    scopeRenamePlan,
    scopeRowRenames,
    matchScopeSourceRows,
    bindScopeSourceRows,
    bindScopeRows,
    reindexScopeRows,
    normalizeMultiWaveScales,
    resolveAnalogDisplayRange
  };
}
})(typeof self !== 'undefined' ? self : this);
