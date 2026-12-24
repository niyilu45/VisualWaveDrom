(function (root, factory) {
  'use strict';

  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.VisualWaveDromBigData = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function createBigDataApi(asPreviewWorker) {
  'use strict';

  const DATA_TOKEN_RE = /[2-9=]/;
  // A space inside a parameter expression is not a separator between data cells.
  const parameterToken = /\{((?=[^{}]*(?:\$|:\s*(?:noTrans|noCalc)\b))\s*(?:[$+\-.\d(]|(?:max|min)\s*\()[^{}]*)\}/;
  const labelPattern = new RegExp('(?:' + parameterToken.source + '|\\S)+', 'g');
  const dataLineCounts = new WeakMap();
  const dataPrefixes = new WeakMap();
  const DATA_BLOCK_SIZE = 256;

  const documentMediaType = 'application/vnd.visualwavedrom.document-v1';

  async function readDocumentResponse(response) {
    // Small documents, summaries and older services still return JSON.
    if (response.headers?.get?.('Content-Type') !== documentMediaType) return response.json();
    const bytes = new Uint8Array(await response.arrayBuffer());
    const end = bytes.indexOf(10);
    if (end < 1) throw new Error('波形图缺少文件信息');
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const result = JSON.parse(decoder.decode(bytes.subarray(0, end)));
    const body = bytes.subarray(end + 1);
    if (!result?.document || typeof result.document !== 'object' || Array.isArray(result.document)
        || !body.length || body.length !== result.contentBytes) {
      throw new Error('波形图正文不完整');
    }
    result.document.content = decoder.decode(body);
    delete result.contentBytes;
    return result;
  }

  function clampInteger(value, minimum, maximum) {
    const number = Number.isFinite(Number(value)) ? Math.floor(Number(value)) : minimum;
    return Math.max(minimum, Math.min(maximum, number));
  }

  function isSignalObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function getWaveLength(signal) {
    if (!isSignalObject(signal)) return 0;
    return Math.max(typeof signal.wave === 'string' ? signal.wave.length : 0,
      sparsePointData(signal)?.totalSamples || 0);
  }

  function sparsePointData(signal) {
    const scope = signal && signal.scope;
    const points = scope && scope.sparseImport && scope.changePoints;
    return points && Number.isSafeInteger(points.totalSamples) && points.totalSamples > 0
      && points.sampleStep === 1 && Array.isArray(points.indices) && Array.isArray(points.values) ? points : null;
  }

  function isRenderedSignalRow(signal) {
    if (!isSignalObject(signal)) return false;
    const hasChildren = Array.isArray(signal.children);
    const hasSignalField = ['name', 'wave', 'node', 'data', 'period', 'phase'].some(function (key) {
      return Object.prototype.hasOwnProperty.call(signal, key);
    });
    return !hasChildren || hasSignalField;
  }

  function measureSignals(signals, metrics) {
    if (!Array.isArray(signals)) return metrics;
    signals.forEach(function (signal) {
      if (Array.isArray(signal)) {
        metrics.groupCount += 1;
        measureSignals(signal, metrics);
        return;
      }
      if (!isSignalObject(signal)) return;
      if (isRenderedSignalRow(signal)) {
        const waveLength = getWaveLength(signal);
        metrics.signalCount += 1;
        metrics.cellCount += waveLength;
        if (sparsePointData(signal)) metrics.sparseCount += 1;
        metrics.maxWaveLength = Math.max(metrics.maxWaveLength, waveLength);
      }
      if (Array.isArray(signal.children)) measureSignals(signal.children, metrics);
    });
    return metrics;
  }

  function measureSource(source) {
    return measureSignals(source && source.signal, {
      signalCount: 0,
      sparseCount: 0,
      groupCount: 0,
      maxWaveLength: 0,
      cellCount: 0,
      edgeCount: source && Array.isArray(source.edge) ? source.edge.length : 0
    });
  }

  function previewRows(signals, result = []) {
    if (!Array.isArray(signals)) return result;
    for (const signal of signals) {
      if (Array.isArray(signal)) previewRows(signal, result);
      else if (isSignalObject(signal)) {
        if (isRenderedSignalRow(signal)) result.push(signal);
        if (signal.children) previewRows(signal.children, result);
      }
    }
    return result;
  }

  // Low and high use separate bits so a pulse shorter than one pixel survives.
  // The remaining bits store the last filled symbol (data, clock, unknown).
  function previewPixels(wave, columns, width, palette) {
    const limit = Math.min(wave.length, columns);
    const pixels = new Uint8Array(Math.ceil(limit * width / columns));
    const codes = palette.codes;
    let previous = codes['x'.charCodeAt(0)];
    for (let col = 0; col < limit; col++) {
      const token = wave.charCodeAt(col);
      if (token !== 46 /* . */) previous = codes[token] || palette.other;
      const x = Math.floor(col * width / columns);
      if (previous <= 2) pixels[x] |= previous;
      else pixels[x] = (pixels[x] & 3) | previous;
    }
    return pixels;
  }

  function compactPreview(input) {
    const response = input.response;
    const doc = response?.document;
    const text = doc?.content ?? doc?.json;
    if (typeof text !== 'string') return response;
    let source;
    try { source = JSON.parse(text); } catch (_) { return response; }
    const metrics = measureSource(source);
    if (metrics.maxWaveLength < input.columnThreshold && metrics.cellCount < input.cellThreshold) return response;
    const rows = previewRows(source.signal);
    const width = input.width;
    const visible = rows.slice(0, input.limit);
    // A parameter in the waveform itself can change its length. Let the normal
    // renderer handle it, as well as captions with exact numeric JSON tokens.
    if (rows.some(row => typeof row.wave === 'string' && row.wave.includes('{'))
        || [source.head?.text, source.description ?? source.describe].some(
          value => Array.isArray(value) || typeof value === 'number')) return response;
    const masks = [];
    const signal = visible.map((row, i) => {
      const item = { name: row.name };
      const points = sparsePointData(row);
      if (points) {
        // A preview distinguishes known and unknown values, not their labels.
        // Send one boundary per color change, not one value per source sample.
        const indices = [], values = [];
        let previous = 'x';
        for (let k = 0; k < points.indices.length; k++) {
          const value = points.values[k];
          const token = value == null || value === 'x' ? 'x' : '=';
          if (token === previous) continue;
          indices.push(points.indices[k]);
          values.push(token);
          previous = token;
        }
        item.scope = { sparseImport: true, changePoints: {
          totalSamples: points.totalSamples, sampleStep: 1, indices, values
        } };
      } else if (typeof row.wave === 'string') {
        if (metrics.maxWaveLength > width) masks[i] = previewPixels(row.wave, metrics.maxWaveLength, width, input.palette);
        else item.wave = row.wave;
      }
      return item;
    });
    const { title, head, description, describe, parameterTables } = source;
    return {
      libraryId: response.libraryId,
      document: { name: doc.name, revision: doc.revision },
      preview: { source: { title, head, description, describe, parameterTables, signal },
        metrics, width, masks, rowCount: rows.length }
    };
  }

  function createPreviewWorker() {
    // A local file cannot reliably start an external script worker. Use the
    // same self-contained module in both modes; documents are messages, never code.
    const script = '(' + createBigDataApi.toString() + ')(true);';
    const url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
    try { return new Worker(url); } finally { URL.revokeObjectURL(url); }
  }

  function collectDataSlots(wave) {
    const slots = [];
    const value = String(wave || '');
    for (let column = 0; column < value.length; column += 1) {
      if (DATA_TOKEN_RE.test(value[column])) {
        slots.push({ dataIndex: slots.length, column: column, token: value[column] });
      }
    }
    return slots;
  }

  function normalizeDataValues(data) {
    if (Array.isArray(data)) return data.slice();
    if (typeof data !== 'string' || !data.trim()) return [];
    return data.match(labelPattern) || [];
  }

  function isSampleSequence(value) {
    return Array.isArray(value) || (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(value));
  }

  function sequenceValueAt(values, index, cursor) {
    if (!isSampleSequence(values) || index < 0 || index >= values.length) return undefined;
    // Resolve a run of dots only once per sequential read, even when data heads skip samples.
    let value;
    for (let previous = index; previous >= 0; previous -= 1) {
      if (cursor && previous === cursor.index) {
        value = cursor.value;
        break;
      }
      const sample = values[previous];
      if (typeof sample !== 'string' || sample.trim() !== '.') {
        value = sample;
        break;
      }
    }
    if (cursor) {
      cursor.index = index;
      cursor.value = value;
    }
    return value;
  }

  function changePointValueAt(changePoints, index, numberText) {
    if (!changePoints || !Array.isArray(changePoints.indices)
        || !Array.isArray(changePoints.values)) return undefined;
    if (index >= (numberText?.(changePoints.totalSamples) ?? changePoints.totalSamples)) return 'x';
    let low = 0;
    let high = Math.min(changePoints.indices.length, changePoints.values.length);
    while (low < high) {
      const middle = (low + high) >> 1;
      const position = changePoints.indices[middle];
      if (Number(numberText?.(position) ?? position) <= index) low = middle + 1;
      else high = middle;
    }
    return low > 0 ? changePoints.values[low - 1] : 'x';
  }

  function scopeValueAtColumn(signal, column, cursor) {
    const scope = signal && signal.scope && typeof signal.scope === 'object'
      && !Array.isArray(signal.scope) ? signal.scope : null;
    if (!scope) return undefined;
    const values = isSampleSequence(scope.values) ? scope.values : scope.samples;
    const rawStep = scope.sampleStep ?? (isSampleSequence(values) ? 1 : scope.changePoints?.sampleStep);
    const sampleStep = Number(cursor?.numberText?.(rawStep) ?? rawStep);
    const step = sampleStep > 0 ? sampleStep : 1;
    const sampleIndex = Math.max(0, Math.floor(Number(column) / step + 1e-9));
    if (isSampleSequence(values)) return sequenceValueAt(values, sampleIndex, cursor);
    if (scope.changePoints && typeof scope.changePoints === 'object') {
      return changePointValueAt(scope.changePoints, sampleIndex, cursor?.numberText);
    }
    return undefined;
  }

  function scopeDataLabel(signal, column, cursor) {
    const raw = scopeValueAtColumn(signal, column, cursor);
    const value = cursor?.numberText?.(raw) ?? raw;
    if (value === undefined) return null;
    let text = value == null || value === '' || (typeof value === 'number' && !Number.isFinite(value))
      ? 'x'
      : String(value);
    const scope = signal && signal.scope && typeof signal.scope === 'object' ? signal.scope : null;
    const table = scope && scope.tbl && typeof scope.tbl === 'object' && !Array.isArray(scope.tbl)
      ? scope.tbl : null;
    if (table) {
      const key = Object.prototype.hasOwnProperty.call(table, text) ? text
        : globalThis.VisualWaveDromScopeCompareCore?.valueTableKey?.(table, text.trim());
      if (key != null) text += ':' + String(cursor?.numberText?.(table[key]) ?? table[key]);
    }
    return text;
  }

  function dataLabelsFromScope(signal, renderedWave, start, continuation, numberText) {
    if (!signal.scope) return null;
    const labels = [];
    const cursor = { numberText };
    let found = false;
    for (let localColumn = 0; localColumn < renderedWave.length; localColumn += 1) {
      if (!DATA_TOKEN_RE.test(renderedWave[localColumn])) continue;
      const column = continuation && localColumn === continuation.offset
        ? continuation.column : start + localColumn;
      const label = scopeDataLabel(signal, column, cursor);
      labels.push(label == null ? '' : label);
      if (label != null) found = true;
    }
    return found ? labels : null;
  }

  function sparseWaveSlice(signal, start, end) {
    const points = sparsePointData(signal);
    if (!points) return null;
    const wave = [], data = [];
    let previous;
    for (let column = start; column < end; column++) {
      const value = column < points.totalSamples ? changePointValueAt(points, column) : 'x';
      const text = String(value == null ? 'x' : value);
      const token = /^(x|z)$/i.test(text) || (!signal.scope.sparseImport.data && /^[01]$/.test(text))
        ? text.toLowerCase() : '=';
      if (column > start && previous === text) wave.push('.');
      else {
        wave.push(token);
        if (token === '=') data.push(scopeDataLabel(signal, column));
      }
      previous = text;
    }
    return { wave: wave.join(''), data };
  }

  function findContinuationSource(wave, column) {
    const value = String(wave || '');
    for (let index = Math.min(column, value.length - 1); index >= 0; index -= 1) {
      const token = value[index];
      if (token !== '.' && token !== '|') return { token: token, column: index };
    }
    return null;
  }

  // Cache counts at block boundaries only. Scrolling doesn't need an object
  // for every data cell, and replacing a wave invalidates its old offsets.
  function countDataBefore(signal, wave, end) {
    let column = 0;
    let count = 0;
    if (end >= DATA_BLOCK_SIZE) {
      let index = dataPrefixes.get(signal);
      if (!index || index.wave !== wave) {
        index = { wave, counts: [0] };
        dataPrefixes.set(signal, index);
      }
      const block = Math.min(Math.floor(end / DATA_BLOCK_SIZE), index.counts.length - 1);
      column = block * DATA_BLOCK_SIZE;
      count = index.counts[block];
      while (column + DATA_BLOCK_SIZE <= end) {
        const limit = column + DATA_BLOCK_SIZE;
        for (; column < limit; column++) if (DATA_TOKEN_RE.test(wave[column])) count++;
        index.counts.push(count);
      }
    }
    for (; column < end; column++) if (DATA_TOKEN_RE.test(wave[column])) count++;
    return count;
  }

  function dataSlotAtColumn(signal, column) {
    const wave = signal.wave || '';
    if (column < 0 || column >= wave.length) return null;
    const head = findContinuationSource(wave, column);
    if (!head || !DATA_TOKEN_RE.test(head.token)) return null;
    return { col: head.column, dataIdx: countDataBefore(signal, wave, head.column) };
  }

  function sliceWave(signal, start, end) {
    const fullWave = typeof signal.wave === 'string' ? signal.wave : '';
    let renderedWave = fullWave.slice(start, end);
    const dataIndices = [];
    // A leading gap is a marker, not the source of the dots after it.
    const first = renderedWave.search(/[^|]/);
    const continuation = first >= 0 && renderedWave[first] === '.' ? findContinuationSource(fullWave, start) : null;
    if (continuation) {
      continuation.offset = first;
      renderedWave = renderedWave.slice(0, first) + continuation.token + renderedWave.slice(first + 1);
    }

    if (DATA_TOKEN_RE.test(renderedWave)) {
      const continuesData = continuation && DATA_TOKEN_RE.test(continuation.token);
      let index = countDataBefore(signal, fullWave, start) - (continuesData ? 1 : 0);
      for (let i = 0; i < renderedWave.length; i++) {
        if (DATA_TOKEN_RE.test(renderedWave[i])) dataIndices.push(index++);
      }
    }

    return {
      fullWave: fullWave,
      wave: renderedWave,
      continuation: continuation,
      dataIndices: dataIndices
    };
  }

  function sliceSignalObject(signal, start, end, rows) {
    const copy = Object.assign({}, signal);
    const sparse = sparsePointData(signal);
    const waveSlice = sparse ? { fullWave: '', wave: '', dataIndices: [] } : sliceWave(signal, start, end);
    if (signal.scope && typeof signal.scope === 'object' && !Array.isArray(signal.scope)
        && Array.isArray(signal.scope.samples)) {
      copy.scope = Object.assign({}, signal.scope);
      delete copy.scope.samples;
    }

    if (Object.prototype.hasOwnProperty.call(signal, 'wave')) {
      copy.wave = waveSlice.wave;
    }
    if (typeof signal.node === 'string') {
      copy.node = signal.node.slice(start, end);
    }
    if (Array.isArray(signal.data) || typeof signal.data === 'string') {
      if (Array.isArray(signal.data)) {
        let count = dataLineCounts.get(signal.data);
        if (count === undefined) {
          count = 1;
          signal.data.forEach(function (value) {
            if (typeof value === 'string' && /[\r\n]/.test(value)) count = Math.max(count, value.split(/\r\n|\r|\n/).length);
          });
          dataLineCounts.set(signal.data, count);
        }
        if (count > 1) copy._vwdDataLineCount = count;
      }
      const dataValues = Array.isArray(signal.data) ? signal.data : normalizeDataValues(signal.data);
      copy.data = waveSlice.dataIndices.map(function (dataIndex) {
        return dataValues[dataIndex] === undefined ? '' : dataValues[dataIndex];
      });
    } else {
      const generatedData = dataLabelsFromScope(signal, waveSlice.wave, start, waveSlice.continuation);
      if (generatedData) copy.data = generatedData;
      // A slice beyond the sampled range must not re-read samples from column zero at render time.
      else if (start > 0 && signal.scope && DATA_TOKEN_RE.test(waveSlice.wave)) copy.data = [];
    }

    if (sparse) {
      const rendered = sparseWaveSlice(signal, start, end);
      copy.wave = waveSlice.wave = rendered.wave;
      copy.data = rendered.data;
      copy.scope = Object.assign({}, signal.scope);
      delete copy.scope.changePoints;
      delete copy.scope.sparseImport;
    }

    if (isRenderedSignalRow(signal)) {
      rows.push({
        start: start,
        end: end,
        fullWave: waveSlice.fullWave,
        wave: waveSlice.wave,
        dataIndices: waveSlice.dataIndices,
        fullNode: typeof signal.node === 'string' ? signal.node : '',
        signal: copy
      });
    }

    if (Array.isArray(signal.children)) {
      copy.children = sliceSignalList(signal.children, start, end, rows);
    }
    return copy;
  }

  function sliceSignalList(signals, start, end, rows) {
    if (!Array.isArray(signals)) return signals;
    return signals.map(function (signal) {
      if (Array.isArray(signal)) {
        return sliceSignalList(signal, start, end, rows);
      }
      if (!isSignalObject(signal)) return signal;
      return sliceSignalObject(signal, start, end, rows);
    });
  }

  function parseEdgeEndpoints(edge) {
    const firstWord = String(edge || '').trim().split(/\s+/)[0] || '';
    const ids = [];
    for (let index = 0; index < firstWord.length; index += 1) {
      if (/[a-zA-Z0-9]/.test(firstWord[index])) ids.push(firstWord[index]);
    }
    return {
      from: ids[0] || '',
      to: ids.length > 1 ? ids[ids.length - 1] : ''
    };
  }

  function collectNodePositions(rows) {
    const positions = new Map();
    rows.forEach(function (row, rowIndex) {
      const node = String(row.fullNode || '');
      for (let column = 0; column < node.length; column += 1) {
        if (/[a-zA-Z0-9]/.test(node[column]) && !positions.has(node[column])) {
          positions.set(node[column], { row: row, rowIndex: rowIndex, column: column });
        }
      }
    });
    return positions;
  }

  function placeBoundaryNode(position, nodeId, start, end) {
    if (!position || !position.row || !position.row.signal || end <= start) return false;
    const row = position.row;
    const size = end - start;
    const fromLeft = position.column < start;
    let node = String(row.signal.node || '').padEnd(size, '.').slice(0, size);
    for (let offset = 0; offset < size; offset += 1) {
      const column = fromLeft ? offset : size - 1 - offset;
      if (node[column] !== '.' && node[column] !== nodeId) continue;
      node = node.slice(0, column) + nodeId + node.slice(column + 1);
      row.signal.node = node;
      return true;
    }
    return false;
  }

  function sliceEdges(source, renderedSource, rows, start, end) {
    if (!Array.isArray(source.edge)) return { edgeIndexes: [], crossingEdges: [] };
    const nodePositions = collectNodePositions(rows);
    const edges = [];
    const edgeOptions = [];
    const edgeIndexes = [];
    const crossingEdges = [];

    source.edge.forEach(function (edge, index) {
      const endpoints = parseEdgeEndpoints(edge);
      const fromPosition = nodePositions.get(endpoints.from);
      const toPosition = nodePositions.get(endpoints.to);
      const fromVisible = !!fromPosition
        && fromPosition.column >= start
        && fromPosition.column < end;
      const toVisible = !!toPosition
        && toPosition.column >= start
        && toPosition.column < end;
      const spansWindow = !!fromPosition && !!toPosition && (
        (fromPosition.column < start && toPosition.column >= end)
        || (toPosition.column < start && fromPosition.column >= end)
      );
      const intersectsWindow = fromVisible || toVisible || spansWindow;
      let fromReady = fromVisible;
      let toReady = toVisible;
      if (intersectsWindow && !fromVisible) {
        fromReady = placeBoundaryNode(fromPosition, endpoints.from, start, end);
      }
      if (intersectsWindow && !toVisible) {
        toReady = placeBoundaryNode(toPosition, endpoints.to, start, end);
      }
      if (fromReady && toReady) {
        edges.push(edge);
        edgeIndexes.push(index);
        if (Array.isArray(source.edgeOptions)) edgeOptions.push(source.edgeOptions[index] || null);
      }
      if (intersectsWindow && (!fromVisible || !toVisible)) {
        crossingEdges.push({
          index: index,
          from: endpoints.from,
          to: endpoints.to,
          fromVisible: fromVisible,
          toVisible: toVisible
        });
      }
    });

    if (edges.length) renderedSource.edge = edges;
    else delete renderedSource.edge;
    if (edgeOptions.some(Boolean)) renderedSource.edgeOptions = edgeOptions;
    else delete renderedSource.edgeOptions;
    return { edgeIndexes: edgeIndexes, crossingEdges: crossingEdges };
  }

  function adjustColumnNumbers(source, renderedSource, start) {
    for (const key of ['head', 'foot']) {
      if (!isSignalObject(source[key])) continue;
      const section = Object.assign({}, source[key]);
      if (Number.isFinite(section.tick)) section.tick += start;
      if (Number.isFinite(section.tock)) section.tock += start;
      renderedSource[key] = section;
    }
  }

  function createRenderWindow(source, options) {
    const opts = options || {};
    const metrics = opts.metrics || measureSource(source);
    const totalColumns = Math.max(0, Number(metrics.maxWaveLength) || 0);
    const requestedSize = Math.max(1, Math.floor(Number(opts.size) || 1));
    const size = Math.min(requestedSize, Math.max(1, totalColumns));
    const maxStart = Math.max(0, totalColumns - size);
    const start = clampInteger(opts.start, 0, maxStart);
    const end = Math.min(totalColumns, start + size);
    const rows = [];
    const renderedSource = Object.assign({}, source);

    renderedSource.signal = sliceSignalList(source && source.signal, start, end, rows);
    adjustColumnNumbers(source || {}, renderedSource, start);
    const edgeMeta = sliceEdges(source || {}, renderedSource, rows, start, end);

    return {
      source: renderedSource,
      metrics: metrics,
      rows: rows,
      start: start,
      end: end,
      size: Math.max(0, end - start),
      totalColumns: totalColumns,
      maxStart: maxStart,
      edgeIndexes: edgeMeta.edgeIndexes,
      crossingEdges: edgeMeta.crossingEdges
    };
  }

  if (asPreviewWorker) {
    self.onmessage = async ({ data }) => {
      try {
        // Avoid even assembling a large response buffer on the UI thread.
        if (data.url) {
          const response = await fetch(data.url, {
            cache: 'no-store', mode: 'same-origin', headers: { Accept: documentMediaType }
          });
          if (!response.ok) return self.postMessage(null);
          data.response = await readDocumentResponse(response);
        }
        const result = compactPreview(data);
        self.postMessage(result, result?.preview?.masks.filter(Boolean).map(mask => mask.buffer) || []);
      } catch (_) {
        self.postMessage(null);
      }
    };
    return;
  }

  return {
    version: '1.0.0',
    measureSource: measureSource,
    previewRows,
    previewPixels,
    compactPreview,
    createPreviewWorker,
    documentMediaType,
    readDocumentResponse,
    sparsePointData: sparsePointData,
    sparseWaveSlice: sparseWaveSlice,
    scopeDataLabel: scopeDataLabel,
    dataLabelsFromScope: dataLabelsFromScope,
    dataSlotAtColumn: dataSlotAtColumn,
    scopeValueAtColumn: scopeValueAtColumn,
    collectDataSlots: collectDataSlots,
    parameterToken: parameterToken,
    normalizeDataValues: normalizeDataValues,
    createRenderWindow: createRenderWindow
  };
}));
