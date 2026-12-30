(function (root, factory) {
  'use strict';

  const api = factory(typeof module === 'object' && module.exports && typeof require === 'function'
    ? require('./visualwavedrom-bigdata.js') : root.VisualWaveDromBigData);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.VisualWaveDromJsonBigData = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function (bigData) {
  'use strict';

  const VIEW_METADATA_KEY = '__vwdView';
  const DEFAULT_CHUNK_SIZE = 8192;
  const PATCH_CHUNK_THRESHOLD = 1024 * 1024;

  // Preserve non-round-tripping tokens across edits in both the editor and scope worker.
  // A fixed prefix lets the regexp engine skip short integers in dense
  // sample arrays without starting a 16-digit repetition at every digit.
  const exactNumberCandidate = new RegExp('\\d'.repeat(16) + String.raw`|\d[.eE]\d|\d[eE][+-]\d|-0\b`);
  function mayContainExactNumbers(text) {
    return exactNumberCandidate.test(text);
  }

  // Short integers round-trip unchanged. Skip those samples and quoted wave
  // strings, but inspect the whole number for decimals, exponents and -0.
  function hasExactNumberToken(text, visit) {
    // Batch adjacent short labels in compact arrays, stopping at the opening
    // quote of the last string. Bound the batch so long wave strings and
    // escaped labels still use indexOf. Numbers start at a JSON value boundary.
    const token = /"(?:[^"\\]{0,16}","){0,32}|(?:^|[\s\[,:])(-?\d+(?:\.\d+(?:[eE][+-]?\d+)?|[eE][+-]?\d+)|-?\d{16,}|-0\b)/g;
    let found = false, match;
    while ((match = token.exec(text))) {
      const raw = match[1];
      if (!raw) {
        let at = token.lastIndex - 1;
        while ((at = text.indexOf('"', at + 1)) !== -1) {
          let pos = at;
          while (text[pos - 1] === '\\') pos--;
          if ((at - pos) % 2 === 0) break;
        }
        if (at < 0) break;
        token.lastIndex = at + 1;
        continue;
      }
      if (String(Number(raw)) === raw) continue;
      if (!visit) return true;
      found = true;
      visit(raw, token.lastIndex - raw.length, token.lastIndex);
    }
    return found;
  }

  function createWaveEditCodec(texts, incomingNumbers, reservedValues) {
    if (!incomingNumbers && !texts.some(mayContainExactNumbers)) return JSON;
    // NUL must be escaped in JSON. Pick an escape sequence absent from both
    // inputs, so even a user string containing the same digits stays a string.
    let marker = '\\u0000';
    function chooseMarker() {
      // Imports can add arbitrary strings. Only inspect them if a protected
      // number actually exists, so ordinary large imports need no extra copy.
      const incoming = reservedValues == null ? '' : JSON.stringify(reservedValues);
      while (incoming.includes(marker) || texts.some(text => text.includes(marker))) marker += marker;
    }
    if (incomingNumbers) chooseMarker();
    const protectedTexts = new Map();
    for (const text of texts) {
      let result = '', start = 0;
      hasExactNumberToken(text, (raw, at, end) => {
        if (!start && !incomingNumbers && !protectedTexts.size) chooseMarker();
        result += text.slice(start, at) + '"' + marker + raw + '"';
        start = end;
      });
      if (start) protectedTexts.set(text, result + text.slice(start));
    }
    if (!protectedTexts.size && !incomingNumbers) return JSON;
    const prefix = '\0'.repeat(marker.length / 6);
    const restore = new RegExp('"(?:\\\\u0000){' + prefix.length + '}(-?[0-9.eE+-]+)"', 'g');
    return {
      numberToken(raw) { return prefix + raw; },
      numberText(value) {
        return typeof value === 'string' && value.startsWith(prefix) ? value.slice(prefix.length) : null;
      },
      parse(text, releaseText = false, reviver) {
        if (!protectedTexts.has(text)) return JSON.parse(text, reviver);
        JSON.parse(text); // Validate the original tokens before quoting them.
        const result = JSON.parse(protectedTexts.get(text), reviver);
        if (releaseText) protectedTexts.delete(text);
        return result;
      },
      stringify(value, replacer, space) {
        return JSON.stringify(value, replacer, space).replace(restore, '$1');
      }
    };
  }

  // Parameter values are editable text, but revisions and other metadata are numbers.
  function parseParameterJson(text) {
    const codec = createWaveEditCodec([text]);
    if (codec === JSON) return JSON.parse(text);
    return codec.parse(text, true, (key, value) => {
      const raw = codec.numberText(value);
      if (raw === null) return value;
      return key === 'val' ? raw : Number(raw);
    });
  }

  function isObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function isDataCode(code) {
    return code === 61 || (code >= 50 && code <= 57); // '=' or '2' through '9'
  }

  function cloneValue(value) {
    if (value === null || typeof value !== 'object') return value;
    if (typeof structuredClone === 'function') return structuredClone(value);
    return JSON.parse(JSON.stringify(value));
  }

  // Some engines report neither a line nor an offset for a JSON.parse failure.
  // Walk tokens only on that error path; no second document is constructed.
  function findJsonErrorOffset(text) {
    const token = /[ \t\r\n]+|"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?|true|false|null|[{}\[\],:]/y;
    const containers = [];
    let expected = 'value';
    while (token.lastIndex < text.length) {
      const offset = token.lastIndex;
      const match = token.exec(text);
      if (!match) return offset;
      const ch = match[0][0];
      if (ch <= ' ') continue;
      if (ch === '}' || ch === ']') {
        if (containers.pop() !== ch || (expected !== 'separator' && expected !== 'first')) return offset;
        expected = 'separator';
        continue;
      }
      if (expected === 'separator') {
        if (ch !== ',' || !containers.length) return offset;
        expected = containers.at(-1) === '}' ? 'key' : 'value';
      } else if (expected === 'key' || (expected === 'first' && containers.at(-1) === '}')) {
        if (ch !== '"') return offset;
        expected = 'colon';
      } else if (expected === 'colon') {
        if (ch !== ':') return offset;
        expected = 'value';
      } else if (ch === '[' || ch === '{') {
        containers.push(ch === '[' ? ']' : '}');
        expected = 'first';
      } else if (ch === ':' || ch === ',') {
        return offset;
      } else {
        expected = 'separator';
      }
    }
    return text.length;
  }

  function cloneScopeForWindow(scope) {
    if (!isObject(scope)) return cloneValue(scope);
    const copy = {};
    Object.keys(scope).forEach(function (key) {
      if (omitScopeWindowField(key, scope[key])) return;
      copy[key] = cloneValue(scope[key]);
    });
    return copy;
  }

  function omitScopeWindowField(key, value) {
    if (key === 'samples') return Array.isArray(value);
    if (key === 'values') return Array.isArray(value) && value.length > 2048;
    if (key === 'changePoints') return isObject(value) && value.indices?.length > 2048;
    return key === 'derivedCache' && isObject(value);
  }

  function clampInteger(value, minimum, maximum) {
    const number = Number.isFinite(Number(value)) ? Math.floor(Number(value)) : minimum;
    return Math.max(minimum, Math.min(maximum, number));
  }

  function isRenderedSignalRow(signal) {
    if (!isObject(signal)) return false;
    const hasChildren = Array.isArray(signal.children);
    const hasSignalField = ['name', 'wave', 'node', 'data', 'period', 'phase'].some(function (key) {
      return Object.prototype.hasOwnProperty.call(signal, key);
    });
    return !hasChildren || hasSignalField;
  }

  function normalizeDataValues(data) {
    if (Array.isArray(data)) return data;
    return bigData.normalizeDataValues(data);
  }

  function collectDataColumns(wave) {
    const columns = [];
    const text = String(wave || '');
    for (let column = 0; column < text.length; column += 1) {
      if (isDataCode(text.charCodeAt(column))) columns.push(column);
    }
    return columns;
  }

  function countDataColumns(wave, end) {
    const text = typeof wave === 'string' ? wave : '';
    const limit = end == null ? text.length : Math.min(end, text.length);
    let count = 0, i = 0;
    if (limit >= 1024) {
      // Skip long runs natively. Cap matches to avoid allocating per cell on alternating data.
      const runs = /[2-9=]+/g;
      const prefix = limit < text.length ? text.slice(0, Math.ceil(limit)) : text;
      for (let k = 0; k < 32; k++) {
        const match = runs.exec(prefix);
        if (!match) return count;
        count += match[0].length;
        i = runs.lastIndex;
      }
    }
    for (; i < limit; i++) {
      if (isDataCode(text.charCodeAt(i))) count++;
    }
    return count;
  }

  function measureSignalList(signals, metrics) {
    if (!Array.isArray(signals)) return metrics;
    signals.forEach(function (signal) {
      if (Array.isArray(signal)) {
        metrics.groupCount += 1;
        measureSignalList(signal, metrics);
        return;
      }
      if (!isObject(signal)) return;
      if (isRenderedSignalRow(signal)) {
        const sparse = globalThis.VisualWaveDromBigData?.sparsePointData(signal);
        const waveLength = sparse?.totalSamples || (typeof signal.wave === 'string' ? signal.wave.length : 0);
        if (sparse) metrics.sparseCount += 1;
        metrics.signalCount += 1;
        metrics.cellCount += waveLength;
        metrics.maxWaveLength = Math.max(metrics.maxWaveLength, waveLength);
        metrics.dataCellCount += countDataColumns(signal.wave);
      }
      if (Array.isArray(signal.children)) measureSignalList(signal.children, metrics);
    });
    return metrics;
  }

  function measureSource(source) {
    return measureSignalList(source && source.signal, {
      signalCount: 0,
      sparseCount: 0,
      groupCount: 0,
      maxWaveLength: 0,
      cellCount: 0,
      dataCellCount: 0,
      edgeCount: source && Array.isArray(source.edge) ? source.edge.length : 0
    });
  }

  // The import source is plain JSON. Keep rows (including nested groups)
  // separate, and let native JSON encode strings, keys and sample blocks.
  function* compactImportParts(value, rows, positions, labelRow) {
    if (Array.isArray(value)) {
      const blockSize = 16384;
      if (!rows && value.length <= blockSize) {
        const part = JSON.stringify(value);
        // The encoded labels already tell us if any line breaks are
        // possible. Cache their height before the first viewport is built.
        if (labelRow) bigData.prepareDataLines(labelRow, part);
        yield part;
        return;
      }
      yield '[';
      for (let i = 0; i < value.length; i += rows ? 1 : blockSize) {
        if (i) yield ',';
        if (rows) yield* compactImportParts(value[i], true, positions);
        else yield JSON.stringify(value.slice(i, i + blockSize)).slice(1, -1);
      }
      yield ']';
    } else if (value && typeof value === 'object') {
      const start = positions.offset;
      yield '{';
      let first = true;
      for (const key of Object.keys(value)) {
        if (value[key] === undefined) continue;
        yield (first ? '' : ',') + JSON.stringify(key) + ':';
        first = false;
        yield* compactImportParts(value[key], key === 'signal' || key === 'children', positions,
          rows && key === 'data' ? value : null);
      }
      yield '}';
      if (rows) {
        positions.rowEnds.set(start, positions.offset);
        // Track the whole subtree: a parameter in a child also requires
        // visiting its parent, even if all of the parent's labels are literal.
        if (positions.lastExpression <= start) positions.literalRows.add(value);
      }
    } else {
      yield JSON.stringify(value) ?? 'null';
    }
  }

  async function encodeCompactImport(source, checkpoint) {
    const parts = [];
    // Count the emitted JSON, including escaping, in the editor's UTF-16 units.
    const positions = { offset: 0, rowEnds: new Map(), lastExpression: 0, literalRows: new WeakSet() };
    for (const part of compactImportParts(source, false, positions)) {
      parts.push(part);
      positions.offset += part.length;
      // Native JSON strings keep '{' literal. A standalone opening brace
      // here is an object delimiter, not the start of a parameter expression.
      if (part !== '{' && part.includes('{')) positions.lastExpression = positions.offset;
      const pause = checkpoint();
      if (pause) await pause;
    }
    return { text: parts.join(''), literal: !positions.lastExpression,
      literalRows: positions.lastExpression ? positions.literalRows : undefined, rowEnds: positions.rowEnds };
  }

  function visitSignalObjects(signals, visit) {
    if (!Array.isArray(signals)) return;
    for (const signal of signals) {
      if (Array.isArray(signal)) {
        visitSignalObjects(signal, visit);
      } else if (isObject(signal)) {
        visit(signal);
        if (Array.isArray(signal.children)) visitSignalObjects(signal.children, visit);
      }
    }
  }

  // Window fragments have hidden tails. An ordinal moves with its JSON object even
  // when names are duplicated, and does not prevent renaming in place.
  function windowRowContext(source) {
    const reserved = new Set();
    visitSignalObjects(source.signal, signal => {
      for (const key of Object.keys(signal)) {
        if (key.startsWith('__vwdRow')) reserved.add(key);
      }
    });
    let key = '__vwdRow';
    for (let i = 1; reserved.has(key); ++i) key = '__vwdRow' + i;
    return { key, row: 0, nodeChanged: false };
  }

  function sliceSignalObject(signal, start, end, context) {
    const copy = { [context.key]: ++context.row };
    Object.keys(signal).forEach(function (key) {
      if (key === 'children') return;
      if (key === 'wave') {
        copy.wave = typeof signal.wave === 'string' ? signal.wave.slice(start, end) : signal.wave;
        return;
      }
      if (key === 'node') {
        // Unlike the wave cells, the editable nodes include the end boundary.
        copy.node = typeof signal.node === 'string' ? signal.node.slice(start, end + 1) : signal.node;
        return;
      }
      if (key === 'data') return;
      if (key === 'scope') {
        copy.scope = cloneScopeForWindow(signal.scope);
        return;
      }
      copy[key] = cloneValue(signal[key]);
    });

    if (Object.prototype.hasOwnProperty.call(signal, 'data')) {
      const fullWave = typeof signal.wave === 'string' ? signal.wave : '';
      const count = countDataColumns(copy.wave);
      const first = count ? bigData.countDataBefore(signal, fullWave, start) : 0;
      if (Array.isArray(signal.data)) {
        copy.data = cloneValue(signal.data.slice(first, first + count));
      } else {
        const values = [];
        for (let i = 0; i < count; i++) {
          const value = bigData.dataLabelAt(signal, first + i);
          if (value === undefined) break;
          values.push(value);
        }
        copy.data = values.join(' ');
      }
    }

    if (Array.isArray(signal.children)) {
      copy.children = sliceSignalList(signal.children, start, end, context);
    }
    return copy;
  }

  function sliceSignalList(signals, start, end, context) {
    if (!Array.isArray(signals)) return cloneValue(signals);
    return signals.map(function (signal) {
      if (Array.isArray(signal)) {
        return sliceSignalList(signal, start, end, context);
      }
      if (!isObject(signal)) return cloneValue(signal);
      return sliceSignalObject(signal, start, end, context);
    });
  }

  function createWindowDocument(source, options) {
    if (!isObject(source)) throw new Error('Wave document root must be an object');
    const opts = options || {};
    const metrics = opts.metrics || measureSource(source);
    const totalColumns = Math.max(0, Number(metrics.maxWaveLength) || 0);
    const start = clampInteger(opts.start, 0, Math.max(0, totalColumns));
    const requestedEnd = Number.isFinite(Number(opts.end))
      ? Math.floor(Number(opts.end))
      : start + Math.max(1, Math.floor(Number(opts.size) || 1));
    const end = clampInteger(requestedEnd, start, Math.max(start, totalColumns));
    const result = {};
    result[VIEW_METADATA_KEY] = {
      mode: 'window',
      start: start,
      end: end,
      totalColumns: totalColumns,
      signalCount: metrics.signalCount
    };
    Object.keys(source).forEach(function (key) {
      if (key === VIEW_METADATA_KEY) return;
      result[key] = key === 'signal'
        ? sliceSignalList(source.signal, start, end, windowRowContext(source))
        : cloneValue(source[key]);
    });
    if (!Object.prototype.hasOwnProperty.call(result, 'signal')) result.signal = [];
    return {
      source: result,
      metrics: metrics,
      start: start,
      end: end,
      size: Math.max(0, end - start),
      totalColumns: totalColumns
    };
  }

  function mergeWindowScope(fullScope, windowScope) {
    if (!isObject(windowScope)) return cloneValue(windowScope);
    const result = {};
    for (const key of Object.keys(fullScope || {})) {
      if (omitScopeWindowField(key, fullScope[key]) && !Object.prototype.hasOwnProperty.call(windowScope, key)) {
        result[key] = fullScope[key];
      }
    }
    Object.keys(windowScope).forEach(function (key) {
      result[key] = cloneValue(windowScope[key]);
    });
    return result;
  }

  function copyEditableSignalFields(fullSignal, windowSignal) {
    const result = {};
    if (isObject(fullSignal.scope) && Object.keys(fullSignal.scope).some(key =>
      omitScopeWindowField(key, fullSignal.scope[key])
        && (!isObject(windowSignal.scope) || Object.prototype.hasOwnProperty.call(windowSignal.scope, key)))) {
      throw new Error('当前窗口省略了采样数据，请在完整 JSON 中删除或替换 ' + (fullSignal.name || '信号') + ' 的 scope 数据');
    }
    Object.keys(fullSignal).forEach(function (key) {
      if (key === 'children') return;
      const mergeSeparately = (key === 'scope' && isObject(fullSignal.scope))
        || (key === 'data' && Array.isArray(fullSignal.data));
      result[key] = mergeSeparately ? fullSignal[key] : cloneValue(fullSignal[key]);
    });
    Object.keys(result).forEach(function (key) {
      if (key === 'wave' || key === 'node' || key === 'data') return;
      if (!Object.prototype.hasOwnProperty.call(windowSignal, key)) delete result[key];
    });
    Object.keys(windowSignal).forEach(function (key) {
      if (key === 'children' || key === 'wave' || key === 'node' || key === 'data') return;
      result[key] = key === 'scope'
        ? mergeWindowScope(fullSignal.scope, windowSignal.scope)
        : cloneValue(windowSignal[key]);
    });
    return result;
  }

  function mergeWindowData(result, fullSignal, windowSignal, start, originalSlice, windowWave) {
    const hasFull = Object.prototype.hasOwnProperty.call(fullSignal, 'data');
    const hasWindow = Object.prototype.hasOwnProperty.call(windowSignal, 'data');
    if (!hasFull && !hasWindow) return;
    if (hasWindow && typeof windowSignal.data !== 'string' && !Array.isArray(windowSignal.data)) {
      throw new Error('当前窗口的 data 必须是字符串或数组');
    }
    const first = countDataColumns(fullSignal.wave, start);
    const before = collectDataColumns(originalSlice);
    const after = collectDataColumns(windowWave);
    const original = normalizeDataValues(fullSignal.data);
    const visible = original.slice(first, first + before.length);
    const unchanged = hasFull === hasWindow && (!hasFull || (Array.isArray(fullSignal.data)
      ? JSON.stringify(visible) === JSON.stringify(windowSignal.data)
      : visible.join(' ') === windowSignal.data));
    // A title or row edit must not rewrite types, optional fields or hidden labels.
    if (unchanged && before.length === after.length) return;
    let edited;
    if (unchanged) {
      const byColumn = new Map(visible.map((value, i) => [before[i], value]));
      edited = after.map(column => byColumn.has(column) ? byColumn.get(column) : '');
    } else {
      edited = normalizeDataValues(windowSignal.data);
      if (edited.length > after.length) throw new Error('当前窗口数据标签数量超过数据波形数量');
    }
    const suffix = original.slice(first + before.length);
    const merged = original.slice(0, first);
    if (edited.length || suffix.length) {
      while (merged.length < first) merged.push('');
      merged.push(...edited);
    }
    const slotsToKeep = suffix.length ? after.length : Math.min(visible.length, after.length);
    if (slotsToKeep > 0 && (hasWindow || suffix.length)) {
      while (merged.length < first + slotsToKeep) merged.push('');
    }
    const values = merged.concat(suffix);
    if (!values.length && !hasWindow) {
      delete result.data;
    } else {
      // Space-delimited labels cannot represent an empty slot before a later value.
      result.data = Array.isArray(fullSignal.data) || Array.isArray(windowSignal.data) || values.includes('')
        ? values : values.join(' ');
    }
  }

  function mergeWaveFields(result, fullSignal, windowSignal, start, end) {
    for (const key of ['wave', 'node']) {
      if (Object.prototype.hasOwnProperty.call(windowSignal, key)) {
        if (typeof windowSignal[key] !== 'string' && windowSignal[key] !== fullSignal[key]) {
          throw new Error('当前窗口的 ' + key + ' 必须是字符串');
        }
      } else if (Object.prototype.hasOwnProperty.call(fullSignal, key)) {
        throw new Error('请在完整 JSON 中删除 ' + key + ' 字段');
      }
    }
    const fullWave = typeof fullSignal.wave === 'string' ? fullSignal.wave : '';
    const originalSlice = fullWave.slice(start, end);
    const hasWindowWave = Object.prototype.hasOwnProperty.call(windowSignal, 'wave');
    const windowWave = hasWindowWave && typeof windowSignal.wave === 'string'
      ? windowSignal.wave
      : originalSlice;

    if (hasWindowWave && windowWave.length !== originalSlice.length) {
      const error = new Error('当前窗口不能改变 wave 长度，请在完整 JSON 中增删波形');
      error.code = 'WINDOW_WAVE_LENGTH_CHANGED';
      throw error;
    }

    if (typeof windowSignal.wave === 'string' && (windowWave !== originalSlice || typeof fullSignal.wave !== 'string')) {
      result.wave = fullWave.slice(0, start) + windowWave + fullWave.slice(end);
    }

    const fullNode = typeof fullSignal.node === 'string' ? fullSignal.node : '';
    const originalNodeSlice = fullNode.slice(start, end + 1);
    if (typeof windowSignal.node === 'string') {
      const windowNode = windowSignal.node;
      if (windowNode.length !== originalNodeSlice.length) {
        const error = new Error('当前窗口不能改变 node 长度，请在完整 JSON 中增删端点');
        error.code = 'WINDOW_NODE_LENGTH_CHANGED';
        throw error;
      }
      if (windowNode !== originalNodeSlice || typeof fullSignal.node !== 'string') {
        result.node = fullNode.slice(0, start) + windowNode + fullNode.slice(end + 1);
      }
    }

    mergeWindowData(result, fullSignal, windowSignal, start, originalSlice, windowWave);
    // Copy the final slots only once. Strings and numbers are immutable, but
    // JsonML attributes must not be shared with a previous document or draft.
    if (Array.isArray(result.data)) {
      if (result.data === fullSignal.data) result.data = result.data.slice();
      for (let i = 0; i < result.data.length; i++) {
        const label = result.data[i];
        if (label && typeof label === 'object') result.data[i] = cloneValue(label);
      }
    }
  }

  function mergeSignalObject(fullSignal, windowSignal, start, end, context) {
    if (!isObject(windowSignal)) throw new Error('Window signal structure does not match the document');
    if (windowSignal[context.key] !== ++context.row) {
      throw new Error('第 ' + context.row + ' 个信号的窗口行号 ' + context.key + ' 不匹配。请在完整 JSON 中调整行或分组顺序');
    }
    const result = copyEditableSignalFields(fullSignal, windowSignal);
    delete result[context.key];
    mergeWaveFields(result, fullSignal, windowSignal, start, end);
    if (result.node !== fullSignal.node) context.nodeChanged = true;
    if (Array.isArray(fullSignal.children) || Array.isArray(windowSignal.children)) {
      result.children = mergeSignalList(
        Array.isArray(fullSignal.children) ? fullSignal.children : [],
        Array.isArray(windowSignal.children) ? windowSignal.children : [],
        start,
        end,
        context
      );
    }
    return result;
  }

  function hasGroupLabel(group) {
    return typeof group[0] === 'string' || typeof group[0] === 'number';
  }

  function mergeSignalList(fullSignals, windowSignals, start, end, context) {
    if (!Array.isArray(fullSignals) || !Array.isArray(windowSignals)
        || fullSignals.length !== windowSignals.length) {
      throw new Error('Window signal structure changed; use full JSON mode for row/group changes');
    }
    return fullSignals.map(function (fullSignal, index) {
      const windowSignal = windowSignals[index];
      if (Array.isArray(fullSignal)) {
        if (!Array.isArray(windowSignal) || fullSignal.length !== windowSignal.length) {
          throw new Error('Window group structure changed; use full JSON mode for row/group changes');
        }
        if (hasGroupLabel(fullSignal) !== hasGroupLabel(windowSignal)) {
          throw new Error('请在完整 JSON 中增删分组标签');
        }
        if (!hasGroupLabel(fullSignal)) return mergeSignalList(fullSignal, windowSignal, start, end, context);
        return [windowSignal[0]].concat(
          mergeSignalList(fullSignal.slice(1), windowSignal.slice(1), start, end, context)
        );
      }
      if (!isObject(fullSignal)) {
        if (JSON.stringify(fullSignal) !== JSON.stringify(windowSignal)) {
          throw new Error('Window signal structure changed; use full JSON mode for row/group changes');
        }
        return cloneValue(fullSignal);
      }
      return mergeSignalObject(fullSignal, windowSignal, start, end, context);
    });
  }

  function linkedNodeCounts(source) {
    const counts = new Map();
    if (!Array.isArray(source.edge)) return counts;
    for (const edge of source.edge) {
      if (typeof edge !== 'string') continue;
      const ids = edge.trim().split(/\s+/, 1)[0].match(/[a-zA-Z0-9]/g);
      if (!ids || ids.length < 2) continue;
      counts.set(ids[0], 0);
      counts.set(ids[ids.length - 1], 0);
    }
    if (counts.size) visitSignalObjects(source.signal, signal => {
      if (typeof signal.node !== 'string') return;
      for (const match of signal.node.matchAll(/[a-zA-Z0-9]/g)) {
        const id = match[0];
        if (counts.has(id)) counts.set(id, counts.get(id) + 1);
      }
    });
    return counts;
  }

  function mergeWindowDocument(fullSource, windowSource, expectedWindow) {
    if (!isObject(fullSource) || !isObject(windowSource)) {
      throw new Error('Wave document root must be an object');
    }
    const metadata = windowSource[VIEW_METADATA_KEY];
    if (!isObject(metadata) || metadata.mode !== 'window') {
      throw new Error('Window JSON metadata is missing');
    }
    const expected = expectedWindow || {};
    const { start, end, totalColumns } = metadata;
    if (![start, end, totalColumns].every(Number.isSafeInteger) || start < 0 || end < start || end > totalColumns
        || ['start', 'end', 'totalColumns'].some(key => expected[key] != null && metadata[key] !== expected[key])) {
      throw new Error('当前窗口的列范围已改变，请恢复 __vwdView 中的原始列范围');
    }

    const result = {};
    Object.keys(fullSource).forEach(function (key) {
      if (key !== 'signal') result[key] = cloneValue(fullSource[key]);
    });
    Object.keys(result).forEach(function (key) {
      if (!Object.prototype.hasOwnProperty.call(windowSource, key)) delete result[key];
    });
    Object.keys(windowSource).forEach(function (key) {
      if (key === VIEW_METADATA_KEY || key === 'signal') return;
      result[key] = cloneValue(windowSource[key]);
    });
    const context = windowRowContext(fullSource);
    result.signal = mergeSignalList(
      Array.isArray(fullSource.signal) ? fullSource.signal : [],
      Array.isArray(windowSource.signal) ? windowSource.signal : [],
      start,
      end,
      context
    );
    if (Array.isArray(result.edge) && result.edge.length &&
        (context.nodeChanged || JSON.stringify(result.edge) !== JSON.stringify(fullSource.edge))) {
      const previous = linkedNodeCounts(fullSource);
      for (const [id, count] of linkedNodeCounts(result)) {
        // Do not block unrelated edits to an older document with unresolved edges.
        if (count !== 1 && count !== previous.get(id)) {
          throw new Error('连接线端点 ' + id + (count ? ' 重复' : ' 缺失') + '，请检查窗口内外的 node 和 edge');
        }
      }
    }
    return {
      source: result,
      start: start,
      end: end,
      totalColumns: Math.max(0, Number(metadata.totalColumns) || 0)
    };
  }

  function summarizeSignalList(signals, rows, groups, path) {
    if (!Array.isArray(signals)) return;
    signals.forEach(function (signal, index) {
      if (Array.isArray(signal)) {
        const label = hasGroupLabel(signal) ? String(signal[0]) : '';
        const nextPath = label ? path.concat(label) : path;
        groups.push({
          path: nextPath.join(' / '),
          label: label,
          depth: nextPath.length
        });
        summarizeSignalList(signal, rows, groups, nextPath);
        return;
      }
      if (!isObject(signal)) return;
      if (isRenderedSignalRow(signal)) {
        rows.push({
          row: rows.length + 1,
          name: typeof signal.name === 'string' ? signal.name : '',
          group: path.join(' / '),
          columns: globalThis.VisualWaveDromBigData?.sparsePointData(signal)?.totalSamples
            || (typeof signal.wave === 'string' ? signal.wave.length : 0),
          dataCells: countDataColumns(signal.wave),
          hasNode: typeof signal.node === 'string' && !!signal.node,
          description: typeof signal.description === 'string' ? signal.description : ''
        });
      }
      if (Array.isArray(signal.children)) {
        summarizeSignalList(signal.children, rows, groups, path.concat('children[' + index + ']'));
      }
    });
  }

  function createSummaryDocument(source, suppliedMetrics) {
    if (!isObject(source)) throw new Error('Wave document root must be an object');
    const metrics = suppliedMetrics || measureSource(source);
    const rows = [];
    const groups = [];
    summarizeSignalList(source.signal, rows, groups, []);
    return {
      source: {
        [VIEW_METADATA_KEY]: {
          mode: 'summary',
          readOnly: true,
          note: '切换到“窗口”或“完整”视图后可编辑'
        },
        title: typeof source.title === 'string' ? source.title : '',
        head: isObject(source.head) ? cloneValue(source.head) : source.head,
        description: typeof source.description === 'string' ? source.description : '',
        metrics: cloneValue(metrics),
        groups: groups,
        signals: rows
      },
      metrics: metrics
    };
  }

  function safeChunkEnd(text, start, requestedEnd) {
    let end = Math.min(text.length, requestedEnd);
    if (end > start && end < text.length) {
      const previous = text.charCodeAt(end - 1);
      const next = text.charCodeAt(end);
      if (previous >= 0xD800 && previous <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) {
        end -= 1;
      }
    }
    return end;
  }

  function splitText(text, chunkSize) {
    const value = String(text == null ? '' : text);
    const size = Math.max(256, Math.floor(Number(chunkSize) || DEFAULT_CHUNK_SIZE));
    if (!value) return [''];
    const chunks = [];
    let start = 0;
    while (start < value.length) {
      let end = safeChunkEnd(value, start, start + size);
      if (end <= start) end = Math.min(value.length, start + size);
      chunks.push(value.slice(start, end));
      start = end;
    }
    return chunks;
  }

  class ChunkedText {
    constructor(text, chunkSize) {
      this.chunkSize = Math.max(256, Math.floor(Number(chunkSize) || DEFAULT_CHUNK_SIZE));
      this.chunks = splitText(text, this.chunkSize);
      this.length = String(text == null ? '' : text).length;
    }

    locate(position) {
      const target = clampInteger(position, 0, this.length);
      let offset = 0;
      for (let index = 0; index < this.chunks.length; index += 1) {
        const next = offset + this.chunks[index].length;
        if (target <= next || index === this.chunks.length - 1) {
          return { index: index, offset: target - offset };
        }
        offset = next;
      }
      return { index: 0, offset: 0 };
    }

    slice(start, end) {
      const safeStart = clampInteger(start, 0, this.length);
      const safeEnd = clampInteger(end == null ? this.length : end, safeStart, this.length);
      if (safeStart === safeEnd) return '';
      const startLocation = this.locate(safeStart);
      const endLocation = this.locate(safeEnd);
      if (startLocation.index === endLocation.index) {
        return this.chunks[startLocation.index].slice(startLocation.offset, endLocation.offset);
      }
      const pieces = [this.chunks[startLocation.index].slice(startLocation.offset)];
      for (let index = startLocation.index + 1; index < endLocation.index; index += 1) {
        pieces.push(this.chunks[index]);
      }
      pieces.push(this.chunks[endLocation.index].slice(0, endLocation.offset));
      return pieces.join('');
    }

    replace(start, end, insertedText) {
      const safeStart = clampInteger(start, 0, this.length);
      const safeEnd = clampInteger(end, safeStart, this.length);
      const inserted = String(insertedText == null ? '' : insertedText);
      const startLocation = this.locate(safeStart);
      const endLocation = this.locate(safeEnd);
      const prefix = this.chunks[startLocation.index].slice(0, startLocation.offset);
      const suffix = this.chunks[endLocation.index].slice(endLocation.offset);
      const replacement = splitText(prefix + inserted + suffix, this.chunkSize);
      this.chunks.splice(
        startLocation.index,
        endLocation.index - startLocation.index + 1,
        ...replacement
      );
      this.length += inserted.length - (safeEnd - safeStart);
      if (!this.chunks.length) this.chunks = [''];
      return this;
    }

    toString() {
      return this.chunks.join('');
    }
  }

  function createReverseOperationPatch(operations, finalLength, initialLength) {
    const list = Array.isArray(operations) ? operations : [];
    const steps = [];
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const operation = list[index] || {};
      steps.push({
        start: operation.start,
        deleteText: String(operation.inserted == null ? '' : operation.inserted),
        insertText: String(operation.removed == null ? '' : operation.removed)
      });
    }
    return {
      sourceLength: Math.max(0, Number(finalLength) || 0),
      targetLength: Math.max(0, Number(initialLength) || 0),
      steps: steps
    };
  }

  function invertOperationPatch(patch) {
    if (!patch || !Array.isArray(patch.steps)) return null;
    const steps = [];
    for (let index = patch.steps.length - 1; index >= 0; index -= 1) {
      const step = patch.steps[index];
      steps.push({
        start: step.start,
        deleteText: String(step.insertText || ''),
        insertText: String(step.deleteText || '')
      });
    }
    return {
      sourceLength: Number(patch.targetLength) || 0,
      targetLength: Number(patch.sourceLength) || 0,
      steps: steps
    };
  }

  // Formatter edits are disjoint and ordered. Forward steps use offsets after
  // preceding edits; undo runs right to left, so its offsets are in the source.
  // Leave overlapping or unordered edits to the general sequential replay.
  function applyOrderedPatch(source, patch, expectedText) {
    const steps = patch.steps;
    const reverse = steps[0]?.start > steps[steps.length - 1]?.start;
    const parts = typeof expectedText === 'string' ? null : [];
    let read = 0, written = 0;
    const append = part => {
      if (parts) parts.push(part);
      else if (expectedText.slice(written, written + part.length) !== part) return false;
      written += part.length;
      return true;
    };
    for (let i = 0; i < steps.length; i++) {
      const step = steps[reverse ? steps.length - 1 - i : i];
      if (!Number.isSafeInteger(step?.start) || typeof step.deleteText !== 'string'
          || typeof step.insertText !== 'string') return undefined;
      const pos = reverse ? step.start : read + (step.start - written);
      if (pos < read || pos > source.length) return undefined;
      if (source.slice(pos, pos + step.deleteText.length) !== step.deleteText || !append(source.slice(read, pos))
          || !append(step.insertText)) return undefined;
      read = pos + step.deleteText.length;
    }
    if (!append(source.slice(read)) || written !== Number(patch.targetLength)) return null;
    if (parts) {
      // Large, sparsely edited waveforms are mostly long unchanged slices.
      // Avoid growing a contiguous join buffer repeatedly in Firefox, but
      // keep very fragmented edits from building a deep string tree.
      if (source.length < PATCH_CHUNK_THRESHOLD || parts.length > 16384) return parts.join('');
      let result = '';
      for (let i = 0; i < parts.length; i++) result += parts[i];
      return result;
    }
    return written === expectedText.length ? expectedText : null;
  }

  function applyOperationPatch(sourceContent, patch, expectedText) {
    const source = String(sourceContent == null ? '' : sourceContent);
    if (!patch || !Array.isArray(patch.steps) || source.length !== Number(patch.sourceLength)) {
      return null;
    }
    // Even a short row selection can span millions of unchanged samples.
    // Replay verified row edits directly, without splitting the entire source.
    if (patch.steps.length > 8 || (patch.waveRowRanges && source.length >= PATCH_CHUNK_THRESHOLD)) {
      const result = applyOrderedPatch(source, patch, expectedText);
      if (result !== undefined) return result;
    }
    const useChunks = source.length >= PATCH_CHUNK_THRESHOLD || patch.steps.length > 8;
    let value = useChunks ? new ChunkedText(source) : source;
    for (let index = 0; index < patch.steps.length; index += 1) {
      const step = patch.steps[index];
      const start = step?.start;
      // Slicing clamps invalid offsets. History must never move an insertion
      // to the beginning or end of a different revision.
      if (!Number.isSafeInteger(start) || start < 0 || start > value.length) return null;
      const deleteText = String(step.deleteText == null ? '' : step.deleteText);
      const insertText = String(step.insertText == null ? '' : step.insertText);
      const actual = value.slice(start, start + deleteText.length);
      if (actual !== deleteText) return null;
      if (useChunks) {
        value.replace(start, start + deleteText.length, insertText);
      } else {
        value = value.slice(0, start) + insertText + value.slice(start + deleteText.length);
      }
    }
    if (value.length !== Number(patch.targetLength)) return null;
    if (!useChunks) return typeof expectedText === 'string' && expectedText !== value ? null : value;
    // Recording undo already owns the target. Compare every character without
    // joining another document-sized string just to discard it immediately.
    if (typeof expectedText === 'string') {
      if (expectedText.length !== value.length) return null;
      let offset = 0;
      for (const part of value.chunks) {
        if (expectedText.slice(offset, offset + part.length) !== part) return null;
        offset += part.length;
      }
      return expectedText;
    }
    return value.toString();
  }

  return {
    version: '1.0.0',
    VIEW_METADATA_KEY: VIEW_METADATA_KEY,
    ChunkedText: ChunkedText,
    createWaveEditCodec,
    encodeCompactImport,
    parseParameterJson,
    mayContainExactNumbers,
    hasExactNumberToken,
    applyOperationPatch: applyOperationPatch,
    createReverseOperationPatch: createReverseOperationPatch,
    createSummaryDocument: createSummaryDocument,
    createWindowDocument: createWindowDocument,
    findJsonErrorOffset: findJsonErrorOffset,
    invertOperationPatch: invertOperationPatch,
    measureSource: measureSource,
    mergeWindowDocument: mergeWindowDocument,
    splitText: splitText
  };
}));
