(function (global) {
  'use strict';
  const sessions = new Map();
  // On WebKitGTK, sharing the software canvas backend between the native
  // glyphs and the plots avoids a texture transfer for every tiny cell.
  const userAgent = global.navigator?.userAgent || '';
  const canvasOptions = /^Linux\b/.test(global.navigator?.platform || '')
    && /AppleWebKit\//.test(userAgent) && !/Chrom(?:e|ium)\//.test(userAgent)
    ? { willReadFrequently: true } : undefined;
  const statusNames = { ok: '已确定', unknown: '无法判断', conflict: '时延冲突' };
  const alignmentNames = { 'previous-row': '上行对齐', 'next-row': '下行对齐', 'adjacent-rows': '上下行对齐', 'data-series': '等差补全', 'mixed-sources': '混合推算' };
  // Match the data fills in inc/skins/default.js; '=' uses type 2.
  const dataColors = { '=': '#ffffff', '2': '#ffffff', '3': '#ffffb4', '4': '#ffe0b9', '5': '#b9e0ff',
    '6': '#ccfdfe', '7': '#cdfdc5', '8': '#f0c1fb', '9': '#f5c2c0' };
  const dataRgb = Object.fromEntries(Object.entries(dataColors).map(([key, hex]) => [key, parseInt(hex.slice(1), 16)]));
  const rowStatusName = (row) => {
    if (row.status !== 'ok' || !row.alignments.length) return statusNames[row.status];
    const directions = new Set(row.alignments.map((entry) => entry.direction));
    return alignmentNames[directions.size > 1 ? directions.has('data-series') ? 'mixed-sources' : 'adjacent-rows' : row.alignments[0].direction];
  };
  const icons = {
    plus: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3M8 11h6m-3-3v6"/>',
    minus: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3M8 11h6"/>',
    fit: '<path d="M8 3H5a2 2 0 0 0-2 2v3m13-5h3a2 2 0 0 1 2 2v3M3 16v3a2 2 0 0 0 2 2h3m13-5v3a2 2 0 0 1-2 2h-3"/>',
    locate: '<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="8"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2"/>'
  };
  function icon(name) { return '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">' + icons[name] + '</svg>'; }
  // Keep the same aggregate limit. Dense 4K panes need more space for
  // visible rows than for the small library of repeated skin glyphs.
  const tilePixelLimit = 512 * 1024;
  const tracePixelLimit = 3 * 1024 * 1024 - tilePixelLimit;
  // Dense buses keep their source labels, not a second and third array of
  // per-cycle objects. Both panes can address any cell directly, even at zoom.
  function indexBus(source) {
    const wave = source.replace(/[. ]+/g, '');
    const grid = { length: wave.length, wave, columns: source.length, widest: 1 };
    if (source.length === wave.length) return grid;
    const starts = new Uint32Array(wave.length + 1);
    for (let col = 1, i = 1; col <= source.length; col++) {
      if (source[col] === '.' || source[col] === ' ') continue;
      starts[i] = col;
      grid.widest = Math.max(grid.widest, col - starts[i - 1]);
      i++;
    }
    grid.starts = starts;
    return grid;
  }
  function busGrid(runs, period, grid, data, paddedTail) {
    if (!runs.length) return runs;
    const view = { ...grid, start: runs[0].start, finish: runs[runs.length - 1].finish, period, data };
    if (paddedTail) {
      // Only the expanded pane replaces the entire unknown suffix by
      // one padded run. Source changes (including X followed by x) stay intact.
      while (view.length > 1 && grid.wave[view.length - 2] === 'x') view.length--;
      view.wave = grid.wave.slice(0, view.length);
      view.paddedTail = true;
    }
    return view;
  }
  function sparseBusValue(value, data) {
    return value != null && !/^[xz]$/i.test(value) && (data || !/^[01]$/.test(value));
  }
  // Adjacent logic edges can be alignment evidence for an omission or
  // a connection on another row. Keep them separate in that case.
  function fixedTimeline(rows) {
    return rows.every(row => Array.isArray(row) ? fixedTimeline(row)
      : !row?.node && !String(row?.wave || '').includes('|'));
  }
  // The two panes share the imported changes. Only the boundaries needed
  // for timing go to the solver, including each interior unknown interval.
  const spanBlock = 128;
  function sparseGrid(signal, points, fixed) {
    const { indices, values, totalSamples } = points;
    const n = indices.length;
    if (n < 256 || n !== values.length || indices[0] !== 0 || signal.wave || signal.node) return null;
    const data = signal.scope.sparseImport.data, table = signal.scope.tbl;
    const multiline = table && Object.values(table).some(text => /[\r\n]/.test(text));
    const widths = new Float64Array(Math.ceil(n / spanBlock));
    const symbols = new Uint8Array(n);
    const bounds = { sampleStep: 1, totalSamples, indices: [], values: [] };
    let starts = indices, labels = values, length = 0, previous, previousKind;
    let widest = 1, labelLines = 1, mixed = false;
    for (let i = 0; i < n; i++) {
      const value = values[i], col = indices[i], end = indices[i + 1] ?? totalSamples;
      if (!Number.isSafeInteger(col) || col < 0 || end <= col || end > totalSamples || value == null) return null;
      const symbol = sparseBusValue(value, data) ? '=' : String(value).toLowerCase();
      // Repeated logic levels are holds, whereas consecutive data entries
      // are distinct cells even when their text is identical.
      if (symbol !== '=' && previous === symbol && String(value) === String(values[i - 1])) {
        if (starts === indices) { starts = indices.slice(0, i); labels = values.slice(0, i); }
        // The previous level now spans more samples than its original width.
        widths[Math.floor((length - 1) / spanBlock)] = Infinity;
        continue;
      }
      if (starts !== indices) { starts.push(col); labels.push(value); }
      const kind = fixed && symbol === '1' ? '0' : symbol;
      if (kind !== previousKind) {
        bounds.indices.push(col);
        bounds.values.push(value);
        previousKind = kind;
      }
      const block = Math.floor(length / spanBlock);
      const logic = symbol === '0' || symbol === '1';
      const sameKind = logic ? previous === '0' || previous === '1' : symbol === previous;
      // Skip whole blocks only if all cells are buses or all are logic levels.
      widths[block] = (!logic && symbol !== '=') || (length % spanBlock && !sameKind)
        ? Infinity : Math.max(widths[block], end - col);
      previous = symbol;
      symbols[length++] = symbol.charCodeAt(0);
      if (symbol !== '=') {
        if (i > 0 && i < n - 1) mixed = true;
        continue;
      }
      const text = multiline ? global.VisualWaveDromBigData.formatScopeLabel(signal, value) : value;
      if (typeof text === 'string' && /[\r\n]/.test(text))
        labelLines = Math.max(labelLines, text.split(/\r\n?|\n/).length);
      widest = Math.max(widest, end - col);
    }
    const wave = new TextDecoder().decode(symbols.subarray(0, length));
    const grid = { length, wave, columns: totalSamples, starts, widest, labelLines, widths, signal,
      busLimit: mixed ? undefined : previous === '=' ? length : length - 1 };
    return { bounds, grid, values: labels };
  }
  function busCell(grid, column) {
    if (!grid.starts) return Math.min(column, grid.length);
    // Sparse grids have no end sentinel: their final unknown cell can
    // extend beyond the original series.
    let lo = 0, hi = grid.signal ? grid.length - 1 : grid.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (grid.starts[mid + 1] <= column) lo = mid + 1; else hi = mid;
    }
    return lo;
  }
  function runAt(runs, index) {
    if (runs.cells) {
      if (index < 0 || index >= runs.length) return undefined;
      const pos = index * 5, cells = runs.cells, slot = cells[pos];
      if (slot < 0) return runs.exceptions.get(index);
      const col = cells[pos + 1];
      return { col, end: cells[pos + 2], start: cells[pos + 3], finish: cells[pos + 4],
        state: 'bus', symbol: runs.sourceWave[col], value: String(runs.data[slot] ?? '') };
    }
    if (!runs.wave) return runs[index];
    if (index < 0 || index >= runs.length) return undefined;
    const col = runs.starts ? runs.starts[index] : index;
    const end = index === runs.length - 1 ? runs.columns : runs.starts ? runs.starts[index + 1] : index + 1;
    const symbol = runs.wave[index], state = runs.signal && symbol !== '=' ? symbol : 'bus';
    let value = runs.data[index] ?? '';
    if (runs.paddedTail && index === runs.length - 1) value = 'x';
    else if (state === 'bus' && runs.signal?.scope.tbl) value = global.VisualWaveDromBigData.formatScopeLabel(runs.signal, value);
    return { col, end, start: runs.start + col * runs.period,
      finish: index === runs.length - 1 ? runs.finish : runs.start + end * runs.period,
      state, symbol, value: String(value) };
  }
  function firstRun(row, time, reference) {
    const runs = reference ? row.referenceRuns : row.drawRuns;
    if (runs.wave) return busCell(runs, Math.max(0, Math.ceil((time - runs.start) / runs.period) - 1));
    const ends = reference ? row.referenceEnds : row.drawEnds;
    let lo = 0, hi = ends.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (ends[mid] < time) lo = mid + 1; else hi = mid; }
    return lo;
  }
  // Below a pixel per cell, stroking individual transition glyphs washes
  // out the bus. Sample the same cell at each pixel center in both panes.
  function paintBusOverview(strip, context, runs, x, from, to, mid, height, ratio, original) {
    const left = Math.round(x(Math.max(from, runs.start)) * ratio);
    const right = Math.round(x(Math.min(to, runs.start + runs.columns * runs.period)) * ratio);
    if (right <= left) return;
    const origin = x(runs.start) * ratio;
    const step = (x(to) - x(from)) * ratio * runs.period / (to - from);
    const top = mid - height / 2;
    // One reusable scanline per session, even for many different 4K rows.
    const width = right - left;
    if (!strip.image || width > strip.image.width) {
      strip.canvas.width = context.canvas.width;
      strip.canvas.height = 1;
      strip.paint = strip.canvas.getContext('2d', canvasOptions);
      strip.image = strip.paint.createImageData(strip.canvas.width, 1);
    }
    const bytes = strip.image.data;
    for (let px = left, pos = 0; px < right; px++) {
      const col = Math.max(0, Math.min(runs.columns - 1, Math.ceil((px + 0.5 - origin) / step) - 1));
      const color = dataRgb[runs.wave[busCell(runs, col)]];
      bytes[pos++] = color >> 16;
      bytes[pos++] = (color >> 8) & 255;
      bytes[pos++] = color & 255;
      bytes[pos++] = 255;
    }
    strip.paint.putImageData(strip.image, 0, 0, 0, 0, width, 1);
    context.save();
    context.imageSmoothingEnabled = false;
    context.drawImage(strip.canvas, 0, 0, width, 1, left / ratio, top, width / ratio, height);
    paintBusRails(context, left / ratio, top, width / ratio, height, original);
    context.restore();
  }
  function paintBusRails(context, left, top, width, height, original) {
    const line = original ? 1 : 1.5;
    context.fillStyle = original ? '#000000' : '#235681';
    context.fillRect(left, top - line / 2, width, line);
    context.fillRect(left, top + height - line / 2, width, line);
  }
  // Skip blocks of subpixel cells, but stop at every visible hold. One
  // long sample should not force the entire bus to draw point by point.
  function sparseBandEnd(runs, index, threshold, logic = false) {
    if (!logic && runs.busLimit !== undefined && runs.widest < threshold) return runs.busLimit;
    while (index < runs.length) {
      const symbol = runs.wave[index];
      if (logic ? symbol !== '0' && symbol !== '1' : symbol !== '=') break;
      if (index % spanBlock === 0 && runs.widths[index / spanBlock] < threshold) {
        index = Math.min(index + spanBlock, runs.length);
        continue;
      }
      const end = runs.starts[index + 1] ?? runs.columns;
      if (end - runs.starts[index] >= threshold) break;
      index++;
    }
    return index;
  }
  function paintSparseBand(context, runs, first, cycleWidth, x, from, to, mid, height, ratio, original) {
    const symbol = runs.wave[first], logic = symbol === '0' || symbol === '1';
    if (!logic && symbol !== '=') return first;
    // For logic, retain every transition down to half a device pixel.
    const threshold = (logic ? 0.5 / ratio : original ? 1 : 3) / cycleWidth;
    if (threshold <= 1) return first;
    const limit = sparseBandEnd(runs, first, threshold, logic);
    if (limit === first) return first;
    // A lone short level is only a pulse when flanked by the opposite level.
    if (logic && limit === first + 1) {
      const opposite = symbol === '0' ? '1' : '0';
      if (runs.wave[first - 1] !== opposite || runs.wave[limit] !== opposite) return first;
    }
    const start = runs.start + runs.starts[first] * runs.period;
    const finish = runs.start + (runs.starts[limit] ?? runs.columns) * runs.period;
    if (start >= to || finish <= from) return limit;
    let left = Math.round(x(Math.max(from, start)) * ratio) / ratio;
    let right = Math.round(x(Math.min(to, finish)) * ratio) / ratio;
    if (logic) {
      if (!original) height = 24;
      if (right === left) {
        left = Math.floor(x(Math.max(from, start)) * ratio) / ratio;
        right = left + 1 / ratio;
      }
    }
    if (right <= left) return limit;
    const top = mid - height / 2;
    context.save();
    context.fillStyle = logic ? (original ? '#535a61' : '#48779d') : dataColors['='];
    context.fillRect(left, top, right - left, height);
    paintBusRails(context, left, top, right - left, height, original);
    context.restore();
    return limit;
  }
  // Identical wave strings can have different labels or expand to different
  // times. Compare the two panes independently, once per analysis result.
  function shareTraceIfEqual(rows, index, other, field) {
    const row = rows[index], prior = rows[other];
    if (!row || !prior || row.period !== prior.period || row.phase !== prior.phase) return;
    const a = row[field], b = prior[field];
    if (a.length !== b.length || a.cells || b.cells) return;
    if (a.wave || b.wave) {
      // Shared bands are only used below the width at which a single
      // data cell can show text. Wider cells always paint their own labels.
      if (a.wave === b.wave && a.start === b.start) row.traceId = other;
      return;
    }
    for (let i = 0; i < a.length; i++) {
      const r = a[i], s = b[i];
      if (r.series || s.series || r.col !== s.col || r.end !== s.end || r.start !== s.start || r.finish !== s.finish
          || r.state !== s.state || r.symbol !== s.symbol || r.value !== s.value || r.clockOrigin !== s.clockOrigin
          || !!r.gap !== !!s.gap || r.unresolvedData !== s.unresolvedData) return;
    }
    row.traceId = other;
  }
  // Cache only the trace, never selection, warnings, edges or cursors.
  function createTraceBands() {
    let pixels = 0;
    function pane() {
      const bands = new Map(), owners = new Map();
      let key = '', ratio = 1;
      function release(index, band) {
        pixels -= band.width * band.height;
        band.width = band.height = 0;
        bands.delete(index);
      }
      function clear() {
        owners.clear();
        for (const [index, entry] of bands) release(index, entry.band);
      }
      function beginFrame(canvas, dpr, from, to, first, last) {
        key = [from, to].join(':');
        // Reuse a visible owner's pixels only while its row is on screen.
        owners.clear();
        for (const [index, { band, id }] of bands) {
          if (index < first || index >= last || band.width !== canvas.width || dpr !== ratio) release(index, band);
          else owners.set(id, index);
        }
        ratio = dpr;
      }
      function endFrame() {
        // Panning or zooming can make a formerly dense trace empty or sparse.
        for (const [index, entry] of bands) if (entry.key !== key) release(index, entry.band);
      }
      function paint(context, row, mid, render) {
        const id = row.traceId ?? row.index, index = owners.get(id) ?? row.index;
        let entry = bands.get(index);
        if (!entry) {
          const width = context.canvas.width, height = Math.ceil(28 * ratio);
          // Reserve two more row buffers for the original pane's strip.
          if (pixels + 3 * width * height > tracePixelLimit) return false;
          const band = document.createElement('canvas');
          band.width = width; band.height = height;
          const trace = band.getContext('2d', canvasOptions);
          trace.scale(ratio, ratio);
          trace.font = context.font;
          entry = { band, trace, id, key: null };
          bands.set(index, entry);
          owners.set(id, index);
          pixels += width * height;
        }
        const { band, trace } = entry;
        if (entry.key !== key) {
          if (entry.key !== null) trace.clearRect(0, 0, band.width / ratio, band.height / ratio);
          render(trace, 14);
          entry.key = key;
        }
        context.drawImage(band, 0, Math.round((mid - 14) * ratio) / ratio, band.width / ratio, band.height / ratio);
        return true;
      }
      return { beginFrame, endFrame, paint, clear };
    }
    return { original: pane(), expanded: pane() };
  }
  function createOriginalPainter(bands, busStrip) {
    if (!global.WaveDrom || !global.WaveSkin?.default || !global.Path2D) return null;
    const skin = global.WaveSkin.default, definitions = new Map(), styles = new Map(), glyphs = new Map(), recipes = new Map();
    const sheet = document.createElement('style'); sheet.media = 'not all';
    sheet.textContent = skin.find(node => Array.isArray(node) && node[0] === 'style')[2];
    document.head.appendChild(sheet);
    try {
      for (const rule of sheet.sheet.cssRules) if (/^\.s\d+$/.test(rule.selectorText || '')) {
        const style = rule.style;
        styles.set(rule.selectorText.slice(1), { fill: style.fill || 'none', stroke: style.stroke || 'none',
          width: parseFloat(style.strokeWidth) || 1, dash: style.strokeDasharray === 'none' ? []
            : (style.strokeDasharray || '').split(/[ ,]+/).filter(Boolean).map(Number) });
      }
    } finally { sheet.remove(); }
    function collect(node) {
      if (!Array.isArray(node)) return;
      if (node[1]?.id) definitions.set(node[1].id, node);
      node.slice(2).forEach(collect);
    }
    collect(skin.find(node => Array.isArray(node) && node[0] === 'defs'));
    function glyph(id) {
      if (!glyphs.has(id)) glyphs.set(id, (definitions.get(id) || []).slice(2).filter(node => node[0] === 'path')
        .map(node => ({ path: new Path2D(node[1].d), style: styles.get(node[1].class) })));
      return glyphs.get(id);
    }
    // Assemble narrow glyphs in a single transparent scan strip. Drawing each
    // tiny canvas separately can require tens of thousands of uploads per frame.
    let pixelRatio = 1, strip = null, stripBudget = 0;
    function clearStrip() {
      if (!strip) return;
      strip.sample.canvas.width = strip.paint.canvas.width = 0;
      strip = null;
    }
    function prepareStrip(context) {
      // The gap glyph extends above and below the normal 20px trace.
      const width = context.canvas.width, pad = Math.ceil(3 * pixelRatio);
      const height = Math.ceil(20 * pixelRatio) + pad * 2 + 1;
      const buffer = (w) => {
        // Keep pixel buffers in the painter's realm. Firefox otherwise crosses
        // the popup boundary on every typed-array access.
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = height;
        return canvas.getContext('2d', { willReadFrequently: true });
      };
      const paint = buffer(width), image = paint.createImageData(width, height);
      strip = { width, height, pad, ratio: pixelRatio, paint, image, packed: new Uint32Array(image.data.buffer),
        sample: buffer(Math.ceil(24 * pixelRatio) + 6), tiles: new Map(), pixels: 0, left: width, right: 0 };
    }
    function tileFor(id, width, dx, dy) {
      // Cache native skin pixels, including subpixel phase, not signal data.
      // Bound the total RGBA storage rather than counting mixed-size tiles.
      const { tiles, sample, height } = strip;
      let phases = tiles.get(id);
      if (!phases) tiles.set(id, phases = new Map());
      let sizes = phases.get(dy);
      if (!sizes) phases.set(dy, sizes = new Map());
      const key = Math.round(width * 10000) * 32 + dx;
      let tile = sizes.get(key);
      if (!tile) {
        const w = Math.ceil(width * pixelRatio) + 6;
        sample.setTransform(1, 0, 0, 1, 0, 0);
        sample.clearRect(0, 0, w, height);
        sample.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
        strokeGlyph(sample, id, dx / pixelRatio, dy / pixelRatio, width, 20);
        tile = { width: w, data: sample.getImageData(0, 0, w, height).data };
        tile.packed = new Uint32Array(tile.data.buffer);
        sizes.set(key, tile);
        strip.pixels += w * height;
        if (strip.pixels >= tilePixelLimit) { tiles.clear(); strip.pixels = 0; }
      }
      return tile;
    }
    function flushStrip(context) {
      if (!strip || strip.right <= strip.left) return;
      stripBudget--;
      const { left, right, top, width, height, image, paint } = strip, span = right - left;
      paint.putImageData(image, 0, 0, left, 0, span, height);
      context.drawImage(paint.canvas, left, 0, span, height,
        left / pixelRatio, top / pixelRatio, span / pixelRatio, height / pixelRatio);
      if (span === width) image.data.fill(0);
      else for (let row = 0; row < height; row++) image.data.fill(0, (row * width + left) * 4, (row * width + right) * 4);
      strip.left = width; strip.right = 0;
    }
    function paintGlyph(context, id, x, y, width, height, clipLeft = 0, clipRight = Infinity) {
      if (!stripBudget || width <= 0 || width > 24) {
        flushStrip(context);
        strokeGlyph(context, id, x, y, width, height);
        return;
      }
      if (!strip) prepareStrip(context);
      const px = x * pixelRatio, py = y * pixelRatio;
      const inset = id === 'gap' ? Math.ceil(width * pixelRatio / 2) : 0;
      const left = Math.floor(px) - 2 - inset, top = Math.floor(py) - strip.pad;
      const tile = tileFor(id, width, Math.round((px - left) * 4) / 4, py - top);
      const start = Math.max(0, Math.round(clipLeft * pixelRatio) - left, -left);
      const end = Math.min(tile.width, Math.round(clipRight * pixelRatio) - left, strip.width - left);
      if (start >= end) return;
      strip.left = Math.min(strip.left, left + start);
      strip.right = Math.max(strip.right, left + end);
      strip.top = top;
      // Source-over on straight RGBA. Preserve overlap at transitions, and
      // leave transparent pixels untouched for the grid and row selection.
      const src = tile.data, dest = strip.image.data, w = tile.width;
      const sourcePixels = tile.packed, destPixels = strip.packed;
      const stride = strip.width, rows = strip.height;
      for (let row = 0; row < rows; row++) {
        let d = (row * stride + left + start) * 4;
        const limit = (row * w + end) * 4;
        for (let s = (row * w + start) * 4; s < limit; s += 4, d += 4) {
          const a = src[s + 3];
          if (!a) continue;
          if (a === 255 || !dest[d + 3]) {
            destPixels[d >>> 2] = sourcePixels[s >>> 2];
          } else {
            const b = dest[d + 3] * (255 - a) / 255, scale = 1 / (a + b);
            dest[d] = (src[s] * a + dest[d] * b) * scale;
            dest[d + 1] = (src[s + 1] * a + dest[d + 1] * b) * scale;
            dest[d + 2] = (src[s + 2] * a + dest[d + 2] * b) * scale;
            dest[d + 3] = a + b;
          }
        }
      }
    }
    function strokeGlyph(context, id, x, y, width, height) {
      context.save();
      context.translate(x, y);
      for (const item of glyph(id)) {
        if (!item.style) continue;
        // Keep only the latest size per glyph. Translating the canvas reuses
        // the path for all cells without scaling the stroke width.
        if (item.width !== width || item.height !== height) {
          item.scaled = new Path2D();
          item.scaled.addPath(item.path, new DOMMatrix([width / 20, 0, 0, height / 20, 0, 0]));
          item.width = width;
          item.height = height;
        }
        const path = item.scaled;
        const style = item.style;
        if (style.fill !== 'none') { context.fillStyle = style.fill; context.fill(path); }
        if (style.stroke !== 'none') {
          context.strokeStyle = style.stroke; context.lineWidth = style.width; context.setLineDash(style.dash);
          context.lineCap = 'round'; context.lineJoin = 'miter'; context.stroke(path);
        }
      }
      context.restore();
    }
    let seedId = 0, signals = [], groups = [];
    const supported = /^[01xzpPnNhHlLud2-9=]$/;
    function recipeKey(runs, index, continuation) {
      if (runs.wave) return runs.wave.slice(index ? index - 1 : 0, index + 1);
      const previous = continuation ? '' : runAt(runs, index - 1)?.symbol;
      const symbol = runAt(runs, index).symbol;
      return (previous ? supported.test(previous) ? previous : 'x' : '') + (supported.test(symbol) ? symbol : 'x');
    }
    function prepareRecipes(rows) {
      // Parse the distinct transitions together. Rendering a seed SVG for each
      // new transition during the first scroll blocks the entire frame.
      const needed = new Set(), seenGrids = new Set(), transitions = new Set();
      for (const row of rows) {
        const runs = row.referenceRuns, wave = runs.wave || signals[row.index]?.wave || '';
        if (runs.wave) {
          if (seenGrids.has(wave)) continue;
          seenGrids.add(wave);
          // Grid symbols are ASCII. Only allocate a key string for a new pair.
          let previous = 0;
          for (let i = 0; i < wave.length; i++) {
            const symbol = wave.charCodeAt(i), pair = previous * 256 + symbol;
            previous = symbol;
            if (transitions.has(pair)) continue;
            transitions.add(pair);
            const key = recipeKey(runs, i);
            if (!recipes.has(key)) needed.add(key);
          }
          continue;
        }
        for (let i = 0; i < runs.length; i++) {
          const key = recipeKey(runs, i, /[.| ]/.test(wave[runAt(runs, i).col] || ''));
          if (!recipes.has(key)) needed.add(key);
        }
      }
      if (!needed.size) return;
      const mount = document.createElement('div'), prefix = 'timing-native-seed-' + (++seedId) + '-';
      mount.id = prefix + '0'; mount.hidden = true; document.body.appendChild(mount);
      try {
        const keys = Array.from(needed);
        const source = { signal: keys.map(key => ({ wave: key + '..' })), config: { hscale: 1 } };
        global.WaveDrom.RenderWaveForm(0, source, prefix, false);
        const svg = mount.querySelector('svg');
        global.VisualWaveDromWaveGeometry?.alignDataTransitions(svg, source);
        const read = (use, base) => ({ id: (use.getAttribute('href') || use.getAttribute('xlink:href')).slice(1),
          x: (use.transform.baseVal.consolidate()?.matrix.e || 0) - base });
        svg.querySelectorAll('[id^="wavelane_draw_"]').forEach((lane, index) => {
          const uses = Array.from(lane.children).filter(node => node.localName === 'use');
          const key = keys[index], offset = key.length === 2 ? 2 : 0, origin = offset * 20;
          recipes.set(key, { initial: uses.slice(offset, offset + 2).map(use => read(use, origin)),
            repeat: uses.slice(offset + 2, offset + 4).map(use => read(use, origin + 40)) });
        });
      } finally { mount.remove(); }
    }
    function configure(source, rows, expanded) {
      bands.clear();
      signals = []; groups = [];
      function walk(list, depth) {
        for (const entry of list || []) {
          if (Array.isArray(entry)) {
            const start = signals.length, named = typeof entry[0] === 'string';
            walk(entry.slice(named ? 1 : 0), depth + (named ? 1 : 0));
            if (named && signals.length > start) groups.push({ name: entry[0], start, end: signals.length, depth });
          } else if (entry && typeof entry === 'object') signals.push(entry);
        }
      }
      walk(source.signal, 0);
      const candidates = new Map();
      signals.forEach(({ wave }, index) => {
        if (typeof wave !== 'string' || wave.length < 128) return;
        const other = candidates.get(wave);
        if (other === undefined) { candidates.set(wave, index); return; }
        shareTraceIfEqual(rows, index, other, 'referenceRuns');
        shareTraceIfEqual(expanded, index, other, 'drawRuns');
      });
      prepareRecipes(rows);
    }
    function beginFrame(canvas, ratio, from, to, first, last) {
      if (strip && (strip.width !== canvas.width || strip.ratio !== ratio)) clearStrip();
      pixelRatio = ratio;
      bands.beginFrame(canvas, ratio, from, to, first, last);
    }
    function paint(row, context, x, from, to, mid, first, height) {
      const runs = row.referenceRuns;
      if (first >= runs.length || runAt(runs, first).start > to) return;
      // Clocks and hatched unknowns can span thousands of cells in one run.
      const dense = height === 20 && (x(from + 1) - x(from)) * row.period * (runs.widest || 1) < 8
        && (runs.wave || runs.length >= 128 || runs.some(run => run.end - run.col >= 128 && /[pnxud]/i.test(run.state)));
      const render = (trace, y) => paintTrace(row, trace, x, from, to, y, first, height);
      if (!dense || !bands.paint(context, row, mid, render)) render(context, mid);
    }
    function paintTrace(row, context, x, from, to, mid, first, height) {
      const runs = row.referenceRuns, wave = signals[row.index]?.wave || '', scale = x(from + 1) - x(from);
      const cycleWidth = row.period * scale, top = mid - height / 2, labels = [];
      const grid = runs.wave ? runs : runs.overview;
      const sparseBand = runs.signal && cycleWidth < 1;
      if (grid && !runs.signal && cycleWidth * grid.widest < 1) {
        paintBusOverview(busStrip, context, grid, x, from, to, mid, height, pixelRatio, true);
        if (runs.overview) {
          const begin = Math.max(0, Math.floor((from + row.phase) / row.period));
          const finish = Math.min(wave.length, Math.ceil((to + row.phase) / row.period));
          for (let col = wave.indexOf('|', begin); col >= 0 && col < finish; col = wave.indexOf('|', col + 1))
            strokeGlyph(context, 'gap', x((col + 0.5) * row.period - row.phase), top, cycleWidth, height);
        }
        return;
      }
      // Alternating long holds and short native transitions can flush a
      // strip per cell. Bound uploads per row; use paths for the remaining runs.
      stripBudget = height === 20 && cycleWidth < 16 ? 2 : 0;
      let previousPixel = -Infinity;
      context.save(); context.font = '14.6667px Helvetica, Arial, sans-serif';
      for (let index = first; index < runs.length; index++) {
        const run = runAt(runs, index); if (run.start > to) break;
        if (run.finish < from) continue;
        if (sparseBand) {
          const limit = paintSparseBand(context, runs, index, cycleWidth, x, from, to, mid, height, pixelRatio, true);
          if (limit > index) {
            index = limit - 1;
            continue;
          }
        }
        const x1 = x(Math.max(from, run.start)), x2 = x(Math.min(to, run.finish));
        if (x2 - x1 < 1 && x2 < previousPixel + 1) {
          const time = from + (previousPixel + 1 - x(from)) / scale;
          index = Math.max(index, firstRun(row, time, true) - 1);
          continue;
        }
        previousPixel = x2;
        const continuation = /[.| ]/.test(wave[run.col] || '');
        const native = recipes.get(recipeKey(runs, index, continuation));
        const clock = /[pn]/i.test(run.state), hatched = ['x', 'u', 'd'].includes(run.state.toLowerCase());
        if (run.state === 'bus') {
          // The transition glyph already paints both sides of the X. Do not
          // draw the flat band underneath it, even at the end of a long hold.
          const width = Math.min(20, cycleWidth / 2);
          const flat = native.repeat[1].id, entry = native.initial[0];
          const entering = !continuation && entry.id !== flat;
          const leaving = index + 1 < runs.length && run.finish <= to && (runs.wave || !/[.| ]/.test(wave[runAt(runs, index + 1).col] || ''))
            ? recipes.get(recipeKey(runs, index + 1, false))?.initial[0] : null;
          const start = entering ? Math.max(x1, x(run.start) + (1 + entry.x / 20) * width) : x1;
          const end = leaving?.x < 0 ? x2 + leaving.x / 20 * width : x2;
          if (end > start) paintGlyph(context, flat, start, top, end - start, height);
          if (entering && run.start >= from - row.period) {
            paintGlyph(context, entry.id, x(run.start) + entry.x / 20 * width, top, width, height);
          }
        } else if (clock || hatched) {
          const origin = clock ? run.clockOrigin : run.start;
          const stride = Math.max(1, Math.ceil(3 / cycleWidth)), duration = row.period * stride;
          const begin = Math.max(0, Math.floor((Math.max(from, run.start) - origin) / duration));
          const width = cycleWidth * stride, useStrip = stripBudget > 0;
          if (!useStrip) {
            flushStrip(context);
            context.save(); context.beginPath(); context.rect(x1, top - 3, Math.max(0, x2 - x1), height + 6); context.clip();
          }
          for (let cell = begin; origin + cell * duration < Math.min(to, run.finish); cell++) {
            const px = x(origin + cell * duration);
            for (const use of native.repeat) paintGlyph(context, use.id, px + use.x / 40 * width, top, width / 2, height, x1, x2);
          }
          if (!useStrip) context.restore();
        } else if (x2 > x1) paintGlyph(context, native.repeat[1].id, x1, top, x2 - x1, height);
        if (run.state !== 'bus' && !continuation && run.start >= from - row.period && run.start <= to) {
          const width = clock ? cycleWidth / 2 : Math.min(20, cycleWidth / 2);
          for (const use of native.initial) paintGlyph(context, use.id, x(run.start) + use.x / 20 * width, top, width, height);
        }
        if (run.gap) {
          const begin = Math.max(run.col, Math.floor((from + row.phase) / row.period));
          const finish = Math.min(run.end, Math.ceil((to + row.phase) / row.period));
          const stride = Math.max(1, Math.ceil(8 / cycleWidth));
          for (let col = wave.indexOf('|', begin); col >= 0 && col < finish; col = wave.indexOf('|', col + stride))
            paintGlyph(context, 'gap', x((col + 0.5) * row.period - row.phase), top, Math.min(20, cycleWidth), height);
        }
        if (run.state === 'bus' && (!continuation || index === 0 || index === first)) {
          let finish = run.finish;
          for (let next = index + 1; !runs.wave && next < runs.length; next++) {
            const following = runAt(runs, next);
            if (following.state !== 'bus' || !/[.| ]/.test(wave[following.col] || '')) break;
            finish = following.finish;
          }
          if (!continuation || index === 0) {
            if (x(finish) - x(run.start) >= 20) labels.push({ start: run.start, finish, value: run.value });
          } else if (index === first) {
            let begin = index;
            while (begin > 0 && /[.| ]/.test(wave[runAt(runs, begin).col] || '')) begin--;
            labels.push({ start: runAt(runs, begin).start, finish, value: run.value });
          }
        }
      }
      flushStrip(context);
      context.fillStyle = '#000000'; context.textAlign = 'center'; context.setLineDash([]);
      for (const label of labels) {
        const left = Math.max(x(label.start) + 4, x(from)), right = Math.min(x(label.finish) - 4, x(to));
        if (right - left < 12) continue;
        const lines = String(label.value).split(/\r\n|\r|\n/);
        context.save(); context.beginPath(); context.rect(left, top, right - left, height); context.clip();
        lines.forEach((line, index) => context.fillText(line, (left + right) / 2,
          mid + 5 + (index - (lines.length - 1) / 2) * 16, right - left - 2));
        context.restore();
      }
      context.restore();
    }
    function dispose() {
      bands.clear();
      clearStrip();
      signals = []; groups = []; glyphs.clear(); recipes.clear(); definitions.clear(); styles.clear();
    }
    return { configure, beginFrame, paint, hide() { bands.clear(); clearStrip(); }, groups: () => groups, dispose };
  }
  // The main view has already resolved the data labels. Only sparse imports
  // rely on scope data to reconstruct their runs in the timing worker.
  function timingRows(rows, signals, edges, sparseGrids, fixed) {
    if (!Array.isArray(rows)) return rows;
    if (fixed === undefined) fixed = fixedTimeline(rows);
    return rows.map(row => {
      if (Array.isArray(row)) return timingRows(row, signals, edges, sparseGrids, fixed);
      if (row && typeof row === 'object') signals.push(row);
      if (global.VisualWaveDromTimingCore.isDenseBus?.(row, edges)) return { ...row, scope: undefined, data: undefined };
      if (!row?.scope) return row;
      const { sparseImport } = row.scope;
      // Project half-cycle formulas to the same cycle edges as the main diagram before cloning for the worker.
      const bigData = global.VisualWaveDromBigData;
      let changePoints = sparseImport && bigData.sparsePointData(row);
      const packed = changePoints && sparseGrid(row, changePoints, fixed);
      if (packed) {
        sparseGrids.set(row, packed);
        changePoints = packed.bounds;
      } else if (changePoints && row.scope.tbl) {
        // Annotate only bus values. Logic levels and unknowns must remain wave tokens.
        const values = changePoints.values.map(value => {
          if (!sparseBusValue(value, sparseImport.data)) return value;
          return bigData.formatScopeLabel(row, value);
        });
        changePoints = { ...changePoints, values };
      }
      return { ...row, scope: changePoints ? { sparseImport, changePoints } : undefined };
    });
  }

  function open(host) {
    const old = sessions.get(host.id);
    if (old && !old.closed) { old.focus(); return old; }
    const view = global.open('', '_blank', 'popup,width=1250,height=850');
    if (!view) throw new Error('浏览器阻止了时延检查窗口，请允许弹出窗口');
    sessions.set(host.id, view);
    const doc = view.document;
    doc.open();
    doc.write('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>时延检查</title></head><body class="timing-view"></body></html>');
    doc.close();
    const stylesheet = doc.createElement('link'); stylesheet.rel = 'stylesheet';
    stylesheet.href = new URL('inc/visualwavedrom-timing.css?v=timing-pan-v5', document.baseURI).href;
    doc.head.appendChild(stylesheet);
    doc.documentElement.style.fontSize = getComputedStyle(document.documentElement).fontSize;
    doc.body.innerHTML = `
      <header class="timing-header"><h1>时延检查</h1><span id="timing-title"></span><button id="timing-close" type="button">关闭</button></header>
      <form id="timing-config" class="timing-toolbar">
        <label>周期时长 <input id="timing-period" type="number" step="any" min="0" placeholder="未设置" aria-label="每周期时长（ns）"> ns</label>
        <label>容差 <input id="timing-tolerance" type="number" step="any" min="0" value="0.0000001" aria-label="容差（cycle）"> cycle</label>
        <label>间隔内容 <select id="timing-fill"><option value="hold">延续原状态</option><option value="unknown">未知 x</option></select></label>
        <button type="submit" id="timing-apply">应用配置</button>
        <span id="timing-config-status" role="status"></span>
      </form>
      <div id="timing-status" role="status" aria-live="polite">正在读取波形...</div>
      <div class="timing-workspace">
        <aside class="timing-results" aria-label="时延检查结果">
          <div class="timing-results-heading"><h2>逐行检查</h2><label><input id="timing-errors-only" type="checkbox">仅异常</label></div>
          <div id="timing-row-list"></div>
          <section class="timing-detail"><h2 id="timing-detail-title">检查详情</h2><div id="timing-detail"></div><button id="timing-locate" type="button">定位原图</button></section>
        </aside>
        <main class="timing-preview">
          <div id="timing-plots" class="timing-plots">
          <section id="timing-original-pane" class="timing-pane" aria-label="原始波形区域">
            <div class="timing-toolbar timing-range">
              <h2>原始波形</h2>
              <button type="button" id="timing-original-zoom-out" title="缩小原始波形" aria-label="缩小原始波形">${icon('minus')}</button>
              <button type="button" id="timing-original-zoom-in" title="放大原始波形" aria-label="放大原始波形">${icon('plus')}</button>
              <button type="button" id="timing-original-fit" title="适应原始波形" aria-label="适应原始波形">${icon('fit')}</button>
              <label>起点 <input id="timing-original-start" type="number" step="any" value="0" aria-label="原始波形起点"></label>
              <label>终点 <input id="timing-original-end" type="number" step="any" value="10" aria-label="原始波形终点"></label><span>cycle</span>
              <button type="button" id="timing-hide-original" aria-controls="timing-original-pane">隐藏</button>
            </div>
            <div class="timing-plot"><canvas id="timing-original-canvas" aria-label="原始 cycle 标定的时序图"></canvas><div id="timing-original-scroll" class="timing-scroll" tabindex="0" role="region" aria-label="原始波形"><div id="timing-original-spacer"></div></div></div>
            <div id="timing-original-pan" class="timing-pan"><div id="timing-original-pan-thumb" class="timing-pan-thumb" role="scrollbar" tabindex="-1" aria-orientation="horizontal" aria-controls="timing-original-scroll" aria-label="横向浏览原始波形" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0" aria-disabled="true"></div></div>
          </section>
          <div id="timing-splitter" role="separator" tabindex="0" aria-label="调整上下波形区域高度" aria-orientation="horizontal" aria-controls="timing-original-pane timing-expanded-pane" aria-valuemin="15" aria-valuemax="85" aria-valuenow="50" title="拖动调整上下波形区域高度"></div>
          <section id="timing-expanded-pane" class="timing-pane" aria-label="展开波形区域">
          <div class="timing-toolbar timing-range">
            <h2>展开波形</h2>
            <button type="button" id="timing-zoom-out" title="缩小" aria-label="缩小">${icon('minus')}</button>
            <button type="button" id="timing-zoom-in" title="放大" aria-label="放大">${icon('plus')}</button>
            <button type="button" id="timing-fit" title="适应展开波形" aria-label="适应展开波形">${icon('fit')}</button>
            <label>起点 <input id="timing-start" type="number" step="any" value="0"></label>
            <label>终点 <input id="timing-end" type="number" step="any" value="10"></label><span>cycle</span>
            <button type="button" id="timing-show-original" aria-controls="timing-original-pane" hidden>显示原始波形</button>
          </div>
          <div class="timing-toolbar timing-cursors">
            <button type="button" id="timing-pick-a" aria-pressed="true">游标 A</button><input id="timing-a" type="number" step="any" value="0" aria-label="游标 A 时间">
            <button type="button" id="timing-pick-b" aria-pressed="false">游标 B</button><input id="timing-b" type="number" step="any" value="0" aria-label="游标 B 时间">
            <output id="timing-delta">B-A = 0 cycle</output>
          </div>
          <div class="timing-plot"><canvas id="timing-canvas" aria-label="展开后的时序图"></canvas><div id="timing-scroll" class="timing-scroll" tabindex="0" role="region" aria-label="展开波形，点击设置当前游标"><div id="timing-spacer"></div></div></div>
          <div id="timing-pan" class="timing-pan"><div id="timing-pan-thumb" class="timing-pan-thumb" role="scrollbar" tabindex="-1" aria-orientation="horizontal" aria-controls="timing-scroll" aria-label="横向浏览已确定时间范围" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0" aria-disabled="true"></div></div>
          </section>
          </div>
          <footer id="timing-position">列号从 0 开始 · 展开预览只读</footer>
        </main>
      </div>`;
    const $ = (id) => doc.getElementById('timing-' + id);
    const core = global.VisualWaveDromTimingCore, fmt = core.format;
    let source = null, model = null, worker = null, version = 0, timer = 0, disposed = false, reading = false;
    let workerUrl = '';
    let start = 0, end = 10, active = 'a', a = 0, b = 0, selected = -1, highlighted = new Set(), highlightedEdges = new Set();
    let frame = 0, drag = null, panDrag = null, configKey = '', requestTime = 0, selectedColumn = -1, rowOffsets = [0];
    let focusedProblem = null;
    let detailRow = null, detailFrame = 0;
    let displayMinimum = 0, displayMaximum = 1, originalMinimum = 0, originalMaximum = 1;
    let originalStart = 0, originalEnd = 10, originalVisible = true, splitRatio = 0.5, preferredSplit = 0.5, splitDrag = null;
    const expectedScroll = new Map();
    const rowHeight = 64, ruler = 34;
    let minimumLane = rowHeight;
    const canvas = $('canvas'), scroll = $('scroll'), context = canvas.getContext('2d', canvasOptions);
    const originalCanvas = $('original-canvas'), originalScroll = $('original-scroll'), originalContext = originalCanvas.getContext('2d', canvasOptions);
    let scrollDriver = scroll, paintedTop = -1;
    const busStrip = { canvas: document.createElement('canvas') };
    const bands = createTraceBands(), originalPainter = createOriginalPainter(bands.original, busStrip);
    const dimensions = (surface = scroll) => ({ width: surface.clientWidth, height: surface.clientHeight, left: Math.min(190, Math.max(105, surface.clientWidth * 0.25)) });
    const rowSize = index => rowOffsets[index + 1] - rowOffsets[index] || rowHeight;
    const rowExtra = index => model.rows[index]?.labelExtra || 0;
    const rowMiddle = index => (rowSize(index) - rowExtra(index) < rowHeight ? 20 : 25) + rowExtra(index) / 2;
    function rowAt(offset) {
      if (offset < 0) return -1;
      let lo = 0, hi = rowOffsets.length - 1;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (rowOffsets[mid + 1] <= offset) lo = mid + 1; else hi = mid; }
      return lo;
    }
    function layoutRows() {
      const anchor = rowAt(scroll.scrollTop), offset = scroll.scrollTop - (rowOffsets[anchor] || 0);
      rowOffsets = [0]; displayMinimum = model.minimum; displayMaximum = model.maximum;
      minimumLane = rowHeight;
      model.rows.forEach(row => {
        const runs = model.originalRows?.[row.index]?.referenceRuns || [];
        let lines = runs.labelLines || 1;
        for (let i = 0; !runs.labelLines && i < runs.length; i++) {
          const run = runs.wave ? null : runAt(runs, i);
          const value = runs.wave ? runs.data[i] : run.state === 'bus' ? run.value : '';
          if (/[\r\n]/.test(value)) lines = Math.max(lines, String(value).split(/\r\n|\r|\n/).length);
        }
        row.labelExtra = (lines - 1) * 16;
        const height = row.status !== 'ok' ? rowHeight
          : row.gaps.some(id => !model.gaps[id].ignored) ? 56 : 44;
        // Reserve up to four lines. Longer labels remain vertically scrollable.
        minimumLane = Math.max(minimumLane, height + Math.min(row.labelExtra, 48));
        rowOffsets.push(rowOffsets[rowOffsets.length - 1] + height + row.labelExtra);
      });
      updateSplit();
      if (anchor >= 0 && anchor < model.rows.length) scroll.scrollTop = rowOffsets[anchor]
        + Math.min(offset, rowOffsets[anchor + 1] - rowOffsets[anchor] - 1);
      originalMinimum = 0; originalMaximum = 1;
      (model.originalRows || []).forEach((row) => {
        originalMinimum = Math.min(originalMinimum, -row.phase);
        originalMaximum = Math.max(originalMaximum, row.length * row.period - row.phase);
      });
      range(start, end);
      originalRange(originalStart, originalEnd);
      syncVerticalScroll(scroll, originalScroll);
    }
    function message(value, error) { $('status').textContent = value; $('status').classList.toggle('error', !!error); }
    function fullSpan() { return Math.max(1, displayMaximum - displayMinimum); }
    function positionThumb(thumb, offset, visible, total) {
      // Subtract the rendered thumb width, including its minimum, without a layout read.
      const progress = total > visible ? Math.max(0, Math.min(1, offset / (total - visible))) * 100 : 0;
      thumb.style.width = visible / total * 100 + '%';
      thumb.style.left = progress + '%';
      thumb.style.transform = 'translateX(' + -progress + '%)';
    }
    function refreshControls() {
      $('start').value = fmt(start); $('end').value = fmt(end);
      const fullyVisible = end - start >= fullSpan() * (1 - 1e-10);
      $('zoom-out').disabled = !model || fullyVisible;
      $('zoom-out').title = model && fullyVisible ? '已显示全部波形，不能继续缩小' : '缩小';
      const total = model ? fullSpan() : 1, visible = model ? Math.min(total, end - start) : total;
      const room = fullyVisible || !model ? 0 : Math.max(0, total - visible), thumb = $('pan-thumb');
      positionThumb(thumb, model ? start - displayMinimum : 0, visible, total);
      thumb.setAttribute('aria-valuemin', String(model ? displayMinimum : 0));
      thumb.setAttribute('aria-valuemax', String(model ? displayMinimum + room : 0));
      thumb.setAttribute('aria-valuenow', String(model ? start : 0));
      thumb.setAttribute('aria-valuetext', fmt(start) + ' 至 ' + fmt(end) + ' cycle，显示 ' + fmt(visible / total * 100) + '%');
      thumb.setAttribute('aria-disabled', String(!room)); thumb.tabIndex = room ? 0 : -1;
      $('pan').title = room ? '横向浏览：' + fmt(start) + ' 至 ' + fmt(end) + ' cycle' : '已显示全部波形';
      $('a').value = fmt(a); $('b').value = fmt(b);
      $('pick-a').setAttribute('aria-pressed', String(active === 'a')); $('pick-b').setAttribute('aria-pressed', String(active === 'b'));
      const delta = b - a, value = (delta > 0 ? '+' : '') + fmt(delta);
      $('delta').textContent = 'B-A = ' + value + ' cycle' + (model && Number(model.config.cycleTimeNs) > 0 ? ' / ' + fmt(delta * Number(model.config.cycleTimeNs)) + ' ns' : '');
    }
    function range(nextStart, nextEnd, fromPan = false) {
      const width = nextEnd - nextStart;
      if (!Number.isFinite(nextStart) || !Number.isFinite(nextEnd) || !Number.isFinite(width) || width < 1e-8) return;
      if (!fromPan && panDrag?.original === false) endPan();
      if (model) {
        const maximumWidth = fullSpan();
        if (width >= maximumWidth) { nextStart = displayMinimum; nextEnd = displayMinimum + maximumWidth; }
        else {
          nextStart = Math.max(displayMinimum, Math.min(displayMinimum + maximumWidth - width, nextStart));
          nextEnd = nextStart + width;
        }
      }
      start = nextStart; end = nextEnd; refreshControls(); drawSoon('expanded');
    }
    function fit() { if (model) range(displayMinimum, displayMinimum + fullSpan()); }
    function originalSpan() { return Math.max(1e-8, originalMaximum - originalMinimum); }
    function refreshOriginalControls() {
      $('original-start').value = fmt(originalStart); $('original-end').value = fmt(originalEnd);
      const total = originalSpan(), visible = Math.min(total, originalEnd - originalStart), room = Math.max(0, total - visible);
      $('original-zoom-out').disabled = !model || !room;
      const thumb = $('original-pan-thumb');
      positionThumb(thumb, originalStart - originalMinimum, visible, total);
      thumb.setAttribute('aria-valuemin', String(originalMinimum));
      thumb.setAttribute('aria-valuemax', String(originalMinimum + room));
      thumb.setAttribute('aria-valuenow', String(originalStart));
      thumb.setAttribute('aria-valuetext', fmt(originalStart) + ' 至 ' + fmt(originalEnd) + ' cycle');
      thumb.setAttribute('aria-disabled', String(!model || !room)); thumb.tabIndex = model && room ? 0 : -1;
    }
    function originalRange(nextStart, nextEnd, fromPan = false) {
      const span = nextEnd - nextStart;
      if (!Number.isFinite(nextStart) || !Number.isFinite(nextEnd) || !Number.isFinite(span) || span < 1e-8) return;
      if (!fromPan && panDrag?.original) endPan();
      const width = Math.min(span, originalSpan());
      originalStart = Math.max(originalMinimum, Math.min(originalMaximum - width, nextStart)); originalEnd = originalStart + width;
      refreshOriginalControls(); drawSoon('original');
    }
    function fitOriginal() { if (model) originalRange(originalMinimum, originalMaximum); }
    function setScrollTop(surface, top) {
      const next = Math.max(0, Math.min(surface.scrollHeight - surface.clientHeight, top));
      if (Math.abs(surface.scrollTop - next) < 0.5) return;
      expectedScroll.set(surface, next); surface.scrollTop = next;
    }
    function syncVerticalScroll(from, to) {
      scrollDriver = from;
      if (originalVisible) setScrollTop(to, from.scrollTop);
    }
    let lastPlotHeight = 0;
    function updateScrollExtents(restoreTop) {
      if (!model) return;
      const minimum = originalVisible ? Math.min(scroll.clientHeight, originalScroll.clientHeight) : scroll.clientHeight;
      const height = ruler + rowOffsets[rowOffsets.length - 1];
      // Equalize scroll limits even when the toolbars or splitter change pane heights.
      for (const [surface, spacer] of [[scroll, $('spacer')], [originalScroll, $('original-spacer')]])
        spacer.style.height = (height + Math.max(0, surface.clientHeight - minimum)) + 'px';
      // A browser can resurrect the old split scrollTop when the single
      // plot was clamped at its bottom. Start from the actual visible row.
      if (restoreTop !== undefined) setScrollTop(scroll, restoreTop);
      // Keep a previously visible selection in view as the panes shrink,
      // without snapping back to it after the user has scrolled away.
      if (minimum < lastPlotHeight && minimum >= ruler + rowHeight && highlighted.has(selected)) {
        const top = scroll.scrollTop, bottom = rowOffsets[selected + 1] + ruler;
        if (rowOffsets[selected] >= top && bottom <= top + lastPlotHeight + 1 && bottom > top + minimum) {
          setScrollTop(scroll, bottom - minimum);
          syncVerticalScroll(scroll, originalScroll);
        }
      }
      lastPlotHeight = minimum;
    }
    function locateRow(index) {
      updateScrollExtents();
      const available = Math.max(0, Math.min(scroll.clientHeight, originalVisible ? originalScroll.clientHeight : Infinity) - ruler);
      const top = Math.max(0, rowOffsets[index] - Math.max(0, available - rowSize(index)) / 2);
      setScrollTop(scroll, top); setScrollTop(originalScroll, top);
    }
    function updateSplit(next, restoreTop) {
      const plots = $('plots');
      // Toolbars can wrap. Reserve the ruler and one full row in both plots
      // before dividing the remaining space, even in short popups.
      const minimum = pane => Array.from(pane.querySelectorAll('.timing-toolbar,.timing-pan')).reduce((sum, node) => {
        const style = view.getComputedStyle(node);
        return sum + node.offsetHeight + parseFloat(style.marginTop) + parseFloat(style.marginBottom);
      }, ruler + minimumLane + 2);
      const top = originalVisible ? minimum($('original-pane')) : 0, bottom = minimum($('expanded-pane'));
      const required = Math.ceil(top + bottom + (originalVisible ? 8 : 0));
      plots.style.minHeight = required + 'px';
      plots.closest('.timing-workspace').style.setProperty('--timing-plot-space', (required + $('position').offsetHeight) + 'px');
      const height = Math.max(1, plots.clientHeight - 8);
      const low = Math.max(0.15, top / height), high = Math.min(0.85, 1 - bottom / height);
      if (originalVisible) {
        splitRatio = Math.max(low, Math.min(high, next ?? preferredSplit));
        if (next !== undefined) preferredSplit = splitRatio;
      }
      plots.style.gridTemplateRows = originalVisible ? 'minmax(0, ' + splitRatio + 'fr) 8px minmax(0, ' + (1 - splitRatio) + 'fr)' : 'minmax(0, 1fr)';
      $('splitter').setAttribute('aria-valuemin', String(Math.round(low * 100)));
      $('splitter').setAttribute('aria-valuemax', String(Math.round(high * 100)));
      $('splitter').setAttribute('aria-valuenow', String(Math.round(splitRatio * 100)));
      updateScrollExtents(restoreTop);
      drawSoon();
    }
    function showOriginal(visible) {
      if (!visible && panDrag?.original) endPan();
      const restoreTop = visible ? scroll.scrollTop : undefined;
      originalVisible = visible; $('original-pane').hidden = !visible; $('splitter').hidden = !visible;
      $('show-original').hidden = visible; updateSplit(undefined, restoreTop);
      if (visible) syncVerticalScroll(scroll, originalScroll);
      else {
        originalPainter?.hide();
        originalCanvas.width = originalCanvas.height = 0;
        $('show-original').focus({ preventScroll: true });
      }
      host.log && host.log({ phase: 'split-layout', originalVisible, splitRatio });
    }
    function originalInterval(index, target) {
      const row = model.originalRows?.[index]; if (!row || !target) return null;
      return Object.assign({}, target, { start: target.col * row.period - row.phase, finish: target.end * row.period - row.phase });
    }
    function problemRange(row, target) {
      if (!target) return null;
      for (const ranges of [row.conflictRanges, row.dataUnknownRanges, row.unknownRanges, row.unpositionedRanges]) {
        const marked = ranges?.find((item) => item.col === target.col && item.end === target.end);
        if (marked) return marked;
      }
      const gap = model.gaps[row.gaps.find((id) => model.gaps[id].col === target.gapCol)];
      if (!gap) return null;
      return { col: gap.col, end: gap.endCol ?? gap.col + 1, start: gap.start, finish: gap.end };
    }
    function clearProblemFocus() {
      if (!focusedProblem) return;
      for (const button of focusedProblem.buttons) button.setAttribute('aria-current', 'false');
      focusedProblem = null;
    }
    function locateProblem(index, target) {
      const row = model?.rows[index]; if (!row) return;
      clearProblemFocus();
      const interval = problemRange(row, target);
      const reference = !!interval && (!Number.isFinite(interval.start) || !Number.isFinite(interval.finish));
      const from = interval?.start, to = interval?.finish;
      if (Number.isFinite(from) && Number.isFinite(to)) {
        const low = Math.min(from, to), high = Math.max(from, to);
        const minimum = Math.min(displayMinimum, low), maximum = Math.max(displayMaximum, high);
        const span = Math.min(maximum - minimum, Math.max((high - low) * 1.5, Math.min(end - start, row.period * 8)));
        const next = Math.max(minimum, Math.min(maximum - span, (low + high - span) / 2));
        range(next, next + span);
      } else {
        const knownBoundary = [from, to].find(Number.isFinite)
          ?? row.gaps.map(id => model.gaps[id]).filter(gap => gap.col <= (target?.col ?? Infinity) && Number.isFinite(gap.start)).at(-1)?.start;
        if (Number.isFinite(knownBoundary)) {
          const width = Math.min(end - start, row.period * 8);
          range(knownBoundary - width / 4, knownBoundary + width * 3 / 4);
        }
      }
      const original = originalInterval(index, interval || target);
      if (original) {
        const width = Math.max((original.finish - original.start) * 1.5, Math.min(originalEnd - originalStart, (model.originalRows[index].period || 1) * 8));
        originalRange((original.start + original.finish - width) / 2, (original.start + original.finish + width) / 2);
      }
      locateRow(index);
      selectedColumn = interval ? interval.col : target?.col ?? -1;
      $('position').textContent = '第' + (index + 1) + '行 ' + row.name + (interval ? ' · '
        + (interval.number ? '[' + interval.number + '] ' : '') + '原列' + interval.col + (interval.end > interval.col ? '至' + interval.end : '')
        + (reference ? ' · 展开时刻未定，已定位原始列' : '') : ' · 该项涉及整行');
      if (target) {
        const buttons = $('detail').querySelectorAll('.timing-problem-link[data-col="' + target.col + '"][data-end="' + target.end + '"]');
        for (const button of buttons) button.setAttribute('aria-current', 'true');
        focusedProblem = { row: index, interval, original, buttons };
      }
      drawSoon();
      host.log && host.log({ phase: 'locate-problem', row: index, col: selectedColumn,
        original: original ? [original.start, original.finish] : null, expanded: interval ? [from, to] : null });
    }
    function unknownProblems(row, issues) {
      const results = [], seen = new Set(), rangesByIssue = new Map();
      (row.unknownRanges || []).forEach((range) => {
        if (!rangesByIssue.has(range.issueId)) rangesByIssue.set(range.issueId, []);
        rangesByIssue.get(range.issueId).push(range);
      });
      const location = (range) => !range ? '整行' : '原列 ' + range.col
        + (range.end > range.col + 1 ? '～' + (range.end - 1) : range.end === range.col ? ' 的边沿' : '');
      function add(target, type, label, reason, scope) {
        const at = scope || location(target), key = JSON.stringify([target?.col, target?.end, type, label, reason]);
        if (seen.has(key)) return;
        seen.add(key);
        results.push({ col: target?.col ?? -1, target, type, unknown: true,
          preview: at + '：' + label, text: at + '：' + label + (reason ? '；' + reason : '') + '。' });
      }
      issues.forEach(({ entry, issueId }) => {
        if (entry.reason === '相对时延已确定，但缺少与共同起点的时间关系'
            && (!row.supported || row.unpositionedRanges?.length)) return;
        const ranges = rangesByIssue.get(issueId) || [];
        const gaps = entry.gaps.map((id) => model.gaps[id]).filter((gap) => gap.row === row.index && !gap.ignored);
        if (gaps.length) {
          gaps.forEach((gap) => {
            const range = ranges.find((range) => range.gap === gap.index);
            const target = gap.duration === undefined ? range : row.dataUnknownRanges.find((range) =>
              range.col <= gap.col && range.end > gap.col) || range;
            const reason = gap.seriesReason ? gap.seriesReason.split('；')[0] : '';
            const omissions = gap.omissions || [];
            const scope = omissions.length ? location(target) + '（| 在原列 ' + omissions.slice(0, 3).join('、')
              + (omissions.length > 3 ? ' 等 ' + omissions.length + ' 处' : '') + '）' : undefined;
            if (gap.duration === undefined) add(target, 'duration', gap.kind === 'stretch' ? '保持区间时长未定' : '省略时长未定',
              reason || '缺少可确定该段长度的连接时延或相邻行锚点', scope);
            else add(target, 'data', '数据内容未定', (gap.kind === 'stretch' ? '展开区间' : '| 省略部分')
              + '时长已确定为 ' + fmt(gap.duration) + ' cycle'
              + (reason ? '；' + reason : '，但无法唯一推断中间的数据'));
          });
        } else if (entry.edges.length) {
          entry.edges.forEach((id) => {
            const edge = model.edges[id], scope = '连接 ' + edge.number + ' ' + edge.from + '→' + edge.to;
            const reason = edge.invalid ? entry.reason : edge.timing.reason || entry.reason;
            const target = ranges.find((range) => [edge.fromNode, edge.toNode].some((node) =>
              node?.row === row.index && node.col >= range.col && node.col <= range.end));
            add(target, 'edge', edge.invalid ? '端点位置未定' : '时延标签无法识别',
              (edge.label ? '标签“' + edge.label + '”；' : '') + reason,
              scope + (target ? '（' + location(target) + '）' : ''));
          });
        } else if (ranges.length) {
          ranges.filter((range) => range.gap === undefined).forEach((range) =>
            add(range, 'location', '连接位置未定', entry.reason));
        } else {
          add(null, 'row', entry.reason, '');
        }
      });
      (row.unpositionedRanges || []).forEach((range) => {
        const previousGap = row.gaps.some((id) => {
          const gap = model.gaps[id];
          return !gap.ignored && gap.duration === undefined && gap.col < range.col;
        });
        add(range, 'position', '时刻未定', previousGap ? '前面的省略时长尚未确定，该区间不能定位到具体 cycle'
          : '缺少与共同起点的时间关系，不能定位到具体 cycle');
      });
      results.sort((a, b) => a.col - b.col || (a.target?.end || 0) - (b.target?.end || 0));
      results.forEach((item, index) => { item.text = '[未定 ' + (index + 1) + '] ' + item.text; });
      return results;
    }
    function conflictValueAt(row, cycle) {
      if (!row || !Number.isFinite(cycle)) return { text: '位置未定', data: false };
      let found = null;
      for (let index = firstRun(row, cycle); index < row.drawRuns.length; index++) {
        const run = runAt(row.drawRuns, index);
        if (run.start > cycle) break;
        if (cycle >= run.finish) continue;
        const state = run.state.toLowerCase();
        let text = run.value, data = state === 'bus';
        if (run.unresolvedData) text = '数据未定';
        else if (run.series) {
          const sample = Math.floor((cycle - run.start) / run.series.cellDuration);
          if (sample < 0 || sample >= run.series.count) continue;
          text = core.seriesSample(run.series, sample);
          data = true;
        } else if (state === 'p' || state === 'n') {
          const even = Math.floor((cycle - run.clockOrigin) / (row.period / 2)) % 2 === 0;
          text = (even === (state === 'p')) ? '1' : '0';
        } else if (state === 'x') text = '未知 x';
        else if (state === 'h') text = '1';
        else if (state === 'l') text = '0';
        text = text == null || text === '' ? '空文本' : String(text).replace(/\r?\n/g, '\\n');
        if (found && found.text !== text) return { text: '重叠未定', data: found.data || data };
        found = { text, data };
      }
      return found || { text: '无波形', data: false };
    }
    const skipOffscreenDetails = view.CSS?.supports('content-visibility', 'auto')
      && view.CSS.supports('contain-intrinsic-block-size', 'auto 1px');
    function detailBatch(tag, count) {
      const group = doc.createElement(tag);
      group.className = 'timing-detail-batch';
      group.style.setProperty('--entries', count);
      return group;
    }
    function detailParagraph(parent, text, type) {
      const p = doc.createElement('p');
      p.textContent = text;
      if (type) p.className = type;
      parent.appendChild(p);
      return p;
    }
    function stopDetailFrame() {
      if (detailFrame) view.cancelAnimationFrame(detailFrame);
      detailFrame = 0;
    }
    function selectRow(index, locate = false) {
      if (!model || !model.rows[index]) return;
      const row = model.rows[index], changed = selected !== index;
      if (changed || locate) { selectedColumn = -1; clearProblemFocus(); }
      // Moving a cursor within a row must not replace a live report. A new
      // analysis produces new row objects even when the index stays the same.
      if (detailRow !== row) {
        stopDetailFrame();
        detailRow = row;
        selected = index;
        renderRowReport(index, row, !changed && !!$('diagnostic-details')?.open);
        if (changed) $('detail').parentElement.scrollTop = 0;
        $('locate').disabled = false;
        for (const button of $('row-list').children) button.setAttribute('aria-pressed', String(Number(button.dataset.row) === index));
      }
      if (locate) {
        locateRow(index);
        $('position').textContent = '第' + (index + 1) + '行 ' + row.name + ' · ' + rowStatusName(row);
      }
      drawSoon();
    }
    function renderRowReport(index, row, keepDetailsOpen) {
      highlighted = new Set([index]); highlightedEdges = new Set();
      const relevant = model.issues.filter((item) => item.rows.includes(index));
      relevant.forEach((item) => { (item.relatedRows || item.rows).forEach((id) => highlighted.add(id)); item.edges.forEach((id) => highlightedEdges.add(id)); });
      $('detail-title').textContent = '第' + (index + 1) + '行 · ' + row.name;
      const detail = $('detail'); detail.replaceChildren();
      detailParagraph(detail, rowStatusName(row), row.status);
      if (row.status !== 'ok') {
        const shortNames = { 'previous-row': '上行', 'next-row': '下行', current: '已定时延', series: '等差' };
        const summaries = (row.unknownProblems || []).slice(), describedConflicts = new Set();
        const conflictsByNumber = new Map();
        for (const item of row.conflictRanges) if (!conflictsByNumber.has(item.number)) conflictsByNumber.set(item.number, item);
        if (summaries.length) detailParagraph(detail, '共 ' + summaries.length + ' 处未定，具体位置和原因如下：', 'unknown');
        row.comparisons.forEach((comparison) => {
          if (row.status === 'unknown') return;
          const upper = comparison.estimates.find((item) => item.kind === 'previous-row');
          const difference = comparison.differences.find((item) => item.a === upper?.label) || comparison.differences[0];
          const prefix = comparison.problemNumbers.map((number) => '[' + number + ']').join('');
          const location = (prefix ? prefix + ' ' : '') + '列' + comparison.col + (comparison.endCol === undefined ? '' : '至' + comparison.endCol);
          const target = conflictsByNumber.get(comparison.problemNumbers.find((number) => conflictsByNumber.has(number)))
            || row.dataUnknownRanges.find((item) => item.col <= comparison.col && item.end > comparison.col)
            || { col: comparison.col, end: comparison.endCol ?? comparison.col + 1, gapCol: comparison.col };
          const estimateText = (item, precise = false) => (item.kind === 'series' && item.side ? item.side === 'left' ? '左侧等差' : '右侧等差' : shortNames[item.kind])
            + (item.kind !== 'current' ? '候选' : '') + ' ' + (precise ? String(item.columns) : fmt(item.columns)) + ' 列';
          if (difference) {
            comparison.problemNumbers.forEach((number) => describedConflicts.add(number));
            const first = comparison.estimates.find((item) => item.label === difference.a);
            const second = comparison.estimates.find((item) => item.label === difference.b);
            const precise = first.columns !== second.columns && fmt(first.columns) === fmt(second.columns);
            summaries.push({ col: comparison.col, target, text: location + '：' + estimateText(first, precise)
              + '，' + estimateText(second, precise)
              + '，差 ' + fmt(difference.columns) + ' 列' + (comparison.period !== 1 ? '（' + fmt(difference.duration) + ' cycle）' : '') + '。' });
          } else {
            const gap = model.gaps[comparison.gap];
            const candidates = comparison.estimates.filter((item) => Number.isFinite(item.columns));
            const timing = candidates.find((item) => item.kind === 'previous-row') || candidates.find((item) => item.kind !== 'series');
            const data = candidates.find((item) => item.kind === 'series');
            const counts = [timing, data].filter(Boolean).map((item) => estimateText(item)).join('，');
            const sameLength = timing && data && Math.abs(timing.duration - data.duration) <= Math.max(1e-9, model.tolerance);
            const reason = gap.seriesSummary || gap.seriesReason || (gap.duration === undefined ? '缺少时延依据'
              : sameLength ? '列数一致，不是长度冲突' : '该区间时长已确定');
            if (gap.seriesSummary || gap.seriesReason) comparison.problemNumbers.forEach((number) => describedConflicts.add(number));
            summaries.push({ col: comparison.col, target, text: location + '：' + (counts ? counts + '；' : '') + reason + '。' });
          }
        });
        row.conflictRanges.forEach((range) => {
          const location = '[' + range.number + '] 列' + range.col + (range.end > range.col ? '至' + range.end : '');
          const described = describedConflicts.has(range.number);
          const causes = (range.issueIds || []).map((id) => model.issues[id])
            .filter((entry) => entry?.kind === 'conflict' && (!described || entry.timeComparison));
          if (described && !causes.length) return;
          if (!causes.length) summaries.push({ col: range.col, target: range,
            text: location + '：该位置不能同时满足已有的时间要求，请展开详情查看依据。' });
          causes.forEach((entry) => {
            const comparison = entry.timeComparison;
            let text = location + '：' + entry.reason;
            if (comparison) {
              const context = comparison.col === range.col ? '' : '（关联第' + (comparison.row + 1) + '行列' + comparison.col + '）';
              const precise = comparison.difference > 0 && new Set(comparison.sources.map((source) => fmt(source.time))).size === 1;
              const compareTime = Math.max(...comparison.sources.map((source) => source.time));
              const values = comparison.sources.map((source) => conflictValueAt(model.rows[source.row], compareTime));
              const showValues = values.some((value) => value.data);
              const valueText = (value) => '（' + fmt(compareTime) + ' cycle 处应为 ' + value.text + '）';
              const times = comparison.sources.map((source, index) => (source.direction === 'data-series'
                ? '第' + (source.row + 1) + '行等差推算为 ' : '按第' + (source.row + 1) + '行对齐为 ')
                + (precise ? String(source.time) : fmt(source.time)) + ' cycle' + (showValues ? valueText(values[index]) : ''));
              const [first, second] = comparison.sources;
              const sameRow = first.row === second.row && first.direction !== 'data-series' && second.direction !== 'data-series';
              const cause = sameRow ? '第' + (first.row + 1) + '行'
                + (Number.isInteger(first.col) ? '原列' + first.col + '锚点' : '已采用锚点') + '推算本列为 '
                + (precise ? String(first.time) : fmt(first.time)) + ' cycle，但该行原列' + second.col + '要求为 '
                + (precise ? String(second.time) : fmt(second.time)) + ' cycle' + (showValues ? valueText(values[0]) : '') : times.join('，');
              text = location + context + '时间不一致：' + cause + '，差 ' + fmt(comparison.difference) + ' cycle。';
            }
            summaries.push({ col: range.col, target: range, text });
          });
        });
        if (!summaries.length) {
          const causes = relevant.filter((entry) => entry.kind === 'conflict');
          if (causes.length) causes.forEach((entry) => summaries.push({ col: 0, target: null, text: entry.reason }));
          else summaries.push({ col: 0, target: null, text: '缺少可靠的时延或数据依据。' });
        }
        // Buttons need their real geometry for pointer and keyboard focus,
        // especially after the results pane moves below the plots on resize.
        summaries.sort((a, b) => a.col - b.col).forEach((item) => {
          if (item.unknown && !item.target) {
            detailParagraph(detail, item.text, 'timing-problem-note'); return;
          }
          const button = doc.createElement('button'); button.type = 'button'; button.className = 'timing-problem-link'; button.textContent = item.text;
          button.title = '定位此处波形'; button.setAttribute('aria-label', '定位：' + item.text);
          button.dataset.col = item.target?.col; button.dataset.end = item.target?.end;
          button.setAttribute('aria-current', 'false');
          button.onclick = () => locateProblem(index, item.target); detail.appendChild(button);
        });
      }
      // A long row can have tens of thousands of supporting paragraphs. Keep
      // the individual problem links usable without building the hidden report.
      const longReport = row.gaps.length + row.alignments.length + row.comparisons.length + row.reasons.length
        + (model.parameterConversions?.length || 0) + (row.parameterConversions?.length || 0) > 400;
      let detailTarget = detail, disclosure = null;
      if (row.status !== 'ok' || longReport) {
        disclosure = doc.createElement('details');
        const toggle = doc.createElement('summary');
        disclosure.id = 'timing-diagnostic-details'; disclosure.open = keepDetailsOpen;
        toggle.textContent = keepDetailsOpen ? '收起详情' : '展开详情';
        disclosure.addEventListener('toggle', () => {
          toggle.textContent = disclosure.open ? '收起详情' : '展开详情';
          if (disposed || !disclosure.isConnected || detailRow !== row) return;
          if (!disclosure.open) stopDetailFrame();
          else if (!detailFrame && !finished) renderChunk();
        });
        detailTarget = doc.createElement('div');
        disclosure.append(toggle, detailTarget); detail.appendChild(disclosure);
      }
      const fragment = doc.createDocumentFragment();
      const lines = writeRowDetails(index, row, relevant, fragment);
      let finished = false;
      function renderChunk() {
        detailFrame = 0;
        if (disposed || detailRow !== row || longReport && !disclosure.open) return;
        // Yield between groups of related paragraphs, retaining the iterator
        // while collapsed so reopening continues at exactly the next entry.
        const deadline = view.performance.now() + 4;
        // Without content-visibility the layout cost also grows with each
        // paragraph; use a smaller hard limit in those browsers.
        const grouped = longReport && skipOffscreenDetails;
        let rendered = 0;
        do {
          do {
            finished = lines.next().done;
          } while (!finished && (!longReport || fragment.childElementCount < 48));
          const count = fragment.childElementCount;
          if (!count) break;
          const target = grouped ? detailBatch('div', count) : detailTarget;
          target.appendChild(fragment);
          if (grouped) detailTarget.appendChild(target);
          rendered += count;
        } while (!finished && rendered < (grouped ? 1024 : 192) && view.performance.now() < deadline);
        if (finished) detailTarget.removeAttribute('aria-busy');
        else {
          detailTarget.setAttribute('aria-busy', 'true');
          detailFrame = view.requestAnimationFrame(renderChunk);
        }
      }
      if (!longReport || keepDetailsOpen) renderChunk();
    }
    function* writeRowDetails(index, row, relevant, detailTarget) {
      const paragraph = (text, type) => detailParagraph(detailTarget, text, type);
      if (row.status === 'conflict') {
        const references = Array.from(new Set(relevant.filter((item) => item.kind === 'conflict')
          .flatMap((item) => item.relatedRows || item.rows))).filter((id) => id !== index).sort((a, b) => a - b);
        paragraph('本次冲突标记在第' + (index + 1) + '行'
          + (references.length ? '；相关参考：' + references.map((id) => '第' + (id + 1) + '行').join('、') : '') + '。');
        const ranges = row.conflictRanges;
        const location = (range) => '[' + range.number + '] ' + (range.end > range.col
          ? '原列 ' + range.col + ' 至 ' + range.end + ' 的边界区间' : '原列 ' + range.col + ' 的边沿');
        if (!ranges.length) paragraph('冲突位置暂无法确定，请查看下方约束详情。');
        else if (ranges.length <= 100) paragraph('冲突位置：' + ranges.map(location).join('；') + '。');
        else {
          const positions = paragraph('冲突位置：');
          for (let i = 0; i < ranges.length; i += 48) {
            const part = ranges.slice(i, i + 48);
            const batch = detailBatch('span', part.length);
            batch.textContent = part.map(location).join('；') + (i + part.length < ranges.length ? '；' : '。');
            positions.appendChild(batch);
          }
        }
      }
      if (!row.reasons.length) paragraph(row.empty ? '空行，未发现连接时延冲突。'
        : row.terminalDisplay ? '有效区间的时延约束一致；图尾仅按预览范围展示，不反推唯一时延。'
        : row.unknownTailStart === 0 && !row.known ? '本行仅有未知波形，不以绘制长度判断时延。'
        : row.alignments.length ? '已有连接约束保持不变；先按明确的数据等差规律补全，再按上行、下行补充未定位置。'
        : '时间已确定；已提供的时延约束一致。没有连接约束的部分仅确定自身时间。');
      if (row.originAdjustment) paragraph('连接时延优先：本行默认起点 ' + fmt(row.originAdjustment.original)
        + ' cycle 调整为 ' + fmt(row.originAdjustment.start) + ' cycle（偏移 '
        + fmt(row.originAdjustment.offset) + ' cycle）。起始段按连接关系定位，不要求存在 |；各格仍保持 '
        + fmt(row.period) + ' cycle，后续省略区间仍单独推算。');
      if (row.unknownTailStart !== undefined) paragraph('原列 ' + row.unknownTailStart
        + ' 起为末尾未知段，长度未定，不按绘制列数约束相邻行；显式连接时延仍单独检查。'
        + (row.unknownTailDisplay ? '预览以未知波形补齐至最长波形的 ' + fmt(row.unknownTailDisplay.finish) + ' cycle，不参与时延推算。' : ''));
      if (row.terminalDisplay) paragraph('原列 ' + row.terminalDisplay.col
        + ' 起的末尾连续时钟、保持段或空白占位展示至最长波形的 ' + fmt(model.maximum)
        + ' cycle；保留波形类型和颜色，展示宽度及重复符号不作为其他行的实际时延锚点。');
      (row.referenceChecks || []).forEach((check) => {
        const label = check.direction === 'previous-row' ? '上一行' : '下一行';
        const status = { available: '可以确定', partial: '仅部分可确定', unavailable: '无法确定', 'not-needed': '无需参考' }[check.status];
        paragraph('根据' + label + (check.referenceRow === undefined ? '' : '（第' + (check.referenceRow + 1) + '行）')
          + '：' + status + '；' + check.reason + (check.used ? '；已采用此侧的可用时刻' : '') + '。');
      });
      const conversions = (model.parameterConversions || []).concat(row.parameterConversions || []);
      if (conversions.length) {
        const heading = doc.createElement('p'), title = doc.createElement('strong');
        title.textContent = '公式转换结果'; heading.appendChild(title); detailTarget.appendChild(heading);
        for (const conversion of conversions) {
          const path = conversion.path || [], dataField = path.indexOf('data');
          const label = path[0] === 'edge' ? '连接 ' + (model.edges[path[1]]?.number ?? Number(path[1]) + 1)
            : dataField >= 0 ? '数据标签' + (path[dataField + 1] === undefined ? '' : ' ' + (Number(path[dataField + 1]) + 1))
            : path[0] === 'signal' ? Number.isInteger(conversion.row) ? '本行 ' + path[path.length - 1] : '分组标签' : path.join('.');
          const errors = conversion.expressions.filter((entry) => entry.error).map((entry) => entry.error);
          paragraph(label + '：' + conversion.raw + ' → ' + (errors.length ? '转换失败：' + errors.join('；') : conversion.value), errors.length ? 'unknown' : '');
          yield;
        }
      }
      for (const comparison of row.comparisons) {
        const heading = doc.createElement('p'), title = doc.createElement('strong');
        const prefix = comparison.problemNumbers.map((number) => '[' + number + '] ').join('');
        title.textContent = prefix + '原列 ' + comparison.col + (comparison.endCol === undefined
          ? ' 的 |' + (comparison.blankCount ? '（含已有空白数据格）' : '（省略部分）')
          : ' 至 ' + comparison.endCol + '（整个展开区间）') + '：推算列数对比';
        heading.appendChild(title); detailTarget.appendChild(heading);
        paragraph('本行 1 列 = ' + fmt(comparison.period) + ' cycle'
          + (comparison.blankCount ? '；两端之间已有 ' + comparison.blankCount + ' 个空白数据格，共 ' + fmt(comparison.blankColumns)
            + ' 列，计入以下候选列数；不包含两端已知数据' : '') + '。');
        comparison.estimates.forEach((estimate) => {
          paragraph(estimate.label + '：' + (estimate.reason ? '无法推算；' + estimate.reason
            : '推算为 ' + fmt(estimate.columns) + ' 列（' + fmt(estimate.duration) + ' cycle）'
              + (estimate.count !== undefined ? '；其中 | 省略 ' + estimate.count + ' 项，每项 ' + fmt(estimate.cellDuration) + ' cycle' : ''))
            + (estimate.note ? '；' + estimate.note : '') + '。');
        });
        comparison.differences.forEach((difference) => paragraph(difference.a + ' 与 ' + difference.b + ' 相差 '
          + fmt(difference.columns) + ' 列（' + fmt(difference.duration) + ' cycle）。', row.status === 'conflict' ? 'conflict' : 'unknown'));
        yield;
      }
      for (const reason of row.reasons) { paragraph(reason); yield; }
      for (const alignment of row.alignments) {
        if (alignment.direction === 'data-series') {
          paragraph('第' + (alignment.row + 1) + '行第' + model.gaps[alignment.gap].col + '列按数据等差规律补全'
            + (alignment.row === row.index ? '，仅为预览推断，不修改原始数据。' : '，并经连接关系传递至本行。'));
          yield; continue;
        }
        paragraph('第' + (alignment.row + 1) + '行原列' + alignment.col
        + (alignment.finalDataCell ? '（数据段末列）' : '')
        + ' 按' + (alignment.direction === 'next-row' ? '下一行' : '上一行') + '（第' + (alignment.referenceRow + 1) + '行）展开后的同原列时刻对齐至 ' + fmt(alignment.time) + ' cycle'
        + (alignment.referenceExpanded ? '（同值展开区域）' : '')
        + (alignment.row === row.index ? '；连接时延优先。' : '，并经连接约束传递至本行。'));
        yield;
      }
      for (const id of row.gaps) {
        const gap = model.gaps[id];
        if (gap.ignored) { paragraph('第' + gap.col + '列 |：行尾省略，不影响后续波形或连接端点，无需推算时长。'); yield; continue; }
        paragraph('第' + gap.col + '列' + (gap.kind === 'stretch' ? '至' + gap.endCol + '列' + (gap.omissions.length
          ? (gap.holdStart !== undefined ? '保持与省略区域' : '延续与省略区域') + '（固定部分 ' + fmt(gap.minimum) + ' cycle，含 ' + gap.omissions.length + ' 个 |）'
          : '同值区域（原时长 ' + fmt(gap.minimum) + ' cycle）') : ' |')
          + '：' + (gap.duration === undefined ? '未定' : fmt(gap.duration) + ' cycle')
          + '；起点 ' + (gap.start === null ? '?' : fmt(gap.start)) + '，终点 ' + (gap.end === null ? '?' : fmt(gap.end))
          + (alignmentNames[gap.durationSource] ? '；来源：' + alignmentNames[gap.durationSource] : gap.durationSource === 'connection' ? '；来源：连接时延' : ''));
        if (gap.series) {
          const series = gap.series;
          if (series.evidence) paragraph('等差依据：' + series.evidence.map((item) => item.before + ' → ' + item.after
            + (item.distance > 1 ? '（跨 ' + item.distance + ' 项，含已确认的省略或空白数据格）' : '')).join('；') + '。');
          paragraph('数据 ' + series.before + ' → ' + series.after + '；公差 ' + series.step + '；| 省略部分 '
            + series.count + ' 项 × ' + fmt(series.cellDuration) + ' cycle/项 = ' + fmt(gap.duration) + ' cycle；补全 '
            + core.seriesSample(series, 0) + (series.count > 1 ? ' … ' + core.seriesSample(series, series.count - 1) : '') + '。');
          if (series.filledCount) paragraph('另补齐 ' + series.filledCount + ' 个已有空白数据格，保持原宽度；完整补全区间共 '
            + (series.count + series.filledCount) + ' 项、' + fmt(gap.duration + gap.seriesContext.blankColumns * row.period) + ' cycle。');
          if (gap.seriesConfirmation) paragraph(gap.seriesConfirmation + '。');
        }
        yield;
      }
      for (const edge of model.edges) {
        if (edge.fromNode?.row !== index && edge.toNode?.row !== index) continue;
        paragraph('连接 ' + edge.number + ' ' + edge.from + '→' + edge.to + '：' + (edge.label || '(无标签)')
          + (edge.actual === null ? '；位置未定' : '；计算差值 ' + fmt(edge.actual) + ' cycle')
          + (edge.timing.kind === 'ignored' ? '；不参与时延约束' : ''), edge.status);
        yield;
      }
    }
    function listRows() {
      $('row-list').replaceChildren();
      if (!model) return;
      const fragment = doc.createDocumentFragment();
      model.rows.forEach((row) => {
        if ($('errors-only').checked && row.status === 'ok') return;
        const button = doc.createElement('button'); button.type = 'button'; button.dataset.row = row.index;
        button.className = 'timing-row-result'; button.setAttribute('aria-pressed', String(row.index === selected));
        const name = doc.createElement('span'); name.textContent = (row.index + 1) + '. ' + row.name;
        if (row.unknownProblems?.length) {
          const summary = doc.createElement('small'); summary.className = 'timing-row-summary';
          const problems = row.unknownProblems;
          summary.textContent = problems.slice(0, 2).map((item) => item.preview).join('；')
            + (problems.length > 2 ? '；另 ' + (problems.length - 2) + ' 处' : '');
          name.appendChild(summary);
        }
        const state = doc.createElement('span'); state.textContent = rowStatusName(row); state.className = row.status;
        button.append(name, state); button.title = row.reasons.join('\n'); button.onclick = () => {
          selectRow(row.index, true);
          if (row.status !== 'ok') locateProblem(row.index, row.conflictRanges[0] || row.unknownProblems?.find((problem) => problem.target)?.target || null);
        };
        fragment.appendChild(button);
      });
      $('row-list').appendChild(fragment);
      if (!$('row-list').childElementCount) $('row-list').textContent = model.rows.length ? '没有异常行' : '没有信号行';
    }
    let originalDirty = false, expandedDirty = false;
    function drawSoon(pane) {
      if (disposed) return;
      if (pane !== 'expanded') originalDirty = true;
      if (pane !== 'original') expandedDirty = true;
      if (frame) return;
      frame = view.requestAnimationFrame(() => {
        frame = 0;
        // A newer scroll position can already be visible on the driver
        // before its scroll event has reached the other pane.
        const frameTop = (originalVisible ? scrollDriver : scroll).scrollTop;
        if (frameTop !== paintedTop) originalDirty = expandedDirty = true;
        if (originalDirty) { originalDirty = false; drawOriginal(frameTop); }
        if (expandedDirty) { expandedDirty = false; draw(frameTop); }
        paintedTop = frameTop;
      });
    }
    function paintRuns(row, x, from, to, left, right, mid, reference, context) {
      const runs = reference ? row.referenceRuns : row.drawRuns, scale = (right - left) / (to - from);
      const halfHeight = 12 + rowExtra(row.index) / 2;
      const ratio = Math.min(view.devicePixelRatio || 1, 2);
      const cycleWidth = scale * runs.period, threshold = (reference ? 1 : 3) / cycleWidth;
      if (runs.wave && !runs.signal && runs.widest < threshold)
        return paintBusOverview(busStrip, context, runs, x, from, to, mid, 2 * halfHeight, ratio, reference);
      let previousPixel = -Infinity;
      context.save();
      function paintBus(x1, x2, state, text, symbol) {
        const cap = Math.min(4, (x2 - x1) / 3);
        context.fillStyle = state === 'bus' || state === 'unresolved' ? dataColors[symbol] || dataColors['=']
          : reference ? '#eef1f5' : '#eceff2';
        context.beginPath(); context.moveTo(x1, mid); context.lineTo(x1 + cap, mid - halfHeight); context.lineTo(x2 - cap, mid - halfHeight);
        context.lineTo(x2, mid); context.lineTo(x2 - cap, mid + halfHeight); context.lineTo(x1 + cap, mid + halfHeight); context.closePath(); context.fill(); context.stroke();
        if (x2 - x1 > 16) {
          context.fillStyle = reference ? '#364152' : state === 'unresolved' ? '#8a5a08' : '#173426';
          const width = x2 - x1 - 10;
          context.save(); context.beginPath(); context.rect(x1 + 5, mid - halfHeight + 2, width, 2 * halfHeight - 4); context.clip();
          context.textAlign = 'center';
          const lines = String(text).split(/\r\n|\r|\n/);
          lines.forEach((line, index) => context.fillText(line, (x1 + x2) / 2,
            mid + 4 + (index - (lines.length - 1) / 2) * 16, width - 2));
          context.restore();
        }
      }
      let dashed = null;
      context.lineWidth = 1.5;
      for (let j = firstRun(row, from, reference); j < runs.length; j++) {
        const run = runAt(runs, j); if (run.start > to) break;
        if (runs.signal && threshold > 1) {
          const limit = paintSparseBand(context, runs, j, cycleWidth, x, from, to, mid, 2 * halfHeight, ratio, reference);
          if (limit > j) {
            j = limit - 1;
            continue;
          }
        }
        const x1 = Math.max(left, x(run.start)), x2 = Math.min(right, x(run.finish));
        if (x2 <= x1) continue;
        // Two sloping 1.5px outlines obscure the entire fill in a narrow
        // cell. Sample at device-pixel centers and keep just the bus rails.
        if (!reference && run.state === 'bus' && !run.unresolvedData && x2 - x1 < 3) {
          const begin = Math.round(x1 * ratio), finish = Math.round(x2 * ratio);
          if (begin === finish) {
            const next = firstRun(row, from + ((begin + 0.5) / ratio - left) / scale, false);
            if (next > j) j = next - 1;
            continue;
          }
          previousPixel = x2;
          const px = begin / ratio, span = (finish - begin) / ratio;
          context.fillStyle = dataColors[run.symbol] || dataColors['='];
          context.fillRect(px, mid - halfHeight, span, 2 * halfHeight);
          context.fillStyle = '#235681';
          context.fillRect(px, mid - halfHeight - 0.75, span, 1.5);
          context.fillRect(px, mid + halfHeight - 0.75, span, 1.5);
          continue;
        }
        if (x2 - x1 < 1 && x2 < previousPixel + 1) {
          const next = firstRun(row, from + (previousPixel + 1 - left) / scale, reference);
          if (next > j) { j = next - 1; continue; }
        }
        previousPixel = x2;
        const state = run.state.toLowerCase();
        const provisional = !!(run.unresolvedData || reference && run.provisional);
        if (dashed !== provisional) {
          dashed = provisional;
          context.strokeStyle = dashed ? '#8a5a08' : '#235681';
          context.setLineDash(dashed ? [4, 2] : []);
        }
        if (reference && run.gap && (!run.stretch || run.omission)) {
          context.fillStyle = '#8a5a08';
          context.fillText(run.provisional ? '| ?' : '|', (x1 + x2) / 2 - 2, mid + 4);
        } else if (run.series && !reference) {
          const series = run.series, cell = series.cellDuration;
          const first = Math.max(0, Math.floor((Math.max(from, run.start) - run.start) / cell));
          const last = Math.min(series.count, Math.ceil((Math.min(to, run.finish) - run.start) / cell));
          if (cell * scale < 12) {
            paintBus(x1, x2, 'bus', core.seriesSample(series, first) + ' … '
              + core.seriesSample(series, last - 1) + ' [' + (last - first) + ']', run.symbol);
          } else for (let sample = first; sample < last; sample++) {
            paintBus(Math.max(x1, x(run.start + sample * cell)), Math.min(x2, x(run.start + (sample + 1) * cell)),
              'bus', core.seriesSample(series, sample), run.symbol);
          }
        } else if (state === 'p' || state === 'n') {
          const half = row.period / 2, highFirst = state === 'p';
          if (half * scale < 2) { context.fillStyle = '#c1d4e4'; context.fillRect(x1, mid - 12, x2 - x1, 24); }
          else {
            context.beginPath();
            for (let k = Math.max(0, Math.floor((Math.max(from, run.start) - run.clockOrigin) / half)); run.clockOrigin + k * half < Math.min(to, run.finish); k++) {
              const tx1 = Math.max(x1, x(run.clockOrigin + k * half)), tx2 = Math.min(x2, x(run.clockOrigin + (k + 1) * half));
              const level = ((k % 2 === 0) === highFirst) ? mid - 12 : mid + 12;
              context.moveTo(tx1, level); context.lineTo(tx2, level);
              if (run.clockOrigin + (k + 1) * half <= run.finish) context.lineTo(tx2, 2 * mid - level);
            }
            context.stroke();
          }
        } else if (state === '0' || state === '1' || state === 'l' || state === 'h' || state === 'z') {
          const level = state === '1' || state === 'h' ? mid - 12 : state === 'z' ? mid : mid + 12;
          context.beginPath(); context.moveTo(x1, level); context.lineTo(x2, level);
          // Clipping a held level at the viewport edge is not a transition.
          const prior = j > 0 && run.start >= from ? runAt(runs, j - 1) : null;
          if (prior && !(reference && prior.gap && (!prior.stretch || prior.omission)) && Math.abs(prior.finish - run.start) < 1e-7 && prior.state !== run.state) {
            const old = prior.state.toLowerCase();
            if (['0', '1', 'l', 'h'].includes(old)) { context.moveTo(x1, ['1', 'h'].includes(old) ? mid - 12 : mid + 12); context.lineTo(x1, level); }
          }
          context.stroke();
        } else {
          paintBus(x1, x2, run.unresolvedData ? 'unresolved' : state, state === 'bus' ? run.value : 'x', run.symbol);
        }
      }
      context.restore();
    }
    function paintProblemRanges(ranges, x, left, right, top, height, reference, unknown, context) {
      context.save();
      const color = unknown ? '#8a5a08' : '#b62e3b';
      for (const range of ranges) {
        const a = reference ? range.referenceStart : range.start, b = reference ? range.referenceFinish : range.finish;
        if (a === null || b === null) continue;
        const low = Math.min(x(a), x(b)), high = Math.max(x(a), x(b));
        if (high < left || low > right) continue;
        const x1 = Math.max(left, low - (high === low ? 3 : 0)), x2 = Math.min(right, Math.max(low + 6, high));
        if (x2 <= x1) continue;
        context.fillStyle = unknown ? '#fff0c8' : '#ffdddd'; context.globalAlpha = 0.5;
        context.fillRect(x1, top + 4, x2 - x1, height - 8); context.globalAlpha = 1;
        context.strokeStyle = color; context.lineWidth = 2; context.setLineDash([5, 4]);
        context.strokeRect(x1, top + 4, x2 - x1, height - 8); context.setLineDash([]);
        const label = '[' + range.number + '] ' + (unknown ? '数据未定' : '冲突') + ' · 列' + range.col + (range.end > range.col ? '至' + range.end : '');
        if (context.measureText(label).width + 8 < x2 - x1) {
          context.fillStyle = color; context.fillText(label, x1 + 4, top + height - 9);
        } else {
          const badge = '[' + range.number + ']', badgeWidth = context.measureText(badge).width + 6;
          const badgeLeft = Math.max(left, Math.min(x1, right - badgeWidth));
          context.fillStyle = '#ffffff'; context.fillRect(badgeLeft, top + height - 22, badgeWidth, 16);
          context.fillStyle = color; context.fillText(badge, badgeLeft + 3, top + height - 9);
        }
      }
      context.restore();
    }
    function paintEdges(context, width, height, left, x, y, from, to, original) {
      context.save(); context.beginPath(); context.rect(left, ruler, width - left, height - ruler); context.clip();
      for (const edge of model.edges) {
        if (!edge.fromNode || !edge.toNode || edge.invalid) continue;
        const fromRow = model.originalRows?.[edge.fromNode.row], toRow = model.originalRows?.[edge.toNode.row];
        const a = original ? edge.fromNode.col * fromRow.period - fromRow.phase : edge.start;
        const b = original ? edge.toNode.col * toRow.period - toRow.phase : edge.end;
        if (a === null || b === null || Math.max(a, b) < from || Math.min(a, b) > to) continue;
        const x1 = x(a), x2 = x(b), y1 = y(edge.fromNode.row) + rowMiddle(edge.fromNode.row), y2 = y(edge.toNode.row) + rowMiddle(edge.toNode.row);
        if (Math.max(y1, y2) < ruler || Math.min(y1, y2) > height) continue;
        context.strokeStyle = original ? '#0041c4' : edge.status === 'conflict' ? '#bd303e' : edge.status === 'unknown' ? '#946316' : highlightedEdges.has(edge.index) ? '#135bc5' : '#667085';
        context.lineWidth = highlightedEdges.has(edge.index) ? 2.5 : 1;
        context.beginPath(); context.moveTo(x1, y1);
        if (edge.arrow.includes('~')) context.bezierCurveTo((x1 + x2) / 2, y1, (x1 + x2) / 2, y2, x2, y2);
        else if (edge.arrow.includes('|-')) { context.lineTo(x1, y2); context.lineTo(x2, y2); }
        else if (edge.arrow.includes('-|')) { context.lineTo(x2, y1); context.lineTo(x2, y2); }
        else context.lineTo(x2, y2);
        context.stroke();
        const arrow = (px, py, angle) => { context.beginPath(); context.moveTo(px - 7 * Math.cos(angle - 0.45), py - 7 * Math.sin(angle - 0.45)); context.lineTo(px, py); context.lineTo(px - 7 * Math.cos(angle + 0.45), py - 7 * Math.sin(angle + 0.45)); context.stroke(); };
        if (edge.arrow.includes('>')) arrow(x2, y2, Math.atan2(y2 - y1, x2 - x1));
        if (edge.arrow.includes('<')) arrow(x1, y1, Math.atan2(y1 - y2, x1 - x2));
        if (edge.label) {
          const offset = edge.option.labelOffset || {}, text = edge.label, textWidth = Math.min(width - left - 12, context.measureText(text).width);
          const lx = Math.max(left + 6, Math.min(width - textWidth - 6, (x1 + x2 - textWidth) / 2 + (Number(offset.x) || 0)));
          const ly = Math.max(ruler + 14, Math.min(height - 4, (y1 + y2) / 2 - 6 + (Number(offset.y) || 0)));
          context.fillStyle = '#ffffff'; context.fillRect(lx - 1, ly - 11, textWidth + 2, 14); context.fillStyle = context.strokeStyle;
          context.fillText(text, lx, ly, Math.max(1, textWidth));
        }
      }
      context.restore();
    }
    function drawTickLabels(ctx, x, from, to, step, width) {
      let right = -Infinity;
      for (let tick = Math.ceil(from / step) * step, count = 0; tick <= to && count++ < 100; tick += step) {
        const label = fmt(tick), size = ctx.measureText(label).width;
        const left = Math.min(x(tick) + 3, width - size - 4);
        if (left < right + 6) continue;
        ctx.fillText(label, left, 21);
        right = left + size;
      }
    }
    function drawOriginal(frameTop) {
      if (!originalVisible) return;
      const { width, height, left } = dimensions(originalScroll), context = originalContext;
      if (!width || !height) return;
      const ratio = Math.min(view.devicePixelRatio || 1, 2);
      if (originalCanvas.width !== Math.round(width * ratio) || originalCanvas.height !== Math.round(height * ratio)) {
        originalCanvas.width = Math.round(width * ratio); originalCanvas.height = Math.round(height * ratio);
        originalCanvas.style.width = width + 'px'; originalCanvas.style.height = height + 'px';
      }
      context.setTransform(ratio, 0, 0, ratio, 0, 0); context.clearRect(0, 0, width, height);
      context.fillStyle = '#ffffff'; context.fillRect(0, 0, width, height);
      if (!model?.originalRows) return;
      const x = time => left + (time - originalStart) * Math.max(1, width - left - 16) / (originalEnd - originalStart);
      const y = row => ruler + rowOffsets[row] - frameTop;
      const first = Math.max(0, rowAt(frameTop)), last = Math.min(model.rows.length, rowAt(frameTop + height - ruler) + 1);
      originalPainter?.beginFrame(originalCanvas, ratio, originalStart, originalEnd, first, last);
      context.font = '14.6667px Helvetica, Arial, sans-serif'; context.lineWidth = 1;
      const rawStep = (originalEnd - originalStart) / Math.max(2, (width - left) / 85);
      const power = Math.pow(10, Math.floor(Math.log10(rawStep))), step = [1, 2, 5, 10].find(n => n * power >= rawStep) * power;
      for (let tick = Math.ceil(originalStart / step) * step, count = 0; tick <= originalEnd && count++ < 100; tick += step) {
        const px = x(tick); context.strokeStyle = '#bbbbbb'; context.setLineDash([1, 3]); context.beginPath(); context.moveTo(px, ruler); context.lineTo(px, height); context.stroke();
      }
      context.setLineDash([]);
      for (let index = first; index < last; index++) {
        const row = model.originalRows[index], checked = model.rows[index], top = y(index), laneHeight = rowSize(index), mid = top + rowMiddle(index);
        if (highlighted.has(index)) { context.fillStyle = '#eaf3ff'; context.fillRect(0, top, width, laneHeight); }
        const clipTop = Math.max(ruler, top), clipHeight = Math.max(0, Math.min(top + laneHeight, height) - clipTop);
        context.save(); context.beginPath(); context.rect(left, clipTop, width - left, clipHeight); context.clip();
        if (originalPainter) originalPainter.paint(row, context, x, originalStart, originalEnd, mid, firstRun(row, originalStart, true), 20 + rowExtra(index));
        else paintRuns(row, x, originalStart, originalEnd, left, width - 16, mid, true, context);
        const map = ranges => ranges.map(range => originalInterval(index, range));
        paintProblemRanges(map(checked.dataUnknownRanges), x, left, width - 8, top, laneHeight, false, true, context);
        paintProblemRanges(map(checked.conflictRanges), x, left, width - 8, top, laneHeight, false, false, context);
        if (selected === index && selectedColumn >= 0) {
          const interval = originalInterval(index, { col: selectedColumn, end: selectedColumn + 1 });
          context.strokeStyle = '#135bc5'; context.lineWidth = 2;
          context.strokeRect(x(interval.start), top + 6, Math.max(2, x(interval.finish) - x(interval.start)), laneHeight - 12);
        }
        context.restore();
        context.save(); context.beginPath(); context.rect(0, clipTop, left - 1, clipHeight); context.clip();
        context.fillStyle = highlighted.has(index) ? '#eaf3ff' : '#ffffff'; context.fillRect(0, top, left - 1, laneHeight);
        context.fillStyle = '#0041c4'; context.textAlign = 'right'; context.fillText(row.name, left - 12, mid + 5); context.restore();
      }
      context.save(); context.beginPath(); context.rect(0, ruler, left - 1, height - ruler); context.clip();
      bands.original.endFrame();
      for (const group of originalPainter?.groups() || []) {
        const top = y(group.start) + rowMiddle(group.start) - rowExtra(group.start) / 2 - 17;
        const bottom = y(group.end - 1) + rowMiddle(group.end - 1) + rowExtra(group.end - 1) / 2 + 17, gx = 20 + group.depth * 18;
        if (bottom < ruler || top > height) continue;
        context.strokeStyle = '#000000'; context.lineWidth = 1; context.beginPath();
        context.moveTo(gx + 5, top); context.lineTo(gx, top); context.lineTo(gx, bottom); context.lineTo(gx + 5, bottom); context.stroke();
        context.save(); context.translate(gx - 5, (top + bottom) / 2); context.rotate(-Math.PI / 2);
        context.fillStyle = '#000000'; context.textAlign = 'center'; context.fillText(group.name, 0, 0); context.restore();
      }
      context.restore();
      paintEdges(context, width, height, left, x, y, originalStart, originalEnd, true);
      context.save(); context.beginPath(); context.rect(0, ruler, width, height - ruler); context.clip();
      for (let index = first; index < last; index++) if (highlighted.has(index)) {
        context.strokeStyle = '#135bc5'; context.lineWidth = index === selected ? 2.5 : 1; context.setLineDash(index === selected ? [] : [5, 4]);
        context.strokeRect(2, y(index) + 2, width - 4, rowSize(index) - 4);
      }
      context.setLineDash([]);
      if (focusedProblem) {
        const interval = focusedProblem.original;
        if (interval) {
          const x1 = Math.max(left + 1, x(interval.start) - 3), x2 = Math.min(width - 2, x(interval.finish) + 4);
          if (x2 >= x1) { context.strokeStyle = '#135bc5'; context.lineWidth = 2.5; context.strokeRect(x1, y(focusedProblem.row) + 2, Math.max(2, x2 - x1), rowSize(focusedProblem.row) - 4); }
        }
      }
      context.restore(); context.setLineDash([]);
      context.fillStyle = '#f0f3f7'; context.fillRect(0, 0, width, ruler); context.fillStyle = '#3f5063';
      drawTickLabels(context, x, originalStart, originalEnd, step, width);
    }
    function draw(frameTop) {
      const { width, height, left } = dimensions();
      if (!width || !height) return;
      const ratio = Math.min(view.devicePixelRatio || 1, 2);
      if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
        canvas.width = Math.round(width * ratio); canvas.height = Math.round(height * ratio);
        canvas.style.width = width + 'px'; canvas.style.height = height + 'px';
      }
      context.setTransform(ratio, 0, 0, ratio, 0, 0); context.clearRect(0, 0, width, height);
      context.fillStyle = '#ffffff'; context.fillRect(0, 0, width, height);
      if (!model) return;
      const scale = Math.max(1, width - left - 16) / (end - start), x = (t) => left + (t - start) * scale;
      const y = (row) => ruler + rowOffsets[row] - frameTop;
      const first = Math.max(0, rowAt(frameTop));
      const last = Math.min(model.rows.length, rowAt(frameTop + height - ruler) + 1);
      bands.expanded.beginFrame(canvas, ratio, start, end, first, last);
      context.font = '12px "Segoe UI", "Microsoft YaHei", sans-serif'; context.lineWidth = 1;
      const rawStep = (end - start) / Math.max(2, (width - left) / 85);
      const power = Math.pow(10, Math.floor(Math.log10(rawStep))), step = [1, 2, 5, 10].find((n) => n * power >= rawStep) * power;
      for (let tick = Math.ceil(start / step) * step, count = 0; tick <= end && count++ < 100; tick += step) {
        const px = x(tick); context.strokeStyle = '#e5e9ee'; context.beginPath(); context.moveTo(px, ruler); context.lineTo(px, height); context.stroke();
      }
      for (let i = first; i < last; i++) {
        const row = model.rows[i], top = y(i), laneHeight = rowSize(i), mid = top + rowMiddle(i);
        if (row.status === 'unknown' || highlighted.has(i)) {
          context.fillStyle = row.status === 'unknown' ? '#fff9e9' : '#eaf3ff';
          context.fillRect(0, top, width, laneHeight);
        }
        context.strokeStyle = '#e2e8ed'; context.beginPath(); context.moveTo(0, top + laneHeight); context.lineTo(width, top + laneHeight); context.stroke();
        const clipTop = Math.max(ruler, top), clipHeight = Math.max(0, Math.min(top + laneHeight, height) - clipTop);
        context.save(); context.beginPath(); context.rect(left, clipTop, width - left, clipHeight); context.clip();
        const runs = row.drawRuns;
        if (runs.length && runAt(runs, 0).start < end && row.drawEnds[row.drawEnds.length - 1] > start) {
          // A single clock run can draw hundreds of edges. Below four
          // pixels per cycle it is already represented by one filled box.
          const cycleWidth = row.period * scale;
          const dense = !rowExtra(i) && cycleWidth * (runs.widest || 1) < 16 && (runs.wave || runs.length >= 128 || cycleWidth >= 4
            && runs.some(run => /^[pn]$/i.test(run.state) && run.finish - run.start >= 128 * row.period));
          const render = (trace, y) => paintRuns(row, x, start, end, left, x(end), y, false, trace);
          if (!dense || !bands.expanded.paint(context, row, mid, render)) render(context, mid);
        }
        let inferredBorder = null;
        row.gaps.forEach((id, gapIndex) => {
          const gap = model.gaps[id];
          if (gap.ignored) {
            if (row.terminalDisplay?.gap !== id && gap.start !== null && gap.start >= start && gap.start <= end) {
              context.fillStyle = '#667085'; context.fillText('|', Math.min(width - 12, x(gap.start) + 2), mid + 4);
            }
            return;
          }
          if (gap.conflict || gap.seriesReason && gap.duration !== undefined) return;
          if (gap.duration !== undefined && gap.start !== null && gap.end !== null && gap.end > gap.start) {
            const completion = gap.completionRange;
            const x1 = Math.max(left, x(completion?.start ?? gap.start)), x2 = Math.min(width - 8, x(completion?.finish ?? gap.end));
            if (x2 > x1) {
              const inferred = !!alignmentNames[gap.durationSource];
              if (inferredBorder !== inferred) {
                inferredBorder = inferred;
                context.strokeStyle = inferred ? '#237963' : '#5277b4';
                context.lineWidth = 1; context.setLineDash([]);
              }
              context.strokeRect(x1, mid - 16, x2 - x1, 33);
              const available = x2 - x1 - 8;
              if (available <= 0) return;
              context.fillStyle = inferred ? '#21634f' : '#294c81';
              const prefix = gap.kind === 'stretch' ? /[pPnN]/.test(gap.state) ? '时钟展开 = ' : gap.holdStart !== undefined ? '保持展开 = ' : '同值展开 = ' : '| = ';
              const summary = completion ? '等差补全 ' + (gap.series.count + gap.series.filledCount) + ' 项' : prefix + fmt(gap.duration);
              let label = completion ? summary + ' · ' + fmt(completion.finish - completion.start) + ' cycle'
                : summary + (inferred ? ' · ' + alignmentNames[gap.durationSource] : '');
              if (label !== summary && context.measureText(label).width > available) label = summary;
              if (label === summary && context.measureText(summary).width > available) {
                label = completion ? '补全 ' + (gap.series.count + gap.series.filledCount) + ' 项' : '= ' + fmt(gap.duration);
                if (context.measureText(label).width > available) return;
              }
              context.fillText(label, x1 + 4, top + laneHeight - 9);
            }
          }
          if (gap.duration === undefined) {
            if (gap.start === null) return;
            let nextAnchor = gap.end !== null ? gap : null;
            for (let nextIndex = gapIndex + 1; !nextAnchor && nextIndex < row.gaps.length; nextIndex++) {
              const next = model.gaps[row.gaps[nextIndex]];
              if (next.end !== null) nextAnchor = next;
            }
            const finish = nextAnchor ? nextAnchor.end : null;
            if (gap.start > end || finish !== null && Math.max(gap.start, finish) < start) return;
            const px = x(gap.start), color = '#8a5a08';
            const far = finish === null ? width - 8 : x(finish);
            const boxLeft = Math.max(left, Math.min(px, far)), boxRight = Math.min(width - 8, Math.max(px + 5, far));
            context.fillStyle = '#ffefbc';
            context.globalAlpha = 0.65; context.fillRect(boxLeft, top + 4, boxRight - boxLeft, laneHeight - 8); context.globalAlpha = 1;
            inferredBorder = null;
            context.strokeStyle = color; context.lineWidth = 2; context.setLineDash([5, 4]);
            context.strokeRect(boxLeft, top + 4, boxRight - boxLeft, laneHeight - 8); context.setLineDash([]);
            context.fillStyle = color;
            context.fillText((gap.kind === 'stretch' ? gap.holdStart !== undefined ? '保持区域 ' : '同值区域 ' : '| ') + '? 时长分配未定 · 列' + gap.col
              + (nextAnchor && nextAnchor !== gap ? '至' + nextAnchor.col : '') + (finish === null ? ' · 后续位置未定' : ''), boxLeft + 4, top + laneHeight - 9);
          }
        });
        paintProblemRanges(row.dataUnknownRanges, x, left, width - 8, top, laneHeight, false, true, context);
        paintProblemRanges(row.conflictRanges, x, left, width - 8, top, laneHeight, false, false, context);
        if (row.status === 'unknown' && row.hasUnpositionedContent && !row.drawRuns.length) {
          context.strokeStyle = '#a97923'; context.lineWidth = 1;
          context.setLineDash([5, 4]);
          context.strokeRect(left + 1, top + 1, width - left - 3, laneHeight - 2); context.setLineDash([]);
          if (row.hasUnpositionedContent && !row.gaps.some((id) => !model.gaps[id].ignored && (model.gaps[id].start !== null || model.gaps[id].end !== null))) {
            context.fillStyle = '#8a5a08'; context.fillText('时间位置未定', left + 8, mid + 4);
          }
        }
        context.restore();
        context.save(); context.beginPath(); context.rect(0, clipTop, left - 1, clipHeight); context.clip();
        context.fillStyle = row.status === 'unknown' ? '#fff0c8' : highlighted.has(i) ? '#eaf3ff' : '#f4f6f8'; context.fillRect(0, top, left - 1, laneHeight);
        const nameTop = top + rowExtra(i) / 2, compact = laneHeight - rowExtra(i) === 44;
        context.fillStyle = '#1b2732'; context.fillText((i + 1) + '. ' + row.name, 10, nameTop + (compact ? 17 : 23));
        context.fillStyle = row.status === 'conflict' ? '#b62e3b' : row.status === 'unknown' ? '#8a5a08' : '#21633d';
        context.fillText(rowStatusName(row), 10, nameTop + (compact ? 34 : 43)); context.restore();
      }
      bands.expanded.endFrame();
      paintEdges(context, width, height, left, x, y, start, end, false);
      context.fillStyle = '#f0f3f7'; context.fillRect(0, 0, width, ruler); context.fillStyle = '#3f5063'; context.textAlign = 'left';
      drawTickLabels(context, x, start, end, step, width);
      [['a', a, '#b75514'], ['b', b, '#6744ad']].forEach(([key, value, color]) => {
        const px = x(value); if (px < left || px > width - 8) return;
        context.strokeStyle = color; context.lineWidth = active === key ? 2 : 1; context.setLineDash([5, 3]);
        context.save(); context.beginPath(); context.rect(left, ruler, width - left, height - ruler); context.clip();
        context.beginPath();
        for (let i = first; i < last; i++) { context.moveTo(px, Math.max(ruler, y(i))); context.lineTo(px, Math.min(height, y(i) + rowSize(i))); }
        context.stroke(); context.restore(); context.setLineDash([]);
        context.fillStyle = color; context.fillRect(px - 9, 0, 18, 15); context.fillStyle = '#ffffff'; context.fillText(key.toUpperCase(), px - 4, 12);
      });
      // Draw selection last so warning fills and connections cannot hide it.
      context.save(); context.beginPath(); context.rect(0, ruler, width, height - ruler); context.clip();
      for (let i = first; i < last; i++) {
        if (!highlighted.has(i)) continue;
        context.strokeStyle = '#135bc5'; context.lineWidth = i === selected ? 2.5 : 1;
        context.setLineDash(i === selected ? [] : [5, 4]);
        context.strokeRect(2, y(i) + 2, width - 4, rowOffsets[i + 1] - rowOffsets[i] - 4);
      }
      if (focusedProblem && focusedProblem.row >= first && focusedProblem.row < last) {
        const row = model.rows[focusedProblem.row], interval = focusedProblem.interval;
        if (interval) {
          const a = interval.start, b = interval.finish;
          if (Number.isFinite(a) && Number.isFinite(b) && Math.max(a, b) >= start && Math.min(a, b) <= end) {
            const x1 = Math.max(left + 1, x(Math.min(a, b)) - 3), x2 = Math.min(width - 2, x(Math.max(a, b)) + 4);
            context.strokeStyle = '#135bc5'; context.lineWidth = 2.5; context.setLineDash([]);
            context.strokeRect(x1, y(row.index) + 2, Math.max(2, x2 - x1), rowSize(row.index) - 4);
          }
        }
      }
      context.restore();
    }
    function receive(result, signals, sparseGrids) {
      const firstResult = !model;
      const fitExpanded = firstResult || end - start >= fullSpan() * (1 - 1e-10);
      const fitSource = firstResult || originalEnd - originalStart >= originalSpan() * (1 - 1e-10);
      model = result;
      stopDetailFrame();
      detailRow = null;
      focusedProblem = null;
      bands.expanded.clear();
      const grids = new Map();
      function gridFor(wave) {
        if (!grids.has(wave)) grids.set(wave, indexBus(wave.replace(/\|/g, '.')));
        return grids.get(wave);
      }
      for (const row of model.rows) {
        const signal = signals[row.index], original = model.originalRows[row.index];
        const packed = sparseGrids.get(signal);
        if (packed) {
          original.referenceRuns = busGrid(original.referenceRuns, original.period, packed.grid, packed.values);
          row.drawRuns = busGrid(row.drawRuns, row.period, packed.grid, packed.values, row.unknownTailDisplay);
          continue;
        }
        if (!row.denseBus) {
          for (const runs of [row.drawRuns, original.referenceRuns]) {
            if (runs.cells) { runs.sourceWave = signal.wave; runs.data = signal.data; }
          }
          // The upper pane always uses the original column clock. Sample
          // the held colors there without simplifying any solved intervals.
          if (original.referenceRuns.cells && /^[2-9=][2-9=. |]*$/.test(signal.wave)) {
            original.referenceRuns.overview = { ...gridFor(signal.wave), start: -original.phase, period: original.period };
          }
          continue;
        }
        const data = Array.isArray(signal.data) ? signal.data : String(signal.data || '').trim().split(/\s+/).filter(Boolean);
        const grid = gridFor(signal.wave);
        original.referenceRuns = busGrid(original.referenceRuns, original.period, grid, data);
        row.drawRuns = busGrid(row.drawRuns, row.period, grid, data);
      }
      originalPainter?.configure(source, model.originalRows || [], model.rows);
      const unknownByRow = model.rows.map(() => []);
      model.issues.forEach((entry, issueId) => {
        if (entry.kind === 'unknown') entry.rows.forEach((index) => unknownByRow[index].push({ entry, issueId }));
      });
      model.rows.forEach((row) => {
        row.unknownProblems = unknownProblems(row, unknownByRow[row.index]);
      });
      layoutRows();
      if (!model.rows[selected] || selectedColumn >= model.rows[selected].sourceLength) selectedColumn = -1;
      const counts = { ok: 0, unknown: 0, conflict: 0 }; model.rows.forEach((row) => counts[row.status]++);
      const alignedCount = model.rows.filter((row) => row.alignments.some((entry) => entry.direction !== 'data-series')).length;
      const seriesCount = model.rows.filter((row) => row.gaps.some((id) => model.gaps[id].series)).length;
      const orphan = model.issues.filter((item) => !item.rows.length).map((item) => item.reason);
      const unknownCount = model.rows.reduce((count, row) => count + row.unknownProblems.length, 0);
      message('已确定 ' + counts.ok + ' 行 · 时延冲突 ' + counts.conflict + ' 行 · 无法判断 ' + counts.unknown + ' 行'
        + (unknownCount ? '（共 ' + unknownCount + ' 处未定，点击左侧行查看位置）' : '')
        + (alignedCount ? ' · 相邻行对齐 ' + alignedCount + ' 行' : '')
        + (seriesCount ? ' · 等差补全 ' + seriesCount + ' 行' : '')
        + (orphan.length ? ' · ' + orphan.join('；') : '') + (counts.conflict ? ' · 冲突部分仅供定位，不能作为对齐结论' : ''), false);
      listRows();
      if (selected >= model.rows.length) selected = -1;
      if (selected >= 0) selectRow(selected);
      else if (model.rows.length) selectRow(model.rows.findIndex((row) => row.status !== 'ok') >= 0 ? model.rows.findIndex((row) => row.status !== 'ok') : 0, firstResult);
      else {
        highlighted.clear(); highlightedEdges.clear();
        $('detail-title').textContent = '检查详情'; $('detail').textContent = '没有可检查的信号';
        $('position').textContent = '列号从 0 开始 · 展开预览只读'; $('locate').disabled = true;
      }
      if (firstResult) { a = model.minimum; b = model.minimum; }
      if (fitExpanded) fit();
      if (fitSource) fitOriginal();
      refreshControls(); drawSoon();
      host.log && host.log({ phase: 'checked', rows: model.rows.length, gaps: model.gaps.length, counts, alignedRows: alignedCount,
        originalExtent: [originalMinimum, originalMaximum], expandedExtent: [displayMinimum, displayMaximum], originalVisible, splitRatio,
        elapsedMs: Math.round(performance.now() - requestTime) });
    }
    function stopCheck() {
      if (worker) {
        worker.onmessage = worker.onerror = null;
        worker.terminate();
        worker = null;
      }
      // WebKit can still be loading the script after the Worker constructor returns.
      if (workerUrl) URL.revokeObjectURL(workerUrl);
      workerUrl = '';
    }
    async function refresh() {
      if (disposed || reading || view.closed) return;
      reading = true;
      try {
        const snapshot = await host.read();
        if (disposed || view.closed || snapshot.source === source) return;
        source = snapshot.source;
        $('title').textContent = snapshot.title; doc.title = snapshot.title + ' · 时延检查';
        const config = source.timingCheck || {}, nextKey = JSON.stringify(config);
        if (nextKey !== configKey) {
          configKey = nextKey; $('period').value = config.cycleTimeNs || ''; $('tolerance').value = config.tolerance ?? 1e-7;
          $('fill').value = config.gapContent === 'unknown' ? 'unknown' : 'hold';
        }
        stopCheck();
        const current = ++version; requestTime = performance.now();
        message(model ? '正在重新检查，当前为上次结果...' : '正在计算连接时延...');
        const signals = [], sparseGrids = new Map();
        const script = 'const engine=(' + global.createVisualWaveDromTimingEngine.toString() + `)();
          onmessage = ({ data }) => {
            try {
              const buffers = [];
              const result = engine.analyze(data.source, data.edgeTimings, data.parameterConversions,
                { original: true, compact: true, buffers });
              postMessage({ result }, buffers);
            } catch (error) { postMessage({ error: error.message }); }
          };`;
        workerUrl = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
        worker = new Worker(workerUrl);
        worker.onmessage = (event) => {
          if (disposed || current !== version) return;
          stopCheck();
          if (event.data.error) { message('检查失败：' + event.data.error + (model ? '（画面保留上次结果）' : ''), true); host.log && host.log({ phase: 'error', message: event.data.error }); }
          else receive(event.data.result, signals, sparseGrids);
        };
        worker.onerror = (event) => {
          if (disposed || current !== version) return;
          stopCheck();
          message('后台检查失败：' + (event.message || '无法加载或运行检查脚本，请重新打开时延检查'), true);
        };
        const { signal, timingCheck, edge, edgeOptions } = source;
        worker.postMessage({ source: { signal: timingRows(signal, signals, edge, sparseGrids), timingCheck, edge, edgeOptions },
          edgeTimings: snapshot.edgeTimings, parameterConversions: snapshot.parameterConversions });
      } catch (error) {
        if (disposed || view.closed) return;
        version++; stopCheck(); source = null;
        message('无法检查：' + error.message + (model ? '（画面保留上次结果）' : ''), true);
      } finally { reading = false; }
    }
    function dispose() {
      if (disposed) return;
      disposed = true; clearInterval(timer); stopCheck(); if (frame) view.cancelAnimationFrame(frame);
      stopDetailFrame();
      detailRow = null;
      timer = frame = 0; version++;
      observer.disconnect();
      if (resizeFrame) view.cancelAnimationFrame(resizeFrame);
      if (sessions.get(host.id) === view) sessions.delete(host.id);
      endPan();
      view.removeEventListener('blur', endPan);
      view.removeEventListener('resize', endPan);
      source = model = null; drag = splitDrag = focusedProblem = null;
      expectedScroll.clear(); highlighted.clear(); highlightedEdges.clear();
      canvas.width = canvas.height = 0;
      originalCanvas.width = originalCanvas.height = 0;
      busStrip.canvas.width = 0;
      busStrip.paint = busStrip.image = null;
      bands.expanded.clear();
      originalPainter?.dispose();
      if (typeof host.dispose === 'function') host.dispose();
      host.log && host.log({ phase: 'disposed', activeSessions: sessions.size });
    }
    $('close').onclick = () => view.close();
    $('config').onsubmit = async (event) => {
      event.preventDefault();
      const periodText = $('period').value, period = Number(periodText), tolerance = Number($('tolerance').value);
      if (periodText && (!(period > 0) || !Number.isFinite(period)) || !Number.isFinite(tolerance) || tolerance < 0) {
        $('config-status').textContent = '周期必须为正数，容差必须为非负数'; return;
      }
      const config = { tolerance, gapContent: $('fill').value };
      if (periodText) config.cycleTimeNs = period;
      $('apply').disabled = true;
      try { await host.apply(config); $('config-status').textContent = '已应用；正式保存请使用保存波形库'; await refresh(); }
      catch (error) { $('config-status').textContent = error.message; }
      finally { $('apply').disabled = false; }
    };
    $('errors-only').onchange = listRows;
    $('locate').innerHTML = icon('locate') + '<span>定位原图</span>'; $('locate').disabled = true;
    $('locate').onclick = () => { if (selected >= 0) Promise.resolve(host.locate(selected, selectedColumn >= 0 ? [selectedColumn] : model.rows[selected].gaps.map((id) => model.gaps[id].col))).catch((error) => message(error.message, true)); };
    $('fit').onclick = fit;
    $('original-fit').onclick = fitOriginal;
    $('hide-original').onclick = () => showOriginal(false);
    $('show-original').onclick = () => showOriginal(true);
    function zoom(factor) {
      if (!model || factor > 1 && end - start >= fullSpan() * (1 - 1e-10)) return;
      const pivot = active === 'a' ? a : b, center = pivot >= start && pivot <= end ? pivot : (start + end) / 2;
      range(center - (center - start) * factor, center + (end - center) * factor);
    }
    $('zoom-in').onclick = () => zoom(0.5); $('zoom-out').onclick = () => zoom(2);
    $('start').onchange = $('end').onchange = () => { range(Number($('start').value), Number($('end').value)); refreshControls(); };
    function zoomOriginal(factor, clientX) {
      if (!model) return;
      const bounds = originalScroll.getBoundingClientRect(), { width, left } = dimensions(originalScroll);
      const fraction = Number.isFinite(clientX) ? Math.max(0, Math.min(1, (clientX - bounds.left - left) / Math.max(1, width - left - 16))) : 0.5;
      const center = originalStart + (originalEnd - originalStart) * fraction;
      originalRange(center - (center - originalStart) * factor, center + (originalEnd - center) * factor);
    }
    $('original-zoom-in').onclick = () => zoomOriginal(0.5); $('original-zoom-out').onclick = () => zoomOriginal(2);
    $('original-start').onchange = $('original-end').onchange = () => {
      originalRange(Number($('original-start').value), Number($('original-end').value)); refreshOriginalControls();
    };
    const splitter = $('splitter');
    function moveSplit(event) {
      if (splitDrag !== event.pointerId) return;
      const bounds = $('plots').getBoundingClientRect();
      updateSplit((event.clientY - bounds.top - 4) / Math.max(1, bounds.height - 8));
    }
    function endSplit(event) {
      if (splitDrag !== event.pointerId) return;
      splitDrag = null; doc.body.classList.remove('resizing-panes');
      host.log && host.log({ phase: 'split-layout', originalVisible, splitRatio });
    }
    splitter.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      event.preventDefault(); splitDrag = event.pointerId; splitter.focus({ preventScroll: true });
      splitter.setPointerCapture(event.pointerId); doc.body.classList.add('resizing-panes'); moveSplit(event);
    });
    splitter.addEventListener('pointermove', moveSplit);
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) splitter.addEventListener(type, endSplit);
    splitter.addEventListener('keydown', event => {
      if (!['ArrowUp', 'ArrowDown', 'Home'].includes(event.key)) return;
      event.preventDefault(); updateSplit(event.key === 'Home' ? 0.5 : splitRatio + (event.key === 'ArrowUp' ? -0.05 : 0.05));
    });
    function movePan(event) {
      if (!panDrag || panDrag.pointerId !== event.pointerId || !model) return;
      const next = panDrag.start + (event.clientX - panDrag.x) * panDrag.scale;
      (panDrag.original ? originalRange : range)(next, next + panDrag.visible, true);
    }
    function endPan(event) {
      if (!panDrag || (event?.pointerId != null && event.pointerId !== panDrag.pointerId)) return;
      const { pan, pointerId } = panDrag;
      panDrag = null;
      pan.classList.remove('dragging');
      if (pan.hasPointerCapture(pointerId)) pan.releasePointerCapture(pointerId);
    }
    view.addEventListener('blur', endPan);
    view.addEventListener('resize', endPan);
    for (const original of [false, true]) {
      const pan = $(original ? 'original-pan' : 'pan'), thumb = $(original ? 'original-pan-thumb' : 'pan-thumb');
      pan.addEventListener('pointerdown', (event) => {
        if (event.button !== 0 || event.isPrimary === false || panDrag || !model || thumb.getAttribute('aria-disabled') === 'true') return;
        const rect = pan.getBoundingClientRect(), width = thumb.getBoundingClientRect().width;
        if (rect.width <= width) return;
        event.preventDefault();
        const from = original ? originalStart : start, visible = (original ? originalEnd : end) - from;
        const scale = ((original ? originalSpan() : fullSpan()) - visible) / (rect.width - width);
        const anchor = event.target === thumb ? from
          : (original ? originalMinimum : displayMinimum) + (event.clientX - rect.left - width / 2) * scale;
        thumb.focus({ preventScroll: true });
        pan.setPointerCapture(event.pointerId); pan.classList.add('dragging');
        panDrag = { pan, pointerId: event.pointerId, original, start: anchor, x: event.clientX, visible, scale };
        if (event.target !== thumb) movePan(event);
      });
      pan.addEventListener('pointermove', movePan);
      ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((type) => pan.addEventListener(type, endPan));
      thumb.addEventListener('keydown', (event) => {
        if (!model || thumb.getAttribute('aria-disabled') === 'true') return;
        const from = original ? originalStart : start, to = original ? originalEnd : end, visible = to - from;
        const minimum = original ? originalMinimum : displayMinimum, total = original ? originalSpan() : fullSpan();
        const positions = { ArrowLeft: from - visible / 20, ArrowRight: from + visible / 20,
          PageUp: from - visible, PageDown: from + visible, Home: minimum, End: minimum + total - visible };
        if (!Object.prototype.hasOwnProperty.call(positions, event.key)) return;
        event.preventDefault(); event.stopPropagation(); (original ? originalRange : range)(positions[event.key], positions[event.key] + visible);
      });
    }
    ['a', 'b'].forEach((key) => {
      $('pick-' + key).onclick = () => { active = key; refreshControls(); drawSoon('expanded'); };
      $(key).onchange = () => { const value = Number($(key).value); if (!Number.isFinite(value)) return; if (key === 'a') a = value; else b = value; refreshControls(); drawSoon('expanded'); };
    });
    function pointer(event, choose) {
      if (!model) return;
      const bounds = scroll.getBoundingClientRect(), { width, left } = dimensions(), px = event.clientX - bounds.left, py = event.clientY - bounds.top;
      const rowIndex = rowAt(py - ruler + scroll.scrollTop), row = model.rows[rowIndex];
      if (choose && row && py >= ruler) selectRow(rowIndex);
      if (selectedColumn >= 0) { selectedColumn = -1; drawSoon('original'); }
      if (px < left || px > width - 8) return;
      let value = start + (px - left) / Math.max(1, width - left - 16) * (end - start);
      const radius = 8 / Math.max(1, width - left - 16) * (end - start);
      let nearest = value, distance = radius;
      if (row) {
        for (let i = firstRun(row, value - radius); i < row.drawRuns.length; i++) {
          const run = runAt(row.drawRuns, i);
          if (run.start > value + radius) break;
          const candidates = [run.start, run.finish];
          if (/[pn]/i.test(run.state)) candidates.push(run.clockOrigin + Math.round((value - run.clockOrigin) / (row.period / 2)) * row.period / 2);
          if (run.series) candidates.push(Math.max(run.start, Math.min(run.finish, run.start + Math.round((value - run.start) / run.series.cellDuration) * run.series.cellDuration)));
          for (const candidate of candidates) if (Math.abs(candidate - value) < distance) { nearest = candidate; distance = Math.abs(candidate - value); }
        }
      }
      value = distance < radius ? nearest : Math.round(value * 2) / 2;
      if (active === 'a') a = value; else b = value;
      $('position').textContent = (row ? '第' + (rowIndex + 1) + '行 ' + row.name + ' · ' : '') + fmt(value) + ' cycle · 展开预览只读';
      refreshControls(); drawSoon('expanded');
    }
    scroll.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || !model) return;
      const bounds = scroll.getBoundingClientRect(), { left, width } = dimensions();
      if (event.clientY - bounds.top < ruler) {
        const value = start + (event.clientX - bounds.left - left) / Math.max(1, width - left - 16) * (end - start);
        active = Math.abs(value - a) <= Math.abs(value - b) ? 'a' : 'b';
      }
      drag = event.pointerId; scroll.setPointerCapture(event.pointerId); pointer(event, true);
    });
    scroll.addEventListener('pointermove', (event) => { if (drag === event.pointerId) pointer(event, false); });
    scroll.addEventListener('pointerup', () => { drag = null; }); scroll.addEventListener('pointercancel', () => { drag = null; });
    for (const surface of [scroll, originalScroll]) surface.addEventListener('scroll', () => {
      const expected = expectedScroll.get(surface); expectedScroll.delete(surface);
      if (expected !== undefined && Math.abs(expected - surface.scrollTop) <= 0.5) return;
      syncVerticalScroll(surface, surface === scroll ? originalScroll : scroll);
      drawSoon();
    }, { passive: true });
    originalScroll.addEventListener('pointerdown', event => {
      if (event.button !== 0 || !model) return;
      const bounds = originalScroll.getBoundingClientRect(), { width, left } = dimensions(originalScroll);
      const index = rowAt(event.clientY - bounds.top - ruler + originalScroll.scrollTop), row = model.originalRows?.[index];
      if (!row || event.clientY - bounds.top < ruler) return;
      selectRow(index); clearProblemFocus();
      const px = event.clientX - bounds.left;
      if (px >= left && px <= width - 16) {
        const cycle = originalStart + (px - left) / Math.max(1, width - left - 16) * (originalEnd - originalStart);
        selectedColumn = Math.max(0, Math.min(Math.max(0, row.length - 1), Math.floor((cycle + row.phase) / row.period)));
        $('position').textContent = '第' + (index + 1) + '行 ' + row.name + ' · 原列 ' + selectedColumn + ' · ' + fmt(selectedColumn * row.period - row.phase) + ' cycle';
      }
      drawSoon();
    });
    function zoomByWheel(event, apply) {
      event.preventDefault();
      const mode = event.deltaMode;
      if (!event.deltaY) return;
      const steps = mode === 0 ? Math.max(-1, Math.min(1, event.deltaY / 100)) : Math.sign(event.deltaY);
      apply(Math.pow(1.2, steps), event.clientX);
    }
    function panByWheel(event, surface, from, to, apply) {
      const mode = event.deltaMode;
      const horizontal = Math.abs(event.deltaX) > Math.abs(event.deltaY);
      if (!horizontal && !event.shiftKey) return;
      event.preventDefault();
      const width = Math.max(1, surface.clientWidth);
      const unit = mode === 1 ? 16 : mode === 2 ? width : 1;
      const delta = (horizontal ? event.deltaX : event.deltaY) * unit / width * (to - from);
      apply(from + delta, to + delta);
    }
    canvas.parentElement.addEventListener('wheel', (event) => {
      if (event.ctrlKey) zoomByWheel(event, zoom);
      else panByWheel(event, scroll, start, end, range);
    }, { passive: false });
    $('original-pane').addEventListener('wheel', event => {
      if (!event.ctrlKey) return;
      event.stopPropagation();
      zoomByWheel(event, zoomOriginal);
    }, { passive: false, capture: true });
    originalCanvas.parentElement.addEventListener('wheel', event => {
      if (!event.ctrlKey) panByWheel(event, originalScroll, originalStart, originalEnd, originalRange);
    }, { passive: false });
    doc.addEventListener('keydown', (event) => { if (event.key === 'Escape') { highlighted.clear(); highlightedEdges.clear(); drawSoon(); } });
    let resizeFrame = 0;
    const observer = new view.ResizeObserver(() => {
      if (resizeFrame || disposed) return;
      resizeFrame = view.requestAnimationFrame(() => {
        resizeFrame = 0;
        updateSplit();
      });
    });
    observer.observe(scroll); observer.observe(originalScroll);
    for (const bar of doc.querySelectorAll('.timing-pane .timing-toolbar')) observer.observe(bar);
    view.addEventListener('pagehide', dispose, { once: true });
    timer = setInterval(() => { if (view.closed) dispose(); else void refresh(); }, 600);
    void refresh();
    return view;
  }
  global.VisualWaveDromTiming = { open, diagnostics: () => ({ activeSessions: sessions.size }) };
})(window);
