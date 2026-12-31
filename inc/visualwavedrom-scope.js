(function (global) {
  'use strict';

  const WORKER_URL = 'inc/visualwavedrom-scope-worker.js?v=scroll-readout-v2';
  const FormulaEngine = global.VisualWaveDromFormula || null;
  const DEFAULT_ROW_HEIGHT = 42;
  const DEFAULT_MULTI_WAVE_ROW_HEIGHT = 68;
  const COLLAPSED_ROW_HEIGHT = 18;
  const MIN_ANALOG_ROW_HEIGHT = 28;
  const MAX_ANALOG_ROW_HEIGHT = 480;
  const FULL_RESOLUTION_TARGET_LIMIT = 2000;
  const LARGE_WAVE_TARGET_POINTS = 1000;
  const AUTO_SIMPLIFY_COLUMN_LIMIT = FULL_RESOLUTION_TARGET_LIMIT;
  const AXIS_HEIGHT = 38;
  const OVERVIEW_HEIGHT = 76;
  const MAX_HISTORY = 100;
  const CURSOR_HIT_RADIUS = 10;
  const PAN_PREFETCH_VIEWPORTS = 1;
  const PAN_BUFFER_MAX_CSS_WIDTH = 8192;
  const PAN_BATCH_SEGMENTS = 16384;
  const ZOOM_PREVIEW_WIDTH = 2400;
  const WIDE_ZOOM_MARGIN = 2.25;
  const DENSE_ZOOM_CYCLES_PER_PIXEL = 0.7;
  const userAgent = global.navigator?.userAgent || '';
  const platform = global.navigator?.platform || '';
  const webKit = /AppleWebKit\//.test(userAgent) && !/Chrom(?:e|ium)\//.test(userAgent);
  // WebKitGTK can block the first scroll preparing accelerated bus strokes.
  const preferReadablePlot = webKit && /^Linux\b/.test(platform);
  // Linux Chromium benefits from repeating dense outlines in comparisons,
  // but the regular scope is faster drawing its initial view directly.
  const linuxChromium = /^Linux\b/.test(platform) && /Chrom(?:e|ium)\//.test(userAgent);
  const windowsWebKit = webKit && /^Win/.test(platform);
  const firefox = /Firefox\//.test(userAgent);
  const preferCompactZoom = windowsWebKit || (firefox && /^Win/.test(platform));
  const LARGE_PLOT_PIXELS = 2 * 1024 * 1024;
  const ANALOG_STRIP_PIXELS = (windowsWebKit ? 640 : 256) * 1024;
  // On wide Windows Chromium canvases the per-column drawing commands
  // can fill the graphics queue faster than a single native path.
  const preferWidePaths = /^Win/.test(platform) && /Chrom(?:e|ium)\//.test(userAgent);
  const preferBusTiles = firefox || windowsWebKit;
  const preferComparisonTiles = preferBusTiles || linuxChromium;
  const BUS_TILE_CELLS = 16;
  const BUS_CACHE_PIXELS = 1536 * 1024;
  const MIN_TILED_RUN = 64;
  const BUS_LABEL_WIDTH = 38;
  const MIN_DIGIT_LABEL_WIDTH = 17;

  function scopeStartupElapsedMs() {
    const state = global.__visualWaveDromScopeBootstrap;
    if (!state || !Number.isFinite(Number(state.startedAt))) return null;
    const now = global.performance && typeof global.performance.now === 'function'
      ? global.performance.now()
      : Date.now();
    return Math.max(0, Math.round(now - Number(state.startedAt)));
  }
  const COLOR_PRESETS = [
    { name: '绿色', value: '#07853d' },
    { name: '青色', value: '#0097a7' },
    { name: '橙色', value: '#d66b00' },
    { name: '洋红', value: '#cf2f7b' },
    { name: '红色', value: '#b3261e' },
    { name: '蓝色', value: '#536dfe' },
    { name: '紫色', value: '#7b3fc6' },
    { name: '黑色', value: '#25282d' }
  ];
  const BACKGROUND_COLOR_PRESETS = [
    { name: '淡黄色', value: '#fff1a8' },
    { name: '淡蓝色', value: '#e6f0ff' },
    { name: '淡青色', value: '#e2f4f4' },
    { name: '淡绿色', value: '#e7f5e9' },
    { name: '淡橙色', value: '#ffe7cf' },
    { name: '淡红色', value: '#fde5e2' },
    { name: '淡紫色', value: '#eee5fa' },
    { name: '浅灰色', value: '#eef0f2' }
  ];
  const COLORS = COLOR_PRESETS.map((preset) => preset.value);
  const DISPLAY_MODE_LABELS = {
    bus: '总线',
    analog: '模拟'
  };
  const BUS_RADIX_LABELS = {
    2: '二进制',
    8: '八进制',
    10: '十进制',
    16: '十六进制'
  };

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function finiteScopeNumber(value) {
    if (value == null || (typeof value === 'string' && !value.trim())) return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }

  // Per-pixel fills and long paths can stall Firefox, Linux Chromium and
  // Windows WebKit while rasterizing the frame after the draw callback.
  // Reuse one row-sized strip for both pixel envelopes and long paths.
  function denseAnalogStrip(cache, ctx, transform, plotWidth, yTop, yBottom) {
    const { a: scale, b, c, d, e, f } = transform;
    const color = ctx.strokeStyle;
    if (!cache || b || c || scale <= 0 || d !== scale || ctx.globalAlpha !== 1
        || !/^#[0-9a-f]{6}$/i.test(color)) return null;
    const left = Math.floor(e);
    const top = Math.floor(yTop * scale + f);
    const width = Math.ceil(plotWidth * scale + (e - left));
    const height = Math.ceil(yBottom * scale + f) - top;
    // Tall WebKit traces can otherwise stall even a 1x moving preview.
    // Keep a single bounded strip, never one allocation per signal.
    if (width < 1 || height < 1 || width > 8192 || height > (windowsWebKit ? 256 : 128)
        || width * height > ANALOG_STRIP_PIXELS) return null;
    if (!cache.ctx) {
      cache.ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
      if (!cache.ctx) return null;
    }
    const surface = cache.ctx;
    if (cache.image?.width !== width || cache.image.height < height) {
      surface.canvas.width = width;
      surface.canvas.height = height;
      cache.image = surface.createImageData(width, height);
      cache.pixels = new Uint32Array(cache.image.data.buffer);
    }
    const image = cache.image;
    const bytes = image.data;
    bytes.fill(0, 0, width * height * 4);
    const rgb = parseInt(color.slice(1), 16);
    const r = rgb >> 16, g = (rgb >> 8) & 255, blue = rgb & 255;
    // Pack in the platform's native byte order, matching ImageData's RGBA bytes.
    const solid = new Uint32Array(Uint8Array.of(r, g, blue, 255).buffer)[0];
    const pixels = cache.pixels;
    const radius = ctx.lineWidth * scale / 2;
    let penX, penY;
    const cover = (i, coverage) => {
      bytes[i] = r;
      bytes[i + 1] = g;
      bytes[i + 2] = blue;
      bytes[i + 3] += (255 - bytes[i + 3]) * coverage;
    };
    return {
      moveTo(x, y) {
        penX = x * scale + e - left;
        penY = y * scale + f - top;
      },
      lineTo(x, y) {
        const x0 = penX, y0 = penY;
        this.moveTo(x, y);
        // Walk the longer axis so even a vertical step covers every pixel.
        // Clip the loop, not the slope: endpoints can be far outside the view.
        const vertical = Math.abs(penY - y0) > Math.abs(penX - x0);
        const a = vertical ? y0 : x0, b = vertical ? penY : penX;
        if (a === b) return;
        const base = vertical ? x0 : y0;
        const slope = ((vertical ? penX : penY) - base) / (b - a);
        const half = radius * Math.sqrt(1 + slope * slope);
        const first = Math.min(a, b), last = Math.max(a, b);
        // Meet at the nearest pixel center without darkening shared endpoints.
        const start = Math.max(0, first - 0.5);
        const end = Math.min(vertical ? height : width, last + 0.5);
        for (let i = Math.floor(start); i < end; i++) {
          const center = base + slope * (clamp(i + 0.5, first, last) - a);
          const low = Math.max(0, center - half);
          const high = Math.min(vertical ? width : height, center + half);
          const weight = Math.min(end, i + 1) - Math.max(start, i);
          for (let j = Math.floor(low); j < high; j++) {
            const i4 = (vertical ? i * width + j : j * width + i) * 4;
            const alpha = 255 * weight * (Math.min(high, j + 1) - Math.max(low, j));
            if (alpha > bytes[i4 + 3]) {
              bytes[i4] = r;
              bytes[i4 + 1] = g;
              bytes[i4 + 2] = blue;
              bytes[i4 + 3] = alpha;
            }
          }
        }
      },
      paint(column, low, high) {
        const start = Math.max(0, low * scale + f - top);
        const end = Math.min(height, high * scale + f - top);
        if (!(end > start)) return;
        // Only the two ends have fractional coverage. Write the opaque
        // interior in one store per pixel instead of blending four channels.
        let y = Math.floor(start);
        if (y < start) {
          cover((column + y * width) * 4, Math.min(end, y + 1) - start);
          y++;
        }
        const stop = Math.floor(end);
        let index = column + y * width;
        for (; y < stop; y++, index += width) pixels[index] = solid;
        if (y < end) cover(index * 4, end - y);
      },
      draw() {
        surface.putImageData(image, 0, 0, 0, 0, width, height);
        ctx.save();
        ctx.resetTransform();
        ctx.drawImage(surface.canvas, 0, 0, width, height, left, top, width, height);
        ctx.restore();
      },
    };
  }

  // Worker windows can keep their interleaved Float64 buffers. Small
  // windows and the main-thread fallback still return [cycle, value] pairs.
  function visibleAnalogPoints(items, start, end) {
    const packed = items.numbers;
    const count = packed ? packed.length / 2 : items.length;
    const time = packed ? i => packed[2 * i] : i => items[i][0];
    const value = packed ? i => packed[2 * i + 1] : i => items[i][1];
    const bound = (column, after) => {
      let low = 0, high = count;
      while (low < high) {
        const mid = (low + high) >>> 1;
        const x = time(mid);
        if (x < column || (after && x === column)) low = mid + 1;
        else high = mid;
      }
      return low;
    };
    // Keep one point on either side so an intersecting segment is not lost.
    const first = Math.max(0, bound(start, false) - 1);
    const stop = Math.min(count, bound(end, true) + 1);
    return { time, value, first, stop, count };
  }

  function initialTargetPointCount(totalColumns, step) {
    const total = Math.max(1, Math.floor(Number(totalColumns) || 1));
    return total <= FULL_RESOLUTION_TARGET_LIMIT
      ? Math.max(2, total / step)
      : Math.min(total, LARGE_WAVE_TARGET_POINTS);
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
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

  // Worker responses are immutable. Reuse merged runs across redraws without
  // retaining the samples of viewports that have since been discarded.
  const displayBucketCache = new WeakMap();
  function forEachDisplayBucket(items, visit) {
    if (items?.busLabels) return global.VisualWaveDromScopeWorkerCore.visitBusPixels(items, visit);
    if (!Array.isArray(items)) return;
    const cached = displayBucketCache.get(items);
    if (cached) return cached.forEach(visit);
    const result = [];
    let extended = false;
    items.forEach((candidate) => {
      const previous = result[result.length - 1];
      const contiguous = previous
        && Math.abs(Number(previous.end) - Number(candidate.start)) <= 1e-7;
      const quiet = Number(previous && previous.changes || 0) === 0
        && Number(candidate.changes || 0) === 0;
      const sameState = previous
        && !!previous.high === !!candidate.high
        && !!previous.low === !!candidate.low
        && !!previous.unknown === !!candidate.unknown
        && !!previous.bus === !!candidate.bus
        && !!previous.binary === !!candidate.binary
        && String(previous.value == null ? '' : previous.value)
          === String(candidate.value == null ? '' : candidate.value);
      if (contiguous && quiet && sameState) {
        if (!extended) result[result.length - 1] = { ...previous, end: candidate.end };
        else previous.end = candidate.end;
        extended = true;
        return;
      }
      extended = false;
      result.push(candidate);
    });
    displayBucketCache.set(items, result);
    result.forEach(visit);
  }

  function normalizeTransientFormulaState(value) {
    const source = value && typeof value === 'object' ? value : {};
    const formulas = {};
    if (source.formulas && typeof source.formulas === 'object' && !Array.isArray(source.formulas)) {
      Object.keys(source.formulas).forEach((rowId) => {
        try {
          formulas[String(rowId)] = FormulaEngine
            ? FormulaEngine.normalizeDefinition(source.formulas[rowId])
            : clone(source.formulas[rowId]);
        } catch (_error) {
          const raw = source.formulas[rowId];
          formulas[String(rowId)] = typeof raw === 'string'
            ? { cycle0: raw, cycle05: '', libraries: [] }
            : clone(raw && typeof raw === 'object' ? raw : {
              cycle0: '', cycle05: '', libraries: []
            });
        }
      });
    }
    const signalNames = {};
    if (source.signalNames && typeof source.signalNames === 'object'
        && !Array.isArray(source.signalNames)) {
      Object.keys(source.signalNames).forEach((rowId) => {
        signalNames[String(rowId)] = String(source.signalNames[rowId] == null
          ? '' : source.signalNames[rowId]);
      });
    }
    const multiWaves = {};
    if (source.multiWaves && typeof source.multiWaves === 'object'
        && !Array.isArray(source.multiWaves)) {
      Object.keys(source.multiWaves).forEach((rowId) => {
        multiWaves[String(rowId)] = normalizeMultiWaveDefinition(source.multiWaves[rowId]);
      });
    }
    const multiWaveHidden = {};
    if (source.multiWaveHidden && typeof source.multiWaveHidden === 'object'
        && !Array.isArray(source.multiWaveHidden)) {
      Object.keys(source.multiWaveHidden).forEach((rowId) => {
        const hidden = normalizeMultiWaveDefinition(source.multiWaveHidden[rowId]);
        if (hidden.length) multiWaveHidden[String(rowId)] = hidden;
      });
    }
    const seenIds = new Set();
    const extraSignals = (Array.isArray(source.extraSignals) ? source.extraSignals : [])
      .map((entry, index) => {
        const rawId = String(entry && entry.id || ('signal-' + index));
        const id = rawId.indexOf('extra:') === 0 ? rawId.slice(6) : rawId;
        if (!id || seenIds.has(id)) return null;
        seenIds.add(id);
        return { id, name: String(entry && entry.name || '') };
      }).filter(Boolean);
    const uniqueRowIds = (candidate) => {
      const seen = new Set();
      return (Array.isArray(candidate) ? candidate : []).map((rowId) => String(rowId || ''))
        .filter((rowId) => {
          if (!rowId || seen.has(rowId)) return false;
          seen.add(rowId);
          return true;
        });
    };
    return {
      version: 1,
      sourceBindings: Array.isArray(source.sourceBindings) ? source.sourceBindings : null,
      extraSignals,
      formulas,
      multiWaves,
      multiWaveHidden,
      multiWaveScales: Object.fromEntries(Object.entries(source.multiWaveScales || {}).map(
        ([rowId, scales]) => [rowId, global.VisualWaveDromScopeWorkerCore.normalizeMultiWaveScales(scales)]
      )),
      signalNames,
      delays: source.delays && typeof source.delays === 'object' && !Array.isArray(source.delays)
        ? clone(source.delays) : {},
      rowOrder: uniqueRowIds(source.rowOrder),
      hiddenRows: uniqueRowIds(source.hiddenRows)
    };
  }

  function flattenSourceSignals(entries, result) {
    const target = result || [];
    (Array.isArray(entries) ? entries : []).forEach((entry) => {
      if (Array.isArray(entry)) {
        flattenSourceSignals(typeof entry[0] === 'string' ? entry.slice(1) : entry, target);
      } else if (entry && typeof entry === 'object') {
        const hasChildren = Array.isArray(entry.children);
        const hasSignalField = ['name', 'wave', 'node', 'data', 'period', 'phase']
          .some((key) => own(entry, key));
        if (!hasChildren || hasSignalField) target.push(entry);
        if (hasChildren) flattenSourceSignals(entry.children, target);
      }
    });
    return target;
  }

  // A local style save keeps source:N identities even when names change.
  // Keep aliases in the draft so discarding it resolves to the last saved names.
  function rebaseScopeDraft(state, bindings) {
    const previous = state.sourceBindings;
    if (!previous || !bindings || previous.length !== bindings.length) return;
    previous.forEach(({ name }, index) => {
      const id = 'source:' + index;
      if (name !== bindings[index].name && !own(state.signalNames, id)) state.signalNames[id] = name;
    });
    state.sourceBindings = bindings;
  }

  function reconcileTransientStateWithDocument(source, value) {
    const state = normalizeTransientFormulaState(value);
    const sourceRows = flattenSourceSignals(source && source.signal, []);
    global.VisualWaveDromScopeWorkerCore.bindScopeSourceRows(state, sourceRows);
    const sourceIdsByName = new Map();
    sourceRows.forEach((signal, index) => {
      const name = String(signal && signal.name || '').trim();
      if (name && !sourceIdsByName.has(name)) sourceIdsByName.set(name, 'source:' + index);
    });
    const replacements = new Map();
    const removedIds = new Set();
    state.extraSignals = state.extraSignals.filter((entry) => {
      const rowId = 'extra:' + String(entry.id || '');
      const name = own(state.signalNames, rowId)
        ? String(state.signalNames[rowId] || '').trim()
        : String(entry.name || '').trim();
      const sourceRowId = sourceIdsByName.get(name);
      if (!sourceRowId) return true;
      replacements.set(rowId, sourceRowId);
      removedIds.add(rowId);
      delete state.formulas[rowId];
      if (own(state.multiWaves, rowId)) {
        state.multiWaves[sourceRowId] = state.multiWaves[rowId].slice();
        delete state.multiWaves[rowId];
      }
      if (own(state.multiWaveHidden, rowId)) {
        state.multiWaveHidden[sourceRowId] = state.multiWaveHidden[rowId].slice();
        delete state.multiWaveHidden[rowId];
      }
      if (own(state.multiWaveScales, rowId)) {
        state.multiWaveScales[sourceRowId] = state.multiWaveScales[rowId];
        delete state.multiWaveScales[rowId];
      }
      delete state.signalNames[rowId];
      if (own(state.delays, rowId)) {
        state.delays[sourceRowId] = state.delays[rowId];
        delete state.delays[rowId];
      }
      if (!own(state.signalNames, sourceRowId)) state.signalNames[sourceRowId] = name;
      return false;
    });
    const seen = new Set();
    state.rowOrder = state.rowOrder.map((rowId) => replacements.get(rowId) || rowId)
      .filter((rowId) => {
        if (!rowId || removedIds.has(rowId) || seen.has(rowId)) return false;
        seen.add(rowId);
        return true;
      });
    const replacedSourceIds = new Set(replacements.values());
    state.hiddenRows = state.hiddenRows.filter((rowId) => (
      !removedIds.has(rowId) && !replacedSourceIds.has(rowId)
    ));
    return state;
  }

  function debounce(callback, delay) {
    let timer = null;
    function debounced() {
      const args = arguments;
      clearTimeout(timer);
      const timeout = typeof delay === 'function' ? delay(...args) : delay;
      timer = setTimeout(() => { timer = null; callback.apply(null, args); }, timeout);
    }
    debounced.cancel = () => { clearTimeout(timer); timer = null; };
    return debounced;
  }

  function niceStep(value) {
    const safe = Math.max(1e-12, value);
    const power = Math.pow(10, Math.floor(Math.log(safe) / Math.LN10));
    const normalized = safe / power;
    const factor = normalized <= 1 ? 1 : (normalized <= 2 ? 2 : (normalized <= 5 ? 5 : 10));
    return factor * power;
  }

  function normalizeAnalogFormat(candidate, fallbackType) {
    const source = candidate && typeof candidate === 'object' ? candidate : {};
    const supported = ['unsigned', 'signed', 'ufixed', 'sfixed', 'float'];
    const requestedType = String(
      source.type || source.numericType || source.dataType || fallbackType || 'unsigned'
    ).toLowerCase();
    const type = supported.indexOf(requestedType) >= 0 ? requestedType : 'unsigned';
    let bitWidth = clamp(Math.floor(Number(source.bitWidth) || 32), 1, 64);
    if (type === 'float') bitWidth = bitWidth <= 32 ? 32 : 64;
    const fractionalBits = clamp(
      Math.floor(Number(source.fractionalBits) || 0),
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
      const value = finiteScopeNumber(source[key]);
      if (value != null) format[key] = value;
    });
    return format;
  }

  function normalizeBusFormat(candidate) {
    const source = candidate && typeof candidate === 'object' ? candidate : {};
    const requestedRadix = Number(
      source.busRadix == null ? source.radix : source.busRadix
    );
    const radix = [2, 8, 10, 16].indexOf(requestedRadix) >= 0 ? requestedRadix : 10;
    const widthValue = source.busBitWidth == null ? source.bitWidth : source.busBitWidth;
    const bitWidth = clamp(Math.floor(Number(widthValue) || 32), 1, 65536);
    const signedValue = source.busSigned == null ? source.signed : source.busSigned;
    const signedText = String(signedValue == null ? '' : signedValue).toLowerCase();
    const signed = signedValue === true || signedText === 'true' || signedText === 'signed';
    return { radix, bitWidth, signed };
  }

  function fitsBusLabel(value, pixelWidth) {
    if (pixelWidth > BUS_LABEL_WIDTH) return true;
    // Short integers and array markers fit narrower cells. Allow both
    // bevels and seven pixels per character without measuring each sample.
    if (pixelWidth < MIN_DIGIT_LABEL_WIDTH) return false;
    const text = String(value);
    return text.length * 7 + 10 <= pixelWidth && (text === 'arr' || /^-?\d+$/.test(text));
  }

  function compactBusLabel(value, pixelWidth) {
    const text = String(value == null ? '' : value);
    const maxCharacters = Math.max(5, Math.floor((Number(pixelWidth) - 10) / 6.2));
    if (text.length <= maxCharacters) return text;
    const prefixMatch = text.match(/^-?0[bBoOxX]/);
    if (prefixMatch && maxCharacters >= prefixMatch[0].length + 2) {
      const tailLength = maxCharacters - prefixMatch[0].length - 1;
      return prefixMatch[0] + '…' + text.slice(-tailLength);
    }
    return text.slice(0, Math.max(1, maxCharacters - 1)) + '…';
  }

  function busOutline(ctx, x1, x2, top, bottom) {
    const bevel = Math.min(4, (x2 - x1) / 2);
    ctx.moveTo(x1, (top + bottom) / 2);
    ctx.lineTo(x1 + bevel, top);
    if (x2 - x1 > 8) ctx.lineTo(x2 - bevel, top);
    ctx.lineTo(x2, (top + bottom) / 2);
    ctx.lineTo(x2 - bevel, bottom);
    if (x2 - x1 > 8) ctx.lineTo(x1 + bevel, bottom);
    ctx.closePath();
  }

  function cacheBusShape(tiles, key, canvas) {
    // Share the original 6 MiB pixel budget between tiles and native strips.
    let pixels = canvas.width * canvas.height;
    for (const tile of tiles.values()) pixels += tile.width * tile.height;
    while (tiles.size && (tiles.size >= 32 || pixels > BUS_CACHE_PIXELS)) {
      const [oldKey, old] = tiles.entries().next().value;
      tiles.delete(oldKey);
      pixels -= old.width * old.height;
      old.width = old.height = 0;
    }
    tiles.set(key, canvas);
  }

  // Align the cached bitmap to device pixels, retaining the subpixel
  // pattern origin so that a fractional zoom does not move bus edges.
  function paintBusStrip(ctx, tiles, tile, key, left, top, width, period, count, maxPixels) {
    const t = ctx.getTransform();
    if (t.b || t.c || t.d !== t.a) return false;
    const x = left * t.a + t.e, y = top * t.d + t.f;
    const ix = Math.floor(x), dx = x - ix;
    if (dx && !linuxChromium) return false;
    const iy = Math.floor(y), dy = y - iy;
    const pixels = width * t.a;
    const h = Math.ceil(tile.height * t.d / 2 + dy);
    let w = Math.ceil(pixels + dx);
    let repeats = 1;
    if (w * h > maxPixels) {
      if (dx) return false;
      // A wide strip can share a shorter image only when each copy ends
      // on both a device pixel and a complete tile, with no fractional seam.
      for (let n = 2; n <= 8; n++) {
        if (count % (n * BUS_TILE_CELLS) || pixels % n || pixels / n * h > maxPixels) continue;
        repeats = n;
        w = pixels / n;
        break;
      }
      // For uneven spans Firefox still benefits from caching a substantial
      // prefix. Keep the pattern origin unchanged when drawing the tail.
      if (repeats === 1) {
        w = Math.floor(maxPixels / h);
        if (!firefox || w * 3 < pixels) return false;
      }
    }
    const id = [key, t.a, width, dx, dy, w].join('/');
    const scaleX = t.a * period / tile.width;
    let strip = tiles.get(id);
    const cacheMiss = !strip;
    if (cacheMiss) {
      strip = document.createElement('canvas');
      strip.width = w;
      strip.height = h;
      const paint = strip.getContext('2d');
      const pattern = paint && paint.createPattern(tile, 'repeat-x');
      if (!pattern) return false;
      paint.setTransform(scaleX, 0, 0, t.d / 2, dx, dy);
      paint.fillStyle = pattern;
      paint.fillRect(0, 0, width * tile.width / period, tile.height);
    }
    const partial = repeats * w < pixels;
    const tail = partial && ctx.createPattern(tile, 'repeat-x');
    if (partial && !tail) return false;
    ctx.save();
    ctx.resetTransform();
    for (let i = 0; i < repeats; i++) ctx.drawImage(strip, ix + i * w, iy);
    if (tail) {
      ctx.setTransform(scaleX, 0, 0, t.d / 2, x, y);
      ctx.fillStyle = tail;
      ctx.fillRect(w / scaleX, 0, (pixels - w) / scaleX, tile.height);
    }
    ctx.restore();
    // Cache insertion can evict and zero the tile used to paint the tail.
    if (cacheMiss) cacheBusShape(tiles, id, strip);
    return true;
  }

  // At high density the geometry of adjacent, unlabelled cells repeats.
  // Cache only the painted shape, never samples, signal names or positions.
  function paintBusRun(ctx, tiles, left, right, count, top, bottom, color, comparison) {
    const height = bottom - top;
    const period = BUS_TILE_CELLS * (right - left) / count;
    const key = [color, height, period.toFixed(5)].join(':');
    let tile = tiles.get(key);
    if (!tile) {
      tile = document.createElement('canvas');
      tile.width = Math.min(384, Math.ceil(period * 3));
      tile.height = Math.ceil((height + 10) * 2);
      const paint = tile.getContext('2d', { willReadFrequently: true });
      if (!paint) return false;
      paint.scale(tile.width / period, 2);
      paint.fillStyle = 'rgba(0, 151, 167, 0.08)';
      paint.fillRect(0, 5, period, height);
      paint.strokeStyle = color;
      // Include the adjoining tips so there is no seam at the tile edge.
      const step = period / BUS_TILE_CELLS;
      for (let i = -1; i <= BUS_TILE_CELLS; i++) {
        busOutline(paint, i * step, (i + 1) * step, 5, height + 5);
      }
      paint.stroke();
      cacheBusShape(tiles, key, tile);
    }
    // Leave room for both panes' default colors. Oversized strips would
    // evict one another on every draw at high device scales.
    const stripBudget = comparison ? BUS_CACHE_PIXELS / ((linuxChromium ? 1 : 2) * COLORS.length) - tile.width * tile.height
      : windowsWebKit ? 160 * 1024 : 0;
    if (stripBudget > 0 && paintBusStrip(ctx, tiles, tile, key, left, top - 5, right - left, period, count, stripBudget)) return true;
    const pattern = ctx.createPattern(tile, 'repeat-x');
    if (!pattern) return false;
    ctx.save();
    ctx.translate(left, top - 5);
    ctx.scale(period / tile.width, 0.5);
    ctx.fillStyle = pattern;
    ctx.fillRect(0, 0, count * tile.width / BUS_TILE_CELLS, tile.height);
    ctx.restore();
    return true;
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
    (ranges || []).forEach((range) => {
      if (range.end <= start || range.start >= end) {
        next.push(Object.assign({}, range));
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

  function normalizeRowStyle(candidate) {
    const source = candidate && typeof candidate === 'object' ? candidate : {};
    return {
      waveColor: normalizeScopeColor(source.waveColor),
      backgroundColor: normalizeScopeColor(source.backgroundColor),
      backgroundRanges: (Array.isArray(source.backgroundRanges)
        ? source.backgroundRanges
        : []).map((range) => ({
        start: Math.max(0, Math.floor(Number(range.start) || 0)),
        end: Math.max(0, Math.ceil(Number(range.end) || 0)),
        color: normalizeScopeColor(range.color)
      })).filter((range) => range.color && range.end > range.start)
    };
  }

  // Snapshots share immutable sample buffers. Only the rows being edited
  // need private arrays; inserting/removing a column detaches every row.
  function forkSimplified(result) {
    if (!result) return null;
    const model = result.model;
    return { ...result, model: { ...model, rows: model.rows.map(row => ({ ...row })) } };
  }

  function detachPointData(row) {
    row.values = row.values.slice();
    if (row.edits) row.edits = { ...row.edits };
    if (row.symbols) row.symbols = row.symbols.slice();
    if (row.gaps) row.gaps = row.gaps.slice();
  }

  function simplifiedBusValue(row, index, busFormat) {
    const value = row.values[index];
    return value == null || value === '' ? ''
      : global.VisualWaveDromScopeWorkerCore.formatMappedBusValue(value, busFormat, row.valueTable);
  }

  // History entries share unchanged sample buffers, not their row objects.
  // Reuse the run index across undo/redo while the display rules still match.
  const simplifiedBusRuns = new WeakMap();
  function simplifiedBusBoundaries(row, busFormat) {
    const { values, valueTable } = row;
    const cached = simplifiedBusRuns.get(values);
    const { radix, bitWidth, signed } = normalizeBusFormat(busFormat);
    if (cached && cached.table === valueTable && cached.radix === radix
        && cached.bitWidth === bitWidth && cached.signed === signed) return cached.starts;
    const format = global.VisualWaveDromScopeWorkerCore.busLabelFormatter(row, busFormat);
    const label = raw => raw == null || raw === '' ? '' : format(raw);
    const starts = new Uint32Array(values.length);
    const numeric = bitWidth <= 32 && (!valueTable || !Object.keys(valueTable).length);
    const mask = 0xffffffff >>> (32 - bitWidth);
    let count = 0, previous, previousNumber = false;
    for (let i = 0; i < values.length; i++) {
      const raw = values[i];
      if (i && raw === previous) continue;
      // For exact integers the displayed bits determine equality in every
      // radix. Mixed tokens and table aliases still need the full formatter.
      const number = numeric && /^[+-]?\d{1,15}$/.test(raw);
      if (!i || (number && previousNumber
          ? (Number(raw) & mask) !== (Number(previous) & mask)
          : label(raw) !== label(previous))) starts[count++] = i;
      previous = raw;
      previousNumber = number;
    }
    const runs = count < starts.length / 2 ? starts.slice(0, count) : starts.subarray(0, count);
    simplifiedBusRuns.set(values, { radix, bitWidth, signed, table: valueTable, starts: runs });
    return runs;
  }

  function simplifiedBusSegments(row, columns, rangeEnd, busFormat, pixelSpan, first = 0, last = columns.length - 1) {
    const segments = [];
    const runs = last - first >= 1024 && simplifiedBusBoundaries(row, busFormat);
    let cursor = runs ? global.VisualWaveDromScopeWorkerCore.retainedPointIndex(runs, first) : first;
    const limit = runs ? runs.length : last + 1;
    for (; cursor < limit; cursor++) {
      const pointIndex = runs ? runs[cursor] : cursor;
      if (pointIndex > last) break;
      const column = columns[pointIndex];
      const next = runs ? runs[cursor + 1] : cursor + 1;
      const end = columns[next] ?? rangeEnd;
      const previous = segments[segments.length - 1];
      // Adjacent subpixel boxes overlap. Paint their union, keeping
      // isolated pulses, readable plateaus and unknown bands distinct.
      if (runs && end - column <= pixelSpan) {
        const raw = row.values[pointIndex];
        const unknown = raw == null || raw === '';
        if (previous?.dense && !previous.mixed && previous.unknown === unknown) previous.end = end;
        else if (previous?.dense && end - previous.start <= pixelSpan) {
          previous.end = end;
          previous.unknown = previous.mixed = true;
        } else segments.push({start: column, end, unknown, dense: true});
        continue;
      }
      const value = simplifiedBusValue(row, pointIndex, busFormat);
      if (!runs && previous && previous.value === value) previous.end = end;
      else segments.push({start: column, end, value, unknown: !value});
    }
    // A series alternating data and x can have thousands of mixed pixels.
    // Merge adjacent mixed buckets only after both states were seen in each.
    if (runs) {
      let count = 0;
      for (const segment of segments) {
        if (segment.mixed && segments[count - 1]?.mixed) segments[count - 1].end = segment.end;
        else segments[count++] = segment;
      }
      segments.length = count;
    }
    return segments;
  }

  class ScopeWorkerClient {
    constructor(log) {
      this.log = typeof log === 'function' ? log : function () {};
      this.sequence = 0;
      this.pending = new Map();
      this.worker = null;
      this.workerReady = false;
      this.windowGeneration = 0;
      this.windowCancelTimer = 0;
      this.closed = false;
      this.fallback = global.VisualWaveDromScopeWorkerCore || null;
    }

    startWorker() {
      try {
        const worker = this.worker = new Worker(WORKER_URL);
        worker.addEventListener('message', (event) => {
          if (worker !== this.worker || this.closed) return;
          this.workerReady = true;
          this.handleResponse(event.data || {});
        });
        const failed = (event) => {
          if (worker !== this.worker || this.closed) return;
          event.preventDefault();
          worker.terminate();
          this.worker = null;
          this.log('scope-worker', {
            phase: this.workerReady ? 'worker-error' : 'worker-fallback',
            message: event.message || 'worker failed'
          });
          // Some browsers report a blocked file: worker asynchronously.
          // Only replay startup requests: later requests depend on worker state.
          const waiting = Array.from(this.pending.values());
          this.pending.clear();
          for (const item of waiting) {
            if (!this.workerReady && item.request) {
              this.call(item.request.type, item.request).then(item.resolve, item.reject);
            } else {
              item.reject(new Error('示波器计算线程已中断，请重新打开示波器'));
            }
          }
        };
        worker.addEventListener('error', failed);
        worker.addEventListener('messageerror', failed);
      } catch (error) {
        this.worker = null;
        this.log('scope-worker', {
          phase: 'worker-fallback',
          message: error && error.message ? error.message : String(error)
        });
      }
    }

    handleResponse(response) {
      const pending = this.pending.get(response.requestId);
      if (!pending) return;
      this.pending.delete(response.requestId);
      if (!response.ok) return pending.reject(new Error(response.error || 'Scope worker failed'));
      if (response.packedWindow) {
        try { this.fallback.unpackWindowResult(response.result, true); }
        catch (error) { pending.reject(error); return; }
      }
      pending.resolve(response.result);
    }

    releaseRetainedNavigation() {
      if (!this.retainedNavigation) return;
      this.retainedNavigation = null;
      this.worker?.postMessage({type: 'release-retained'});
    }

    call(type, payload) {
      if (this.closed) return Promise.reject(new Error('Scope window closed'));
      // The opener may still be reading history. A reload while waiting
      // should not start and immediately tear down an unused worker.
      if (!this.sequence) this.startWorker();
      const requestId = ++this.sequence;
      const request = Object.assign({}, payload || {}, { type, requestId });
      // Only digital traces draw clock and gap markers, never bus traces.
      if (type === 'window' || type === 'compare-window') {
        request.omitBusDecorations = true;
        request.compactBusPixels = !!this.fallback?.visitBusPixels;
      }
      if (this.worker) {
        // Worker messages are ordered. Keep just the last searched trace,
        // and send only its id for subsequent lookups on the same snapshot.
        if (type === 'prepare') this.retainedNavigation = null;
        if (type === 'navigate' && request.retained && this.workerReady) {
          const prior = this.retainedNavigation;
          const {columns, values, mode} = request.retained;
          request.retained = prior && prior.columns === columns && prior.values === values && prior.mode === mode
            ? {id: prior.id} : {id: requestId, columns, values, mode};
        }
        if ((type === 'window' || type === 'compare-window') && this.fallback?.unpackWindowResult) {
          request.packWindow = true;
          request.compactBusSegments = !!this.fallback.readBusSegment;
        }
        return new Promise((resolve, reject) => {
          this.pending.set(requestId, { resolve, reject, request: this.workerReady ? null : request });
          try {
            this.worker.postMessage(request);
            if (request.retained?.id === requestId) this.retainedNavigation = request.retained;
          }
          catch (error) { this.pending.delete(requestId); reject(error); }
        });
      }
      if (this.workerReady) {
        if (type !== 'prepare') return Promise.reject(new Error('示波器计算线程已中断，请重新打开示波器'));
        this.workerReady = false;
      }
      const core = this.fallback || global.VisualWaveDromScopeWorkerCore;
      if (!core || typeof core.handleRequest !== 'function') {
        return Promise.reject(new Error('示波器计算模块不可用'));
      }
      return new Promise((resolve, reject) => {
        const pending = { resolve, reject, timer: 0 };
        this.pending.set(requestId, pending);
        pending.timer = setTimeout(() => {
          pending.timer = 0;
          if (this.closed) return;
          Promise.resolve().then(() => core.handleRequest(request)).then((response) => this.handleResponse(response),
            (error) => { this.pending.delete(requestId); reject(error); });
        }, 0);
      });
    }

    callWindow(payload, options) {
      const priority = options && options.priority === 'background'
        ? 'background'
        : 'interactive';
      const generation = priority === 'interactive'
        ? ++this.windowGeneration
        : this.windowGeneration;
      return this.call('window', Object.assign({}, payload || {}, {
        windowGeneration: generation,
        windowPriority: priority
      }));
    }

    cancelWindowWork() {
      if (this.closed || !this.sequence) return this.windowGeneration;
      this.windowGeneration += 1;
      if (this.windowCancelTimer) return this.windowGeneration;
      this.windowCancelTimer = global.setTimeout(() => {
        this.windowCancelTimer = 0;
        const request = {
          type: 'cancel-window',
          windowGeneration: this.windowGeneration
        };
        if (this.worker) {
          this.worker.postMessage(request);
          return;
        }
        const core = this.fallback || global.VisualWaveDromScopeWorkerCore;
        if (core && typeof core.handleRequest === 'function') {
          void core.handleRequest(request);
        }
      }, 0);
      return this.windowGeneration;
    }

    close() {
      if (this.closed) return;
      this.closed = true;
      if (this.windowCancelTimer) global.clearTimeout(this.windowCancelTimer);
      this.windowCancelTimer = 0;
      if (this.worker) this.worker.terminate();
      else if (this.sequence) {
        const core = this.fallback || global.VisualWaveDromScopeWorkerCore;
        if (core) void core.handleRequest({ type: 'dispose' });
      }
      this.worker = null; this.fallback = null; this.retainedNavigation = null;
      this.pending.forEach((item) => {
        if (item.timer) global.clearTimeout(item.timer);
        item.reject(new Error('Scope window closed'));
      });
      this.pending.clear();
    }
  }

  class ScopeView {
    constructor(adapter) {
      this.destroyed = false;
      this.adapter = adapter;
      this.log = adapter && typeof adapter.log === 'function'
        ? adapter.log
        : function () {};
      this.worker = new ScopeWorkerClient(this.log);
      this.document = null;
      this.meta = null;
      this.modes = {};
      this.busFormats = {};
      this.analogFormats = {};
      this.rowStyles = {};
      this.rowHeights = [];
      this.collapsedRows = new Set();
      this.filteredSignalIds = new Set();
      this.expandedArrayGroups = new Set();
      this.signalNames = [];
      this.signalRowTargets = new Map();
      this.busTiles = preferBusTiles ? new Map() : null;
      this.analogStrip = firefox || linuxChromium || windowsWebKit ? {} : null;
      this.signalNameEditor = null;
      this.rowOffsets = [0];
      this.windowData = null;
      this.simplified = null;
      this.simplifiedDisplayActive = false;
      this.simplifiedRanges = new WeakMap();
      this.simplifiedAnalogSeries = new WeakMap();
      this.viewStart = 0;
      this.viewEnd = 1;
      this.cursorA = null;
      this.cursorB = null;
      this.activeCursor = '';
      this.cursorC = null;
      this.activeCursorRow = 0;
      this.connectionMode = false;
      this.connectionDraftStart = null;
      this.connectionHover = null;
      this.connections = [];
      this.selectedConnectionId = '';
      this.connectionSequence = 0;
      this.showOriginal = false;
      this.cursorInspectSequence = 0;
      this.cursorReadoutSignature = '';
      this.cursorNavigationSequence = 0;
      this.cursorReadoutFrame = 0;
      this.cursorReadoutInFlight = false;
      this.cursorReadoutQueued = false;
      this.cursorPreviewActive = false;
      this.pendingCursorValues = null;
      this.finishCursorReadout = debounce(() => { void this.updateCursorReadout(); }, 120);
      this.cursorValueTargets = new Map();
      this.measurementFrame = 0;
      this.measurementSignature = '';
      this.selectedPoint = null;
      this.columnSelection = null;
      this.transientStatusTimer = 0;
      this.transientStatusRestore = null;
      this.lockedColumns = new Set();
      this.undoStack = [];
      this.redoStack = [];
      this.historyRestoreInFlight = false;
      this.rowOperationInFlight = false;
      this.signalRowDrag = null;
      this.signalRowDragAutoScrollFrame = 0;
      this.suppressSignalRowClickUntil = 0;
      this.multiWaveLegendHover = null;
      this.multiWaveLegendDrag = null;
      this.suppressMultiWaveLegendClickUntil = 0;
      this.windowRequestSequence = 0;
      this.windowSessionRevision = 0;
      this.windowBuildKey = '';
      this.windowBuildPromise = null;
      this.windowBackgroundPromise = null;
      this.visibleWindowRequestSequence = 0;
      this.overviewData = null;
      this.overviewDataCacheKey = '';
      this.overviewDataRequestSequence = 0;
      this.overviewDataRequestPromise = null;
      this.overviewBaseCache = null;
      this.lastSynchronizedScrollTop = Number.NaN;
      this.verticalScrollFrame = 0;
      this.pendingVerticalScrollOptions = null;
      this.drawFrame = 0;
      this.pendingDrawOptions = null;
      this.viewportPaintDeferred = false;
      this.pendingFit = null;
      this.plotBaseCanvas = null;
      this.plotBaseCacheKey = '';
      this.plotOverlayLayer = null;
      this.plotBaseRevision = 0;
      this.plotPanBuffer = null;
      this.plotPanBufferTimer = 0;
      this.panBufferBuild = null;
      this.backgroundWindowPausedUntil = 0;
      this.simplifySequence = 0;
      this.drag = null;
      this.overviewDrag = null;
      this.interactiveWindowFrame = 0;
      this.interactiveWindowInFlight = false;
      this.interactiveWindowQueued = false;
      this.rowResize = null;
      this.rowResizeFrame = 0;
      this.presentationDraftDirty = false;
      this.dataDraftDirty = false;
      this.draftRevision = 0;
      this.saveInFlight = false;
      this.displayControlRow = null;
      this.displayPopoverAnchor = null;
      this.transientFormulaState = {
        version: 1,
        extraSignals: [],
        formulas: {},
        multiWaves: {},
        multiWaveHidden: {},
        multiWaveScales: {},
        signalNames: {},
        rowOrder: [],
        hiddenRows: []
      };
      this.formulaRefreshSequence = 0;
      this.formulaRefreshInFlight = false;
      this.formulaRefreshQueued = false;
      this.formulaEditorActive = false;
      this.formulaDrafts = new Map();
      this.formulaApplyInFlight = false;
      this.formulaSelectionState = { field: 'cycle0', start: 0, end: 0 };
      this.formulaVariablePickerNames = [];
      this.stylePopoverAnchor = null;
      this.columnBackgroundColor = BACKGROUND_COLOR_PRESETS[0].value;
      this.rowStart = 0;
      this.rowEnd = 0;
      this.resizeObserver = null;
      this.zoomPreview = '';
      this.compactZoom = false;
      this.zoomAnchorRatio = 0.5;
      this.slowZoomOut = false;
      this.zoomFallback = null;
      this.releaseZoomFallback = debounce(() => { this.zoomFallback = null; }, 2500);
      this.lastMotionAt = -Infinity;
      this.motionDelay = 68;
      this.scheduleWindowRequest = debounce(() => {
        void this.requestWindow();
      }, delay => delay || 24);
      this.scheduleOverviewDataRequest = debounce(() => {
        void this.requestOverviewData();
      }, 60);
      this.scheduleFormulaRefresh = debounce(() => {
        void this.refreshFormulaSession({ preservePopover: true, persist: true });
      }, 260);
      this.scheduleParameterRefresh = debounce(() => this.refreshParameterLabels(), 120);
      this.scheduleFormulaSimplify = debounce(() => {
        if (!this.formulaRefreshInFlight && this.meta
            && (this.simplified || this.meta.totalColumns <= AUTO_SIMPLIFY_COLUMN_LIMIT)) {
          void this.runSimplify(false, { background: true });
        }
      }, 900);
      this.handleBeforeUnload = (event) => {
        if (!this.hasUnsavedChanges()) return;
        event.preventDefault();
        event.returnValue = '';
      };
      this.handlePageHide = (event) => { if (!event.persisted) this.dispose(); };
      this.handleResize = () => {
        if (this.destroyed || this.resizeFrame) return;
        this.resizeFrame = global.requestAnimationFrame(() => {
          this.resizeFrame = 0;
          this.updateLayout();
          this.positionDisplayPopover();
        });
      };
      this.pointLabels = global.VisualWaveDromScopeLabels.create(this);
    }

    dispose() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.releaseZoomFallback.cancel();
      this.zoomFallback = null;
      this.shortcutEvents?.abort();
      this.pointLabels.dispose();
      this.cancelPanBufferBuild();
      this.drag?.mouseEvents?.abort();
      ['windowRequestSequence', 'visibleWindowRequestSequence', 'overviewDataRequestSequence',
        'formulaRefreshSequence', 'cursorInspectSequence', 'cursorNavigationSequence'].forEach((key) => { this[key]++; });
      ['scheduleWindowRequest', 'scheduleOverviewDataRequest', 'finishCursorReadout',
        'scheduleFormulaRefresh', 'scheduleFormulaSimplify', 'scheduleParameterRefresh'].forEach((key) => this[key].cancel());
      ['transientStatusTimer', 'plotPanBufferTimer', 'initialSimplifyTimer'].forEach((key) => {
        global.clearTimeout(this[key]); this[key] = 0;
      });
      if (this.initialSimplifyIdle && global.cancelIdleCallback) global.cancelIdleCallback(this.initialSimplifyIdle);
      this.initialSimplifyIdle = 0;
      ['cursorReadoutFrame', 'measurementFrame', 'rowResizeFrame', 'drawFrame', 'resizeFrame',
        'interactiveWindowFrame', 'signalRowDragAutoScrollFrame', 'verticalScrollFrame'].forEach((key) => {
        if (this[key]) global.cancelAnimationFrame(this[key]);
        this[key] = 0;
      });
      if (this.resizeObserver) this.resizeObserver.disconnect();
      this.resizeObserver = null;
      global.removeEventListener('resize', this.handleResize);
      global.removeEventListener('beforeunload', this.handleBeforeUnload);
      global.removeEventListener('pagehide', this.handlePageHide);
      if (this.comparison) this.comparison.close({ destroying: true });
      this.comparison = null;
      this.worker.close();
      const canvases = new Set(this.root ? this.root.querySelectorAll('canvas') : []);
      if (this.plotBaseCanvas) canvases.add(this.plotBaseCanvas);
      if (this.plotPanBuffer?.canvas) canvases.add(this.plotPanBuffer.canvas);
      if (this.overviewBaseCache?.canvas) canvases.add(this.overviewBaseCache.canvas);
      this.busTiles?.forEach(tile => canvases.add(tile));
      this.busTiles?.clear();
      if (this.analogStrip?.ctx) canvases.add(this.analogStrip.ctx.canvas);
      this.analogStrip = null;
      canvases.forEach((canvas) => { canvas.width = 0; canvas.height = 0; });
      this.plotOverlayLayer?.remove();
      this.plotOverlayLayer = null;
      ['document', 'meta', 'windowData', 'windowFormats', 'hiddenFilterAnchor', 'filterRestoreSamples', 'filterReadouts', 'simplified', 'overviewData', 'overviewBaseCache', 'plotBaseCanvas',
        'plotPanBuffer', 'pendingFit', 'windowBuildPromise', 'windowBackgroundPromise', 'overviewDataRequestPromise',
        'drag', 'overviewDrag', 'rowResize', 'signalRowDrag', 'multiWaveLegendDrag', 'signalNameEditor'].forEach((key) => { this[key] = null; });
      this.formulaDrafts.clear(); this.signalRowTargets.clear(); this.cursorValueTargets.clear();
      this.preparedSignalWindow = null;
      this.pendingCursorValues = null;
      this.undoStack = []; this.redoStack = [];
      this.signalNames = []; this.rowOffsets = []; this.rowHeights = [];
      this.transientFormulaState = null;
      this.adapter = {};
      this.windowBuildKey = '';
      if (this.root) this.root.replaceChildren();
      if (global.__visualWaveDromScopeView === this) delete global.__visualWaveDromScopeView;
      this.log('scope-view', { phase: 'disposed', pendingRequests: this.worker.pending.size });
    }

    async mount() {
      document.body.classList.add('scope-wave-view');
      this.buildShell();
      this.bindEvents();
      this.setStatus('正在加载波形数据');
      this.log('scope-startup', {
        phase: 'source-wait-start',
        elapsedMs: scopeStartupElapsedMs()
      });
      const documentSnapshot = await this.adapter.getDocument();
      if (this.destroyed) return;
      this.document = documentSnapshot;
      if (!this.document || typeof this.document.content !== 'string') {
        throw new Error('指定的波形图不存在或尚未载入');
      }
      this.log('scope-startup', {
        phase: 'source-ready',
        contentLength: this.document.content.length,
        elapsedMs: scopeStartupElapsedMs()
      });
      if (typeof this.adapter.getTransientState === 'function') {
        try {
          const transient = await this.adapter.getTransientState();
          if (this.destroyed) return;
          this.transientFormulaState = normalizeTransientFormulaState(transient);
        } catch (error) {
          this.log('scope-formula', {
            phase: 'transient-load-error',
            message: error && error.message ? error.message : String(error)
          });
        }
      }
      const source = JSON.parse(this.document.content);
      this.transientFormulaState = reconcileTransientStateWithDocument(source, this.transientFormulaState);
      this.restoreSourceReferences();
      this.setStatus('正在解析波形数据');
      const prepared = await this.worker.call('prepare', {
        content: this.document.content,
        parameterData: this.parameterDataFor(this.document.content, source),
        transient: clone(this.transientFormulaState)
      });
      if (this.destroyed) return;
      this.meta = prepared;
      this.log('scope-startup', {
        phase: 'prepare-complete',
        rows: this.meta && this.meta.rows ? this.meta.rows.length : 0,
        totalColumns: this.meta && this.meta.totalColumns || 0,
        elapsedMs: scopeStartupElapsedMs()
      });
      this.resetWindowCache();
      this.adoptPreparedFormulaDefinitions();
      this.adoptPreparedMultiWaveDefinitions();
      this.logFormulaDiagnostics('prepare');
      this.signalNames = this.meta.rows.map((row) => String(
        row.sourceName == null ? row.name || '' : row.sourceName
      ));
      this.syncSignalNameMetadata();
      this.meta.rows.forEach((row) => {
        this.modes[row.index] = this.isMultiWaveRow(row.index) ? 'analog' : 'bus';
        this.busFormats[row.index] = normalizeBusFormat(row.busFormat);
        this.analogFormats[row.index] = normalizeAnalogFormat(
          row.analogFormat,
          row.detectedMode === 'analog' ? 'float' : 'unsigned'
        );
        this.rowStyles[row.index] = normalizeRowStyle(row.style);
      });
      this.rowHeights = this.meta.rows.map((row) => row.rowHeight || DEFAULT_ROW_HEIGHT);
      this.collapsedRows = new Set(Array.from(this.collapsedRows).filter(
        (rowIndex) => rowIndex >= 0 && rowIndex < this.meta.rows.length
      ));
      this.rebuildRowOffsets();
      this.viewStart = 0;
      this.viewEnd = this.meta.totalColumns;
      this.cursorA = 0;
      this.cursorB = Math.max(0, this.meta.totalColumns - 1);
      this.activeCursorRow = this.meta.rows.length ? this.meta.rows[0].index : 0;
      this.titleEl.textContent = this.meta.title;
      document.title = this.meta.title + ' - 示波器';
      this.updateTimelineLimits(this.meta.totalColumns);
      this.targetInput.value = String(initialTargetPointCount(this.meta.totalColumns, this.simplifyStep()));
      this.rangeStartInput.value = '1';
      this.rangeEndInput.value = String(this.meta.totalColumns);
      this.renderSignalRows();
      this.updateCursorControls();
      this.updateMeasurements();
      this.updateLayout();
      this.setStatus('正在绘制首屏波形');
      await this.requestWindow();
      if (this.destroyed) return;
      await this.updateCursorReadout();
      if (this.destroyed) return;
      this.updateDraftState();
      this.setStatus('示波器数据已就绪');
      this.log('scope-view', {
        phase: 'ready',
        waveId: this.document.name,
        rows: this.meta.rows.length,
        totalColumns: this.meta.totalColumns,
        startupElapsedMs: scopeStartupElapsedMs()
      });
      this.scheduleInitialSimplify();
    }

    buildShell() {
      const normalApp = document.getElementById('app');
      if (normalApp) normalApp.setAttribute('aria-hidden', 'true');
      const root = document.createElement('div');
      root.className = 'scope-app';
      root.id = 'scope-app';
      const buildPresetButtons = (presets, attribute, label) => presets.map((preset) => `
        <button type="button" class="scope-color-preset"
            ${attribute}="${preset.value}"
            style="--scope-preset-color:${preset.value}"
            title="${escapeHtml(preset.name)}"
            aria-label="${escapeHtml(label)}：${escapeHtml(preset.name)}"
            aria-pressed="false"></button>
      `).join('');
      const waveColorPresetButtons = buildPresetButtons(
        COLOR_PRESETS,
        'data-scope-wave-color',
        '波形颜色'
      );
      const rowBackgroundPresetButtons = buildPresetButtons(
        BACKGROUND_COLOR_PRESETS,
        'data-scope-row-background',
        '整行背景'
      );
      const columnBackgroundPresetButtons = buildPresetButtons(
        BACKGROUND_COLOR_PRESETS,
        'data-scope-column-background',
        '选区背景'
      );
      root.innerHTML = `
        <header class="scope-toolbar">
          <div class="scope-title-block">
            <strong id="scope-title">示波器</strong>
            <span id="scope-library-name"></span>
          </div>
          <div class="scope-toolbar-group" aria-label="视图控制">
            <button type="button" class="scope-command-btn" id="scope-import-preset"
                title="与来源波形图共用预设配置，确认导入后同步更新来源图" disabled>导入波形预设</button>
            <button type="button" class="scope-command-btn" id="scope-compare">比较示波器</button>
            <button type="button" class="scope-command-btn" id="scope-signal-filter" aria-haspopup="dialog">信号筛选</button>
            <button type="button" class="scope-command-btn" id="scope-add-signal"
                title="新增一个仅在当前网页会话保留的空波形" disabled>新增波形</button>
            <button type="button" class="scope-command-btn" id="scope-add-multi-wave"
                title="新增一个叠加显示多个现有信号的模拟波形" disabled>新增多波形</button>
            <button type="button" class="scope-command-btn" id="scope-delete-signal"
                title="删除当前选中的波形，可通过撤销恢复" disabled>删除波形</button>
            <button type="button" class="scope-command-btn" id="scope-connections"
                aria-pressed="false">连接线</button>
            <button type="button" class="scope-command-btn" id="scope-point-labels"
                aria-pressed="false" title="模拟波形 X/Y 标签；Shift+单击新增，拖动卡片调整位置">标签</button>
          </div>
          <div class="scope-toolbar-group scope-cursor-controls" aria-label="游标工具">
            <span class="scope-toolbar-label">选择游标</span>
            <button type="button" class="scope-cursor-choice" id="scope-cursor-a" aria-pressed="false" aria-keyshortcuts="a" title="选择 / 取消游标 A（a），不跳转视图">A</button>
            <button type="button" class="scope-cursor-choice" id="scope-cursor-b" aria-pressed="false" aria-keyshortcuts="b" title="选择 / 取消游标 B（b），不跳转视图">B</button>
            <button type="button" class="scope-cursor-choice" id="scope-cursor-c" aria-pressed="false" aria-keyshortcuts="c" title="选择游标 C（c），不跳转视图">C</button>
            <span class="scope-cursor-signal" id="scope-cursor-signal"></span>
            <label>跳转
              <input type="text" id="scope-cursor-jump" placeholder="1,2 或 &gt;=1 and &lt;=2"
                  aria-label="游标跳转值或条件"
                  title="留空跳到任意变化边沿；支持 and、or、&amp;&amp;、||；逗号表示连续 cycle 条件" disabled>
            </label>
            <button type="button" class="scope-icon-btn scope-small-icon" id="scope-cursor-prev"
                title="跳到上一个匹配边沿（左方向键 / 鼠标上侧键）" aria-label="跳到上一个匹配边沿" disabled>◀</button>
            <button type="button" class="scope-icon-btn scope-small-icon" id="scope-cursor-next"
                title="跳到下一个匹配边沿（右方向键 / 鼠标下侧键）" aria-label="跳到下一个匹配边沿" disabled>▶</button>
          </div>
          <div class="scope-toolbar-group scope-cursor-locate-controls" aria-label="跳转到游标">
            <span class="scope-toolbar-label">跳转到游标</span>
            <button type="button" class="scope-command-btn scope-cursor-locate" data-scope-locate-cursor="A"
                aria-keyshortcuts="Shift+A" title="跳转到游标 A（Shift+A）" disabled><b>A</b><span>未设置</span></button>
            <button type="button" class="scope-command-btn scope-cursor-locate" data-scope-locate-cursor="B"
                aria-keyshortcuts="Shift+B" title="跳转到游标 B（Shift+B）" disabled><b>B</b><span>未设置</span></button>
            <button type="button" class="scope-command-btn scope-cursor-locate" data-scope-locate-cursor="C"
                aria-keyshortcuts="Shift+C" title="跳转到游标 C（Shift+C）" disabled><b>C</b><span>未设置</span></button>
          </div>
          <div class="scope-toolbar-group scope-simplify-controls">
            <label>方法
              <select id="scope-method">
                <option value="event-preserving">事件与峰谷保留</option>
                <option value="transitions">跳变优先</option>
                <option value="uniform">均匀采样</option>
                <option value="lttb">趋势与峰值</option>
              </select>
            </label>
            <label>目标点数
              <input type="number" id="scope-target-points" min="2" step="1" value="100">
            </label>
            <label>起始列
              <input type="number" id="scope-range-start" min="1" step="1" value="1">
            </label>
            <label>结束列
              <input type="number" id="scope-range-end" min="1" step="1" value="1">
            </label>
            <button type="button" class="scope-command-btn" id="scope-use-view">使用当前窗口</button>
            <button type="button" class="scope-command-btn scope-primary" id="scope-simplify">生成简化实例</button>
          </div>
          <div class="scope-toolbar-group scope-save-controls">
            <label class="scope-title-input-label">实例标题
              <input type="text" id="scope-output-title">
            </label>
            <span class="scope-draft-state" id="scope-draft-state">已保存</span>
            <button type="button" class="scope-command-btn scope-primary"
                id="scope-save-source" disabled>保存修改</button>
            <button type="button" class="scope-command-btn" id="scope-save-instance">保存为展示实例</button>
            <button type="button" class="scope-command-btn" id="scope-open-normal">普通编辑</button>
          </div>
        </header>
        <main class="scope-workspace">
          <aside class="scope-signal-column">
            <div class="scope-signal-heading">
              <span>信号</span>
              <span>显示</span>
            </div>
            <div class="scope-signal-scroll" id="scope-signal-scroll">
              <div id="scope-signal-list" class="${firefox || webKit ? 'scope-buffered-signals' : ''}"></div>
            </div>
            <div class="scope-overview-label">
              <div class="scope-overview-label-header">
                <strong>全局预览</strong>
                <div class="scope-overview-zoom-controls" aria-label="全局预览缩放">
                  <button type="button"
                      class="scope-icon-btn scope-overview-zoom-btn"
                      id="scope-zoom-in" title="放大" aria-label="放大全局预览">+</button>
                  <button type="button"
                      class="scope-icon-btn scope-overview-zoom-btn"
                      id="scope-zoom-out" title="缩小" aria-label="缩小全局预览">−</button>
                  <button type="button"
                      class="scope-command-btn scope-overview-fit-btn"
                      id="scope-fit">适应全局</button>
                </div>
              </div>
              <div class="scope-overview-label-footer">
                <span>拖动定位</span>
                <button type="button" class="scope-command-btn scope-overview-fit-btn"
                    id="scope-expand-all" title="恢复所有已收起的信号行" disabled>全部展开</button>
                <button type="button" class="scope-command-btn scope-overview-fit-btn"
                    id="scope-fit-cursors" title="显示 A、B 游标之间的区域">适应游标</button>
                <button type="button" class="scope-command-btn scope-overview-fit-btn"
                    id="scope-fit-selection" title="显示当前框选区域（快捷键 Z）"
                    aria-keyshortcuts="Z">适应选区</button>
              </div>
            </div>
          </aside>
          <section class="scope-plot-column">
            <canvas class="scope-axis" id="scope-axis" aria-label="时间轴"></canvas>
            <div class="scope-plot-viewport" id="scope-plot-viewport">
              <div class="scope-plot-spacer" id="scope-plot-spacer"></div>
              <canvas class="scope-plot" id="scope-plot" tabindex="0" aria-label="示波器波形区域"></canvas>
            </div>
            <canvas class="scope-overview" id="scope-overview" aria-label="全局波形预览"></canvas>
          </section>
          <span class="scope-filter-loading" role="status">正在载入波形…</span>
        </main>
        <section class="scope-editor-strip">
          <div class="scope-point-editor" id="scope-point-editor">
            <strong>简化点编辑</strong>
            <span id="scope-point-position">单击简化波形选择数据点</span>
            <label>数值
              <input type="text" id="scope-point-value" disabled>
            </label>
            <label>标签
              <input type="text" id="scope-point-label" disabled>
            </label>
            <button type="button" class="scope-command-btn" id="scope-point-apply" disabled>应用</button>
            <button type="button" class="scope-command-btn" id="scope-point-insert" disabled>插入点</button>
            <button type="button" class="scope-command-btn" id="scope-point-delete" disabled>删除点</button>
            <button type="button" class="scope-command-btn" id="scope-point-lock" disabled>保留关键点</button>
            <button type="button" class="scope-icon-btn" id="scope-undo" title="撤销" disabled>↶</button>
            <button type="button" class="scope-icon-btn" id="scope-redo" title="重做" disabled>↷</button>
          </div>
          <div class="scope-measurements" id="scope-measurements">
            <span>A：未设置</span>
            <span>B：未设置</span>
            <strong>B-A：--</strong>
            <span>Cur-A：--</span>
            <span>Cur-B：--</span>
          </div>
        </section>
        <footer class="scope-statusbar">
          <span id="scope-status">初始化</span>
          <span id="scope-metrics"></span>
        </footer>
        <div class="scope-style-popover scope-display-popover" id="scope-display-popover"
            role="dialog" aria-labelledby="scope-display-popover-title" hidden>
          <div class="scope-style-popover-header">
            <strong id="scope-display-popover-title"></strong>
            <button type="button" class="scope-icon-btn scope-small-icon"
                id="scope-display-popover-close" title="关闭" aria-label="关闭显示设置">×</button>
          </div>
          <div class="scope-display-popover-body">
            <div class="scope-delay-fields">
              <label title="当前波形图的公共偏移（cycle）">commDly
                <input id="scope-signal-comm-dly" type="number" min="-10000000" max="10000000" step="0.5" placeholder="0"></label>
              <label title="信号偏移（cycle）">dly
                <input id="scope-signal-dly" type="number" min="-10000000" max="10000000" step="0.5" placeholder="0"></label>
            </div>
            <div class="scope-display-popover-section">
            <span class="scope-display-field-label">波形展示</span>
            <div class="scope-display-mode-options" id="scope-display-mode-options"
                role="group" aria-label="波形展示类型">
              <button type="button" data-scope-display-mode="bus">总线</button>
              <button type="button" data-scope-display-mode="analog">模拟</button>
              <button type="button" id="scope-formula-toggle" aria-pressed="false">公式</button>
            </div>
          </div>
          <div class="scope-analog-settings scope-bus-settings" id="scope-signal-bus-settings"
              hidden>
            <label>
              <span>显示进制</span>
              <select id="scope-signal-bus-radix" aria-label="当前总线的显示进制">
                <option value="2">二进制（BIN）</option>
                <option value="8">八进制（OCT）</option>
                <option value="10">十进制（DEC）</option>
                <option value="16">十六进制（HEX）</option>
              </select>
            </label>
            <div class="scope-analog-number-fields">
              <label>
                <span>位宽</span>
                <input type="number" id="scope-signal-bus-width"
                    min="1" max="65536" step="1" value="32">
              </label>
              <div class="scope-bus-signed-field">
                <span>数值类型</span>
                <div class="scope-display-mode-options scope-bus-signed-options"
                    id="scope-signal-bus-signed" role="group" aria-label="总线有无符号">
                  <button type="button" data-scope-bus-signed="false">无符号</button>
                  <button type="button" data-scope-bus-signed="true">有符号</button>
                </div>
              </div>
            </div>
          </div>
          <div class="scope-analog-settings" id="scope-signal-analog-settings">
            <label>
              <span>模拟类型</span>
              <select id="scope-signal-analog-type" aria-label="当前信号的模拟数据类型">
                <option value="unsigned">无符号整数</option>
                <option value="signed">有符号整数</option>
                <option value="ufixed">无符号定点</option>
                <option value="sfixed">有符号定点</option>
                <option value="float">浮点数</option>
              </select>
            </label>
            <div class="scope-analog-interpolation-field">
              <span>绘制方式</span>
              <div class="scope-display-mode-options scope-analog-interpolation-options"
                  id="scope-signal-analog-interpolation" role="group"
                  aria-label="当前信号的模拟波形绘制方式">
                <button type="button" data-scope-analog-interpolation="continuous">连续</button>
                <button type="button" data-scope-analog-interpolation="discrete">离散</button>
              </div>
            </div>
            <div class="scope-analog-number-fields">
              <label>
                <span>位宽</span>
                <input type="number" id="scope-signal-analog-width"
                    min="1" max="64" step="1" value="32">
              </label>
              <label>
                <span>小数位</span>
                <input type="number" id="scope-signal-analog-fraction"
                    min="0" max="63" step="1" value="0">
              </label>
            </div>
          </div>
          <div class="scope-analog-settings" id="scope-signal-analog-range-settings" hidden>
            <div class="scope-analog-number-fields">
              <label><span>最小值</span><input type="number" id="scope-signal-analog-min" step="any"
                  aria-label="模拟显示最小值" aria-describedby="scope-signal-analog-range-error"></label>
              <label><span>最大值</span><input type="number" id="scope-signal-analog-max" step="any"
                  aria-label="模拟显示最大值" aria-describedby="scope-signal-analog-range-error"></label>
            </div>
            <p class="scope-field-error" id="scope-signal-analog-range-error" role="alert" hidden></p>
          </div>
          <div class="scope-multi-wave-settings" id="scope-multi-wave-settings" hidden>
            <span class="scope-display-field-label">叠加信号</span>
            <div class="scope-multi-wave-source-list" id="scope-multi-wave-source-list"
                role="group" aria-label="选择需要叠加显示的现有信号"></div>
            <div class="scope-multi-wave-feedback" id="scope-multi-wave-feedback"
                aria-live="polite"></div>
            <details class="scope-formula-json scope-multi-wave-json">
              <summary>multiWave JSON 预览</summary>
              <pre id="scope-multi-wave-json-preview"></pre>
            </details>
            <div class="scope-multi-wave-actions">
              <button type="button" class="scope-command-btn scope-primary"
                  id="scope-multi-wave-apply">应用</button>
              <button type="button" class="scope-command-btn"
                  id="scope-multi-wave-copy-json">复制 JSON</button>
            </div>
          </div>
          <div class="scope-formula-settings" id="scope-formula-settings" hidden>
            <div class="scope-formula-dependencies">
              <span class="scope-display-field-label">依赖库</span>
              <span class="scope-formula-library" data-scope-formula-library="math">math</span>
              <span class="scope-formula-library" data-scope-formula-library="cmath">cmath</span>
              <span class="scope-formula-library" data-scope-formula-library="numpy">numpy</span>
            </div>
            <div class="scope-formula-variable-tools">
              <button type="button" class="scope-command-btn" id="scope-formula-insert-variable"
                  aria-haspopup="dialog" aria-expanded="false">
                插入变量
              </button>
              <div class="scope-formula-variable-picker" id="scope-formula-variable-picker"
                  role="dialog" aria-label="选择要插入的信号" hidden>
                <div class="scope-formula-variable-picker-header">
                  <strong>选择信号</strong>
                  <button type="button" class="scope-icon-btn scope-small-icon"
                      id="scope-formula-variable-picker-close" title="关闭"
                      aria-label="关闭变量选择">×</button>
                </div>
                <input type="search" id="scope-formula-variable-search"
                    placeholder="筛选信号名" aria-label="筛选信号名">
                <div class="scope-formula-variable-list" id="scope-formula-variable-list"></div>
              </div>
            </div>
            <label class="scope-formula-field">
              <span>0 cycle</span>
              <textarea id="scope-formula-cycle0" rows="3" spellcheck="false"
                  placeholder="例如：math.sin({Signal1})；留空不计算该时刻"></textarea>
              <code class="scope-formula-highlight" id="scope-formula-cycle0-highlight"></code>
            </label>
            <label class="scope-formula-field">
              <span>0.5 cycle</span>
              <textarea id="scope-formula-cycle05" rows="3" spellcheck="false"
                  placeholder="留空不计算该时刻"></textarea>
              <code class="scope-formula-highlight" id="scope-formula-cycle05-highlight"></code>
            </label>
            <div class="scope-formula-feedback" id="scope-formula-feedback" aria-live="polite"></div>
            <div class="scope-formula-preview-values" id="scope-formula-preview-values"></div>
            <details class="scope-formula-python">
              <summary>转换后的 Python 代码</summary>
              <pre id="scope-formula-python-preview"></pre>
            </details>
            <details class="scope-formula-json">
              <summary id="scope-formula-json-summary">公式 JSON 预览</summary>
              <pre id="scope-formula-json-preview"></pre>
            </details>
          </div>
          </div>
          <div class="scope-formula-actions">
            <button type="button" class="scope-command-btn scope-primary" id="scope-formula-apply">
              应用
            </button>
            <button type="button" class="scope-command-btn" id="scope-formula-copy-json">
              复制 JSON
            </button>
          </div>
        </div>
        <div class="scope-style-popover" id="scope-style-popover" role="dialog"
            aria-label="信号颜色设置" hidden>
          <div class="scope-style-popover-header">
            <strong id="scope-style-popover-title"></strong>
            <button type="button" class="scope-icon-btn scope-small-icon"
                id="scope-style-popover-close" title="关闭" aria-label="关闭颜色设置">×</button>
          </div>
          <div class="scope-style-popover-row">
            <span>波形颜色</span>
            <div class="scope-color-presets" id="scope-wave-color-presets"
                role="group" aria-label="波形预设颜色">${waveColorPresetButtons}</div>
            <button type="button" class="scope-icon-btn scope-small-icon" id="scope-wave-color-reset"
                title="恢复自动波形颜色" aria-label="恢复自动波形颜色">↺</button>
          </div>
          <div class="scope-style-popover-row">
            <span>整行背景</span>
            <div class="scope-color-presets scope-background-presets"
                id="scope-row-background-presets"
                role="group" aria-label="整行背景预设颜色">${rowBackgroundPresetButtons}</div>
            <button type="button" class="scope-icon-btn scope-small-icon" id="scope-row-background-clear"
              title="清除整行背景色" aria-label="清除整行背景色">×</button>
          </div>
          <div class="scope-style-popover-row">
            <span>选区背景</span>
            <div class="scope-color-presets scope-background-presets"
                id="scope-column-background-presets"
                role="group" aria-label="选区背景预设颜色">${columnBackgroundPresetButtons}</div>
            <button type="button" class="scope-icon-btn scope-small-icon"
                id="scope-column-background-clear"
                title="清除选区背景色" aria-label="清除选区背景色">×</button>
          </div>
          <p class="scope-column-background-summary"
              id="scope-column-background-summary"></p>
        </div>
      `;
      document.body.appendChild(root);
      const bootstrap = document.getElementById('scope-bootstrap');
      if (bootstrap) bootstrap.remove();
      document.documentElement.classList.remove('scope-bootstrap-document');
      this.log('scope-startup', {
        phase: 'shell-visible',
        elapsedMs: scopeStartupElapsedMs()
      });

      this.root = root;
      this.workspace = root.querySelector('.scope-workspace');
      this.titleEl = root.querySelector('#scope-title');
      this.libraryNameEl = root.querySelector('#scope-library-name');
      this.signalScroll = root.querySelector('#scope-signal-scroll');
      this.signalList = root.querySelector('#scope-signal-list');
      this.plotViewport = root.querySelector('#scope-plot-viewport');
      this.plotSpacer = root.querySelector('#scope-plot-spacer');
      this.axisCanvas = root.querySelector('#scope-axis');
      this.plotCanvas = root.querySelector('#scope-plot');
      this.preparePlotCanvas(this.plotCanvas);
      this.overviewCanvas = root.querySelector('#scope-overview');
      this.preparePlotCanvas(this.overviewCanvas);
      this.expandAllRowsButton = root.querySelector('#scope-expand-all');
      this.methodSelect = root.querySelector('#scope-method');
      this.targetInput = root.querySelector('#scope-target-points');
      this.rangeStartInput = root.querySelector('#scope-range-start');
      this.rangeEndInput = root.querySelector('#scope-range-end');
      this.outputTitleInput = root.querySelector('#scope-output-title');
      this.connectionButton = root.querySelector('#scope-connections');
      this.addSignalButton = root.querySelector('#scope-add-signal');
      this.addMultiWaveButton = root.querySelector('#scope-add-multi-wave');
      this.deleteSignalButton = root.querySelector('#scope-delete-signal');
      this.cursorAButton = root.querySelector('#scope-cursor-a');
      this.cursorBButton = root.querySelector('#scope-cursor-b');
      this.cursorCButton = root.querySelector('#scope-cursor-c');
      this.cursorLocateButtons = Array.from(root.querySelectorAll('[data-scope-locate-cursor]'));
      this.cursorSignalEl = root.querySelector('#scope-cursor-signal');
      this.cursorJumpInput = root.querySelector('#scope-cursor-jump');
      this.cursorPrevButton = root.querySelector('#scope-cursor-prev');
      this.cursorNextButton = root.querySelector('#scope-cursor-next');
      this.displayPopover = root.querySelector('#scope-display-popover');
      this.displayPopoverTitle = root.querySelector('#scope-display-popover-title');
      this.delayInputs = {
        commDly: root.querySelector('#scope-signal-comm-dly'),
        dly: root.querySelector('#scope-signal-dly')
      };
      this.displayPopoverCloseButton = root.querySelector('#scope-display-popover-close');
      this.displayModeOptions = root.querySelector('#scope-display-mode-options');
      this.formulaToggleButton = root.querySelector('#scope-formula-toggle');
      this.formulaSettings = root.querySelector('#scope-formula-settings');
      this.formulaCycle0Input = root.querySelector('#scope-formula-cycle0');
      this.formulaCycle05Input = root.querySelector('#scope-formula-cycle05');
      this.formulaCycle0Highlight = root.querySelector('#scope-formula-cycle0-highlight');
      this.formulaCycle05Highlight = root.querySelector('#scope-formula-cycle05-highlight');
      this.formulaInsertVariableButton = root.querySelector('#scope-formula-insert-variable');
      this.formulaVariablePicker = root.querySelector('#scope-formula-variable-picker');
      this.formulaVariablePickerCloseButton = root.querySelector('#scope-formula-variable-picker-close');
      this.formulaVariableSearch = root.querySelector('#scope-formula-variable-search');
      this.formulaVariableList = root.querySelector('#scope-formula-variable-list');
      this.formulaFeedback = root.querySelector('#scope-formula-feedback');
      this.formulaPreviewValues = root.querySelector('#scope-formula-preview-values');
      this.formulaPythonPreview = root.querySelector('#scope-formula-python-preview');
      this.formulaJsonSummary = root.querySelector('#scope-formula-json-summary');
      this.formulaJsonPreview = root.querySelector('#scope-formula-json-preview');
      this.formulaApplyButton = root.querySelector('#scope-formula-apply');
      this.formulaCopyButton = root.querySelector('#scope-formula-copy-json');
      this.signalBusSettings = root.querySelector('#scope-signal-bus-settings');
      this.signalBusRadixSelect = root.querySelector('#scope-signal-bus-radix');
      this.signalBusWidthInput = root.querySelector('#scope-signal-bus-width');
      this.signalBusSignedOptions = root.querySelector('#scope-signal-bus-signed');
      this.signalAnalogSettings = root.querySelector('#scope-signal-analog-settings');
      this.signalAnalogTypeSelect = root.querySelector('#scope-signal-analog-type');
      this.signalAnalogInterpolationOptions = root.querySelector('#scope-signal-analog-interpolation');
      this.signalAnalogWidthInput = root.querySelector('#scope-signal-analog-width');
      this.signalAnalogFractionInput = root.querySelector('#scope-signal-analog-fraction');
      this.signalAnalogRangeSettings = root.querySelector('#scope-signal-analog-range-settings');
      this.signalAnalogMinInput = root.querySelector('#scope-signal-analog-min');
      this.signalAnalogMaxInput = root.querySelector('#scope-signal-analog-max');
      this.signalAnalogRangeError = root.querySelector('#scope-signal-analog-range-error');
      this.multiWaveSettings = root.querySelector('#scope-multi-wave-settings');
      this.multiWaveSourceList = root.querySelector('#scope-multi-wave-source-list');
      this.multiWaveFeedback = root.querySelector('#scope-multi-wave-feedback');
      this.multiWaveJsonPreview = root.querySelector('#scope-multi-wave-json-preview');
      this.multiWaveApplyButton = root.querySelector('#scope-multi-wave-apply');
      this.multiWaveCopyButton = root.querySelector('#scope-multi-wave-copy-json');
      this.stylePopover = root.querySelector('#scope-style-popover');
      this.stylePopoverTitle = root.querySelector('#scope-style-popover-title');
      this.stylePopoverCloseButton = root.querySelector('#scope-style-popover-close');
      this.waveColorPresets = root.querySelector('#scope-wave-color-presets');
      this.waveColorResetButton = root.querySelector('#scope-wave-color-reset');
      this.rowBackgroundPresets = root.querySelector('#scope-row-background-presets');
      this.rowBackgroundClearButton = root.querySelector('#scope-row-background-clear');
      this.columnBackgroundPresets = root.querySelector('#scope-column-background-presets');
      this.columnBackgroundClearButton = root.querySelector('#scope-column-background-clear');
      this.columnBackgroundSummary = root.querySelector('#scope-column-background-summary');
      this.statusEl = root.querySelector('#scope-status');
      this.metricsEl = root.querySelector('#scope-metrics');
      this.measurementsEl = root.querySelector('#scope-measurements');
      this.pointPositionEl = root.querySelector('#scope-point-position');
      this.pointValueInput = root.querySelector('#scope-point-value');
      this.pointLabelInput = root.querySelector('#scope-point-label');
      this.pointApplyButton = root.querySelector('#scope-point-apply');
      this.pointInsertButton = root.querySelector('#scope-point-insert');
      this.pointDeleteButton = root.querySelector('#scope-point-delete');
      this.pointLockButton = root.querySelector('#scope-point-lock');
      this.undoButton = root.querySelector('#scope-undo');
      this.redoButton = root.querySelector('#scope-redo');
      this.saveSourceButton = root.querySelector('#scope-save-source');
      this.draftStateEl = root.querySelector('#scope-draft-state');
      this.libraryNameEl.textContent = this.adapter.libraryName || '';
    }

    bindEvents() {
      this.pointLabels.attach();
      const importPresetButton = this.root.querySelector('#scope-import-preset');
      importPresetButton.disabled = typeof this.adapter.importCollection !== 'function';
      importPresetButton.addEventListener('click', async () => {
        if (!this.meta || this.saveInFlight || this.destroyed) return;
        if (this.dataDraftDirty && !global.confirm('重新导入会替换当前未保存的数据编辑，是否继续？')) return;
        importPresetButton.disabled = true;
        this.closeDisplayPopover();
        this.closeStylePopover();
        try {
          this.persistTransientFormulaState({ comparison: false });
          await this.adapter.importCollection();
        } catch (error) {
          this.setStatus('打开预设导入失败：' + (error.message || String(error)));
          this.log('collection-import', { phase: 'scope-open-error', message: error.message || String(error) });
        } finally {
          if (!this.destroyed) importPresetButton.disabled = false;
        }
      });
      this.root.querySelector('#scope-zoom-in').addEventListener('click', () => this.zoom(0.5));
      this.root.querySelector('#scope-zoom-out').addEventListener('click', () => this.zoom(2));
      this.root.querySelector('#scope-fit').addEventListener('click', () => this.fit());
      this.root.querySelector('#scope-fit-cursors').addEventListener('click', () => {
        this.fitToCursors();
      });
      this.root.querySelector('#scope-fit-selection').addEventListener('click', () => {
        this.fitToSelection();
      });
      this.expandAllRowsButton.addEventListener('click', () => this.expandAllRows());
      this.addSignalButton.addEventListener('click', () => {
        void this.addTransientSignal();
      });
      this.addMultiWaveButton.addEventListener('click', () => {
        void this.addTransientMultiWaveSignal();
      });
      this.deleteSignalButton.addEventListener('click', () => {
        void this.deleteActiveSignal();
      });
      this.connectionButton.addEventListener('click', () => this.toggleConnectionMode());
      this.cursorAButton.addEventListener('click', () => this.toggleActiveCursor('A'));
      this.cursorBButton.addEventListener('click', () => this.toggleActiveCursor('B'));
      this.cursorCButton.addEventListener('click', () => this.selectCursorC());
      this.navigateActiveCursor = this.createCursorNavigator(
        () => this.cursorNavigationSequence, (direction, count) => this.jumpActiveCursor(direction, count)
      );
      this.cursorLocateButtons.forEach(button => button.addEventListener('click', () => {
        this.locateCursor(button.dataset.scopeLocateCursor);
      }));
      this.cursorPrevButton.addEventListener('click', () => {
        void this.navigateActiveCursor(-1);
      });
      this.cursorNextButton.addEventListener('click', () => {
        void this.navigateActiveCursor(1);
      });
      this.cursorJumpInput.addEventListener('input', () => this.cancelCursorLookup());
      this.cursorJumpInput.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' || event.defaultPrevented || event.isComposing || event.keyCode === 229
            || event.ctrlKey || event.metaKey || event.altKey) return;
        event.preventDefault();
        void this.navigateActiveCursor(event.shiftKey ? -1 : 1);
      });
      this.displayPopoverCloseButton.addEventListener('click', () => {
        this.closeDisplayPopover(true);
      });
      Object.values(this.delayInputs).forEach((input) => {
        input.addEventListener('change', () => { void this.applySignalDelays(); });
        input.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            input.blur();
          }
        });
      });
      this.displayModeOptions.addEventListener('click', (event) => {
        const button = event.target.closest('[data-scope-display-mode]');
        if (!button || this.displayControlRow == null) return;
        this.applySignalDisplayMode(this.displayControlRow, button.dataset.scopeDisplayMode);
      });
      this.formulaToggleButton.addEventListener('click', () => {
        void this.toggleSignalFormula();
      });
      this.multiWaveApplyButton.addEventListener('click', () => {
        void this.applyMultiWaveSelection();
      });
      this.multiWaveCopyButton.addEventListener('click', () => {
        void this.copyCurrentMultiWaveJson();
      });
      this.multiWaveSourceList.addEventListener('change', () => {
        this.updateMultiWaveDraftPreview();
      });
      this.multiWaveSourceList.addEventListener('input', (event) => {
        if (event.target.matches('[data-scope-multi-wave-scale]')) this.updateMultiWaveDraftPreview();
      });
      const handleFormulaInput = () => {
        this.updateFormulaDraftFromInputs();
      };
      this.formulaCycle0Input.addEventListener('input', handleFormulaInput);
      this.formulaCycle05Input.addEventListener('input', handleFormulaInput);
      [this.formulaCycle0Input, this.formulaCycle05Input].forEach((input) => {
        input.addEventListener('focus', () => {
          this.closeFormulaVariablePicker(false);
          this.formulaEditorActive = true;
          this.rememberFormulaSelection(input);
        });
        input.addEventListener('blur', () => {
          this.rememberFormulaSelection(input);
          this.formulaEditorActive = false;
        });
        ['select', 'keyup', 'mouseup'].forEach((eventName) => {
          input.addEventListener(eventName, () => this.rememberFormulaSelection(input));
        });
        input.addEventListener('keydown', (event) => event.stopPropagation());
      });
      this.formulaInsertVariableButton.addEventListener('click', () => {
        this.toggleFormulaVariablePicker();
      });
      this.formulaVariablePickerCloseButton.addEventListener('click', () => {
        this.closeFormulaVariablePicker();
      });
      this.formulaVariableSearch.addEventListener('input', () => {
        this.renderFormulaVariablePicker();
      });
      this.formulaVariableSearch.addEventListener('keydown', (event) => {
        event.stopPropagation();
        if (event.key !== 'Escape') return;
        event.preventDefault();
        this.closeFormulaVariablePicker(true);
      });
      this.formulaVariableList.addEventListener('click', (event) => {
        const button = event.target.closest('[data-scope-formula-variable-index]');
        if (!button) return;
        const index = Number(button.dataset.scopeFormulaVariableIndex);
        this.insertFormulaVariable(this.formulaVariablePickerNames[index] || '');
      });
      this.formulaApplyButton.addEventListener('click', () => {
        void this.applyCurrentFormulaDraft();
      });
      this.formulaCopyButton.addEventListener('click', () => {
        void this.copyCurrentFormulaJson();
      });
      this.signalBusRadixSelect.addEventListener('change', () => this.applySignalBusFormat());
      this.signalBusWidthInput.addEventListener('change', () => this.applySignalBusFormat());
      this.signalBusSignedOptions.addEventListener('click', (event) => {
        const button = event.target.closest('[data-scope-bus-signed]');
        if (!button) return;
        this.applySignalBusFormat(button.dataset.scopeBusSigned === 'true');
      });
      this.signalAnalogTypeSelect.addEventListener('change', () => this.applySignalAnalogFormat());
      this.signalAnalogWidthInput.addEventListener('change', () => this.applySignalAnalogFormat());
      this.signalAnalogFractionInput.addEventListener('change', () => this.applySignalAnalogFormat());
      [this.signalAnalogMinInput, this.signalAnalogMaxInput].forEach(input => {
        input.addEventListener('change', () => this.applySignalAnalogRange());
        input.addEventListener('keydown', event => {
          if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); this.applySignalAnalogRange(); }
        });
      });
      this.signalAnalogInterpolationOptions.addEventListener('click', (event) => {
        const button = event.target.closest('[data-scope-analog-interpolation]');
        if (!button) return;
        this.applySignalAnalogFormat(button.dataset.scopeAnalogInterpolation);
      });
      this.waveColorPresets.addEventListener('click', (event) => {
        const button = event.target.closest('[data-scope-wave-color]');
        if (!button || button.disabled) return;
        this.applyWaveColor(button.dataset.scopeWaveColor);
      });
      this.waveColorResetButton.addEventListener('click', () => this.resetWaveColor());
      this.rowBackgroundPresets.addEventListener('click', (event) => {
        const button = event.target.closest('[data-scope-row-background]');
        if (!button || button.disabled) return;
        this.applyRowBackground(button.dataset.scopeRowBackground);
      });
      this.rowBackgroundClearButton.addEventListener('click', () => this.clearRowBackground());
      this.stylePopoverCloseButton.addEventListener('click', () => this.closeStylePopover());
      this.columnBackgroundPresets.addEventListener('click', (event) => {
        const button = event.target.closest('[data-scope-column-background]');
        if (!button || button.disabled) return;
        this.columnBackgroundColor = button.dataset.scopeColumnBackground;
        this.updateStyleControls();
        this.applyColumnBackground(false);
      });
      this.columnBackgroundClearButton.addEventListener('click', () => {
        this.applyColumnBackground(true);
      });
      this.root.querySelector('#scope-use-view').addEventListener('click', () => this.useCurrentViewRange());
      this.root.querySelector('#scope-simplify').addEventListener('click', () => this.runSimplify(true));
      this.methodSelect.addEventListener('change', () => {
        if (!this.meta) return;
        const wasFull = this.targetInput.value === this.targetInput.max;
        this.updateTimelineLimits(this.meta.totalColumns);
        if (wasFull || Number(this.targetInput.value) > Number(this.targetInput.max)) {
          this.targetInput.value = this.targetInput.max;
        }
      });
      this.root.querySelector('#scope-save-instance').addEventListener('click', () => this.saveInstance());
      this.saveSourceButton.addEventListener('click', () => this.saveChanges());
      this.root.querySelector('#scope-open-normal').addEventListener('click', () => this.adapter.openNormalView());
      const filterButton = this.root.querySelector('#scope-signal-filter');
      filterButton.addEventListener('click', () => {
        if (!this.meta) return;
        this.signalFilterDialog = global.VisualWaveDromScopeSignalFilter.open(
          filterButton, this.filterSignals(), this.filteredSignalIds,
          (ids, prepared) => this.applySignalFilter(ids, prepared),
          { prepare: ids => this.prepareSignalFilter(ids), onClose: () => { this.signalFilterDialog = null; } }
        );
      });
      this.root.querySelector('#scope-compare').addEventListener('click', () => {
        if (!this.meta || this.formulaRefreshInFlight || this.formulaApplyInFlight) {
          this.setStatus('请等待当前公式计算完成后再比较');
          return;
        }
        if (!this.comparison) this.comparison = new global.VisualWaveDromScopeComparison(this);
        void this.comparison.open();
      });
      this.pointApplyButton.addEventListener('click', () => this.applySelectedPoint());
      this.pointInsertButton.addEventListener('click', () => this.insertSelectedPoint());
      this.pointDeleteButton.addEventListener('click', () => this.deleteSelectedPoint());
      this.pointLockButton.addEventListener('click', () => this.toggleSelectedPointLock());
      this.undoButton.addEventListener('click', () => { void this.undo(); });
      this.redoButton.addEventListener('click', () => { void this.redo(); });

      this.signalList.addEventListener('pointerdown', (event) => {
        if (event.button !== 0 || event.isPrimary === false || this.rowResize
            || this.signalRowDrag || this.multiWaveLegendDrag) return;
        const legendItem = event.target.closest('[data-scope-multi-wave-legend-item]');
        if (legendItem) {
          this.startMultiWaveLegendDrag(event, legendItem);
          return;
        }
        const handle = event.target.closest('[data-scope-row-resize]');
        if (handle) {
          this.startRowResize(event, handle);
          return;
        }
        const dragTarget = event.target.closest('[data-scope-row-drag]');
        if (dragTarget) this.startSignalRowDrag(event, dragTarget);
      });
      this.signalList.addEventListener('pointermove', (event) => {
        this.moveMultiWaveLegendDrag(event);
        this.moveRowResize(event);
        this.moveSignalRowDrag(event);
      });
      this.signalList.addEventListener('pointerup', (event) => {
        this.finishMultiWaveLegendDrag(event, false);
        this.finishRowResize(event);
        this.finishSignalRowDrag(event, false);
      });
      this.signalList.addEventListener('pointercancel', (event) => {
        this.finishMultiWaveLegendDrag(event, true);
        this.finishRowResize(event, true);
        this.finishSignalRowDrag(event, true);
      });
      const ownerDocument = this.root.ownerDocument || document;
      ownerDocument.addEventListener('pointerup', (event) => {
        this.finishMultiWaveLegendDrag(event, false);
      }, true);
      ownerDocument.addEventListener('pointercancel', (event) => {
        this.finishMultiWaveLegendDrag(event, true);
      }, true);
      this.signalList.addEventListener('lostpointercapture', (event) => {
        this.finishRowResize(event, true);
        if (this.multiWaveLegendDrag
            && this.multiWaveLegendDrag.pointerId === event.pointerId) {
          const drag = this.multiWaveLegendDrag;
          this.log('scope-multi-wave-legend', {
            phase: 'capture-lost',
            rowId: drag.rowId,
            sourceName: drag.sourceName,
            started: drag.started
          });
          this.finishMultiWaveLegendDrag(event, true);
        }
        if (this.signalRowDrag && this.signalRowDrag.pointerId === event.pointerId) {
          this.finishSignalRowDrag(event, true);
        }
      });
      this.signalList.addEventListener('pointerover', (event) => {
        const item = event.target.closest('[data-scope-multi-wave-legend-item]');
        const related = event.relatedTarget;
        if (!item || (related && related.nodeType && item.contains(related))) return;
        this.setMultiWaveLegendHover(item);
      });
      this.signalList.addEventListener('pointerout', (event) => {
        const item = event.target.closest('[data-scope-multi-wave-legend-item]');
        const related = event.relatedTarget;
        if (!item || (related && related.nodeType && item.contains(related))) return;
        this.clearMultiWaveLegendHover(item);
      });
      this.signalList.addEventListener('click', (event) => {
        const clickTime = global.performance && typeof global.performance.now === 'function'
          ? global.performance.now()
          : Date.now();
        const legendItem = event.target.closest('[data-scope-multi-wave-legend-item]');
        if (legendItem) {
          event.preventDefault();
          event.stopPropagation();
          if (clickTime < this.suppressMultiWaveLegendClickUntil) {
            this.suppressMultiWaveLegendClickUntil = 0;
            return;
          }
          this.toggleMultiWaveLegendSource(legendItem);
          return;
        }
        if (clickTime < this.suppressSignalRowClickUntil) {
          event.preventDefault();
          event.stopPropagation();
          this.suppressSignalRowClickUntil = 0;
          return;
        }
        const arrayToggle = event.target.closest('[data-scope-toggle-array]');
        if (arrayToggle) {
          this.toggleArrayGroup(Number(arrayToggle.dataset.scopeToggleArray));
          return;
        }
        const rowToggle = event.target.closest('[data-scope-toggle-row]');
        if (rowToggle) {
          event.preventDefault();
          event.stopPropagation();
          this.toggleRowCollapsed(Number(rowToggle.dataset.scopeToggleRow));
          return;
        }
        const displayButton = event.target.closest('[data-scope-display-row]');
        if (displayButton) {
          event.preventDefault();
          this.openDisplayPopover(Number(displayButton.dataset.scopeDisplayRow), displayButton);
          return;
        }
        const swatch = event.target.closest('[data-scope-swatch-row]');
        if (swatch) {
          event.preventDefault();
          this.openStylePopover(Number(swatch.dataset.scopeSwatchRow), swatch);
          return;
        }
        const nameButton = event.target.closest('[data-scope-name-row]');
        if (nameButton) {
          event.preventDefault();
          const rowIndex = Number(nameButton.dataset.scopeNameRow);
          this.setActiveCursorRow(rowIndex);
          this.beginSignalNameEdit(rowIndex, nameButton);
          return;
        }
        if (event.target.closest('select, [data-scope-row-resize]')) return;
        const row = event.target.closest('[data-scope-signal-row]');
        if (!row) return;
        this.setActiveCursorRow(Number(row.dataset.scopeSignalRow));
      });
      this.signalList.addEventListener('focusin', event => {
        if (event.target.matches('[data-scope-signal-row]')) {
          this.prepareSignalControls(Number(event.target.dataset.scopeSignalRow));
        }
      });
      this.signalList.addEventListener('keydown', (event) => {
        const handle = event.target.closest('[data-scope-row-resize]');
        if (handle && /^(ArrowUp|ArrowDown|Home)$/.test(event.key)) {
          event.preventDefault();
          const rowIndex = Number(handle.dataset.scopeRowResize);
          const previousHeight = this.rowHeight(rowIndex);
          const requestedHeight = event.key === 'Home'
            ? DEFAULT_ROW_HEIGHT
            : previousHeight + (event.key === 'ArrowUp' ? -8 : 8);
          const nextHeight = clamp(
            requestedHeight,
            MIN_ANALOG_ROW_HEIGHT,
            MAX_ANALOG_ROW_HEIGHT
          );
          if (nextHeight !== previousHeight) this.pushHistory();
          const changed = this.setAnalogRowHeight(rowIndex, nextHeight, handle);
          if (changed) this.markDraftDirty('presentation');
          this.setStatus('已将 ' + this.meta.rows[rowIndex].name
            + ' 行高设为 ' + this.rowHeight(rowIndex) + ' px');
          return;
        }
        if (event.key !== 'Enter' && event.key !== ' ') return;
        const row = event.target.closest('[data-scope-signal-row]');
        if (!row || event.target.closest(
          'input, select, button, [data-scope-row-resize]'
        )) return;
        event.preventDefault();
        this.setActiveCursorRow(Number(row.dataset.scopeSignalRow));
      });

      this.plotViewport.addEventListener('scroll', () => {
        // A queued scroll from bringing the clicked row into view can arrive
        // after its popover opened. Only dismiss when the row actually moves.
        if ((this.displayPopoverAnchor || this.stylePopoverAnchor)
            && Math.abs(this.plotViewport.scrollTop - this.rowPopoverScrollTop) > 0.01) {
          this.closeDisplayPopover();
          this.closeStylePopover();
        }
        this.syncVerticalScrollPosition();
        this.scheduleVerticalScrollSync();
      }, { passive: true });
      this.signalScroll.addEventListener('scroll', () => {
        // Tabbing through row controls scrolls the name pane natively.
        if (!this.destroyed && this.signalList.contains(document.activeElement)
            && Math.abs(this.signalScroll.scrollTop - this.plotViewport.scrollTop) >= 1) {
          // A restored name input can scroll its pane after preventScroll.
          // Only a change of keyboard focus should pull the plot along.
          if (this.signalNameEditor?.input === document.activeElement) {
            this.signalScroll.scrollTop = this.plotViewport.scrollTop;
          } else {
            this.setVerticalScrollTop(this.signalScroll.scrollTop);
          }
        }
      }, { passive: true });
      this.signalScroll.addEventListener('wheel', (event) => {
        if (event.ctrlKey || event.metaKey || event.shiftKey) return;
        event.preventDefault();
        const { horizontal, pixels } = this.wheelMotion(event, this.plotViewport.clientWidth, this.plotViewport.clientHeight);
        if (!horizontal && pixels) this.scrollPlotVertically(pixels);
      }, { passive: false });

      this.plotCanvas.addEventListener('pointerdown', (event) => this.onPlotPointerDown(event));
      // Some older input stacks dispatch a middle mousedown without a
      // pointerdown. Never start a second drag after normal pointer capture.
      this.plotCanvas.addEventListener('mousedown', (event) => {
        if (event.button === 1 && !(event.buttons & 1) && !this.drag && !this.destroyed) this.onPlotPointerDown(event);
      });
      this.plotCanvas.addEventListener('pointermove', (event) => this.onPlotPointerMove(event));
      this.plotCanvas.addEventListener('pointerup', (event) => this.onPlotPointerUp(event));
      this.plotCanvas.addEventListener('pointercancel', (event) => this.cancelPlotDrag(event));
      this.plotCanvas.addEventListener('lostpointercapture', (event) => {
        if (this.drag?.pointerId === event.pointerId) this.cancelPlotDrag(event);
      });
      this.plotCanvas.addEventListener('pointerleave', () => {
        if (!this.drag) this.plotCanvas.classList.remove('cursor-hover');
        if (!this.connectionHover || this.drag) return;
        this.connectionHover = null;
        this.draw();
      });
      this.plotCanvas.addEventListener('wheel', (event) => this.onPlotWheel(event), { passive: false });
      this.overviewCanvas.addEventListener('pointerdown', (event) => this.onOverviewPointerDown(event));
      this.overviewCanvas.addEventListener('pointermove', (event) => this.onOverviewPointerMove(event));
      this.overviewCanvas.addEventListener('pointerup', (event) => this.finishOverviewDrag(event, false));
      this.overviewCanvas.addEventListener('pointercancel', (event) => this.finishOverviewDrag(event, true));
      this.overviewCanvas.addEventListener('lostpointercapture', (event) => this.finishOverviewDrag(event, true));
      this.overviewCanvas.addEventListener('wheel', (event) => {
        this.onOverviewWheel(event);
      }, { passive: false });

      this.shortcutEvents = new AbortController();
      const { signal } = this.shortcutEvents;
      this.bindCursorSideButtons(document, direction => {
        if (!this.drag && !this.overviewDrag && !this.signalRowDrag) void this.navigateActiveCursor(direction);
      }, signal);

      global.addEventListener('blur', () => {
        if (this.destroyed) return;
        this.cancelPendingEditDrag();
        if (this.drag) this.cancelPlotDrag(this.drag);
        if (this.overviewDrag) this.finishOverviewDrag(this.overviewDrag, true);
      }, { signal });

      global.addEventListener('keydown', (event) => {
        if (document.getElementById('wave-collection-import-modal')?.hidden === false) return;
        if (this.destroyed || this.root.inert || this.signalFilterDialog) return;
        if (event.key === 'Escape' && (this.rowResize || this.multiWaveLegendDrag)) {
          event.preventDefault();
          this.finishRowResize(null, true);
          this.finishMultiWaveLegendDrag(null, true);
          return;
        }
        if (event.key === 'Escape' && this.signalRowDrag) {
          event.preventDefault();
          this.finishSignalRowDrag(null, true);
          this.setStatus('已取消波形行拖动');
          return;
        }
        if (event.key === 'Escape' && this.formulaVariablePicker
            && !this.formulaVariablePicker.hidden) {
          event.preventDefault();
          this.closeFormulaVariablePicker(true);
          return;
        }
        if (event.key === 'Escape' && this.displayPopover && !this.displayPopover.hidden) {
          event.preventDefault();
          this.closeDisplayPopover(true);
          return;
        }
        if (event.key === 'Escape' && this.stylePopover && !this.stylePopover.hidden) {
          event.preventDefault();
          this.closeStylePopover();
          return;
        }
        if (event.key === 'Escape' && (this.pointLabels.active || this.pointLabels.gesture || this.pointLabels.selectedId)) {
          event.preventDefault(); this.pointLabels.stop(true); this.pointLabels.setMode(false);
          this.pointLabels.selectedId = ''; this.pointLabels.redraw(); return;
        }
        if (event.key === 'Escape' && this.connectionDraftStart) {
          event.preventDefault();
          this.cancelConnectionDraft();
          return;
        }
        if (event.key === 'Escape' && this.selectedConnectionId) {
          event.preventDefault();
          this.selectedConnectionId = '';
          this.draw();
          this.setStatus('已取消连接线选择');
          this.log('scope-connection', { phase: 'selection-clear' });
          return;
        }
        if (event.key === 'Escape' && this.connectionMode) {
          event.preventDefault();
          this.setConnectionMode(false);
          this.setStatus('已退出连接线模式');
          return;
        }
        const target = event.target;
        if (this.isCursorShortcutInput(target)) return;
        if (!event.defaultPrevented && !event.ctrlKey && !event.metaKey && !event.altKey
            && !event.isComposing && /^(a|b|c)$/i.test(event.key)) {
          event.preventDefault();
          if (!event.repeat) {
            if (event.shiftKey) this.locateCursor(event.key.toUpperCase());
            else if (event.key.toLowerCase() === 'c') this.selectCursorC();
            else this.toggleActiveCursor(event.key.toUpperCase());
          }
        } else if (!event.ctrlKey && !event.metaKey && !event.altKey
            && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
          event.preventDefault();
          void this.navigateActiveCursor(event.key === 'ArrowLeft' ? -1 : 1);
        } else if (!event.ctrlKey && !event.metaKey && !event.altKey
            && event.key.toLowerCase() === 'z' && target === this.plotCanvas) {
          event.preventDefault();
          this.fitToSelection();
        } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
          event.preventDefault();
          if (event.shiftKey) void this.redo();
          else void this.undo();
        } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'y') {
          event.preventDefault();
          void this.redo();
        } else if (event.key === 'Delete' && !event.ctrlKey && !event.metaKey
            && !event.altKey && !event.isComposing && !event.repeat) {
          event.preventDefault();
          // Measurement tools must not fall through to deleting a signal.
          const measuring = this.connectionMode || this.pointLabels.active;
          if (this.connectionDraftStart) this.cancelConnectionDraft();
          else if (!measuring && this.signalList.contains(target)) void this.deleteActiveSignal();
          else if (this.pointLabels.selectedVisible()) this.pointLabels.deleteSelected();
          else if (this.selectedConnectionId) this.deleteSelectedConnection();
          else if (measuring) return;
          else if (this.selectedPoint) this.deleteSelectedPoint();
          else void this.deleteActiveSignal();
        }
      }, { signal });

      this.root.addEventListener('pointerdown', (event) => {
        if (event.button === 3 || event.button === 4) return;
        if (this.formulaVariablePicker && !this.formulaVariablePicker.hidden
            && !this.formulaVariablePicker.contains(event.target)
            && event.target !== this.formulaInsertVariableButton) {
          this.closeFormulaVariablePicker(false);
        }
        if (this.displayPopover && !this.displayPopover.hidden
            && !this.displayPopover.contains(event.target)
            && !event.target.closest('[data-scope-display-row]')) {
          this.closeDisplayPopover();
        }
        if (this.stylePopover && !this.stylePopover.hidden
            && !this.stylePopover.contains(event.target)
            && !event.target.closest('[data-scope-swatch-row]')) {
          this.closeStylePopover();
        }
      });

      if (typeof ResizeObserver === 'function') {
        this.resizeObserver = new ResizeObserver(this.handleResize);
        this.resizeObserver.observe(this.plotViewport);
      } else {
        global.addEventListener('resize', this.handleResize);
      }
      global.addEventListener('beforeunload', this.handleBeforeUnload);
      global.addEventListener('pagehide', this.handlePageHide);
    }

    setStatus(message, error) {
      if (this.destroyed || !this.statusEl) return;
      this.showingCursorLookup = false;
      this.showingWindowRange = false;
      if (this.transientStatusTimer) {
        global.clearTimeout(this.transientStatusTimer);
        this.transientStatusTimer = 0;
      }
      this.transientStatusRestore = null;
      this.statusEl.textContent = String(message || '');
      this.statusEl.classList.toggle('error', !!error);
    }

    showTransientStatus(message, error, duration) {
      if (!this.statusEl) return;
      const restore = this.transientStatusRestore || {
        message: this.statusEl.textContent,
        windowRange: this.showingWindowRange,
        error: this.statusEl.classList.contains('error')
      };
      this.setStatus(message, error);
      this.transientStatusRestore = restore;
      const transientMessage = String(message || '');
      this.transientStatusTimer = global.setTimeout(() => {
        const previous = this.transientStatusRestore;
        this.transientStatusTimer = 0;
        this.transientStatusRestore = null;
        if (!previous || this.statusEl.textContent !== transientMessage) return;
        if (previous.windowRange) return this.updateWindowStatus(true);
        this.statusEl.textContent = previous.message;
        this.statusEl.classList.toggle('error', !!previous.error);
      }, Math.max(0, Number(duration) || 0));
    }

    hasUnsavedChanges() {
      const editor = this.signalNameEditor;
      return !!(this.presentationDraftDirty || this.dataDraftDirty
        || (editor && !editor.transient
          && editor.input.value.trim() !== editor.initialValue));
    }

    updateDraftState() {
      if (this.destroyed) return;
      const dirty = this.hasUnsavedChanges();
      if (this.saveSourceButton) {
        const disabled = !dirty || this.saveInFlight;
        if (this.saveSourceButton.disabled !== disabled) this.saveSourceButton.disabled = disabled;
        // Replacing the pressed text node on input blur cancels a WebKit click.
        const label = this.saveInFlight ? '保存中...' : '保存修改';
        if (this.saveSourceButton.textContent !== label) this.saveSourceButton.textContent = label;
        this.saveSourceButton.classList.toggle('scope-unsaved', dirty);
        const title = dirty
          ? '将当前示波器草稿写回原波形'
          : '当前没有未保存修改';
        if (this.saveSourceButton.title !== title) this.saveSourceButton.title = title;
      }
      if (this.draftStateEl) {
        const text = dirty ? '未保存' : '已保存';
        if (this.draftStateEl.textContent !== text) this.draftStateEl.textContent = text;
        this.draftStateEl.classList.toggle('unsaved', dirty);
      }
    }

    markDraftDirty(kind) {
      this.draftRevision++;
      if (kind === 'data') {
        this.invalidateSimplifiedQueries();
        this.updateAnalogRangePlaceholders();
      }
      this.overviewBaseCache = null;
      if (kind === 'data') this.dataDraftDirty = true;
      else this.presentationDraftDirty = true;
      this.updateDraftState();
      this.notifyComparisonChanged();
      this.log('scope-draft', {
        phase: 'changed',
        kind: kind === 'data' ? 'data' : 'presentation',
        waveId: this.document && this.document.name
      });
    }

    clearDraftDirty() {
      this.presentationDraftDirty = false;
      this.dataDraftDirty = false;
      this.updateDraftState();
    }

    isRowCollapsed(rowIndex) {
      return this.collapsedRows.has(Math.floor(Number(rowIndex)));
    }

    isSignalFiltered(rowIndex) {
      return !!this.filteredSignalIds?.has(this.meta?.rows[rowIndex]?.rowId);
    }

    filteredRowIndices(ids = this.filteredSignalIds) {
      return ids.size ? this.meta.rows.filter(row => ids.has(row.rowId)).map(row => row.index) : [];
    }

    filterSignals() {
      return this.meta.rows.map(row => ({
        id: row.rowId, name: this.signalDisplayName(row.index), tags: row.tag ? [row.tag] : []
      }));
    }

    remapSignalFilter(rowsByOldId) {
      const remap = ids => {
        const result = new Set();
        for (const id of ids) {
          const row = rowsByOldId.get(id);
          if (row) result.add(row.rowId);
        }
        return result;
      };
      this.filteredSignalIds = remap(this.filteredSignalIds);
      if (this.hiddenFilterAnchor) {
        const row = rowsByOldId.get(this.hiddenFilterAnchor.id);
        this.hiddenFilterAnchor = row ? { id: row.rowId, offset: this.hiddenFilterAnchor.offset } : null;
      }
      this.root.querySelector('#scope-signal-filter').classList.toggle('active', this.filteredSignalIds.size > 0);
      this.signalFilterDialog?.refresh(this.filterSignals(), remap);
    }

    prepareSignalFilter(ids) {
      const current = this.windowData;
      if (!current || ids.size === this.meta.rows.length) return;
      // Hiding just the array header also reveals rows, even on a narrower filter.
      if (![...this.filteredSignalIds].some(id => !ids.has(id))
          && !this.hiddenArrayElements().some(index => ids.has(this.meta.rows[index].rowId))) return;
      const config = this.windowRequestConfig('', ids);
      const viewportKey = this.windowRequestKey(config);
      const restored = this.filterRestoreSamples?.deref();
      const reuse = restored?.complete && restored.viewportKey === viewportKey;
      if (current.viewportKey !== this.windowRequestKey(this.windowRequestConfig())) return;

      // Calculate the incoming viewport without moving the live scrollbars.
      // Until its missing traces arrive, the old labels and plot stay together.
      const layout = Object.assign(Object.create(this), {
        filteredSignalIds: ids, plotSpacer: null, signalScroll: {},
        plotViewport: { clientHeight: this.plotViewport.clientHeight }
      });
      const anchor = this.captureVerticalScrollAnchor();
      layout.rebuildRowOffsets();
      layout.restoreVerticalScrollAnchor(anchor);
      const { start, end } = layout.visibleRows();
      const missing = [], readouts = new Set();
      const signature = this.cursorReadoutSignature;
      const reference = signature && signature !== 'none' && this.readoutReference();
      for (let index = start; index < end; index++) {
        if (!layout.rowHeight(index) || layout.isRowCollapsed(index)) continue;
        const data = current.rows[index]?.data;
        if (!reuse && (!data || (data.packedArray && this.meta.rows[index].arrayGroup?.index >= 0))) {
          missing.push(index);
        }
        if (reference && !this.cursorValueTargets.has(index) && !this.filterReadouts?.has(index)) readouts.add(index);
      }
      if (!missing.length && !readouts.size) return;
      return Promise.all([
        missing.length ? this.worker.callWindow(this.windowPayload(config, start, end, missing), { priority: 'interactive' }) : null,
        readouts.size ? this.inspectDisplayedRows(reference.column, config, config.multiWaveHidden, readouts) : null
      ]).then(([result, values]) => result?.cancelled ? null : {
        viewportKey, rows: result?.rows, restored: reuse ? restored : null, signature, values
      })
        .catch(() => null); // The normal window request retries and reports errors.
    }

    applySignalFilter(ids, prepared) {
      if (ids.size === this.filteredSignalIds.size
          && [...ids].every(id => this.filteredSignalIds.has(id))) return;
      if (this.signalNameEditor) this.finishSignalNameEdit(true);
      const anchor = this.captureVerticalScrollAnchor();
      if (this.rowOffsets.at(-1) && ids.size === this.meta.rows.length) {
        this.hiddenFilterAnchor = { id: this.meta.rows[anchor.rowIndex].rowId, offset: anchor.offset };
      }
      const previousFilter = this.filteredSignalIds;
      // A quick reversal can restore even a partial filter in one frame.
      // Keep only a weak reference: hidden rows must remain collectible.
      const restored = prepared?.restored || this.filterRestoreSamples?.deref();
      this.filterRestoreSamples = ids.size > previousFilter.size && this.windowData?.complete
        && typeof WeakRef === 'function' ? new WeakRef(this.windowData) : null;
      this.filteredSignalIds = ids;
      this.root.querySelector('#scope-signal-filter').classList.toggle('active', ids.size > 0);
      if (this.columnSelection && this.isSignalFiltered(this.columnSelection.rowIndex)) this.columnSelection = null;
      if (this.selectedPoint && this.isSignalFiltered(this.selectedPoint.rowIndex)) this.selectedPoint = null;
      const connection = this.connections.find(item => item.id === this.selectedConnectionId);
      if (connection && (this.isSignalFiltered(connection.start.rowIndex)
          || this.isSignalFiltered(connection.end.rowIndex))) this.selectedConnectionId = '';
      this.connectionDraftStart = this.connectionHover = null;
      // Request the visible rows while the main thread rebuilds the signal list.
      this.rebuildRowOffsets();
      this.restoreVerticalScrollAnchor(anchor);
      // Reconstruct both parts of the old filter at the current width. A changed
      // scrollbar can invalidate all samples, but a hidden array header cannot.
      let previousRows;
      if (restored?.complete && restored.viewportKey === this.windowRequestKey(this.windowRequestConfig())) {
        previousRows = restored.rows;
      } else if (this.windowData) {
        const config = this.windowRequestConfig('', previousFilter);
        if (this.windowData.viewportKey === this.windowRequestKey(config)) previousRows = this.windowData.rows;
      }
      if (prepared?.rows && prepared.viewportKey === this.windowRequestKey(this.windowRequestConfig())) {
        previousRows = previousRows?.slice() || [];
        for (const row of prepared.rows) previousRows[row.index] = row;
      }
      const revealing = this.filterRevealPending || previousFilter.size === this.meta.rows.length;
      this.resetWindowCache({ filterOnly: true });
      void this.requestWindow('', previousRows);
      // When the previous screen was empty, reveal the labels and first traces
      // together. Partial filters must continue to show already available rows.
      if (revealing && !this.windowData?.complete && this.windowBuildPromise) {
        this.workspace.setAttribute('aria-busy', 'true');
        this.filterRevealPending = true;
      }
      this.renderSignalList(null, true);
      this.signalScroll.scrollTop = this.plotViewport.scrollTop;
      this.positionPlotCanvas();
      this.updatePointEditor();
      this.updateMeasurements();
      this.scheduleOverviewDataRequest();
      void this.updateCursorReadout(true, prepared);
      this.draw();
    }

    isArrayElementHidden(rowIndex) {
      const group = this.meta?.rows[rowIndex]?.arrayGroup;
      return group?.index >= 0 && !this.isSignalFiltered(group.anchor) && (this.isRowCollapsed(group.anchor)
        || !this.expandedArrayGroups.has(group.name));
    }

    hiddenArrayElements(ids = this.filteredSignalIds) {
      return this.meta.rows.filter((row) => row.arrayGroup?.index < 0
        && !ids?.has(row.rowId)
        && (this.isRowCollapsed(row.index) || !this.expandedArrayGroups.has(row.arrayGroup.name)))
        .map((row) => row.index);
    }

    toggleArrayGroup(rowIndex) {
      const group = this.meta?.rows[rowIndex]?.arrayGroup;
      if (group?.index !== -1) return;
      if (this.signalNameEditor) this.finishSignalNameEdit(true);
      const anchor = this.captureVerticalScrollAnchor();
      if (this.expandedArrayGroups.delete(group.name)) {
        const member = (index) => this.meta.rows[index]?.arrayGroup?.anchor === rowIndex;
        if (member(anchor.rowIndex)) anchor.rowIndex = rowIndex;
        if (member(this.activeCursorRow)) {
          this.cancelCursorLookup();
          this.activeCursorRow = rowIndex;
        }
        if (this.columnSelection && member(this.columnSelection.rowIndex)) this.columnSelection = null;
      } else {
        this.expandedArrayGroups.add(group.name);
      }
      this.windowSessionRevision += 1;
      this.windowData = null;
      this.overviewData = null;
      this.renderSignalRows();
      this.signalList.querySelector('[data-scope-toggle-array="' + rowIndex + '"]')
        ?.focus({ preventScroll: true });
      this.restoreVerticalScrollAnchor(anchor);
      this.positionPlotCanvas();
      this.scheduleWindowRequest();
      this.scheduleOverviewDataRequest();
      void this.updateCursorReadout();
      this.draw();
    }

    isCollapsedRunStart(rowIndex) {
      const index = Math.floor(Number(rowIndex));
      let previous = index - 1;
      while (this.isArrayElementHidden(previous) || this.isSignalFiltered(previous)) previous -= 1;
      return this.isRowCollapsed(index) && !this.isRowCollapsed(previous);
    }

    collapsedRunStart(rowIndex) {
      let index = Math.floor(Number(rowIndex));
      let previous = index - 1;
      while (previous >= 0 && (this.isRowCollapsed(previous) || this.isArrayElementHidden(previous) || this.isSignalFiltered(previous))) {
        if (!this.isArrayElementHidden(previous) && !this.isSignalFiltered(previous)) index = previous;
        previous -= 1;
      }
      return index;
    }

    updateCollapsedRowControls() {
      if (!this.expandAllRowsButton) return;
      const collapsedCount = this.collapsedRows.size;
      this.expandAllRowsButton.disabled = collapsedCount === 0;
      this.expandAllRowsButton.title = collapsedCount
        ? '恢复全部 ' + collapsedCount + ' 个已收起的信号行'
        : '当前没有已收起的信号行';
    }

    captureVerticalScrollAnchor() {
      if (!this.meta || !this.meta.rows.length) return { rowIndex: 0, offset: 0 };
      if (!this.rowOffsets.at(-1)) {
        const anchor = this.hiddenFilterAnchor;
        const index = anchor ? this.meta.rows.findIndex(row => row.rowId === anchor.id) : -1;
        return index < 0 ? { rowIndex: 0, offset: 0 } : { rowIndex: index, offset: anchor.offset };
      }
      const scrollTop = Math.max(0, this.plotViewport.scrollTop);
      const rowIndex = clamp(
        this.rowIndexAtOffset(scrollTop),
        0,
        this.meta.rows.length - 1
      );
      return {
        rowIndex,
        offset: Math.max(0, scrollTop - this.rowTop(rowIndex))
      };
    }

    restoreVerticalScrollAnchor(anchor) {
      if (!anchor || !this.meta || !this.meta.rows.length) return;
      const requestedIndex = clamp(anchor.rowIndex, 0, this.meta.rows.length - 1);
      const visibleIndex = this.isArrayElementHidden(requestedIndex)
        ? this.meta.rows[requestedIndex].arrayGroup.anchor : requestedIndex;
      const rowIndex = this.isRowCollapsed(visibleIndex) ? this.collapsedRunStart(visibleIndex) : visibleIndex;
      const rowOffset = Math.min(
        Math.max(0, Number(anchor.offset) || 0),
        Math.max(0, this.rowHeight(rowIndex) - 1)
      );
      const contentHeight = this.rowOffsets[this.rowOffsets.length - 1] || 0;
      const maximum = Math.max(0, contentHeight - this.plotViewport.clientHeight);
      const nextScrollTop = clamp(this.rowTop(rowIndex) + rowOffset, 0, maximum);
      this.plotViewport.scrollTop = nextScrollTop;
      this.signalScroll.scrollTop = nextScrollTop;
    }

    toggleRowCollapsed(rowIndex) {
      const index = Math.floor(Number(rowIndex));
      if (!this.meta || !Number.isInteger(index) || !this.meta.rows[index]) return;
      if (this.signalNameEditor) this.finishSignalNameEdit(true);
      const anchor = this.captureVerticalScrollAnchor();
      const collapse = !this.isRowCollapsed(index);
      if (collapse) this.collapsedRows.add(index);
      else this.collapsedRows.delete(index);
      if (collapse) {
        const hidden = (row) => row === index || this.isArrayElementHidden(row);
        if (hidden(this.activeCursorRow)) this.cancelCursorLookup();
        if (this.isArrayElementHidden(this.activeCursorRow)) this.activeCursorRow = index;
        if (this.columnSelection && hidden(this.columnSelection.rowIndex)) {
          this.columnSelection = null;
          this.updateCursorControls();
        }
        if (this.selectedPoint && hidden(this.selectedPoint.rowIndex)) {
          this.selectedPoint = null;
          this.updatePointEditor();
        }
        const selectedConnection = this.connections.find(
          (connection) => connection.id === this.selectedConnectionId
        );
        if (selectedConnection
            && (hidden(selectedConnection.start.rowIndex)
              || hidden(selectedConnection.end.rowIndex))) {
          this.selectedConnectionId = '';
        }
        if (this.connectionDraftStart && hidden(this.connectionDraftStart.rowIndex)) {
          this.connectionDraftStart = null;
          this.connectionHover = null;
        } else if (this.connectionHover && hidden(this.connectionHover.rowIndex)) {
          this.connectionHover = null;
        }
      }
      this.renderSignalRows();
      this.restoreVerticalScrollAnchor(anchor);
      this.positionPlotCanvas();
      this.scheduleWindowRequest();
      this.scheduleOverviewDataRequest();
      this.updateCollapsedRowControls();
      this.updateRowOperationControls();
      this.updateMeasurements();
      void this.updateCursorReadout();
      this.draw();
      const rowName = this.signalDisplayName(index);
      this.setStatus(collapse ? '已收起信号：' + rowName : '已展开信号：' + rowName);
      this.log('scope-row-collapse', {
        phase: collapse ? 'collapse' : 'expand',
        rowIndex: index,
        collapsedCount: this.collapsedRows.size
      });
    }

    expandAllRows() {
      if (!this.collapsedRows.size) return;
      if (this.signalNameEditor) this.finishSignalNameEdit(true);
      const anchor = this.captureVerticalScrollAnchor();
      const expandedCount = this.collapsedRows.size;
      this.collapsedRows.clear();
      this.renderSignalRows();
      this.restoreVerticalScrollAnchor(anchor);
      this.positionPlotCanvas();
      this.scheduleWindowRequest();
      this.scheduleOverviewDataRequest();
      this.updateCollapsedRowControls();
      this.draw();
      this.setStatus('已展开全部 ' + expandedCount + ' 个信号行');
      this.log('scope-row-collapse', {
        phase: 'expand-all',
        expandedCount
      });
    }

    rowHeight(rowIndex) {
      if (!this.meta?.rows[rowIndex]) return 0;
      if (this.isSignalFiltered(rowIndex) || this.isArrayElementHidden(rowIndex)) return 0;
      if (this.isRowCollapsed(rowIndex)) {
        return this.isCollapsedRunStart(rowIndex) ? COLLAPSED_ROW_HEIGHT : 0;
      }
      if (this.meta?.rows[rowIndex]?.arrayGroup?.index < 0) return DEFAULT_ROW_HEIGHT;
      if (this.modes[rowIndex] !== 'analog') return DEFAULT_ROW_HEIGHT;
      return clamp(
        Math.round(Number(this.rowHeights[rowIndex]) || DEFAULT_ROW_HEIGHT),
        MIN_ANALOG_ROW_HEIGHT,
        MAX_ANALOG_ROW_HEIGHT
      );
    }

    rebuildRowOffsets() {
      const offsets = [0];
      const rowCount = this.meta && this.meta.rows ? this.meta.rows.length : 0;
      for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
        offsets.push(offsets[rowIndex] + this.rowHeight(rowIndex));
      }
      this.rowOffsets = offsets;
      if (offsets.at(-1)) this.hiddenFilterAnchor = null;
      if (this.plotSpacer) {
        this.plotSpacer.style.height = offsets[offsets.length - 1] + 'px';
      }
    }

    rowTop(rowIndex) {
      return this.rowOffsets[rowIndex] || 0;
    }

    rowIndexAtOffset(offset) {
      const rowCount = this.meta && this.meta.rows ? this.meta.rows.length : 0;
      if (!rowCount) return 0;
      const target = Math.max(0, Number(offset) || 0);
      if (target >= this.rowOffsets[rowCount]) return rowCount;
      let low = 0;
      let high = rowCount;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (this.rowOffsets[middle + 1] <= target) low = middle + 1;
        else high = middle;
      }
      return low;
    }

    signalDisplayName(rowIndex) {
      const index = Math.max(0, Math.floor(Number(rowIndex) || 0));
      const name = this.signalNames[index] == null ? '' : String(this.signalNames[index]);
      return name || global.VisualWaveDromScopeWorkerCore.fallbackSignalName(this.meta?.rows[index]?.rowId, index);
    }

    syncSignalNameMetadata() {
      if (!this.meta || !Array.isArray(this.meta.rows)) return;
      this.meta.rows.forEach((row) => {
        row.name = this.signalDisplayName(row.index);
      });
    }

    beginSignalNameEdit(rowIndex, button) {
      const index = Math.max(0, Math.floor(Number(rowIndex) || 0));
      if (!this.meta || !this.meta.rows[index] || !button) return;
      if (this.signalNameEditor) {
        if (this.signalNameEditor.rowIndex === index) {
          this.signalNameEditor.input.focus();
          return;
        }
        this.finishSignalNameEdit(true);
      }
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'scope-signal-name-input';
      input.value = this.signalNames[index] || this.signalDisplayName(index);
      input.maxLength = 256;
      input.setAttribute('aria-label', '修改信号名');
      input.title = 'Enter 确认，Esc 取消';
      button.replaceWith(input);
      this.signalNameEditor = {
        rowIndex: index,
        transient: !!this.meta.rows[index].transient,
        input,
        button,
        initialValue: input.value
      };
      input.addEventListener('input', () => this.updateDraftState());
      input.addEventListener('pointerdown', (event) => event.stopPropagation());
      input.addEventListener('click', (event) => event.stopPropagation());
      input.addEventListener('keydown', (event) => {
        event.stopPropagation();
        if (event.isComposing || event.keyCode === 229) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          this.finishSignalNameEdit(true);
        } else if (event.key === 'Escape') {
          event.preventDefault();
          this.finishSignalNameEdit(false);
        }
      });
      input.addEventListener('blur', () => {
        global.setTimeout(() => {
          if (this.signalNameEditor?.input === input && document.activeElement !== input) {
            this.finishSignalNameEdit(true);
          }
        }, 0);
      });
      input.focus();
      input.select();
      this.log('scope-signal-name', { phase: 'edit-open', rowIndex: index });
    }

    finishSignalNameEdit(commit) {
      const editor = this.signalNameEditor;
      if (!editor) return;
      this.signalNameEditor = null;
      const index = editor.rowIndex;
      const previousName = this.signalNames[index] == null
        ? ''
        : String(this.signalNames[index]);
      const enteredName = editor.input.value.trim();
      let nextName = commit
        ? (previousName === '' && enteredName === editor.initialValue ? '' : enteredName)
        : previousName;
      if (commit && nextName && this.signalNames.some((name, rowIndex) => (
        rowIndex !== index && String(name || '') === nextName
      ))) {
        nextName = previousName;
        this.setStatus('信号名不能重复：' + enteredName, true);
      }
      const row = this.meta.rows[index];
      const previousDisplayName = this.signalDisplayName(index);
      editor.button.textContent = this.signalDelayLabel(previousDisplayName, row.delays);
      editor.input.replaceWith(editor.button);
      if (!commit || nextName === previousName) {
        this.updateDraftState();
        this.log('scope-signal-name', {
          phase: commit ? 'unchanged' : 'edit-cancel',
          rowIndex: index
        });
        return;
      }
      const displayName = nextName || global.VisualWaveDromScopeWorkerCore.fallbackSignalName(row.rowId, index);
      const core = global.VisualWaveDromScopeWorkerCore;
      const plan = core.scopeRenamePlan(this.meta.rows
        .filter(item => item.name === previousDisplayName && item.arrayGroup?.index !== -1)
        .map(item => ({ rowId: item.rowId, name: item.name,
          nextName: item === row ? displayName : item.name, importPreset: item.importPreset })));
      if (!FormulaEngine.isReferenceName(displayName)
          && [...Object.entries(this.transientFormulaState.formulas), ...this.formulaDrafts]
            .some(([id, formula]) => FormulaEngine.renameFormulaReferences(formula,
              core.scopeRowRenames(plan, this.transientFormulaState, id)) !== formula)) {
        this.updateDraftState();
        this.setStatus('该信号被公式引用，新名称会被误解为自身或偏移，请更换名称', true);
        return;
      }
      this.pushHistorySnapshot(this.snapshot({ includeRowState: true }));
      this.signalNames[index] = nextName;
      this.syncSignalNameMetadata();
      const rowId = String(row.rowId || ('source:' + row.index));
      this.transientFormulaState.signalNames[rowId] = nextName;
      if (row.transient) {
        const extraId = rowId.indexOf('extra:') === 0 ? rowId.slice(6) : rowId;
        const extra = this.transientFormulaState.extraSignals.find(
          (entry) => String(entry.id) === extraId
        );
        if (extra) extra.name = nextName;
      }
      const multiWaveReferencesChanged = previousDisplayName !== displayName && this.renameSignalReferences(plan);
      if (this.simplified && this.simplified.model.rows[index]) {
        this.simplified.model.rows[index].name = nextName;
      }
      const rowElement = this.signalList.querySelector(
        '[data-scope-signal-row="' + index + '"]'
      );
      if (rowElement) {
        rowElement.setAttribute('aria-label', '选择信号 ' + displayName);
        const collapse = rowElement.querySelector('[data-scope-toggle-row]');
        if (collapse) {
          collapse.title = '收起信号：' + displayName;
          collapse.setAttribute('aria-label', '收起信号 ' + displayName);
        }
        const swatch = rowElement.querySelector('[data-scope-swatch-row]');
        if (swatch) {
          swatch.title = '设置 ' + displayName + ' 的波形和背景颜色';
          swatch.setAttribute('aria-label', swatch.title);
        }
        const displayButton = rowElement.querySelector('[data-scope-display-row]');
        if (displayButton) displayButton.setAttribute('aria-label', displayName + ' 显示设置');
        const resizeHandle = rowElement.querySelector('[data-scope-row-resize]');
        if (resizeHandle) resizeHandle.setAttribute('aria-label', '调整 ' + displayName + ' 行高');
        const nameContainer = rowElement.querySelector('.scope-signal-name');
        if (nameContainer) nameContainer.title = displayName + '；按住鼠标左键拖动调整行顺序';
      }
      editor.button.textContent = this.signalDelayLabel(displayName, row.delays);
      editor.button.title = '点击修改信号名：' + displayName;
      editor.button.setAttribute('aria-label', '修改信号名 ' + displayName);
      this.updateCursorControls();
      this.updatePointEditor();
      if (row.transient) this.persistTransientFormulaState();
      else this.markDraftDirty('presentation');
      if (Object.keys(this.transientFormulaState.formulas).length
          || multiWaveReferencesChanged) {
        this.scheduleFormulaRefresh();
      }
      this.setStatus('信号名已修改为：' + displayName);
      this.log('scope-signal-name', {
        phase: 'changed',
        rowIndex: index,
        previousName,
        nextName
      });
    }

    restoreSourceReferences() {
      // The parent retains temporary formulas between windows, but unsaved source
      // names are drafts of the closed window. Revert the aliases simultaneously.
      const state = this.transientFormulaState;
      const renames = new Map();
      state.sourceBindings?.forEach(({ name }, index) => {
        const id = 'source:' + index;
        if (!own(state.signalNames, id) || state.signalNames[id] === name) return;
        const fallback = 'signal_' + (index + 1);
        renames.set(state.signalNames[id] || fallback, name || fallback);
        delete state.signalNames[id];
      });
      if (renames.size) {
        this.renameSignalReferences(renames);
        this.persistTransientFormulaState({ comparison: false });
      }
    }

    renameSignalReferences(plan) {
      const core = global.VisualWaveDromScopeWorkerCore;
      for (const [id, draft] of this.formulaDrafts) {
        const renames = core.scopeRowRenames(plan, this.transientFormulaState, id);
        this.formulaDrafts.set(id, FormulaEngine.renameFormulaReferences(draft, renames));
      }
      return core.renameTransientReferences(this.transientFormulaState, plan);
    }

    rowId(rowIndex) {
      const row = this.meta && this.meta.rows[Math.max(0, Math.floor(Number(rowIndex) || 0))];
      return row ? String(row.rowId || ('source:' + row.index)) : '';
    }

    syncTransientSignalNames() {
      if (!this.meta) return;
      this.meta.rows.forEach((row) => {
        const rowId = String(row.rowId || ('source:' + row.index));
        this.transientFormulaState.signalNames[rowId] = String(
          this.signalNames[row.index] == null ? row.name || '' : this.signalNames[row.index]
        );
        if (row.transient) {
          const extraId = rowId.indexOf('extra:') === 0 ? rowId.slice(6) : rowId;
          const extra = this.transientFormulaState.extraSignals.find(
            (entry) => String(entry.id) === extraId
          );
          if (extra) extra.name = this.transientFormulaState.signalNames[rowId];
        }
      });
    }

    persistTransientFormulaState({ comparison = true } = {}) {
      if (this.destroyed) return;
      if (comparison) {
        this.overviewBaseCache = null;
        this.notifyComparisonChanged();
      }
      if (typeof this.adapter.setTransientState !== 'function') return;
      try {
        this.adapter.setTransientState(clone(this.transientFormulaState));
      } catch (error) {
        this.log('scope-formula', {
          phase: 'transient-save-error',
          message: error && error.message ? error.message : String(error)
        });
      }
    }

    adoptPreparedFormulaDefinitions() {
      if (!this.meta || !Array.isArray(this.meta.rows)) return false;
      let changed = false;
      this.meta.rows.forEach((row) => {
        const rowId = String(row.rowId || ('source:' + row.index));
        if (!row.formula || this.transientFormulaState.formulas[rowId]) return;
        this.transientFormulaState.formulas[rowId] = {
          cycle0: String(row.formula.cycle0 || ''),
          cycle05: String(row.formula.cycle05 || ''),
          libraries: Array.isArray(row.formula.libraries)
            ? row.formula.libraries.slice()
            : []
        };
        changed = true;
      });
      if (changed) this.persistTransientFormulaState();
      return changed;
    }

    adoptPreparedMultiWaveDefinitions() {
      if (!this.meta || !Array.isArray(this.meta.rows)) return false;
      let changed = false;
      this.meta.rows.forEach((row) => {
        const rowId = String(row.rowId || ('source:' + row.index));
        if (!row.multiWave) return;
        if (!own(this.transientFormulaState.multiWaves, rowId)) {
          this.transientFormulaState.multiWaves[rowId] = normalizeMultiWaveDefinition(row.multiWave.signals);
          changed = true;
        }
        if (!own(this.transientFormulaState.multiWaveScales, rowId)
            && Object.keys(row.multiWave.scales || {}).length) {
          this.transientFormulaState.multiWaveScales[rowId] = row.multiWave.scales;
          changed = true;
        }
      });
      if (changed) this.persistTransientFormulaState();
      return changed;
    }

    multiWaveDefinition(rowIndex) {
      const row = this.meta && this.meta.rows[Math.max(0, Math.floor(Number(rowIndex) || 0))];
      if (!row) return [];
      const rowId = String(row.rowId || ('source:' + row.index));
      if (own(this.transientFormulaState.multiWaves, rowId)) {
        return normalizeMultiWaveDefinition(this.transientFormulaState.multiWaves[rowId]);
      }
      return normalizeMultiWaveDefinition(row.multiWave && row.multiWave.signals);
    }

    multiWaveHiddenDefinition(rowIndex) {
      const row = this.meta && this.meta.rows[Math.max(0, Math.floor(Number(rowIndex) || 0))];
      if (!row) return [];
      const rowId = String(row.rowId || ('source:' + row.index));
      return normalizeMultiWaveDefinition(this.transientFormulaState.multiWaveHidden[rowId]);
    }

    multiWaveScaleDraft() {
      const scales = [];
      let invalid = false;
      this.multiWaveSourceList.querySelectorAll('[data-scope-multi-wave-scale]').forEach((input) => {
        const bad = input.validity.badInput || (input.value !== '' && !Number.isFinite(input.valueAsNumber));
        input.setAttribute('aria-invalid', String(bad));
        invalid ||= bad;
        if (!bad && input.value !== '' && input.valueAsNumber !== 1) {
          scales.push([input.dataset.scopeMultiWaveScale, input.valueAsNumber]);
        }
      });
      return { scales: Object.fromEntries(scales), invalid };
    }

    multiWaveCursorFormats(rowIndex) {
      const sources = this.meta.rows[rowIndex]?.multiWave?.sources;
      if (!sources) return undefined;
      const formats = {};
      for (const source of sources) {
        if (source.rowIndex >= 0) formats[source.rowIndex] = this.analogFormats[source.rowIndex];
      }
      return formats;
    }

    multiWaveScales(row) {
      const rowId = this.rowId(row.index);
      const scales = this.transientFormulaState.multiWaveScales;
      return own(scales, rowId) ? scales[rowId] : (row.multiWave?.scales || {});
    }

    orderedMultiWaveEntries(rowIndex, entries) {
      const order = this.multiWaveDefinition(rowIndex);
      const ranks = new Map(order.map((name, index) => [name, index]));
      return (Array.isArray(entries) ? entries : []).map((entry, index) => ({
        entry,
        index,
        rank: ranks.has(String(entry && entry.name || ''))
          ? ranks.get(String(entry && entry.name || ''))
          : order.length + index
      })).sort((left, right) => left.rank - right.rank || left.index - right.index)
        .map((item) => item.entry);
    }

    visibleMultiWaveEntries(rowIndex, entries) {
      const hidden = new Set(this.multiWaveHiddenDefinition(rowIndex));
      return this.orderedMultiWaveEntries(rowIndex, entries).filter(
        (entry) => !hidden.has(String(entry && entry.name || ''))
      );
    }

    highlightedMultiWaveSource(rowIndex) {
      const row = this.meta && this.meta.rows[Math.max(0, Math.floor(Number(rowIndex) || 0))];
      if (!row) return '';
      const rowId = String(row.rowId || ('source:' + row.index));
      const active = this.multiWaveLegendDrag && this.multiWaveLegendDrag.started
        ? this.multiWaveLegendDrag
        : this.multiWaveLegendHover;
      return active && active.rowId === rowId ? String(active.sourceName || '') : '';
    }

    isMultiWaveRow(rowIndex) {
      const row = this.meta && this.meta.rows[Math.max(0, Math.floor(Number(rowIndex) || 0))];
      if (!row) return false;
      const rowId = String(row.rowId || ('source:' + row.index));
      return own(this.transientFormulaState.multiWaves, rowId) || !!row.multiWave;
    }

    logFormulaDiagnostics(phase) {
      if (!this.meta || !Array.isArray(this.meta.rows)) return;
      const formulas = this.meta.rows.filter((row) => row.formula).map((row) => ({
        rowId: String(row.rowId || ('source:' + row.index)),
        name: String(row.name || ''),
        valid: !!row.formula.valid,
        error: String(row.formula.error || ''),
        references: Array.isArray(row.formula.references)
          ? row.formula.references.slice() : [],
        valueSource: String(row.formula.valueSource || ''),
        cacheVersion: String(row.formula.cacheVersion || ''),
        computedKnownCount: Number(row.formula.computedKnownCount || 0),
        cachedKnownCount: Number(row.formula.cachedKnownCount || 0),
        preview: Array.isArray(row.formula.preview) ? row.formula.preview.slice(0, 6) : []
      }));
      if (!formulas.length) return;
      this.log('scope-formula', {
        phase: phase || 'diagnostics',
        formulas,
        pipeline: this.meta.formulaStats || null
      });
    }

    scopeFormulaDefinitions(overrides) {
      if (!this.meta) return [];
      return this.meta.rows.map((row) => {
        const rowId = String(row.rowId || ('source:' + row.index));
        const formula = overrides && own(overrides, rowId)
          ? overrides[rowId]
          : this.transientFormulaState.formulas[rowId];
        if (!formula) return null;
        return {
          id: rowId,
          name: String(this.signalNames[row.index] == null ? row.name : this.signalNames[row.index]),
          formula
        };
      }).filter(Boolean);
    }

    analyzeScopeFormulas(overrides) {
      if (!FormulaEngine) return null;
      return FormulaEngine.analyzeDefinitions(
        this.scopeFormulaDefinitions(overrides),
        this.formulaSignalNames()
      );
    }

    formulaSignalNames() {
      return this.meta.rows.filter((row) => row.arrayGroup?.index !== -1)
        .map((row) => this.signalDisplayName(row.index));
    }

    formulaItemForRow(rowIndex, analysis) {
      const rowId = this.rowId(rowIndex);
      const source = analysis || this.analyzeScopeFormulas();
      return source && source.items.find((item) => item.id === rowId) || null;
    }

    rememberFormulaSelection(input) {
      if (!input) return;
      const field = input === this.formulaCycle05Input ? 'cycle05' : 'cycle0';
      const length = input.value.length;
      this.formulaSelectionState = {
        rowId: this.displayControlRow == null ? '' : this.rowId(this.displayControlRow),
        field,
        start: clamp(Number(input.selectionStart) || 0, 0, length),
        end: clamp(Number(input.selectionEnd) || 0, 0, length)
      };
    }

    renderFormulaVariablePicker() {
      if (!this.meta || !this.formulaVariableList) return;
      const query = String(this.formulaVariableSearch.value || '').trim().toLocaleLowerCase();
      const seen = new Set();
      this.formulaVariablePickerNames = this.formulaSignalNames().filter((name) => {
        if (!name || seen.has(name)) return false;
        seen.add(name);
        return !query || name.toLocaleLowerCase().includes(query);
      });
      this.formulaVariableList.innerHTML = this.formulaVariablePickerNames.length
        ? this.formulaVariablePickerNames.map((name, index) => (
          '<button type="button" data-scope-formula-variable-index="' + index + '">'
          + escapeHtml(name) + '</button>'
        )).join('')
        : '<span class="scope-formula-variable-empty">没有匹配的信号</span>';
    }

    toggleFormulaVariablePicker() {
      if (!this.formulaVariablePicker) return;
      if (!this.formulaVariablePicker.hidden) {
        this.closeFormulaVariablePicker(true);
        return;
      }
      this.formulaVariableSearch.value = '';
      this.renderFormulaVariablePicker();
      this.formulaVariablePicker.hidden = false;
      this.formulaInsertVariableButton.setAttribute('aria-expanded', 'true');
      try { this.formulaVariableSearch.focus({ preventScroll: true }); }
      catch (_error) { this.formulaVariableSearch.focus(); }
    }

    closeFormulaVariablePicker(restoreInputFocus) {
      if (!this.formulaVariablePicker || this.formulaVariablePicker.hidden) return;
      this.formulaVariablePicker.hidden = true;
      this.formulaInsertVariableButton.setAttribute('aria-expanded', 'false');
      if (!restoreInputFocus) return;
      const input = this.formulaSelectionState.field === 'cycle05'
        ? this.formulaCycle05Input
        : this.formulaCycle0Input;
      try { input.focus({ preventScroll: true }); } catch (_error) { input.focus(); }
      const length = input.value.length;
      input.setSelectionRange(
        clamp(Number(this.formulaSelectionState.start) || 0, 0, length),
        clamp(Number(this.formulaSelectionState.end) || 0, 0, length)
      );
    }

    insertFormulaVariable(name) {
      const signalName = String(name || '');
      if (!signalName) return;
      const input = this.formulaSelectionState.field === 'cycle05'
        ? this.formulaCycle05Input
        : this.formulaCycle0Input;
      const length = input.value.length;
      const start = clamp(Number(this.formulaSelectionState.start) || 0, 0, length);
      const end = clamp(Number(this.formulaSelectionState.end) || start, start, length);
      const inserted = '{' + signalName + '}';
      input.setRangeText(inserted, start, end, 'end');
      const cursor = start + inserted.length;
      this.closeFormulaVariablePicker(false);
      try { input.focus({ preventScroll: true }); } catch (_error) { input.focus(); }
      input.setSelectionRange(cursor, cursor);
      this.rememberFormulaSelection(input);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }

    formulaValuesEqual(left, right) {
      return String(left && left.cycle0 || '') === String(right && right.cycle0 || '')
        && String(left && left.cycle05 || '') === String(right && right.cycle05 || '');
    }

    formulaLibrariesFromText(formula) {
      const libraries = new Set();
      const text = String(formula && formula.cycle0 || '') + '\n'
        + String(formula && formula.cycle05 || '');
      const pattern = /\b(math|cmath|numpy)\s*\./g;
      let match;
      while ((match = pattern.exec(text))) libraries.add(match[1]);
      return Array.from(libraries).sort();
    }

    formulaJsonPayload(row, formula) {
      const name = String(this.signalNames[row.index] == null
        ? row.name || ''
        : this.signalNames[row.index]);
      const definition = {};
      const cycle0 = String(formula && formula.cycle0 || '');
      const cycle05 = String(formula && formula.cycle05 || '');
      if (cycle0.trim()) definition.cycle0 = cycle0;
      if (cycle05.trim()) definition.cycle05 = cycle05;
      return {
        usrGen: { name, formula: definition },
        autoGen: {}
      };
    }

    formulaJsonText(row, formula) {
      return JSON.stringify(this.formulaJsonPayload(row, formula), null, 2);
    }

    availableMultiWaveSourceRows(rowIndex) {
      const candidates = this.meta.rows.filter((row) => (
        row.index !== rowIndex && row.arrayGroup?.index !== -1 && !this.isMultiWaveRow(row.index)
      ));
      const { first, overrides } = global.VisualWaveDromScopeWorkerCore.scopeReferenceIndex(candidates);
      const owned = overrides.get(this.meta.rows[rowIndex]?.importPreset);
      return candidates.filter(row => (owned?.get(row.name) ?? first.get(row.name)) === row);
    }

    selectedMultiWaveSources() {
      if (!this.multiWaveSourceList) return [];
      const checked = Array.from(this.multiWaveSourceList.querySelectorAll(
        'input[data-scope-multi-wave-source]:checked'
      )).map((input) => String(input.value || '').trim()).filter(Boolean);
      if (!this.meta || this.displayControlRow == null) return checked;
      const checkedSet = new Set(checked);
      const ordered = this.multiWaveDefinition(this.displayControlRow).filter(
        (name) => checkedSet.has(name)
      );
      checked.forEach((name) => {
        if (ordered.indexOf(name) < 0) ordered.push(name);
      });
      return ordered;
    }

    multiWaveJsonPayload(row, sources, scales) {
      const name = String(this.signalNames[row.index] == null
        ? row.name || ''
        : this.signalNames[row.index]);
      const selectedScales = Object.fromEntries(sources.filter(name => own(scales, name))
        .map(name => [name, scales[name]]));
      return {
        usrGen: {
          name,
          multiWave: normalizeMultiWaveDefinition(sources),
          ...(Object.keys(selectedScales).length ? { multiWaveScales: selectedScales } : {})
        },
        autoGen: {}
      };
    }

    updateMultiWaveDraftPreview() {
      if (!this.meta || this.displayControlRow == null || this.multiWaveSettings.hidden) return;
      const row = this.meta.rows[this.displayControlRow];
      if (!row) return;
      const sources = this.selectedMultiWaveSources();
      const { scales, invalid } = this.multiWaveScaleDraft();
      this.multiWaveFeedback.textContent = invalid ? 'scale 必须是有限数字，留空时使用 1.0' : sources.length >= 2
        ? ('已选择 ' + sources.length + ' 个信号；应用后将在同一纵轴内叠加显示')
        : (sources.length === 1
          ? '当前只选择了 1 个信号；仍可显示，但不能形成多波形对比'
          : '尚未选择源信号');
      this.multiWaveFeedback.classList.toggle('is-warning', invalid || sources.length < 2);
      this.multiWaveJsonPreview.textContent = JSON.stringify(
        this.multiWaveJsonPayload(row, sources, scales),
        null,
        2
      );
      const current = this.multiWaveDefinition(row.index);
      this.multiWaveApplyButton.disabled = invalid || (current.length === sources.length
        && current.every((name, index) => name === sources[index])
        && this.sameMultiWaveScales(scales, this.multiWaveScales(row)));
      this.multiWaveCopyButton.disabled = invalid;
    }

    sameMultiWaveScales(left, right) {
      const keys = Object.keys(left);
      return keys.length === Object.keys(right).length
        && keys.every(name => own(right, name) && left[name] === right[name]);
    }

    updateMultiWaveControls() {
      if (!this.meta || this.displayControlRow == null) return;
      const row = this.meta.rows[this.displayControlRow];
      if (!row || !this.isMultiWaveRow(row.index)) {
        this.multiWaveSettings.hidden = true;
        return;
      }
      const selected = new Set(this.multiWaveDefinition(row.index));
      const scales = this.multiWaveScales(row);
      const sourceRows = this.availableMultiWaveSourceRows(row.index);
      this.multiWaveSourceList.innerHTML = sourceRows.length
        ? sourceRows.map((sourceRow) => {
          const name = this.signalDisplayName(sourceRow.index);
          const color = this.rowWaveColor(sourceRow.index);
          return `
            <div class="scope-multi-wave-source">
              <label class="scope-multi-wave-source-toggle">
                <input type="checkbox" data-scope-multi-wave-source="${sourceRow.index}"
                    value="${escapeHtml(name)}"${selected.has(name) ? ' checked' : ''}>
                <i style="--scope-multi-wave-color:${color}" aria-hidden="true"></i>
                <span title="${escapeHtml(name)}">${escapeHtml(name)}</span>
              </label>
              <label class="scope-multi-wave-source-scale">scale
                <input type="number" step="any" placeholder="1.0" aria-label="${escapeHtml(name)} scale"
                    data-scope-multi-wave-scale="${escapeHtml(name)}" value="${own(scales, name) ? scales[name] : '1.0'}">
              </label>
            </div>
          `;
        }).join('')
        : '<span class="scope-multi-wave-empty">当前没有可叠加的普通信号</span>';
      this.multiWaveSettings.hidden = false;
      this.updateMultiWaveDraftPreview();
    }

    async applyMultiWaveSelection() {
      if (!this.meta || this.displayControlRow == null) return;
      const row = this.meta.rows[this.displayControlRow];
      if (!row || !this.isMultiWaveRow(row.index)) return;
      const rowId = this.rowId(row.index);
      const sources = this.selectedMultiWaveSources();
      const current = this.multiWaveDefinition(row.index);
      const { scales, invalid } = this.multiWaveScaleDraft();
      const currentScales = this.multiWaveScales(row);
      const sameSources = current.length === sources.length
        && current.every((name, index) => name === sources[index]);
      if (invalid || (sameSources && this.sameMultiWaveScales(scales, currentScales))) return;
      if (sameSources && sources.every(name => (
        (own(scales, name) ? scales[name] : 1) === (own(currentScales, name) ? currentScales[name] : 1)
      ))) {
        const history = this.snapshot({ includeRowState: true });
        this.transientFormulaState.multiWaveScales[rowId] = scales;
        this.persistTransientFormulaState({ comparison: false });
        this.pushHistorySnapshot(history);
        this.updateMultiWaveDraftPreview();
        return;
      }
      const applied = await this.commitRowOperation(() => {
        this.transientFormulaState.multiWaves[rowId] = sources;
        this.transientFormulaState.multiWaveScales[rowId] = scales;
        const hidden = this.multiWaveHiddenDefinition(row.index).filter(
          (sourceName) => sources.indexOf(sourceName) >= 0
        );
        if (hidden.length) this.transientFormulaState.multiWaveHidden[rowId] = hidden;
        else delete this.transientFormulaState.multiWaveHidden[rowId];
        delete this.transientFormulaState.formulas[rowId];
        this.formulaDrafts.delete(rowId);
      }, {
        focusRowId: rowId,
        status: sources.length
          ? ('已将 ' + sources.length + ' 个信号叠加到 ' + this.signalDisplayName(row.index))
          : ('已清空 ' + this.signalDisplayName(row.index) + ' 的叠加信号'),
        log: { phase: 'multi-wave-sources', rowId, sources }
      });
      if (!applied) return;
      const nextIndex = this.meta.rows.findIndex((entry) => String(entry.rowId) === rowId);
      const anchor = nextIndex >= 0 && this.signalList.querySelector(
        '[data-scope-display-row="' + nextIndex + '"]'
      );
      if (anchor) this.openDisplayPopover(nextIndex, anchor);
    }

    async copyCurrentMultiWaveJson() {
      if (!this.meta || this.displayControlRow == null) return;
      const row = this.meta.rows[this.displayControlRow];
      if (!row || !this.isMultiWaveRow(row.index)) return;
      const { scales, invalid } = this.multiWaveScaleDraft();
      if (invalid) return;
      const text = JSON.stringify(
        this.multiWaveJsonPayload(row, this.selectedMultiWaveSources(), scales),
        null,
        2
      );
      try {
        let copied = false;
        if (navigator.clipboard && global.isSecureContext) {
          await navigator.clipboard.writeText(text);
          copied = true;
        }
        if (!copied) {
          const textarea = document.createElement('textarea');
          textarea.value = text;
          textarea.setAttribute('readonly', '');
          textarea.style.position = 'fixed';
          textarea.style.opacity = '0';
          document.body.appendChild(textarea);
          textarea.select();
          copied = document.execCommand('copy');
          textarea.remove();
        }
        if (!copied) throw new Error('浏览器未允许复制');
        this.setStatus('multiWave JSON 已复制到剪贴板');
      } catch (error) {
        this.setStatus('复制失败：' + (error.message || String(error)), true);
      }
    }

    updateFormulaControls() {
      if (!this.meta || this.displayControlRow == null) return;
      const row = this.meta.rows[this.displayControlRow];
      if (!row) return;
      const multiWave = this.isMultiWaveRow(row.index);
      this.formulaToggleButton.disabled = multiWave;
      if (multiWave) {
        this.formulaToggleButton.classList.remove('active');
        this.formulaToggleButton.setAttribute('aria-pressed', 'false');
        this.formulaSettings.hidden = true;
        this.displayPopover.classList.remove('formula-active');
        return;
      }
      const rowId = String(row.rowId || ('source:' + row.index));
      const formula = this.transientFormulaState.formulas[rowId] || null;
      const active = !!formula;
      this.formulaToggleButton.classList.toggle('active', active);
      this.formulaToggleButton.setAttribute('aria-pressed', String(active));
      this.formulaSettings.hidden = !active;
      this.displayPopover.classList.toggle('formula-active', active);
      if (!active) return;
      const draft = this.formulaDrafts.get(rowId) || null;
      const dirty = !!draft && !this.formulaValuesEqual(draft, formula);
      const displayedFormula = dirty ? draft : formula;
      if (!this.formulaEditorActive && this.formulaSelectionState.rowId !== rowId) {
        const end = String(displayedFormula.cycle0 || '').length;
        this.formulaSelectionState = { rowId, field: 'cycle0', start: end, end };
      }
      if (!this.formulaEditorActive) {
        this.formulaCycle0Input.value = String(displayedFormula.cycle0 || '');
        this.formulaCycle05Input.value = String(displayedFormula.cycle05 || '');
      }
      const analysis = dirty ? null : this.analyzeScopeFormulas();
      const item = dirty ? null : this.formulaItemForRow(row.index, analysis);
      const names = this.formulaSignalNames();
      this.formulaCycle0Highlight.innerHTML = FormulaEngine
        ? FormulaEngine.highlightExpression(
          displayedFormula.cycle0 || '', item && item.cycle0, names, row.name)
        : escapeHtml(displayedFormula.cycle0 || '');
      this.formulaCycle05Highlight.innerHTML = FormulaEngine
        ? FormulaEngine.highlightExpression(
          displayedFormula.cycle05 || '', item && item.cycle05, names, row.name)
        : escapeHtml(displayedFormula.cycle05 || '');
      const displayedLibraries = dirty
        ? this.formulaLibrariesFromText(displayedFormula)
        : (item ? item.libraries : (formula.libraries || []));
      const libraries = new Set(displayedLibraries);
      this.formulaSettings.querySelectorAll('[data-scope-formula-library]').forEach((chip) => {
        chip.classList.toggle('active', libraries.has(chip.dataset.scopeFormulaLibrary));
      });
      const workerFormula = row.formula || null;
      const error = dirty
        ? String(draft.error || '')
        : (item && item.error ? item.error : (workerFormula && workerFormula.error || ''));
      this.formulaFeedback.textContent = dirty
        ? (error || '有未应用的修改；点击“应用”后检查公式并更新波形')
        : (error
          ? error
          : ((formula.cycle0 || formula.cycle05)
            ? '公式有效；边界无法取值时输出 x'
            : '两个公式均为空，当前输出为 x'));
      this.formulaFeedback.classList.toggle('is-error', !!error);
      this.formulaFeedback.classList.toggle('is-pending', dirty && !error);
      const preview = workerFormula && Array.isArray(workerFormula.preview)
        ? workerFormula.preview
        : [];
      this.formulaPreviewValues.textContent = dirty
        ? '预览：应用后更新'
        : (preview.length
          ? ('预览：' + preview.map((value, index) => (
            String(index / 2) + '=' + String(value)
          )).join('  '))
          : '预览：等待计算');
      this.formulaPythonPreview.textContent = dirty
        ? '应用后生成转换代码'
        : (item && FormulaEngine ? FormulaEngine.pythonPreview(item) : '');
      this.formulaJsonPreview.textContent = this.formulaJsonText(
        row,
        displayedFormula
      );
      this.formulaJsonSummary.textContent = dirty
        ? '公式 JSON 预览（未应用）'
        : '公式 JSON 预览';
      this.formulaApplyButton.disabled = !dirty || this.formulaApplyInFlight;
      this.formulaApplyButton.textContent = this.formulaApplyInFlight ? '应用中…' : '应用';
      this.formulaCopyButton.disabled = dirty || !!error || this.formulaApplyInFlight;
    }

    updateFormulaDraftFromInputs() {
      if (!this.meta || this.displayControlRow == null) return;
      const rowId = this.rowId(this.displayControlRow);
      const applied = rowId && this.transientFormulaState.formulas[rowId];
      if (!applied) return;
      const draft = {
        cycle0: this.formulaCycle0Input.value,
        cycle05: this.formulaCycle05Input.value,
        libraries: [],
        error: ''
      };
      if (this.formulaValuesEqual(draft, applied)) this.formulaDrafts.delete(rowId);
      else this.formulaDrafts.set(rowId, draft);
      this.updateFormulaControls();
    }

    async applyCurrentFormulaDraft() {
      if (!this.meta || this.displayControlRow == null || !FormulaEngine
          || this.formulaApplyInFlight) return;
      const row = this.meta.rows[this.displayControlRow];
      if (!row) return;
      const rowId = this.rowId(row.index);
      const applied = this.transientFormulaState.formulas[rowId];
      const draft = this.formulaDrafts.get(rowId);
      if (!applied || !draft || this.formulaValuesEqual(draft, applied)) {
        this.formulaDrafts.delete(rowId);
        this.updateFormulaControls();
        this.setStatus('公式没有需要应用的修改');
        return;
      }
      const candidate = {
        cycle0: String(draft.cycle0 || ''),
        cycle05: String(draft.cycle05 || ''),
        libraries: []
      };
      const analysis = this.analyzeScopeFormulas({ [rowId]: candidate });
      const item = this.formulaItemForRow(row.index, analysis);
      if (!item || !item.valid) {
        draft.error = item && item.error ? item.error : '公式检查失败';
        this.formulaDrafts.set(rowId, draft);
        this.updateFormulaControls();
        this.setStatus('公式未应用：' + draft.error, true);
        return;
      }
      this.formulaApplyInFlight = true;
      this.transientFormulaState.formulas[rowId] = {
        cycle0: candidate.cycle0,
        cycle05: candidate.cycle05,
        libraries: item.libraries.slice()
      };
      this.formulaDrafts.delete(rowId);
      this.updateFormulaControls();
      try {
        await this.refreshFormulaSession({ preservePopover: true, persist: true, force: true });
        this.setStatus('公式已应用并更新波形');
      } finally {
        this.formulaApplyInFlight = false;
        if (!this.displayPopover.hidden) this.updateFormulaControls();
      }
    }

    async toggleSignalFormula() {
      if (!this.meta || this.displayControlRow == null || !FormulaEngine) {
        this.setStatus('公式模块不可用', true);
        return;
      }
      if (this.isMultiWaveRow(this.displayControlRow)) {
        this.setStatus('多波形行不能启用公式', true);
        return;
      }
      const rowId = this.rowId(this.displayControlRow);
      if (!rowId) return;
      this.closeFormulaVariablePicker(false);
      this.formulaDrafts.delete(rowId);
      const wasEnabled = !!this.transientFormulaState.formulas[rowId];
      if (wasEnabled) {
        delete this.transientFormulaState.formulas[rowId];
        this.setStatus('已取消该信号的临时公式');
      } else {
        this.transientFormulaState.formulas[rowId] = {
          cycle0: '',
          cycle05: '',
          libraries: []
        };
        this.setStatus('已启用公式，可分别填写 0 cycle 和 0.5 cycle');
      }
      if (wasEnabled) {
        await this.refreshFormulaSession({ preservePopover: true, persist: true });
      } else {
        this.persistTransientFormulaState();
        this.updateFormulaControls();
        this.positionDisplayPopover();
      }
    }

    visibleRowIds() {
      return this.meta && Array.isArray(this.meta.rows)
        ? this.meta.rows.map((row) => String(row.rowId || ('source:' + row.index)))
        : [];
    }

    timelineState() {
      return {
        total: this.meta.totalColumns, start: this.viewStart, end: this.viewEnd,
        cursorA: this.cursorA, cursorB: this.cursorB, cursorC: this.cursorC,
        rangeStart: this.rangeStartInput.value, rangeEnd: this.rangeEndInput.value,
        target: this.targetInput.value
      };
    }

    simplifyStep() {
      return this.methodSelect.value === 'uniform' ? 1 : this.meta.simplifyStep || 1;
    }

    updateTimelineLimits(total) {
      this.targetInput.max = String(Math.max(2, total / this.simplifyStep()));
      this.root.style.setProperty('--scope-column-width', String(Math.ceil(total)).length + 'ch');
    }

    syncTimeline(state, fit = false) {
      this.finishOverviewDrag();
      const total = this.meta.totalColumns;
      const span = fit ? total : Math.min(state.end - state.start, total);
      this.viewStart = clamp(state.start, 0, total - span);
      this.viewEnd = this.viewStart + span;
      this.updateWindowStatus();
      // Cursor coordinates are samples (end exclusive); connections can use the right edge.
      const last = this.cursorColumnForRow(total, this.activeCursorRow);
      for (const key of ['cursorA', 'cursorB', 'cursorC']) {
        this[key] = state[key] == null ? null : clamp(state[key], 0, last);
      }
      const selection = this.columnSelection;
      if (selection) {
        if (selection.start >= total) this.columnSelection = null;
        else {
          selection.end = Math.min(selection.end, total);
          if (selection.cursorColumn != null) selection.cursorColumn = clamp(selection.cursorColumn, 0, last);
        }
      }
      this.updateTimelineLimits(total);
      this.targetInput.value = String(clamp(Number(state.target) || 2, 2, Number(this.targetInput.max)));
      const start = clamp(Number(state.rangeStart) || 1, 1, total);
      this.rangeStartInput.value = String(start);
      this.rangeEndInput.value = String(clamp(Number(state.rangeEnd) || total, start, total));
      this.cursorNavigationSequence++;
    }

    remapMeasurements(previousRows, rowsByOldId) {
      const remap = point => {
        if (!point || point.column > this.meta.totalColumns) return null;
        const row = rowsByOldId ? rowsByOldId.get(previousRows[point.rowIndex]?.rowId) : this.meta.rows[point.rowIndex];
        return row ? { ...point, rowIndex: row.index } : null;
      };
      this.connections = this.connections.flatMap(connection => {
        const start = remap(connection.start), end = remap(connection.end);
        return start && end ? [{ ...connection, start, end }] : [];
      });
      if (!this.connections.some(connection => connection.id === this.selectedConnectionId)) this.selectedConnectionId = '';
      this.connectionDraftStart = remap(this.connectionDraftStart);
      this.connectionHover = remap(this.connectionHover);
      this.pointLabels.remapRows(rowsByOldId);
    }

    scrollRowIntoView(rowIndex) {
      if (!this.meta || !this.meta.rows.length || !this.plotViewport) return;
      const index = clamp(Math.floor(Number(rowIndex) || 0), 0, this.meta.rows.length - 1);
      const top = this.rowTop(index);
      const bottom = top + this.rowHeight(index);
      const viewportTop = this.plotViewport.scrollTop;
      const viewportHeight = Math.max(1, this.plotViewport.clientHeight);
      const viewportBottom = viewportTop + viewportHeight;
      const padding = Math.min(16, Math.max(4, Math.floor(viewportHeight / 10)));
      let nextScrollTop = viewportTop;
      if (top < viewportTop + padding) nextScrollTop = Math.max(0, top - padding);
      else if (bottom > viewportBottom - padding) {
        nextScrollTop = Math.max(0, bottom - viewportHeight + padding);
      }
      if (nextScrollTop === viewportTop) return;
      this.plotViewport.scrollTop = nextScrollTop;
      this.signalScroll.scrollTop = nextScrollTop;
      this.positionPlotCanvas();
      this.scheduleWindowRequest();
    }

    async commitRowOperation(change, options) {
      if (!this.meta || this.rowOperationInFlight || this.historyRestoreInFlight) return false;
      if (this.formulaRefreshInFlight) {
        this.setStatus('公式正在更新，请稍后再操作波形行', true);
        return false;
      }
      if (this.signalNameEditor) this.finishSignalNameEdit(true);
      this.syncTransientSignalNames();
      const historySnapshot = this.snapshot({ includeRowState: true });
      const settings = options || {};
      this.closeDisplayPopover();
      this.closeStylePopover();
      if (this.connectionMode) this.setConnectionMode(false);
      this.selectedPoint = null;
      this.columnSelection = null;
      this.updatePointEditor();
      this.updateCursorControls();
      this.rowOperationInFlight = true;
      this.updateHistoryButtons();
      this.updateRowOperationControls();
      try {
        change();
        const refreshed = await this.refreshFormulaSession({
          focusRowId: settings.focusRowId || '',
          persist: true,
          force: true
        });
        if (refreshed === false) throw new Error('波形行刷新失败');
        this.pushHistorySnapshot(historySnapshot);
        this.draw();
        if (settings.focusRowId) {
          global.requestAnimationFrame(() => this.scrollRowIntoView(this.activeCursorRow));
        }
        if (settings.status) this.setStatus(settings.status);
        if (settings.log) this.log('scope-row', settings.log);
        return true;
      } catch (error) {
        if (historySnapshot && historySnapshot.rowState) {
          this.transientFormulaState = normalizeTransientFormulaState(
            historySnapshot.rowState.transientFormulaState
          );
          this.formulaDrafts = new Map((historySnapshot.rowState.formulaDrafts || []).map(
            (entry) => [String(entry[0]), clone(entry[1])]
          ));
          await this.refreshFormulaSession({
            focusRowId: historySnapshot.rowState.activeRowId || '',
            persist: true,
            force: true
          });
          this.connections = clone(historySnapshot.connections || []);
          this.pointLabels.restore(historySnapshot.pointLabels);
        }
        this.setStatus('波形行操作失败：' + (error.message || String(error)), true);
        this.log('scope-row', {
          phase: 'operation-error',
          message: error && error.message ? error.message : String(error)
        });
        return false;
      } finally {
        this.rowOperationInFlight = false;
        this.updateHistoryButtons();
        this.updateRowOperationControls();
      }
    }

    async addTransientSignal() {
      if (!this.meta) return;
      const names = new Set(Object.keys(this.transientFormulaState.signalNames).map(
        (rowId) => String(this.transientFormulaState.signalNames[rowId] || '')
      ));
      this.meta.rows.forEach((row) => names.add(String(
        this.signalNames[row.index] == null ? row.name : this.signalNames[row.index]
      )));
      this.transientFormulaState.extraSignals.forEach((entry) => names.add(String(entry.name || '')));
      let number = 1;
      while (names.has('Signal' + number)) number += 1;
      const name = 'Signal' + number;
      const id = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 9);
      const rowId = 'extra:' + id;
      const order = this.visibleRowIds();
      const insertIndex = order.length
        ? clamp(this.activeCursorRow + 1, 0, order.length)
        : 0;
      await this.commitRowOperation(() => {
        this.transientFormulaState.extraSignals.push({ id, name });
        this.transientFormulaState.signalNames[rowId] = name;
        order.splice(insertIndex, 0, rowId);
        this.transientFormulaState.rowOrder = order;
      }, {
        focusRowId: rowId,
        status: '已在当前行下方新增临时空波形：' + name,
        log: { phase: 'add', rowId, name, insertIndex }
      });
    }

    async addTransientMultiWaveSignal() {
      if (!this.meta) return;
      const names = new Set(this.meta.rows.map((row) => String(
        this.signalNames[row.index] == null ? row.name : this.signalNames[row.index]
      )).filter(Boolean));
      let suffix = 1;
      let name = 'multiWave';
      while (names.has(name)) {
        suffix += 1;
        name = 'multiWave' + suffix;
      }
      const availableRows = this.availableMultiWaveSourceRows(-1);
      const active = availableRows.find((row) => row.index === this.activeCursorRow);
      const orderedSources = active
        ? [active].concat(availableRows.filter((row) => row !== active))
        : availableRows;
      const sources = orderedSources.slice(0, 2).map((row) => this.signalDisplayName(row.index));
      const id = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 9);
      const rowId = 'extra:' + id;
      const order = this.visibleRowIds();
      const insertIndex = order.length
        ? clamp(this.activeCursorRow + 1, 0, order.length)
        : 0;
      const created = await this.commitRowOperation(() => {
        this.transientFormulaState.extraSignals.push({ id, name });
        this.transientFormulaState.signalNames[rowId] = name;
        this.transientFormulaState.multiWaves[rowId] = sources;
        order.splice(insertIndex, 0, rowId);
        this.transientFormulaState.rowOrder = order;
      }, {
        focusRowId: rowId,
        status: '已新增组合模拟波形：' + name,
        log: { phase: 'add-multi-wave', rowId, name, sources, insertIndex }
      });
      if (!created) return;
      const rowIndex = this.meta.rows.findIndex((row) => String(row.rowId) === rowId);
      const anchor = rowIndex >= 0 && this.signalList.querySelector(
        '[data-scope-display-row="' + rowIndex + '"]'
      );
      if (anchor) this.openDisplayPopover(rowIndex, anchor);
    }

    async deleteActiveSignal() {
      const row = this.meta && this.meta.rows[this.activeCursorRow];
      if (!row || this.isSignalFiltered(row.index) || row.arrayGroup?.index < 0) return;
      const rowId = String(row.rowId || ('source:' + row.index));
      const name = this.signalDisplayName(row.index);
      const order = this.visibleRowIds().filter((candidate) => candidate !== rowId);
      const focusRowId = order[Math.min(row.index, order.length - 1)] || '';
      await this.commitRowOperation(() => {
        this.transientFormulaState.rowOrder = order;
        if (row.transient) {
          const extraId = rowId.indexOf('extra:') === 0 ? rowId.slice(6) : rowId;
          this.transientFormulaState.extraSignals = this.transientFormulaState.extraSignals.filter(
            (entry) => String(entry.id) !== extraId
          );
          delete this.transientFormulaState.formulas[rowId];
          delete this.transientFormulaState.multiWaves[rowId];
          delete this.transientFormulaState.multiWaveHidden[rowId];
          delete this.transientFormulaState.multiWaveScales[rowId];
          delete this.transientFormulaState.signalNames[rowId];
          delete this.transientFormulaState.delays[rowId];
          this.formulaDrafts.delete(rowId);
        } else if (this.transientFormulaState.hiddenRows.indexOf(rowId) < 0) {
          this.transientFormulaState.hiddenRows.push(rowId);
        }
      }, {
        focusRowId,
        status: '已删除波形：' + name + '；可使用撤销恢复',
        log: { phase: 'delete', rowId, name, transient: !!row.transient }
      });
    }

    setMultiWaveLegendHover(item) {
      if (!item || !this.meta) return;
      const rowIndex = Number(item.dataset.scopeMultiWaveRow);
      const sourceName = String(item.dataset.scopeMultiWaveName || '');
      const row = this.meta.rows[rowIndex];
      if (!row || !sourceName) return;
      const rowId = String(row.rowId || ('source:' + row.index));
      if (this.multiWaveLegendHover
          && this.multiWaveLegendHover.rowId === rowId
          && this.multiWaveLegendHover.sourceName === sourceName) return;
      this.signalList.querySelectorAll('.scope-multi-wave-legend-item.is-hovered')
        .forEach((entry) => entry.classList.remove('is-hovered'));
      item.classList.add('is-hovered');
      this.multiWaveLegendHover = { rowId, sourceName };
      this.draw();
    }

    clearMultiWaveLegendHover(item) {
      if (!item || this.multiWaveLegendDrag) return;
      item.classList.remove('is-hovered');
      const rowIndex = Number(item.dataset.scopeMultiWaveRow);
      const row = this.meta && this.meta.rows[rowIndex];
      const rowId = row ? String(row.rowId || ('source:' + row.index)) : '';
      const sourceName = String(item.dataset.scopeMultiWaveName || '');
      if (!this.multiWaveLegendHover
          || this.multiWaveLegendHover.rowId !== rowId
          || this.multiWaveLegendHover.sourceName !== sourceName) return;
      this.multiWaveLegendHover = null;
      this.draw();
    }

    updateMultiWaveLegendItemState(item, visible) {
      if (!item) return;
      const sourceName = String(item.dataset.scopeMultiWaveName || '');
      item.classList.toggle('is-hidden', !visible);
      item.setAttribute('aria-pressed', String(visible));
      item.setAttribute(
        'aria-label',
        sourceName + (visible ? '，当前显示，单击隐藏' : '，当前隐藏，单击显示')
      );
      item.title = (visible ? '单击隐藏 ' : '单击显示 ') + sourceName
        + '；按住鼠标左键拖动可调整显示层级';
    }

    toggleMultiWaveLegendSource(item) {
      if (!item || !this.meta) return;
      const rowIndex = Number(item.dataset.scopeMultiWaveRow);
      const sourceName = String(item.dataset.scopeMultiWaveName || '');
      const row = this.meta.rows[rowIndex];
      if (!row || !sourceName || !this.isMultiWaveRow(rowIndex)) return;
      const rowId = String(row.rowId || ('source:' + row.index));
      const hidden = new Set(this.multiWaveHiddenDefinition(rowIndex));
      const historySnapshot = this.snapshot({ includeRowState: true });
      const nextVisible = hidden.has(sourceName);
      if (nextVisible) hidden.delete(sourceName);
      else hidden.add(sourceName);
      if (hidden.size) this.transientFormulaState.multiWaveHidden[rowId] = Array.from(hidden);
      else delete this.transientFormulaState.multiWaveHidden[rowId];
      this.persistTransientFormulaState();
      this.pushHistorySnapshot(historySnapshot);
      this.setActiveCursorRow(rowIndex);
      this.updateMultiWaveLegendItemState(item, nextVisible);
      this.pointLabels.invalidate();
      this.cursorReadoutSignature = '';
      this.scheduleCursorReadout();
      this.scheduleWindowRequest();
      this.scheduleOverviewDataRequest();
      this.draw();
      this.setStatus(sourceName + (nextVisible ? ' 已显示' : ' 已隐藏'));
      this.log('scope-multi-wave-legend', {
        phase: 'visibility', rowId, sourceName, visible: nextVisible
      });
    }

    applyMultiWaveLegendOrder(rowIndex, requestedOrder) {
      const row = this.meta && this.meta.rows[rowIndex];
      if (!row || !this.isMultiWaveRow(rowIndex)) return;
      const current = this.multiWaveDefinition(rowIndex);
      const allowed = new Set(current);
      const next = normalizeMultiWaveDefinition(requestedOrder).filter((name) => allowed.has(name));
      current.forEach((name) => {
        if (next.indexOf(name) < 0) next.push(name);
      });
      if (current.length === next.length
          && current.every((name, index) => name === next[index])) return;
      const historySnapshot = this.snapshot({ includeRowState: true });
      const rowId = String(row.rowId || ('source:' + row.index));
      this.transientFormulaState.multiWaves[rowId] = next;
      if (row.multiWave) {
        row.multiWave.signals = next.slice();
        row.multiWave.sources = this.orderedMultiWaveEntries(rowIndex, row.multiWave.sources);
      }
      this.persistTransientFormulaState();
      this.pushHistorySnapshot(historySnapshot);
      const scrollTop = this.signalScroll.scrollTop;
      this.renderSignalRows();
      this.signalScroll.scrollTop = scrollTop;
      this.plotViewport.scrollTop = scrollTop;
      this.draw();
      this.setStatus('已更新 ' + this.signalDisplayName(rowIndex) + ' 的波形显示层级');
      this.log('scope-multi-wave-legend', {
        phase: 'order', rowId, order: next.slice()
      });
    }

    startMultiWaveLegendDrag(event, item) {
      if (!item || event.button !== 0 || this.multiWaveLegendDrag || !this.meta) return;
      const rowIndex = Number(item.dataset.scopeMultiWaveRow);
      const sourceName = String(item.dataset.scopeMultiWaveName || '');
      const row = this.meta.rows[rowIndex];
      const legend = item.closest('.scope-multi-wave-legend');
      if (!row || !legend || !sourceName) return;
      event.preventDefault();
      event.stopPropagation();
      const rowId = String(row.rowId || ('source:' + row.index));
      const initialOrder = Array.from(legend.querySelectorAll(
        '[data-scope-multi-wave-legend-item]'
      )).map((entry) => String(entry.dataset.scopeMultiWaveName || ''));
      this.setActiveCursorRow(rowIndex);
      this.multiWaveLegendHover = { rowId, sourceName };
      this.multiWaveLegendDrag = {
        pointerId: event.pointerId,
        rowIndex,
        rowId,
        sourceName,
        startX: event.clientX,
        startY: event.clientY,
        started: false,
        initialOrder,
        targetIndex: Math.max(0, initialOrder.indexOf(sourceName)),
        item,
        legend
      };
      try { item.setPointerCapture(event.pointerId); } catch (_error) {}
      this.log('scope-multi-wave-legend', {
        phase: 'drag-ready', rowId, sourceName, order: initialOrder.slice()
      });
    }

    moveMultiWaveLegendDrag(event) {
      const drag = this.multiWaveLegendDrag;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const distance = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
      if (!drag.started && distance < 4) return;
      if (!drag.started) {
        drag.started = true;
        drag.item.classList.add('is-dragging');
        document.body.classList.add('scope-multi-wave-legend-dragging');
        this.log('scope-multi-wave-legend', {
          phase: 'drag-start', rowId: drag.rowId, sourceName: drag.sourceName
        });
        this.draw();
      }
      event.preventDefault();
      event.stopPropagation();
      drag.item.style.transform = 'translateY(' + (event.clientY - drag.startY) + 'px)';
      const candidates = Array.from(drag.legend.querySelectorAll(
        '[data-scope-multi-wave-legend-item]'
      )).filter((item) => item !== drag.item);
      const before = candidates.find((item) => {
        const rect = item.getBoundingClientRect();
        return event.clientY < rect.top + rect.height / 2;
      });
      drag.legend.querySelectorAll('.is-drop-before, .is-drop-after').forEach((item) => {
        item.classList.remove('is-drop-before', 'is-drop-after');
      });
      drag.targetIndex = before ? candidates.indexOf(before) : candidates.length;
      if (before) before.classList.add('is-drop-before');
      else if (candidates.length) candidates[candidates.length - 1].classList.add('is-drop-after');
      const legendRect = drag.legend.getBoundingClientRect();
      if (event.clientY < legendRect.top + 14) drag.legend.scrollTop -= 8;
      else if (event.clientY > legendRect.bottom - 14) drag.legend.scrollTop += 8;
    }

    finishMultiWaveLegendDrag(event, canceled) {
      const drag = this.multiWaveLegendDrag;
      if (!drag || (event && drag.pointerId !== event.pointerId)) return;
      this.multiWaveLegendDrag = null;
      try { drag.item.releasePointerCapture(drag.pointerId); } catch (_error) {}
      drag.item.classList.remove('is-dragging');
      drag.item.style.transform = '';
      drag.legend.querySelectorAll('.is-drop-before, .is-drop-after').forEach((item) => {
        item.classList.remove('is-drop-before', 'is-drop-after');
      });
      document.body.classList.remove('scope-multi-wave-legend-dragging');
      if (!drag.started) {
        if (!drag.item.matches(':hover')) {
          drag.item.classList.remove('is-hovered');
          if (this.multiWaveLegendHover
              && this.multiWaveLegendHover.rowId === drag.rowId
              && this.multiWaveLegendHover.sourceName === drag.sourceName) {
            this.multiWaveLegendHover = null;
            this.draw();
          }
        }
        return;
      }
      if (event) {
        event.preventDefault();
        event.stopPropagation();
      }
      const now = global.performance && typeof global.performance.now === 'function'
        ? global.performance.now()
        : Date.now();
      this.suppressMultiWaveLegendClickUntil = now + 350;
      this.suppressSignalRowClickUntil = now + 350;
      this.multiWaveLegendHover = null;
      if (canceled) {
        const scrollTop = this.signalScroll.scrollTop;
        this.renderSignalRows();
        this.signalScroll.scrollTop = scrollTop;
        this.plotViewport.scrollTop = scrollTop;
        this.draw();
        return;
      }
      const order = drag.initialOrder.filter((name) => name !== drag.sourceName);
      order.splice(clamp(drag.targetIndex, 0, order.length), 0, drag.sourceName);
      this.log('scope-multi-wave-legend', {
        phase: 'drag-finish',
        rowId: drag.rowId,
        sourceName: drag.sourceName,
        targetIndex: drag.targetIndex,
        order: order.slice()
      });
      this.applyMultiWaveLegendOrder(drag.rowIndex, order);
    }

    signalRowDropLocation(clientY) {
      if (!this.signalRowTargets.size || !this.meta.rows.length) return null;
      const numericY = Number(clientY);
      const y = Number.isFinite(numericY) ? numericY : 0;
      const drag = this.signalRowDrag;
      const viewportTop = drag && Number.isFinite(drag.signalViewportTop)
        ? drag.signalViewportTop
        : this.signalScroll.getBoundingClientRect().top;
      const contentHeight = this.rowOffsets[this.rowOffsets.length - 1] || 0;
      const absoluteY = clamp(y - viewportTop + this.signalScroll.scrollTop, 0, contentHeight);
      const logicalIndex = clamp(
        this.rowIndexAtOffset(absoluteY),
        0,
        Math.max(0, this.meta.rows.length - 1)
      );
      const target = this.signalRowTargets.get(logicalIndex);
      if (!target) return null;
      const start = Math.max(0, Number(target.dataset.scopeRowStart
        || target.dataset.scopeSignalRow) || 0);
      const end = Math.max(start, Number(target.dataset.scopeRowEnd
        || target.dataset.scopeSignalRow) || start);
      const targetTop = this.rowTop(start);
      const targetHeight = Math.max(1, this.rowOffsets[end + 1] - targetTop);
      const position = absoluteY < targetTop + targetHeight / 2 ? 'before' : 'after';
      return {
        element: target,
        position,
        insertionIndex: position === 'before' ? start : end + 1
      };
    }

    clearSignalRowDropIndicator(dragState) {
      const drag = dragState || this.signalRowDrag;
      if (drag && drag.dropElement) {
        drag.dropElement.classList.remove('scope-row-drop-before', 'scope-row-drop-after');
        drag.dropElement = null;
        return;
      }
      this.signalList.querySelectorAll('.scope-row-drop-before, .scope-row-drop-after')
        .forEach((element) => {
          element.classList.remove('scope-row-drop-before', 'scope-row-drop-after');
        });
    }

    updateSignalRowDropTarget(clientY) {
      const drag = this.signalRowDrag;
      if (!drag || !drag.active) return;
      const location = this.signalRowDropLocation(clientY);
      this.clearSignalRowDropIndicator(drag);
      if (!location) return;
      let targetIndex = location.insertionIndex;
      if (targetIndex > drag.sourceIndex) targetIndex -= 1;
      targetIndex = clamp(targetIndex, 0, Math.max(0, this.meta.rows.length - 1));
      drag.targetIndex = targetIndex;
      if (targetIndex === drag.sourceIndex) return;
      drag.dropElement = location.element;
      location.element.classList.add(
        location.position === 'before' ? 'scope-row-drop-before' : 'scope-row-drop-after'
      );
    }

    scheduleSignalRowDragAutoScroll() {
      if (this.signalRowDragAutoScrollFrame || !this.signalRowDrag
          || !this.signalRowDrag.active) return;
      this.signalRowDragAutoScrollFrame = global.requestAnimationFrame(() => {
        this.signalRowDragAutoScrollFrame = 0;
        const drag = this.signalRowDrag;
        if (!drag || !drag.active) return;
        const rect = this.signalScroll.getBoundingClientRect();
        const edgeSize = Math.min(44, Math.max(24, rect.height / 5));
        let delta = 0;
        if (drag.clientY < rect.top + edgeSize) {
          delta = -Math.max(4, (rect.top + edgeSize - drag.clientY) / 3);
        } else if (drag.clientY > rect.bottom - edgeSize) {
          delta = Math.max(4, (drag.clientY - (rect.bottom - edgeSize)) / 3);
        }
        if (!delta) return;
        const contentHeight = this.rowOffsets[this.rowOffsets.length - 1] || 0;
        const maximum = Math.max(0, contentHeight - this.plotViewport.clientHeight);
        const previous = this.plotViewport.scrollTop;
        const next = clamp(previous + delta, 0, maximum);
        if (Math.abs(next - previous) < 0.5) return;
        this.plotViewport.scrollTop = next;
        this.signalScroll.scrollTop = next;
        this.positionPlotCanvas();
        this.scheduleWindowRequest();
        this.updateSignalRowDropTarget(drag.clientY);
        this.scheduleSignalRowDragAutoScroll();
      });
    }

    startSignalRowDrag(event, dragTarget) {
      if (!event || event.button !== 0 || event.isPrimary === false
          || (event.pointerType && event.pointerType !== 'mouse')
          || !this.meta || !Array.isArray(this.meta.rows) || this.meta.rows.length < 2
          || this.signalRowDrag || this.rowOperationInFlight
          || this.historyRestoreInFlight || this.formulaRefreshInFlight
          || event.target.closest('input, textarea, select')) return;
      if (this.signalNameEditor) {
        this.finishSignalNameEdit(true);
        return;
      }
      const rowElement = dragTarget.closest('[data-scope-signal-row]');
      const sourceIndex = Number(dragTarget.dataset.scopeRowDrag);
      if (!rowElement || !Number.isInteger(sourceIndex) || !this.meta.rows[sourceIndex]) return;
      const captureTarget = event.target && typeof event.target.setPointerCapture === 'function'
        ? event.target
        : dragTarget;
      this.signalRowDrag = {
        pointerId: event.pointerId,
        captureTarget,
        rowElement,
        sourceIndex,
        targetIndex: sourceIndex,
        startX: event.clientX,
        startY: event.clientY,
        clientY: event.clientY,
        signalViewportTop: this.signalScroll.getBoundingClientRect().top,
        dropElement: null,
        active: false
      };
      try { captureTarget.setPointerCapture(event.pointerId); } catch (_error) {}
    }

    moveSignalRowDrag(event) {
      const drag = this.signalRowDrag;
      if (!drag || drag.pointerId !== event.pointerId) return;
      drag.clientY = event.clientY;
      if (!drag.active) {
        const distance = Math.hypot(
          event.clientX - drag.startX,
          event.clientY - drag.startY
        );
        if (distance < 5) return;
        drag.active = true;
        drag.rowElement.classList.add('scope-row-drag-source');
        drag.rowElement.setAttribute('aria-grabbed', 'true');
        document.body.classList.add('scope-row-dragging');
        this.closeDisplayPopover();
        this.closeStylePopover();
        this.setActiveCursorRow(drag.sourceIndex);
        this.setStatus('正在拖动 ' + this.signalDisplayName(drag.sourceIndex) + '，松开鼠标完成移动');
        this.log('scope-row', {
          phase: 'drag-start',
          rowIndex: drag.sourceIndex,
          rowId: String(this.meta.rows[drag.sourceIndex].rowId || '')
        });
      }
      event.preventDefault();
      this.updateSignalRowDropTarget(event.clientY);
      this.scheduleSignalRowDragAutoScroll();
    }

    clearSignalRowDragVisuals(drag) {
      if (this.signalRowDragAutoScrollFrame) {
        global.cancelAnimationFrame(this.signalRowDragAutoScrollFrame);
        this.signalRowDragAutoScrollFrame = 0;
      }
      this.clearSignalRowDropIndicator(drag);
      if (drag && drag.rowElement) {
        drag.rowElement.classList.remove('scope-row-drag-source');
        drag.rowElement.removeAttribute('aria-grabbed');
      }
      document.body.classList.remove('scope-row-dragging');
    }

    finishSignalRowDrag(event, cancelled) {
      const drag = this.signalRowDrag;
      if (!drag || (event && drag.pointerId !== event.pointerId)) return;
      this.signalRowDrag = null;
      this.clearSignalRowDragVisuals(drag);
      try {
        if (drag.captureTarget && drag.captureTarget.hasPointerCapture(drag.pointerId)) {
          drag.captureTarget.releasePointerCapture(drag.pointerId);
        }
      } catch (_error) {}
      if (!drag.active) return;
      const now = global.performance && typeof global.performance.now === 'function'
        ? global.performance.now()
        : Date.now();
      this.suppressSignalRowClickUntil = now + 300;
      if (cancelled) {
        this.log('scope-row', { phase: 'drag-cancel', rowIndex: drag.sourceIndex });
        return;
      }
      if (drag.targetIndex === drag.sourceIndex) {
        this.setStatus('波形行位置未改变');
        return;
      }
      void this.moveSignalRowByDrag(drag.sourceIndex, drag.targetIndex);
    }

    async moveSignalRowByDrag(sourceIndex, targetIndex) {
      const row = this.meta && this.meta.rows[sourceIndex];
      if (!row) return;
      const order = this.visibleRowIds();
      const destination = clamp(
        Math.floor(Number(targetIndex) || 0),
        0,
        Math.max(0, order.length - 1)
      );
      if (destination === sourceIndex) return;
      const rowId = String(row.rowId || ('source:' + row.index));
      const name = this.signalDisplayName(row.index);
      await this.commitRowOperation(() => {
        order.splice(sourceIndex, 1);
        order.splice(destination, 0, rowId);
        this.transientFormulaState.rowOrder = order;
      }, {
        focusRowId: rowId,
        status: '已将 ' + name + ' 移动到第 ' + (destination + 1) + ' 行，可使用撤销恢复',
        log: {
          phase: 'move',
          method: 'drag',
          rowId,
          name,
          from: sourceIndex,
          to: destination
        }
      });
    }

    parameterDataFor(content, parsed) {
      if (!content || !global.VisualWaveDromParameters ||
          !(content.includes('$') || content.includes('noTrans') || content.includes('noCalc'))) return null;
      const source = parsed || JSON.parse(content);
      // Resolve only labels: scope formulas, signal IDs and sample buffers are not
      // parameter expressions. Send only changed rows, indexed before filtering.
      const signal = flattenSourceSignals(source.signal).map(row => ({ data: row.data }));
      const resolved = global.VisualWaveDromParameters.resolve({ parameterTables: source.parameterTables, signal });
      const labels = {};
      resolved.signal.forEach((row, index) => {
        if (row.data !== signal[index].data) labels[index] = row.data;
      });
      return labels;
    }

    async refreshParameterLabels() {
      if (this.destroyed || !this.meta) return;
      if (this.saveInFlight || this.historyRestoreInFlight || this.formulaRefreshInFlight || this.formulaApplyInFlight) {
        this.scheduleParameterRefresh();
        return;
      }
      const parameterData = this.parameterDataFor(this.document.content);
      if (parameterData) await this.refreshFormulaSession({ preservePopover: true, parameterData });
      const comparison = this.comparison;
      if (comparison?.active) {
        for (const name of new Set(Object.values(comparison.loadedNames || {}))) {
          if (name && !comparison.pendingChanges.has(name)) comparison.sourceChanged(name);
        }
      }
    }

    async refreshFormulaSession(options) {
      if (!this.meta) return;
      if (this.formulaRefreshInFlight && !(options && options.force)) {
        this.formulaRefreshQueued = true;
        return false;
      }
      const settings = options || {};
      const sequence = ++this.formulaRefreshSequence;
      const previousRows = this.meta.rows.slice();
      const selectedRow = previousRows[this.activeCursorRow];
      const activeRowId = settings.focusRowId
        || (selectedRow && String(selectedRow.rowId || ('source:' + selectedRow.index)));
      const popupRow = settings.preservePopover && this.displayControlRow != null
        ? previousRows[this.displayControlRow]
        : null;
      const popupRowId = popupRow && String(popupRow.rowId || ('source:' + popupRow.index));
      const activeFormulaInput = document.activeElement === this.formulaCycle0Input
        ? this.formulaCycle0Input
        : (document.activeElement === this.formulaCycle05Input
          ? this.formulaCycle05Input
          : null);
      const formulaEditorState = activeFormulaInput ? {
        field: activeFormulaInput === this.formulaCycle0Input ? 'cycle0' : 'cycle05',
        selectionStart: activeFormulaInput.selectionStart,
        selectionEnd: activeFormulaInput.selectionEnd,
        selectionDirection: activeFormulaInput.selectionDirection,
        scrollTop: activeFormulaInput.scrollTop,
        scrollLeft: activeFormulaInput.scrollLeft
      } : null;
      const previousById = new Map(previousRows.map((row) => {
        const rowId = String(row.rowId || ('source:' + row.index));
        return [rowId, {
          mode: this.modes[row.index],
          sourceBusFormat: row.busFormat,
          sourceAnalogFormat: row.analogFormat,
          busFormat: this.busFormats[row.index],
          analogFormat: this.analogFormats[row.index],
          style: this.rowStyles[row.index],
          height: this.rowHeights[row.index],
          collapsed: this.collapsedRows.has(row.index)
        }];
      }));
      // A history snapshot already has the names belonging to its row IDs.
      if (!settings.restoringRows) this.syncTransientSignalNames();
      this.formulaRefreshInFlight = true;
      try {
        const payload = { transient: clone(this.transientFormulaState) };
        if (settings.parameterData) {
          payload.content = this.document.content;
          payload.parameterData = settings.parameterData;
        }
        const nextMeta = await this.worker.call(settings.parameterData ? 'prepare' : 'formulas', payload);
        if (this.destroyed || nextMeta.cancelled || sequence !== this.formulaRefreshSequence) return;
        const timeline = this.timelineState();
        this.meta = nextMeta;
        this.resetWindowCache();
        this.logFormulaDiagnostics('refresh');
        this.modes = {};
        this.busFormats = {};
        this.analogFormats = {};
        this.rowStyles = {};
        this.rowHeights = [];
        this.collapsedRows = new Set();
        this.signalNames = nextMeta.rows.map(row => String(
          this.transientFormulaState.signalNames[row.rowId] ?? row.sourceName ?? row.name ?? ''
        ));
        nextMeta.rows.forEach((row) => {
          const previous = previousById.get(String(row.rowId || ('source:' + row.index)));
          this.modes[row.index] = previous ? previous.mode : row.mode;
          this.busFormats[row.index] = this.refreshedBusFormat(row.busFormat, previous?.busFormat, previous?.sourceBusFormat);
          this.analogFormats[row.index] = this.refreshedAnalogFormat(row.analogFormat, previous?.analogFormat, previous?.sourceAnalogFormat);
          this.rowStyles[row.index] = normalizeRowStyle(previous ? previous.style : row.style);
          this.rowHeights[row.index] = previous ? previous.height : (row.rowHeight || DEFAULT_ROW_HEIGHT);
          if (previous && previous.collapsed) this.collapsedRows.add(row.index);
        });
        const activeIndex = nextMeta.rows.findIndex((row) => String(
          row.rowId || ('source:' + row.index)
        ) === activeRowId);
        this.activeCursorRow = activeIndex >= 0 ? activeIndex : 0;
        if (timeline.total !== nextMeta.totalColumns) this.syncTimeline(timeline);
        const rowsById = new Map(nextMeta.rows.map(row => [row.rowId, row]));
        this.remapMeasurements(previousRows, rowsById);
        this.syncSignalNameMetadata();
        this.remapSignalFilter(rowsById);
        this.renderSignalRows();
        this.updateMeasurements();
        this.updateLayout();
        await this.requestWindow();
        if (this.dataDraftDirty && this.simplified) {
          await this.runSimplify(false, { background: true });
        } else {
          this.scheduleFormulaSimplify();
        }
        await this.updateCursorReadout();
        if (settings.persist) this.persistTransientFormulaState();
        if (popupRowId) {
          const popupIndex = nextMeta.rows.findIndex((row) => String(
            row.rowId || ('source:' + row.index)
          ) === popupRowId);
          const anchor = popupIndex >= 0 && this.signalList.querySelector(
            '[data-scope-display-row="' + popupIndex + '"]'
          );
          if (anchor) {
            if (this.displayPopoverAnchor && this.displayPopoverAnchor !== anchor) {
              this.displayPopoverAnchor.classList.remove('active');
              this.displayPopoverAnchor.setAttribute('aria-expanded', 'false');
            }
            this.displayControlRow = popupIndex;
            this.displayPopoverAnchor = anchor;
            anchor.classList.add('active');
            anchor.setAttribute('aria-expanded', 'true');
            this.displayPopover.hidden = false;
            this.displayPopover.style.visibility = 'hidden';
            this.updateDisplayPopover();
            this.positionDisplayPopover();
          }
        }
        if (formulaEditorState && !this.formulaSettings.hidden) {
          const input = formulaEditorState.field === 'cycle05'
            ? this.formulaCycle05Input
            : this.formulaCycle0Input;
          const valueLength = input.value.length;
          try { input.focus({ preventScroll: true }); } catch (_error) { input.focus(); }
          input.setSelectionRange(
            Math.min(formulaEditorState.selectionStart, valueLength),
            Math.min(formulaEditorState.selectionEnd, valueLength),
            formulaEditorState.selectionDirection || 'none'
          );
          input.scrollTop = formulaEditorState.scrollTop;
          input.scrollLeft = formulaEditorState.scrollLeft;
        }
        return true;
      } catch (error) {
        this.setStatus('公式计算失败：' + (error.message || String(error)), true);
        this.log('scope-formula', {
          phase: 'refresh-error',
          message: error && error.message ? error.message : String(error)
        });
        return false;
      } finally {
        this.formulaRefreshInFlight = false;
        this.updateRowOperationControls();
        if (this.formulaRefreshQueued) {
          this.formulaRefreshQueued = false;
          this.scheduleFormulaRefresh();
        }
      }
    }

    async copyCurrentFormulaJson() {
      if (!this.meta || this.displayControlRow == null || !FormulaEngine) return;
      const row = this.meta.rows[this.displayControlRow];
      const rowId = this.rowId(row.index);
      const formula = this.transientFormulaState.formulas[rowId];
      if (this.formulaDrafts.has(rowId)) {
        this.setStatus('请先应用公式修改，再复制 JSON', true);
        return;
      }
      const item = this.formulaItemForRow(row.index);
      if (!formula || !item || !item.valid) {
        this.setStatus('请先修正并应用公式，再复制 JSON', true);
        return;
      }
      const text = this.formulaJsonText(row, formula);
      try {
        let copied = false;
        if (navigator.clipboard && navigator.clipboard.writeText) {
          try {
            await navigator.clipboard.writeText(text);
            copied = true;
          } catch (_error) {
            copied = false;
          }
        }
        if (!copied) {
          const textarea = document.createElement('textarea');
          textarea.value = text;
          textarea.setAttribute('readonly', '');
          textarea.style.position = 'fixed';
          textarea.style.opacity = '0';
          document.body.appendChild(textarea);
          textarea.select();
          const fallbackCopied = document.execCommand('copy');
          textarea.remove();
          if (!fallbackCopied) throw new Error('浏览器未允许复制');
        }
        this.setStatus('公式 JSON 已复制到剪贴板');
      } catch (error) {
        this.setStatus('复制失败：' + (error.message || String(error)), true);
      }
    }

    renderSignalRows(remappedRows) {
      this.rebuildRowOffsets();
      this.renderSignalList(remappedRows);
    }

    signalRowControls(row, sourceRowsByName) {
      const group = row.groups && row.groups.length ? row.groups.join(' / ') : '';
      const rowHeight = this.rowHeight(row.index);
      const packedArray = row.arrayGroup?.index < 0 ? row.arrayGroup : null;
      const arrayExpanded = packedArray && this.expandedArrayGroups.has(packedArray.name);
      const name = row.name;
      const analogMode = !packedArray && this.modes[row.index] === 'analog';
      const multiWave = this.isMultiWaveRow(row.index);
      let multiWaveSources, hiddenMultiWaveSources;
      if (multiWave) {
        if (!sourceRowsByName) sourceRowsByName = new Map();
        if (!sourceRowsByName.size && !Array.isArray(row.multiWave?.sources)) {
          this.meta.rows.forEach((item) => {
            const key = this.signalDisplayName(item.index);
            if (!sourceRowsByName.has(key)) sourceRowsByName.set(key, item);
          });
        }
        const rawMultiWaveSources = row.multiWave && Array.isArray(row.multiWave.sources)
          ? row.multiWave.sources
          : this.multiWaveDefinition(row.index).map((name) => {
            let source = sourceRowsByName.get(name);
            if (source && source.index === row.index) {
              source = this.meta.rows.find((candidate) => (
                candidate.index !== row.index && this.signalDisplayName(candidate.index) === name
              ));
            }
            return source ? { name, rowIndex: source.index } : { name, rowIndex: -1 };
          });
        multiWaveSources = this.orderedMultiWaveEntries(row.index, rawMultiWaveSources);
        hiddenMultiWaveSources = new Set(this.multiWaveHiddenDefinition(row.index));
      }
      const waveColor = this.rowWaveColor(row.index);
      return `
        <button type="button" class="scope-row-collapse-button"
            data-scope-toggle-row="${row.index}" aria-expanded="true"
            title="收起信号：${escapeHtml(row.name)}"
            aria-label="收起信号 ${escapeHtml(row.name)}">-</button>
        ${packedArray ? `<button type="button" class="scope-row-collapse-button"
            data-scope-toggle-array="${row.index}" aria-expanded="${!!arrayExpanded}"
            title="${arrayExpanded ? '收起数组' : '展开数组'} ${escapeHtml(name)}"
            aria-label="${arrayExpanded ? '收起数组' : '展开数组'} ${escapeHtml(name)}">${arrayExpanded ? '▾' : '▸'}</button>` : ''}
        <button type="button" class="scope-swatch" data-scope-swatch-row="${row.index}"
            style="background:${waveColor}"
            title="设置 ${escapeHtml(row.name)} 的波形和背景颜色"
            aria-label="设置 ${escapeHtml(row.name)} 的波形和背景颜色"
            aria-haspopup="dialog" aria-expanded="false"></button>
        <span class="scope-signal-name" ${packedArray ? '' : `data-scope-row-drag="${row.index}"`}
            title="${escapeHtml(name)}${packedArray ? '' : '；按住鼠标左键拖动调整行顺序'}">
          ${group ? `<small>${escapeHtml(group)}</small>` : ''}
          ${packedArray ? `<strong class="scope-array-name" data-scope-delay-name="${row.index}">${escapeHtml(this.signalDelayLabel(name, row.delays))}</strong>` : `<button type="button" class="scope-signal-name-button"
              data-scope-name-row="${row.index}"
              data-scope-delay-name="${row.index}"
              title="点击修改信号名：${escapeHtml(row.name)}"
              aria-label="修改信号名 ${escapeHtml(row.name)}">${escapeHtml(this.signalDelayLabel(row.name, row.delays))}</button>`}
          ${multiWave ? `
            <span class="scope-multi-wave-legend" aria-label="多波形线条图例">
              ${multiWaveSources.length ? multiWaveSources.map((source, sourceIndex) => {
                const color = source.rowIndex >= 0
                  ? this.rowWaveColor(source.rowIndex)
                  : COLORS[sourceIndex % COLORS.length];
                const visible = !hiddenMultiWaveSources.has(String(source.name || ''));
                return `<button type="button"
                    class="scope-multi-wave-legend-item${visible ? '' : ' is-hidden'}"
                    data-scope-multi-wave-legend-item="${sourceIndex}"
                    data-scope-multi-wave-row="${row.index}"
                    data-scope-multi-wave-name="${escapeHtml(source.name)}"
                    aria-pressed="${visible}"
                    aria-label="${escapeHtml(source.name)}，当前${visible ? '显示' : '隐藏'}，单击${visible ? '隐藏' : '显示'}"
                    title="单击${visible ? '隐藏' : '显示'} ${escapeHtml(source.name)}；按住鼠标左键拖动可调整显示层级">
                  <i style="--scope-multi-wave-color:${color}" aria-hidden="true"></i>
                  <span>${escapeHtml(source.name)}</span>
                </button>`;
              }).join('') : '<span class="scope-multi-wave-empty">未选择源信号</span>'}
            </span>
          ` : ''}
          <em>
            <span>${packedArray ? packedArray.length + ' 个元素' : escapeHtml(String(row.sampleCount || 0)) + ' 点'}${row.unit ? ` · ${escapeHtml(row.unit)}` : ''}</span>
            <b data-scope-cursor-value-row="${row.index}">${escapeHtml(this.activeCursor || '游标')}：--</b>
          </em>
        </span>
        <button type="button" class="scope-display-mode-button"
            data-scope-display-row="${row.index}"
            aria-label="${escapeHtml(row.name)} 显示设置"
            aria-haspopup="dialog" aria-expanded="false"
            aria-controls="scope-display-popover">
          <span>${multiWave ? '多波形' : (DISPLAY_MODE_LABELS[this.modes[row.index]] || DISPLAY_MODE_LABELS.bus)}${
            !multiWave && this.transientFormulaState.formulas[String(row.rowId || ('source:' + row.index))]
              ? ' · fx'
              : ''
          }</span>
        </button>
        ${analogMode ? `
          <span class="scope-row-resize-handle" data-scope-row-resize="${row.index}"
              role="separator" aria-orientation="horizontal"
              aria-label="调整 ${escapeHtml(row.name)} 行高"
              aria-valuemin="${MIN_ANALOG_ROW_HEIGHT}" aria-valuemax="${MAX_ANALOG_ROW_HEIGHT}"
              aria-valuenow="${rowHeight}" tabindex="0" title="拖动调整模拟波形行高"></span>
        ` : ''}
      `;
    }

    prepareSignalControls(index) {
      const readout = this.cursorValueTargets.get(index);
      if (!readout?.hidden) return;
      // Keep the latest cursor value and title, even if the worker returned
      // while this row was far outside the viewport.
      const target = this.signalRowTargets.get(index);
      target.innerHTML = this.signalRowControls(this.meta.rows[index]);
      target.querySelector('[data-scope-cursor-value-row]').replaceWith(readout);
      readout.hidden = false;
    }

    renderSignalList(remappedRows, filterOnly = false) {
      if (!filterOnly) {
        this.cursorReadoutSignature = '';
        this.filterReadouts = null;
      } else if (this.cursorReadoutSignature && this.cursorReadoutSignature !== 'none') {
        // Keep only short, formatted labels for the current cursor, never DOM
        // nodes or the samples behind a filtered row.
        const saved = this.filterReadouts || new Map();
        this.cursorValueTargets.forEach((target, index) => {
          if (!saved.has(index) && target.title.length <= 512) {
            saved.set(index, { text: target.textContent, title: target.title });
          }
        });
        this.filterReadouts = saved;
      }
      this.cursorInspectSequence += 1;
      this.pendingCursorValues = null;
      this.closeDisplayPopover();
      this.closeStylePopover();
      if (!this.rowHeight(this.activeCursorRow)) {
        this.cursorNavigationSequence++;
        const visible = row => this.rowHeight(row.index) && !this.isRowCollapsed(row.index);
        const next = this.meta.rows.find(row => row.index >= this.activeCursorRow && visible(row))
          || this.meta.rows.find(visible);
        if (next) this.activeCursorRow = next.index;
      }
      const sourceRowsByName = new Map();
      const editor = this.signalNameEditor;
      const focused = editor && document.activeElement === editor.input;
      const editingIndex = editor && remappedRows ? remappedRows.get(editor.rowIndex) : editor?.rowIndex;
      // Every signal retains its layout, tab stop and readout. Build the rest
      // of a long list's controls the first time a row nears the viewport.
      this.deferSignalControls = this.meta.rows.length > 160;
      const top = this.deferSignalControls ? this.plotViewport.scrollTop : 0;
      const bottom = this.deferSignalControls ? top + this.plotViewport.clientHeight : 0;
      const rowMarkup = (row) => {
        const rowHeight = this.rowHeight(row.index);
        if (!rowHeight) return '';
        const packedArray = row.arrayGroup?.index < 0 ? row.arrayGroup : null;
        const name = row.name;
        const collapsed = this.isRowCollapsed(row.index);
        const analogMode = !packedArray && this.modes[row.index] === 'analog';
        const multiWave = this.isMultiWaveRow(row.index);
        if (collapsed) {
          if (!this.isCollapsedRunStart(row.index)) return '';
          const runRows = [];
          for (let index = row.index; index < this.meta.rows.length; index += 1) {
            if (this.isArrayElementHidden(index) || this.isSignalFiltered(index)) continue;
            if (!this.isRowCollapsed(index)) break;
            runRows.push(this.meta.rows[index]);
          }
          const runEnd = runRows[runRows.length - 1].index;
          const runActive = runRows.some((runRow) => runRow.index === this.activeCursorRow);
          const runNames = runRows.map((runRow) => this.signalDisplayName(runRow.index));
          return `
            <div class="scope-signal-row scope-signal-row-collapsed${runActive ? ' active' : ''}"
                data-row-index="${row.index}" data-scope-signal-row="${row.index}"
                data-scope-row-start="${row.index}" data-scope-row-end="${runEnd}"
                role="group" aria-label="连续收起的 ${runRows.length} 个信号"
                style="height:${rowHeight}px">
              ${runRows.map((runRow, runIndex) => `
                <button type="button" class="scope-row-collapse-button"
                    data-scope-toggle-row="${runRow.index}" aria-expanded="false"
                    title="展开信号：${escapeHtml(runNames[runIndex])}"
                    aria-label="展开信号 ${escapeHtml(runNames[runIndex])}">+</button>
              `).join('')}
            </div>
          `;
        }
        const defer = this.deferSignalControls && !packedArray && !multiWave
          && row.index !== editingIndex && row.index !== this.activeCursorRow
          && (this.rowTop(row.index + 1) < top || this.rowTop(row.index) > bottom);
        return `
          <div class="scope-signal-row${packedArray ? ' scope-array-row' : ''}${row.index === this.activeCursorRow ? ' active' : ''}${analogMode ? ' scope-signal-row-analog' : ''}${multiWave ? ' scope-signal-row-multi-wave' : ''}"
              data-row-index="${row.index}" data-scope-signal-row="${row.index}"
              tabindex="0" aria-label="选择信号 ${escapeHtml(name)}"
              style="height:${rowHeight}px">
            ${defer ? `<b hidden data-scope-cursor-value-row="${row.index}">${escapeHtml(this.activeCursor || '游标')}：--</b>`
              : this.signalRowControls(row, sourceRowsByName)}
          </div>
        `;
      };
      // Folded runs can merge or split across hidden rows. Patch the list only
      // when row identities and the one-to-one layout are both stable.
      if (!this.rowOffsets.at(-1)) {
        this.signalList.replaceChildren();
      } else if (filterOnly && !editor && !this.collapsedRows.size && this.signalRowTargets.size
          && this.signalRowTargets.size * 2 >= this.meta.rows.length - this.filteredSignalIds.size) {
        let next = null;
        for (let index = this.meta.rows.length - 1; index >= 0; index--) {
          const existing = this.signalRowTargets.get(index);
          if (!this.rowHeight(index)) {
            existing?.remove();
          } else if (existing) {
            existing.classList.toggle('active', index === this.activeCursorRow);
            next = existing;
          } else {
            const markup = rowMarkup(this.meta.rows[index]).trim();
            if (next) next.insertAdjacentHTML('beforebegin', markup);
            else this.signalList.insertAdjacentHTML('beforeend', markup);
            next = next ? next.previousElementSibling : this.signalList.lastElementChild;
          }
        }
      } else {
        this.signalList.innerHTML = this.meta.rows.map(rowMarkup).join('');
      }
      // An import can reorder rows while a name is still being typed. Reattach
      // the live input to the matched signal, never the previous row number.
      if (editor) {
        const button = editingIndex == null ? null : this.signalList.querySelector('[data-scope-name-row="' + editingIndex + '"]');
        if (button) {
          editor.rowIndex = editingIndex;
          editor.button = button;
          button.replaceWith(editor.input);
          if (focused) {
            // An offscreen row must be visible to focus the restored input.
            // Once focused, :focus-within keeps it editable without scrolling.
            const row = editor.input.closest('[data-scope-signal-row]');
            row.classList.add('scope-row-ready');
            editor.input.focus({ preventScroll: true });
            row.classList.remove('scope-row-ready');
          }
        } else {
          this.signalNameEditor = null;
          this.updateDraftState();
        }
      }
      this.signalRowTargets = new Map();
      this.signalList.querySelectorAll('[data-scope-signal-row]').forEach((target) => {
        const start = Math.max(0, Number(target.dataset.scopeRowStart
          || target.dataset.scopeSignalRow) || 0);
        const end = Math.max(start, Number(target.dataset.scopeRowEnd
          || target.dataset.scopeSignalRow) || start);
        for (let index = start; index <= end; index += 1) {
          this.signalRowTargets.set(index, target);
        }
      });
      this.cursorValueTargets = new Map();
      this.signalList.querySelectorAll('[data-scope-cursor-value-row]').forEach((target) => {
        this.cursorValueTargets.set(Number(target.dataset.scopeCursorValueRow), target);
      });
      if (firefox || webKit || this.deferSignalControls) this.prepareSignalWindow(this.plotViewport.scrollTop);
      if (this.cursorAButton) {
        this.updateCollapsedRowControls();
        this.updateCursorControls();
        if (!filterOnly) void this.updateCursorReadout();
      }
    }

    captureRowPopoverScroll(anchor) {
      // Native focus can scroll the signal list before its scroll event fires.
      if (this.signalList.contains(anchor)
          && Math.abs(this.signalScroll.scrollTop - this.plotViewport.scrollTop) >= 1) {
        this.setVerticalScrollTop(this.signalScroll.scrollTop);
      }
      this.rowPopoverScrollTop = this.plotViewport.scrollTop;
    }

    openDisplayPopover(rowIndex, anchor) {
      const index = clamp(
        Math.floor(Number(rowIndex) || 0),
        0,
        Math.max(0, this.meta.rows.length - 1)
      );
      if (!anchor || !this.meta.rows[index]) return;
      if (!this.displayPopover.hidden
          && this.displayControlRow === index
          && this.displayPopoverAnchor === anchor) {
        this.closeDisplayPopover(true);
        return;
      }
      this.closeDisplayPopover();
      this.closeStylePopover();
      this.setActiveCursorRow(index);
      this.captureRowPopoverScroll(anchor);
      this.displayControlRow = index;
      this.displayPopoverAnchor = anchor;
      anchor.classList.add('active');
      anchor.setAttribute('aria-expanded', 'true');
      this.displayPopover.hidden = false;
      this.displayPopover.style.visibility = 'hidden';
      this.updateDisplayPopover();
      this.positionDisplayPopover();
      this.setStatus('正在设置 ' + this.meta.rows[index].name + ' 的显示方式');
    }

    positionDisplayPopover() {
      const anchor = this.displayPopoverAnchor;
      if (!anchor || !this.displayPopover || this.displayPopover.hidden) return;
      const anchorRect = anchor.getBoundingClientRect();
      const popoverRect = this.displayPopover.getBoundingClientRect();
      const margin = 8;
      const viewportWidth = Math.max(1, document.documentElement.clientWidth);
      const viewportHeight = Math.max(1, document.documentElement.clientHeight);
      let left = anchorRect.right + 8;
      if (left + popoverRect.width > viewportWidth - margin) {
        left = anchorRect.left - popoverRect.width - 8;
      }
      const expanded = this.displayPopover.classList.contains('formula-active')
        || this.displayPopover.classList.contains('multi-wave-active');
      const top = expanded
        ? margin
        : clamp(
          anchorRect.top,
          margin,
          Math.max(margin, viewportHeight - popoverRect.height - margin)
        );
      this.displayPopover.style.left = clamp(
        left,
        margin,
        Math.max(margin, viewportWidth - popoverRect.width - margin)
      ) + 'px';
      this.displayPopover.style.top = top + 'px';
      this.displayPopover.style.visibility = '';
    }

    updateDisplayPopover() {
      if (!this.displayPopover || this.displayPopover.hidden || this.displayControlRow == null) return;
      const row = this.meta && this.meta.rows[this.displayControlRow];
      if (!row) {
        this.closeDisplayPopover();
        return;
      }
      const mode = this.modes[row.index] || 'bus';
      const multiWave = this.isMultiWaveRow(row.index);
      this.displayPopoverTitle.textContent = row.name;
      this.displayPopover.classList.toggle('delay-only', row.arrayGroup?.index < 0);
      Object.entries(this.delayInputs).forEach(([key, input]) => {
        if (input !== document.activeElement) input.value = String(row.delays?.[key] || 0);
      });
      this.displayModeOptions.querySelectorAll('[data-scope-display-mode]').forEach((button) => {
        const active = button.dataset.scopeDisplayMode === (multiWave ? 'analog' : mode);
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', String(active));
        button.disabled = multiWave && button.dataset.scopeDisplayMode !== 'analog';
      });
      this.displayPopover.classList.toggle('multi-wave-active', multiWave);
      const busMode = !multiWave && mode === 'bus';
      this.signalBusSettings.hidden = !busMode;
      const busFormat = normalizeBusFormat(this.busFormats[row.index]);
      this.signalBusRadixSelect.value = String(busFormat.radix);
      this.signalBusWidthInput.value = String(busFormat.bitWidth);
      this.signalBusSignedOptions.querySelectorAll('[data-scope-bus-signed]').forEach((button) => {
        const active = (button.dataset.scopeBusSigned === 'true') === busFormat.signed;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', String(active));
      });
      const analogMode = mode === 'analog';
      this.signalAnalogSettings.hidden = !analogMode || multiWave;
      this.signalAnalogRangeSettings.hidden = !analogMode;
      const format = normalizeAnalogFormat(
        this.analogFormats[row.index],
        row.detectedMode === 'analog' ? 'float' : 'unsigned'
      );
      this.signalAnalogTypeSelect.value = format.type;
      this.signalAnalogWidthInput.value = String(format.bitWidth);
      this.signalAnalogFractionInput.value = String(format.fractionalBits);
      this.signalAnalogMinInput.value = format.displayMin == null ? '' : String(format.displayMin);
      this.signalAnalogMaxInput.value = format.displayMax == null ? '' : String(format.displayMax);
      this.updateAnalogRangePlaceholders();
      this.signalAnalogRangeError.hidden = true;
      this.signalAnalogMinInput.removeAttribute('aria-invalid');
      this.signalAnalogMaxInput.removeAttribute('aria-invalid');
      this.signalAnalogInterpolationOptions.querySelectorAll('[data-scope-analog-interpolation]')
        .forEach((button) => {
          button.classList.toggle(
            'active',
            button.dataset.scopeAnalogInterpolation === format.interpolation
          );
        });
      const fixedPoint = format.type === 'ufixed' || format.type === 'sfixed';
      this.signalAnalogFractionInput.disabled = !fixedPoint;
      this.signalAnalogFractionInput.max = String(Math.max(0, format.bitWidth - 1));
      this.updateFormulaControls();
      this.updateMultiWaveControls();
      this.positionDisplayPopover();
    }

    signalDelayLabel(name, delays) {
      const offset = delays?.offset || 0;
      return offset ? name + ' (' + (offset > 0 ? '+' : '') + offset + ')' : name;
    }

    async applySignalDelays() {
      const row = this.meta?.rows[this.displayControlRow];
      if (!row) return;
      const invalid = Object.values(this.delayInputs).find((input) => !input.checkValidity());
      if (invalid) { invalid.reportValidity(); return; }
      const next = Object.fromEntries(Object.entries(this.delayInputs).map(([key, input]) => [key, Number(input.value) || 0]));
      const targets = row.arrayGroup?.index < 0
        ? this.meta.rows.filter((item) => item.arrayGroup?.anchor === row.index && item !== row) : [row];
      const previous = this.transientFormulaState.delays;
      const overrides = { ...previous };
      const selectedIds = new Set(targets.map((item) => item.rowId));
      const changeCommon = next.commDly !== (previous[targets[0]?.rowId]?.commDly ?? row.delays?.commDly ?? 0);
      let changed = false;
      for (const item of changeCommon ? this.meta.rows : targets) {
        if (item.arrayGroup?.index < 0) continue;
        const current = overrides[item.rowId] || item.delays;
        const update = {
          commDly: changeCommon || selectedIds.has(item.rowId) ? next.commDly : (current?.commDly || 0),
          dly: selectedIds.has(item.rowId) ? next.dly : (current?.dly || 0)
        };
        if (current?.commDly === update.commDly && current?.dly === update.dly) continue;
        overrides[item.rowId] = update;
        changed = true;
      }
      if (!changed) return;
      const snapshot = this.snapshot({ includeRowState: true });
      this.transientFormulaState.delays = overrides;
      try {
        const result = await this.worker.call('set-delays', { delays: overrides });
        if (this.destroyed || this.transientFormulaState.delays !== overrides) return;
        this.pushHistorySnapshot(snapshot);
        const timeline = this.timelineState();
        this.meta.totalColumns = result.totalColumns;
        this.meta.simplifyStep = result.simplifyStep;
        this.meta.rows.forEach((item) => { item.delays = result.delays[item.index]; });
        this.syncTimeline(timeline, timeline.start === 0 && timeline.end === timeline.total);
        this.remapMeasurements();
        this.signalList.querySelectorAll('[data-scope-delay-name]').forEach((element) => {
          const item = this.meta.rows[Number(element.dataset.scopeDelayName)];
          element.textContent = this.signalDelayLabel(item.name, item.delays);
        });
        this.persistTransientFormulaState();
        if (this.dataDraftDirty && this.simplified) {
          await this.runSimplify(false, { background: true });
        } else {
          this.resetSimplifiedOutput();
        }
        this.resetWindowCache();
        this.updateCursorControls();
        this.updateMeasurements();
        this.scheduleWindowRequest();
        this.scheduleOverviewDataRequest();
        void this.updateCursorReadout();
        this.markDraftDirty('presentation');
      } catch (error) {
        if (this.transientFormulaState.delays === overrides) this.transientFormulaState.delays = previous;
        this.setStatus(error.message || String(error), true);
      }
    }

    closeDisplayPopover(restoreFocus) {
      if (!this.displayPopover || this.displayPopover.hidden) return;
      this.closeFormulaVariablePicker(false);
      const anchor = this.displayPopoverAnchor;
      if (anchor) {
        anchor.classList.remove('active');
        anchor.setAttribute('aria-expanded', 'false');
      }
      this.displayControlRow = null;
      this.displayPopoverAnchor = null;
      this.formulaEditorActive = false;
      this.displayPopover.hidden = true;
      this.displayPopover.style.visibility = '';
      if (restoreFocus && anchor && anchor.isConnected) anchor.focus({ preventScroll: true });
    }

    applySignalDisplayMode(rowIndex, requestedMode) {
      const index = Math.max(0, Math.floor(Number(rowIndex) || 0));
      const row = this.meta && this.meta.rows[index];
      const nextMode = String(requestedMode || '');
      if (!row || !Object.prototype.hasOwnProperty.call(DISPLAY_MODE_LABELS, nextMode)) return;
      if (this.isMultiWaveRow(index) && nextMode !== 'analog') {
        this.setStatus('多波形行只支持模拟波形显示', true);
        this.updateDisplayPopover();
        return;
      }
      if (this.modes[index] === nextMode) {
        this.updateDisplayPopover();
        return;
      }
      this.pushHistory();
      const scrollTop = this.plotViewport.scrollTop;
      this.cursorNavigationSequence += 1;
      this.modes[index] = nextMode;
      this.activeCursorRow = index;
      this.markDraftDirty('presentation');
      this.renderSignalRows();
      this.plotViewport.scrollTop = scrollTop;
      this.signalScroll.scrollTop = scrollTop;
      this.scheduleWindowRequest();
      this.scheduleOverviewDataRequest();
      if (this.simplified) void this.runSimplify(false, { background: true });
      const nextAnchor = this.signalList.querySelector(
        '[data-scope-display-row="' + index + '"]'
      );
      if (nextAnchor) this.openDisplayPopover(index, nextAnchor);
      this.setStatus(row.name + ' 已切换为' + DISPLAY_MODE_LABELS[nextMode] + '显示');
    }

    applySignalBusFormat(requestedSigned) {
      if (!this.meta || this.displayControlRow == null) return;
      const row = this.meta.rows[this.displayControlRow];
      if (!row || this.modes[row.index] !== 'bus') return;
      const previous = normalizeBusFormat(this.busFormats[row.index]);
      const next = normalizeBusFormat({
        radix: this.signalBusRadixSelect.value,
        bitWidth: this.signalBusWidthInput.value,
        signed: typeof requestedSigned === 'boolean' ? requestedSigned : previous.signed
      });
      const changed = previous.radix !== next.radix
        || previous.bitWidth !== next.bitWidth
        || previous.signed !== next.signed;
      if (changed) {
        this.pushHistory();
        this.busFormats[row.index] = next;
        const selected = this.selectedPoint;
        if (selected?.rowIndex === row.index && this.pointLabelInput.value === this.pointLabelInput.defaultValue) {
          const point = this.simplified?.model.rows[row.index];
          if (point?.mode === 'bus') {
            this.pointLabelInput.value = this.pointLabelInput.defaultValue =
              simplifiedBusValue(point, selected.pointIndex, next);
          }
        }
      }
      this.updateDisplayPopover();
      this.positionDisplayPopover();
      if (!changed) return;
      this.markDraftDirty('presentation');
      this.cursorNavigationSequence += 1;
      this.scheduleWindowRequest();
      this.scheduleOverviewDataRequest();
      void this.updateCursorReadout();
      this.draw();
      this.setStatus(
        row.name + ' 已设为' + (next.signed ? '有符号' : '无符号')
        + BUS_RADIX_LABELS[next.radix] + '，位宽 ' + next.bitWidth
      );
    }

    applySignalAnalogFormat(requestedInterpolation) {
      if (!this.meta || this.displayControlRow == null) return;
      const row = this.meta.rows[this.displayControlRow];
      if (row && this.isMultiWaveRow(row.index)) return;
      if (!row || this.modes[row.index] !== 'analog') return;
      const previous = normalizeAnalogFormat(
        this.analogFormats[row.index],
        row.detectedMode === 'analog' ? 'float' : 'unsigned'
      );
      const next = normalizeAnalogFormat({
        type: this.signalAnalogTypeSelect.value,
        bitWidth: this.signalAnalogWidthInput.value,
        fractionalBits: this.signalAnalogFractionInput.value,
        displayMin: previous.displayMin,
        displayMax: previous.displayMax,
        interpolation: requestedInterpolation || previous.interpolation
      }, previous.type);
      const changed = previous.type !== next.type
        || previous.bitWidth !== next.bitWidth
        || previous.fractionalBits !== next.fractionalBits
        || previous.interpolation !== next.interpolation;
      if (changed) {
        this.pushHistory();
        this.analogFormats[row.index] = next;
      }
      this.updateDisplayPopover();
      this.positionDisplayPopover();
      if (!changed) return;
      this.pointLabels.invalidate();
      this.markDraftDirty('presentation');
      this.cursorNavigationSequence += 1;
      this.scheduleWindowRequest();
      this.scheduleOverviewDataRequest();
      void this.updateCursorReadout();
      if (this.simplified) void this.runSimplify(false, { background: true });
      const typeLabel = this.signalAnalogTypeSelect.options[
        this.signalAnalogTypeSelect.selectedIndex
      ].text;
      this.setStatus(
        row.name + ' 已按' + typeLabel + '解析，'
        + (next.interpolation === 'discrete' ? '离散保持' : '连续折线')
      );
    }

    updateAnalogRangePlaceholders(windowData = this.windowData) {
      if (!this.displayPopover || this.displayPopover.hidden || this.displayControlRow == null) return;
      const row = this.meta && this.meta.rows[this.displayControlRow];
      if (!row || this.modes[row.index] !== 'analog') return;
      const simplified = this.displayedSimplifiedRow(row.index);
      const data = windowData && windowData.rows[row.index] && windowData.rows[row.index].data;
      const range = simplified ? this.analogDisplayRange(row.index, null, simplified.values)
        : data && data.range || this.analogDisplayRange(row.index, row.range);
      this.signalAnalogMinInput.placeholder = String(range.min);
      this.signalAnalogMaxInput.placeholder = String(range.max);
    }

    applySignalAnalogRange() {
      const row = this.meta && this.meta.rows[this.displayControlRow];
      if (!row || this.modes[row.index] !== 'analog') return;
      const inputs = [this.signalAnalogMinInput, this.signalAnalogMaxInput];
      const values = inputs.map(input => input.value.trim() ? Number(input.value) : null);
      const invalid = inputs.some((input, index) => input.validity.badInput || values[index] != null && !Number.isFinite(values[index]));
      const invalidOrder = values[0] != null && values[1] != null
        && (!(values[1] > values[0]) || !Number.isFinite(values[1] - values[0]));
      if (invalid || invalidOrder) {
        inputs.forEach(input => input.setAttribute('aria-invalid', 'true'));
        this.signalAnalogRangeError.textContent = invalid ? '请输入有效数字，或清空以使用自动范围' : '最大值必须大于最小值，且范围必须为有限数值';
        this.signalAnalogRangeError.hidden = false;
        this.positionDisplayPopover(); return;
      }
      const previous = normalizeAnalogFormat(this.analogFormats[row.index]);
      const next = Object.assign({}, previous);
      ['displayMin', 'displayMax'].forEach((key, index) => { if (values[index] == null) delete next[key]; else next[key] = values[index]; });
      const changed = previous.displayMin !== next.displayMin || previous.displayMax !== next.displayMax;
      if (changed) {
        this.pushHistory();
        this.analogFormats[row.index] = next;
      }
      this.updateDisplayPopover();
      if (!changed) return;
      this.pointLabels.invalidate();
      this.markDraftDirty('presentation');
      this.scheduleWindowRequest(); this.scheduleOverviewDataRequest();
      this.draw();
      this.setStatus(row.name + ' 已更新模拟显示范围');
    }

    analogDisplayRange(rowIndex, range, values) {
      // Only cache the data bounds. Display limits can change without modifying samples.
      if (!range && values && this.simplifiedRanges.has(values)) {
        range = this.simplifiedRanges.get(values);
      } else if (!range && values) {
        let min = Infinity, max = -Infinity;
        values.forEach(value => {
          const number = finiteScopeNumber(value); if (number == null) return;
          min = Math.min(min, number); max = Math.max(max, number);
        });
        range = Number.isFinite(min) && Number.isFinite(max) ? { min, max } : null;
        this.simplifiedRanges.set(values, range);
      }
      return global.VisualWaveDromScopeWorkerCore.resolveAnalogDisplayRange(range, this.analogFormats[rowIndex]);
    }

    analogRangeFraction(value, range) {
      const span = range.max - range.min;
      return Number.isFinite(span)
        ? (value - range.min) / span
        : (value / 2 - range.min / 2) / (range.max / 2 - range.min / 2);
    }

    rowStyle(rowIndex) {
      const index = Math.max(0, Math.floor(Number(rowIndex) || 0));
      if (!this.rowStyles[index]) this.rowStyles[index] = normalizeRowStyle(null);
      return this.rowStyles[index];
    }

    rowWaveColor(rowIndex) {
      return this.rowStyle(rowIndex).waveColor || COLORS[rowIndex % COLORS.length];
    }

    updateStyleControls() {
      if (!this.stylePopover) return;
      const row = this.meta && this.meta.rows[this.activeCursorRow];
      const waveColorButtons = Array.from(
        this.waveColorPresets.querySelectorAll('[data-scope-wave-color]')
      );
      const rowBackgroundButtons = Array.from(
        this.rowBackgroundPresets.querySelectorAll('[data-scope-row-background]')
      );
      const columnBackgroundButtons = Array.from(
        this.columnBackgroundPresets.querySelectorAll('[data-scope-column-background]')
      );
      const controls = [
        ...waveColorButtons,
        ...rowBackgroundButtons,
        ...columnBackgroundButtons,
        this.waveColorResetButton,
        this.rowBackgroundClearButton,
        this.columnBackgroundClearButton
      ];
      controls.forEach((control) => { control.disabled = !row; });
      if (!row) {
        this.stylePopoverTitle.textContent = '';
        waveColorButtons.concat(rowBackgroundButtons, columnBackgroundButtons).forEach((button) => {
          button.classList.remove('active');
          button.setAttribute('aria-pressed', 'false');
        });
        this.updateColumnBackgroundAvailability();
        return;
      }
      const style = this.rowStyle(row.index);
      this.stylePopoverTitle.textContent = row.name;
      const effectiveWaveColor = this.rowWaveColor(row.index);
      waveColorButtons.forEach((button) => {
        const active = button.dataset.scopeWaveColor === effectiveWaveColor;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', String(active));
      });
      this.waveColorResetButton.disabled = !style.waveColor;
      rowBackgroundButtons.forEach((button) => {
        const active = button.dataset.scopeRowBackground === style.backgroundColor;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', String(active));
      });
      this.rowBackgroundClearButton.disabled = !style.backgroundColor;
      columnBackgroundButtons.forEach((button) => {
        const active = button.dataset.scopeColumnBackground === this.columnBackgroundColor;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', String(active));
      });
      this.updateColumnBackgroundAvailability();
    }

    columnBackgroundSelection() {
      const selection = this.columnSelection;
      return selection && selection.rowIndex === this.activeCursorRow ? selection : null;
    }

    updateColumnBackgroundAvailability() {
      if (!this.columnBackgroundPresets) return false;
      const row = this.meta && this.meta.rows[this.activeCursorRow];
      const selection = this.columnBackgroundSelection();
      const available = !!row && !!selection;
      this.columnBackgroundClearButton.disabled = !available;
      Array.from(
        this.columnBackgroundPresets.querySelectorAll('[data-scope-column-background]')
      ).forEach((button) => {
        button.disabled = !available;
      });
      if (this.columnBackgroundSummary) {
        this.columnBackgroundSummary.textContent = available
          ? row.name + '：第 ' + (selection.start + 1)
            + (selection.end - selection.start > 1 ? '-' + selection.end : '') + ' 列'
          : '请先在波形区域选择需要设置背景的列';
      }
      return available;
    }

    openStylePopover(rowIndex, anchor) {
      const index = clamp(
        Math.floor(Number(rowIndex) || 0),
        0,
        Math.max(0, this.meta.rows.length - 1)
      );
      if (!anchor || !this.meta.rows[index]) return;
      this.closeDisplayPopover();
      this.closeStylePopover();
      this.setActiveCursorRow(index);
      this.captureRowPopoverScroll(anchor);
      this.stylePopoverAnchor = anchor;
      anchor.classList.add('active');
      anchor.setAttribute('aria-expanded', 'true');
      this.stylePopover.hidden = false;
      this.stylePopover.style.visibility = 'hidden';
      this.updateStyleControls();
      const anchorRect = anchor.getBoundingClientRect();
      const popoverRect = this.stylePopover.getBoundingClientRect();
      const margin = 8;
      const viewportWidth = Math.max(1, document.documentElement.clientWidth);
      const viewportHeight = Math.max(1, document.documentElement.clientHeight);
      let left = anchorRect.right + 8;
      if (left + popoverRect.width > viewportWidth - margin) {
        left = anchorRect.left - popoverRect.width - 8;
      }
      const top = clamp(
        anchorRect.top,
        margin,
        Math.max(margin, viewportHeight - popoverRect.height - margin)
      );
      this.stylePopover.style.left = clamp(
        left,
        margin,
        Math.max(margin, viewportWidth - popoverRect.width - margin)
      ) + 'px';
      this.stylePopover.style.top = top + 'px';
      this.stylePopover.style.visibility = '';
      this.setStatus('正在设置 ' + this.meta.rows[index].name + ' 的波形和背景颜色');
    }

    closeStylePopover() {
      if (!this.stylePopover || this.stylePopover.hidden) return;
      if (this.stylePopoverAnchor) {
        this.stylePopoverAnchor.classList.remove('active');
        this.stylePopoverAnchor.setAttribute('aria-expanded', 'false');
      }
      this.stylePopoverAnchor = null;
      this.stylePopover.hidden = true;
      this.stylePopover.style.visibility = '';
    }

    updateSignalStyleIndicator(rowIndex) {
      const swatch = this.signalList.querySelector(
        '[data-scope-swatch-row="' + rowIndex + '"]'
      );
      if (!swatch) return;
      const color = this.rowWaveColor(rowIndex);
      swatch.style.background = color;
      const row = this.meta.rows[rowIndex];
      swatch.title = '设置 ' + (row ? row.name : '') + ' 的波形和背景颜色';
    }

    changeRowStyle(update, message) {
      const row = this.meta && this.meta.rows[this.activeCursorRow];
      if (!row) return;
      const previous = clone(this.rowStyle(row.index));
      const next = clone(previous);
      update(next);
      const normalized = normalizeRowStyle(next);
      if (JSON.stringify(previous) === JSON.stringify(normalized)) return;
      this.pushHistory();
      this.rowStyles[row.index] = normalized;
      this.updateSignalStyleIndicator(row.index);
      this.updateStyleControls();
      this.draw();
      this.markDraftDirty('presentation');
      this.setStatus(message);
    }

    applyWaveColor(presetColor) {
      const color = normalizeScopeColor(presetColor);
      if (!color) return;
      const row = this.meta.rows[this.activeCursorRow];
      this.changeRowStyle((style) => { style.waveColor = color; }, '已设置 ' + row.name + ' 的波形颜色');
    }

    resetWaveColor() {
      const row = this.meta.rows[this.activeCursorRow];
      this.changeRowStyle((style) => { style.waveColor = ''; }, '已恢复 ' + row.name + ' 的自动波形颜色');
    }

    applyRowBackground(presetColor) {
      const color = normalizeScopeColor(presetColor);
      if (!color) return;
      const row = this.meta.rows[this.activeCursorRow];
      this.changeRowStyle(
        (style) => { style.backgroundColor = color; },
        '已设置 ' + row.name + ' 的整行背景色'
      );
    }

    clearRowBackground() {
      const row = this.meta.rows[this.activeCursorRow];
      this.changeRowStyle(
        (style) => { style.backgroundColor = ''; },
        '已清除 ' + row.name + ' 的整行背景色'
      );
    }

    applyColumnBackground(clear) {
      const row = this.meta && this.meta.rows[this.activeCursorRow];
      const selection = this.columnBackgroundSelection();
      if (!row || !selection) return;
      const color = clear ? '' : normalizeScopeColor(this.columnBackgroundColor);
      if (!clear && !color) return;
      this.changeRowStyle((style) => {
        style.backgroundRanges = overlayBackgroundRange(
          style.backgroundRanges, selection.start, selection.end, color
        );
      }, (clear ? '已清除 ' : '已设置 ') + row.name + ' 选区的背景色');
    }

    resizeCanvas(canvas, width, height, pixelRatio) {
      const requestedPixelRatio = Number(pixelRatio);
      const dpr = Number.isFinite(requestedPixelRatio)
        ? Math.max(1, Math.min(2, requestedPixelRatio))
        : Math.max(1, Math.min(2, global.devicePixelRatio || 1));
      const cssWidth = Math.max(1, Math.floor(width));
      const cssHeight = Math.max(1, Math.floor(height));
      // The plot and its strips must land on the same device pixels at 125%/150%.
      const aligned = firefox && canvas === this.plotCanvas
        && Math.round(cssWidth * dpr) * Math.round(cssHeight * dpr) >= LARGE_PLOT_PIXELS;
      const round = aligned ? Math.round : Math.floor;
      const pixelWidth = round(cssWidth * dpr);
      const pixelHeight = round(cssHeight * dpr);
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
        canvas.style.width = (aligned ? pixelWidth / dpr : cssWidth) + 'px';
        canvas.style.height = (aligned ? pixelHeight / dpr : cssHeight) + 'px';
        if (canvas === this.plotCanvas) {
          this.plotBaseCacheKey = '';
          if (!aligned && this.plotOverlayLayer) {
            this.plotOverlayLayer.remove();
            this.plotOverlayLayer = null;
          }
        }
      }
      const context = canvas.getContext('2d');
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      // Canvas state survives a redraw when the backing size is unchanged.
      context.lineWidth = 1;
      return { context, width: cssWidth, height: cssHeight, dpr };
    }

    preparePlotCanvas(canvas, { batchedPan = false, opaque = false } = {}) {
      // Windows Chromium can round anti-aliased strokes differently across
      // frames on an accelerated canvas. Keep only the batched preview on CPU.
      const willReadFrequently = preferReadablePlot || (batchedPan && preferWidePaths);
      if (opaque || willReadFrequently) canvas.getContext('2d', { alpha: !opaque, willReadFrequently });
    }

    restoreCanvasBase(context, base) {
      // CSS size times fractional DPR can exceed the integer backing size.
      // Copy matching backing stores 1:1, then restore the overlay transform.
      context.save();
      context.setTransform(1, 0, 0, 1, 0, 0);
      context.clearRect(0, 0, base.width, base.height);
      context.drawImage(base, 0, 0);
      context.restore();
    }

    windowDataCoversRange(start, end, data = this.windowData) {
      if (!data) return false;
      const windowStart = Number(data.start);
      const windowEnd = Number(data.end);
      return Number.isFinite(windowStart)
        && Number.isFinite(windowEnd)
        && windowStart <= Number(start) + 1e-7
        && windowEnd >= Number(end) - 1e-7;
    }

    plotPanBufferKey() {
      if (!this.windowData || !this.windowDataCoversRange(this.viewStart, this.viewEnd)) return '';
      if (!this.rowOffsets.at(-1) || this.viewEnd - this.viewStart >= this.meta.totalColumns) return '';
      const visible = this.visibleRows();
      for (let index = visible.start; index < visible.end; index += 1) {
        if (!this.windowData.rows[index]) return '';
      }
      return [
        this.windowSessionRevision,
        this.windowData.viewportKey || '',
        this.windowData.start,
        this.windowData.end,
        this.windowData.width,
        this.plotBaseRevision,
        this.viewEnd - this.viewStart,
        this.plotViewport.clientWidth,
        this.plotViewport.clientHeight,
        Math.round(this.plotViewport.scrollTop * 100) / 100,
        visible.start,
        visible.end
      ].join('|');
    }

    cancelPanBufferBuild() {
      const build = this.panBufferBuild;
      if (!build) return;
      global.cancelAnimationFrame(build.frame);
      build.canvas.width = build.canvas.height = 0;
      this.panBufferBuild = null;
    }

    buildPlotPanBuffer(background = false) {
      const key = this.plotPanBufferKey();
      if (!key) return null;
      if (this.plotPanBuffer && this.plotPanBuffer.key === key) return this.plotPanBuffer;
      if (this.panBufferBuild?.key === key) return null;
      this.cancelPanBufferBuild();
      // A long path can take longer to rasterize than to submit. Bound
      // geometry per frame, including on browsers with deferred rasterization.
      const visible = this.visibleRows();
      const batches = [];
      let from = visible.start, segments = 0;
      for (let i = from; i < visible.end; i++) {
        const row = this.windowData.rows[i];
        if (row?.mode !== 'bus' || row.data?.kind !== 'segments') continue;
        const count = row.data.items.length;
        if (segments && segments + count > PAN_BATCH_SEGMENTS) {
          // A cold drag can already draw from the prefetched window. Never
          // block pointerdown on a wide preview or expose half-painted rows.
          if (!background) return null;
          batches.push({ from, to: i });
          from = i;
          segments = 0;
        }
        segments += count;
      }
      batches.push({ from, to: visible.end });
      const start = Number(this.windowData.start);
      const end = Number(this.windowData.end);
      const width = clamp(
        Math.round(Number(this.windowData.width) || this.plotViewport.clientWidth),
        Math.max(1, Math.floor(this.plotViewport.clientWidth)),
        PAN_BUFFER_MAX_CSS_WIDTH
      );
      const height = Math.max(1, Math.floor(this.plotViewport.clientHeight));
      const canvas = document.createElement('canvas');
      this.preparePlotCanvas(canvas, { batchedPan: batches.length > 1 });
      const buffer = {
        key, canvas, start, end, width, height,
        span: this.viewEnd - this.viewStart,
        viewportWidth: this.plotViewport.clientWidth,
        scrollTop: this.plotViewport.scrollTop,
        sequence: this.windowData.sequence
      };
      let index = 0;
      const paint = () => {
        if (index && (this.windowData?.sequence !== buffer.sequence || this.plotPanBufferKey() !== key)) {
          this.cancelPanBufferBuild();
          return null;
        }
        const savedStart = this.viewStart;
        const savedEnd = this.viewEnd;
        this.viewStart = start;
        this.viewEnd = end;
        try {
          this.drawNow({
            isolated: true, renderCanvas: canvas, renderWidth: width,
            renderHeight: height, renderPixelRatio: 1,
            panRows: batches[index], continuePan: index > 0
          });
        } finally {
          this.viewStart = savedStart;
          this.viewEnd = savedEnd;
        }
        if (++index < batches.length) {
          this.panBufferBuild = { key, canvas, frame: global.requestAnimationFrame(paint) };
          return null;
        }
        this.panBufferBuild = null;
        this.plotPanBuffer = buffer;
        this.log('scope-pan', {
          phase: 'buffer-ready', start, end, width, batches: batches.length,
          viewportStart: savedStart, viewportEnd: savedEnd
        });
        return buffer;
      };
      return paint();
    }

    schedulePlotPanBuffer() {
      if (this.drag || this.overviewDrag || this.rowResize || !this.windowData) return;
      const key = this.plotPanBufferKey();
      if (this.panBufferBuild?.key === key) return;
      this.cancelPanBufferBuild();
      if (this.plotPanBuffer?.key === key) return;
      if (this.plotPanBuffer) {
        this.plotPanBuffer.canvas.width = this.plotPanBuffer.canvas.height = 0;
        this.plotPanBuffer = null;
      }
      if (this.plotPanBufferTimer) global.clearTimeout(this.plotPanBufferTimer);
      if (!key) {
        this.plotPanBufferTimer = 0;
        return;
      }
      this.plotPanBufferTimer = global.setTimeout(() => {
        this.plotPanBufferTimer = 0;
        const now = global.performance && typeof global.performance.now === 'function'
          ? global.performance.now() : Date.now();
        if (this.backgroundWindowPausedUntil > now) {
          this.schedulePlotPanBuffer();
          return;
        }
        // Comparing all signal formats is expensive; do it once after motion.
        if (!this.drag && !this.overviewDrag && !this.rowResize && this.windowData
            && this.windowData.viewportKey === this.windowRequestKey(this.windowRequestConfig())) {
          this.buildPlotPanBuffer(true);
        }
      }, 250);
    }

    panBufferForView() {
      const buffer = this.drag?.kind === 'pan' ? this.drag.previewBuffer : this.overviewDrag?.previewBuffer;
      if (!buffer || buffer !== this.plotPanBuffer) return null;
      // Wheel, resize and worker updates can all happen with the button held.
      if (buffer.sequence !== this.windowData?.sequence
          || buffer.scrollTop !== this.plotViewport.scrollTop
          || buffer.viewportWidth !== this.plotViewport.clientWidth
          || buffer.height !== this.plotViewport.clientHeight
          || Math.abs(buffer.span - (this.viewEnd - this.viewStart)) > 1e-7
          || !this.windowDataCoversRange(this.viewStart, this.viewEnd, buffer)) return null;
      return buffer;
    }

    drawPlotPanPreview() {
      const buffer = this.panBufferForView();
      if (!buffer) return false;
      const resized = this.resizeCanvas(
        this.plotCanvas,
        this.plotViewport.clientWidth,
        Math.max(1, this.plotViewport.clientHeight)
      );
      const context = resized.context;
      if (this.plotCanvas.width > resized.width * resized.dpr
          || this.plotCanvas.height > resized.height * resized.dpr) this.drawGrid(context);
      const scale = buffer.canvas.width / Math.max(1e-9, buffer.end - buffer.start);
      context.drawImage(buffer.canvas,
        (this.viewStart - buffer.start) * scale, 0, buffer.span * scale, buffer.canvas.height,
        0, 0, resized.width, resized.height);
      this.drawPlotOverlays(context, resized.width, resized.height);
      return true;
    }

    updateLayout() {
      if (this.destroyed) return;
      if (!this.meta || !this.plotViewport.clientWidth) return;
      this.finishOverviewDrag();
      this.resizeCanvas(this.axisCanvas, this.plotViewport.clientWidth, AXIS_HEIGHT);
      this.resizeCanvas(
        this.plotCanvas,
        this.plotViewport.clientWidth,
        Math.max(1, this.plotViewport.clientHeight)
      );
      this.resizeCanvas(this.overviewCanvas, this.plotViewport.clientWidth, OVERVIEW_HEIGHT);
      this.positionPlotCanvas();
      this.scheduleWindowRequest();
      this.scheduleOverviewDataRequest();
      this.draw();
    }

    positionPlotCanvas() {
      this.pointLabels.position();
      const top = this.plotViewport.scrollTop;
      if (firefox || webKit || this.deferSignalControls) this.prepareSignalWindow(top);
      const transform = 'translateY(' + top + 'px)';
      if (this.plotCanvas.style.transform !== transform) {
        this.plotCanvas.style.transform = transform;
        if (this.plotOverlayLayer) this.plotOverlayLayer.style.transform = transform;
      }
    }

    prepareSignalWindow(top) {
      // Firefox and WebKit may skip newly exposed content-visibility:auto
      // rows for a frame. Keep just the viewport and a small margin ready.
      if (!this.meta) return;
      const previous = this.preparedSignalWindow;
      const bottom = top + this.plotViewport.clientHeight;
      if (previous && previous.offsets === this.rowOffsets && top >= previous.start && bottom <= previous.end) return;
      const start = Math.max(0, top - DEFAULT_ROW_HEIGHT * 6);
      const end = bottom + DEFAULT_ROW_HEIGHT * 6;
      const rows = new Set();
      let y = start;
      while (y < end) {
        const index = this.rowIndexAtOffset(y);
        if (index >= this.meta.rows.length) break;
        const row = this.signalRowTargets.get(index);
        if (row) {
          if (this.deferSignalControls) this.prepareSignalControls(index);
          rows.add(row);
          if (!previous?.rows.has(row)) row.classList.add('scope-row-ready');
        }
        y = this.rowOffsets[index + 1];
      }
      previous?.rows.forEach(row => {
        if (!rows.has(row)) row.classList.remove('scope-row-ready');
      });
      this.preparedSignalWindow = { start, end, rows, offsets: this.rowOffsets };
      if (this.pendingCursorValues) this.refreshExposedReadouts(rows);
    }

    resetWindowCache({ filterOnly = false } = {}) {
      this.cancelPanBufferBuild();
      this.finishFilterReveal();
      this.pendingFit = null;
      this.cancelCursorLookup();
      this.zoomFallback = null;
      if (!filterOnly) {
        this.filterRestoreSamples = null;
        this.windowFormats = null;
        this.windowSessionRevision += 1;
      }
      if (this.worker) this.worker.cancelWindowWork();
      if (this.plotPanBufferTimer) global.clearTimeout(this.plotPanBufferTimer);
      this.plotPanBufferTimer = 0;
      this.plotPanBuffer = null;
      this.windowRequestSequence += 1;
      this.visibleWindowRequestSequence += 1;
      this.windowBuildKey = '';
      this.windowBuildPromise = null;
      this.windowBackgroundPromise = null;
      if (!filterOnly || this.simplified || !this.overviewData
          || this.overviewData.requestKey !== this.buildOverviewDataRequestKey(this.overviewDataRequestConfig())) {
        this.overviewData = null;
        this.overviewBaseCache = null;
      }
      this.overviewDataCacheKey = '';
      this.overviewDataRequestSequence += 1;
      this.overviewDataRequestPromise = null;
      this.windowData = null;
      this.rowStart = 0;
      this.rowEnd = 0;
    }

    pauseBackgroundWindowWork(duration) {
      this.cancelPanBufferBuild();
      if (this.plotPanBufferTimer) global.clearTimeout(this.plotPanBufferTimer);
      this.plotPanBufferTimer = 0;
      const now = global.performance && typeof global.performance.now === 'function'
        ? global.performance.now()
        : Date.now();
      const interactionAlreadyActive = this.backgroundWindowPausedUntil > now;
      this.backgroundWindowPausedUntil = Math.max(
        this.backgroundWindowPausedUntil,
        now + Math.max(40, Number(duration) || 140)
      );
      if (this.worker && !interactionAlreadyActive) this.worker.cancelWindowWork();
    }

    async waitForBackgroundWindowWork(sequence, key) {
      while (sequence === this.windowRequestSequence && key === this.windowBuildKey) {
        const now = global.performance && typeof global.performance.now === 'function'
          ? global.performance.now()
          : Date.now();
        const remaining = this.backgroundWindowPausedUntil - now;
        if (remaining <= 0) return true;
        await new Promise((resolve) => global.setTimeout(resolve, Math.min(32, remaining)));
      }
      return false;
    }

    scheduleVerticalScrollSync(options) {
      this.pendingVerticalScrollOptions = Object.assign(
        {},
        this.pendingVerticalScrollOptions || {},
        options || {}
      );
      if (this.verticalScrollFrame) return;
      this.verticalScrollFrame = global.requestAnimationFrame(() => {
        this.flushVerticalScroll();
      });
    }

    flushVerticalScroll() {
      this.verticalScrollFrame = 0;
      const settings = this.pendingVerticalScrollOptions;
      this.pendingVerticalScrollOptions = null;
      this.syncVerticalScroll(settings);
    }

    syncVerticalScrollPosition() {
      if (!this.plotViewport || !this.signalScroll) return 0;
      const scrollTop = Math.max(0, this.plotViewport.scrollTop);
      if (Math.abs(this.signalScroll.scrollTop - scrollTop) > 0.01) {
        this.signalScroll.scrollTop = scrollTop;
      }
      this.positionPlotCanvas();
      return scrollTop;
    }

    syncVerticalScroll(options) {
      if (!this.plotViewport || !this.signalScroll) return;
      const settings = options || {};
      const scrollTop = this.syncVerticalScrollPosition();
      const delta = scrollTop - this.lastSynchronizedScrollTop;
      const changed = !Number.isFinite(delta) || Math.abs(delta) > 0.01;
      if (!changed && !settings.force) return;
      this.lastSynchronizedScrollTop = scrollTop;
      this.verticalScrollDelta = Number.isFinite(delta) ? delta : 0;
      this.pauseBackgroundWindowWork(100);
      if (this.windowData && !this.windowData.complete) {
        const visible = this.visibleRows();
        const range = this.scrollFetchRange(visible);
        if (this.missingWindowRowRange(this.windowData, range.start, range.end, 1)) {
          this.scheduleInteractiveWindow();
        }
      }
      if (settings.redraw !== false) {
        this.plotBaseRevision += 1;
        if (!this.pendingDrawOptions) this.drawNow({ plotOnly: true });
        else if (this.pendingDrawOptions.overlayOnly) {
          this.pendingDrawOptions = { plotOnly: true, overlayOnly: false };
        }
      }
      this.scheduleWindowRequest();
    }

    setVerticalScrollTop(scrollTop, options) {
      if (!this.plotViewport) return;
      this.plotViewport.scrollTop = Math.max(0, Number(scrollTop) || 0);
      this.syncVerticalScrollPosition();
      this.scheduleVerticalScrollSync(options);
    }

    visibleRows() {
      const scrollTop = this.plotViewport.scrollTop;
      const height = Math.max(1, this.plotViewport.clientHeight);
      const rowCount = this.meta.rows.length;
      const firstVisible = this.rowIndexAtOffset(scrollTop);
      const lastVisible = this.rowIndexAtOffset(scrollTop + height);
      const start = clamp(firstVisible - 1, 0, rowCount);
      const end = clamp(lastVisible + 2, start, rowCount);
      return { start, end };
    }

    paddedRows(visible, above, below) {
      // Hidden and folded rows must not consume the scroll buffer.
      return {
        start: above ? Math.min(visible.start, this.rowIndexAtOffset(this.rowOffsets[visible.start] - above)) : visible.start,
        end: below ? Math.min(this.meta.rows.length,
          this.rowIndexAtOffset(this.rowOffsets[visible.end] + below) + 1) : visible.end
      };
    }

    scrollFetchRange(visible, refill = false) {
      // Ask before the next frame reaches the edge. Refill beyond the
      // trigger distance so the next few wheel events can reuse this batch.
      const delta = this.verticalScrollDelta || 0;
      const lead = clamp(Math.abs(delta) * 3, 5 * DEFAULT_ROW_HEIGHT, 12 * DEFAULT_ROW_HEIGHT);
      const ahead = refill ? lead + 6 * DEFAULT_ROW_HEIGHT : lead;
      return this.paddedRows(visible, delta < 0 ? ahead : 0, delta >= 0 ? ahead : 0);
    }

    setAnalogRowHeight(rowIndex, height, handle) {
      if (this.modes[rowIndex] !== 'analog' || this.isRowCollapsed(rowIndex)) return false;
      const nextHeight = clamp(
        Math.round(Number(height) || DEFAULT_ROW_HEIGHT),
        MIN_ANALOG_ROW_HEIGHT,
        MAX_ANALOG_ROW_HEIGHT
      );
      if (this.rowHeight(rowIndex) === nextHeight) return false;
      this.rowHeights[rowIndex] = nextHeight;
      const row = this.signalRowTargets.get(rowIndex) || null;
      if (row) row.style.height = nextHeight + 'px';
      const resizeHandle = handle || (row && row.querySelector('[data-scope-row-resize]'));
      if (resizeHandle) resizeHandle.setAttribute('aria-valuenow', String(nextHeight));
      this.rebuildRowOffsets();
      this.positionPlotCanvas();
      this.scheduleWindowRequest();
      this.draw();
      return true;
    }

    startRowResize(event, handle) {
      const rowIndex = Number(handle.dataset.scopeRowResize);
      if (!Number.isInteger(rowIndex) || this.modes[rowIndex] !== 'analog') return;
      event.preventDefault();
      event.stopPropagation();
      this.rowResize = {
        pointerId: event.pointerId,
        rowIndex,
        startY: event.clientY,
        startHeight: this.rowHeight(rowIndex),
        pendingHeight: null,
        historySnapshot: this.snapshot(),
        handle
      };
      handle.classList.add('active');
      document.body.classList.add('scope-row-resizing');
      try { handle.setPointerCapture(event.pointerId); } catch (_error) {}
      this.setActiveCursorRow(rowIndex);
      this.log('scope-row-resize', {
        phase: 'start',
        rowIndex,
        height: this.rowResize.startHeight
      });
    }

    moveRowResize(event) {
      if (!this.rowResize || this.rowResize.pointerId !== event.pointerId) return;
      event.preventDefault();
      this.rowResize.pendingHeight = this.rowResize.startHeight + event.clientY - this.rowResize.startY;
      if (this.rowResizeFrame) return;
      this.rowResizeFrame = global.requestAnimationFrame(() => {
        this.rowResizeFrame = 0;
        const resize = this.rowResize;
        if (!resize || resize.pendingHeight == null) return;
        const nextHeight = resize.pendingHeight;
        resize.pendingHeight = null;
        this.setAnalogRowHeight(resize.rowIndex, nextHeight, resize.handle);
      });
    }

    finishRowResize(event, canceled = false) {
      if (!this.rowResize || (event && this.rowResize.pointerId !== event.pointerId)) return;
      const resize = this.rowResize;
      this.rowResize = null;
      if (this.rowResizeFrame) {
        global.cancelAnimationFrame(this.rowResizeFrame);
        this.rowResizeFrame = 0;
      }
      try { resize.handle.releasePointerCapture(resize.pointerId); } catch (_error) {}
      resize.handle.classList.remove('active');
      document.body.classList.remove('scope-row-resizing');
      if (canceled) {
        this.setAnalogRowHeight(resize.rowIndex, resize.startHeight, resize.handle);
        return;
      }
      if (resize.pendingHeight != null) {
        this.setAnalogRowHeight(resize.rowIndex, resize.pendingHeight, resize.handle);
      }
      const height = this.rowHeight(resize.rowIndex);
      if (height !== resize.startHeight) {
        this.pushHistorySnapshot(resize.historySnapshot);
        this.markDraftDirty('presentation');
      }
      this.setStatus('已将 ' + this.meta.rows[resize.rowIndex].name + ' 行高设为 ' + height + ' px');
      this.log('scope-row-resize', {
        phase: 'complete',
        rowIndex: resize.rowIndex,
        height
      });
    }

    zoomOutRange(margin) {
      // Reserve space in the same proportion as the next zoom step. Near
      // either end, give unused space to the side that can still expand.
      const span = this.viewEnd - this.viewStart;
      const total = this.meta.totalColumns;
      // Once the preview starts aggregating, the first expensive refill
      // can take five wheel ticks. Reserve room before it starts, not just
      // after measuring the delay, without increasing the pixel budget.
      const width = this.plotViewport.clientWidth;
      const wide = width > ZOOM_PREVIEW_WIDTH || span > width * DENSE_ZOOM_CYCLES_PER_PIXEL;
      const reserve = this.slowZoomOut ? 6 : (wide ? 4 : 2);
      const size = Math.min(total, span * (1 + reserve * margin));
      const start = clamp(this.viewStart - (size - span) * this.zoomAnchorRatio, 0, total - size);
      return { start, end: Math.min(total, Math.max(this.viewEnd, start + size)) };
    }

    windowFormatSnapshot() {
      // Format edits replace a row's object. Keep a stable snapshot across
      // zoom steps, including for background batches still using the old view.
      const previous = this.windowFormats;
      const rowCount = this.meta.rows.length;
      if (previous?.rowCount === rowCount) {
        let i = 0;
        while (i < rowCount && previous.modes[i] === this.modes[i]
            && previous.busFormats[i] === this.busFormats[i]
            && previous.analogFormats[i] === this.analogFormats[i]) i++;
        if (i === rowCount) return previous;
      }
      this.windowFormats = {
        rowCount,
        formatRevision: (previous?.formatRevision || 0) + 1,
        modes: { ...this.modes },
        busFormats: { ...this.busFormats },
        analogFormats: { ...this.analogFormats }
      };
      return this.windowFormats;
    }

    windowRowFormats(config, rowIndices) {
      const modes = {}, busFormats = {}, analogFormats = {};
      for (const i of rowIndices) {
        modes[i] = config.modes[i];
        const multi = this.meta.rows[i]?.multiWave;
        if (multi || modes[i] === 'analog') analogFormats[i] = config.analogFormats[i];
        else busFormats[i] = config.busFormats[i];
        // An overlay can depend on a bus, filtered or off-screen row.
        for (const source of multi?.sources || []) {
          if (source.rowIndex >= 0) analogFormats[source.rowIndex] = config.analogFormats[source.rowIndex];
        }
      }
      return { modes, busFormats, analogFormats };
    }

    windowRequestConfig(zoomPreview = '', filter = this.filteredSignalIds) {
      const viewportWidth = Math.max(1, Math.floor(this.plotViewport.clientWidth));
      const viewportSpan = Math.max(1e-9, this.viewEnd - this.viewStart);
      const totalColumns = Math.max(viewportSpan, Number(this.meta.totalColumns) || viewportSpan);
      // On a large display, a single zoom step can otherwise transfer several
      // hundred thousand buckets. While zooming out, aggregate over a wider
      // range. The trailing request always restores the full pixel budget.
      const zoomOut = zoomPreview === 'out';
      const zoomIn = zoomPreview === 'in';
      const margin = viewportSpan * (zoomIn ? 0.5 : PAN_PREFETCH_VIEWPORTS);
      const { start, end } = zoomOut ? this.zoomOutRange(WIDE_ZOOM_MARGIN) : {
        start: Math.max(0, this.viewStart - margin),
        end: Math.min(totalColumns, this.viewEnd + margin)
      };
      const fullWidth = Math.round(viewportWidth * (end - start) / viewportSpan);
      let width = clamp(fullWidth, viewportWidth, PAN_BUFFER_MAX_CSS_WIDTH);
      if (zoomIn) {
        // Avoid preparing detail that will soon be outside the shrinking view.
        width = Math.min(fullWidth, ZOOM_PREVIEW_WIDTH);
      } else if (zoomOut) {
        // Bound the entire prefetch, even on narrow screens. A near-detail
        // viewport plus both margins can otherwise hit the 8192px ceiling.
        const scale = clamp(6 * viewportWidth / viewportSpan, 0.5, 1.5);
        const limit = viewportWidth > ZOOM_PREVIEW_WIDTH
          ? clamp(Math.floor(65536 / (2 + Math.ceil(this.plotViewport.clientHeight / DEFAULT_ROW_HEIGHT))), 960, ZOOM_PREVIEW_WIDTH)
          : ZOOM_PREVIEW_WIDTH;
        width = Math.min(width, Math.round(viewportWidth * scale), limit);
      }
      return {
        start,
        end,
        width,
        ...this.windowFormatSnapshot(),
        filteredRows: this.filteredRowIndices(filter),
        hiddenArrayElements: this.hiddenArrayElements(filter),
        multiWaveHidden: { ...this.transientFormulaState.multiWaveHidden }
      };
    }

    overviewRowIndices() {
      if (!this.meta || !Array.isArray(this.meta.rows)) return [];
      const indices = [];
      for (const row of this.meta.rows) {
        if (!this.isRowCollapsed(row.index) && this.rowHeight(row.index) > 0) indices.push(row.index);
        if (indices.length === 8) break;
      }
      return indices;
    }

    overviewDataRequestConfig() {
      // The explicit preview list already excludes hidden array elements. An
      // array outside those rows must not invalidate the overview.
      const rowIndices = this.overviewRowIndices();
      return {
        start: 0,
        end: this.meta.totalColumns,
        width: Math.max(32, Math.floor(
          this.overviewCanvas.clientWidth || this.plotViewport.clientWidth || 1
        )),
        rowIndices,
        multiWaveHidden: { ...this.transientFormulaState.multiWaveHidden },
        ...this.windowRowFormats(this, rowIndices)
      };
    }

    buildOverviewDataRequestKey(config) {
      return JSON.stringify([
        this.windowSessionRevision,
        config.end,
        config.width,
        config.rowIndices,
        config.multiWaveHidden,
        config.modes,
        config.busFormats,
        config.analogFormats
      ]);
    }

    async requestOverviewData() {
      if (!this.meta || !this.overviewCanvas.clientWidth) return;
      const config = this.overviewDataRequestConfig();
      const key = this.buildOverviewDataRequestKey(config);
      if (this.overviewData && this.overviewData.requestKey === key) return;
      if (this.overviewDataCacheKey === key && this.overviewDataRequestPromise) {
        return this.overviewDataRequestPromise;
      }
      const sequence = ++this.overviewDataRequestSequence;
      this.overviewDataCacheKey = key;
      const promise = this.worker.callWindow(config, { priority: 'background' });
      this.overviewDataRequestPromise = promise;
      try {
        const result = await promise;
        if (sequence !== this.overviewDataRequestSequence
            || key !== this.overviewDataCacheKey) return;
        if (result && result.cancelled) {
          this.overviewDataCacheKey = '';
          // A vertical scroll can preempt the overview without changing the time range.
          this.scheduleOverviewDataRequest();
          return;
        }
        this.overviewData = Object.assign({}, result, { requestKey: key });
        if (!this.viewportPaintDeferred && (!this.windowData || this.windowDataCoversRange(this.viewStart, this.viewEnd))) {
          this.drawOverview();
        }
        this.log('scope-overview', {
          phase: 'ready',
          rows: Array.isArray(result.rows) ? result.rows.length : 0,
          totalColumns: this.meta.totalColumns,
          width: config.width
        });
      } catch (error) {
        if (sequence !== this.overviewDataRequestSequence) return;
        this.log('scope-overview', {
          phase: 'error',
          message: error && error.message ? error.message : String(error)
        });
      } finally {
        if (this.overviewDataRequestPromise === promise) {
          this.overviewDataRequestPromise = null;
        }
      }
    }

    windowRequestKey(config) {
      return JSON.stringify([
        this.windowSessionRevision,
        Math.round(config.start * 10000000) / 10000000,
        Math.round(config.end * 10000000) / 10000000,
        config.width,
        config.rowCount,
        config.filteredRows,
        config.hiddenArrayElements,
        config.multiWaveHidden,
        config.formatRevision
      ]);
    }

    windowPayload(config, rowStart, rowEnd, rowIndices) {
      if (!rowIndices) {
        // The initial request has no cache yet. Refills already skip
        // filtered slots when collecting missing indices.
        const filtered = config.filteredRows.length ? new Set(config.filteredRows) : null;
        rowIndices = [];
        for (let i = rowStart; i < rowEnd; i++) {
          if (!filtered?.has(i)) rowIndices.push(i);
        }
      }
      return {
        start: config.start,
        end: config.end,
        width: config.width,
        rowStart,
        rowEnd,
        rowIndices,
        // Share at most 4 MiB of extra sample storage across all rows of a view.
        readoutBytes: this.deferSignalControls && !this.zoomPreview ? Math.floor(4194304 / config.rowCount) : 0,
        hiddenArrayElements: config.hiddenArrayElements,
        multiWaveHidden: config.multiWaveHidden,
        ...this.windowRowFormats(config, rowIndices)
      };
    }

    mergeWindowResult(cache, result) {
      (Array.isArray(result && result.rows) ? result.rows : []).forEach((row) => {
        if (!row || row.index < 0 || row.index >= cache.rows.length) return;
        if (!cache.rows[row.index]) cache.computedRowCount += 1;
        cache.rows[row.index] = row;
        if (row.index === this.displayControlRow) this.updateAnalogRangePlaceholders(cache);
      });
    }

    missingWindowRowRange(cache, start, end, maximumRows) {
      const safeStart = clamp(Math.floor(Number(start) || 0), 0, cache.rows.length);
      const safeEnd = clamp(Math.ceil(Number(end) || 0), safeStart, cache.rows.length);
      const limit = Math.max(1, Math.floor(Number(maximumRows) || 1));
      // A filter can leave every other row missing. Batch by work, not
      // by contiguous index range, without fetching cached rows twice.
      const rowIndices = [];
      for (let index = safeStart; index < safeEnd && rowIndices.length < limit; index++) {
        if (!cache.rows[index]) rowIndices.push(index);
      }
      if (!rowIndices.length) return null;
      return { start: rowIndices[0], end: rowIndices[rowIndices.length - 1] + 1, rowIndices };
    }

    async fillRemainingWindowRows(config, key, sequence, cache, initialVisible) {
      const visibleCount = Math.max(1, initialVisible.end - initialVisible.start);
      // The worker stops at its time or sample budget. Round-trip latency
      // includes browser scheduling and must not shrink cheap rows to pairs.
      const maxRows = 128;
      let chunkSize = Math.min(maxRows, Math.max(16, visibleCount));
      while (sequence === this.windowRequestSequence && key === this.windowBuildKey) {
        const canContinue = await this.waitForBackgroundWindowWork(sequence, key);
        if (!canContinue) return;
        if (sequence !== this.windowRequestSequence || key !== this.windowBuildKey) return;
        const currentVisible = this.visibleRows();
        let range = this.missingWindowRowRange(
          cache,
          currentVisible.start,
          currentVisible.end,
          chunkSize
        );
        if (!range) {
          const nearby = this.scrollFetchRange(currentVisible, true);
          range = this.missingWindowRowRange(cache, nearby.start, nearby.end, chunkSize);
        }
        if (!range) range = this.missingWindowRowRange(cache, 0, config.rowCount, chunkSize);
        if (!range) break;
        // callWindow already yields to the event loop, including the fallback.
        const payload = this.windowPayload(config, range.start, range.end, range.rowIndices);
        payload.allowPartialRows = true;
        const result = await this.worker.callWindow(payload, { priority: 'background' });
        if (sequence !== this.windowRequestSequence || key !== this.windowBuildKey) return;
        if (result && result.cancelled) continue;
        chunkSize = Math.min(maxRows, Math.max(4, result.rows.length * 2));
        this.mergeWindowResult(cache, result);
        const latestVisible = this.visibleRows();
        if (result.rows.some(row => row.index >= latestVisible.start && row.index < latestVisible.end)) {
          this.draw({ plotOnly: true });
        }
      }
      if (sequence !== this.windowRequestSequence || key !== this.windowBuildKey) return;
      cache.complete = cache.computedRowCount >= config.rowCount;
      this.log('scope-window', {
        phase: 'all-rows-ready',
        computedRows: cache.computedRowCount,
        totalRows: config.rowCount
      });
    }

    async buildWindowRows(config, key, sequence, zoomPreview, previousRows) {
      let visible = this.visibleRows();
      const cache = {
        start: config.start,
        end: config.end,
        width: config.width,
        rowStart: 0,
        rowEnd: config.rowCount,
        rows: new Array(config.rowCount),
        computedRowCount: config.filteredRows.length,
        complete: config.rowCount === config.filteredRows.length,
        sequence,
        sessionRevision: this.windowSessionRevision,
        formatRevision: config.formatRevision,
        viewportKey: key
      };
      // Mark hidden slots complete so background filling never requests them again.
      config.filteredRows.forEach(index => { cache.rows[index] = { index }; });
      if (previousRows) {
        const hiddenArrays = new Set(config.hiddenArrayElements);
        previousRows.forEach((row, index) => {
          if (!row?.data || cache.rows[index]) return;
          // A collapsed element contains a placeholder, not its own samples.
          const group = this.meta.rows[index].arrayGroup;
          if (group?.index >= 0 && hiddenArrays.has(group.anchor) !== !!row.data.packedArray) return;
          cache.rows[index] = row;
          cache.computedRowCount++;
        });
        cache.complete = cache.computedRowCount === config.rowCount;
        this.windowData = cache;
      }
      if (cache.complete) {
        this.windowData = cache;
        this.rowStart = 0;
        this.rowEnd = config.rowCount === config.filteredRows.length ? 0 : config.rowCount;
        this.draw({ plotOnly: true });
        return;
      }

      const padding = this.interactiveWindowInFlight ? 0 : 6 * DEFAULT_ROW_HEIGHT;
      let range = this.paddedRows(visible, padding, padding);
      if (previousRows) range = this.missingWindowRowRange(cache, range.start, range.end, config.rowCount);
      const requestedAt = performance.now();
      // The viewport may have moved during the request. Fill only the newly
      // visible gaps before publishing the new time range to the canvas.
      while (range) {
        const result = await this.worker.callWindow(
          this.windowPayload(config, range.start, range.end, range.rowIndices),
          { priority: 'interactive' }
        );
        if (sequence !== this.windowRequestSequence || key !== this.windowBuildKey) return;
        if (result?.cancelled) {
          // A partially reused cache is already on screen. Let the normal
          // background pass finish it even if scrolling preempted this batch.
          if (this.windowData === cache) break;
          if (this.pendingFit || !this.windowData) this.scheduleWindowRequest();
          return;
        }
        // Don't replace usable rows or their analog scale with a late preview.
        const reversed = zoomPreview === 'in' && this.zoomPreview === 'out';
        if (this.windowDataCoversRange(this.viewStart, this.viewEnd)
            && (reversed || !this.windowDataCoversRange(this.viewStart, this.viewEnd, cache))) return;
        const count = cache.computedRowCount;
        this.mergeWindowResult(cache, result);
        if (zoomPreview || cache.computedRowCount === count || cache.computedRowCount >= config.rowCount) break;
        visible = this.visibleRows();
        range = this.missingWindowRowRange(cache, visible.start, visible.end, visible.end - visible.start);
      }
      // A refill taking more than three 60 Hz frames can fall behind the
      // wheel. Extend the next preview only for this zoom-out gesture.
      if (zoomPreview === 'out' && this.zoomPreview === 'out' && performance.now() - requestedAt > 50) {
        this.slowZoomOut = true;
      }
      this.windowData = cache;
      this.rowStart = 0;
      this.rowEnd = config.rowCount;
      this.draw({ plotOnly: true });
      this.scheduleOverviewDataRequest();
      this.log('scope-window', {
        phase: 'visible-ready',
        rowStart: visible.start,
        rowEnd: visible.end,
        totalRows: config.rowCount
      });
      const backgroundPromise = this.fillRemainingWindowRows(
        config, key, sequence, cache, visible
      );
      this.windowBackgroundPromise = backgroundPromise;
      backgroundPromise.catch((error) => {
        if (sequence !== this.windowRequestSequence || key !== this.windowBuildKey) return;
        this.log('scope-window', {
          phase: 'background-error',
          message: error && error.message ? error.message : String(error)
        });
      }).finally(() => {
        if (this.windowBackgroundPromise === backgroundPromise) {
          this.windowBackgroundPromise = null;
          if (this.filterRevealPending) this.draw();
        }
      });
    }

    async requestWindow(zoomPreview = '', previousRows) {
      if (this.destroyed || !this.meta || !this.plotViewport.clientWidth) return;
      const repaintZoom = this.zoomPreview && !zoomPreview && (firefox || this.compactZoom);
      // A queued frame must not replace a full refresh with a smaller
      // zoom preview and discard the rows ready for vertical scrolling.
      if (!zoomPreview) {
        this.zoomPreview = '';
        this.compactZoom = false;
        this.slowZoomOut = false;
      }
      const config = this.windowRequestConfig(zoomPreview);
      const key = this.windowRequestKey(config);
      // A quick reversal can reuse the original data without a worker reply.
      // Restore full pixel density and Firefox's bus details even on cache hits.
      if (repaintZoom && this.windowData?.viewportKey === key) {
        this.draw({ plotOnly: true });
      }
      // Zooming A -> B -> A can leave the earlier A on screen. Never let a
      // refill of that cache cancel the new A's first visible batch.
      if (this.windowBuildKey === key && this.windowBuildPromise) return this.windowBuildPromise;
      if (this.windowData && this.windowData.viewportKey === key
          && this.windowData.sequence === this.windowRequestSequence) {
        if (this.windowData.complete) return;
        const visible = this.visibleRows();
        const cache = this.windowData;
        const range = this.scrollFetchRange(visible, true);
        const missing = [];
        for (let i = visible.start; i < visible.end; i += 1) {
          if (!cache.rows[i]) missing.push(i);
        }
        for (let i = visible.start - 1; i >= range.start; i -= 1) {
          if (!cache.rows[i]) missing.push(i);
        }
        for (let i = visible.end; i < range.end; i += 1) {
          if (!cache.rows[i]) missing.push(i);
        }
        if (!missing.length) return;
        const visibleSequence = ++this.visibleWindowRequestSequence;
        const payload = this.windowPayload(config, range.start, range.end, missing);
        const result = await this.worker.callWindow(
          payload,
          { priority: 'interactive' }
        );
        if (visibleSequence !== this.visibleWindowRequestSequence
            || key !== this.windowBuildKey
            || !result
            || result.cancelled) return;
        if (cache !== this.windowData) return;
        this.mergeWindowResult(cache, result);
        const latest = this.visibleRows();
        if (missing.some(index => index >= latest.start && index < latest.end)) {
          this.draw({ plotOnly: true });
        }
        return;
      }
      const sequence = ++this.windowRequestSequence;
      this.windowBuildKey = key;
      const promise = this.buildWindowRows(config, key, sequence, zoomPreview, previousRows);
      this.windowBuildPromise = promise;
      try {
        await promise;
      } catch (error) {
        if (sequence !== this.windowRequestSequence) return;
        this.setStatus(error.message || String(error), true);
        this.log('scope-view', { phase: 'window-error', message: error.message || String(error) });
      } finally {
        if (this.windowBuildPromise === promise) {
          this.windowBuildPromise = null;
          if (this.filterRevealPending) this.draw();
        }
      }
    }

    xForColumn(column, width) {
      return (column - this.viewStart) / Math.max(1e-9, this.viewEnd - this.viewStart) * width;
    }

    columnForX(x, width) {
      return this.viewStart + clamp(x / Math.max(1, width), 0, 1) * (this.viewEnd - this.viewStart);
    }

    hasCurrentWindowData(rowResult, data = this.windowData) {
      const kind = rowResult && rowResult.data ? rowResult.data.kind : '';
      if (!['segments', 'points', 'buckets', 'envelope'].includes(kind)) return false;
      return this.windowDataCoversRange(this.viewStart, this.viewEnd, data);
    }

    formatTime(column) {
      const value = column * this.meta.samplePeriod;
      const rounded = Math.abs(value) < 1 ? Number(value.toPrecision(7)) : Number(value.toFixed(6));
      return rounded + ' ' + this.meta.timeUnit;
    }

    drawAxis() {
      const resized = this.resizeCanvas(this.axisCanvas, this.plotViewport.clientWidth, AXIS_HEIGHT);
      // Only clear the standalone canvas. The comparison axis shares its
      // opaque background with the plot, even at fractional device scales.
      resized.context.clearRect(0, 0, resized.width, resized.height);
      this.drawTimeAxis(resized.context, resized.width, resized.height);
    }

    drawTimeAxis(context, width, height) {
      context.fillStyle = '#f7f8fa';
      context.fillRect(0, 0, width, height);
      context.strokeStyle = '#c8ccd2';
      context.beginPath();
      context.moveTo(0, height - 0.5);
      context.lineTo(width, height - 0.5);
      context.stroke();
      const span = this.viewEnd - this.viewStart;
      const tickLimit = Math.max(2, Math.floor(width / 120));
      const step = niceStep(Math.max(span / tickLimit, this.viewStart * Number.EPSILON));
      const first = Math.ceil(this.viewStart / step) * step;
      context.font = '12px "Segoe UI", sans-serif';
      context.fillStyle = '#30343a';
      context.textAlign = 'center';
      context.textBaseline = 'top';
      let right = -Infinity;
      const labelWidth = width - 6;
      // At large cycle numbers, adding one small fractional step can round back
      // to the same number. Advance a bounded integer counter instead.
      for (let tick = 0; tick <= tickLimit; tick++) {
        const column = first + tick * step;
        if (column > this.viewEnd + step * 1e-7) break;
        const x = this.xForColumn(column, width);
        context.strokeStyle = '#8f959e';
        context.beginPath();
        context.moveTo(x, height - 8);
        context.lineTo(x, height);
        context.stroke();
        if (labelWidth <= 0) continue;
        const text = this.formatTime(column);
        const half = Math.min(labelWidth, context.measureText(text).width) / 2;
        const center = clamp(x, half + 3, width - half - 3);
        if (center - half < right + 6) continue;
        context.fillText(text, center, 5, labelWidth);
        right = center + half;
      }
    }

    drawGrid(context) {
      // Fractional display scales can round the backing store up. Paint
      // the last pixel completely so previous frames cannot bleed through.
      context.save();
      context.resetTransform();
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, context.canvas.width, context.canvas.height);
      context.restore();
    }

    drawGridLines(context, width, height) {
      const span = this.viewEnd - this.viewStart;
      const tickLimit = Math.max(4, Math.floor(width / 42));
      const minor = niceStep(Math.max(span / tickLimit, this.viewStart * Number.EPSILON));
      const major = minor * 5;
      const first = Math.ceil(this.viewStart / minor) * minor;
      for (let tick = 0; tick <= tickLimit; tick++) {
        const column = first + tick * minor;
        if (column > this.viewEnd + minor * 0.1) break;
        const x = this.xForColumn(column, width);
        const isMajor = Math.abs(column / major - Math.round(column / major)) < 1e-7;
        context.strokeStyle = isMajor ? '#d4d8dd' : '#eef0f2';
        context.beginPath();
        context.moveTo(x, 0);
        context.lineTo(x, height);
        context.stroke();
      }
    }

    visibleBusLabelGeometry(start, end, width) {
      const segmentStart = Number(start);
      const segmentEnd = Number(end);
      if (!Number.isFinite(segmentStart) || !Number.isFinite(segmentEnd)) return null;
      const visibleStart = Math.max(segmentStart, this.viewStart);
      const visibleEnd = Math.min(segmentEnd, this.viewEnd);
      if (!(visibleEnd > visibleStart)) return null;
      const left = clamp(this.xForColumn(visibleStart, width), 0, width);
      const right = clamp(this.xForColumn(visibleEnd, width), 0, width);
      if (!(right > left)) return null;
      return {
        center: (left + right) / 2,
        width: right - left
      };
    }

    drawRowBackground(context, rowIndex, rowTop, rowHeight, width) {
      const style = this.rowStyle(rowIndex);
      context.save();
      context.beginPath();
      context.rect(0, rowTop, width, rowHeight);
      context.clip();
      if (style.backgroundColor) {
        context.fillStyle = style.backgroundColor;
        context.fillRect(0, rowTop, width, rowHeight);
      }
      style.backgroundRanges.forEach((range) => {
        if (range.end <= this.viewStart || range.start >= this.viewEnd) return;
        const x1 = this.xForColumn(Math.max(range.start, this.viewStart), width);
        const x2 = this.xForColumn(Math.min(range.end, this.viewEnd), width);
        context.fillStyle = range.color;
        context.fillRect(x1, rowTop, Math.max(1, x2 - x1), rowHeight);
      });
      context.restore();
    }

    drawOverviewRowBackground(context, rowIndex, yTop, yBottom, width) {
      const style = this.rowStyle(rowIndex);
      if (style.backgroundColor) {
        context.fillStyle = style.backgroundColor;
        context.fillRect(0, yTop, width, Math.max(1, yBottom - yTop));
      }
      style.backgroundRanges.forEach((range) => {
        const x1 = range.start / Math.max(1, this.meta.totalColumns) * width;
        const x2 = range.end / Math.max(1, this.meta.totalColumns) * width;
        context.fillStyle = range.color;
        context.fillRect(x1, yTop, Math.max(1, x2 - x1), Math.max(1, yBottom - yTop));
      });
    }

    drawClockMarker(context, x, yTop, yBottom, edge, color) {
      const centerY = (yTop + yBottom) / 2;
      const direction = edge === 'falling' ? 1 : -1;
      context.fillStyle = color;
      context.beginPath();
      context.moveTo(x - 3.5, centerY - direction * 3.5);
      context.lineTo(x + 3.5, centerY - direction * 3.5);
      context.lineTo(x, centerY + direction * 3.5);
      context.closePath();
      context.fill();
    }

    drawWaveGap(context, x, yTop, yBottom) {
      context.save();
      context.fillStyle = '#ffffff';
      context.fillRect(x - 4, yTop, 8, Math.max(1, yBottom - yTop));
      context.strokeStyle = '#7b818a';
      context.lineWidth = 1.15;
      context.beginPath();
      [x - 2, x + 2].forEach((lineX) => {
        context.moveTo(lineX, yTop + 2);
        context.lineTo(lineX - 2, (yTop + yBottom) / 2);
        context.lineTo(lineX, yBottom - 2);
      });
      context.stroke();
      context.restore();
    }

    beginUnknownBand(context, lineWidth) {
      context.save();
      context.fillStyle = 'rgba(111, 118, 128, 0.14)';
      context.strokeStyle = '#60666f';
      context.lineWidth = lineWidth || 1.5;
      context.beginPath();
    }

    addUnknownBand(context, left, right, highY, lowY, compact, width) {
      const segmentWidth = Math.max(1, right - left);
      const hatchWidth = compact ? 8 : 14;
      context.fillRect(left, highY, segmentWidth, Math.max(1, lowY - highY));
      context.moveTo(left, highY);
      context.lineTo(right, highY);
      context.moveTo(left, lowY);
      context.lineTo(right, lowY);
      if (segmentWidth >= (compact ? 3 : 7)) {
        // An offscreen start can be clipped at any worker cache boundary.
        // Anchor its hatching to cycle zero so refetching cannot shift it.
        const firstHatch = left > 0 ? left : this.xForColumn(0, width) % hatchWidth;
        for (let hatchX = firstHatch; hatchX < right; hatchX += hatchWidth) {
          const hatchRight = Math.min(right, hatchX + hatchWidth);
          context.moveTo(hatchX, highY);
          context.lineTo(hatchRight, lowY);
          context.moveTo(hatchX, lowY);
          context.lineTo(hatchRight, highY);
        }
      }
    }

    drawCompactUnknowns(context, unknowns, yTop, yBottom, width, flush) {
      if (!unknowns?.length) return;
      if (this.unknownStrips && unknowns.length >= 96 && unknowns.length <= 4096
          && this.drawRepeatedUnknowns(context, unknowns, yTop, yBottom, width, flush)) return;
      this.paintCompactUnknowns(context, unknowns, yTop, yBottom, width, flush);
    }

    // Channels from one recording often have exactly the same missing samples.
    // Keep only a few device-pixel alignments, without retaining the source rows.
    drawRepeatedUnknowns(context, gaps, yTop, yBottom, width, flush) {
      const { a, b, c, d, e, f } = context.getTransform();
      if (b || c || a !== d || a <= 0 || context.globalAlpha !== 1) return false;
      const left = Math.floor(e), top = Math.floor(yTop * d + f);
      const w = Math.ceil(width * a + e) - left, h = Math.ceil(yBottom * d + f) - top;
      if (w < 1 || h < 1 || w > 8192 || w * h > 131072) return false;
      const key = [width, yBottom - yTop, flush, a, e - left, yTop * d + f - top, w, h].join('/');
      const cache = this.unknownStrips;
      let entry = cache.get(key);
      if (!entry) {
        if (cache.size >= 4) {
          const oldest = cache.keys().next().value;
          const canvas = cache.get(oldest).surface?.canvas;
          if (canvas) canvas.width = canvas.height = 0;
          cache.delete(oldest);
        }
        entry = {};
        cache.set(key, entry);
      }
      const previous = entry.pattern?.deref();
      if (previous !== gaps && (previous?.length !== gaps.length
          || gaps.some(([start, end], i) => previous[i][0] !== start || previous[i][1] !== end))) {
        // Paint unique patterns directly. Allocate a strip only on repetition.
        entry.pattern = new WeakRef(gaps);
        entry.start = null;
        return false;
      }
      if (entry.start !== this.viewStart || entry.end !== this.viewEnd) {
        // Clipping a precomposited fill and stroke at a fractional pixel
        // differs from clipping each separately. Keep live edge bands native.
        const partialLeft = e !== left, partialRight = width * a + e !== left + w;
        const margin = 2 * (this.viewEnd - this.viewStart) / width;
        if ((partialLeft || partialRight) && gaps.some(([start, end]) =>
          (partialLeft && end > this.viewStart && start < this.viewStart + margin)
          || (partialRight && start < this.viewEnd && end > this.viewEnd - margin))) return false;
        if (!entry.surface) {
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          entry.surface = canvas.getContext('2d', { willReadFrequently: true });
          if (!entry.surface) return false;
        }
        const surface = entry.surface;
        surface.resetTransform();
        surface.clearRect(0, 0, w, h);
        surface.setTransform(a, 0, 0, d, e - left, f - top);
        this.paintCompactUnknowns(surface, gaps, yTop, yBottom, width, flush);
        entry.start = this.viewStart;
        entry.end = this.viewEnd;
      }
      context.save();
      context.resetTransform();
      context.drawImage(entry.surface.canvas, left, top);
      context.restore();
      return true;
    }

    paintCompactUnknowns(context, unknowns, yTop, yBottom, width, flush) {
      const pad = flush ? 0.75 : Math.min(5, Math.max(1, (yBottom - yTop) * 0.2));
      const highY = Math.min(yBottom, yTop + pad);
      const lowY = Math.max(yTop, yBottom - pad);
      this.beginUnknownBand(context, 1);
      for (const gap of unknowns) {
        if (gap[1] <= this.viewStart) continue;
        if (gap[0] >= this.viewEnd) break;
        const origin = this.xForColumn(gap[0], width);
        const left = Math.max(0, origin);
        const right = Math.min(width, this.xForColumn(gap[1], width));
        if (right > left) this.addUnknownBand(context, left, right, highY, lowY, true, width);
      }
      context.stroke();
      context.restore();
    }

    drawUnknownDigitalSegment(context, x1, x2, yTop, yBottom, lineWidth, compact, width, flush = false) {
      const origin = Math.min(x1, x2);
      const left = Math.max(0, origin);
      const right = Math.min(width, Math.max(x1, x2));
      const inset = flush ? 0.75 : Math.min(5, Math.max(1, (yBottom - yTop) * 0.2));
      const highY = Math.min(yBottom, yTop + inset);
      const lowY = Math.max(yTop, yBottom - inset);
      const centerY = (highY + lowY) / 2;
      if (!(right > left)) return centerY;
      this.beginUnknownBand(context, lineWidth);
      this.addUnknownBand(context, left, right, highY, lowY, compact, width);
      context.stroke();
      if (!compact && yBottom - yTop >= 12 && right - left >= 28) {
        context.fillStyle = '#4f555d';
        context.font = '600 10px "Segoe UI", sans-serif';
        context.textAlign = 'center';
        context.textBaseline = 'middle';
        context.fillText('X', (left + right) / 2, centerY);
      }
      context.restore();
      return centerY;
    }

    drawDigitalDecorations(context, data, yTop, yBottom, width, color, flush) {
      const inset = flush ? 0.75 : 5;
      const highY = yTop + inset;
      const lowY = yBottom - inset;
      context.save();
      (data.clockEdges || []).forEach((clockEdge) => {
        const x = this.xForColumn(clockEdge.column, width);
        if (x < -2 || x > width + 2) return;
        context.strokeStyle = color;
        context.lineWidth = clockEdge.marked ? 2 : 1.5;
        context.beginPath();
        context.moveTo(x, clockEdge.edge === 'falling' ? highY : lowY);
        context.lineTo(x, clockEdge.edge === 'falling' ? lowY : highY);
        context.stroke();
        if (clockEdge.marked) {
          this.drawClockMarker(context, x, yTop, yBottom, clockEdge.edge, color);
        }
      });
      (data.gaps || []).forEach((column) => {
        const x = this.xForColumn(column, width);
        if (x < -4 || x > width + 4) return;
        this.drawWaveGap(context, x, yTop, yBottom);
      });
      context.restore();
    }

    drawSegments(context, rowResult, rowIndex, yTop, yBottom, width, color, flush = false, labelY = (yTop + yBottom) / 2) {
      const data = rowResult.data;
      const mode = rowResult.mode;
      const inset = flush ? 0.75 : 5;
      const movingBus = firefox && mode === 'bus' && this.zoomPreview && !flush
        && context.canvas === this.plotCanvas;
      if (data.kind === 'multi-analog') {
        let highlighted = this.highlightedMultiWaveSource(rowIndex);
        const layered = this.visibleMultiWaveEntries(rowIndex, data.series).map(
          (series, layerIndex) => ({ series, layerIndex })
        ).reverse();
        if (highlighted) {
          const highlightedIndex = layered.findIndex(
            (item) => String(item.series.name || '') === highlighted
          );
          if (highlightedIndex >= 0) layered.push(layered.splice(highlightedIndex, 1)[0]);
          else highlighted = '';
        }
        layered.forEach((item, drawIndex) => {
          const series = item.series;
          const isHighlighted = highlighted && String(series.name || '') === highlighted;
          const seriesColor = Number.isInteger(series.sourceRowIndex)
            && series.sourceRowIndex >= 0
            ? this.rowWaveColor(series.sourceRowIndex)
            : COLORS[item.layerIndex % COLORS.length];
          context.save();
          if (highlighted && !isHighlighted) context.globalAlpha = 0.35;
          this.drawAnalog(
            context,
            series.data,
            yTop,
            yBottom,
            width,
            seriesColor,
            {
              drawGuide: drawIndex === 0,
              drawUnknowns: false,
              lineWidth: isHighlighted ? 2.75 : 1.25,
              flush
            }
          );
          context.restore();
        });
        return;
      }
      if (data.kind === 'points' || data.kind === 'envelope') {
        this.drawAnalog(context, data, yTop, yBottom, width, color, flush ? { flush } : undefined);
        return;
      }
      if (data.kind === 'buckets') {
        // At subpixel scales adjacent two-pixel event strokes overlap. Paint
        // their union once. Mixed buckets also need their unknown overlay.
        let denseLeft = null, denseRight = null, boxed = false;
        // A moving preview can stretch a summary bucket over several pixels.
        // Keep batching the rails and markers until a detailed window arrives.
        const batchWidth = movingBus ? BUS_LABEL_WIDTH : (flush ? 2 : 5) + 1e-7;
        const gaps = [];
        const unknowns = [];
        const markerGap = (a, b) => {
          if (b - a > 2 + 1e-7) gaps.push(a + 1, b - 1);
        };
        const flushEvents = () => {
          if (denseLeft == null) return;
          const top = flush ? yTop : yTop + 2;
          const height = yBottom - yTop - (flush ? 0 : 4);
          // Contiguous boxes share a tint and two rails. Only gaps wider
          // than the marker stroke expose the tint between event centers.
          if (gaps.length) {
            const span = denseRight - denseLeft - 2;
            context.fillStyle = 'rgba(0, 151, 167, 0.12)';
            context.fillRect(denseLeft + 1, top, span, height);
            context.fillStyle = color;
            context.fillRect(denseLeft + 1, top, span, 2);
            context.fillRect(denseLeft + 1, top + height - 2, span, 2);
            for (let i = 0; i < gaps.length; i += 2) {
              context.fillRect(denseLeft, top, gaps[i] - denseLeft, height);
              denseLeft = gaps[i + 1];
            }
            gaps.length = 0;
          }
          context.fillStyle = color;
          context.fillRect(denseLeft, top, denseRight - denseLeft, height);
          denseLeft = null;
        };
        forEachDisplayBucket(data.items, (bucket) => {
          if (bucket.end < this.viewStart || bucket.start > this.viewEnd) return;
          const x1 = this.xForColumn(bucket.start, width);
          const x2 = this.xForColumn(bucket.end, width);
          const bucketWidth = Math.max(0, x2 - x1);
          if (bucket.unknown) unknowns.push([bucket.start, bucket.end]);
          // In a dense binary run the two-pixel box outlines cover both
          // rails. Leave isolated pulses and wider boxes intact.
          const filledBinary = bucket.binary && bucket.high && bucket.low && bucket.changes >= 2
            && bucketWidth <= 2 && context.lineWidth === 2;
          if (bucket.bus && (!bucket.binary || filledBinary) && (!bucket.unknown || bucketWidth <= 2)
              && bucket.changes > 0 && bucketWidth <= batchWidth
              && (!flush || context.lineWidth === 2)
              && Number.isFinite(bucket.eventStart) && Number.isFinite(bucket.eventEnd)) {
            // In comparison overlays the two-pixel outlines cover the entire
            // half-row. Keep the first normal stroke and wider boxes intact.
            if (flush || filledBinary) {
              if (boxed) flushEvents();
              boxed = false;
              if (denseLeft != null && Math.abs(x1 + 1 - denseRight) > 1e-7) flushEvents();
              if (denseLeft == null) denseLeft = x1 - 1;
              denseRight = x2 + 1;
              return;
            }
            const startX = clamp(this.xForColumn(bucket.eventStart, width), x1, x2);
            const endX = clamp(this.xForColumn(bucket.eventEnd, width), x1, x2);
            const hasBox = bucketWidth > 2 + 1e-7;
            const lastX = endX - startX > 0.5 ? endX : startX;
            const left = (hasBox ? x1 : startX) - 1;
            if (denseLeft != null && (hasBox !== boxed
                || (hasBox ? Math.abs(x1 + 1 - denseRight) > 1e-7 : left > denseRight))) flushEvents();
            boxed = hasBox;
            if (hasBox) {
              markerGap(x1, startX);
              markerGap(startX, lastX);
              markerGap(lastX, x2);
            }
            if (denseLeft == null) denseLeft = left;
            denseRight = (hasBox ? x2 : lastX) + 1;
            return;
          }
          flushEvents();
          const busLabelGeometry = bucket.bus && yBottom - yTop >= 12 && bucketWidth >= MIN_DIGIT_LABEL_WIDTH
            ? this.visibleBusLabelGeometry(bucket.start, bucket.end, width)
            : null;
          if (bucket.bus) {
            const boxInset = flush ? inset : 3;
            context.fillStyle = 'rgba(0, 151, 167, 0.12)';
            context.fillRect(x1, yTop + boxInset, Math.max(1, bucketWidth), yBottom - yTop - 2 * boxInset);
            context.strokeStyle = color;
            context.strokeRect(x1, yTop + boxInset, Math.max(1, bucketWidth), yBottom - yTop - 2 * boxInset);
            if (bucket.binary) {
              const highY = yTop + inset;
              const lowY = yBottom - inset;
              context.lineWidth = 1.5;
              context.beginPath();
              if (bucket.high) {
                context.moveTo(x1, highY);
                context.lineTo(x2, highY);
              }
              if (bucket.low) {
                context.moveTo(x1, lowY);
                context.lineTo(x2, lowY);
              }
              context.stroke();
            }
            if (bucket.changes > 0) {
              const firstColumn = Number.isFinite(Number(bucket.eventStart))
                ? Number(bucket.eventStart)
                : (bucket.start + bucket.end) / 2;
              const lastColumn = Number.isFinite(Number(bucket.eventEnd))
                ? Number(bucket.eventEnd)
                : firstColumn;
              const firstX = clamp(this.xForColumn(firstColumn, width), x1, x2);
              const lastX = clamp(this.xForColumn(lastColumn, width), x1, x2);
              context.lineWidth = 2;
              context.beginPath();
              context.moveTo(firstX, yTop + 2);
              context.lineTo(firstX, yBottom - 2);
              if (Math.abs(lastX - firstX) > 0.5) {
                context.moveTo(lastX, yTop + 2);
                context.lineTo(lastX, yBottom - 2);
              }
              context.stroke();
            }
          }
          const busLabel = String(bucket.value == null ? '' : bucket.value);
          if (bucket.bus && !bucket.unknown && busLabel && busLabel !== '*'
              && busLabelGeometry && fitsBusLabel(data.packedArray ? 'arr' : busLabel, busLabelGeometry.width)) {
            context.fillStyle = '#165d68';
            context.font = '11px "Segoe UI", sans-serif';
            context.textAlign = 'center';
            context.textBaseline = 'middle';
            context.fillText(
              compactBusLabel(data.packedArray ? 'arr' : busLabel, busLabelGeometry.width),
              busLabelGeometry.center,
              labelY
            );
          }
          if (!bucket.bus) {
            const highY = yTop + inset;
            const lowY = yBottom - inset;
            context.strokeStyle = color;
            context.beginPath();
            if (bucket.high) {
              context.moveTo(x1, highY);
              context.lineTo(x2, highY);
            }
            if (bucket.low) {
              context.moveTo(x1, lowY);
              context.lineTo(x2, lowY);
            }
            if (bucket.high && bucket.low) {
              context.moveTo((x1 + x2) / 2, highY);
              context.lineTo((x1 + x2) / 2, lowY);
            }
            context.stroke();
          }
        });
        flushEvents();
        // Adjacent two-pixel markers can otherwise erase an entire narrow X.
        this.drawCompactUnknowns(context, unknowns, yTop, yBottom, width, flush);
        if (mode === 'digital') {
          this.drawDigitalDecorations(context, data, yTop, yBottom, width, color, flush);
        }
        return;
      }
      let previousY = null;
      // Adjacent cells share one rectangular tint, but keep individual
      // outlines. Never paint across gaps, unknowns or a change of style.
      let pendingBusCells = 0;
      let busLeft, busRight;
      const top = yTop + inset;
      const bottom = yBottom - inset;
      const strokeBus = () => {
        if (!pendingBusCells) return;
        context.fillRect(busLeft, top, Math.max(1, busRight - busLeft), bottom - top);
        context.stroke();
        pendingBusCells = 0;
      };
      const cells = data.items;
      const packed = cells.packedBus ? cells.numbers : null;
      const readPacked = packed && global.VisualWaveDromScopeWorkerCore.readBusSegment;
      const scratch = packed && {};
      // A cell narrower than one CSS pixel can still cover a full device
      // pixel while zooming between detailed samples and summary buckets.
      const tileScale = mode === 'bus' && cells.length >= MIN_TILED_RUN && this.busTiles
        && context.lineWidth === 1 && bottom - top >= 6 && bottom - top <= 54
        && context.getTransform().a;
      // A zoom preview can briefly retain thousands of subpixel cells.
      // At 1x keep wider cells on native paths to preserve stroke contrast.
      const useTiles = tileScale > 1 || (tileScale === 1 && (this.tileComparisonRuns || movingBus));
      const minTileWidth = movingBus ? 0.5 : this.tileComparisonRuns ? 0.75 : 1;
      const maxTileWidth = tileScale === 1 && movingBus ? 1.25 : linuxChromium && !this.tileComparisonRuns ? 4 : 8;
      let nextRun = 0;
      for (let i = 0; i < cells.length; i++) {
        const segment = packed ? readPacked(packed, i, scratch) : cells[i];
        if (segment.end < this.viewStart) continue;
        // Anchor comparison strips to the first visible cell. Other canvases
        // may need the adjoining tip when compositing on transparency.
        if (useTiles && this.tileComparisonRuns && segment.kind === 'bus' && segment.end === this.viewStart) continue;
        if (segment.start > this.viewEnd) break;
        const x1 = this.xForColumn(segment.start, width);
        const x2 = this.xForColumn(segment.end, width);
        const state = String(
          segment.state == null || segment.state === '' ? 'x' : segment.state
        ).toLowerCase();
        if (mode === 'bus' && segment.kind !== 'bus' && state === 'x') {
          strokeBus();
          previousY = this.drawUnknownDigitalSegment(
            context,
            x1,
            x2,
            yTop,
            yBottom,
            1.5,
            false,
            width,
            flush
          );
          continue;
        }
        if (segment.kind === 'bus' || mode === 'bus') {
          const segmentWidth = Math.max(0, x2 - x1);
          if (useTiles && i >= nextRun && segment.kind === 'bus'
              && segmentWidth * tileScale >= minTileWidth && segmentWidth <= maxTileWidth
              && i + MIN_TILED_RUN <= cells.length) {
            const step = segment.end - segment.start;
            let j = i + 1;
            if (packed) {
              while (j < cells.length && packed[j * 2] < this.viewEnd && !Number.isNaN(packed[j * 2 + 1])
                  && packed[j * 2 + 2] - packed[j * 2] === step) j++;
            } else {
              while (j < cells.length && cells[j].kind === 'bus' && cells[j].start < this.viewEnd
                  && cells[j].start === cells[j - 1].end && cells[j].end - cells[j].start === step) j++;
            }
            nextRun = j;
            if (j - i >= MIN_TILED_RUN) {
              strokeBus();
              const right = this.xForColumn(packed ? packed[j * 2] : cells[j - 1].end, width);
              if (paintBusRun(context, this.busTiles, x1, right, j - i, top, bottom, color, this.tileComparisonRuns)) {
                i = j - 1;
                previousY = null;
                continue;
              }
            }
          }
          const busLabelGeometry = yBottom - yTop >= 12 && segmentWidth >= MIN_DIGIT_LABEL_WIDTH
            ? this.visibleBusLabelGeometry(segment.start, segment.end, width) : null;
          const showLabel = busLabelGeometry && fitsBusLabel(data.packedArray ? 'arr' : segment.value, busLabelGeometry.width);
          if (pendingBusCells && (x1 !== busRight || showLabel)) strokeBus();
          if (!pendingBusCells) {
            busLeft = x1;
            context.fillStyle = 'rgba(0, 151, 167, 0.08)';
            context.strokeStyle = color;
            context.beginPath();
          }
          busRight = x2;
          busOutline(context, x1, x2, top, bottom);
          // Very long paths are expensive in software canvas renderers.
          if (++pendingBusCells >= 24) strokeBus();
          if (showLabel) {
            strokeBus();
            context.fillStyle = '#165d68';
            context.font = '11px "Segoe UI", sans-serif';
            context.textAlign = 'center';
            context.textBaseline = 'middle';
            const label = data.packedArray ? 'arr' : String(segment.value == null ? '' : segment.value);
            context.fillText(
              compactBusLabel(label, busLabelGeometry.width),
              busLabelGeometry.center,
              labelY
            );
          }
          previousY = null;
          continue;
        }
        strokeBus();
        if (state === 'x') {
          previousY = this.drawUnknownDigitalSegment(
            context,
            x1,
            x2,
            yTop,
            yBottom,
            1.5,
            false,
            width,
            flush
          );
          continue;
        }
        const y = state === '1'
          ? yTop + inset
          : (state === '0' ? yBottom - inset : (yTop + yBottom) / 2);
        context.strokeStyle = state === 'z' ? '#6f7680' : color;
        context.lineWidth = 1.5;
        context.setLineDash(state === 'z' ? [5, 3] : []);
        context.beginPath();
        if (previousY != null && Math.abs(previousY - y) > 0.5) {
          context.moveTo(x1, previousY);
          context.lineTo(x1, y);
        }
        context.moveTo(x1, y);
        context.lineTo(x2, y);
        context.stroke();
        context.setLineDash([]);
        previousY = y;
      }
      strokeBus();
      if (mode === 'digital') {
        this.drawDigitalDecorations(context, data, yTop, yBottom, width, color, flush);
      }
    }

    // At high density, stroking thousands of overlapping zigzags can stall
    // the next frame. Retain the vertical extent of each physical pixel,
    // including the interpolated crossing between adjacent pixels.
    drawDenseAnalog(context, data, points, width, yFor, yTop, yBottom) {
      const { first, stop, count, time, value } = points;
      if (stop - first < 2 * width || context.lineWidth > 1.5) return false;
      if (preferWidePaths && width > ZOOM_PREVIEW_WIDTH) return false;
      const transform = context.getTransform();
      const scale = Math.abs(transform.a) || 1;
      const offset = transform.e - Math.floor(transform.e);
      const span = Math.max(1e-9, this.viewEnd - this.viewStart);
      const pixels = width * scale;
      if (stop - first < 2 * pixels) return false;

      const strip = this.analogStrip && denseAnalogStrip(
        this.analogStrip, context, transform, width, yTop, yBottom);
      const stepped = data.interpolation === 'step';
      const radius = context.lineWidth / 2;
      context.fillStyle = context.strokeStyle;
      context.beginPath();
      let lastX, lastY = null, column, low, high;
      const paint = () => {
        if (column >= 0 && column < pixels + offset) {
          if (strip) strip.paint(column, low - radius, high + radius);
          else context.fillRect((column - offset) / scale, low - radius, 1 / scale, high - low + 2 * radius);
        }
      };
      const point = (cycle, valueY) => {
        const x = (cycle - this.viewStart) / span * pixels + offset;
        const next = Math.floor(x);
        // Hold to the start of an unknown range, never through it.
        const y = valueY ?? lastY;
        if (y == null) return;
        if (lastY == null) {
          low = high = y;
        } else if (column === next) {
          low = Math.min(low, y);
          high = Math.max(high, y);
        } else if (next === column + 1) {
          const edge = stepped ? lastY : lastY + (y - lastY) * ((next - lastX) / (x - lastX));
          low = Math.min(low, edge);
          high = Math.max(high, edge);
          paint();
          low = Math.min(y, edge);
          high = Math.max(y, edge);
        } else {
          // Sparse stretches within a dense trace still need real slopes.
          paint();
          context.moveTo((lastX - offset) / scale, lastY);
          if (stepped) context.lineTo((x - offset) / scale, lastY);
          context.lineTo((x - offset) / scale, y);
          low = high = y;
        }
        column = next;
        lastX = x;
        lastY = valueY;
        if (lastY == null) paint();
      };
      for (let i = first; i < stop; i++) {
        const number = finiteScopeNumber(value(i));
        point(time(i), number == null ? null : yFor(number));
      }
      if (lastY != null) {
        if (stop === count && Number.isFinite(data.sampleEnd) && (stepped || Number.isFinite(data.endValue))) {
          point(data.sampleEnd, stepped ? lastY : yFor(data.endValue));
        }
        paint();
      }
      strip?.draw();
      context.stroke();
      return true;
    }

    drawAnalog(context, data, yTop, yBottom, width, color, options) {
      const settings = options || {};
      const inset = settings.flush ? 0.75 : 4;
      const clipInset = settings.flush ? 0 : inset;
      context.save(); context.beginPath();
      context.rect(0, yTop + clipInset, width, Math.max(0, yBottom - yTop - 2 * clipInset)); context.clip();
      const range = data.range || { min: -1, max: 1 };
      const yFor = (value) => yBottom - inset
        - this.analogRangeFraction(value, range) * Math.max(1, yBottom - yTop - 2 * inset);
      context.strokeStyle = color;
      context.lineWidth = Math.max(0.5, Number(settings.lineWidth) || 1.25);
      // Miter joins can make a narrow peak appear taller than its sample.
      context.lineJoin = 'bevel';
      const points = data.kind === 'envelope' ? null : visibleAnalogPoints(data.items, this.viewStart, this.viewEnd);
      if (data.kind === 'envelope') {
        context.beginPath();
        data.items.forEach((item) => {
          if (item[0] < this.viewStart || item[0] > this.viewEnd) return;
          const x = this.xForColumn(item[0], width);
          context.moveTo(x, yFor(item[1]));
          context.lineTo(x, yFor(item[2]));
        });
        context.stroke();
      } else if (!this.drawDenseAnalog(context, data, points, width, yFor, yTop, yBottom)) {
        context.beginPath();
        let started = false;
        let previousY = null;
        const stepped = data.interpolation === 'step';
        const strip = this.analogStrip && points.stop - points.first >= 256 && context.lineWidth <= 1.5
          && denseAnalogStrip(this.analogStrip, context, context.getTransform(), width, yTop, yBottom);
        const path = strip || context;
        // Oversized strips and highlighted traces still use native strokes.
        // Keep the same vertices and overlap only the caps at chunk joins.
        // A single long stroke can block the next frame on Windows Chromium,
        // especially for tall traces. Count only the points being drawn.
        const splitPath = !strip && (preferWidePaths ? points.stop - points.first >= 256
          : (firefox || webKit || linuxChromium) && points.count > 256);
        const batchSize = (webKit || preferWidePaths ? 64 : 32) / (stepped ? 2 : 1);
        let batchPoints = 0;
        if (splitPath) context.lineCap = preferWidePaths ? 'butt' : 'square';
        for (let index = points.first; index < points.stop; index++) {
          const x = this.xForColumn(points.time(index), width);
          const value = finiteScopeNumber(points.value(index));
          if (value == null) {
            if (started && previousY != null) path.lineTo(x, previousY);
            started = false;
            previousY = null;
            continue;
          }
          const y = yFor(value);
          if (!started) {
            path.moveTo(x, y);
            started = true;
          } else if (stepped) {
            path.lineTo(x, previousY);
            path.lineTo(x, y);
          } else {
            path.lineTo(x, y);
          }
          previousY = y;
          if (splitPath && ++batchPoints === batchSize) {
            context.stroke();
            context.beginPath();
            context.moveTo(x, y);
            batchPoints = 0;
          }
        }
        if (started && points.stop === points.count && Number.isFinite(data.sampleEnd)
            && (stepped || Number.isFinite(data.endValue))) {
          path.lineTo(this.xForColumn(data.sampleEnd, width), stepped ? previousY : yFor(data.endValue));
        }
        if (strip) strip.draw();
        else context.stroke();
      }
      context.restore();
      if (settings.drawGuide !== false) {
        context.strokeStyle = '#cfd3d8';
        context.lineWidth = 1;
        context.setLineDash([3, 3]);
        context.beginPath();
        context.moveTo(0, (yTop + yBottom) / 2);
        context.lineTo(width, (yTop + yBottom) / 2);
        context.stroke();
        context.setLineDash([]);
      }
      if (settings.drawUnknowns !== false) {
        this.drawCompactUnknowns(context, data.unknowns, yTop, yBottom, width, settings.flush);
      }
    }

    drawSimplifiedAnalog(context, row, yTop, yBottom, width, color, first, last, overview = false) {
      const {columns, rangeEnd} = this.simplified.model;
      const start = overview ? 0 : this.viewStart;
      const end = overview ? this.meta.totalColumns : this.viewEnd;
      const range = this.analogDisplayRange(row.index, null, row.values);
      const scale = width / (end - start);
      const endX = Math.min(width, (rangeEnd - start) * scale);
      const inset = overview ? 0 : 4;
      const top = yTop + inset, bottom = yBottom - inset;
      context.save();
      context.beginPath();
      context.rect(0, top, width, Math.max(0, bottom - top));
      context.clip();
      context.strokeStyle = color;
      context.lineWidth = overview ? 1 : 1.7;
      // Sharp reversals within a pixel must not extend past the sample extrema.
      context.lineJoin = 'bevel';
      context.beginPath();
      const path = new Path2D();
      const pixelSize = 1 / (context.getTransform().a || 1);
      let previousY = null, unknownX = null, gapStart = null, gapEnd = null;
      const paintGap = () => {
        if (gapStart != null) this.drawUnknownDigitalSegment(context, gapStart, gapEnd, yTop, yBottom, 1, true, width);
      };
      const finishUnknown = x => {
        if (gapEnd == null || unknownX - gapEnd >= pixelSize) {
          paintGap();
          gapStart = unknownX;
        }
        gapEnd = x;
        unknownX = null;
      };
      const gap = i => {
        if (unknownX != null) return;
        unknownX = (columns[i] - start) * scale;
        if (previousY == null) return;
        path.lineTo(unknownX, previousY);
        previousY = null;
      };
      const point = i => {
        const value = finiteScopeNumber(row.values[i]);
        if (value == null) return gap(i);
        const x = (columns[i] - start) * scale;
        if (unknownX != null) finishUnknown(x);
        const y = bottom - this.analogRangeFraction(value, range) * (bottom - top);
        if (previousY == null) path.moveTo(x, y);
        else {
          if (row.stepInterpolation) path.lineTo(x, previousY);
          path.lineTo(x, y);
        }
        previousY = y;
      };
      const pixels = Math.ceil(width / pixelSize);
      if (last - first > pixels * 4) {
        // Retained times can be irregular. Group by actual screen position
        // and keep extrema and breaks in order, as in the raw analog plot.
        const core = global.VisualWaveDromScopeWorkerCore;
        let series = this.simplifiedAnalogSeries.get(row.values);
        if (!series) {
          series = {samples: row.values, analogLevels: []};
          core.ensureAnalogLevels(series);
          this.simplifiedAnalogSeries.set(row.values, series);
        }
        let from = first;
        for (let pixel = 1; pixel <= pixels && from <= last; pixel++) {
          const boundary = start + pixel * (end - start) / pixels;
          const stop = Math.min(last + 1, core.retainedPointIndex(columns, boundary) + 1);
          if (stop <= from) continue;
          core.visitAnalogBucket(series, from, stop, point, gap);
          from = stop;
        }
        if (from <= last) core.visitAnalogBucket(series, from, last + 1, point, gap);
      } else {
        for (let i = first; i <= last; i++) point(i);
      }
      if (unknownX != null && unknownX < endX) finishUnknown(endX);
      paintGap();
      if (previousY != null && last === columns.length - 1 && columns[last] < end) path.lineTo(endX, previousY);
      // A valid point between two gaps may be less than a pixel wide.
      context.lineCap = 'round';
      context.stroke(path);
      context.restore();
    }

    drawSimplifiedRow(context, rowIndex, yTop, yBottom, width, color, drawMarker) {
      if (!this.simplified || !this.simplified.model.rows[rowIndex]) return;
      const row = this.simplified.model.rows[rowIndex];
      const columns = this.simplified.model.columns;
      if (!columns.length) return;
      let low = 0;
      let high = columns.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (columns[middle] < this.viewStart) low = middle + 1;
        else high = middle;
      }
      const firstInside = low;
      const firstPoint = Math.max(0, firstInside - 1);
      const afterWindow = global.VisualWaveDromScopeWorkerCore.retainedPointIndex(columns, this.viewEnd) + 1;
      const lastPoint = Math.min(columns.length - 1, afterWindow);
      if (row.mode === 'analog') {
        this.drawSimplifiedAnalog(context, row, yTop, yBottom, width, color, firstPoint, lastPoint);
      } else if (row.mode === 'bus') {
        const busSegments = simplifiedBusSegments(
          row,
          columns,
          this.simplified.model.rangeEnd,
          this.busFormats[rowIndex],
          (this.viewEnd - this.viewStart) / (width * (context.getTransform().a || 1)),
          firstPoint, lastPoint
        );
        busSegments.forEach((segment) => {
          if (segment.end <= this.viewStart || segment.start >= this.viewEnd) return;
          const x1 = this.xForColumn(Math.max(segment.start, this.viewStart), width);
          const x2 = this.xForColumn(Math.min(segment.end, this.viewEnd), width);
          if (segment.unknown) {
            if (segment.mixed) {
              context.fillStyle = color;
              context.fillRect(x1, yTop + 5, Math.max(1, x2 - x1), yBottom - yTop - 10);
            }
            this.drawUnknownDigitalSegment(
              context,
              x1,
              x2,
              yTop,
              yBottom,
              1.5,
              !!segment.mixed,
              width
            );
            return;
          }
          if (segment.dense) {
            context.fillStyle = color;
            context.fillRect(x1, yTop + 5, Math.max(1, x2 - x1), yBottom - yTop - 10);
            return;
          }
          context.fillStyle = 'rgba(0, 151, 167, 0.1)';
          context.fillRect(x1, yTop + 5, Math.max(1, x2 - x1), yBottom - yTop - 10);
          context.strokeStyle = color;
          context.strokeRect(x1, yTop + 5, Math.max(1, x2 - x1), yBottom - yTop - 10);
          if (fitsBusLabel(segment.value, x2 - x1)) {
            context.fillStyle = '#165d68';
            context.font = '11px "Segoe UI", sans-serif';
            context.textAlign = 'center';
            context.textBaseline = 'middle';
            context.fillText(
              compactBusLabel(segment.value, x2 - x1),
              (x1 + x2) / 2,
              (yTop + yBottom) / 2,
              x2 - x1 - 6
            );
          }
        });
      } else {
        let previousY = null;
        const visible = [];
        for (let index = firstPoint; index <= lastPoint; index++) visible.push(index);
        visible.forEach((pointIndex, index) => {
          const x1 = this.xForColumn(columns[pointIndex], width);
          const nextPoint = visible[index + 1];
          const x2 = nextPoint == null ? width : this.xForColumn(columns[nextPoint], width);
          const symbol = row.symbols && /^[pPnN]$/.test(row.symbols[pointIndex] || '')
            ? row.symbols[pointIndex]
            : '';
          if (symbol) {
            const positive = symbol.toLowerCase() === 'p';
            const highY = yTop + 5;
            const lowY = yBottom - 5;
            const firstY = positive ? highY : lowY;
            const secondY = positive ? lowY : highY;
            const middleX = (x1 + x2) / 2;
            context.strokeStyle = color;
            context.lineWidth = 1.7;
            context.beginPath();
            if (previousY != null && Math.abs(previousY - firstY) > 0.5) {
              context.moveTo(x1, previousY);
              context.lineTo(x1, firstY);
            } else if (previousY == null) {
              context.moveTo(x1, secondY);
              context.lineTo(x1, firstY);
            }
            context.moveTo(x1, firstY);
            context.lineTo(middleX, firstY);
            context.lineTo(middleX, secondY);
            context.lineTo(x2, secondY);
            context.stroke();
            if (symbol === symbol.toUpperCase()) {
              this.drawClockMarker(
                context,
                x1,
                yTop,
                yBottom,
                positive ? 'rising' : 'falling',
                color
              );
            }
            if (row.gaps && row.gaps[pointIndex]) {
              this.drawWaveGap(context, middleX, yTop, yBottom);
            }
            previousY = secondY;
            return;
          }
          const rawState = row.values[pointIndex];
          const state = String(
            rawState == null || rawState === '' ? 'x' : rawState
          ).toLowerCase();
          if (state === 'x') {
            previousY = this.drawUnknownDigitalSegment(
              context,
              x1,
              x2,
              yTop,
              yBottom,
              1.7,
              false,
              width
            );
            return;
          }
          const y = state === '1'
            ? yTop + 5
            : (state === '0' ? yBottom - 5 : (yTop + yBottom) / 2);
          context.strokeStyle = state === 'z' ? '#6f7680' : color;
          context.lineWidth = 1.7;
          context.setLineDash(state === 'z' ? [5, 3] : []);
          context.beginPath();
          if (previousY != null && Math.abs(previousY - y) > 0.5) {
            context.moveTo(x1, previousY);
            context.lineTo(x1, y);
          }
          context.moveTo(x1, y);
          context.lineTo(x2, y);
          context.stroke();
          context.setLineDash([]);
          previousY = y;
          if (!index && x1 > 0) {
            context.beginPath();
            context.moveTo(0, y);
            context.lineTo(x1, y);
            context.stroke();
          }
        });
      }
      if (drawMarker !== false) {
        this.drawSelectedPointMarker(context, rowIndex, yTop, yBottom, width);
      }
    }

    drawSelectedPointMarker(context, rowIndex, yTop, yBottom, width) {
      if (!this.selectedPoint || this.selectedPoint.rowIndex !== rowIndex
          || !this.simplified || !this.simplified.model) return;
      const pointIndex = this.selectedPoint.pointIndex;
      const selection = this.columnSelection;
      const markerColumn = selection && selection.rowIndex === rowIndex ? this.selectionCursorColumn() : null;
      const column = markerColumn == null ? this.simplified.model.columns[pointIndex] : markerColumn;
      if (!Number.isFinite(Number(column))
          || column < this.viewStart || column > this.viewEnd) return;
      const x = this.xForColumn(column, width);
      context.fillStyle = '#ffffff';
      context.strokeStyle = '#b3261e';
      context.lineWidth = 2;
      context.beginPath();
      context.arc(x, (yTop + yBottom) / 2, 5, 0, Math.PI * 2);
      context.fill();
      context.stroke();
    }

    drawCursors(context, width, height) {
      const cursors = this.cursorRenderStates(width).sort((left, right) => {
        if (left.name === this.activeCursor) return 1;
        if (right.name === this.activeCursor) return -1;
        return 0;
      });
      cursors.forEach((cursor) => {
        const active = cursor.name === this.activeCursor;
        if (cursor.inView && cursor.name !== 'C') {
          context.strokeStyle = cursor.color;
          context.lineWidth = active ? 2.5 : 1.35;
          context.beginPath();
          context.moveTo(cursor.x, 0);
          context.lineTo(cursor.x, height);
          context.stroke();
        }
      });
      cursors.forEach((cursor) => {
        const labelHeight = cursor.name === this.activeCursor ? 20 : 17;
        context.fillStyle = cursor.color;
        context.fillRect(cursor.marker - 10, 0, 20, labelHeight);
        context.fillStyle = '#ffffff';
        context.font = 'bold 11px "Segoe UI", sans-serif';
        context.textAlign = 'center';
        context.textBaseline = 'middle';
        context.fillText(cursor.name, cursor.marker, labelHeight / 2);
      });
    }

    drawOverviewCursors(context, width, height) {
      if (!this.meta || !this.meta.totalColumns) return;
      const cursors = [
        { name: 'A', column: this.cursorA, color: '#1f68d5', labelTop: 2 },
        { name: 'B', column: this.cursorB, color: '#d93025', labelTop: height - 18 }
      ].sort((left, right) => {
        if (left.name === this.activeCursor) return 1;
        if (right.name === this.activeCursor) return -1;
        return 0;
      });
      context.save();
      cursors.forEach((cursor) => {
        if (cursor.column == null) return;
        const x = clamp(
          cursor.column / Math.max(1, this.meta.totalColumns) * width,
          0,
          width
        );
        const active = cursor.name === this.activeCursor;
        context.strokeStyle = 'rgba(255, 255, 255, 0.92)';
        context.lineWidth = active ? 4.5 : 3.5;
        context.beginPath();
        context.moveTo(x, 0);
        context.lineTo(x, height);
        context.stroke();
        context.strokeStyle = cursor.color;
        context.lineWidth = active ? 2.5 : 1.5;
        context.beginPath();
        context.moveTo(x, 0);
        context.lineTo(x, height);
        context.stroke();

        const labelWidth = active ? 20 : 18;
        const labelHeight = 16;
        const labelLeft = clamp(x - labelWidth / 2, 1, Math.max(1, width - labelWidth - 1));
        context.fillStyle = cursor.color;
        context.fillRect(labelLeft, cursor.labelTop, labelWidth, labelHeight);
        if (active) {
          context.strokeStyle = '#ffffff';
          context.lineWidth = 1.5;
          context.strokeRect(
            labelLeft + 0.75,
            cursor.labelTop + 0.75,
            labelWidth - 1.5,
            labelHeight - 1.5
          );
        }
        context.fillStyle = '#ffffff';
        context.font = 'bold 10px "Segoe UI", sans-serif';
        context.textAlign = 'center';
        context.textBaseline = 'middle';
        context.fillText(
          cursor.name,
          labelLeft + labelWidth / 2,
          cursor.labelTop + labelHeight / 2
        );
      });
      context.restore();
    }

    drawSelectedPointOverlay(context, width, height) {
      if (!this.selectedPoint) return;
      const rowIndex = Number(this.selectedPoint.rowIndex);
      if (!Number.isInteger(rowIndex) || this.isRowCollapsed(rowIndex)) return;
      const rowHeight = this.rowHeight(rowIndex);
      const rowTop = this.rowTop(rowIndex) - this.plotViewport.scrollTop;
      if (rowHeight <= 0 || rowTop >= height || rowTop + rowHeight <= 0) return;
      this.drawSelectedPointMarker(
        context,
        rowIndex,
        rowTop + 3,
        rowTop + rowHeight - 3,
        width
      );
    }

    connectionPointStep(rowIndex) {
      const row = this.meta?.rows?.[rowIndex];
      return row?.cursorStep === 0.5 || row?.sampleStep % 1 === 0.5 ? 0.5 : 1;
    }

    cursorPointStep(rowIndex) {
      const sessionStep = Number(this.meta && this.meta.cursorStep);
      if (Number.isFinite(sessionStep) && sessionStep > 0) return sessionStep;
      const row = this.meta && Array.isArray(this.meta.rows)
        ? this.meta.rows[rowIndex]
        : null;
      const cursorStep = Number(row && row.cursorStep);
      if (Number.isFinite(cursorStep) && cursorStep > 0) return cursorStep;
      return this.connectionPointStep(rowIndex);
    }

    cursorColumnForRow(column, rowIndex) {
      if (this.displayedSimplifiedRow(rowIndex)) {
        const columns = this.simplified.model.columns;
        const index = global.VisualWaveDromScopeWorkerCore.retainedPointIndex(columns, column);
        if (columns[index] === column) return column;
      }
      const step = this.cursorPointStep(rowIndex);
      const lastGridColumn = global.VisualWaveDromScopeWorkerCore.lastCursorColumn(this.meta.totalColumns, step);
      const numericColumn = Number(column);
      return clamp(
        Math.round((Number.isFinite(numericColumn) ? numericColumn : 0) / step) * step,
        0,
        lastGridColumn
      );
    }

    connectionPoint(column, rowIndex) {
      const row = this.meta.rows[rowIndex];
      if (!row || !Number.isFinite(column)) return null;
      const step = this.connectionPointStep(rowIndex);
      // Shift the grid with the signal, including negative half-cycle offsets.
      const offset = row.delays?.offset || 0;
      const origin = offset - Math.floor(offset / step) * step;
      const last = Math.floor((this.meta.totalColumns - origin) / step);
      const index = clamp(Math.round((column - origin) / step), 0, last);
      return { column: origin + index * step, rowIndex };
    }

    connectionPointForPosition(x, y, width) {
      const absoluteY = y + this.plotViewport.scrollTop;
      return this.connectionPoint(
        this.columnForX(x, width),
        this.rowIndexAtOffset(absoluteY)
      );
    }

    connectionGeometry(connection, width) {
      const start = connection.start;
      const end = connection.end;
      return {
        x1: this.xForColumn(start.column, width),
        y1: this.rowTop(start.rowIndex) - this.plotViewport.scrollTop
          + this.rowHeight(start.rowIndex) / 2,
        x2: this.xForColumn(end.column, width),
        y2: this.rowTop(end.rowIndex) - this.plotViewport.scrollTop
          + this.rowHeight(end.rowIndex) / 2
      };
    }

    connectionCycleLabel(start, end) {
      const cycles = Math.abs(end.column - start.column);
      return cycles + ' cycle';
    }

    pointToSegmentDistance(px, py, x1, y1, x2, y2) {
      const dx = x2 - x1;
      const dy = y2 - y1;
      const lengthSquared = dx * dx + dy * dy;
      if (lengthSquared < 1e-9) return Math.hypot(px - x1, py - y1);
      const ratio = clamp(
        ((px - x1) * dx + (py - y1) * dy) / lengthSquared,
        0,
        1
      );
      return Math.hypot(px - (x1 + ratio * dx), py - (y1 + ratio * dy));
    }

    connectionAtPoint(x, y, width) {
      for (let index = this.connections.length - 1; index >= 0; index -= 1) {
        const connection = this.connections[index];
        if (!this.rowHeight(connection.start.rowIndex) || !this.rowHeight(connection.end.rowIndex)
            || this.isRowCollapsed(connection.start.rowIndex)
            || this.isRowCollapsed(connection.end.rowIndex)) continue;
        const geometry = this.connectionGeometry(connection, width);
        if (this.pointToSegmentDistance(
          x,
          y,
          geometry.x1,
          geometry.y1,
          geometry.x2,
          geometry.y2
        ) <= 7) {
          return connection;
        }
      }
      return null;
    }

    drawConnectionLabel(context, text, x, y, selected, width, height) {
      context.font = '600 11px "Segoe UI", "Microsoft YaHei", sans-serif';
      const labelWidth = Math.ceil(context.measureText(text).width) + 14;
      const labelHeight = 20;
      const centerX = clamp(x, labelWidth / 2 + 2, Math.max(labelWidth / 2 + 2, width - labelWidth / 2 - 2));
      const centerY = clamp(y - 13, labelHeight / 2 + 2, Math.max(labelHeight / 2 + 2, height - labelHeight / 2 - 2));
      const left = centerX - labelWidth / 2;
      const top = centerY - labelHeight / 2;
      context.fillStyle = selected ? '#eaf3ff' : 'rgba(255, 255, 255, 0.94)';
      context.strokeStyle = selected ? '#1769aa' : '#69727d';
      context.lineWidth = selected ? 1.5 : 1;
      context.beginPath();
      context.rect(left, top, labelWidth, labelHeight);
      context.fill();
      context.stroke();
      context.fillStyle = selected ? '#0d4f88' : '#31363d';
      context.textAlign = 'center';
      context.textBaseline = 'middle';
      context.fillText(text, centerX, centerY);
    }

    drawConnection(context, connection, width, height, selected, preview) {
      const geometry = this.connectionGeometry(connection, width);
      const minX = Math.min(geometry.x1, geometry.x2);
      const maxX = Math.max(geometry.x1, geometry.x2);
      const minY = Math.min(geometry.y1, geometry.y2);
      const maxY = Math.max(geometry.y1, geometry.y2);
      if (maxX < -10 || minX > width + 10 || maxY < -10 || minY > height + 10) return;
      context.save();
      context.strokeStyle = preview ? '#6e7781' : (selected ? '#1769aa' : '#3f4852');
      context.fillStyle = preview ? '#ffffff' : (selected ? '#1769aa' : '#3f4852');
      context.lineWidth = selected ? 3 : 2;
      if (preview) context.setLineDash([6, 4]);
      context.beginPath();
      context.moveTo(geometry.x1, geometry.y1);
      context.lineTo(geometry.x2, geometry.y2);
      context.stroke();
      context.setLineDash([]);
      [ [geometry.x1, geometry.y1], [geometry.x2, geometry.y2] ].forEach((point) => {
        context.beginPath();
        context.arc(point[0], point[1], selected ? 4.5 : 3.5, 0, Math.PI * 2);
        context.fill();
        if (preview) {
          context.strokeStyle = '#6e7781';
          context.stroke();
        }
      });
      this.drawConnectionLabel(
        context,
        this.connectionCycleLabel(connection.start, connection.end),
        (geometry.x1 + geometry.x2) / 2,
        (geometry.y1 + geometry.y2) / 2,
        selected,
        width,
        height
      );
      context.restore();
    }

    drawConnections(context, width, height) {
      this.connections.forEach((connection) => {
        if (!this.rowHeight(connection.start.rowIndex) || !this.rowHeight(connection.end.rowIndex)
            || this.isRowCollapsed(connection.start.rowIndex)
            || this.isRowCollapsed(connection.end.rowIndex)) return;
        this.drawConnection(
          context,
          connection,
          width,
          height,
          connection.id === this.selectedConnectionId,
          false
        );
      });
      if (!this.connectionMode || !this.connectionDraftStart) return;
      const end = this.connectionHover || this.connectionDraftStart;
      if (this.isRowCollapsed(this.connectionDraftStart.rowIndex)
          || this.isRowCollapsed(end.rowIndex)) return;
      this.drawConnection(context, {
        start: this.connectionDraftStart,
        end
      }, width, height, false, true);
    }

    drawColumnSelection(context, width, height) {
      const selection = this.columnSelection;
      if (!selection || !this.meta.rows[selection.rowIndex]) return;
      if (this.isRowCollapsed(selection.rowIndex)) return;
      const singleColumn = selection.end - selection.start === 1;
      if (singleColumn) {
        const markerColumn = this.selectionCursorColumn();
        if (markerColumn == null) return;
        if (markerColumn < this.viewStart || markerColumn > this.viewEnd) return;
        const x = clamp(this.xForColumn(markerColumn, width), 0, width);
        context.save();
        context.strokeStyle = '#2f73bf';
        context.lineWidth = 1.75;
        context.setLineDash([10, 6]);
        context.beginPath();
        context.moveTo(x, 0);
        context.lineTo(x, height);
        context.stroke();
        context.restore();
        return;
      }
      if (selection.end <= this.viewStart || selection.start >= this.viewEnd) return;
      const rowTop = this.rowTop(selection.rowIndex) - this.plotViewport.scrollTop;
      const rowHeight = this.rowHeight(selection.rowIndex);
      if (rowTop >= height || rowTop + rowHeight <= 0) return;
      const x1 = clamp(this.xForColumn(selection.start, width), 0, width);
      const x2 = clamp(this.xForColumn(selection.end, width), 0, width);
      const left = Math.min(x1, x2);
      const right = Math.max(x1, x2);
      context.save();
      context.fillStyle = 'rgba(47, 115, 191, 0.16)';
      context.fillRect(left, rowTop, Math.max(1, right - left), rowHeight);
      context.strokeStyle = '#2f73bf';
      context.lineWidth = 1.5;
      context.strokeRect(
        left + 0.75,
        rowTop + 0.75,
        Math.max(0, right - left - 1.5),
        Math.max(0, rowHeight - 1.5)
      );
      context.restore();
    }

    drawActiveRowHighlight(context, width, height) {
      const rowIndex = this.activeCursorRow;
      if (!this.meta.rows[rowIndex] || this.isRowCollapsed(rowIndex)) return;
      const top = this.rowTop(rowIndex) - this.plotViewport.scrollTop;
      const rowHeight = this.rowHeight(rowIndex);
      if (top >= height || top + rowHeight <= 0) return;
      context.save();
      context.beginPath();
      context.rect(0, Math.max(0, top), width, Math.min(height, top + rowHeight) - Math.max(0, top));
      context.clip();
      context.fillStyle = 'rgba(47, 115, 191, 0.06)';
      context.fillRect(0, top, width, rowHeight);
      context.strokeStyle = '#2f73bf';
      context.lineWidth = 1;
      context.strokeRect(0.5, top + 0.5, Math.max(0, width - 1), Math.max(0, rowHeight - 1));
      context.restore();
    }

    draw(options) {
      if (this.destroyed) return;
      if (!this.meta || !this.plotViewport.clientWidth) return;
      const requested = {
        plotOnly: !!(options && options.plotOnly),
        overlayOnly: !!(options && options.overlayOnly)
      };
      if (!requested.overlayOnly) this.plotBaseRevision += 1;
      if (!this.pendingDrawOptions) {
        this.pendingDrawOptions = requested;
      } else {
        this.pendingDrawOptions.plotOnly = this.pendingDrawOptions.plotOnly
          && requested.plotOnly;
        this.pendingDrawOptions.overlayOnly = this.pendingDrawOptions.overlayOnly
          && requested.overlayOnly;
      }
      if (this.drawFrame) return;
      this.drawFrame = global.requestAnimationFrame(() => {
        this.drawFrame = 0;
        // Both frame callbacks can be queued in either order. Synchronize
        // the scroll offsets before the one paint that covers them both.
        if (this.verticalScrollFrame) {
          global.cancelAnimationFrame(this.verticalScrollFrame);
          this.flushVerticalScroll();
        }
        const pending = this.pendingDrawOptions || {};
        this.pendingDrawOptions = null;
        this.drawNow(pending);
      });
    }

    // In Firefox even a small write to a large visible canvas can copy the
    // entire backing store. Keep the handles, active row and lines separate.
    overlayBands(width, dpr) {
      const { width: w, height: h } = this.plotCanvas;
      if (w * h < LARGE_PLOT_PIXELS || this.connections.length || this.connectionDraftStart
          || this.selectedPoint || (this.columnSelection && this.columnSelection.rowIndex !== this.activeCursorRow)) return null;
      const bands = [[0, 0, w, Math.min(h, Math.ceil(22 * dpr))]];
      const row = this.activeCursorRow;
      if (this.meta.rows[row]) {
        const top = this.rowTop(row) - this.plotViewport.scrollTop;
        const y = Math.max(0, Math.floor((top - 2) * dpr));
        const bottom = Math.min(h, Math.ceil((top + this.rowHeight(row) + 2) * dpr));
        if (bottom > y) bands.push([0, y, w, bottom - y]);
      }
      for (const column of [this.cursorA, this.cursorB, this.selectionCursorColumn()]) {
        if (!Number.isFinite(column) || column < this.viewStart || column > this.viewEnd) continue;
        const x = this.xForColumn(column, width);
        const left = Math.max(0, Math.floor((x - 3) * dpr));
        const right = Math.min(w, Math.ceil((x + 3) * dpr));
        if (right > left) bands.push([left, 0, right - left, h]);
      }
      return bands;
    }

    drawOverlayBands(bands, { width, height, dpr }) {
      if (!this.plotOverlayLayer) {
        const layer = document.createElement('div');
        layer.className = 'scope-plot-overlays';
        layer.setAttribute('aria-hidden', 'true');
        layer.style.transform = this.plotCanvas.style.transform;
        this.plotViewport.appendChild(layer);
        this.plotOverlayLayer = layer;
      }
      const layer = this.plotOverlayLayer;
      layer.hidden = false;
      for (let i = 0; i < bands.length; i++) {
        const [x, y, w, h] = bands[i];
        const strip = layer.children[i] || layer.appendChild(document.createElement('canvas'));
        if (strip.width !== w) strip.width = w;
        if (strip.height !== h) strip.height = h;
        strip.style.width = w / dpr + 'px';
        strip.style.height = h / dpr + 'px';
        strip.style.transform = 'translate(' + x / dpr + 'px,' + y / dpr + 'px)';
        const ctx = strip.getContext('2d');
        ctx.resetTransform();
        ctx.clearRect(0, 0, w, h);
        ctx.setTransform(dpr, 0, 0, dpr, -x, -y);
        ctx.lineWidth = 1;
        this.drawPlotOverlays(ctx, width, height);
        // Draw intersecting pixels once, including coincident cursor lines.
        ctx.resetTransform();
        for (let j = 0; j < i; j++) {
          const [left, top, bw, bh] = bands[j];
          ctx.clearRect(left - x, top - y, bw, bh);
        }
      }
      while (layer.children.length > bands.length) layer.lastChild.remove();
    }

    drawPlotOverlays(context, width, height) {
      this.drawActiveRowHighlight(context, width, height);
      this.drawSelectedPointOverlay(context, width, height);
      this.drawColumnSelection(context, width, height);
      this.drawConnections(context, width, height);
      this.drawCursors(context, width, height);
    }

    finishFilterReveal() {
      if (!this.filterRevealPending) return;
      this.filterRevealPending = false;
      this.workspace.removeAttribute('aria-busy');
    }

    drawNow(options) {
      if (!this.meta || !this.plotViewport.clientWidth) return;
      const settings = options || {};
      const isolated = !!settings.isolated;
      if (this.filterRevealPending && !isolated) {
        if (this.windowBuildPromise || this.windowBackgroundPromise) {
          const top = this.plotViewport.scrollTop;
          const bottom = top + this.plotViewport.clientHeight;
          for (let i = this.rowIndexAtOffset(top); i < this.meta.rows.length && this.rowTop(i) < bottom; i++) {
            if (this.rowHeight(i) && !this.isRowCollapsed(i) && !this.windowData?.rows[i]) return;
          }
        }
        this.finishFilterReveal();
        this.viewportPaintDeferred = true;
      }
      const fit = this.pendingFit;
      if (!isolated && fit && this.viewStart === fit.start && this.viewEnd === fit.end) return;
      const panPreview = !isolated && !settings.skipPanPreview && this.drawPlotPanPreview();
      let paintData = this.windowData;
      if (!panPreview && paintData && !this.windowDataCoversRange(this.viewStart, this.viewEnd)) {
        // A previous wider window is paint-only. Never use it to satisfy a
        // worker request or replace the full-resolution data after zooming.
        paintData = !isolated && this.zoomFallbackForView();
        if (!paintData) {
          if (!isolated) this.viewportPaintDeferred = true;
          // The overview already has all its samples even if the main plot does not.
          if (!isolated && this.overviewPositionPending) this.drawOverview();
          return;
        }
      }
      const resumeViewport = !isolated && this.viewportPaintDeferred;
      if (!isolated) this.viewportPaintDeferred = false;
      if (!isolated) this.pointLabels.draw();
      const overlayOnly = !isolated && !resumeViewport && !!settings.overlayOnly;
      const plotOnly = isolated || (!resumeViewport && (overlayOnly || !!settings.plotOnly));
      if (!plotOnly) this.drawAxis();
      if (panPreview) {
        if (this.plotOverlayLayer) this.plotOverlayLayer.hidden = true;
        this.plotBaseCacheKey = '';
        if (!plotOnly) this.drawOverview();
        return;
      }
      const renderCanvas = settings.renderCanvas || this.plotCanvas;
      const renderWidth = Number(settings.renderWidth) || this.plotViewport.clientWidth;
      const renderHeight = Number(settings.renderHeight)
        || Math.max(1, this.plotViewport.clientHeight);
      const resized = this.resizeCanvas(
        renderCanvas,
        renderWidth,
        renderHeight,
        !isolated && this.compactZoom ? 1 : settings.renderPixelRatio
      );
      const context = resized.context;
      const width = resized.width;
      const height = resized.height;
      const scrollTop = this.plotViewport.scrollTop;
      const visible = this.visibleRows();
      const cachePlot = !isolated && (overlayOnly || performance.now() >= this.backgroundWindowPausedUntil);
      // A settled zoom may reuse its data before background work resumes.
      // Its final frame must already be ready for cursor-only updates.
      const bands = !isolated && firefox && !this.zoomPreview && this.overlayBands(width, resized.dpr);
      const plotBaseKey = [
        this.plotBaseRevision,
        this.windowSessionRevision,
        paintData && paintData.viewportKey || '',
        paintData && paintData.computedRowCount || 0,
        Math.round(this.viewStart * 10000000) / 10000000,
        Math.round(this.viewEnd * 10000000) / 10000000,
        width,
        height,
        resized.dpr,
        !!bands,
        Math.round(scrollTop * 100) / 100,
        visible.start,
        visible.end
      ].join('|');
      if (overlayOnly && this.plotBaseCacheKey === plotBaseKey) {
        if (bands) this.drawOverlayBands(bands, resized);
        else {
          this.restoreCanvasBase(context, this.plotBaseCanvas);
          this.drawPlotOverlays(context, width, height);
        }
        return;
      }
      const visibleWindowRows = paintData
        ? paintData.rows.slice(
          Math.max(0, visible.start - paintData.rowStart),
          Math.max(0, visible.end - paintData.rowStart)
        )
        : [];
      if (!settings.continuePan) {
        this.drawGrid(context);
        visibleWindowRows.forEach((rowResult) => {
          const rowIndex = rowResult.index;
          const rowHeight = this.rowHeight(rowIndex);
          if (rowHeight <= 0) return;
          const rowTop = this.rowTop(rowIndex) - scrollTop;
          if (rowTop > height || rowTop + rowHeight < 0) return;
          if (this.isRowCollapsed(rowIndex)) return;
          this.drawRowBackground(context, rowIndex, rowTop, rowHeight, width);
        });
        this.drawGridLines(context, width, height);
      }
      if (visibleWindowRows.length) {
        visibleWindowRows.forEach((rowResult) => {
          const rowIndex = rowResult.index;
          if (settings.panRows && (rowIndex < settings.panRows.from || rowIndex >= settings.panRows.to)) return;
          const rowHeight = this.rowHeight(rowIndex);
          if (rowHeight <= 0) return;
          const rowTop = this.rowTop(rowIndex) - scrollTop;
          if (rowTop > height || rowTop + rowHeight < 0) return;
          context.lineWidth = 1;
          if (this.isRowCollapsed(rowIndex)) {
            context.strokeStyle = '#cfd4da';
            context.beginPath();
            context.moveTo(0, rowTop + rowHeight - 0.5);
            context.lineTo(width, rowTop + rowHeight - 0.5);
            context.stroke();
            return;
          }
          const color = this.rowWaveColor(rowIndex);
          context.strokeStyle = '#dfe2e6';
          context.beginPath();
          context.moveTo(0, rowTop + rowHeight - 0.5);
          context.lineTo(width, rowTop + rowHeight - 0.5);
          context.stroke();
          const simplifiedRow = this.simplified && this.simplified.model.rows[rowIndex];
          if (this.isMultiWaveRow(rowIndex) || this.meta.rows[rowIndex]?.arrayGroup?.index < 0) {
            this.drawSegments(
              context,
              rowResult,
              rowIndex,
              rowTop + 3,
              rowTop + rowHeight - 3,
              width,
              color
            );
          } else if (this.showOriginal && !simplifiedRow) {
            this.drawSegments(
              context,
              rowResult,
              rowIndex,
              rowTop + 3,
              rowTop + rowHeight - 3,
              width,
              color
            );
          } else if (this.showOriginal) {
            context.fillStyle = '#777d86';
            context.font = '10px "Segoe UI", sans-serif';
            context.textAlign = 'left';
            context.textBaseline = 'top';
            context.fillText('原', 4, rowTop + 3);
            context.fillText('简', 4, rowTop + rowHeight / 2 + 3);
            this.drawSegments(
              context,
              rowResult,
              rowIndex,
              rowTop + 2,
              rowTop + rowHeight / 2 - 2,
              width,
              color
            );
            this.drawSimplifiedRow(
              context,
              rowIndex,
              rowTop + rowHeight / 2 + 2,
              rowTop + rowHeight - 3,
              width,
              color
            );
          } else {
            const hasSimplifiedRow = !!simplifiedRow;
            const hasWindowData = this.hasCurrentWindowData(rowResult, paintData);
            if (this.simplifiedDisplayActive && hasSimplifiedRow) {
              this.drawSimplifiedRow(
                context,
                rowIndex,
                rowTop + 3,
                rowTop + rowHeight - 3,
                width,
                color
              );
            } else if (hasWindowData || !hasSimplifiedRow) {
              this.drawSegments(
                context,
                rowResult,
                rowIndex,
                rowTop + 3,
                rowTop + rowHeight - 3,
                width,
                color
              );
            } else {
              this.drawSimplifiedRow(
                context,
                rowIndex,
                rowTop + 3,
                rowTop + rowHeight - 3,
                width,
                color
              );
            }
          }
        });
      }
      // A full canvas copy can force a synchronous rasterization. Moving
      // frames have unique keys; cache the settled plot or first overlay.
      if (bands) {
        this.plotBaseCanvas = null;
        this.drawOverlayBands(bands, resized);
      } else if (cachePlot) {
        if (!this.plotBaseCanvas) this.plotBaseCanvas = document.createElement('canvas');
        if (this.plotBaseCanvas.width !== this.plotCanvas.width) {
          this.plotBaseCanvas.width = this.plotCanvas.width;
        }
        if (this.plotBaseCanvas.height !== this.plotCanvas.height) {
          this.plotBaseCanvas.height = this.plotCanvas.height;
        }
        const plotBaseContext = this.plotBaseCanvas.getContext('2d');
        plotBaseContext.setTransform(1, 0, 0, 1, 0, 0);
        plotBaseContext.clearRect(0, 0, this.plotBaseCanvas.width, this.plotBaseCanvas.height);
        plotBaseContext.drawImage(this.plotCanvas, 0, 0);
      }
      if (!isolated) {
        this.plotBaseCacheKey = bands || cachePlot ? plotBaseKey : '';
        if (!bands) {
          if (this.plotOverlayLayer) this.plotOverlayLayer.hidden = true;
          this.drawPlotOverlays(context, width, height);
        }
        this.schedulePlotPanBuffer();
      }
      if (!plotOnly) this.drawOverview();
    }

    drawOverviewBase(context, width, height) {
      context.clearRect(0, 0, width, height);
      context.fillStyle = '#f8f9fa';
      context.fillRect(0, 0, width, height);
      const overviewRows = !this.simplified && this.overviewData
        && Array.isArray(this.overviewData.rows)
        ? this.overviewData.rows.filter((row) => (
          row && !this.isRowCollapsed(row.index)
        )).slice(0, 8)
        : [];
      if (overviewRows.length) {
        const savedViewStart = this.viewStart;
        const savedViewEnd = this.viewEnd;
        this.viewStart = 0;
        this.viewEnd = this.meta.totalColumns;
        try {
          overviewRows.forEach((rowResult, visibleRowIndex) => {
            const rowIndex = rowResult.index;
            const yTop = 5 + visibleRowIndex
              * Math.max(6, (height - 10) / Math.max(1, overviewRows.length));
            const yBottom = yTop
              + Math.max(4, (height - 14) / Math.max(1, overviewRows.length) - 2);
            this.drawOverviewRowBackground(context, rowIndex, yTop, yBottom, width);
            this.drawSegments(
              context,
              rowResult,
              rowIndex,
              yTop,
              yBottom,
              width,
              this.rowWaveColor(rowIndex),
              yBottom - yTop < 16
            );
          });
        } finally {
          this.viewStart = savedViewStart;
          this.viewEnd = savedViewEnd;
        }
      }
      const rows = this.simplified
        ? this.simplified.model.rows.filter((row) => this.rowHeight(row.index) && !this.isRowCollapsed(row.index)).slice(0, 8)
        : [];
      rows.forEach((row, visibleRowIndex) => {
        const rowIndex = row.index;
        const yTop = 5 + visibleRowIndex * Math.max(6, (height - 10) / Math.max(1, rows.length));
        const yBottom = yTop + Math.max(4, (height - 14) / Math.max(1, rows.length) - 2);
        const color = this.rowWaveColor(rowIndex);
        this.drawOverviewRowBackground(context, rowIndex, yTop, yBottom, width);
        context.strokeStyle = color;
        context.lineWidth = 1;
        const multiWave = this.meta.rows[rowIndex] && this.meta.rows[rowIndex].multiWave;
        if (multiWave && Array.isArray(multiWave.sources)) {
          const range = this.overviewData?.rows.find(row => row.index === rowIndex)?.data.range
            || this.analogDisplayRange(rowIndex, this.meta.rows[rowIndex].range);
          let highlighted = this.highlightedMultiWaveSource(rowIndex);
          const layered = this.visibleMultiWaveEntries(rowIndex, multiWave.sources).map(
            (source, layerIndex) => ({ source, layerIndex })
          ).reverse();
          if (highlighted) {
            const highlightedIndex = layered.findIndex(
              (item) => String(item.source.name || '') === highlighted
            );
            if (highlightedIndex >= 0) layered.push(layered.splice(highlightedIndex, 1)[0]);
            else highlighted = '';
          }
          layered.forEach((item) => {
            const source = item.source;
            const sourceRow = this.simplified.model.rows[source.rowIndex];
            if (!sourceRow) return;
            const isHighlighted = highlighted && String(source.name || '') === highlighted;
            context.save();
            if (highlighted && !isHighlighted) context.globalAlpha = 0.35;
            context.strokeStyle = source.rowIndex >= 0
              ? this.rowWaveColor(source.rowIndex)
              : COLORS[item.layerIndex % COLORS.length];
            context.lineWidth = isHighlighted ? 2.25 : 1;
            context.beginPath();
            let started = false;
            sourceRow.values.forEach((value, pointIndex) => {
              const number = finiteScopeNumber(value);
              if (number == null) {
                started = false;
                return;
              }
              const column = this.simplified.model.columns[pointIndex];
              const x = column / Math.max(1, this.meta.totalColumns) * width;
              const y = yBottom - clamp(
                this.analogRangeFraction(number * source.scale, range),
                0,
                1
              ) * (yBottom - yTop);
              if (!started) context.moveTo(x, y);
              else context.lineTo(x, y);
              started = true;
            });
            context.stroke();
            context.restore();
          });
        } else if (row.mode === 'digital') {
          let previousY = null;
          row.values.forEach((value, pointIndex) => {
            const column = this.simplified.model.columns[pointIndex];
            const nextColumn = pointIndex + 1 < this.simplified.model.columns.length
              ? this.simplified.model.columns[pointIndex + 1]
              : this.meta.totalColumns;
            const x1 = column / Math.max(1, this.meta.totalColumns) * width;
            const x2 = nextColumn / Math.max(1, this.meta.totalColumns) * width;
            const symbol = row.symbols && /^[pPnN]$/.test(row.symbols[pointIndex] || '')
              ? row.symbols[pointIndex]
              : '';
            if (symbol) {
              const positive = symbol.toLowerCase() === 'p';
              const firstY = positive ? yTop : yBottom;
              const secondY = positive ? yBottom : yTop;
              const middleX = (x1 + x2) / 2;
              context.beginPath();
              if (previousY != null && Math.abs(previousY - firstY) > 0.25) {
                context.moveTo(x1, previousY);
                context.lineTo(x1, firstY);
              } else if (previousY == null) {
                context.moveTo(x1, secondY);
                context.lineTo(x1, firstY);
              }
              context.moveTo(x1, firstY);
              context.lineTo(middleX, firstY);
              context.lineTo(middleX, secondY);
              context.lineTo(x2, secondY);
              context.stroke();
              if (row.gaps && row.gaps[pointIndex]) {
                this.drawWaveGap(context, middleX, yTop, yBottom);
              }
              previousY = secondY;
              return;
            }
            const state = String(value == null || value === '' ? 'x' : value).toLowerCase();
            if (state === 'x') {
              previousY = this.drawUnknownDigitalSegment(
                context,
                x1,
                x2,
                yTop,
                yBottom,
                1,
                true,
                width
              );
              return;
            }
            const y = state === '1'
              ? yTop
              : (state === '0' ? yBottom : (yTop + yBottom) / 2);
            context.strokeStyle = state === 'z' ? '#6f7680' : color;
            context.setLineDash(state === 'z' ? [3, 2] : []);
            context.beginPath();
            if (previousY != null && Math.abs(previousY - y) > 0.25) {
              context.moveTo(x1, previousY);
              context.lineTo(x1, y);
            }
            context.moveTo(x1, y);
            context.lineTo(x2, y);
            context.stroke();
            context.setLineDash([]);
            previousY = y;
          });
        } else if (row.mode === 'analog') {
          this.drawSimplifiedAnalog(context, row, yTop, yBottom, width, color, 0, row.values.length - 1, true);
        } else {
          simplifiedBusSegments(
            row,
            this.simplified.model.columns,
            this.simplified.model.rangeEnd,
            this.busFormats[rowIndex],
            this.meta.totalColumns / (width * (context.getTransform().a || 1))
          ).forEach((segment) => {
            const x1 = segment.start / Math.max(1, this.meta.totalColumns) * width;
            const x2 = segment.end / Math.max(1, this.meta.totalColumns) * width;
            if (segment.unknown) {
              if (segment.mixed) {
                context.fillStyle = color;
                context.fillRect(x1, yTop, Math.max(1, x2 - x1), Math.max(1, yBottom - yTop));
              }
              this.drawUnknownDigitalSegment(
                context,
                x1,
                x2,
                yTop,
                yBottom,
                1,
                true,
                width
              );
              return;
            }
            context.fillStyle = segment.dense ? color : 'rgba(0, 151, 167, 0.12)';
            context.fillRect(x1, yTop, Math.max(1, x2 - x1), Math.max(1, yBottom - yTop));
            context.strokeStyle = color;
            context.strokeRect(x1, yTop, Math.max(1, x2 - x1), Math.max(1, yBottom - yTop));
          });
        }
      });
    }

    overviewWindowBounds(width) {
      const total = Math.max(1, this.meta.totalColumns);
      const span = Math.min(this.viewEnd - this.viewStart, total);
      const center = (this.viewStart + span / 2) / total * width;
      const extent = span / total * width;
      const size = Math.min(width, Math.max(20, extent));
      return { left: clamp(center - size / 2, 0, width - size), size, center, extent };
    }

    drawOverview() {
      if (!this.meta || !this.overviewCanvas.clientWidth) return;
      this.overviewPositionPending = false;
      const resized = this.resizeCanvas(this.overviewCanvas, this.plotViewport.clientWidth, OVERVIEW_HEIGHT);
      const { context, width, height } = resized;
      const collapsed = Array.from(this.collapsedRows).join(',');
      let cache = this.overviewBaseCache;
      if (!cache || cache.data !== this.overviewData || cache.simplified !== this.simplified
          || cache.collapsed !== collapsed || cache.hover !== this.multiWaveLegendHover
          || cache.width !== this.overviewCanvas.width || cache.height !== this.overviewCanvas.height) {
        this.drawOverviewBase(context, width, height);
        const canvas = cache && cache.canvas || document.createElement('canvas');
        canvas.width = this.overviewCanvas.width;
        canvas.height = this.overviewCanvas.height;
        canvas.getContext('2d').drawImage(this.overviewCanvas, 0, 0);
        cache = this.overviewBaseCache = {
          canvas, width: canvas.width, height: canvas.height,
          data: this.overviewData, simplified: this.simplified, collapsed, hover: this.multiWaveLegendHover
        };
      } else {
        this.restoreCanvasBase(context, cache.canvas);
      }
      const { left, size, center, extent } = this.overviewWindowBounds(width);
      context.fillStyle = 'rgba(31, 104, 213, 0.1)';
      context.fillRect(left, 0, size, height);
      context.strokeStyle = '#1f68d5';
      context.lineWidth = 1.5;
      context.strokeRect(left + 0.5, 0.5, size - 1, height - 1);
      if (extent < size) {
        // Keep the actual interval visible inside the enlarged grab target.
        const mark = Math.min(width, Math.max(1.5, extent));
        context.fillStyle = 'rgba(31, 104, 213, 0.52)';
        context.fillRect(clamp(center - mark / 2, 0, width - mark), 0, mark, height);
      }
      this.drawOverviewCursors(context, width, height);
    }

    fitRange(start, end) {
      this.finishOverviewDrag();
      if (!this.zoomPreview && start === this.viewStart && end === this.viewEnd
          && (this.pendingFit || this.windowData?.sequence === this.windowRequestSequence)) return;
      this.pauseBackgroundWindowWork(160);
      this.viewStart = start;
      this.viewEnd = end;
      this.updateWindowStatus();
      this.scheduleWindowRequest.cancel();
      // A discrete jump needs the new samples, not a stretched overview.
      // Keep the previous plot and axis together until the visible rows arrive.
      const target = { start, end };
      this.pendingFit = target;
      this.viewportPaintDeferred = true;
      queueMicrotask(async () => {
        if (this.destroyed || this.pendingFit !== target) return;
        try {
          if (this.viewStart === start && this.viewEnd === end) await this.requestWindow();
        } catch (error) {
          if (this.pendingFit === target && !this.destroyed) this.setStatus(error.message, true);
        } finally {
          if (this.pendingFit === target) {
            this.pendingFit = null;
            // A cancelled initial batch leaves the previous data in place.
            // The replacement request will repaint when its rows are ready.
            if (this.viewStart === start && this.viewEnd === end
                && this.windowData?.sequence === this.windowRequestSequence) this.draw();
          }
        }
      });
    }

    fit() {
      this.fitRange(0, this.meta.totalColumns);
    }

    fitToCursors() {
      if (!this.meta || this.cursorA == null || this.cursorB == null) {
        this.setStatus('请先设置 A、B 两个游标', true);
        return;
      }
      const total = Math.max(1, this.meta.totalColumns);
      const left = clamp(Math.min(this.cursorA, this.cursorB), 0, total);
      const right = clamp(Math.max(this.cursorA, this.cursorB), 0, total);
      const minimumSpan = Math.min(1, total);
      let start = left;
      let end = right;
      if (end - start < minimumSpan) {
        const center = (left + right) / 2;
        start = clamp(center - minimumSpan / 2, 0, Math.max(0, total - minimumSpan));
        end = start + minimumSpan;
      }
      this.fitRange(start, end);
      this.setStatus(
        '已适应游标区域：A ' + this.formatTime(this.cursorA)
        + '，B ' + this.formatTime(this.cursorB)
      );
    }

    fitToSelection() {
      const selection = this.columnSelection;
      const start = Number(selection && selection.start);
      const end = Number(selection && selection.end);
      if (!this.meta || !Number.isFinite(start) || !Number.isFinite(end)
          || end - start <= 1) {
        this.showTransientStatus('请选中一段波形', true, 1000);
        return false;
      }
      const total = Math.max(1, this.meta.totalColumns);
      const nextStart = clamp(start, 0, total);
      const nextEnd = clamp(end, nextStart, total);
      if (nextEnd - nextStart <= 1) {
        this.showTransientStatus('请选中一段波形', true, 1000);
        return false;
      }
      this.fitRange(nextStart, nextEnd);
      this.setStatus(
        '已适应选区：第 ' + (Math.floor(nextStart) + 1)
        + '-' + Math.ceil(nextEnd) + ' 列'
      );
      return true;
    }

    selectionZoomAnchor() {
      const selection = this.columnSelection;
      if (!selection || !Number.isFinite(Number(selection.start))) return null;
      const cursorColumn = this.selectionCursorColumn();
      if (cursorColumn != null) return cursorColumn;
      const firstColumn = clamp(
        Math.floor(Number(selection.start)),
        0,
        Math.max(0, this.meta.totalColumns - 1)
      );
      return Math.min(this.meta.totalColumns, firstColumn + 0.5);
    }

    rememberZoomWindow() {
      const data = this.windowData;
      if (!data?.rows || !this.windowDataCoversRange(this.viewStart, this.viewEnd)) return;
      const { start, end } = this.visibleRows();
      const previous = this.zoomFallback;
      if (previous && previous.rowStart === start && previous.rows.length === end - start
          && this.windowDataCoversRange(data.start, data.end, previous)) return;
      // Keep just one screen of row references for a quick reversal. Count
      // overlaid series separately and skip exceptionally large windows.
      let pixels = 0;
      for (let i = start; i < end; i++) {
        const row = data.rows[i - data.rowStart];
        if (!row) return;
        pixels += data.width * (row.data?.series?.length || 1);
        if (pixels > 196608) return;
      }
      this.zoomFallback = {
        start: data.start, end: data.end, width: data.width, viewportKey: data.viewportKey,
        rowStart: start, rows: data.rows.slice(start - data.rowStart, end - data.rowStart)
      };
    }

    zoomFallbackForView() {
      const data = this.zoomFallback;
      if (!data || data.targetStart !== this.viewStart || data.targetEnd !== this.viewEnd
          || !this.windowDataCoversRange(this.viewStart, this.viewEnd, data)
          || data.end - data.start > 15 * (this.viewEnd - this.viewStart)) return null;
      const { start, end } = this.visibleRows();
      if (data.rowStart > start || data.rowStart + data.rows.length < end) return null;
      const config = this.windowRequestConfig();
      config.start = data.start;
      config.end = data.end;
      config.width = data.width;
      if (this.windowRequestKey(config) !== data.viewportKey) {
        this.zoomFallback = null;
        return null;
      }
      return data;
    }

    zoom(factor, anchorColumn) {
      this.finishOverviewDrag();
      const span = this.viewEnd - this.viewStart;
      const minimum = Math.min(1, this.meta.totalColumns);
      const nextSpan = clamp(span * factor, minimum, this.meta.totalColumns);
      const activeCursorColumn = this.activeCursorColumn();
      const cursorAnchor = activeCursorColumn == null ? NaN : Number(activeCursorColumn);
      const rawSelectedAnchor = this.selectionZoomAnchor();
      const selectedAnchor = rawSelectedAnchor == null ? NaN : Number(rawSelectedAnchor);
      const explicitAnchor = anchorColumn == null ? NaN : Number(anchorColumn);
      const viewCenter = (this.viewStart + this.viewEnd) / 2;
      const cursorSelected = Boolean(this.activeCursor) && Number.isFinite(cursorAnchor);
      const positionSelected = !cursorSelected && Number.isFinite(selectedAnchor);
      const anchor = cursorSelected
        ? cursorAnchor
        : (positionSelected
          ? selectedAnchor
          : (Number.isFinite(explicitAnchor) ? explicitAnchor : viewCenter));
      const ratio = cursorSelected || positionSelected
        ? 0.5
        : (span > 0 ? clamp((anchor - this.viewStart) / span, 0, 1) : 0.5);
      let start = anchor - nextSpan * ratio;
      start = clamp(start, 0, Math.max(0, this.meta.totalColumns - nextSpan));
      // Extra wheel ticks at either limit must not postpone background rows.
      if (start === this.viewStart && start + nextSpan === this.viewEnd) return;
      this.pauseBackgroundWindowWork(180);
      if (factor < 1) this.rememberZoomWindow();
      if (this.zoomFallback) this.releaseZoomFallback();
      this.viewStart = start;
      this.viewEnd = start + nextSpan;
      this.updateWindowStatus();
      // The trailing full-resolution request resets zoomPreview before
      // it returns. Keep a fallback valid only for this exact zoom-out.
      if (this.zoomFallback) {
        this.zoomFallback.targetStart = factor > 1 ? this.viewStart : null;
        this.zoomFallback.targetEnd = this.viewEnd;
      }
      this.log('scope-view', {
        phase: 'zoom',
        anchor,
        anchorSource: cursorSelected
          ? 'cursor'
          : (positionSelected ? 'selection' : (Number.isFinite(explicitAnchor) ? 'pointer' : 'center')),
        factor,
        start: this.viewStart,
        end: this.viewEnd
      });
      this.zoomAnchorRatio = ratio;
      this.scheduleMovingWindow(factor > 1 ? 'out' : 'in');
      this.draw();
    }

    needsMovingWindow(zoomOut) {
      // A continuous wheel gesture can postpone the trailing request indefinitely.
      // Refill before the viewport passes the prefetched rows' time bounds.
      const span = this.viewEnd - this.viewStart;
      if (zoomOut) {
        // The headroom grows with density and the last refill's latency.
        const { start, end } = this.zoomOutRange(1);
        return !this.windowDataCoversRange(start, end);
      }
      const margin = span * 0.65;
      return !this.windowDataCoversRange(Math.max(0, this.viewStart - margin),
          Math.min(this.meta.totalColumns, this.viewEnd + margin))
          || this.windowData.end - this.windowData.start > span * 5;
    }

    // Restrict the 1x preview to dense analog plots on high-DPI displays.
    // The settled plot uses full resolution, even on a reversed zoom.
    shouldCompactZoom() {
      const dpr = Math.min(2, global.devicePixelRatio || 1);
      if (!preferCompactZoom || dpr < 1.5 || !this.windowData) return false;
      const { clientWidth, clientHeight, scrollTop } = this.plotViewport;
      if (clientWidth * clientHeight * dpr * dpr < LARGE_PLOT_PIXELS
          || this.viewEnd - this.viewStart < clientWidth * DENSE_ZOOM_CYCLES_PER_PIXEL) return false;
      const bottom = scrollTop + clientHeight;
      for (let i = this.rowIndexAtOffset(scrollTop); i < this.meta.rows.length && this.rowTop(i) < bottom; i++) {
        if (this.windowData.rows[i]?.mode === 'analog' && this.rowHeight(i) > 0 && !this.isRowCollapsed(i)) {
          return true;
        }
      }
      return false;
    }

    scheduleMovingWindow(zoomPreview = '') {
      this.zoomPreview = zoomPreview;
      this.compactZoom = !!zoomPreview && this.shouldCompactZoom();
      if (zoomPreview !== 'out') this.slowZoomOut = false;
      if (this.needsMovingWindow(zoomPreview === 'out')) this.scheduleInteractiveWindow();
      // A held overview thumb can pause for many frames. Refill at the
      // prefetch boundary above, but defer the full refresh until release.
      if (this.overviewDrag) {
        this.scheduleWindowRequest.cancel();
        return;
      }
      // Slow frame delivery can separate ticks of one gesture by more than
      // 68 ms. Hold off the full refresh, not the interactive previews.
      const now = performance.now();
      const interval = now - this.lastMotionAt;
      this.lastMotionAt = now;
      this.motionDelay = interval < 160
        ? clamp(Math.max(interval * 1.6, this.motionDelay * 0.9), 68, 150)
        : 68;
      // On Windows WebKit a single frame can outlast the initial 68 ms
      // delay. Avoid switching backing sizes between adjacent wheel ticks.
      this.scheduleWindowRequest(this.compactZoom && windowsWebKit ? 150 : this.motionDelay);
    }

    pan(deltaColumns) {
      this.finishOverviewDrag();
      const span = this.viewEnd - this.viewStart;
      const start = clamp(
        this.viewStart + deltaColumns,
        0,
        Math.max(0, this.meta.totalColumns - span)
      );
      if (start === this.viewStart) return;
      this.viewStart = start;
      this.viewEnd = start + span;
      this.updateWindowStatus();
      if (!this.panBufferForView()) {
        this.pauseBackgroundWindowWork(140);
        this.scheduleMovingWindow();
      }
      this.draw();
    }

    wheelMotion(event, width, height) {
      // Read the unit first: some browsers choose their delta units on access.
      const mode = event.deltaMode;
      const dx = event.deltaX || 0, dy = event.deltaY || 0;
      const nativeX = Math.abs(dx) > Math.abs(dy);
      const horizontal = !event.ctrlKey && !event.metaKey && (event.shiftKey || nativeX);
      const page = horizontal ? width : height;
      const unit = mode === 1 ? 16 : (mode === 2 ? Math.max(1, page) : 1);
      return { horizontal, pixels: (horizontal && nativeX ? dx : dy) * unit };
    }

    onPlotWheel(event) {
      event.preventDefault();
      if (!this.meta?.totalColumns) return;
      const width = Math.max(1, this.plotCanvas.clientWidth);
      const { horizontal, pixels } = this.wheelMotion(event, width, this.plotViewport.clientHeight);
      if (!pixels) return;
      if (event.ctrlKey || event.metaKey) {
        const rect = this.plotCanvas.getBoundingClientRect();
        const anchor = this.columnForX(event.clientX - rect.left, rect.width);
        this.zoom(pixels < 0 ? 0.8 : 1.25, anchor);
      } else if (horizontal) {
        this.pan(pixels / width * (this.viewEnd - this.viewStart));
      } else this.scrollPlotVertically(pixels);
    }

    scrollViewportBy(viewport, pixels, motion) {
      // Browsers round scrollTop differently. Carry only the part not applied,
      // and discard it after a jump or at a boundary.
      const top = viewport.scrollTop;
      const carry = motion.lastScrollTop === top ? motion.scrollRemainder : 0;
      const limit = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
      const target = clamp(top + pixels + carry, 0, limit);
      viewport.scrollTop = target;
      motion.lastScrollTop = viewport.scrollTop;
      motion.scrollRemainder = target - motion.lastScrollTop;
      return motion.lastScrollTop !== top;
    }

    scrollPlotVertically(pixels) {
      if (!this.plotViewport || !this.scrollViewportBy(this.plotViewport, pixels * 0.5, this)) return;
      this.syncVerticalScrollPosition();
      this.scheduleVerticalScrollSync();
    }

    columnIndexForX(x, width) {
      return clamp(
        Math.floor(this.columnForX(x, width)),
        0,
        Math.max(0, this.meta.totalColumns - 1)
      );
    }

    updateColumnSelection(rowIndex, anchorColumn, currentColumn, cursorColumn) {
      const start = Math.min(anchorColumn, currentColumn);
      const end = Math.max(anchorColumn, currentColumn) + 1;
      const value = end - start === 1 ? (Number.isFinite(cursorColumn) ? cursorColumn : start + 0.5) : null;
      const previous = this.columnSelection;
      if (this.drag?.kind === 'columns' && previous?.rowIndex === rowIndex
          && previous.start === start && previous.end === end && previous.cursorColumn === value) return false;
      this.columnSelection = { rowIndex, start, end, cursorColumn: value };
      this.cursorC = this.currentMeasurementColumn();
      this.updateColumnBackgroundAvailability();
      this.updateCursorJumpAvailability();
      this.scheduleMeasurementUpdate();
      // A range reads its left edge. Extending only the right edge changes
      // the rectangle, not the readout (except when leaving a single point).
      if (this.drag?.kind !== 'columns' || previous?.start !== start || previous.cursorColumn !== value) {
        this.scheduleCursorReadout();
      }
      return true;
    }

    onPlotPointerDown(event) {
      if (event.isPrimary === false || this.drag || !this.meta.rows.length
          || (event.button !== 0 && event.button !== 1)) return;
      const beforeTouch = event.pointerType === 'touch' ? {
        row: this.activeCursorRow, selection: this.columnSelection, point: this.selectedPoint,
        connection: this.selectedConnectionId, cursor: this.activeCursor,
        a: this.cursorA, b: this.cursorB, c: this.cursorC
      } : null;
      this.plotCanvas.focus({ preventScroll: true });
      if (this.pointLabels.pointerDown(event)) { event.preventDefault(); return; }
      const rect = this.plotCanvas.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      const column = this.columnForX(x, rect.width);
      const absoluteY = y + this.plotViewport.scrollTop;
      const rowIndex = clamp(
        this.rowIndexAtOffset(absoluteY),
        0,
        this.meta.rows.length - 1
      );
      event.preventDefault();
      if (event.button === 1 || event.shiftKey) {
        this.pauseBackgroundWindowWork(200);
        this.drag = {
          kind: 'pan',
          pointerId: event.pointerId,
          lastX: event.clientX,
          previewBuffer: this.buildPlotPanBuffer()
        };
        this.plotCanvas.classList.add('dragging-pan');
        if (event.pointerId != null) {
          this.plotCanvas.setPointerCapture(event.pointerId);
        } else {
          this.drag.mouseEvents = new AbortController();
          const options = { capture: true, signal: this.drag.mouseEvents.signal };
          global.addEventListener('mousemove', move => this.onPlotPointerMove(move), options);
          global.addEventListener('mouseup', up => {
            if (up.button === 1) this.onPlotPointerUp(up);
          }, options);
        }
        return;
      }
      if (this.connectionMode) {
        this.handleConnectionPoint(this.connectionPointForPosition(x, y, rect.width));
        return;
      }
      const hitCursor = this.cursorAtPoint(x, y, rect.width);
      if (hitCursor && hitCursor.name !== 'C') {
        const wasActive = this.activeCursor === hitCursor.name;
        const cursorRowIndex = hitCursor.inView ? rowIndex : this.activeCursorRow;
        if (!wasActive) this.setActiveCursor(hitCursor.name);
        if (hitCursor.inView) this.setActiveCursorRow(cursorRowIndex);
        this.drag = {
          kind: 'cursor',
          beforeTouch,
          pointerId: event.pointerId,
          startX: event.clientX,
          canvasRect: { left: rect.left, top: rect.top, width: rect.width },
          rowIndex: cursorRowIndex,
          column: hitCursor.column,
          cursorName: hitCursor.name,
          hitPart: hitCursor.hitPart,
          grabOffset: hitCursor.inView && hitCursor.hitPart === 'marker' ? x - hitCursor.x : 0,
          wasActive,
          pinned: !hitCursor.inView,
          moved: false
        };
        this.plotCanvas.classList.remove('cursor-hover');
        this.plotCanvas.classList.add('dragging-cursor');
        this.plotCanvas.setPointerCapture(event.pointerId);
        return;
      }
      if (hitCursor?.name === 'C') {
        const selection = this.columnSelection;
        this.selectedPoint = null;
        this.updatePointEditor();
        this.setActiveCursorRow(selection.rowIndex);
        this.drag = {
          kind: 'selection-cursor',
          beforeTouch,
          pointerId: event.pointerId,
          startX: event.clientX,
          grabOffset: x - hitCursor.x,
          canvasRect: { left: rect.left, top: rect.top, width: rect.width },
          rowIndex: selection.rowIndex,
          moved: false
        };
        this.plotCanvas.classList.remove('cursor-hover');
        this.plotCanvas.classList.add('dragging-cursor');
        this.plotCanvas.setPointerCapture(event.pointerId);
        return;
      }
      if (this.isRowCollapsed(rowIndex)) {
        this.setStatus('该信号行已收起，请点击左侧 + 按钮恢复');
        return;
      }
      const hitConnection = this.connectionAtPoint(x, y, rect.width);
      if (hitConnection) {
        this.selectedConnectionId = hitConnection.id;
        this.columnSelection = null;
        this.selectedPoint = null;
        this.updatePointEditor();
        this.updateCursorControls();
        this.updateMeasurements();
        void this.updateCursorReadout();
        this.draw({ overlayOnly: true });
        this.setStatus('已选择连接线：' + hitConnection.label + '，按 Del 删除');
        this.log('scope-connection', {
          phase: 'select',
          id: hitConnection.id,
          label: hitConnection.label
        });
        return;
      }
      if (this.selectedConnectionId) this.selectedConnectionId = '';
      const clickCursor = this.activeCursor;
      const columnIndex = this.columnIndexForX(x, rect.width);
      this.setActiveCursorRow(rowIndex);
      if (!clickCursor) {
        this.updateColumnSelection(rowIndex, columnIndex, columnIndex, this.cursorColumnForRow(column, rowIndex));
      }
      this.selectedPoint = null;
      this.updatePointEditor();
      const rowHeight = this.rowHeight(rowIndex);
      const rowLocalY = absoluteY - this.rowTop(rowIndex);
      const selectPoint = this.simplified && !this.isMultiWaveRow(rowIndex)
        && (!this.showOriginal || rowLocalY >= rowHeight / 2)
        ? { rowIndex, column: this.columnSelection?.cursorColumn ?? column }
        : null;
      this.drag = {
        kind: 'columns',
        beforeTouch,
        pointerId: event.pointerId,
        startX: event.clientX,
        canvasRect: { left: rect.left, top: rect.top, width: rect.width },
        rowIndex,
        anchorColumn: columnIndex,
        clickCursor,
        moved: false,
        selectPoint
      };
      this.draw({ overlayOnly: true });
      this.plotCanvas.setPointerCapture(event.pointerId);
    }

    onPlotPointerMove(event) {
      if (this.pointLabels.move(event)) return;
      if (this.drag && this.drag.kind === 'pan') {
        if (this.drag.pointerId !== event.pointerId) return;
        event.preventDefault();
        const delta = this.drag.lastX - event.clientX;
        this.drag.lastX = event.clientX;
        const width = Math.max(1, this.plotCanvas.clientWidth);
        this.pan(delta / width * (this.viewEnd - this.viewStart));
        return;
      }
      const rect = this.drag && this.drag.canvasRect
        ? this.drag.canvasRect
        : this.plotCanvas.getBoundingClientRect();
      const x = event.clientX - rect.left;
      if (!this.drag) {
        const y = event.clientY - rect.top;
        this.plotCanvas.classList.toggle(
          'cursor-hover',
          !this.connectionMode && !!this.cursorAtPoint(x, y, rect.width)
        );
        if (this.connectionMode && this.connectionDraftStart) {
          const next = this.connectionPointForPosition(x, y, rect.width);
          if (!next || this.isRowCollapsed(next.rowIndex)) {
            if (this.connectionHover) {
              this.connectionHover = null;
              this.draw({ overlayOnly: true });
            }
            return;
          }
          if (!this.connectionHover
              || next.column !== this.connectionHover.column
              || next.rowIndex !== this.connectionHover.rowIndex) {
            this.connectionHover = next;
            this.draw({ overlayOnly: true });
          }
        }
        return;
      }
      if (this.drag.pointerId !== event.pointerId) return;
      event.preventDefault();
      if (this.drag.kind === 'cursor') {
        const column = this.columnForX(x - this.drag.grabOffset, rect.width);
        const movement = Math.abs(event.clientX - this.drag.startX);
        if (!this.drag.moved && movement <= 2) return;
        if (movement > 2) this.drag.moved = true;
        this.drag.column = column;
        this.setActiveCursorPosition(
          this.cursorColumnForRow(column, this.drag.rowIndex),
          true
        );
        return;
      }
      if (this.drag.kind === 'selection-cursor') {
        if (!this.drag.moved && Math.abs(event.clientX - this.drag.startX) <= 2) return;
        const column = this.cursorColumnForRow(
          this.columnForX(x - this.drag.grabOffset, rect.width),
          this.drag.rowIndex
        );
        if (Math.abs(event.clientX - this.drag.startX) > 2) this.drag.moved = true;
        this.setSelectionCursorPosition(column, this.drag.rowIndex, true);
        return;
      }
      if (this.drag.kind === 'columns') {
        const columnIndex = this.columnIndexForX(x, rect.width);
        this.drag.moved = this.drag.moved
          || columnIndex !== this.drag.anchorColumn
          || Math.abs(event.clientX - this.drag.startX) > 3;
        if (this.drag.clickCursor && !this.drag.moved) return;
        const changed = this.updateColumnSelection(
          this.drag.rowIndex,
          this.drag.anchorColumn,
          columnIndex,
          this.cursorColumnForRow(this.columnForX(x, rect.width), this.drag.rowIndex)
        );
        if (changed) this.draw({ overlayOnly: true });
        return;
      }
    }

    releasePlotDrag() {
      const drag = this.drag;
      this.drag = null;
      if (drag.mouseEvents) drag.mouseEvents.abort();
      else {
        try { this.plotCanvas.releasePointerCapture(drag.pointerId); } catch (_error) {}
      }
      this.plotCanvas.classList.remove('dragging-pan', 'dragging-cursor', 'cursor-hover');
      return drag;
    }

    onPlotPointerUp(event) {
      if (this.pointLabels.end(event)) return;
      if (!this.drag || this.drag.pointerId !== event.pointerId) return;
      const drag = this.releasePlotDrag();
      if (drag.kind === 'pan') {
        this.pauseBackgroundWindowWork(100);
        this.scheduleWindowRequest();
        this.draw();
        return;
      }
      if (drag.kind === 'cursor') {
        if (drag.moved) {
          void this.snapActiveCursorPosition(drag.column, drag.rowIndex);
        } else if (drag.hitPart === 'marker' && drag.wasActive) {
          this.setActiveCursor('');
        } else if (drag.pinned) {
          this.setActiveCursor(drag.cursorName, true);
        } else {
          void this.updateCursorReadout();
          this.draw();
        }
        return;
      }
      if (drag.kind === 'selection-cursor') {
        void this.updateCursorReadout();
        this.draw({ overlayOnly: true });
        return;
      }
      if (drag.kind !== 'columns') return;
      if (drag.clickCursor && !drag.moved) {
        if (this.activeCursor !== drag.clickCursor) return;
        const { left, width } = drag.canvasRect;
        const column = this.columnForX(event.clientX - left, width);
        this.columnSelection = null;
        this.updateColumnBackgroundAvailability();
        this.setActiveCursorPosition(this.cursorColumnForRow(column, drag.rowIndex), true);
        this.setStatus(drag.clickCursor + ' 游标正在移动到点击位置');
        void this.snapActiveCursorPosition(column, drag.rowIndex);
        return;
      }
      const selection = this.columnSelection;
      if (!drag.moved && drag.selectPoint) {
        this.selectNearestPoint(drag.selectPoint.rowIndex, drag.selectPoint.column);
      } else {
        this.selectedPoint = null;
        this.updatePointEditor();
        this.draw();
      }
      if (selection) {
        const row = this.meta.rows[selection.rowIndex];
        const count = selection.end - selection.start;
        this.setStatus(
          '已选择 ' + row.name + ' 的第 '
          + (selection.start + 1)
          + (count > 1 ? ('-' + selection.end) : '')
          + ' 列'
        );
      }
    }

    cancelPlotDrag(event) {
      if (this.pointLabels.cancel(event)) return;
      if (!this.drag || this.drag.pointerId !== event.pointerId) return;
      const drag = this.releasePlotDrag();
      // A vertical touch scroll cancels the tentative plot selection.
      const prev = drag.beforeTouch;
      if (prev) {
        this.cursorA = prev.a;
        this.cursorB = prev.b;
        this.cursorC = prev.c;
        this.activeCursor = prev.cursor;
        this.columnSelection = prev.selection;
        this.selectedPoint = prev.point;
        this.selectedConnectionId = prev.connection;
        this.setActiveCursorRow(prev.row);
        this.updatePointEditor();
        this.updateColumnBackgroundAvailability();
        this.updateCursorJumpAvailability();
      }
      if (drag.kind === 'pan') {
        this.pauseBackgroundWindowWork(100);
        this.scheduleWindowRequest();
      }
      this.draw();
    }

    scheduleInteractiveWindow() {
      if (this.destroyed) return;
      this.interactiveWindowQueued = true;
      if (this.interactiveWindowFrame || this.interactiveWindowInFlight) return;
      this.interactiveWindowFrame = global.requestAnimationFrame(() => {
        this.interactiveWindowFrame = 0;
        void this.flushInteractiveWindow();
      });
    }

    async flushInteractiveWindow() {
      if (this.interactiveWindowInFlight || this.destroyed) return;
      this.interactiveWindowQueued = false;
      // A previous preview may have arrived while this frame was queued.
      if (this.zoomPreview === 'out' && this.windowData && !this.needsMovingWindow(true)) {
        const visible = this.visibleRows();
        if (!this.missingWindowRowRange(this.windowData, visible.start, visible.end, 1)) return;
      }
      this.interactiveWindowInFlight = true;
      try {
        await this.requestWindow(this.zoomPreview);
      } finally {
        this.interactiveWindowInFlight = false;
        if (this.interactiveWindowQueued) {
          // Wheel events were already coalesced while the worker was busy.
          // On a slow zoom-out, spend the next frame drawing, not waiting to fetch.
          if (this.zoomPreview === 'out' && this.slowZoomOut) void this.flushInteractiveWindow();
          else this.scheduleInteractiveWindow();
        }
      }
    }

    updateOverviewDrag(clientX) {
      const drag = this.overviewDrag;
      if (!drag) return false;
      const start = clamp(drag.start + (clientX - drag.startX) * drag.scale, 0, drag.max);
      if (Math.abs(start - this.viewStart) < 1e-9) return false;
      this.pauseBackgroundWindowWork(160);
      drag.moved = true;
      this.viewStart = start;
      this.viewEnd = start + drag.span;
      this.overviewPositionPending = true;
      this.scheduleMovingWindow();
      this.draw();
      return true;
    }

    onOverviewPointerDown(event) {
      if (event.isPrimary === false || this.overviewDrag || !this.meta || event.button !== 0) return;
      event.preventDefault();
      const rect = this.overviewCanvas.getBoundingClientRect();
      const totalColumns = Math.max(1, this.meta.totalColumns);
      const span = Math.min(this.viewEnd - this.viewStart, totalColumns);
      const width = Math.max(1, rect.width);
      const { left, size } = this.overviewWindowBounds(width);
      const x = event.clientX - rect.left;
      const insideWindow = x >= left && x <= left + size;
      this.overviewDrag = {
        pointerId: event.pointerId,
        startX: event.clientX,
        span,
        start: insideWindow ? this.viewStart : x / width * totalColumns - span / 2,
        scale: totalColumns / width,
        max: totalColumns - span,
        // Uploading the CPU-backed wide preview stalls Windows Chromium.
        previewBuffer: !preferWidePaths && this.plotPanBuffer && this.plotPanBuffer.key === this.plotPanBufferKey()
          ? this.plotPanBuffer : null,
        moved: false
      };
      this.overviewCanvas.classList.add('dragging-window');
      try { this.overviewCanvas.setPointerCapture(event.pointerId); } catch (_error) {}
      if (!insideWindow) this.updateOverviewDrag(event.clientX);
      this.setStatus('拖动全局预览框定位波形');
    }

    onOverviewPointerMove(event) {
      if (!this.overviewDrag || this.overviewDrag.pointerId !== event.pointerId) return;
      event.preventDefault();
      this.updateOverviewDrag(event.clientX);
    }

    onOverviewWheel(event) {
      if (!this.meta || !this.meta.totalColumns) return;
      event.preventDefault();
      if (this.overviewDrag || !event.deltaY) return;
      this.zoom(event.deltaY < 0 ? 0.8 : 1.25);
      if (!this.showingWindowRange) this.updateWindowStatus(true);
    }

    finishOverviewDrag(event = this.overviewDrag, canceled = true) {
      if (!this.overviewDrag || this.overviewDrag.pointerId !== event.pointerId) return;
      if (!canceled) this.updateOverviewDrag(event.clientX);
      const { moved, previewBuffer } = this.overviewDrag;
      this.overviewDrag = null;
      try { this.overviewCanvas.releasePointerCapture(event.pointerId); } catch (_error) {}
      this.overviewCanvas.classList.remove('dragging-window');
      if (moved) this.scheduleWindowRequest();
      if (moved && previewBuffer) this.draw();
      if (moved && !canceled) {
        if (!previewBuffer && this.windowDataCoversRange(this.viewStart, this.viewEnd)) this.schedulePlotPanBuffer();
        this.updateWindowStatus(true);
      } else this.setStatus('');
    }

    toggleConnectionMode() {
      this.setConnectionMode(!this.connectionMode);
      this.setStatus(this.connectionMode
        ? '连接线模式：依次单击起点和终点，端点吸附到 cycle 边界'
        : '已退出连接线模式；单击连接线可选中，按 Del 删除');
    }

    setConnectionMode(enabled) {
      const next = !!enabled;
      this.connectionMode = next;
      if (this.connectionMode) {
        this.pointLabels.setMode(false); this.pointLabels.selectedId = '';
        this.columnSelection = null;
        this.selectedPoint = null;
        this.selectedConnectionId = '';
        this.updatePointEditor();
        this.updateCursorControls();
        this.updateMeasurements();
        void this.updateCursorReadout();
      } else {
        this.connectionDraftStart = null;
        this.connectionHover = null;
      }
      this.connectionButton.classList.toggle('active', this.connectionMode);
      this.connectionButton.setAttribute('aria-pressed', String(this.connectionMode));
      this.connectionButton.textContent = this.connectionMode ? '退出连接线' : '连接线';
      this.plotCanvas.classList.toggle('connection-mode', this.connectionMode);
      this.draw({ overlayOnly: true });
      this.log('scope-connection', {
        phase: 'mode',
        enabled: this.connectionMode
      });
    }

    cancelConnectionDraft() {
      this.connectionDraftStart = null;
      this.connectionHover = null;
      this.draw({ overlayOnly: true });
      this.setStatus('已取消当前连接线起点');
      this.log('scope-connection', { phase: 'draft-cancel' });
    }

    handleConnectionPoint(point) {
      if (!point) return;
      if (this.isRowCollapsed(point.rowIndex)) {
        this.setStatus('收起的信号行不能作为连接线端点，请先展开该行', true);
        return;
      }
      if (!this.connectionDraftStart) {
        this.selectedConnectionId = '';
        this.connectionDraftStart = point;
        this.connectionHover = point;
        this.draw({ overlayOnly: true });
        this.setStatus(
          '连接线起点：第 ' + (point.rowIndex + 1) + ' 行，cycle ' + point.column
          + '；请选择终点'
        );
        this.log('scope-connection', {
          phase: 'start',
          rowIndex: point.rowIndex,
          column: point.column
        });
        return;
      }
      const start = this.connectionDraftStart;
      if (start.column === point.column && start.rowIndex === point.rowIndex) {
        this.setStatus('起点和终点不能完全重合，请重新选择终点', true);
        return;
      }
      const id = 'scope-connection-' + (++this.connectionSequence);
      const connection = {
        id,
        start,
        end: point,
        label: this.connectionCycleLabel(start, point)
      };
      this.pushHistory();
      this.connections.push(connection);
      this.selectedConnectionId = id;
      this.connectionDraftStart = null;
      this.connectionHover = null;
      this.draw({ overlayOnly: true });
      this.setStatus(
        '已添加连接线：' + connection.label
        + '；可继续选择起点，按 Del 删除当前连接线'
      );
      this.log('scope-connection', {
        phase: 'create',
        id,
        start,
        end: point,
        cycles: Math.abs(point.column - start.column)
      });
    }

    deleteSelectedConnection() {
      const id = this.selectedConnectionId;
      if (!id) return;
      const index = this.connections.findIndex((connection) => connection.id === id);
      if (index < 0) {
        this.selectedConnectionId = '';
        return;
      }
      this.pushHistory();
      const removed = this.connections.splice(index, 1)[0];
      this.selectedConnectionId = '';
      this.draw({ overlayOnly: true });
      this.setStatus('已删除连接线：' + removed.label);
      this.log('scope-connection', {
        phase: 'delete',
        id: removed.id,
        label: removed.label
      });
    }

    activeCursorColumn() {
      if (this.activeCursor === 'A') return this.cursorA;
      if (this.activeCursor === 'B') return this.cursorB;
      return null;
    }

    lastDisplayColumn() {
      const last = global.VisualWaveDromScopeWorkerCore.lastCursorColumn(this.meta.totalColumns);
      const points = this.simplifiedDisplayActive && this.simplified?.model.columns;
      return points?.length ? Math.max(last, points[points.length - 1]) : last;
    }

    selectionCursorColumn() {
      const selection = this.columnSelection;
      if (!selection || selection.end - selection.start !== 1) return null;
      let column = selection.cursorColumn == null ? NaN : Number(selection.cursorColumn);
      if (!Number.isFinite(column) && this.selectedPoint
          && this.selectedPoint.rowIndex === selection.rowIndex
          && this.simplified
          && this.simplified.model) {
        const pointColumn = Number(
          this.simplified.model.columns[this.selectedPoint.pointIndex]
        );
        if (Number.isFinite(pointColumn)) column = pointColumn;
      }
      if (!Number.isFinite(column)) column = Number(selection.start) + 0.5;
      if (!Number.isFinite(column)) return null;
      return clamp(column, 0, this.lastDisplayColumn());
    }

    setSelectionCursorPosition(column, rowIndex, realtimeReadout, readout) {
      if (this.activeCursor || !this.meta || !this.meta.rows.length) return;
      this.cancelCursorLookup();
      const index = clamp(
        Math.floor(Number(rowIndex) || 0),
        0,
        this.meta.rows.length - 1
      );
      const value = this.cursorColumnForRow(column, index);
      if (realtimeReadout && this.drag?.kind === 'selection-cursor'
          && this.columnSelection?.rowIndex === index && this.columnSelection.cursorColumn === value
          && !this.selectedPoint) return;
      const start = clamp(
        Math.floor(value),
        0,
        Math.max(0, this.meta.totalColumns - 1)
      );
      this.columnSelection = {
        rowIndex: index,
        start,
        end: Math.min(this.meta.totalColumns, start + 1),
        cursorColumn: value
      };
      this.cursorC = value;
      if (this.selectedPoint) {
        this.selectedPoint = null;
        this.updatePointEditor();
      }
      this.updateColumnBackgroundAvailability();
      this.updateCursorJumpAvailability();
      this.scheduleMeasurementUpdate();
      this.positionReadout(realtimeReadout, readout);
      this.draw({ overlayOnly: true });
    }

    layoutCursorTabs(cursors, left, right, tabWidth = 20) {
      // Only separate the handles. Lines and drag offsets use the exact cycle.
      cursors.sort((a, b) => a.x - b.x);
      const inset = Math.min(tabWidth / 2, Math.max(0, right - left) / 2);
      const gap = Math.min(tabWidth + 2, Math.max(0, right - left - tabWidth) / Math.max(1, cursors.length - 1));
      let next = left + inset;
      cursors.forEach((cursor, index) => {
        const limit = right - inset - (cursors.length - index - 1) * gap;
        cursor.marker = Math.max(next, Math.min(limit, cursor.x));
        next = cursor.marker + gap;
      });
      return cursors;
    }

    cursorRenderStates(width) {
      const cursors = [
        { name: 'A', column: this.cursorA, color: '#1f68d5' },
        { name: 'B', column: this.cursorB, color: '#d93025' }
      ];
      const column = !this.activeCursor ? this.selectionCursorColumn() : null;
      if (column != null && column >= this.viewStart && column <= this.viewEnd
          && this.meta.rows[this.columnSelection.rowIndex] && !this.isRowCollapsed(this.columnSelection.rowIndex)) {
        cursors.push({ name: 'C', column, color: '#2f73bf' });
      }
      const visible = cursors.filter(cursor => Number.isFinite(cursor.column));
      for (const cursor of visible) {
        cursor.inView = cursor.column >= this.viewStart && cursor.column <= this.viewEnd;
        cursor.x = this.xForColumn(cursor.column, width);
      }
      return this.layoutCursorTabs(visible, 0, width);
    }

    cursorAtPoint(x, y, width) {
      const cursors = this.cursorRenderStates(width);
      if (y >= 0 && y <= 21) {
        const marker = cursors.find(cursor => Math.abs(cursor.marker - x) <= 11);
        if (marker) return { ...marker, hitPart: 'marker' };
      }
      let nearest = null;
      for (const cursor of cursors) {
        if (!cursor.inView || cursor.name === 'C') continue;
        const distance = Math.abs(cursor.x - x);
        if (distance > CURSOR_HIT_RADIUS) continue;
        if (!nearest || distance < nearest.distance
            || (distance === nearest.distance && nearest.name === this.activeCursor)) {
          nearest = { ...cursor, distance, hitPart: 'line' };
        }
      }
      return nearest;
    }

    toggleActiveCursor(name) {
      const requested = name === 'B' ? 'B' : 'A';
      this.setActiveCursor(this.activeCursor === requested ? '' : requested);
    }

    cursorLocation(name) {
      const column = name === 'A' ? this.cursorA : name === 'B' ? this.cursorB
        : this.currentMeasurementColumn() ?? this.cursorC;
      return column == null || !Number.isFinite(Number(column)) ? null : Number(column);
    }

    locateCursor(name) {
      const column = this.cursorLocation(name);
      if (column == null || !this.meta || !this.meta.rows.length) {
        this.setStatus(name + ' 游标尚未设置', true);
        return;
      }
      const changed = this.centerViewOnColumn(column);
      this.draw(changed ? undefined : { overlayOnly: true });
      this.setStatus('已跳转到游标 ' + name + '：' + column + ' cycle');
    }

    selectCursorC() {
      if (!this.meta || !this.meta.rows.length) return;
      const column = this.cursorLocation('C') ?? this.activeCursorColumn() ?? this.viewStart;
      this.pointLabels.setMode(false);
      this.pointLabels.selectedId = '';
      this.setConnectionMode(false);
      this.selectedConnectionId = '';
      this.setActiveCursor('');
      this.setSelectionCursorPosition(column, this.activeCursorRow, true);
      this.setStatus('当前工作游标：C');
    }

    setActiveCursor(name, centerView) {
      const next = name === 'A' || name === 'B' ? name : '';
      if (next) {
        this.pointLabels.setMode(false); this.pointLabels.selectedId = '';
        this.setConnectionMode(false); this.selectedConnectionId = '';
      }
      this.cursorNavigationSequence += 1;
      this.activeCursor = next;
      this.updateCursorControls();
      this.updateMeasurements();
      void this.updateCursorReadout();
      const column = next === 'A' ? this.cursorA : (next === 'B' ? this.cursorB : null);
      const viewChanged = !!(next && centerView && this.centerViewOnColumn(column));
      this.draw(viewChanged ? undefined : { overlayOnly: true });
      if (!next) {
        this.setStatus('已取消游标选择；可继续选择波形数据');
        return;
      }
      this.setStatus(centerView && column != null
        ? '当前工作游标：' + next + '，视图已定位到 ' + this.formatTime(column)
        : '当前工作游标：' + next);
    }

    setActiveCursorPosition(column, realtimeReadout, readout) {
      if (!this.activeCursor) return;
      this.cancelCursorLookup();
      const value = clamp(
        Number(column) || 0,
        0,
        this.lastDisplayColumn()
      );
      if (realtimeReadout && this.drag?.kind === 'cursor' && this.activeCursorColumn() === value) return;
      if (this.activeCursor === 'B') this.cursorB = value;
      else this.cursorA = value;
      this.scheduleMeasurementUpdate();
      this.positionReadout(realtimeReadout, readout);
      this.draw({ overlayOnly: true });
    }

    async snapActiveCursorPosition(column, rowIndex) {
      if (!this.activeCursor || !this.meta.rows.length) return;
      const index = clamp(
        Math.floor(Number(rowIndex) || 0),
        0,
        this.meta.rows.length - 1
      );
      const row = this.meta.rows[index];
      const sequence = ++this.cursorNavigationSequence;
      try {
        const result = await this.worker.call('snap', {
          rowIndex: index,
          column,
          mode: this.modes[index] || row.mode,
          analogFormat: this.analogFormats[index]
        });
        if (sequence !== this.cursorNavigationSequence) return;
        this.setActiveCursorPosition(result.column);
        const snapLabel = result.source === 'half-cycle'
          ? '半周期采样点'
          : (result.source === 'cycle' ? '周期采样点' : '变化边沿');
        this.setStatus(
          this.activeCursor + ' 已吸附到 ' + row.name + ' 的' + snapLabel + ' '
          + this.formatTime(result.column)
        );
      } catch (error) {
        if (sequence !== this.cursorNavigationSequence) return;
        this.log('scope-cursor', {
          phase: 'snap-error',
          rowIndex: index,
          column,
          message: error.message || String(error)
        });
        this.setStatus('游标边沿吸附失败：' + (error.message || String(error)), true);
      }
    }

    setActiveCursorRow(rowIndex) {
      const next = clamp(
        Math.floor(Number(rowIndex) || 0),
        0,
        Math.max(0, this.meta.rows.length - 1)
      );
      this.cursorNavigationSequence += 1;
      const previousRow = this.signalRowTargets.get(this.activeCursorRow);
      const nextRow = this.signalRowTargets.get(next);
      this.activeCursorRow = next;
      if (this.columnSelection && this.columnSelection.rowIndex !== next) this.columnSelection = null;
      if (this.selectedPoint && this.selectedPoint.rowIndex !== next) {
        this.selectedPoint = null;
        this.updatePointEditor();
      }
      if (previousRow !== nextRow) {
        previousRow?.classList.remove('active');
        nextRow?.classList.add('active');
      }
      this.updateCursorControls();
      this.scheduleMeasurementUpdate();
      void this.updateCursorReadout();
      this.draw({ overlayOnly: true });
      this.setStatus('游标跳转信号：' + (this.meta.rows[next] ? this.meta.rows[next].name : ''));
    }

    updateCursorControls() {
      if (!this.cursorAButton || !this.cursorBButton) return;
      const activeA = this.activeCursor === 'A';
      const activeB = this.activeCursor === 'B';
      this.cursorAButton.classList.toggle('active', activeA);
      this.cursorBButton.classList.toggle('active', activeB);
      this.cursorAButton.setAttribute('aria-pressed', String(activeA));
      this.cursorBButton.setAttribute('aria-pressed', String(activeB));
      this.updateCursorLocationControls();
      this.updateCursorJumpAvailability();
      const row = this.meta && this.meta.rows[this.activeCursorRow];
      this.cursorSignalEl.textContent = row && this.rowHeight(row.index) ? row.name : '';
      this.cursorSignalEl.title = this.cursorSignalEl.textContent;
      this.updateStyleControls();
      this.updateRowOperationControls();
    }

    updateCursorJumpAvailability() {
      if (!this.cursorPrevButton || !this.cursorNextButton || !this.cursorJumpInput) return;
      const disabled = !this.meta?.rows[this.activeCursorRow] || !this.rowHeight(this.activeCursorRow);
      this.cursorPrevButton.disabled = this.cursorNextButton.disabled = this.cursorJumpInput.disabled = disabled;
    }

    renderCursorLocationText(node, text) {
      if (node.textContent === text) return;
      const index = text.indexOf('.');
      if (index < 0) {
        node.textContent = text;
        return;
      }
      const decimal = node.ownerDocument.createElement('b');
      decimal.className = 'scope-cursor-decimal';
      decimal.textContent = '.';
      node.replaceChildren(text.slice(0, index), decimal, text.slice(index + 1));
    }

    updateCursorLocationControls() {
      if (!this.cursorLocateButtons || !this.meta) return;
      const column = this.currentMeasurementColumn();
      if (column != null) this.cursorC = column;
      const activeC = !this.activeCursor && this.selectionCursorColumn() != null
        && !this.connectionMode && !this.pointLabels.active;
      this.cursorCButton.classList.toggle('active', activeC);
      this.cursorCButton.setAttribute('aria-pressed', String(activeC));
      this.cursorLocateButtons.forEach(button => {
        const name = button.dataset.scopeLocateCursor, position = this.cursorLocation(name);
        const text = position == null ? '未设置' : String(Number(position.toFixed(6))) + ' cycle';
        const value = button.querySelector('span');
        this.renderCursorLocationText(value, text);
        button.disabled = position == null || !this.meta.rows.length;
        const title = '跳转到游标 ' + name + '（Shift+' + name + '）：' + text;
        if (button.title !== title) {
          button.title = title;
          button.setAttribute('aria-label', title);
        }
      });
    }

    updateRowOperationControls() {
      if (!this.addSignalButton || !this.addMultiWaveButton
          || !this.deleteSignalButton) return;
      const rowCount = this.meta && Array.isArray(this.meta.rows) ? this.meta.rows.length : 0;
      const ready = !!this.meta;
      const busy = this.rowOperationInFlight || this.historyRestoreInFlight
        || this.formulaRefreshInFlight;
      this.addSignalButton.disabled = busy || !ready;
      this.addMultiWaveButton.disabled = busy || !ready;
      this.deleteSignalButton.disabled = busy || !ready || rowCount === 0
        || !this.rowHeight(this.activeCursorRow)
        || this.meta.rows[this.activeCursorRow]?.arrayGroup?.index < 0;
      this.deleteSignalButton.title = rowCount
        ? '删除当前选中的波形，可通过撤销恢复'
        : '当前没有可删除的波形';
    }

    formatCursorValue(value) {
      if (value == null || value === '') return 'x';
      if (typeof value === 'number') {
        return Number.isFinite(value) ? String(global.VisualWaveDromScopeWorkerCore.analogReadout(value)) : 'x';
      }
      return String(value);
    }

    readoutReference() {
      const cursorColumn = this.activeCursorColumn();
      if (this.activeCursor && cursorColumn != null) {
        return {
          column: cursorColumn,
          label: this.activeCursor,
          title: this.activeCursor
        };
      }
      const selection = this.columnSelection;
      if (!selection || !Number.isFinite(Number(selection.start))) return null;
      const selectionCursorColumn = this.selectionCursorColumn();
      if (selectionCursorColumn != null) {
        return {
          column: selectionCursorColumn,
          label: 'C',
          title: 'C'
        };
      }
      const column = clamp(
        Math.floor(Number(selection.start)),
        0,
        Math.max(0, this.meta.totalColumns - 1)
      );
      const columnLabel = '第 ' + (column + 1) + ' 列';
      return { column, label: columnLabel, title: columnLabel };
    }

    positionReadout(realtime, readout) {
      if (!realtime) void this.updateCursorReadout();
      else if (readout && readout.column === this.readoutReference()?.column) {
        // Apply the jump's values before the cursor overlay is painted.
        void this.updateCursorReadout(false, { readout }, true);
      } else this.scheduleCursorReadout(true);
    }

    scheduleCursorReadout(preview = false) {
      // Keyboard repeats and side-button jumps can arrive faster than a full
      // readout. Keep refreshing the visible rows until the cursor settles.
      if (preview && this.deferSignalControls) this.cursorPreviewActive = true;
      this.cursorReadoutQueued = true;
      if (this.cursorReadoutFrame || this.cursorReadoutInFlight) return;
      this.cursorReadoutFrame = global.requestAnimationFrame(() => {
        this.cursorReadoutFrame = 0;
        void this.flushCursorReadout();
      });
    }

    async flushCursorReadout() {
      if (this.cursorReadoutInFlight) return;
      this.cursorReadoutQueued = false;
      this.cursorReadoutInFlight = true;
      try {
        const moving = this.cursorPreviewActive
          || (this.drag?.moved && ['cursor', 'selection-cursor', 'columns'].includes(this.drag.kind));
        await this.updateCursorReadout(false, null, moving);
      } finally {
        this.cursorReadoutInFlight = false;
        if (this.cursorReadoutQueued) this.scheduleCursorReadout();
      }
    }

    invalidateSimplifiedQueries() {
      this.worker.releaseRetainedNavigation();
      this.pointLabels.invalidate();
      this.cancelCursorLookup();
      this.cursorInspectSequence++;
      this.cursorReadoutSignature = '';
      this.scheduleCursorReadout();
    }

    displayedSimplifiedRow(index) {
      const source = this.meta?.rows[index];
      if (!this.simplifiedDisplayActive || !source || source.multiWave || source.arrayGroup?.index < 0) return null;
      return this.simplified?.model.rows[index];
    }

    simplifiedValueAt(row, column, index) {
      const {columns, rangeEnd} = this.simplified.model;
      if (index == null) index = global.VisualWaveDromScopeWorkerCore.retainedPointIndex(columns, column);
      if (index < 0 || column >= rangeEnd) return null;
      if (row.mode === 'bus') return simplifiedBusValue(row, index, this.busFormats[row.index]);
      if (row.mode !== 'analog') return row.values[index];
      const left = finiteScopeNumber(row.values[index]);
      if (left == null || row.stepInterpolation || column === columns[index]) return left;
      if (index + 1 >= columns.length) return left;
      const right = finiteScopeNumber(row.values[index + 1]);
      if (right == null) return left;
      const fraction = (column - columns[index]) / (columns[index + 1] - columns[index]);
      return left * (1 - fraction) + right * fraction;
    }

    async inspectDisplayedRows(column, formats, multiWaveHidden, targets = this.cursorValueTargets) {
      let rowIndices = targets.size === formats.rowCount ? undefined : Array.from(targets.keys());
      const model = this.simplifiedDisplayActive && this.simplified?.model;
      const rows = [];
      if (model) {
        const point = global.VisualWaveDromScopeWorkerCore.retainedPointIndex(model.columns, column);
        rowIndices = [];
        for (const index of targets.keys()) {
          const row = this.displayedSimplifiedRow(index);
          if (row) rows.push({index, value: this.simplifiedValueAt(row, column, point)});
          else rowIndices.push(index);
        }
        if (!rowIndices.length) return {column, rows};
      }
      const raw = await this.worker.call('inspect', {
        column, rowIndices, multiWaveHidden, ...this.windowRowFormats(formats, rowIndices || targets.keys())
      });
      return rows.length ? {column, rows: rows.concat(raw.rows)} : raw;
    }

    cursorReadoutLabel(row, reference, column) {
      const formatted = this.formatCursorValue(row.value);
      const value = Array.isArray(row.arrayValues) ? '[' + row.arrayValues.join(', ') + ']'
        : Number.isFinite(row.value) ? String(row.value) : formatted;
      return {
        text: reference.label + '：' + formatted,
        title: reference.title + ' @ ' + this.formatTime(column) + ' = ' + value
      };
    }

    cachedBusReadout(index, column, formatRevision) {
      const cache = this.windowData;
      if (!cache || cache.sessionRevision !== this.windowSessionRevision || cache.formatRevision !== formatRevision) return;
      const row = cache.rows[index], data = row?.data;
      if (row?.mode !== 'bus' || !data || data.packedArray) return;
      const items = data.items;
      if (items.readout) {
        const { first, step, min, values } = items.readout;
        const raw = column - items.delay;
        if (raw < items.start || raw >= items.end) return;
        const code = values[Math.floor(raw / step) - first];
        if (code !== undefined) return global.VisualWaveDromScopeWorkerCore.formatBusValue(
          String(code + min), this.busFormats[index]);
        return;
      }
      if (data.kind !== 'segments') return;
      const packed = items.packedBus && items.numbers;
      let low = 0, high = items.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        const end = packed ? packed[2 * mid + 2] : items[mid].end;
        if (end > column) high = mid;
        else low = mid + 1;
      }
      if (low === items.length) return;
      const segment = packed
        ? global.VisualWaveDromScopeWorkerCore.readBusSegment(packed, low, {}) : items[low];
      if (column >= segment.start && segment.kind === 'bus') return String(segment.value);
    }

    writeCursorReadout(target, row, reference, column) {
      const { text, title } = this.cursorReadoutLabel(row, reference, column);
      if (target.textContent !== text) target.textContent = text;
      if (target.title !== title) target.title = title;
    }

    refreshExposedReadouts(rows) {
      const { reference, formatRevision, ready } = this.pendingCursorValues;
      let missing = false;
      for (const node of rows) {
        const index = Number(node.dataset.scopeSignalRow);
        const target = this.cursorValueTargets.get(index);
        if (!target || ready.has(target)) continue;
        const row = this.displayedSimplifiedRow(index);
        const value = row ? this.simplifiedValueAt(row, reference.column)
          : this.cachedBusReadout(index, reference.column, formatRevision);
        if (value !== undefined) {
          this.writeCursorReadout(target, { value }, reference, reference.column);
          ready.add(target);
        } else {
          // The old title contains the previous cursor's time as well as its value.
          target.textContent = reference.label + '：…';
          target.title = '';
          missing = true;
        }
      }
      if (missing && this.cursorPreviewActive) this.scheduleCursorReadout();
    }

    cursorPreviewTargets() {
      const ready = this.preparedSignalWindow;
      if (!this.deferSignalControls || !ready || ready.offsets !== this.rowOffsets
          || this.cursorValueTargets.size <= ready.rows.size) return null;
      const indices = new Set();
      for (const node of ready.rows) {
        const index = Number(node.dataset.scopeSignalRow);
        if (this.cursorValueTargets.has(index)) indices.add(index);
      }
      return indices;
    }

    async updateCursorReadout(filterChanged = false, prepared = null, moving = false) {
      if (!this.meta || !this.signalList) return;
      this.finishCursorReadout.cancel();
      this.cursorPreviewActive = false;
      const sequence = ++this.cursorInspectSequence;
      const reference = this.readoutReference();
      const formats = reference && this.windowFormatSnapshot();
      const multiWaveHidden = this.transientFormulaState.multiWaveHidden;
      const signature = reference
        ? JSON.stringify([this.windowSessionRevision, reference, formats.formatRevision, multiWaveHidden])
        : 'none';
      if (signature === this.cursorReadoutSignature) {
        if (!filterChanged) return;
        if (reference && this.filterReadouts) {
          if (prepared?.signature === signature && prepared.values) {
            for (const row of prepared.values.rows) {
              this.filterReadouts.set(row.index, this.cursorReadoutLabel(row, reference, prepared.values.column));
            }
          }
          let complete = true;
          this.cursorValueTargets.forEach((target, index) => {
            const saved = this.filterReadouts.get(index);
            if (!saved) { complete = false; return; }
            if (target.textContent !== saved.text) target.textContent = saved.text;
            if (target.title !== saved.title) target.title = saved.title;
          });
          if (!this.filteredSignalIds.size) this.filterReadouts = null;
          if (complete) return;
        }
      }
      this.cursorReadoutSignature = '';
      this.filterReadouts = null;
      if (!reference) {
        this.pendingCursorValues = null;
        this.cursorValueTargets.forEach((target) => {
          if (target.textContent !== '游标：--') target.textContent = '游标：--';
          if (target.title !== '请选择 A/B 游标或波形列') target.title = '请选择 A/B 游标或波形列';
        });
        this.cursorReadoutSignature = signature;
        return;
      }
      // During movement, update the list and its scroll margin. A partial
      // readout must never seed the filter cache.
      const targets = (moving && this.cursorPreviewTargets()) || this.cursorValueTargets;
      if (this.deferSignalControls && this.pendingCursorValues?.signature !== signature) {
        this.pendingCursorValues = { signature, reference, formatRevision: formats.formatRevision, ready: new WeakSet() };
      }
      if (targets !== this.cursorValueTargets) {
        this.cursorPreviewActive = true;
        this.finishCursorReadout();
      }
      try {
        const result = prepared?.readout
          || await this.inspectDisplayedRows(reference.column, formats, multiWaveHidden, targets);
        if (sequence !== this.cursorInspectSequence) return;
        result.rows.forEach((row) => {
          const target = this.cursorValueTargets.get(Number(row.index));
          if (!target) return;
          this.writeCursorReadout(target, row, reference, result.column);
          if (targets !== this.cursorValueTargets) this.pendingCursorValues?.ready.add(target);
        });
        if (targets === this.cursorValueTargets) {
          this.cursorReadoutSignature = signature;
          this.pendingCursorValues = null;
        }
      } catch (error) {
        this.log('scope-cursor', {
          phase: 'inspect-error',
          message: error.message || String(error)
        });
      }
    }

    centerViewOnColumn(column) {
      const numericColumn = Number(column);
      if (!this.meta || !Number.isFinite(numericColumn)) return false;
      this.finishOverviewDrag();
      const totalColumns = Math.max(1, this.meta.totalColumns);
      const span = Math.min(
        Math.max(1e-9, this.viewEnd - this.viewStart),
        totalColumns
      );
      const start = clamp(
        numericColumn - span / 2,
        0,
        Math.max(0, totalColumns - span)
      );
      if (Math.abs(start - this.viewStart) < 1e-9) return false;
      this.pauseBackgroundWindowWork(160);
      this.viewStart = start;
      this.viewEnd = start + span;
      this.updateWindowStatus();
      this.scheduleWindowRequest();
      return true;
    }

    ensureCursorVisible(column) {
      if (column >= this.viewStart && column < this.viewEnd) return;
      // A jump within the prefetched range may only request a cursor repaint.
      if (this.centerViewOnColumn(column)) this.draw();
    }

    isCursorShortcutInput(target) {
      return target?.isContentEditable || target?.closest?.(
        'input,select,textarea,.CodeMirror,[role="textbox"],[role="combobox"]'
      );
    }

    cursorHistoryDirection(event) {
      if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.shiftKey) return 0;
      const { key, code, location } = event;
      if (key?.length === 1 || location === 3 || code?.startsWith('Numpad')) return 0;
      // Legacy key codes can overlap with printable keys; use them only for unidentified keys.
      const legacyCode = (!key || key === 'Unidentified') && (!code || code === 'Unidentified')
        ? event.keyCode : 0;
      if (key === 'BrowserBack' || code === 'BrowserBack' || legacyCode === 166
          || (event.altKey && key === 'ArrowLeft')) return -1;
      if (key === 'BrowserForward' || code === 'BrowserForward' || legacyCode === 167
          || (event.altKey && key === 'ArrowRight')) return 1;
      return 0;
    }

    bindCursorSideButtons(target, navigate, signal) {
      const view = target.defaultView;
      const scopeWindow = target === document ? 'scope' : 'comparison';
      const phases = new Map();
      const recentDirect = new Map();
      const dispatch = (direction, type, eventTarget, fields = {}) => {
        // Side buttons and history shortcuts run in capture, before dialog handlers.
        const input = this.isCursorShortcutInput(eventTarget) || target.querySelector('dialog[open]')
          || target.getElementById('wave-collection-import-modal')?.hidden === false;
        this.log('scope-side-button', { type, direction, window: scopeWindow, input: !!input, ...fields });
        if (!input) navigate(direction);
      };
      const handle = (event) => {
        const { type, timeStamp } = event;
        const down = type === 'pointerdown' || type === 'mousedown';
        const button = event.button === 3 || event.button === 4 ? event.button
          : down && event.buttons === 8 ? 3 : down && event.buttons === 16 ? 4 : -1;
        if (button !== 3 && button !== 4) return;
        event.preventDefault();
        if (event.button !== button) event.stopPropagation();
        const direction = button === 3 ? -1 : 1;
        recentDirect.set(direction, view.performance.now());
        const previous = phases.get(button);
        // Native pointer, mouse and auxiliary-click events can describe the same press.
        const duplicate = down ? type === 'mousedown' && previous?.type === 'pointerdown'
          && timeStamp - previous.timeStamp < 100
          : previous && previous.type !== type && (previous.type.endsWith('down') || timeStamp - previous.timeStamp < 100);
        if (type === 'auxclick') phases.delete(button);
        else phases.set(button, { type, timeStamp });
        if (duplicate || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
        dispatch(direction, type, event.target, { button, buttons: event.buttons });
      };
      ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'auxclick'].forEach(type => {
        target.addEventListener(type, handle, { capture: true, signal });
      });
      view.addEventListener('keydown', (event) => {
        const direction = this.cursorHistoryDirection(event);
        if (!direction) return;
        event.preventDefault();
        recentDirect.set(direction, view.performance.now());
        if (!event.repeat) dispatch(direction, event.type, event.target, { key: event.key });
      }, { capture: true, signal });
      if (target === document) {
        this.bindCursorHistoryFallback(target, (direction, pointerTarget) => {
          if (view.performance.now() - (recentDirect.get(direction) ?? -Infinity) < 250) return;
          dispatch(direction, 'popstate', pointerTarget);
        }, signal);
      }
    }

    bindCursorHistoryFallback(target, navigate, signal) {
      const view = target.defaultView;
      const history = view.history;
      const key = '__vwdScopeSideSlot';
      // Some browsers consume side buttons before sending DOM events. Only
      // reserve history entries in a fresh, dedicated scope popup.
      if (!view.opener || (history.length !== 1 && !Number.isInteger(history.state?.[key]))) return;
      let pointerTarget = null;
      target.addEventListener('pointerover', (event) => { pointerTarget = event.target; }, { capture: true, signal });
      target.addEventListener('pointerout', (event) => { pointerTarget = event.relatedTarget; }, { capture: true, signal });
      view.addEventListener('blur', () => { pointerTarget = null; }, { signal });
      const arm = (event) => {
        if (!event.isTrusted || event.button !== 0) return;
        pointerTarget = event.target;
        try {
          const slot = history.state?.[key];
          if (slot === -1 || slot === 1) history.go(-slot);
          else if (history.length === 1) {
            const state = history.state || {};
            history.replaceState({ ...state, [key]: -1 }, '');
            history.pushState({ ...state, [key]: 0 }, '');
            history.pushState({ ...state, [key]: 1 }, '');
            history.back();
            this.log('scope-side-button', { type: 'history-armed', window: 'scope' });
          }
        } catch (error) {
          this.log('scope-side-button', { type: 'history-unavailable', message: error.message });
        }
      };
      target.addEventListener('click', arm, { capture: true, signal });
      view.addEventListener('popstate', (event) => {
        const slot = event.state?.[key];
        if ((slot !== -1 && slot !== 1) || !pointerTarget
            || !target.documentElement.contains(pointerTarget)) return;
        history.go(-slot);
        navigate(slot, pointerTarget);
      }, { signal });
    }

    cancelCursorLookup() {
      this.cursorNavigationSequence++;
      if (this.showingCursorLookup) this.setStatus('');
    }

    // Each window owns its queue. A jump changes the cursor revision itself;
    // only continue from the revision it actually committed.
    createCursorNavigator(revision, jump) {
      let active;
      async function drain(job) {
        try {
          while (job.moves.length) {
            const { direction, count } = job.moves.shift();
            const pending = jump(direction, count);
            job.revision = revision();
            const committed = await pending;
            if (job !== active || committed !== revision()) return;
          }
        } finally {
          if (active === job) active = null;
        }
      }
      return direction => {
        if (active && active.revision === revision()) {
          const last = active.moves.at(-1);
          if (last?.direction === direction && last.count < 32) last.count++;
          else active.moves.push({ direction, count: 1 });
          return active.done;
        }
        const job = active = { moves: [{ direction, count: 1 }] };
        job.done = drain(job);
        return job.done;
      };
    }

    async jumpActiveCursor(direction, count) {
      if (!this.meta?.rows.length || this.destroyed || !this.rowHeight(this.activeCursorRow)) return;
      const navigationCursor = this.activeCursor || 'C';
      const cursorColumn = this.cursorLocation(navigationCursor);
      const navigationColumn = cursorColumn ?? this.viewStart;
      const row = this.meta.rows[this.activeCursorRow];
      const mode = this.modes[this.activeCursorRow] || row.mode;
      const expression = this.cursorJumpInput.value.trim();
      const kind = expression ? 'condition' : 'edge';
      const sequence = ++this.cursorNavigationSequence;
      const startedAt = global.performance && typeof global.performance.now === 'function'
        ? global.performance.now()
        : Date.now();
      const waitingStatus = global.setTimeout(() => {
        if (sequence !== this.cursorNavigationSequence) return;
        this.setStatus('正在查找' + (kind === 'edge' ? '变化边沿' : '条件成立边沿') + '...');
        this.showingCursorLookup = true;
      }, 120);
      try {
        const displayed = this.displayedSimplifiedRow(this.activeCursorRow);
        // A jump and the visible values share a worker round trip. Simplified
        // rows still use the retained points and interpolation in the view.
        const ready = this.preparedSignalWindow;
        const revision = this.cursorInspectSequence;
        const indices = this.simplifiedDisplayActive ? null
          : Array.from((this.cursorPreviewTargets() || this.cursorValueTargets).keys());
        const result = await this.worker.call('navigate', {
          retained: displayed && {
            columns: this.simplified.model.columns, mode: displayed.mode,
            values: displayed.values
          },
          rowIndex: this.activeCursorRow,
          column: navigationColumn,
          includeStart: cursorColumn == null,
          direction,
          count,
          kind,
          condition: expression,
          mode,
          busFormat: this.busFormats[this.activeCursorRow],
          analogFormat: this.analogFormats[this.activeCursorRow],
          analogFormats: this.multiWaveCursorFormats(this.activeCursorRow),
          readout: indices && { rowIndices: indices, ...this.windowRowFormats(this, indices) },
          multiWaveHidden: this.transientFormulaState.multiWaveHidden
        });
        global.clearTimeout(waitingStatus);
        if (sequence !== this.cursorNavigationSequence) return;
        if (!result.found) {
          this.setStatus(
            row.name + '：' + (result.currentMatches ? '当前值已匹配，' : '')
            + (direction < 0 ? '前方' : '后方') + '没有匹配的'
            + (kind === 'edge' ? '变化边沿' : '条件成立边沿'),
            true
          );
          return this.cursorNavigationSequence;
        }
        let readout = revision === this.cursorInspectSequence && ready === this.preparedSignalWindow
          ? result.readout : null;
        if (!readout) {
          // A scroll can expose different rows during a jump. Refresh once;
          // continuous scrolling must not keep the jump waiting indefinitely.
          const current = this.preparedSignalWindow;
          const inspect = this.cursorInspectSequence;
          readout = await this.inspectDisplayedRows(result.column, this.windowFormatSnapshot(),
            this.transientFormulaState.multiWaveHidden, this.cursorPreviewTargets() || this.cursorValueTargets);
          if (sequence !== this.cursorNavigationSequence) return;
          if (inspect !== this.cursorInspectSequence || current !== this.preparedSignalWindow) readout = null;
        }
        this.ensureCursorVisible(result.column);
        if (navigationCursor === 'C') {
          this.setSelectionCursorPosition(result.column, this.activeCursorRow, true, readout);
        } else {
          this.setActiveCursorPosition(result.column, true, readout);
        }
        const matchedName = result.memberIndex == null ? row.name : row.name + '[' + result.memberIndex + ']';
        this.setStatus(
          navigationCursor + ' 已跳到 ' + matchedName + ' 的'
          + (kind === 'edge'
            ? '变化边沿'
            : (/^(?:value\s*)?[<>!=＜＞！＝≥≤≠]/i.test(expression)
              ? ('条件成立边沿 ' + expression)
              : ('值等于 ' + expression + ' 的边沿')))
        );
        this.log('scope-cursor', {
          phase: 'navigate',
          cursor: navigationCursor,
          rowIndex: this.activeCursorRow,
          direction: direction < 0 ? -1 : 1,
          kind,
          expression,
          column: result.column,
          value: result.value,
          source: result.source || '',
          lookupMs: Number(result.lookupMs) || 0,
          totalMs: Math.round((global.performance && typeof global.performance.now === 'function'
            ? global.performance.now()
            : Date.now()) - startedAt)
        });
        return this.cursorNavigationSequence;
      } catch (error) {
        global.clearTimeout(waitingStatus);
        if (sequence !== this.cursorNavigationSequence) return;
        this.setStatus('游标跳转失败：' + (error.message || String(error)), true);
        this.log('scope-cursor', {
          phase: 'navigate-error',
          kind,
          direction,
          message: error.message || String(error)
        });
      }
    }

    currentMeasurementColumn() {
      if (this.columnSelection && Number.isFinite(Number(this.columnSelection.start))) {
        const cursorColumn = this.selectionCursorColumn();
        return cursorColumn == null
          ? Number(this.columnSelection.start)
          : cursorColumn;
      }
      if (this.selectedPoint && this.simplified && this.simplified.model) {
        const pointIndex = this.selectedPoint.pointIndex;
        const column = this.simplified.model.columns[pointIndex];
        return Number.isFinite(Number(column)) ? Number(column) : null;
      }
      return null;
    }

    formatSignedMeasurement(columnDifference) {
      const value = Number(columnDifference) * this.meta.samplePeriod;
      if (!Number.isFinite(value)) return '--';
      return (value > 0 ? '+' : '') + this.formatTime(columnDifference);
    }

    scheduleMeasurementUpdate() {
      if (this.measurementFrame) return;
      this.measurementFrame = global.requestAnimationFrame(() => {
        this.measurementFrame = 0;
        this.updateMeasurements();
      });
    }

    updateMeasurements() {
      this.updateCursorLocationControls();
      const aText = this.cursorA == null ? 'A：未设置' : 'A：' + this.formatTime(this.cursorA);
      const bText = this.cursorB == null ? 'B：未设置' : 'B：' + this.formatTime(this.cursorB);
      const currentColumn = this.currentMeasurementColumn();
      const bMinusA = this.cursorA == null || this.cursorB == null
        ? '--'
        : this.formatSignedMeasurement(this.cursorB - this.cursorA);
      const currentMinusA = currentColumn == null || this.cursorA == null
        ? '--'
        : this.formatSignedMeasurement(currentColumn - this.cursorA);
      const currentMinusB = currentColumn == null || this.cursorB == null
        ? '--'
        : this.formatSignedMeasurement(currentColumn - this.cursorB);
      const signature = [
        this.activeCursor,
        aText,
        bText,
        bMinusA,
        currentMinusA,
        currentMinusB
      ].join('\u0000');
      if (signature === this.measurementSignature) return;
      this.measurementSignature = signature;
      this.measurementsEl.innerHTML = `
        <span class="${this.activeCursor === 'A' ? 'active' : ''}">${escapeHtml(aText)}</span>
        <span class="${this.activeCursor === 'B' ? 'active' : ''}">${escapeHtml(bText)}</span>
        <strong>${escapeHtml('B-A：' + bMinusA)}</strong>
        <span>${escapeHtml('Cur-A：' + currentMinusA)}</span>
        <span>${escapeHtml('Cur-B：' + currentMinusB)}</span>
      `;
    }

    visibleColumnRange() {
      // Convert [start, end) to one-based inclusive columns. Repeated wheel
      // zooms can leave an integral boundary just inside the adjacent column.
      return {
        first: Math.max(1, Math.floor(this.viewStart + 1e-7) + 1),
        last: Math.min(this.meta.totalColumns, Math.ceil(this.viewEnd - 1e-7))
      };
    }

    updateWindowStatus(force = false) {
      if (!force && !this.showingWindowRange) return;
      const { first, last } = this.visibleColumnRange();
      const message = '当前窗口：第 ' + first + '-' + last + ' 列';
      if (this.showingWindowRange && this.statusEl.textContent === message) return;
      this.setStatus(message);
      this.showingWindowRange = true;
    }

    useCurrentViewRange() {
      const { first, last } = this.visibleColumnRange();
      this.rangeStartInput.value = String(first);
      this.rangeEndInput.value = String(last);
      this.setStatus('简化范围已设为当前窗口');
    }

    getSimplifyOptions() {
      const step = this.simplifyStep();
      const target = clamp(
        Math.floor(Number(this.targetInput.value) || 100),
        2,
        Math.max(2, this.meta.totalColumns / step)
      );
      const start = clamp(
        Math.floor(Number(this.rangeStartInput.value) || 1) - 1,
        0,
        this.meta.totalColumns - 1
      );
      const end = clamp(
        Math.floor(Number(this.rangeEndInput.value) || this.meta.totalColumns),
        start + 1,
        this.meta.totalColumns
      );
      this.targetInput.value = String(target);
      this.rangeStartInput.value = String(start + 1);
      this.rangeEndInput.value = String(end);
      return {
        targetPoints: Math.min(target, Math.max(2, (end - start) / step)),
        rangeStart: start,
        rangeEnd: end,
        method: this.methodSelect.value,
        modes: this.modes,
        busFormats: this.busFormats,
        analogFormats: this.analogFormats,
        multiWaveHidden: this.transientFormulaState.multiWaveHidden,
        rowStyles: this.rowStyles,
        rowHeights: this.rowHeights,
        signalNames: this.signalNames.slice(),
        lockedColumns: Array.from(this.lockedColumns),
        outputTitle: this.outputTitleInput.value.trim() || (this.meta.title + ' - 展示实例'),
        sourceWaveId: this.document.name,
        sourceRevision: this.document.revision || 0
      };
    }

    resetSimplifiedOutput() {
      this.scheduleFormulaSimplify.cancel();
      this.simplifySequence++;
      this.simplified = null;
      if (this.simplifiedDisplayActive) this.invalidateSimplifiedQueries();
      this.simplifiedDisplayActive = false;
      this.selectedPoint = null;
      this.updatePointEditor();
      this.updateMetrics(null);
    }

    async runSimplify(recordHistory, runOptions) {
      if (!this.meta) return;
      const background = !!(runOptions && runOptions.background);
      if (!background) this.scheduleFormulaSimplify.cancel();
      const sequence = ++this.simplifySequence;
      if (!background) this.setStatus('正在生成简化实例');
      try {
        const options = this.getSimplifyOptions();
        if (this.dataDraftDirty && this.simplified && (background || this.lockedColumns.size)) {
          const { columns, rows, rangeStart, rangeEnd } = this.simplified.model;
          const edits = {};
          rows.forEach(row => {
            if (!row.edits) return;
            edits[row.rowId] = background ? row.edits : Object.fromEntries(
              Object.entries(row.edits).filter(([column]) => this.lockedColumns.has(Number(column)))
            );
          });
          if (background) Object.assign(options, { rangeStart, rangeEnd, retainedPoints: { columns, edits } });
          else options.retainedPoints = { edits };
        }
        const result = await this.worker.call('simplify', { ...options, modelOnly: true });
        if (this.destroyed || sequence !== this.simplifySequence) return;
        if (recordHistory && this.simplified) this.pushHistory();
        this.simplified = result;
        if (recordHistory) this.simplifiedDisplayActive = true;
        else if (this.simplifiedDisplayActive) this.invalidateSimplifiedQueries();
        this.outputTitleInput.value = result.model.title;
        this.selectedPoint = null;
        this.updatePointEditor();
        this.updateMetrics(result.metrics);
        if (recordHistory) this.redoStack = [];
        this.updateHistoryButtons();
        this.updateRowOperationControls();
        this.draw();
        if (recordHistory) this.markDraftDirty('data');
        if (!background) this.setStatus('简化实例已生成，可单击简化波形继续编辑');
        this.log('scope-simplify', Object.assign({
          phase: 'complete',
          method: options.method
        }, result.metrics));
      } catch (error) {
        if (this.destroyed || sequence !== this.simplifySequence) return;
        if (!background) {
          this.setStatus('生成简化实例失败：' + (error.message || String(error)), true);
        }
        this.log('scope-simplify', { phase: 'error', message: error.message || String(error) });
      }
    }

    scheduleInitialSimplify() {
      if (this.destroyed) return;
      if (!this.meta || this.meta.totalColumns > AUTO_SIMPLIFY_COLUMN_LIMIT) {
        this.log('scope-simplify', {
          phase: 'initial-skipped',
          totalColumns: this.meta ? this.meta.totalColumns : 0,
          limit: AUTO_SIMPLIFY_COLUMN_LIMIT
        });
        return;
      }
      const sequence = this.simplifySequence;
      const run = () => {
        this.initialSimplifyTimer = this.initialSimplifyIdle = 0;
        if (sequence !== this.simplifySequence) return;
        if (this.destroyed || !this.meta || this.simplified || this.formulaRefreshInFlight) return;
        void this.runSimplify(false, { background: true });
      };
      if (typeof global.requestIdleCallback === 'function') {
        this.initialSimplifyIdle = global.requestIdleCallback(run, { timeout: 1200 });
      } else {
        this.initialSimplifyTimer = global.setTimeout(run, 80);
      }
    }

    updateMetrics(metrics) {
      if (!metrics) {
        this.metricsEl.textContent = '';
        return;
      }
      const ratio = metrics.originalPoints
        ? (100 * metrics.simplifiedPoints / metrics.originalPoints)
        : 100;
      const parts = [
        '原始 ' + metrics.originalPoints + ' 点',
        '简化 ' + metrics.simplifiedPoints + ' 点',
        '保留 ' + (Math.round(ratio * 100) / 100) + '%'
      ];
      if (metrics.busTransitions != null) parts.push('总线变化 ' + metrics.busTransitions);
      if (metrics.analogMaxError != null) parts.push('模拟最大误差 ' + metrics.analogMaxError);
      this.metricsEl.textContent = parts.join(' · ');
    }

    selectNearestPoint(rowIndex, column) {
      if (this.isMultiWaveRow(rowIndex)) return;
      const columns = this.simplified.model.columns;
      if (!columns.length) return;
      // A single pixel may cover many cycles. Never let a screen-space
      // tolerance move an exact hit, or edit the next value in a held run.
      const left = global.VisualWaveDromScopeWorkerCore.retainedPointIndex(columns, column);
      const row = this.displayedSimplifiedRow(rowIndex);
      const held = row && (row.mode !== 'analog' || row.stepInterpolation);
      const pointIndex = !held && left >= 0 && left + 1 < columns.length
        && column - columns[left] > columns[left + 1] - column ? left + 1 : Math.max(0, left);
      this.selectedPoint = { rowIndex, pointIndex };
      const selection = this.columnSelection;
      const selectedColumn = selection && selection.rowIndex === rowIndex && selection.end - selection.start === 1
        && Number.isFinite(selection.cursorColumn) ? selection.cursorColumn : Number(columns[pointIndex]);
      if (Number.isFinite(selectedColumn)) {
        const selectedColumnIndex = clamp(
          Math.floor(selectedColumn),
          0,
          Math.max(0, this.meta.totalColumns - 1)
        );
        this.updateColumnSelection(rowIndex, selectedColumnIndex, selectedColumnIndex, selectedColumn);
      }
      this.updatePointEditor();
      this.updateMeasurements();
      this.draw();
    }

    updatePointEditor() {
      const selected = this.selectedPoint;
      const enabled = !!(selected && this.simplified);
      [
        this.pointValueInput,
        this.pointLabelInput,
        this.pointApplyButton,
        this.pointInsertButton,
        this.pointDeleteButton,
        this.pointLockButton
      ].forEach((element) => { element.disabled = !enabled; });
      if (!enabled) {
        this.pointPositionEl.textContent = '单击简化波形选择数据点';
        this.pointValueInput.value = '';
        this.pointLabelInput.value = '';
        return;
      }
      const row = this.simplified.model.rows[selected.rowIndex];
      const column = this.simplified.model.columns[selected.pointIndex];
      const displayName = this.meta && this.meta.rows[selected.rowIndex]
        ? this.meta.rows[selected.rowIndex].name
        : row.name;
      this.pointPositionEl.textContent = displayName + ' · 第 ' + (selected.pointIndex + 1)
        + ' 点 · 来源列 ' + (Math.round(column * 1000) / 1000 + 1);
      const clockSymbol = row.mode === 'digital'
        && row.symbols
        && /^[pPnN]$/.test(row.symbols[selected.pointIndex] || '')
        ? row.symbols[selected.pointIndex]
        : '';
      this.pointValueInput.value = clockSymbol || (row.values[selected.pointIndex] == null
        ? ''
        : String(row.values[selected.pointIndex]));
      this.pointLabelInput.disabled = row.mode !== 'bus';
      this.pointLabelInput.value = this.pointLabelInput.defaultValue = row.mode === 'bus'
        ? simplifiedBusValue(row, selected.pointIndex, this.busFormats[selected.rowIndex]) : '';
      const locked = this.lockedColumns.has(column);
      this.pointLockButton.classList.toggle('active', locked);
      this.pointLockButton.textContent = locked ? '取消关键点' : '保留关键点';
    }

    snapshot(options) {
      const snapshot = {
        documentRevision: this.document?.revision,
        simplified: forkSimplified(this.simplified),
        modes: Object.assign({}, this.modes),
        busFormats: clone(this.busFormats),
        analogFormats: clone(this.analogFormats),
        rowStyles: clone(this.rowStyles),
        rowHeights: this.rowHeights.slice(),
        signalNames: this.signalNames.slice(),
        lockedColumns: Array.from(this.lockedColumns),
        selectedPoint: this.selectedPoint ? Object.assign({}, this.selectedPoint) : null,
        connections: clone(this.connections),
        pointLabels: this.pointLabels.snapshot(),
        selectedConnectionId: this.selectedConnectionId,
        connectionSequence: this.connectionSequence,
        outputTitle: this.outputTitleInput.value,
        presentationDraftDirty: this.presentationDraftDirty,
        dataDraftDirty: this.dataDraftDirty,
        simplifiedDisplayActive: this.simplifiedDisplayActive
      };
      if (options && options.includeRowState) {
        snapshot.rowState = {
          transientFormulaState: clone(this.transientFormulaState),
          formulaDrafts: Array.from(this.formulaDrafts.entries()).map((entry) => [
            String(entry[0]),
            clone(entry[1])
          ]),
          activeRowId: this.rowId(this.activeCursorRow),
          timeline: this.timelineState(),
          activeCursorRow: this.activeCursorRow,
          plotScrollTop: this.plotViewport ? this.plotViewport.scrollTop : 0,
          columnSelection: this.columnSelection ? clone(this.columnSelection) : null
        };
      }
      return snapshot;
    }

    async restoreSnapshot(snapshot) {
      if (!snapshot) return;
      const previousTotal = this.meta.totalColumns;
      this.draftRevision++;
      this.overviewBaseCache = null;
      if (snapshot.rowState) {
        this.scheduleFormulaRefresh.cancel();
        const restored = normalizeTransientFormulaState(
          snapshot.rowState.transientFormulaState
        );
        rebaseScopeDraft(restored, this.transientFormulaState.sourceBindings);
        this.transientFormulaState = restored;
        this.formulaDrafts = new Map((Array.isArray(snapshot.rowState.formulaDrafts)
          ? snapshot.rowState.formulaDrafts
          : []).map((entry) => [String(entry[0]), clone(entry[1])]));
        const refreshed = await this.refreshFormulaSession({
          focusRowId: snapshot.rowState.activeRowId || '',
          restoringRows: true,
          persist: true,
          force: true
        });
        if (refreshed === false) throw new Error('无法恢复波形行结构');
      }
      this.simplifySequence++;
      this.simplified = forkSimplified(snapshot.simplified);
      this.modes = Object.assign({}, snapshot.modes || this.modes);
      this.busFormats = clone(snapshot.busFormats || this.busFormats);
      this.analogFormats = clone(snapshot.analogFormats || this.analogFormats);
      this.rowStyles = clone(snapshot.rowStyles || this.rowStyles);
      this.rowHeights = Array.isArray(snapshot.rowHeights)
        ? snapshot.rowHeights.slice()
        : this.rowHeights;
      this.signalNames = Array.isArray(snapshot.signalNames)
        ? snapshot.signalNames.map((name) => String(name == null ? '' : name))
        : this.signalNames;
      this.syncSignalNameMetadata();
      if (this.simplified && this.simplified.model && Array.isArray(this.simplified.model.rows)) {
        this.simplified.model.rows.forEach((row, index) => {
          row.name = this.signalNames[index] == null ? row.name : this.signalNames[index];
        });
      }
      this.lockedColumns = new Set(snapshot.lockedColumns || []);
      this.selectedPoint = snapshot.selectedPoint ? Object.assign({}, snapshot.selectedPoint) : null;
      this.connections = clone(snapshot.connections || []);
      this.pointLabels.restore(snapshot.pointLabels);
      this.selectedConnectionId = this.connections.some(
        (connection) => connection.id === snapshot.selectedConnectionId
      ) ? snapshot.selectedConnectionId : '';
      this.connectionSequence = Math.max(
        Number(snapshot.connectionSequence) || 0,
        this.connections.length
      );
      this.connectionDraftStart = null;
      this.connectionHover = null;
      if (snapshot.rowState) {
        this.columnSelection = snapshot.rowState.columnSelection ? clone(snapshot.rowState.columnSelection) : null;
      }
      const timeline = snapshot.rowState?.timeline;
      if (timeline && previousTotal !== this.meta.totalColumns) this.syncTimeline(timeline);
      this.outputTitleInput.value = snapshot.outputTitle
        || (this.simplified && this.simplified.model ? this.simplified.model.title : '')
        || (this.meta ? this.meta.title : '');
      this.presentationDraftDirty = !!snapshot.presentationDraftDirty
        || snapshot.documentRevision !== this.document?.revision;
      this.dataDraftDirty = !!snapshot.dataDraftDirty;
      this.simplifiedDisplayActive = !!snapshot.simplifiedDisplayActive;
      this.invalidateSimplifiedQueries();
      const scrollTop = snapshot.rowState
        ? Math.max(0, Number(snapshot.rowState.plotScrollTop) || 0)
        : this.plotViewport.scrollTop;
      this.renderSignalRows();
      this.plotViewport.scrollTop = scrollTop;
      this.signalScroll.scrollTop = scrollTop;
      this.positionPlotCanvas();
      this.updatePointEditor();
      this.updateMetrics(this.simplified ? this.simplified.metrics : null);
      this.updateCursorControls();
      this.updateMeasurements();
      this.updateHistoryButtons();
      this.scheduleWindowRequest();
      this.updateDraftState();
      this.notifyComparisonChanged();
      this.draw();
    }

    pushHistorySnapshot(snapshot) {
      if (!snapshot) return;
      this.undoStack.push(snapshot);
      if (this.undoStack.length > MAX_HISTORY) this.undoStack.shift();
      this.redoStack = [];
      this.updateHistoryButtons();
    }

    pushHistory() {
      this.pushHistorySnapshot(this.snapshot());
    }

    cancelPendingEditDrag() {
      const label = this.pointLabels.gesture;
      const draggingLabel = label && !label.ended;
      if (!draggingLabel && !this.rowResize && !this.signalRowDrag && !this.multiWaveLegendDrag) return false;
      if (draggingLabel) this.pointLabels.stop(true);
      this.finishRowResize(null, true);
      this.finishSignalRowDrag(null, true);
      this.finishMultiWaveLegendDrag(null, true);
      return true;
    }

    async undo() {
      if (this.cancelPendingEditDrag()) return;
      if (!this.undoStack.length || this.historyRestoreInFlight || this.rowOperationInFlight) return;
      const target = this.undoStack.pop();
      const current = this.snapshot({ includeRowState: !!(target && target.rowState) });
      if (current) this.redoStack.push(current);
      this.historyRestoreInFlight = true;
      this.updateHistoryButtons();
      this.updateRowOperationControls();
      try {
        await this.restoreSnapshot(target);
        this.setStatus('已撤销示波器编辑');
      } catch (error) {
        if (target) this.undoStack.push(target);
        if (current) this.redoStack.pop();
        this.setStatus('撤销失败：' + (error.message || String(error)), true);
      } finally {
        this.historyRestoreInFlight = false;
        this.updateHistoryButtons();
        this.updateRowOperationControls();
      }
    }

    async redo() {
      if (this.cancelPendingEditDrag()) return;
      if (!this.redoStack.length || this.historyRestoreInFlight || this.rowOperationInFlight) return;
      const target = this.redoStack.pop();
      const current = this.snapshot({ includeRowState: !!(target && target.rowState) });
      if (current) this.undoStack.push(current);
      this.historyRestoreInFlight = true;
      this.updateHistoryButtons();
      this.updateRowOperationControls();
      try {
        await this.restoreSnapshot(target);
        this.setStatus('已重做示波器编辑');
      } catch (error) {
        if (target) this.redoStack.push(target);
        if (current) this.undoStack.pop();
        this.setStatus('重做失败：' + (error.message || String(error)), true);
      } finally {
        this.historyRestoreInFlight = false;
        this.updateHistoryButtons();
        this.updateRowOperationControls();
      }
    }

    updateHistoryButtons() {
      const busy = this.historyRestoreInFlight || this.rowOperationInFlight;
      this.undoButton.disabled = busy || this.undoStack.length === 0;
      this.redoButton.disabled = busy || this.redoStack.length === 0;
    }

    applySelectedPoint() {
      if (!this.selectedPoint || !this.simplified) return;
      const selected = this.selectedPoint;
      const row = this.simplified.model.rows[selected.rowIndex];
      let value = this.pointValueInput.value;
      const previous = row.values[selected.pointIndex];
      if (row.mode === 'analog') {
        const unknown = !value.trim() || /^x$/i.test(value.trim());
        value = unknown ? null : Number(value);
        if (!unknown && !Number.isFinite(value)) {
          this.setStatus('模拟波形数值必须是有效数字', true);
          return;
        }
        if (value === previous) return;
      } else if (row.mode === 'bus') {
        const label = this.pointLabelInput.value;
        if (label && label !== this.pointLabelInput.defaultValue) value = label;
        if (value === String(previous ?? '')) return;
      } else if (row.mode === 'digital') {
        value = String(value || '').trim();
        if (!/^[01xzpn]$/i.test(value)) {
          this.setStatus('数字波形支持 0、1、x、z、p、P、n、N', true);
          return;
        }
        if (value === (row.symbols?.[selected.pointIndex] || previous)) return;
      }
      this.pushHistory();
      this.simplifiedDisplayActive = true;
      detachPointData(row);
      if (row.mode === 'digital') {
        row.symbols = row.symbols || new Array(row.values.length).fill('');
        row.gaps = row.gaps || new Array(row.values.length).fill(false);
        if (/^[pPnN]$/.test(value)) {
          row.symbols[selected.pointIndex] = value;
          row.values[selected.pointIndex] = value.toLowerCase() === 'p' ? '1' : '0';
        } else {
          row.symbols[selected.pointIndex] = '';
          row.gaps[selected.pointIndex] = false;
          row.values[selected.pointIndex] = value.toLowerCase();
        }
      } else if (row.mode === 'bus') {
        row.values[selected.pointIndex] = value || null;
      } else {
        row.values[selected.pointIndex] = value;
      }
      this.simplifySequence++;
      const column = this.simplified.model.columns[selected.pointIndex];
      (row.edits || (row.edits = {}))[column] = {
        value: row.values[selected.pointIndex]
      };
      this.updatePointEditor();
      this.draw();
      this.markDraftDirty('data');
      this.setStatus('简化点已修改');
    }

    insertSelectedPoint() {
      if (!this.selectedPoint || !this.simplified) return;
      const pointIndex = this.selectedPoint.pointIndex;
      const { columns, rangeEnd } = this.simplified.model;
      const current = columns[pointIndex];
      const next = columns[pointIndex + 1] ?? rangeEnd;
      const inserted = current + (next - current) / 2;
      if (!(current < inserted && inserted < next)) {
        this.setStatus('这两点的间距已达到精度上限', true);
        return;
      }
      this.pushHistory();
      this.simplifiedDisplayActive = true;
      this.simplified.model.columns = columns.slice();
      this.simplified.model.columns.splice(pointIndex + 1, 0, inserted);
      this.simplifySequence++;
      this.simplified.model.rows.forEach((row) => {
        detachPointData(row);
        (row.edits || (row.edits = {}))[inserted] = {
          value: row.values[pointIndex]
        };
        row.values.splice(pointIndex + 1, 0, row.values[pointIndex]);
        if (row.symbols) row.symbols.splice(pointIndex + 1, 0, row.symbols[pointIndex] || '');
        if (row.gaps) row.gaps.splice(pointIndex + 1, 0, false);
      });
      this.selectedPoint.pointIndex += 1;
      this.updatePointCount();
      this.updatePointEditor();
      this.draw();
      this.markDraftDirty('data');
      this.setStatus('已插入简化点');
    }

    deleteSelectedPoint() {
      if (!this.selectedPoint || !this.simplified) return;
      const columns = this.simplified.model.columns;
      if (columns.length <= 2) {
        this.setStatus('简化实例至少需要保留两个点', true);
        return;
      }
      this.pushHistory();
      this.simplifiedDisplayActive = true;
      const pointIndex = this.selectedPoint.pointIndex;
      const removedColumn = columns[pointIndex];
      this.simplified.model.columns = columns.slice();
      this.simplified.model.columns.splice(pointIndex, 1);
      this.simplifySequence++;
      this.simplified.model.rows.forEach((row) => {
        detachPointData(row);
        if (row.edits) delete row.edits[removedColumn];
        row.values.splice(pointIndex, 1);
        if (row.symbols) row.symbols.splice(pointIndex, 1);
        if (row.gaps) row.gaps.splice(pointIndex, 1);
      });
      this.lockedColumns.delete(removedColumn);
      this.selectedPoint.pointIndex = Math.min(pointIndex, columns.length - 1);
      this.updatePointCount();
      this.updatePointEditor();
      this.draw();
      this.markDraftDirty('data');
      this.setStatus('已删除简化点');
    }

    toggleSelectedPointLock() {
      if (!this.selectedPoint || !this.simplified) return;
      this.simplifySequence++;
      const column = this.simplified.model.columns[this.selectedPoint.pointIndex];
      if (this.lockedColumns.has(column)) this.lockedColumns.delete(column);
      else this.lockedColumns.add(column);
      this.updatePointEditor();
      this.setStatus(this.lockedColumns.has(column) ? '关键点将在重新简化时保留' : '已取消关键点');
    }

    updatePointCount() {
      const { model, metrics } = this.simplified;
      this.simplified.metrics = { ...metrics, simplifiedPoints: model.columns.length };
      this.updateMetrics(this.simplified.metrics);
    }

    async ensureOutputBuilt(displayInstance = false) {
      if (!this.simplified) throw new Error('请先生成简化实例');
      const options = this.getSimplifyOptions();
      // Serialize once on demand. The worker already owns the lookup tables
      // and needs neither edit history nor the source buffers for this call.
      const model = this.simplified.model;
      const rows = model.rows.map(({ index, rowId, mode, values, analogFormat, symbols, gaps }) =>
        ({ index, rowId, mode, values, analogFormat, symbols, gaps }));
      const result = await this.worker.call('build', {
        ...options, model: { ...model, rows }, displayInstance
      });
      return result.content;
    }

    async saveInstance() {
      try {
        this.setStatus('正在保存展示实例');
        if (!this.simplified) throw new Error('请先生成简化实例');
        const { metrics, model: { columns } } = this.simplified;
        const sourceWaveId = this.document.name;
        const title = this.outputTitleInput.value.trim() || (this.meta.title + ' - 展示实例');
        const content = await this.ensureOutputBuilt(true);
        const saved = await this.adapter.saveInstance({
          sourceWaveId, title, content, metrics, columns
        });
        this.setStatus('展示实例已保存：' + (saved.title || title));
        this.log('scope-save', {
          phase: 'instance-saved',
          sourceWaveId: this.document.name,
          waveId: saved.name
        });
      } catch (error) {
        this.setStatus('保存展示实例失败：' + (error.message || String(error)), true);
        this.log('scope-save', { phase: 'instance-error', message: error.message || String(error) });
      }
    }

    async getComparisonDocument() {
      if (this.formulaRefreshInFlight || this.formulaApplyInFlight) throw new Error('该示波器正在计算公式，请稍后重新加载');
      const content = this.dataDraftDirty ? await this.buildDraftSourceContent() : this.document.content;
      const transientState = clone(this.transientFormulaState);
      const display = this.comparisonDisplay();
      if (this.dataDraftDirty) {
        // The snapshot already contains sampled values, but its visible order is still transient.
        transientState.sourceBindings = null;
        this.clearSampledOverrides(transientState);
        for (const row of this.meta.rows) {
          if (!row.transient && !row.multiWave && display.modes[row.index] === 'analog') {
            display.analogFormats[row.index] = { ...display.analogFormats[row.index], type: 'float', fractionalBits: 0 };
          }
        }
      }
      this.meta.rows.forEach((row) => {
        transientState.signalNames[row.rowId] = this.signalDisplayName(row.index);
      });
      return Object.assign({}, this.document, { content, transientState, display });
    }

    comparisonDisplay() {
      return { modes: clone(this.modes), busFormats: clone(this.busFormats),
        analogFormats: clone(this.analogFormats), rowStyles: clone(this.rowStyles), rowHeights: this.rowHeights.slice() };
    }

    notifyComparisonChanged() {
      if (!this.document || this.destroyed) return;
      this.comparison?.sourceChanged(this.document.name);
      this.adapter.comparisonSourceChanged?.(this.document.name);
    }

    refreshedBusFormat(source, previous, previousSource) {
      const next = normalizeBusFormat(source);
      // Keep per-field overrides, but do not apply an old inferred width to new samples.
      if (previous && previousSource) {
        for (const key of ['bitWidth', 'signed', 'radix']) {
          if (previous[key] !== previousSource[key]) next[key] = previous[key];
        }
      }
      return next;
    }

    refreshedAnalogFormat(source, previous, previousSource) {
      if (!previous || !previousSource) return normalizeAnalogFormat(source);
      const next = { ...previous };
      for (const key of ['type', 'bitWidth', 'fractionalBits']) {
        if (previous[key] === previousSource[key]) next[key] = source[key];
      }
      return normalizeAnalogFormat(next);
    }

    createComparisonRenderer(meta, display, transientState) {
      const renderer = Object.assign(Object.create(ScopeView.prototype), {
        meta, modes: {}, busFormats: {}, analogFormats: {}, rowStyles: {}, rowHeights: [],
        // Both panes share the comparison cache, released when its window closes.
        busTiles: preferComparisonTiles ? this.comparison?.busTiles : null,
        // Keep different pane widths from repeatedly resizing the same strip.
        // Firefox continues to share the main scope's buffer.
        analogStrip: linuxChromium || windowsWebKit ? {} : this.analogStrip,
        unknownStrips: (firefox || preferReadablePlot) && typeof WeakRef === 'function' ? new Map() : null,
        tileComparisonRuns: preferComparisonTiles,
        collapsedRows: new Set(),
        expandedArrayGroups: new Set(meta.rows.flatMap((row) => row.arrayGroup ? [row.arrayGroup.name] : [])),
        transientFormulaState: normalizeTransientFormulaState(transientState)
      });
      meta.rows.forEach((row) => {
        const index = row.index;
        renderer.modes[index] = renderer.isMultiWaveRow(index) ? 'analog' : display?.modes?.[index] || 'bus';
        renderer.busFormats[index] = normalizeBusFormat(display?.busFormats?.[index] || row.busFormat);
        renderer.analogFormats[index] = normalizeAnalogFormat(display?.analogFormats?.[index] || row.analogFormat,
          row.detectedMode === 'analog' ? 'float' : 'unsigned');
        renderer.rowStyles[index] = normalizeRowStyle(display?.rowStyles?.[index] || row.style);
        renderer.rowHeights[index] = display?.rowHeights?.[index] || row.rowHeight || DEFAULT_ROW_HEIGHT;
      });
      return renderer;
    }

    async buildDraftSourceContent() {
      if (this.dataDraftDirty) return this.ensureOutputBuilt();
      const result = await this.worker.call('style-source', {
        modes: Object.assign({}, this.modes),
        busFormats: clone(this.busFormats),
        analogFormats: clone(this.analogFormats),
        rowStyles: clone(this.rowStyles),
        rowHeights: this.rowHeights.slice(),
        signalNames: this.signalNames.slice()
      });
      return result.content;
    }

    restorePendingNames(nextState, matches) {
      if (!this.presentationDraftDirty || !this.meta || !nextState.sourceBindings) return;
      const names = new Map(this.meta.rows.map(row => [row.rowId, this.signalNames[row.index]]));
      const taken = new Set(nextState.sourceBindings.map(row => row.name));
      matches.forEach((index, oldIndex) => {
        const name = nextState.sourceBindings[index].name;
        const edited = names.get('source:' + oldIndex);
        if (edited == null || edited === name || (edited && taken.has(edited))) return;
        nextState.signalNames['source:' + index] = edited;
        taken.add(edited);
      });
    }

    async reloadSavedDocument(saved, options) {
      // Stage both pieces until the worker accepts the document. A local save can
      // rename signals in place, but does not change the underlying row indices.
      const source = JSON.parse(saved.content);
      const state = reconcileTransientStateWithDocument(source, options?.preserveView
        ? options.transientState : { ...this.transientFormulaState, sourceBindings: null });
      for (const id of Object.keys(state.signalNames)) {
        if (id.startsWith('source:')) delete state.signalNames[id];
      }
      const matches = options?.preserveView ? global.VisualWaveDromScopeWorkerCore.matchScopeSourceRows(
        this.transientFormulaState.sourceBindings, state.sourceBindings
      ) : null;
      if (matches) this.restorePendingNames(state, matches);
      if (options?.replacesSourceData) this.clearSampledOverrides(state);
      const prepared = await this.worker.call('prepare', {
        content: saved.content,
        parameterData: this.parameterDataFor(saved.content, source),
        transient: clone(state)
      });
      if (this.destroyed || prepared.cancelled) return null;
      this.document = saved;
      this.transientFormulaState = state;
      if (options?.preserveView) this.formulaDrafts.clear();
      else if (options?.replacesSourceData) {
        for (const row of this.meta.rows) if (!row.transient) this.formulaDrafts.delete(row.rowId);
      }
      const previousView = (options?.preserveView || options?.keepViewport) && this.meta ? {
        timeline: this.timelineState(),
        anchor: this.captureVerticalScrollAnchor(), activeRow: this.activeCursorRow,
        selection: this.columnSelection && Object.assign({}, this.columnSelection),
        presentationDirty: this.presentationDraftDirty,
        rows: this.meta.rows.map(row => ({
          index: row.index, rowId: String(row.rowId), name: String(row.sourceName == null ? row.name || '' : row.sourceName),
          sourceBusFormat: row.busFormat,
          sourceAnalogFormat: row.analogFormat,
          mode: this.modes[row.index], busFormat: this.busFormats[row.index], analogFormat: this.analogFormats[row.index],
          style: this.rowStyles[row.index], height: this.rowHeights[row.index], collapsed: this.collapsedRows.has(row.index)
        }))
      } : null;
      const previousById = new Map(), previousExtras = new Map(), remappedRows = new Map();
      // Saving a simplified copy back to this diagram changes its time axis,
      // but source row IDs (including filtered rows) still refer to the same signals.
      const rowsByOldId = previousView ? new Map() : new Map(prepared.rows.map(row => [row.rowId, row]));
      previousView?.rows.forEach(row => {
        let id = row.rowId;
        if (matches && id.startsWith('source:')) {
          const index = matches.get(Number(id.slice(7)));
          if (index == null) return;
          id = 'source:' + index;
        }
        if (id.startsWith('extra:')) previousExtras.set(row.name, row);
        previousById.set(id, row);
      });
      this.meta = prepared;
      this.resetWindowCache();
      this.adoptPreparedFormulaDefinitions();
      this.adoptPreparedMultiWaveDefinitions();
      this.logFormulaDiagnostics('reload');
      this.signalNames = this.meta.rows.map((row) => String(
        this.transientFormulaState.signalNames[row.rowId] == null
          ? (row.sourceName == null ? row.name || '' : row.sourceName)
          : this.transientFormulaState.signalNames[row.rowId]
      ));
      this.syncSignalNameMetadata();
      this.modes = {};
      this.busFormats = {};
      this.analogFormats = {};
      this.rowStyles = {};
      this.rowHeights = [];
      const collapsedRows = new Set();
      this.meta.rows.forEach((row) => {
        let previous = previousById.get(row.rowId);
        // A new imported signal can replace a temporary signal with the same name.
        if (!previous && matches && row.rowId.startsWith('source:')) {
          const name = row.sourceName ?? row.name;
          previous = previousExtras.get(name);
          previousExtras.delete(name);
        }
        if (previous) {
          remappedRows.set(previous.index, row.index);
          rowsByOldId.set(previous.rowId, row);
        }
        this.modes[row.index] = this.isMultiWaveRow(row.index) ? 'analog'
          : previous ? previous.mode : previousView ? 'bus' : row.mode;
        this.busFormats[row.index] = this.refreshedBusFormat(row.busFormat, previous?.busFormat, previous?.sourceBusFormat);
        this.analogFormats[row.index] = this.refreshedAnalogFormat(row.analogFormat, previous?.analogFormat, previous?.sourceAnalogFormat);
        this.rowStyles[row.index] = normalizeRowStyle(previous ? previous.style : row.style);
        this.rowHeights[row.index] = previous ? previous.height : (row.rowHeight || DEFAULT_ROW_HEIGHT);
        if (previous ? previous.collapsed : !previousView && this.collapsedRows.has(row.index)) collapsedRows.add(row.index);
      });
      this.collapsedRows = collapsedRows;
      this.remapSignalFilter(rowsByOldId);
      this.rebuildRowOffsets();
      this.activeCursorRow = clamp(
        previousView ? remappedRows.get(previousView.activeRow) ?? previousView.activeRow : this.activeCursorRow,
        0,
        Math.max(0, this.meta.rows.length - 1)
      );
      this.selectedPoint = null;
      this.columnSelection = null;
      this.connectionDraftStart = this.connectionHover = null;
      if (previousView) {
        const selection = previousView.selection;
        if (selection && remappedRows.has(selection.rowIndex)) {
          this.columnSelection = { ...selection, rowIndex: remappedRows.get(selection.rowIndex) };
        }
        this.syncTimeline(previousView.timeline);
        this.remapMeasurements(previousView.rows, rowsByOldId);
      } else {
        // Overwriting with sampled data replaces the time axis, not just the row values.
        const total = this.meta.totalColumns;
        this.syncTimeline({ start: 0, end: total, cursorA: 0, cursorB: total - 1,
          rangeStart: 1, rangeEnd: total, target: initialTargetPointCount(total, this.simplifyStep()) });
        this.connections = [];
        this.selectedConnectionId = '';
        this.pointLabels.restore(null);
      }
      this.resetSimplifiedOutput();
      this.lockedColumns = new Set();
      this.undoStack = [];
      this.redoStack = [];
      this.renderSignalRows(remappedRows);
      if (previousView) this.restoreVerticalScrollAnchor({
        rowIndex: remappedRows.get(previousView.anchor.rowIndex) ?? previousView.anchor.rowIndex,
        offset: previousView.anchor.offset
      });
      this.updateHistoryButtons();
      this.updateCursorControls();
      this.updateMeasurements();
      this.updateLayout();
      await this.requestWindow();
      await this.updateCursorReadout();
      this.scheduleInitialSimplify();
      return { preservedRows: remappedRows.size, presentationDirty: !!(previousView && previousView.presentationDirty) };
    }

    async receiveImportedSource(saved, transientState, comparisonPreview) {
      if (this.destroyed || saved?.name !== this.document?.name
          || saved.revision < this.document.revision) return;
      // A delayed undo/redo acknowledgement may describe the exact snapshot
      // used to open this view. Advance its revision without discarding edits.
      if (this.meta && saved.content === this.document.content
          && JSON.stringify(normalizeTransientFormulaState(transientState))
            === JSON.stringify(normalizeTransientFormulaState(this.transientFormulaState))) {
        this.document = saved;
        return;
      }
      if (this.dataDraftDirty || this.saveInFlight || this.formulaDrafts.size || this.signalNameEditor) {
        this.setStatus('来源图已更新，已保留当前编辑。请先保留草稿，再重新打开示波器。');
        return;
      }
      return this.applyImportedSource(saved, transientState, comparisonPreview);
    }

    async applyImportedSource(saved, transientState, comparisonPreview) {
      if (!saved || typeof saved.content !== 'string') {
        throw new Error('导入结果缺少波形内容');
      }
      this.closeDisplayPopover();
      this.closeStylePopover();
      const retained = await this.reloadSavedDocument(saved, { preserveView: true, transientState });
      if (this.destroyed || !retained) return;
      this.overviewBaseCache = null;
      this.persistTransientFormulaState({ comparison: false });
      this.clearDraftDirty();
      if (retained && retained.presentationDirty) this.markDraftDirty('presentation');
      // The opener already published this restore to external comparisons.
      else if (comparisonPreview) this.comparison?.sourceChanged(saved.name, null, comparisonPreview);
      else this.notifyComparisonChanged();
      this.setStatus('已同步来源波形图');
      this.log('scope-sync', {
        phase: 'import-applied',
        waveId: saved.name || '',
        rowCount: this.meta && this.meta.rows ? this.meta.rows.length : 0,
        preservedRows: retained ? retained.preservedRows : 0,
        viewRange: [this.viewStart, this.viewEnd], scrollTop: this.plotViewport.scrollTop,
        formulaCount: Object.keys(this.transientFormulaState.formulas).length
      });
    }

    clearSampledOverrides(state) {
      for (const row of this.meta.rows) {
        if (!row.rowId.startsWith('source:')) continue;
        delete state.formulas[row.rowId];
        delete state.delays[row.rowId];
      }
    }

    async saveChanges() {
      if (this.saveInFlight) return;
      if (this.signalNameEditor) this.finishSignalNameEdit(true);
      if (!this.hasUnsavedChanges()) return;
      const submittedRevision = this.draftRevision;
      const replacesSourceData = this.dataDraftDirty;
      if (replacesSourceData
          && !global.confirm('简化结果将覆盖原始采样并移除连接线。公式和偏移将保存为计算后的数值。\n要保留原图，请取消并选择“保存为展示实例”。确认覆盖吗？')) return;
      this.saveInFlight = true;
      // Destructive resampling changes the time axis; don't edit its old coordinates.
      if (replacesSourceData) this.root.inert = true;
      this.updateDraftState();
      try {
        this.setStatus('正在保存示波器修改');
        const content = await this.buildDraftSourceContent();
        const saved = await this.adapter.saveSource({ content });
        if (this.destroyed) return;
        const laterChanges = submittedRevision !== this.draftRevision || this.historyRestoreInFlight;
        if (laterChanges || this.signalNameEditor) {
          // The response acknowledges the submitted version, not the live editor.
          this.document = saved;
          const sourceRows = flattenSourceSignals(JSON.parse(saved.content).signal, []);
          rebaseScopeDraft(this.transientFormulaState,
            global.VisualWaveDromScopeWorkerCore.scopeSourceBindings(sourceRows));
          this.persistTransientFormulaState({ comparison: false });
          this.presentationDraftDirty = laterChanges;
          this.notifyComparisonChanged();
          this.setStatus(laterChanges ? '已保存提交时的内容，后续修改尚未保存' : '已保存提交时的内容');
          return;
        }
        this.root.inert = true;
        const reloaded = await this.reloadSavedDocument(saved, { replacesSourceData, keepViewport: !replacesSourceData });
        if (!reloaded) return;
        this.persistTransientFormulaState({ comparison: false });
        this.clearDraftDirty();
        this.notifyComparisonChanged();
        this.setStatus(replacesSourceData ? '简化结果已保存到原波形' : '示波器修改已保存');
        this.log('scope-save', {
          phase: 'source-saved',
          waveId: saved.name,
          replacedData: replacesSourceData
        });
      } catch (error) {
        this.setStatus('保存示波器修改失败：' + (error.message || String(error)), true);
        this.log('scope-save', {
          phase: 'source-error',
          message: error.message || String(error)
        });
      } finally {
        this.root.inert = false;
        this.saveInFlight = false;
        this.updateDraftState();
      }
    }
  }

  async function mount(adapter) {
    const view = new ScopeView(adapter || {});
    try {
      await view.mount();
      if (!view.destroyed) global.__visualWaveDromScopeView = view;
      return view;
    } catch (error) {
      const closing = view.destroyed;
      view.dispose();
      if (closing) return view;
      document.body.classList.add('scope-wave-view');
      const root = document.getElementById('scope-app') || document.body;
      const failure = document.createElement('div');
      failure.className = 'scope-fatal-error';
      failure.textContent = '示波器窗口加载失败：' + (error.message || String(error));
      root.appendChild(failure);
      if (adapter && typeof adapter.log === 'function') {
        adapter.log('scope-view', { phase: 'fatal', message: error.message || String(error) });
      }
      throw error;
    }
  }

  global.VisualWaveDromScope = { mount };
})(window);
