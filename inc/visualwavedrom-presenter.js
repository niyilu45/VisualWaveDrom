(function (root, factory) {
  'use strict';

  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.VisualWaveDromPresenter = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const MAX_DIRECT_COLUMNS = 800;
  const LIVE_INK_CHUNK_POINTS = 256;
  const LARGE_WINDOW_COLUMNS = 320;
  const CURSOR_HEADER_HEIGHT = 20;
  const MIN_SCALE = 0.05;
  const MAX_SCALE = 3;
  // Windows Chromium benefits from reusing the SVG raster during zoom.
  // On software compositors (notably Linux) forcing layers can be slower.
  const USE_WHEEL_ZOOM_LAYER = root.navigator?.userAgentData?.platform === 'Windows';
  const CHROMIUM_VERSION = Number(/(?:Chrome|Chromium)\/(\d+)/.exec(root.navigator?.userAgent || '')?.[1]) || 0;
  // Blink 104 can stall for minutes laying out a second copy of a dense page.
  // Bound the rendered cells, not the source data or the step's absolute column.
  const LEGACY_PAGE_CELLS = 48 * 1024;
  const PREVIEW_PIXELS = 5 * 1024 * 1024;
  const FIREFOX_STROKE_CHUNK = 96;
  const HISTORY_LIMIT = 100;
  const DEFAULT_STEP_TITLE = '演讲步骤';
  const POINTER_CLEAR_STORAGE_KEY = 'visualwavedrom.presenter.pointerClearMode.v1';
  const SHORTCUTS = root.VisualWaveDromPresenterShortcuts;
  const SHORTCUT_COMMANDS = [
    ['pointer', '指示', '1', 'tool'], ['pen', '画笔', '2', 'tool'],
    ['arrow', '箭头', '3', 'tool'], ['rectangle', '多边形', '4', 'tool'],
    ['eraser', '橡皮擦', 'q', 'tool'], ['text', '文字', 'w', 'tool'],
    ['focus', '聚焦', 'e', 'tool'], ['cursor-A', '游标A', 'r', 'cursor', 'A'],
    ['cursor-B', '游标B', 'a', 'cursor', 'B'], ['step-prev', '上一步', 's'],
    ['step-next', '下一步', 'd'], ['step-add', '新增步骤', 'f'],
    ['fit', '适应窗口', 'z'], ['notes', '讲解备注', 'x'],
    ['copy-image', '复制图片', 'c'], ['fullscreen', '全屏', 'v'],
    ['save', '保存演讲步骤', 'Ctrl+s'], ['undo', '撤销标注', 'Ctrl+z'],
    ['redo', '重做标注', 'Ctrl+Shift+z'], ['settings', '设置', 'Shift+1'],
    ['shape-style', '画笔与图形样式', 'Shift+2'], ['clear', '清除标注', 'Shift+3'],
    ['notes-detach', '悬浮窗显示备注', 'Shift+4'], ['notes-restore', '恢复备注', 'Shift+q'],
    ['window-prev', '上一段波形', 'Shift+w'], ['window-next', '下一段波形', 'Shift+e'],
    ['exit', '退出演讲者模式', 'Shift+r'], ['copy-full', '复制整张图片', 'Shift+a'],
    ['copy-focus', '复制聚焦区域', 'Shift+s'], ['text-done', '完成文字编辑', 'Ctrl+Enter'],
    ['copy-gif', '生成 GIF', ''], ['gif-generate', '生成并下载 GIF', ''],
    ['gif-cancel', '取消生成 GIF', ''], ['gif-download', '下载 GIF', ''],
    ['text-cancel', '取消文字编辑', ''], ['copy-close', '关闭图片复制选项', ''],
    ['focus-close', '收起聚焦配置', ''], ['shape-style-close', '收起样式设置', ''],
    ['exit-save', '保存并退出', ''], ['exit-discard', '不保存并退出', ''],
    ['exit-cancel', '取消退出', ''], ['settings-close', '关闭设置', ''],
    ['shortcuts-reset', '恢复默认快捷键', '']
  ].map(([id, label, key, attribute, value]) => ({
    id, label, key, selector: 'button[data-' + (attribute || 'action') + '="' + (value || id) + '"]'
  }));
  const DEFAULT_SHORTCUTS = Object.fromEntries(SHORTCUT_COMMANDS.map(command => [command.id, command.key]));
  const SHAPE_COLORS = [
    ['#ce2f2f', '红色'], ['#2775b8', '蓝色'], ['#19804e', '绿色'],
    ['#bf650d', '橙色'], ['#7f52b8', '紫色'], ['#263541', '深灰色']
  ];

  const ICONS = {
    settings: '<path d="M20 7h-9M14 17H5"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>',
    close: '<path d="M18 6 6 18M6 6l12 12"/>',
    fullscreen: '<path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3"/>',
    fit: '<path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3"/><path d="M9 9h6v6H9z"/>',
    notes: '<path d="M14 2H6a2 2 0 0 0-2 2v16l4-4h10a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
    image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-5-5L5 21"/>',
    save: '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h12l4 4v12a2 2 0 0 1-2 2Z"/><path d="M17 21v-8H7v8M7 3v5h8"/>',
    popout: '<path d="M15 3h6v6M10 14 21 3M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h6"/>',
    restore: '<path d="M8 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-3M21 3l-9 9m0-6v6h6"/>',
    chevronLeft: '<path d="m15 18-6-6 6-6"/>',
    chevronRight: '<path d="m9 18 6-6-6-6"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    pointer: '<path d="m3 3 7.1 17 2.4-7.5L20 10.1z"/>',
    focus: '<path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3"/>',
    pen: '<path d="m16 3 5 5M4 20l4-1L21 6a2.1 2.1 0 0 0-3-3L5 16z"/>',
    arrow: '<path d="M7 7h10v10M7 17 17 7"/>',
    rectangle: '<rect x="3" y="3" width="18" height="18" rx="2"/>',
    move: '<path d="m5 9-3 3 3 3m4-10 3-3 3 3m0 14-3 3-3-3m10-10 3 3-3 3M2 12h20M12 2v20"/>',
    text: '<path d="M4 7V4h16v3M9 20h6M12 4v16"/>',
    eraser: '<path d="m16 3 5 5a2 2 0 0 1 0 3L11 21H6l-3-3a2 2 0 0 1 0-3L13 3a2 2 0 0 1 3 0ZM8 10l7 7M11 21h10"/>',
    undo: '<path d="M3 7v6h6M3 13l4-4a7 7 0 0 1 12 5v4"/>',
    redo: '<path d="M21 7v6h-6M21 13l-4-4a7 7 0 0 0-12 5v4"/>',
    cursor: '<path d="M8 3v18M16 3v18"/><path d="m5 6 3-3 3 3M13 18l3 3 3-3"/>',
    clear: '<path d="M3 6h18M9 6V4h6v2M5 6l1 14h12l1-14M10 10v6M14 10v6"/>',
    panelClose: '<path d="m9 18 6-6-6-6"/>'
  };

  function icon(name) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" '
      + 'stroke-linejoin="round" aria-hidden="true">' + (ICONS[name] || '') + '</svg>';
  }

  function clamp(value, minimum, maximum) {
    const number = Number(value);
    if (!Number.isFinite(number)) return minimum;
    return Math.max(minimum, Math.min(maximum, number));
  }

  function cloneValue(value) {
    return value == null ? value : JSON.parse(JSON.stringify(value));
  }

  function emptyAnnotations() {
    return { focus: null, cursorA: null, cursorB: null, marks: [] };
  }

  function standardPageSize(total) {
    return total > MAX_DIRECT_COLUMNS ? LARGE_WINDOW_COLUMNS : total || 1;
  }

  function horizontalScale(source) {
    return Math.max(1, Math.min(100, Math.round(Number(source?.config?.hscale)) || 1));
  }

  function checkGifFrameSize(window, rowKeys) {
    if (window.size * Math.max(1, rowKeys.length) > 50000) throw new Error('image-too-large');
  }

  // A saved step can span several pages on a browser with a smaller SVG
  // budget. Resolve the same page for playback and GIFs, without moving ink.
  function resolveStepPage(step, total, size, cycleWidth) {
    const start = Math.trunc(clamp(step.windowStart, 0, Number.MAX_SAFE_INTEGER));
    const unchanged = { start, shift: 0 };
    const page = step.page;
    // A temporarily shortened live waveform must keep its requested start.
    if (page && (page.total !== total || page.size === size || page.start !== start
        || !Number.isSafeInteger(page.size) || page.size <= 0)) return unchanged;
    const originalSize = page ? page.size : standardPageSize(total);
    const span = Math.min(total - start, originalSize);
    if (span <= size) {
      if (span <= 0 || (page && span !== originalSize)) return unchanged;
      const widerStart = Math.min(start, Math.max(0, total - size));
      // Older steps have no page metadata. Keep their requested position
      // even if the now-wider page is clamped at the end of the waveform.
      return { start: page ? widerStart : start, shift: start - widerStart };
    }

    const { focus, marks, cursorA, cursorB } = step.annotations || emptyAnnotations();
    const inside = x => Number.isFinite(x) && x >= start && x <= start + span;
    let low, high;
    const select = (a, b = a) => {
      if (!inside(a) || !inside(b)) return false;
      low = Math.min(a, b);
      high = Math.max(a, b);
      return true;
    };
    // When zoomed, prefer the active viewport to older offscreen marks.
    const split = step.splitView;
    const left = split?.positions?.[split.active]?.left ?? step.scrollLeft;
    if (!step.fitMode && left > 0 && step.scale > 0 && cycleWidth > 0) {
      select(start + left / (step.scale * cycleWidth));
    }
    if (low == null && focus && focus.mode !== 'rows') select(focus.start.cycle, focus.end.cycle);
    if (low == null) {
      const [active, other] = step.activeCursor === 'B' ? [cursorB, cursorA] : [cursorA, cursorB];
      if (!inside(active)) select(other);
      else if (inside(other) && Math.abs(active - other) < size) select(active, other);
      else select(active);
    }
    for (let i = marks.length - 1; i >= 0 && low == null; i--) {
      const mark = marks[i];
      if (mark.kind === 'text') select(mark.anchor.cycle);
      else if (mark.kind === 'pen') select(mark.points[0]?.cycle, mark.points[mark.points.length - 1]?.cycle);
      else select(mark.start.cycle, mark.end.cycle);
    }
    if (low == null || high < start + size) return unchanged;
    const offset = Math.min(span - size, Math.round((low + high - size) / 2) - start);
    return { start: start + offset, shift: -offset };
  }

  function isShapeKind(kind) {
    return kind === 'arrow' || kind === 'rectangle';
  }

  function parsePresentation(text) {
    const state = JSON.parse(text);
    const anchorOK = (anchor) => anchor && Number.isFinite(anchor.cycle)
      && Number.isInteger(anchor.rowIndex) && typeof anchor.rowKey === 'string' && Number.isFinite(anchor.offsetY);
    if (!state || state.kind !== 'VisualWaveDromPresentation' || state.version !== 1
        || !Array.isArray(state.steps) || !state.steps.length) throw new Error('不支持的演讲步骤格式');
    state.steps.forEach((step) => {
      if (!step || typeof step.title !== 'string' || typeof step.notes !== 'string'
          || !step.annotations || !Array.isArray(step.annotations.marks)) throw new Error('演讲步骤内容无效');
      const annotations = step.annotations;
      if (['cursorA', 'cursorB'].some((key) => annotations[key] != null && !Number.isFinite(annotations[key]))) {
        throw new Error('演讲游标位置无效');
      }
      if (annotations.focus && (!['rows', 'columns', 'rectangle'].includes(annotations.focus.mode)
          || !anchorOK(annotations.focus.start) || !anchorOK(annotations.focus.end))) throw new Error('聚焦位置无效');
      annotations.marks.forEach((mark) => {
        const valid = mark && typeof mark.id === 'string' && (mark.kind === 'pen'
          ? Array.isArray(mark.points) && mark.points.every(anchorOK)
          : isShapeKind(mark.kind) ? anchorOK(mark.start) && anchorOK(mark.end)
            : mark.kind === 'text' && anchorOK(mark.anchor) && typeof mark.text === 'string');
        if (!valid) throw new Error('演讲批注内容无效');
      });
    });
    return state;
  }

  function pointSegmentDistance(point, start, end) {
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const length = dx * dx + dy * dy;
    const t = length ? clamp(((point.x - start.x) * dx + (point.y - start.y) * dy) / length, 0, 1) : 0;
    return Math.hypot(point.x - start.x - t * dx, point.y - start.y - t * dy);
  }

  function segmentsNear(a, b, c, d, radius) {
    const cross = function (p, q, r) {
      return (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
    };
    if (cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0) return true;
    return Math.min(pointSegmentDistance(a, c, d), pointSegmentDistance(b, c, d),
      pointSegmentDistance(c, a, b), pointSegmentDistance(d, a, b)) <= radius;
  }

  function formatCycle(value) {
    if (!Number.isFinite(value)) return '--';
    const rounded = Math.round(value * 2) / 2;
    return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  }

  function createSvgElement(name, attributes) {
    const element = document.createElementNS(SVG_NS, name);
    Object.keys(attributes || {}).forEach(function (key) {
      element.setAttribute(key, String(attributes[key]));
    });
    return element;
  }

  function pointsPath(points) {
    return points.map((point, index) => pathPoint(point, index ? 'L' : 'M')).join(' ');
  }

  function pathPoint(point, command) {
    return command + point.x.toFixed(2) + ' ' + point.y.toFixed(2);
  }

  function sourceTitle(source, fallback) {
    const title = source && typeof source.title === 'string' ? source.title.trim() : '';
    const head = source && source.head && typeof source.head.text === 'string'
      ? source.head.text.trim()
      : '';
    return title || head || fallback || '未命名波形图';
  }

  function sourceDescription(source) {
    return source && typeof source.description === 'string' ? source.description : '';
  }

  function prepareRenderSource(source) {
    const prepared = Object.assign({}, source || {});
    delete prepared.title;
    delete prepared.description;
    const head = prepared.head && typeof prepared.head === 'object' && !Array.isArray(prepared.head)
      ? Object.assign({}, prepared.head)
      : null;
    if (head) {
      delete head.text;
      if (Object.keys(head).length) prepared.head = head;
      else delete prepared.head;
    }
    return prepared;
  }

  function collectSignalKeys(signals, keys, occurrences) {
    if (!Array.isArray(signals)) return keys;
    signals.forEach(function (signal) {
      if (Array.isArray(signal)) {
        collectSignalKeys(signal, keys, occurrences);
        return;
      }
      if (!signal || typeof signal !== 'object') return;
      const hasChildren = Array.isArray(signal.children);
      const hasSignalField = ['name', 'wave', 'node', 'data', 'period', 'phase'].some(function (key) {
        return Object.prototype.hasOwnProperty.call(signal, key);
      });
      if (!hasChildren || hasSignalField) {
        const name = String(signal.name || '').trim();
        if (name) {
          const occurrence = occurrences.get(name) || 0;
          occurrences.set(name, occurrence + 1);
          keys.push('name:' + name + '#' + occurrence);
        } else {
          keys.push('row:' + keys.length);
        }
      }
      if (hasChildren) collectSignalKeys(signal.children, keys, occurrences);
    });
    return keys;
  }

  function alignWaveDataToCycleGrid(svg, source) {
    const geometry = root.VisualWaveDromWaveGeometry;
    if (!geometry || typeof geometry.alignDataTransitions !== 'function') return null;
    return geometry.alignDataTransitions(svg, source);
  }

  // The default skin uses local polylines, sometimes ending in a cubic.
  // Compile just this subset once per glyph. Leave other skins untouched.
  function waveStrokeTemplate(group) {
    if (!group || group.localName !== 'g' || group.attributes.length !== 1 || !group.childElementCount) return null;
    const stable = /^vvv-[2-9]$/.test(group.id);
    const crossing = /^vmv-[2-9]-[2-9]$/.test(group.id);
    const strokes = [];
    for (const path of group.children) {
      const style = path.getAttribute('class');
      const d = path.getAttribute('d');
      // Multiline data stretches the band but keeps the original stroke width.
      const fixed = path.style.vectorEffect === 'non-scaling-stroke' && path.style.length === 1;
      const fill = (stable || crossing) && /^s(?:[7-9]|1[0-4])$/.test(style);
      if (path.localName !== 'path' || (!fill && !/^s(?:[1-4]|6)$/.test(style)) || path.attributes.length !== (fixed ? 3 : 2)
          || !/^[Mm]-?[\d.]+,-?[\d.]+(?: -?[\d.]+,-?[\d.]+)+(?: [Cc](?: -?[\d.]+,-?[\d.]+){3})?(?: z)?$/.test(d)) return null;
      // The stock X contains its right fill before its left. Visit them in
      // spatial order so two adjacent cells of the same color stay distinct.
      if (fill) {
        const piece = stable && d === 'M20,20 0,20 0,0 20,0' ? 'flat'
          : crossing && d === 'M3,0 0,0 0,20 3,20 6,10 z' ? 'left'
          : crossing && d === 'M9,0 20,0 20,20 9,20 6,10 z' ? 'right' : '';
        if (piece) {
          const stroke = { key: 'fill:' + style + (fixed ? ':fixed' : ''), layer: 0, path, piece };
          if (piece === 'left') strokes.unshift(stroke);
          else strokes.push(stroke);
          continue;
        }
      }
      let relative = d[0] === 'm';
      const parts = d.slice(1).split(' ').map((token, index) => {
        if (token === 'C' || token === 'c') relative = token === 'c';
        if (!token.includes(',') || (index && relative)) return token;
        const comma = token.indexOf(',');
        return { x: Number(token.slice(0, comma)), tail: token.slice(comma) };
      });
      if (d[0] === 'm') parts.splice(1, 0, 'l');
      // The crossing overlaps the preceding block with the opposite winding.
      // Keep these fills separate so a nonzero fill can't cut holes in the bus.
      const layer = fill ? (crossing ? 1 : 0) : 2;
      strokes.push({ key: layer + ':' + style + (fixed ? ':fixed' : ''), layer, path, parts });
    }
    // Only join the two standard outlines. Keep custom glyphs and fills intact.
    if ((stable || crossing) && strokes.length >= 2) {
      const a = strokes[strokes.length - 2], b = strokes[strokes.length - 1];
      if (a.key === b.key && a.path.getAttribute('class') === 's1'
          && a.path.getAttribute('d') === (stable ? 'm0,20 20,0' : 'm0,0 3,0 6,20 11,0')
          && b.path.getAttribute('d') === (stable ? 'M0,0 20,0' : 'M0,20 3,20 9,0 20,0')) {
        a.key += ':bus';
        a.bus = true;
        a.crossing = crossing;
        strokes.pop();
      }
    }
    return strokes;
  }

  // Trace both rails through consecutive 20-unit glyphs. At a crossing the
  // upper rail becomes the lower one. Never connect across a gap.
  function busOutline(segments) {
    const paths = [];
    let top, bottom, end;
    for (const { x, crossing } of segments) {
      if (x !== end) {
        if (top) paths.push(top, 'H' + end, bottom, 'H' + end);
        top = 'M' + x + ',0';
        bottom = 'M' + x + ',20';
      }
      if (crossing) {
        const turn = 'H' + (x + 3) + 'l6,';
        [top, bottom] = [bottom + turn + '-20', top + turn + '20'];
      }
      end = x + 20;
    }
    paths.push(top, 'H' + end, bottom, 'H' + end);
    return paths.join('');
  }

  // Merge only flat seams, never the two pointed ends of a bus crossing.
  // The shifted last flat glyph can overlap the preceding flat by 6 units.
  function addBusFill(segments, x, piece) {
    const leftTip = piece === 'right';
    const rightTip = piece === 'left';
    const start = x + (leftTip ? 6 : 0);
    const end = x + (rightTip ? 6 : 20);
    const prev = segments[segments.length - 1];
    if (prev && !prev.rightTip && !leftTip && start <= prev.end && start >= prev.start && end >= prev.end) {
      prev.end = end;
      prev.rightTip = rightTip;
    } else {
      segments.push({ start, end, leftTip, rightTip });
    }
  }

  function busFill({ start, end, leftTip, rightTip }) {
    const left = leftTip ? start + 3 : start;
    const right = rightTip ? end - 3 : end;
    return 'M' + left + ',0H' + right + (rightTip ? 'l3,10 -3,10' : 'V20')
      + 'H' + left + (leftTip ? 'l-3,-10Z' : 'Z');
  }

  function waveGlyph(node, next) {
    const transform = node.getAttribute('transform') || '';
    if (node.localName === 'use' && node.attributes.length === (transform ? 2 : 1)) {
      const id = node.href.baseVal;
      if (!transform) return { id, offset: 0 };
      const pos = /^translate\((\d+)\)( translate\(-6 0\))?$/.exec(transform);
      if (pos && !pos[2]) return { id, offset: Number(pos[1]) };
      if (pos && /^#(?:vmv-[2-9]-|vvv-)[2-9]$/.test(id)) return { id, offset: Number(pos[1]) - 6 };
    }
    // alignDataTransitions fills the 6-unit gap with a clipped stable glyph.
    // Its clipped part lies entirely inside the next identical 20-unit block.
    if (node.localName === 'g' && node.classList.contains('vwd-data-transition-tail')
        && node.childElementCount === 1 && next?.localName === 'use') {
      const part = node.firstElementChild;
      const x = Number(/^translate\((\d+)\)$/.exec(transform)?.[1]);
      const id = next.href.baseVal;
      if (part.localName === 'use' && part.href.baseVal === id && /^#vvv-[2-9]$/.test(id)
          && part.getAttribute('transform') === 'translate(14 0)' && next.getAttribute('transform') === 'translate(' + (x + 20) + ')') {
        return { id, offset: x + 14 };
      }
    }
    return null;
  }

  // A large read-only presentation can otherwise repaint tens of thousands
  // of SVG instances per pane. Batch the paths without rasterizing the text.
  function batchWaveStrokes(svg) {
    const templates = new Map();
    const chunk = svg.__vwdStrokeChunk || Infinity;
    for (const draw of svg.querySelectorAll('g[id^="wavelane_draw_"]')) {
      if (draw.childElementCount < 32) continue;
      const children = Array.from(draw.children);
      const output = [];
      const paths = new Map();
      let start = 0;
      function flush(end) {
        if (end - start < 16) {
          for (let i = start; i < end; i++) output.push(children[i]);
        } else {
          for (const { path, segments, bus, piece } of Array.from(paths.values()).sort((a, b) => a.layer - b.layer)) {
            if (!bus && !piece && segments.length > chunk) {
              for (let i = 0; i < segments.length; i += chunk) {
                const section = path.cloneNode(false);
                section.setAttribute('d', segments.slice(i, i + chunk).join(''));
                output.push(section);
              }
              continue;
            }
            const combined = path.cloneNode(false);
            combined.setAttribute('d', bus ? busOutline(segments) : piece ? segments.map(busFill).join('') : segments.join(''));
            output.push(combined);
          }
        }
        paths.clear();
      }
      children.forEach((node, index) => {
        const glyph = waveGlyph(node, children[index + 1]);
        const id = glyph?.id || '';
        if (id.startsWith('#') && !templates.has(id)) templates.set(id, waveStrokeTemplate(svg.getElementById(id.slice(1))));
        const strokes = templates.get(id);
        if (!strokes) {
          flush(index);
          output.push(node);
          start = index + 1;
          return;
        }
        const offset = glyph.offset;
        for (const { key, layer, path, parts, bus, crossing, piece } of strokes) {
          if (!paths.has(key)) paths.set(key, { layer, path, bus, piece, segments: [] });
          if (piece) {
            addBusFill(paths.get(key).segments, offset, piece);
            continue;
          }
          if (bus) {
            paths.get(key).segments.push({ x: offset, crossing });
            continue;
          }
          let data = 'M';
          for (const part of parts) data += (typeof part === 'string' ? part : (offset + part.x) + part.tail) + ' ';
          paths.get(key).segments.push(data);
        }
      });
      flush(children.length);
      if (output.length < children.length) draw.replaceChildren(...output);
    }
  }

  // Give each number an absolute x (a separate SVG text chunk). Short
  // runs avoid the cost of reshaping an entire row on every zoom in Firefox.
  function batchNumericLabels(svg) {
    const ns = svg.namespaceURI;
    let packed = 0, cells = 0;
    for (const draw of svg.querySelectorAll('g[id^="wavelane_draw_"]')) {
      const labels = draw.querySelectorAll('text[data-vwd-cell]');
      cells += labels.length;
      if (draw.childElementCount < 32) continue;
      let group, count, transform, y;
      const runs = [];
      for (const label of labels) {
        const child = label.firstChild;
        const matrix = label.getAttribute('transform');
        const baseline = label.getAttribute('y');
        // Keep styled parameters, multiline data, and individually scaled
        // values as separate nodes, including their whitespace and hints.
        if (!child || child.nextSibling || label.attributes.length !== (matrix ? 6 : 5)
            || (child.nodeType !== 3 && (child.localName !== 'tspan' || child.hasAttributes()
              || child.childElementCount)) || !plainNumber(child.textContent)) {
          group = null;
          continue;
        }
        const span = child.nodeType === 3 ? document.createElementNS(ns, 'tspan') : child;
        span.setAttribute('x', label.getAttribute('x'));
        span.setAttribute('data-vwd-cell', label.getAttribute('data-vwd-cell'));
        if (child !== span) span.appendChild(child);
        if (!group || count >= 48 || matrix !== transform || baseline !== y) {
          // In WebKit appending spans to live <text> repeatedly reshapes the
          // whole run. Assemble it offscreen and keep its original paint order.
          group = label.cloneNode(false);
          runs.push([label, group]);
          group.removeAttribute('data-vwd-cell');
          transform = matrix;
          y = baseline;
          count = 0;
        } else {
          label.remove();
        }
        group.appendChild(span);
        count++;
        packed++;
      }
      for (const [label, run] of runs) label.replaceWith(run);
    }
    return { packed, cells };
  }

  // Compare the raw source too: a parameter expression can look identical to
  // a literal number on screen, but changes its hints and future updates.
  function sameNumericLayout(before, after) {
    if (before === after) return true;
    if (!before || !after || typeof before !== 'object' || typeof after !== 'object') return false;
    if (Array.isArray(before) || Array.isArray(after)) {
      return Array.isArray(before) && Array.isArray(after) && before.length === after.length
        && before.every((value, i) => sameNumericLayout(value, after[i]));
    }
    if (before.scope || before.children) return false;
    const keys = Object.keys(before);
    if (keys.length !== Object.keys(after).length) return false;
    for (const key of keys) {
      const left = before[key], right = after[key];
      if (left === right) continue;
      if (key === 'signal') {
        if (!sameNumericLayout(left, right)) return false;
      } else if (key === 'data' && typeof before.wave === 'string'
          && Array.isArray(left) && Array.isArray(right) && left.length === right.length) {
        for (let i = 0; i < left.length; i++) {
          if (left[i] === right[i]) continue;
          if (!plainNumber(left[i]) || !plainNumber(right[i])) return false;
        }
      } else if (JSON.stringify(left) !== JSON.stringify(right)) return false;
    }
    return true;
  }

  function plainNumber(value) {
    return typeof value === 'string' && /^[-+]?\d+(?:\.\d+)?$/.test(value);
  }

  function updateNumericLabels(svg, previous, next) {
    if (previous.start !== next.start || previous.end !== next.end
        || previous.rows.length !== next.rows?.length) return false;
    const geometry = root.VisualWaveDromWaveGeometry;
    const changes = [];
    for (let row = 0; row < previous.rows.length; row++) {
      const left = previous.rows[row].signal.data;
      const right = next.rows[row].signal.data;
      if (!Array.isArray(left)) continue;
      if (!Array.isArray(right) || left.length !== right.length) return false;
      let cells;
      for (let i = 0; i < left.length; i++) {
        if (left[i] === right[i]) continue;
        if (changes.length >= 64 || !plainNumber(left[i]) || !plainNumber(right[i])) return false;
        cells ||= svg.querySelector('g[id^="wavelane_draw_' + row + '_"]')?.querySelectorAll('[data-vwd-cell]');
        if (cells?.length !== left.length) return false;
        const cell = cells[i];
        if (cell.localName !== 'tspan' || cell.firstChild?.nodeType !== 3 || cell.firstChild.nextSibling
            || cell.firstChild.data !== left[i] || cell.parentNode.hasAttribute('textLength')) return false;
        changes.push({ cell, value: right[i] });
      }
    }
    // Measure independent labels, not a whole packed <text> run (WebKit).
    // No visible cell changes until every new value fits the existing layout.
    if (!changes.length) return true;
    const probes = [];
    // Mutating the referenced SVG for a measurement also rebuilds the split
    // pane's <use> tree. Measure in a sibling with the same skin and viewport.
    const sample = svg.cloneNode(false);
    sample.removeAttribute('id');
    sample.style.position = 'absolute';
    sample.style.visibility = 'hidden';
    svg.after(sample);
    try {
      for (const { cell, value } of changes) {
        const group = cell.parentNode;
        const probe = group.cloneNode(false);
        probe.removeAttribute('transform');
        probe.setAttribute('x', cell.getAttribute('x'));
        const [left, right, ...gaps] = cell.getAttribute('data-vwd-cell').split(' ').map(Number);
        probe.__vwdDataWidth = geometry.labelArea(left, right, gaps).width;
        probe.textContent = value;
        sample.appendChild(probe);
        probes.push(probe);
      }
      geometry.fitDataLabels(probes);
      if (probes.some((probe, i) => probe.hasAttribute('textLength')
          || probe.getAttribute('transform') !== changes[i].cell.parentNode.getAttribute('transform'))) return false;
    } finally {
      sample.remove();
    }
    for (const { cell, value } of changes) cell.firstChild.data = value;
    return true;
  }

  // WebKit can return the entire text run for tspan.getBBox(). Only in
  // the export copy, restore independent labels inside the selected columns
  // before measuring them. Read all lane matrices before modifying the SVG.
  function unpackFocusLabels(svg, focus) {
    const spans = svg.querySelectorAll('tspan[data-vwd-cell]');
    if (!spans.length) return;
    const matrices = new Map();
    for (const span of spans) {
      const draw = span.parentNode.parentNode;
      if (!matrices.has(draw)) matrices.set(draw, draw.getCTM());
    }
    for (const span of spans) {
      const group = span.parentNode;
      const m = matrices.get(group.parentNode);
      const cell = span.getAttribute('data-vwd-cell');
      const [left, right] = cell.split(' ', 2).map(Number);
      if (m && (m.e + m.a * right <= focus.x || m.e + m.a * left >= focus.x + focus.width)) {
        span.remove();
      } else {
        const label = group.cloneNode(false);
        label.setAttribute('x', span.getAttribute('x'));
        label.setAttribute('data-vwd-cell', cell);
        span.removeAttribute('x');
        span.removeAttribute('data-vwd-cell');
        label.appendChild(span);
        group.before(label);
      }
      if (!group.firstChild) group.remove();
    }
  }

  // Reserve space once per fresh SVG. Keep the group transform on the
  // referenced element so frozen group names move with the lanes too.
  function reserveCursorHeader(svg) {
    const waves = svg.querySelector('g[id^="waves_"]');
    const view = svg.viewBox.baseVal;
    if (!waves || !view.height) return;
    const height = view.height + CURSOR_HEADER_HEIGHT;
    for (const node of waves.children) {
      if (node.localName === 'rect') node.setAttribute('height', height);
      else if (node.localName === 'g') {
        node.setAttribute('transform', 'translate(0 ' + CURSOR_HEADER_HEIGHT + ') ' + (node.getAttribute('transform') || ''));
      }
    }
    svg.setAttribute('viewBox', [view.x, view.y, view.width, height].join(' '));
    svg.setAttribute('height', height);
  }

  function getSvgMetrics(svg) {
    const viewBox = svg && svg.viewBox && svg.viewBox.baseVal;
    let width = viewBox && viewBox.width > 0 ? viewBox.width : parseFloat(svg && svg.getAttribute('width'));
    let height = viewBox && viewBox.height > 0 ? viewBox.height : parseFloat(svg && svg.getAttribute('height'));
    if ((!Number.isFinite(width) || !Number.isFinite(height)) && svg && typeof svg.getBBox === 'function') {
      try {
        const box = svg.getBBox();
        if (!Number.isFinite(width)) width = box.width;
        if (!Number.isFinite(height)) height = box.height;
      } catch (_error) { /* use fallbacks below */ }
    }
    width = Math.max(1, Number(width) || 1);
    height = Math.max(1, Number(height) || 1);
    return {
      x: viewBox && Number.isFinite(viewBox.x) ? viewBox.x : 0,
      y: viewBox && Number.isFinite(viewBox.y) ? viewBox.y : 0,
      width: width,
      height: height
    };
  }

  function getElementBounds(element) {
    if (!element || typeof element.getBBox !== 'function' || typeof element.getCTM !== 'function') return null;
    try {
      const box = element.getBBox();
      const matrix = element.getCTM();
      if (!matrix) return null;
      const points = [
        new DOMPoint(box.x, box.y).matrixTransform(matrix),
        new DOMPoint(box.x + box.width, box.y).matrixTransform(matrix),
        new DOMPoint(box.x, box.y + box.height).matrixTransform(matrix),
        new DOMPoint(box.x + box.width, box.y + box.height).matrixTransform(matrix)
      ];
      const xs = points.map(function (point) { return point.x; });
      const ys = points.map(function (point) { return point.y; });
      const left = Math.min.apply(Math, xs);
      const right = Math.max.apply(Math, xs);
      const top = Math.min.apply(Math, ys);
      const bottom = Math.max.apply(Math, ys);
      return { x: left, y: top, width: right - left, height: bottom - top };
    } catch (_error) {
      return null;
    }
  }

  function unionBounds(bounds, fallback) {
    const valid = bounds.filter(Boolean);
    if (!valid.length) return Object.assign({}, fallback);
    const left = Math.min.apply(Math, valid.map(function (item) { return item.x; }));
    const right = Math.max.apply(Math, valid.map(function (item) { return item.x + item.width; }));
    const top = Math.min.apply(Math, valid.map(function (item) { return item.y; }));
    const bottom = Math.max.apply(Math, valid.map(function (item) { return item.y + item.height; }));
    return { x: left, y: top, width: right - left, height: bottom - top };
  }

  function getLaneGroups(svg) {
    return Array.prototype.slice.call(svg.querySelectorAll('g[id^="wavelane_"]'))
      .filter(function (group) { return /^wavelane_\d+_\d+$/.test(group.id); })
      .sort(function (left, right) {
        return parseInt(left.id.match(/^wavelane_(\d+)_/)[1], 10)
          - parseInt(right.id.match(/^wavelane_(\d+)_/)[1], 10);
      });
  }

  function buttonMarkup(action, iconName, label, title, extraClass) {
    return '<button type="button" class="presenter-button ' + (extraClass || '')
      + '" data-action="' + action + '" title="' + title + '">'
      + icon(iconName) + '<span>' + label + '</span></button>';
  }

  // A zoom preview only skips whole runs. A focus export can trim the
  // individual cells too, using the same coordinates as unpackFocusLabels.
  function cloneBandLabel(text, crop, drawMatrix) {
    const single = drawMatrix && text.getAttribute('data-vwd-cell');
    const first = single || text.firstElementChild?.getAttribute('data-vwd-cell');
    const last = single || text.lastElementChild?.getAttribute('data-vwd-cell');
    if (!first || !last) return text.cloneNode(true);
    const matrix = drawMatrix || text.getCTM();
    if (!matrix || !(matrix.a > 0) || matrix.b || matrix.c) return text.cloneNode(true);
    const left = matrix.e + Number(first.split(' ')[0]) * matrix.a;
    const right = matrix.e + Number(last.split(' ')[1]) * matrix.a;
    const limit = crop.x + crop.width;
    if (left > limit || right < crop.x) return null;
    if (!drawMatrix || single || (left >= crop.x && right <= limit)) return text.cloneNode(true);

    const run = text.cloneNode(false);
    for (const span of text.children) {
      const cell = span.getAttribute('data-vwd-cell');
      if (!cell) return text.cloneNode(true);
      const [start, end] = cell.split(' ', 2).map(Number);
      if (matrix.e + end * matrix.a <= crop.x) continue;
      if (matrix.e + start * matrix.a >= limit) break;
      run.appendChild(span.cloneNode(true));
    }
    return run.firstChild ? run : null;
  }

  // Clone the portion needed by a zoom preview or focus export, keeping the
  // SVG paint order and the shared definitions for glyphs, arcs and groups.
  function cloneWaveBand(node, first, end, crop, keepNames = false) {
    if (node.localName !== 'svg' && !/^(waves|lanes|wavegaps)_/.test(node.id)
        && !(crop && /^wavelane_/.test(node.id))) return node.cloneNode(true);
    const copy = node.cloneNode(false);
    let drawMatrix;
    for (const child of node.children) {
      const row = /^(wavelane|wavegap|wavelane_draw)_(\d+)_/.exec(child.id);
      if (row && (+row[2] < first || +row[2] >= end)) {
        // An export needs the original row indices, heights and name widths
        // to place annotations. Keep the empty drawing group for measurement.
        if (!keepNames || row[1] === 'wavegap') continue;
        if (row[1] === 'wavelane_draw') {
          copy.appendChild(child.cloneNode(false));
          continue;
        }
      }
      if (crop && child.localName === 'text' && (child.firstElementChild?.hasAttribute('data-vwd-cell')
          || (keepNames && child.hasAttribute('data-vwd-cell')))) {
        if (keepNames) drawMatrix ||= node.getCTM();
        const label = cloneBandLabel(child, crop, drawMatrix);
        if (label) copy.appendChild(label);
      } else {
        copy.appendChild(cloneWaveBand(child, first, end, crop, keepNames));
      }
    }
    return copy;
  }

  function cloneFocusWave(view, bounds) {
    const lanes = view.laneBounds;
    if (!bounds || !lanes.length || lanes.some(lane => !lane)) return view.svg.cloneNode(true);
    // Keep one neighboring row for strokes and the extra margin around names.
    let first = 0, end = lanes.length;
    while (first < end && lanes[first].y + lanes[first].height < bounds.y) first++;
    while (end > first && lanes[end - 1].y > bounds.y + bounds.height) end--;
    return cloneWaveBand(view.svg, first - 1, end + 1, bounds, true);
  }

  async function paintZoomArea(view, box, scale, job) {
    const { svg, laneBounds: lanes } = view;
    const canvas = document.createElement('canvas');
    job.buffers.push(canvas);
    const width = canvas.width = Math.max(1, Math.floor(box.width * scale));
    const height = canvas.height = Math.max(1, Math.floor(box.height * scale));
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    const unit = box.height / height;
    const serializer = new XMLSerializer();
    const language = svg.getAttribute('lang') || svg.getAttribute('xml:lang') || svg.ownerDocument.documentElement.lang;
    // Multiline rows lock the stroke to the SVG viewport. For a raster
    // preview that viewport is in bitmap pixels, not the original SVG units.
    const widths = new Map();
    for (const shape of svg.querySelectorAll('defs [style*="non-scaling-stroke"]')) {
      const key = shape.getAttribute('class');
      if (!key || widths.has(key)) continue;
      const stroke = root.getComputedStyle(shape);
      widths.set(key, stroke.stroke === 'none' ? null : parseFloat(stroke.strokeWidth) / unit);
    }
    let top = 0;
    const crop = box.width < view.svgMetrics.width ? box : null;
    const localPreview = crop || view.detailZoomOnly;
    const batch = job.motion ? lanes.length : localPreview ? 8 : 4;
    for (let first = 0; first < lanes.length && top < height; first += batch) {
      const end = Math.min(first + batch, lanes.length);
      const bottom = end === lanes.length ? height : Math.min(height, Math.round((lanes[end].y - 5 - box.y) / unit));
      if (bottom <= top) continue;
      await new Promise(resolve => {
        if (localPreview) setTimeout(resolve, 0);
        else if (root.requestIdleCallback) root.requestIdleCallback(resolve, { timeout: 150 });
        else setTimeout(resolve, 16);
      });
      if (job.cancelled) return;
      const band = job.motion ? svg.cloneNode(true) : cloneWaveBand(svg, first, end, crop);
      // Standalone SVG images otherwise lose the page's fallback font selection.
      if (language) {
        band.setAttribute('lang', language);
        band.setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:lang', language);
      }
      if (widths.size) {
        for (const shape of band.querySelectorAll('[style*="non-scaling-stroke"]')) {
          const stroke = widths.get(shape.getAttribute('class'));
          if (Number.isFinite(stroke)) shape.style.strokeWidth = stroke + 'px';
        }
      }
      band.style.cssText = 'text-rendering:geometricPrecision';
      band.setAttribute('width', width);
      band.setAttribute('height', bottom - top);
      band.setAttribute('viewBox', [box.x, box.y + top * unit, box.width, (bottom - top) * unit].join(' '));
      band.setAttribute('preserveAspectRatio', 'none');
      const xml = serializer.serializeToString(band);
      const url = URL.createObjectURL(new Blob([xml], { type: 'image/svg+xml' }));
      try {
        const image = new Image();
        image.src = url;
        await image.decode();
        if (job.cancelled) return;
        ctx.drawImage(image, 0, top);
      } finally {
        URL.revokeObjectURL(url);
      }
      top = bottom;
    }
    return canvas;
  }

  async function buildZoomPreview(view, preview) {
    const box = view.svgMetrics;
    const scale = Math.min(0.75, 8192 / Math.max(box.width, box.height),
      Math.sqrt(PREVIEW_PIXELS / (box.width * box.height)));
    if (scale < 0.1) return null;
    const canvas = await paintZoomArea(view, box, scale, preview);
    if (!canvas) return null;
    // Both panes share one decoded image. Never swap in a partial preview.
    const blob = await new Promise(resolve => canvas.toBlob(resolve));
    canvas.width = 0;
    if (!blob || view.zoomPreview !== preview) return;
    const url = URL.createObjectURL(blob);
    try {
      const images = [new Image(), new Image()];
      for (const image of images) {
        image.className = 'presenter-zoom-preview';
        image.alt = '';
        image.src = url;
      }
      await Promise.all(images.map(image => image.decode()));
      return { images, scale };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  // At reading scale, prepare only the visible parts of the page. Both
  // panes together have the same pixel budget as the overview.
  function zoomArea({ viewport, surfaceOrigin }, scale, box, pad, margin = 0) {
    const x = viewport.scrollLeft - surfaceOrigin.left;
    const y = viewport.scrollTop - surfaceOrigin.top;
    const width = viewport.clientWidth, height = viewport.clientHeight;
    const padX = Math.max(pad, width * margin), padY = Math.max(pad, height * margin);
    const left = Math.max(0, (x - padX) / scale);
    const top = Math.max(0, (y - padY) / scale);
    const right = Math.min(box.width, (x + width + padX) / scale);
    const bottom = Math.min(box.height, (y + height + padY) / scale);
    return { left, top, right, bottom, x: left + box.x, y: top + box.y, width: right - left, height: bottom - top };
  }

  function coversZoomArea(view, panes, requiredScale = view.scale) {
    const detail = view.zoomDetail;
    if (!detail?.images || panes.length !== detail.areas.length) return false;
    // If the local crop is at least as sharp as the motion preview, keep
    // using it through the gesture, even when we hit the upper zoom limit.
    const moving = view.wheelZoomTimer && view.motionZoomEnabled;
    if (requiredScale > detail.maxScale && !(moving && detail.scale >= 0.5)) return false;
    return panes.every((pane, index) => {
      const area = detail.areas[index];
      const rect = zoomArea(pane, view.scale, view.svgMetrics, 0);
      return rect.left >= area.left && rect.top >= area.top && rect.right <= area.right && rect.bottom <= area.bottom;
    });
  }

  // An uncached viewport keeps moving during a fast gesture. Decode the
  // bounded page once, not a series of crops that are obsolete on arrival.
  async function buildMotionPreview(view, job, count) {
    const box = view.svgMetrics;
    const scale = Math.min(0.5, 8192 / Math.max(box.width, box.height),
      Math.sqrt(PREVIEW_PIXELS / (box.width * box.height * count)));
    if (scale < 0.25) return;
    const canvas = await paintZoomArea(view, box, scale, job);
    if (!canvas || job.cancelled) return;
    canvas.className = 'presenter-zoom-preview';
    if (count === 2) {
      const mirror = canvas.cloneNode(false);
      job.buffers.push(mirror);
      mirror.getContext('2d', { alpha: false }).drawImage(canvas, 0, 0);
    }
    const full = { left: 0, top: 0, right: box.width, bottom: box.height };
    Object.assign(job, { images: job.buffers, areas: Array(count).fill(full), scale, maxScale: MAX_SCALE });
  }

  async function buildZoomDetail(view, detail) {
    const panes = view.split ? view.split.visiblePanes() : [view];
    // Reversing at the zoom limit can reveal more than 60 px on a large display.
    const margin = view.detailZoomOnly ? 0.055 : 0;
    const areas = panes.map(pane => zoomArea(pane, view.scale, view.svgMetrics, 60, margin));
    if (areas.some(a => a.width <= 0 || a.height <= 0)) return;
    const density = view.scale * root.devicePixelRatio;
    const pixels = areas.reduce((sum, a) => sum + a.width * a.height, 0);
    const scale = Math.min(density * 2.25, Math.sqrt(PREVIEW_PIXELS / pixels));
    // At high DPI the screen alone can exceed the bitmap budget. Allow a
    // reduced motion preview for logic traces, but not for dense numbers.
    const minScale = view.detailZoomOnly ? Math.min(density, view.scale * 0.75) : density;
    if (scale < minScale || areas.some(a => Math.max(a.width, a.height) * scale > 8192)) return;
    const maxScale = Math.max(scale * 1.2 / root.devicePixelRatio, view.detailZoomOnly ? view.scale * 1.75 : 0);
    const images = await Promise.all(areas.map(async area => {
      const canvas = await paintZoomArea(view, area, scale, detail);
      if (!canvas) return;
      canvas.className = 'presenter-zoom-preview';
      for (const key of ['left', 'top', 'width', 'height']) canvas.style[key] = area[key] + 'px';
      return canvas;
    }));
    if (!detail.cancelled) Object.assign(detail, { areas, scale, maxScale, images });
  }

  function discardPreview(job) {
    if (!job) return;
    job.cancelled = true;
    clearTimeout(job.timer);
    for (const canvas of job.buffers || []) canvas.width = 0;
  }

  class PresenterView {
    constructor(adapter) {
      this.adapter = adapter || {};
      this.log = typeof this.adapter.log === 'function' ? this.adapter.log : function () {};
      this.alignRenderedWave = this.adapter.alignRenderedWave || alignWaveDataToCycleGrid;
      this.document = null;
      this.source = null;
      this.renderSource = null;
      this.metrics = { maxWaveLength: 0, signalCount: 0 };
      this.renderWindow = null;
      this.windowStart = 0;
      this.windowSize = 0;
      this.scale = 1;
      this.fitMode = true;
      this.svg = null;
      this.svgMetrics = null;
      this.plotBounds = null;
      this.laneBounds = [];
      this.rowKeys = [];
      this.rowKeyIndices = new Map();
      this.frozenLabelData = [];
      this.frozenLabelNodes = [];
      this.frozenLabelView = null;
      this.frozenLabelsActive = false;
      this.focusLayer = null;
      this.viewportFrame = 0;
      this.wheelZoomFrame = 0;
      this.pendingWheelZoom = null;
      this.wheelZoomTimer = 0;
      this.split = null;
      this.tool = '';
      this.activeCursor = 'A';
      this.annotations = emptyAnnotations();
      this.focusEnabled = false;
      this.focusMode = 'rows';
      this.undoStack = [];
      this.redoStack = [];
      this.markSequence = 0;
      this.markGeometry = new Map();
      this.selectedMarkId = null;
      this.markPick = null;
      this.shapeStyles = {
        arrow: { color: SHAPE_COLORS[0][0], width: 3 },
        rectangle: { color: SHAPE_COLORS[0][0], width: 3 }
      };
      this.penColor = SHAPE_COLORS[0][0];
      this.lastHistoryEdit = null;
      this.annotationFrame = 0;
      this.laserFrame = 0;
      this.laserPosition = null;
      this.pointerClearMode = 'single';
      try {
        if (root.localStorage.getItem(POINTER_CLEAR_STORAGE_KEY) === 'double') this.pointerClearMode = 'double';
      } catch (_error) { /* storage may be unavailable in local-file mode */ }
      this.pointerStrokes = [];
      this.pointerStroke = [];
      this.pointerStrokeFrame = 0;
      this.pointerInk = null;
      this.pointerStrokeColor = this.penColor;
      this.textEdit = null;
      this.annotationTextMetrics = null;
      this.steps = [];
      this.stepIndex = -1;
      this.stepTitleEdit = null;
      this.notesDirty = false;
      this.notesWindow = null;
      this.notesWindowOpening = false;
      this.pendingNotesView = null;
      this.copying = false;
      this.copySequence = 0;
      this.gifController = null;
      this.gifResult = null;
      this.gifResultUrl = '';
      this.savedPresentation = '';
      this.unconfirmedPresentation = null;
      this.savedSignature = null;
      this.saving = false;
      this.savePromise = null;
      this.savingSignature = null;
      this.allowClose = false;
      this.closeTimer = 0;
      this.beforeUnloadAttached = false;
      this.eventsBound = false;
      this.shortcutBindings = SHORTCUTS ? SHORTCUTS.read(DEFAULT_SHORTCUTS) : Object.assign({}, DEFAULT_SHORTCUTS);
      this.shortcutChannel = null;
      this.boundShortcutStorage = (event) => {
        if (SHORTCUTS && (event.key === SHORTCUTS.storageKey || event.key === null)) {
          this.shortcutBindings = SHORTCUTS.read(DEFAULT_SHORTCUTS);
          this.refreshShortcutUI();
        }
      };
      this.sourceDescription = '';
      this.drag = null;
      this.renderSequence = 0;
      this.toastTimer = 0;
      this.fullscreenTimer = 0;
      this.liveTimer = 0;
      this.controlsTimer = 0;
      this.resizeObserver = null;
      this.resizeFrame = 0;
      this.titleResizePending = false;
      this.viewportResizePending = false;
      this.destroyed = false;
      this.boundKeydown = this.handleKeydown.bind(this);
      this.boundFullscreen = this.handleFullscreenChange.bind(this);
      this.boundActivity = this.noteActivity.bind(this);
      this.boundOutside = this.handleOutsidePointerDown.bind(this);
      this.boundBeforeUnload = this.handleBeforeUnload.bind(this);
      this.boundStageBlur = () => {
        // A release in another window may never reach the captured element.
        this.finishGesture(false);
        this.hideLaser();
      };
      this.boundVisibility = () => {
        if (document.hidden) this.boundStageBlur();
      };
    }

    async mount() {
      this.buildShell();
      this.bindEvents();
      this.setStageMessage('正在准备演讲画面...', '正在读取当前波形');
      try {
        const documentSnapshot = await this.adapter.getDocument();
        await this.updateDocument(documentSnapshot, { initial: true });
      } catch (error) {
        this.setStageMessage(
          '请返回波形库确认波形仍然存在，然后重新打开演讲者模式。',
          '演讲画面加载失败：' + (error && error.message ? error.message : String(error))
        );
        throw error;
      } finally {
        const bootstrap = document.getElementById('presenter-bootstrap');
        if (bootstrap) bootstrap.hidden = true;
      }
      root.__visualWaveDromPresenterView = this;
      return this;
    }

    buildShell() {
      const existing = document.getElementById('presenter-app');
      if (existing) existing.remove();
      const app = document.createElement('section');
      app.id = 'presenter-app';
      app.className = 'presenter-app';
      app.innerHTML = ''
        + '<header class="presenter-topbar">'
        + '  <div class="presenter-title-block">'
        + '    <h1 class="presenter-title" id="presenter-title">演讲者模式</h1>'
        + '    <span class="presenter-library-name" id="presenter-library-name"></span>'
        + '  </div>'
        + '  <div class="presenter-step-controls" aria-label="演讲步骤">'
        + '    <textarea class="presenter-step-title" id="presenter-step-title" rows="1" aria-label="演讲步骤文字" disabled>' + DEFAULT_STEP_TITLE + '</textarea>'
        + '    <div class="presenter-step-navigation">'
        + '    <button type="button" class="presenter-icon-button" data-action="step-prev" title="上一步" aria-label="上一步">' + icon('chevronLeft') + '</button>'
        + '    <span class="presenter-step-count" id="presenter-step-count">1 / 1</span>'
        + '    <button type="button" class="presenter-icon-button" data-action="step-next" title="下一步" aria-label="下一步">' + icon('chevronRight') + '</button>'
        + '    <button type="button" class="presenter-icon-button" data-action="step-add" title="记录当前画面为新步骤" aria-label="记录当前步骤">' + icon('plus') + '</button>'
        + '    </div>'
        + '  </div>'
        + '  <div class="presenter-window-controls" id="presenter-window-controls" aria-label="大波形分段浏览" hidden>'
        + '    <button type="button" class="presenter-icon-button" data-action="window-prev" title="上一段" aria-label="上一段">' + icon('chevronLeft') + '</button>'
        + '    <span class="presenter-window-range" id="presenter-window-range"></span>'
        + '    <button type="button" class="presenter-icon-button" data-action="window-next" title="下一段" aria-label="下一段">' + icon('chevronRight') + '</button>'
        + '  </div>'
        + '  <div class="presenter-top-actions">'
        + '    <span class="presenter-save-state" id="presenter-save-state" role="status" aria-live="polite"></span>'
        + buttonMarkup('save', 'save', '保存', '保存演讲步骤')
        + buttonMarkup('fit', 'fit', '适应窗口', '适应窗口')
        + '    <button type="button" class="presenter-button" data-action="copy-image" title="复制图片" aria-haspopup="dialog" aria-controls="presenter-copy-options" aria-expanded="false" disabled>' + icon('image') + '<span>复制图片</span></button>'
        + buttonMarkup('notes', 'notes', '讲解备注', '显示或隐藏讲解备注')
        + '    <button type="button" class="presenter-icon-button" data-action="notes-restore" title="恢复备注到当前窗口" aria-label="恢复备注" hidden>' + icon('restore') + '</button>'
        + buttonMarkup('fullscreen', 'fullscreen', '全屏', '进入或退出全屏')
        + '    <button type="button" class="presenter-button" data-action="settings" title="设置" aria-haspopup="dialog" aria-controls="presenter-settings" aria-expanded="false">' + icon('settings') + '<span>设置</span></button>'
        + buttonMarkup('exit', 'close', '退出', '退出演讲者模式', 'presenter-exit-button')
        + '  </div>'
        + '</header>'
        + '<div class="presenter-workspace" id="presenter-workspace">'
        + '  <main class="presenter-stage-shell">'
        + '    <div class="presenter-live-status" id="presenter-live-status" aria-live="polite" hidden></div>'
        + '    <div class="presenter-stage-panes" id="presenter-stage-panes"><section class="presenter-stage-pane active" id="presenter-stage-primary" aria-label="波形分区 1">'
        + '    <div class="presenter-stage-viewport" id="presenter-stage-viewport" tabindex="0" aria-label="波形演讲与标注区域">'
        + '      <div class="presenter-stage-content" id="presenter-stage-content">'
        + '        <div class="presenter-wave-surface" id="presenter-wave-surface">'
        + '          <div class="presenter-wave-display" id="presenter-wave-display"></div>'
        + '          <svg class="presenter-overlay" id="presenter-overlay" aria-label="演讲标注层"></svg>'
        + '          <section class="presenter-text-editor" id="presenter-text-editor" role="group" aria-label="图中文字编辑" hidden>'
        + '            <div class="presenter-text-clip"><div class="presenter-text-field" id="presenter-text-field">'
        + '              <span class="presenter-text-measure" id="presenter-text-measure" aria-hidden="true"></span>'
        + '              <textarea id="presenter-text-input" aria-label="标注文字内容" rows="1" wrap="off" spellcheck="false"></textarea>'
        + '            </div></div>'
        + '            <div class="presenter-text-actions" id="presenter-text-actions">'
        + buttonMarkup('text-done', 'save', '完成', '完成文字编辑')
        + '              <button type="button" class="presenter-icon-button" data-action="text-cancel" title="取消" aria-label="取消文字编辑">' + icon('close') + '</button>'
        + '            </div>'
        + '          </section>'
        + '        </div>'
        + '      </div>'
        + '    </div>'
        + '    <div class="presenter-frozen-labels" id="presenter-frozen-labels" aria-hidden="true"></div>'
        + '    </section></div>'
        + '    <div class="presenter-stage-message" id="presenter-stage-message"><div><strong id="presenter-stage-message-title">正在加载</strong><span id="presenter-stage-message-detail"></span></div></div>'
        + '  </main>'
        + '  <aside class="presenter-notes" id="presenter-notes" aria-label="讲解备注">'
        + '    <div class="presenter-notes-header"><h2>讲解备注</h2><div class="presenter-notes-actions">'
        + '      <button type="button" class="presenter-icon-button" data-action="notes-detach" title="在独立悬浮窗口中显示备注" aria-label="悬浮窗显示备注">' + icon('popout') + '</button>'
        + '      <button type="button" class="presenter-icon-button" data-action="notes-restore" title="恢复备注到原窗口" aria-label="恢复备注" hidden>' + icon('restore') + '</button>'
        + '      <button type="button" class="presenter-icon-button" data-action="notes" title="收起备注" aria-label="收起备注">' + icon('panelClose') + '</button>'
        + '    </div></div>'
        + '    <textarea class="presenter-notes-text" id="presenter-notes-text" spellcheck="false" placeholder="记录本次讲解要点"></textarea>'
        + '  </aside>'
        + '</div>'
        + '<footer class="presenter-tooltray" aria-label="讲解工具">'
        + '  <div class="presenter-tool-group">'
        + '    <button type="button" class="presenter-icon-button" data-action="undo" title="撤销标注" aria-label="撤销" disabled>' + icon('undo') + '</button>'
        + '    <button type="button" class="presenter-icon-button" data-action="redo" title="重做标注" aria-label="重做" disabled>' + icon('redo') + '</button>'
        + '    <button type="button" class="presenter-tool-button" data-tool="pointer" title="激光指示" aria-haspopup="dialog" aria-expanded="false" aria-controls="presenter-shape-options">' + icon('pointer') + '<span>指示</span></button>'
        + '    <button type="button" class="presenter-tool-button" data-tool="pen" title="画笔">' + icon('pen') + '<span>画笔</span></button>'
        + '    <button type="button" class="presenter-tool-button" data-tool="arrow" title="绘制箭头">' + icon('arrow') + '<span>箭头</span></button>'
        + '    <button type="button" class="presenter-tool-button" data-tool="rectangle" title="绘制矩形">' + icon('rectangle') + '<span>多边形</span></button>'
        + '    <button type="button" class="presenter-tool-button presenter-shape-style-button" data-action="shape-style" title="图形颜色和线宽" aria-label="图形颜色和线宽" aria-haspopup="dialog" aria-controls="presenter-shape-options" aria-expanded="false" disabled><span class="presenter-style-swatch" aria-hidden="true"></span><span id="presenter-shape-width-value">3 px</span></button>'
        + '    <button type="button" class="presenter-tool-button" data-tool="eraser" title="擦除笔迹、图形或文字">' + icon('eraser') + '<span>橡皮擦</span></button>'
        + '    <button type="button" class="presenter-tool-button" data-tool="text" title="添加或修改文字">' + icon('text') + '<span>文字</span></button>'
        + '    <button type="button" class="presenter-tool-button" data-tool="focus" title="配置或取消聚焦" aria-haspopup="dialog" aria-controls="presenter-focus-options" aria-expanded="false">' + icon('focus') + '<span>聚焦</span></button>'
        + '    <button type="button" class="presenter-tool-button" data-cursor="A" title="选择或取消游标 A">' + icon('cursor') + '<span>游标A</span></button>'
        + '    <button type="button" class="presenter-tool-button" data-cursor="B" title="选择或取消游标 B">' + icon('cursor') + '<span>游标B</span></button>'
        + '    <button type="button" class="presenter-tool-button" data-action="clear" title="清除当前演讲标注">' + icon('clear') + '<span>清除</span></button>'
        + '  </div>'
        + '  <div class="presenter-measurements" aria-label="游标测量">'
        + '    <span class="presenter-measurement" id="presenter-measure-a">A: --</span>'
        + '    <span class="presenter-measurement" id="presenter-measure-b">B: --</span>'
        + '    <span class="presenter-measurement" id="presenter-measure-delta">B-A: --</span>'
        + '  </div>'
        + '</footer>'
        + '<section class="presenter-popover presenter-settings" id="presenter-settings" role="dialog" aria-labelledby="presenter-settings-title" hidden>'
        + '  <div class="presenter-popover-header"><strong id="presenter-settings-title">设置</strong><button type="button" class="presenter-icon-button" data-action="settings-close" title="关闭设置" aria-label="关闭设置">' + icon('close') + '</button></div>'
        + '  <div class="presenter-settings-page presenter-settings-main" data-settings-page="main" tabindex="-1">'
        + '    <fieldset class="presenter-settings-section presenter-settings-split" id="presenter-split-options" data-embedded="true"><legend>分屏布局</legend><div class="presenter-split-modes">'
        + '      <label><input type="radio" name="presenter-split-mode" value="none" checked><span>不分屏</span></label>'
        + '      <label title="上下滚动独立，左右滚动同步"><input type="radio" name="presenter-split-mode" value="rows"><span>上下分屏</span></label>'
        + '      <label title="左右滚动独立，上下滚动同步"><input type="radio" name="presenter-split-mode" value="columns"><span>左右分屏</span></label>'
        + '    </div></fieldset>'
        + '    <button type="button" class="presenter-settings-navigation" data-action="shortcuts-open" aria-controls="presenter-settings-shortcuts" aria-expanded="false"><span>快捷键配置</span>' + icon('chevronRight') + '</button>'
        + '  </div>'
        + '  <div class="presenter-settings-page presenter-settings-shortcuts" id="presenter-settings-shortcuts" data-settings-page="shortcuts" hidden>'
        + '    <div class="presenter-settings-subheader"><button type="button" class="presenter-settings-back" data-action="shortcuts-back" title="返回设置" aria-label="返回设置">' + icon('chevronLeft') + '<span>快捷键配置</span></button></div>'
        + '    <div class="presenter-shortcut-list">'
        + SHORTCUT_COMMANDS.map(command => '<div class="presenter-shortcut-row"><label for="presenter-shortcut-' + command.id + '">' + command.label + '</label>'
          + '<input id="presenter-shortcut-' + command.id + '" data-shortcut-input="' + command.id + '" aria-label="' + command.label + '快捷键" aria-describedby="presenter-shortcut-status" type="text" readonly placeholder="未设置" autocomplete="off" spellcheck="false">'
          + '<button type="button" class="presenter-icon-button" data-shortcut-clear="' + command.id + '" title="清除' + command.label + '快捷键" aria-label="清除' + command.label + '快捷键">' + icon('close') + '</button></div>').join('')
        + '    </div><p id="presenter-shortcut-status" role="status" aria-live="polite"></p>'
        + '    <div class="presenter-settings-footer">' + buttonMarkup('shortcuts-reset', 'undo', '恢复默认', '恢复默认快捷键') + '</div>'
        + '  </div>'
        + '</section>'
        + '<section class="presenter-popover presenter-copy-options" id="presenter-copy-options" role="dialog" aria-label="复制图片" hidden>'
        + '  <div class="presenter-popover-header"><strong>复制图片</strong><button type="button" class="presenter-icon-button" data-action="copy-close" title="关闭" aria-label="关闭图片复制选项">' + icon('close') + '</button></div>'
        + '  <div class="presenter-copy-choices">' + buttonMarkup('copy-full', 'image', '整张图片', '复制整张波形和批注') + buttonMarkup('copy-focus', 'focus', '仅聚焦区域', '复制聚焦区域、波形名和批注')
        + '<button type="button" class="presenter-button" data-action="copy-gif" title="按步骤顺序生成 GIF" aria-expanded="false" aria-controls="presenter-gif-options">' + icon('image') + '<span>生成 GIF</span></button></div>'
        + '  <div class="presenter-gif-options" id="presenter-gif-options" hidden>'
        + '    <fieldset class="presenter-gif-fields" id="presenter-gif-fields"><legend>演讲步骤</legend>'
        + '      <label class="presenter-gif-select-all"><input id="presenter-gif-select-all" type="checkbox" checked><span>全选</span><output id="presenter-gif-count" aria-live="polite"></output></label>'
        + '      <div class="presenter-gif-steps" id="presenter-gif-steps"></div>'
        + '      <label class="presenter-gif-delay"><span>切换间隔（秒）</span><input id="presenter-gif-delay" type="number" min="0.1" max="60" step="0.1" value="1" inputmode="decimal" required></label>'
        + '    </fieldset>'
        + '    <progress id="presenter-gif-progress" aria-label="GIF 生成进度" value="0" max="1" hidden></progress>'
        + '    <div class="presenter-gif-actions">' + buttonMarkup('gif-generate', 'image', '生成并下载', '生成并下载 GIF', 'presenter-primary-button')
        + '<button type="button" class="presenter-button" data-action="gif-cancel" hidden>' + icon('close') + '<span>取消生成</span></button>'
        + '<button type="button" class="presenter-button" data-action="gif-download" hidden>' + icon('save') + '<span>下载 GIF</span></button></div>'
        + '    <figure class="presenter-gif-preview" id="presenter-gif-preview" hidden><div id="presenter-gif-image"></div><figcaption id="presenter-gif-details"></figcaption></figure>'
        + '  </div>'
        + '  <p id="presenter-copy-status" class="presenter-copy-status" role="status" aria-live="polite" hidden></p>'
        + '</section>'
        + '<section class="presenter-popover presenter-focus-options" id="presenter-focus-options" role="dialog" aria-label="聚焦模式" hidden>'
        + '  <div class="presenter-popover-header"><strong>聚焦模式</strong><button type="button" class="presenter-icon-button" data-action="focus-close" title="收起" aria-label="收起聚焦配置">' + icon('close') + '</button></div>'
        + '  <div class="presenter-focus-modes">'
        + '    <label><input type="radio" name="presenter-focus-mode" value="rows" checked><span>多行</span></label>'
        + '    <label><input type="radio" name="presenter-focus-mode" value="columns"><span>多列</span></label>'
        + '    <label><input type="radio" name="presenter-focus-mode" value="rectangle"><span>矩形</span></label>'
        + '  </div>'
        + '</section>'
        + '<section class="presenter-popover presenter-shape-options" id="presenter-shape-options" role="dialog" aria-labelledby="presenter-shape-options-title" hidden>'
        + '  <div class="presenter-popover-header"><strong id="presenter-shape-options-title">图形样式</strong><button type="button" class="presenter-icon-button" data-action="shape-style-close" title="收起" aria-label="收起样式设置">' + icon('close') + '</button></div>'
        + '  <div class="presenter-shape-colors" role="group" aria-label="线条颜色">'
        + SHAPE_COLORS.map(function (color) {
          return '<button type="button" class="presenter-color-swatch" data-shape-color="' + color[0] + '" style="--swatch-color:' + color[0] + '" title="' + color[1] + '" aria-label="' + color[1] + '" aria-pressed="false"></button>';
        }).join('')
        + '  </div>'
        + '  <div class="presenter-shape-width-row"><label for="presenter-shape-width">线宽</label><input id="presenter-shape-width" type="range" min="1" max="16" step="1" value="3"><output id="presenter-shape-width-output" for="presenter-shape-width">3 px</output></div>'
        + '  <fieldset class="presenter-pointer-clear-options" hidden><legend>清除方式</legend><div class="presenter-focus-modes">'
        + '    <label><input type="radio" name="presenter-pointer-clear-mode" value="single" checked><span>单击清除</span></label>'
        + '    <label><input type="radio" name="presenter-pointer-clear-mode" value="double"><span>双击清除</span></label>'
        + '  </div></fieldset>'
        + '</section>'
        + '<dialog class="presenter-exit-dialog" id="presenter-exit-dialog" aria-labelledby="presenter-exit-title" aria-describedby="presenter-exit-message" hidden>'
        + '  <h2 id="presenter-exit-title">保存演讲步骤？</h2><p id="presenter-exit-message">演讲步骤有未保存的改动。</p>'
        + '  <div class="presenter-exit-actions">' + buttonMarkup('exit-cancel', 'undo', '取消', '继续演讲')
        + buttonMarkup('exit-discard', 'close', '不保存', '放弃未保存的改动并退出')
        + buttonMarkup('exit-save', 'save', '保存并退出', '保存演讲步骤并退出', 'presenter-primary-button') + '</div>'
        + '</dialog>'
        + '<div class="presenter-laser" id="presenter-laser" aria-hidden="true" hidden></div>'
        + '<div class="presenter-toast" id="presenter-toast" role="status" aria-live="polite" hidden></div>';
      document.body.appendChild(app);
      this.app = app;
      this.workspace = app.querySelector('#presenter-workspace');
      this.titleEl = app.querySelector('#presenter-title');
      this.libraryEl = app.querySelector('#presenter-library-name');
      this.viewport = app.querySelector('#presenter-stage-viewport');
      this.stageContent = app.querySelector('#presenter-stage-content');
      this.surface = app.querySelector('#presenter-wave-surface');
      this.display = app.querySelector('#presenter-wave-display');
      this.overlay = app.querySelector('#presenter-overlay');
      this.frozenLabels = app.querySelector('#presenter-frozen-labels');
      this.splitButton = null;
      this.splitOptions = app.querySelector('#presenter-split-options');
      this.stageMessage = app.querySelector('#presenter-stage-message');
      this.stageMessageTitle = app.querySelector('#presenter-stage-message-title');
      this.stageMessageDetail = app.querySelector('#presenter-stage-message-detail');
      this.liveStatus = app.querySelector('#presenter-live-status');
      this.notesText = app.querySelector('#presenter-notes-text');
      this.notesPanel = app.querySelector('#presenter-notes');
      this.stepCount = app.querySelector('#presenter-step-count');
      this.stepTitleInput = app.querySelector('#presenter-step-title');
      this.windowControls = app.querySelector('#presenter-window-controls');
      this.windowRange = app.querySelector('#presenter-window-range');
      this.measureA = app.querySelector('#presenter-measure-a');
      this.measureB = app.querySelector('#presenter-measure-b');
      this.measureDelta = app.querySelector('#presenter-measure-delta');
      this.toast = app.querySelector('#presenter-toast');
      this.focusOptions = app.querySelector('#presenter-focus-options');
      this.copyOptions = app.querySelector('#presenter-copy-options');
      this.copyButton = app.querySelector('[data-action="copy-image"]');
      this.copyStatus = app.querySelector('#presenter-copy-status');
      this.gifOptions = app.querySelector('#presenter-gif-options');
      this.gifFields = app.querySelector('#presenter-gif-fields');
      this.gifStepList = app.querySelector('#presenter-gif-steps');
      this.gifSelectAll = app.querySelector('#presenter-gif-select-all');
      this.gifCount = app.querySelector('#presenter-gif-count');
      this.gifDelay = app.querySelector('#presenter-gif-delay');
      this.gifProgress = app.querySelector('#presenter-gif-progress');
      this.gifPreview = app.querySelector('#presenter-gif-preview');
      this.gifImageHost = app.querySelector('#presenter-gif-image');
      this.gifDetails = app.querySelector('#presenter-gif-details');
      this.saveButton = app.querySelector('[data-action="save"]');
      this.saveState = app.querySelector('#presenter-save-state');
      this.exitDialog = app.querySelector('#presenter-exit-dialog');
      this.exitMessage = app.querySelector('#presenter-exit-message');
      this.settingsOptions = app.querySelector('#presenter-settings');
      this.settingsButton = app.querySelector('[data-action="settings"]');
      this.settingsMainPage = app.querySelector('[data-settings-page="main"]');
      this.settingsShortcutsPage = app.querySelector('[data-settings-page="shortcuts"]');
      this.shortcutsButton = app.querySelector('[data-action="shortcuts-open"]');
      this.shortcutStatus = app.querySelector('#presenter-shortcut-status');
      // Collect the static controls before the large SVG is mounted. Detached notes keep their nodes.
      this.commandButtons = new Map(SHORTCUT_COMMANDS.map(command => [command.id, Array.from(app.querySelectorAll(command.selector))]));
      this.toolButtons = app.querySelectorAll('button[data-tool]');
      this.cursorButtons = app.querySelectorAll('button[data-cursor]');
      this.shapeOptions = app.querySelector('#presenter-shape-options');
      this.shapeStyleButton = app.querySelector('[data-action="shape-style"]');
      this.shapeWidthInput = app.querySelector('#presenter-shape-width');
      this.shapeWidthRow = app.querySelector('.presenter-shape-width-row');
      this.pointerButton = app.querySelector('[data-tool="pointer"]');
      this.pointerClearRow = app.querySelector('.presenter-pointer-clear-options');
      this.textEditor = app.querySelector('#presenter-text-editor');
      this.textField = app.querySelector('#presenter-text-field');
      this.textInput = app.querySelector('#presenter-text-input');
      this.textMeasure = app.querySelector('#presenter-text-measure');
      this.textActions = app.querySelector('#presenter-text-actions');
      this.laser = app.querySelector('#presenter-laser');
      if (root.VisualWaveDromPresenterSplit) this.split = root.VisualWaveDromPresenterSplit.create(this);
      this.libraryEl.textContent = this.adapter.libraryName || 'SQLite 波形库';
      this.notesMedia = root.matchMedia('(max-width: 760px)');
      this.onNotesSizeChange = () => {
        if (this.notesMedia.matches) {
          this.restoreWideNotes = !this.workspace.classList.contains('notes-collapsed');
          this.workspace.classList.add('notes-collapsed');
        } else if (this.restoreWideNotes) {
          this.workspace.classList.remove('notes-collapsed');
        }
        this.updateNotesControls();
      };
      this.notesMedia.addEventListener('change', this.onNotesSizeChange);
      if (this.notesMedia.matches) this.onNotesSizeChange();
      this.updateNotesControls();
      this.updateToolState();
      this.updateSaveControls();
      this.refreshShortcutUI();
    }

    bindEvents() {
      this.eventsBound = true;
      this.app.addEventListener('click', (event) => {
        const actionButton = event.target.closest('[data-action]');
        if (actionButton) {
          this.handleAction(actionButton.dataset.action);
          return;
        }
        const toolButton = event.target.closest('[data-tool]');
        if (toolButton) {
          this.setTool(toolButton.dataset.tool);
          return;
        }
        const cursorButton = event.target.closest('button[data-cursor]');
        if (cursorButton) {
          this.selectCursor(cursorButton.dataset.cursor);
        }
      });
      this.stepTitleInput.addEventListener('focus', () => {
        this.stepTitleEdit = this.steps[this.stepIndex] || null;
        this.noteActivity();
      });
      this.stepTitleInput.addEventListener('input', () => {
        this.resizeStepTitle();
        this.updateSaveControls();
      });
      this.stepTitleInput.addEventListener('blur', () => this.finishStepTitleEdit(true));
      this.notesText.addEventListener('pointerdown', () => { this.pendingNotesView = null; });
      this.notesText.addEventListener('input', () => {
        this.pendingNotesView = null;
        this.notesDirty = true;
        this.saveStepNotes();
      });
      this.textInput.addEventListener('input', () => {
        this.resizeTextEditor();
        this.updateSaveControls();
      });
      // WebKit can focus the viewport on mousedown and commit before Cancel's click.
      this.textActions.addEventListener('mousedown', (event) => {
        if (event.button === 0 && event.target.closest('button')) event.preventDefault();
      });
      this.textEditor.addEventListener('focusout', (event) => {
        if (event.relatedTarget && !this.textEditor.contains(event.relatedTarget)) this.finishTextEdit(true, false);
      });
      this.exitDialog.addEventListener('cancel', (event) => {
        event.preventDefault();
        if (!this.saving) this.cancelExit();
      });
      this.notesPanel.addEventListener('click', (event) => {
        const button = event.target.closest('button[data-action]');
        if (!button || !this.notesPanel.contains(button)) return;
        event.stopPropagation();
        this.handleAction(button.dataset.action);
      });
      this.notesPanel.addEventListener('keydown', (event) => {
        if (this.notesPanel.ownerDocument !== document) this.handleKeydown(event);
      });
      this.settingsOptions.addEventListener('keydown', (event) => this.captureShortcut(event));
      this.settingsOptions.addEventListener('click', (event) => {
        const button = event.target.closest('[data-shortcut-clear]');
        if (button) this.setShortcut(button.dataset.shortcutClear, '');
      });
      root.addEventListener('storage', this.boundShortcutStorage);
      if (SHORTCUTS && typeof root.BroadcastChannel === 'function') {
        try {
          this.shortcutChannel = new root.BroadcastChannel(SHORTCUTS.storageKey);
          this.shortcutChannel.addEventListener('message', (event) => {
            if (!event.data || event.data.version !== 1) return;
            this.shortcutBindings = SHORTCUTS.sanitize(event.data, DEFAULT_SHORTCUTS);
            this.refreshShortcutUI();
          });
        } catch (_error) { /* storage events still synchronize supported windows */ }
      }
      if (root.VisualWaveDromPresenterNotes) {
        this.notesWindow = root.VisualWaveDromPresenterNotes.create({
          element: this.notesPanel,
          getTitle: () => this.titleEl.textContent + ' - 讲解备注',
          onPending: (pending) => {
            this.notesWindowOpening = pending;
            if (!this.destroyed) this.updateNotesControls();
          },
          onChange: (detached) => {
            if (this.destroyed) return;
            this.workspace.classList.toggle('notes-detached', detached);
            if (!detached) this.workspace.classList.remove('notes-collapsed');
            this.updateNotesControls();
            if (!detached) this.log('presenter-notes', { phase: 'restored' });
            this.scheduleRefit();
          },
          onOpen: (kind) => this.log('presenter-notes', { phase: 'detached', kind: kind }),
          onError: (error) => {
            this.log('presenter-notes', { phase: 'window-error', message: error.message });
            this.showToast(error.message === 'popup-blocked'
              ? '备注窗口被浏览器阻止，请允许此页面弹出窗口后重试。'
              : '备注窗口打开失败，内容仍保留在原窗口。', true);
          }
        });
      }
      this.focusOptions.addEventListener('change', (event) => {
        if (event.target.name === 'presenter-focus-mode') this.setFocusMode(event.target.value);
      });
      this.shapeOptions.addEventListener('click', (event) => {
        const swatch = event.target.closest('[data-shape-color]');
        if (swatch) this.applyShapeStyle({ color: swatch.dataset.shapeColor });
      });
      this.pointerClearRow.addEventListener('change', (event) => {
        if (event.target.name === 'presenter-pointer-clear-mode') this.setPointerClearMode(event.target.value);
      });
      this.gifStepList.addEventListener('change', () => { this.clearGifResult(); this.updateGifControls(); });
      this.gifSelectAll.addEventListener('change', () => {
        this.gifStepList.querySelectorAll('input').forEach(input => { input.checked = this.gifSelectAll.checked; });
        this.clearGifResult();
        this.updateGifControls();
      });
      this.gifDelay.addEventListener('input', () => { this.clearGifResult(); this.updateGifControls(); });
      this.shapeWidthInput.addEventListener('input', () => {
        this.applyShapeStyle({ width: Number(this.shapeWidthInput.value) }, true);
      });
      this.shapeWidthInput.addEventListener('change', () => { this.lastHistoryEdit = null; });
      this.shapeWidthInput.addEventListener('wheel', (event) => this.handleShapeWheel(event), { passive: false });
      this.shapeStyleButton.addEventListener('wheel', (event) => this.handleShapeWheel(event), { passive: false });
      this.bindStageEvents(this.viewport, this.overlay);
      document.addEventListener('keydown', this.boundKeydown);
      root.addEventListener('blur', this.boundStageBlur);
      document.addEventListener('visibilitychange', this.boundVisibility);
      document.addEventListener('pointerdown', this.boundOutside, true);
      document.addEventListener('fullscreenchange', this.boundFullscreen);
      document.addEventListener('mousemove', this.boundActivity, { passive: true });
      document.addEventListener('pointerdown', this.boundActivity, { passive: true });
      if (typeof ResizeObserver === 'function') {
        this.resizeObserver = new ResizeObserver((entries) => {
          const titleEntry = entries.find((entry) => entry.target === this.stepTitleInput);
          if (titleEntry && titleEntry.contentRect.width !== this.stepTitleWidth) {
            this.stepTitleWidth = titleEntry.contentRect.width;
            this.titleResizePending = true;
          }
          if (entries.some(entry => entry.target.classList.contains('presenter-stage-viewport'))) {
            this.viewportResizePending = true;
          }
          // Wrapping the title also resizes the observed viewport. Write outside the observer.
          if (!this.resizeFrame) this.resizeFrame = requestAnimationFrame(() => this.applyPaneResize());
        });
        this.resizeObserver.observe(this.viewport);
        this.resizeObserver.observe(this.focusOptions);
        this.resizeObserver.observe(this.shapeOptions);
        this.resizeObserver.observe(this.copyOptions);
        this.resizeObserver.observe(this.stepTitleInput);
        this.resizeObserver.observe(this.settingsOptions);
      }
    }

    applyPaneResize() {
      this.resizeFrame = 0;
      if (this.destroyed) return;
      if (this.titleResizePending) this.resizeStepTitle();
      if (this.fitMode && this.svg) this.fitToWindow(false);
      else if (this.svg && this.viewportResizePending) this.setScale(this.scale, false);
      else this.updateFrozenLabels();
      this.titleResizePending = this.viewportResizePending = false;
      if (!this.focusOptions.hidden) this.positionFocusOptions();
      if (!this.shapeOptions.hidden) this.positionShapeOptions();
      if (!this.copyOptions.hidden) this.positionCopyOptions();
      if (!this.settingsOptions.hidden) this.positionSettings();
      if (this.textEdit) this.positionTextEditor();
    }

    bindStageEvents(viewport, overlay) {
      viewport.addEventListener('pointerdown', (event) => {
        if (this.split && !this.split.activateViewport(viewport)) return;
        if (this.tool === 'pointer' && event.button === 0 && event.isPrimary !== false && !this.drag) {
          if (this.pointerClearMode === 'single') this.clearPointerStroke();
          this.pulseLaser(event);
        }
      }, true);
      viewport.addEventListener('focusin', () => {
        if (this.split) this.split.activateViewport(viewport);
      });
      viewport.addEventListener('scroll', () => {
        if (this.split) this.split.syncScroll(viewport);
        this.scheduleViewportUpdate();
      }, { passive: true });
      viewport.addEventListener('wheel', (event) => {
        if (!this.split || this.split.activateViewport(viewport)) this.handleWheel(event);
      }, { passive: false });
      viewport.addEventListener('pointermove', (event) => this.moveLaser(event), { passive: true });
      viewport.addEventListener('pointerleave', () => this.hideLaser());
      overlay.addEventListener('pointerdown', (event) => {
        if (this.tool && this.tool !== 'pointer') this.syncBeforeUnload(true);
        this.handleOverlayPointerDown(event);
      });
      viewport.addEventListener('pointerdown', (event) => this.handleViewportPointerDown(event));
      viewport.addEventListener('pointermove', (event) => this.handleOverlayPointerMove(event));
      viewport.addEventListener('pointerup', (event) => this.handleOverlayPointerUp(event));
      viewport.addEventListener('dblclick', (event) => this.handlePointerDoubleClick(event));
      viewport.addEventListener('pointercancel', (event) => {
        if (this.drag && this.drag.pointerId === event.pointerId) this.finishGesture(true);
      });
      viewport.addEventListener('lostpointercapture', (event) => {
        if (this.drag && this.drag.pointerId === event.pointerId) this.finishGesture(false);
      });
    }

    handleAction(action) {
      if (action !== 'text-cancel') this.finishTextEdit(true);
      if (!['settings', 'settings-close', 'shortcuts-open', 'shortcuts-back', 'shortcuts-reset'].includes(action)) this.closeSettings(false);
      if (action === 'settings') {
        if (this.settingsOptions.hidden) this.openSettings();
        else this.closeSettings();
      } else if (action === 'settings-close') {
        this.closeSettings();
      } else if (action === 'shortcuts-open') {
        this.showSettingsPage('shortcuts', true);
      } else if (action === 'shortcuts-back') {
        this.showSettingsPage('main', true);
      } else if (action === 'shortcuts-reset') {
        this.shortcutBindings = Object.assign({}, DEFAULT_SHORTCUTS);
        this.persistShortcuts();
      } else if (action === 'exit') {
        this.requestExit();
      } else if (action === 'save') {
        void this.savePresentation();
      } else if (action === 'exit-save') {
        void this.saveAndExit();
      } else if (action === 'exit-discard') {
        if (!this.saving) this.closePresenter();
      } else if (action === 'exit-cancel') {
        if (!this.saving) this.cancelExit();
      } else if (action === 'fullscreen') {
        void this.toggleFullscreen();
      } else if (action === 'fit') {
        this.fitToWindow(true);
      } else if (action === 'copy-image') {
        this.openCopyOptions();
      } else if (action === 'copy-close') {
        this.closeCopyOptions();
      } else if (action === 'copy-full' || action === 'copy-focus') {
        void this.copyScreenshot(action === 'copy-focus' ? 'focus' : 'full');
      } else if (action === 'copy-gif') {
        this.toggleGifOptions();
      } else if (action === 'gif-generate') {
        void this.generateGif();
      } else if (action === 'gif-cancel') {
        if (this.gifController) this.gifController.abort();
      } else if (action === 'gif-download') {
        void this.downloadGif();
      } else if (action === 'notes') {
        this.toggleNotes();
      } else if (action === 'notes-detach') {
        if (this.notesWindow) void this.notesWindow.open();
        else this.showToast('备注窗口模块未加载，请刷新页面后重试。', true);
      } else if (action === 'notes-restore') {
        if (this.notesWindow) this.notesWindow.restore();
      } else if (action === 'step-prev') {
        this.goToStep(this.stepIndex - 1);
      } else if (action === 'step-next') {
        this.goToStep(this.stepIndex + 1);
      } else if (action === 'step-add') {
        this.recordStep();
      } else if (action === 'window-prev') {
        this.moveWindow(-1);
      } else if (action === 'window-next') {
        this.moveWindow(1);
      } else if (action === 'clear') {
        this.clearAnnotations();
      } else if (action === 'undo') {
        this.restoreHistory(false);
      } else if (action === 'redo') {
        this.restoreHistory(true);
      } else if (action === 'focus-close') {
        this.closeFocusOptions();
        this.viewport.focus({ preventScroll: true });
      } else if (action === 'shape-style') {
        if (this.shapeOptions.hidden) this.openShapeOptions();
        else this.closeShapeOptions();
      } else if (action === 'shape-style-close') {
        this.closeShapeOptions();
        this.viewport.focus({ preventScroll: true });
      } else if (action === 'text-cancel') {
        this.finishTextEdit(false);
      }
    }

    shortcutButtons(command) {
      return this.commandButtons.get(command.id);
    }

    setShortcutTitle(button, title, id = button.dataset.action) {
      const key = SHORTCUTS && this.shortcutBindings[id];
      const label = key ? title + '（' + SHORTCUTS.display(key) + '）' : title;
      if (button.dataset.shortcutTitle !== title) button.dataset.shortcutTitle = title;
      if (button.title !== label) button.title = label;
    }

    refreshShortcutUI() {
      if (!this.settingsOptions || !SHORTCUTS || this.destroyed) return;
      SHORTCUT_COMMANDS.forEach(command => {
        const key = this.shortcutBindings[command.id];
        const text = SHORTCUTS.display(key);
        this.shortcutButtons(command).forEach(button => {
          this.setShortcutTitle(button, button.dataset.shortcutTitle || button.title || command.label, command.id);
          if (key) button.setAttribute('aria-keyshortcuts', key.replace(/\bCtrl\b/g, 'Control'));
          else button.removeAttribute('aria-keyshortcuts');
          const single = !!key && !key.includes('+');
          button.classList.toggle('has-shortcut', single);
          let badge = button.querySelector('.presenter-shortcut-hint');
          if (single && !badge) {
            badge = button.ownerDocument.createElement('kbd');
            badge.className = 'presenter-shortcut-hint';
            badge.setAttribute('aria-hidden', 'true');
            button.appendChild(badge);
          }
          if (badge) {
            if (single) badge.textContent = text;
            else badge.remove();
          }
        });
        const input = this.settingsOptions.querySelector('[data-shortcut-input="' + command.id + '"]');
        input.value = text;
        input.title = text || '未设置';
        input.removeAttribute('aria-invalid');
        this.settingsOptions.querySelector('[data-shortcut-clear="' + command.id + '"]').disabled = !key;
      });
    }

    persistShortcuts() {
      if (!SHORTCUTS) return;
      const saved = SHORTCUTS.write(this.shortcutBindings);
      this.refreshShortcutUI();
      this.shortcutStatus.textContent = saved ? '已保存' : '当前窗口已生效，但浏览器未允许保存设置';
      this.shortcutStatus.classList.toggle('error', !saved);
      if (this.shortcutChannel) {
        try { this.shortcutChannel.postMessage({ version: 1, bindings: this.shortcutBindings }); }
        catch (_error) { /* local settings are already applied */ }
      }
      this.log('presenter-shortcut', { phase: 'saved', persisted: saved });
    }

    setShortcut(id, value) {
      if (!SHORTCUTS || !Object.prototype.hasOwnProperty.call(DEFAULT_SHORTCUTS, id)) return;
      const key = SHORTCUTS.normalize(value);
      const conflict = SHORTCUT_COMMANDS.find(command => command.id !== id && key && this.shortcutBindings[command.id] === key);
      const message = key === null ? '不支持这个按键'
        : SHORTCUTS.reserved(key) ? '该按键由浏览器或文本编辑使用，请换一个'
          : conflict ? SHORTCUTS.display(key) + ' 已用于“' + conflict.label + '”，请先清除该项或换一个按键' : '';
      if (message) {
        this.shortcutStatus.textContent = message;
        this.shortcutStatus.classList.add('error');
        this.settingsOptions.querySelector('[data-shortcut-input="' + id + '"]').setAttribute('aria-invalid', 'true');
        return;
      }
      this.shortcutBindings[id] = key;
      this.persistShortcuts();
    }

    captureShortcut(event) {
      const input = event.target.closest('[data-shortcut-input]');
      if (!input || event.key === 'Tab') return;
      event.stopPropagation();
      if (event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      if (event.key === 'Escape') { this.showSettingsPage('main', true); return; }
      if (event.repeat || ['Control', 'Meta', 'Alt', 'Shift', 'CapsLock'].includes(event.key)) return;
      if ((event.key === 'Backspace' || event.key === 'Delete') && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
        this.setShortcut(input.dataset.shortcutInput, '');
      } else if (SHORTCUTS) this.setShortcut(input.dataset.shortcutInput, SHORTCUTS.fromEvent(event));
    }

    openSettings() {
      this.closeFocusOptions();
      this.closeShapeOptions();
      if (!this.copying) this.closeCopyOptions();
      this.refreshShortcutUI();
      this.shortcutStatus.textContent = '';
      this.shortcutStatus.classList.remove('error');
      this.settingsOptions.hidden = false;
      this.settingsButton.setAttribute('aria-expanded', 'true');
      this.showSettingsPage('main', false);
      this.positionSettings();
      this.shortcutsButton.focus({ preventScroll: true });
      this.noteActivity();
    }

    showSettingsPage(page, focus) {
      if (!this.settingsOptions) return;
      const shortcuts = page === 'shortcuts' && !!SHORTCUTS;
      this.settingsMainPage.hidden = shortcuts;
      this.settingsShortcutsPage.hidden = !shortcuts;
      this.settingsOptions.classList.toggle('show-shortcuts', shortcuts);
      this.shortcutsButton.setAttribute('aria-expanded', shortcuts ? 'true' : 'false');
      if (shortcuts) {
        this.refreshShortcutUI();
        this.shortcutStatus.textContent = '';
        this.shortcutStatus.classList.remove('error');
      }
      if (!this.settingsOptions.hidden) this.positionSettings();
      if (focus !== false) {
        const target = shortcuts
          ? this.settingsShortcutsPage.querySelector('[data-shortcut-input]')
          : this.shortcutsButton;
        if (target) target.focus({ preventScroll: true });
      }
    }

    positionSettings() {
      const button = this.settingsButton.getBoundingClientRect();
      this.positionPopover(this.settingsOptions, button.right - this.settingsOptions.offsetWidth, button.bottom, false);
    }

    closeSettings(restoreFocus) {
      if (!this.settingsOptions || this.settingsOptions.hidden) return;
      this.settingsOptions.hidden = true;
      this.settingsButton.setAttribute('aria-expanded', 'false');
      this.showSettingsPage('main', false);
      if (restoreFocus !== false) this.settingsButton.focus({ preventScroll: true });
    }

    isShortcutButtonVisible(button) {
      if (button.closest('[hidden]')) return false;
      if (this.workspace && this.workspace.classList.contains('notes-collapsed')
          && this.app.contains(this.notesPanel) && button.closest('.presenter-notes') === this.notesPanel) return false;
      if (typeof button.getClientRects === 'function' && !button.getClientRects().length) return false;
      const owner = button.ownerDocument && button.ownerDocument.defaultView;
      if (owner && typeof owner.getComputedStyle === 'function') {
        try {
          const style = owner.getComputedStyle(button);
          if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
        } catch (_error) { return false; }
      }
      return true;
    }

    dispatchShortcut(event, context) {
      if (!SHORTCUTS || !this.app) return false;
      const key = SHORTCUTS.fromEvent(event);
      if (!key) return false;
      const command = SHORTCUT_COMMANDS.find(item => this.shortcutBindings[item.id] === key);
      if (!command) return false;
      const target = event.target;
      const typing = target && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable);
      if (typing && (SHORTCUTS.isEditingKey(key) || !(event.ctrlKey || event.metaKey || event.altKey)
          || !['save', 'text-done'].includes(command.id))) return false;
      const button = this.shortcutButtons(command).find(item => this.isShortcutButtonVisible(item)
        && (!context || context.contains(item) || (context === this.settingsOptions && command.id === 'settings')
          || (context === this.textEditor && command.id === 'save')));
      if (!button && !context) return false;
      event.preventDefault();
      event.stopPropagation();
      if (!button || button.disabled || (event.repeat && !['step-prev', 'step-next', 'window-prev', 'window-next', 'undo', 'redo'].includes(command.id))) return true;
      this.noteActivity();
      button.click();
      return true;
    }

    setStageMessage(detail, title) {
      this.stageMessage.hidden = false;
      this.stageMessageTitle.textContent = title || '正在加载';
      this.stageMessageDetail.textContent = detail || '';
    }

    hideStageMessage() {
      this.stageMessage.hidden = true;
    }

    showLiveStatus(message) {
      clearTimeout(this.liveTimer);
      this.liveStatus.textContent = message;
      this.liveStatus.hidden = false;
      this.liveTimer = setTimeout(() => { this.liveStatus.hidden = true; }, 1300);
    }

    showToast(message, isError) {
      clearTimeout(this.toastTimer);
      this.toast.textContent = message;
      this.toast.classList.toggle('error', !!isError);
      this.toast.hidden = false;
      this.toastTimer = setTimeout(() => { this.toast.hidden = true; }, 1600);
    }

    async updateDocument(rawDocument, options) {
      const opts = options || {};
      if (!rawDocument || typeof rawDocument.content !== 'string') {
        throw new Error('演讲数据缺少波形 JSON');
      }
      if (this.document && rawDocument.name && rawDocument.name !== this.document.name) return false;
      const parameters = root.VisualWaveDromParameters;
      const parameterRevision = parameters?.getRevision?.();
      // Ready snapshots and both delivery channels can repeat an edit. Never
      // cancel an active gesture unless the wave or its parameters changed.
      if (opts.live && this.svg && this.document?.content === rawDocument.content
          && this.renderedParameterRevision === parameterRevision) return true;
      let source;
      try {
        source = JSON.parse(rawDocument.content);
      } catch (error) {
        throw new Error('波形 JSON 无法解析：' + error.message);
      }
      this.flushWheelZoom();
      this.finishGesture(false);
      const previousWindow = opts.live && this.svg?.isConnected && this.numericCount
        && this.renderedSequence === this.renderSequence && this.renderWindow?.rows
        && this.renderedParameterRevision === parameterRevision && sameNumericLayout(this.source, source)
        ? this.renderWindow : null;
      this.document = Object.assign({}, rawDocument);
      this.source = source;
      const resolved = this.adapter.resolveRenderSource
        ? this.adapter.resolveRenderSource(source, rawDocument.content)
        : (parameters ? parameters.resolve(source) : source);
      this.renderSource = prepareRenderSource(resolved);
      this.renderedParameterRevision = parameterRevision;
      // Keep annotation anchors tied to raw names, not changing parameter values.
      this.rowKeys = collectSignalKeys(source.signal, [], new Map());
      this.rowKeyIndices = new Map(this.rowKeys.map(function (key, index) { return [key, index]; }));
      const bigApi = root.VisualWaveDromBigData;
      this.metrics = bigApi && typeof bigApi.measureSource === 'function'
        ? bigApi.measureSource(this.renderSource)
        : { maxWaveLength: 0, signalCount: 0 };
      this.sourceDescription = sourceDescription(resolved);
      this.titleEl.textContent = sourceTitle(resolved, rawDocument.name);
      if (parameters) parameters.decorateText(this.titleEl, sourceTitle(source, rawDocument.name), source);
      document.title = this.titleEl.textContent + ' - 演讲者模式';
      if (this.notesWindow) this.notesWindow.refresh();
      // The source description seeds the first step; recorded notes are independent.
      if (!this.steps.length && !this.notesDirty) {
        this.notesText.value = this.sourceDescription;
      }

      const total = Math.max(0, Number(this.metrics.maxWaveLength) || 0);
      // A live edit can temporarily shorten the source. Clip the rendered view
      // without rewriting the original step coordinates or the saved baseline.
      this.windowSize = standardPageSize(total);
      if (CHROMIUM_VERSION && CHROMIUM_VERSION <= 104 && this.metrics.cellCount > LEGACY_PAGE_CELLS
          && this.metrics.signalCount > 0 && bigApi?.createRenderWindow) {
        const limit = Math.max(1, Math.floor(LEGACY_PAGE_CELLS / this.metrics.signalCount));
        this.windowSize = Math.min(this.windowSize, limit);
      }
      // windowStart is the requested step position. createRenderWindow clamps
      // the visible range independently while a shorter source is being shown.
      let stored, activeStep, restoreError;
      if (opts.initial) {
        this.windowStart = 0;
        if (rawDocument.presentation) {
          this.savedPresentation = rawDocument.presentation;
          try {
            stored = parsePresentation(rawDocument.presentation);
            activeStep = Math.trunc(clamp(stored.activeStep, 0, stored.steps.length - 1));
            // Avoid rendering the first page just to discard it. goToStep
            // checks the actual cycle width once the skin has been laid out.
            this.windowStart = resolveStepPage(stored.steps[activeStep], total, this.windowSize,
              40 * horizontalScale(this.renderSource)).start;
          } catch (error) {
            stored = null;
            restoreError = error;
          }
        }
      }

      if (!opts.initial) this.showLiveStatus('正在同步主界面的最新波形...');
      let reused = false;
      if (previousWindow) {
        this.createWindowSource();
        reused = updateNumericLabels(this.svg, previousWindow, this.renderWindow);
        if (reused) {
          this.resetWheelZoom();
          this.prepareZoomPreviews(this.svg);
        }
      }
      if (!reused) await this.renderWave({ preserveView: !opts.initial });
      if (!this.steps.length) {
        this.steps = [this.captureStep()];
        this.stepIndex = 0;
        this.savedSignature = this.presentationSignature();
      }
      if (stored) {
        try {
          this.steps = stored.steps;
          this.stepIndex = -1;
          this.steps.forEach((step) => step.annotations.marks.forEach((mark) => {
            const match = /^mark-(\d+)$/.exec(mark.id);
            if (match) this.markSequence = Math.max(this.markSequence, Number(match[1]));
          }));
          await this.goToStep(activeStep);
          this.savedSignature = this.presentationSignature();
        } catch (error) {
          restoreError = error;
        }
      }
      if (restoreError) {
        this.showToast('已保存的演讲步骤无法恢复：' + restoreError.message, true);
        this.log('presenter-save', { phase: 'restore-error', message: restoreError.message });
      }
      this.updateStepControls();
      this.updateSaveControls();
      if (!opts.initial) this.showLiveStatus('波形已同步，讲解标注保持不变');
      this.log('presenter-view', {
        phase: opts.initial ? 'mounted' : 'live-update-applied',
        documentName: rawDocument.name || '',
        totalColumns: total,
        annotationCount: Object.keys(this.annotations).filter((key) => this.annotations[key] != null).length
      });
      return true;
    }

    createWindowSource() {
      const total = Math.max(0, Number(this.metrics.maxWaveLength) || 0);
      const bigApi = root.VisualWaveDromBigData;
      if ((total > this.windowSize || this.metrics.sparseCount) && bigApi && typeof bigApi.createRenderWindow === 'function') {
        this.renderWindow = bigApi.createRenderWindow(this.renderSource, {
          start: this.windowStart,
          size: this.windowSize,
          metrics: this.metrics
        });
      } else {
        this.renderWindow = {
          source: this.renderSource,
          start: 0,
          end: total,
          size: total,
          totalColumns: total,
          maxStart: 0
        };
      }
      return this.prepareWindowSource(this.renderWindow.source);
    }

    prepareWindowSource(source) {
      return this.adapter.prepareWindowSource ? this.adapter.prepareWindowSource(source) : source;
    }

    async renderWave(options) {
      this.resetWheelZoom();
      const opts = options || {};
      const sequence = ++this.renderSequence;
      const previousView = opts.preserveView ? {
        scale: this.scale,
        fitMode: this.fitMode,
        scrollLeft: this.viewport.scrollLeft,
        scrollTop: this.viewport.scrollTop,
        splitView: this.split ? this.split.snapshot() : null
      } : null;
      this.setStageMessage('正在生成只读波形...', '正在更新演讲画面');
      await new Promise(function (resolve) { requestAnimationFrame(resolve); });
      if (sequence !== this.renderSequence || this.destroyed) return false;

      const source = this.createWindowSource();
      const prefix = 'presenter-wave-' + sequence + '-';
      // WaveDrom reuses svgcontent_0. A live <use> would mirror every
      // intermediate change while the new SVG is still being built.
      this.split?.panes[1]?.display.replaceChildren();
      this.display.innerHTML = '<div id="' + prefix + '0"></div>';
      try {
        if (!root.WaveDrom || typeof root.WaveDrom.RenderWaveForm !== 'function') {
          throw new Error('WaveDrom 渲染模块未加载');
        }
        const svg = this.prepareWave(prefix, source, this.display, this.source, this.renderWindow);
        this.svg = svg;
        this.svgMetrics = getSvgMetrics(svg);
        svg.style.width = this.svgMetrics.width + 'px';
        svg.style.height = this.svgMetrics.height + 'px';
        svg.setAttribute('aria-label', this.titleEl.textContent);
        this.surface.style.width = this.svgMetrics.width + 'px';
        this.surface.style.height = this.svgMetrics.height + 'px';
        this.overlay.setAttribute('viewBox', [
          this.svgMetrics.x,
          this.svgMetrics.y,
          this.svgMetrics.width,
          this.svgMetrics.height
        ].join(' '));
        this.overlay.setAttribute('width', this.svgMetrics.width);
        this.overlay.setAttribute('height', this.svgMetrics.height);
        this.overlay.style.width = this.svgMetrics.width + 'px';
        this.overlay.style.height = this.svgMetrics.height + 'px';
        this.collectGeometry();
        if (this.split) this.split.refreshWave();
        if (previousView && !previousView.fitMode) {
          this.fitMode = false;
          this.setScale(previousView.scale, false);
          requestAnimationFrame(() => {
            if (this.destroyed || sequence !== this.renderSequence) return;
            if (this.split && previousView.splitView) this.split.restorePositions(previousView.splitView);
            else {
              this.viewport.scrollLeft = previousView.scrollLeft;
              this.viewport.scrollTop = previousView.scrollTop;
            }
            this.updateFrozenLabels();
          });
        } else {
          this.fitToWindow(false);
        }
        this.drawAnnotations();
        this.updateWindowControls();
        this.hideStageMessage();
        this.renderedSequence = sequence;
        this.prepareZoomPreviews(svg);
        return true;
      } catch (error) {
        this.svg = null;
        this.updateCopyControls();
        this.setStageMessage(
          '其他波形窗口不会受影响。请检查这张波形的 JSON 后重新打开。',
          '波形渲染失败：' + (error && error.message ? error.message : String(error))
        );
        this.log('presenter-view', {
          phase: 'render-error',
          message: error && error.message ? error.message : String(error)
        });
        return false;
      }
    }

    prepareZoomPreviews(svg) {
      const denseNumbers = this.numericCount >= 6000 && this.numericCount <= 50000;
      const pageCells = this.laneBounds.length * (this.renderWindow.end - this.renderWindow.start);
      const detailOnly = this.numericCount < 6000 && pageCells >= 16384;
      const logicPage = detailOnly && !this.numericCount && !svg.querySelector('g[id^="wavelane_draw_"] text');
      // Promoting a wide logic page stalls its first zoom in Chromium.
      // Dense, labelled buses still benefit from a temporary layer.
      this.useWheelZoomLayer = USE_WHEEL_ZOOM_LAYER && !logicPage;
      const canPreview = (denseNumbers || detailOnly) && /Firefox\//.test(root.navigator.userAgent)
        && !svg.querySelector('image, foreignObject');
      if (canPreview && detailOnly) {
        // Keep only the viewport at rest. Bound one-pass gesture snapshots.
        this.detailZoomOnly = true;
        this.motionZoomEnabled = logicPage && pageCells <= 65536;
        this.scheduleZoomDetail();
      } else if (canPreview) {
        const preview = this.zoomPreview = { buffers: [] };
        preview.timer = setTimeout(async () => {
          // Decoding can be unavailable. Leave the live SVG in place.
          const result = await buildZoomPreview(this, preview).catch(() => null);
          if (this.zoomPreview === preview) {
            discardPreview(preview);
            this.zoomPreview = result;
            this.scheduleZoomDetail();
          }
        }, 350);
      }
    }

    prepareWave(prefix, source, display, parameterSource, parameterWindow) {
      const rows = this.adapter.projectRows?.(source, MAX_DIRECT_COLUMNS);
      const projection = rows?.repeated.size ? rows : null;
      const layout = root.VisualWaveDromWaveGeometry.prepareClockSource(projection ? projection.source : source);
      root.WaveDrom.RenderWaveForm(0, layout, prefix, false);
      const svg = display.querySelector('svg');
      if (!svg) throw new Error('WaveDrom 未生成波形 SVG');
      // A freshly rendered export and a clone of the screen must use the
      // same stroke joins and geometry, including labels split by a gap.
      svg.setAttribute('data-vwd-focusable', '1');
      // Firefox repaints even off-screen parts of a long compound path on zoom.
      // Bound the horizontal extent without changing the individual subpaths.
      if (/Firefox\//.test(root.navigator.userAgent)) svg.__vwdStrokeChunk = FIREFOX_STROKE_CHUNK;
      this.alignRenderedWave(svg, source, projection);
      if (root.VisualWaveDromParameters && parameterSource) {
        root.VisualWaveDromParameters.decorate(display, parameterSource, parameterWindow);
      }
      batchWaveStrokes(svg);
      const count = batchNumericLabels(svg);
      if (display === this.display) {
        this.numericCount = count.packed;
        this.dataLabelCount = count.cells;
      }
      reserveCursorHeader(svg);
      return svg;
    }

    collectGeometry() {
      const lanes = getLaneGroups(this.svg);
      // Measure the grid, not the ink. A flat signal has zero ink height
      // and clock arrows can protrude to the left of the first cycle.
      const socket = this.svg.querySelector('defs #socket rect');
      const unit = Number(socket?.getAttribute('width')) || 20;
      const rowHeight = Number(socket?.getAttribute('height')) || 20;
      const tick = this.svg.querySelector('[id^="gmarks_"] line[id^="gmark_1_"]');
      this.cycleWidth = Number(tick?.getAttribute('x1')) || 2 * unit * horizontalScale(this.renderSource);
      this.laneBounds = lanes.map(lane => {
        const origin = lane.getCTM();
        if (!origin) return getElementBounds(lane);
        const draw = lane.querySelector('[id^="wavelane_draw_"]');
        // WaveDrom reserves one socket after the plot, and shifts the
        // grid half a unit for crisp lines. This also works with marks off.
        const width = this.svgMetrics.width - (origin.e - 0.5) - unit;
        const height = Number(draw?.getAttribute('data-vwd-data-height')) || rowHeight;
        return { x: origin.e, y: origin.f, width: Math.max(0, width), height };
      });
      this.plotBounds = unionBounds(this.laneBounds, this.svgMetrics);
      if (this.plotBounds.width < 1) this.plotBounds = { ...this.svgMetrics };
      this.buildFrozenLabels();
    }

    forEachPane(callback, includeHidden) {
      if (this.split) this.split.forEachPane(callback, includeHidden);
      else callback();
    }

    buildFrozenLabels() {
      const labels = [];
      // Group captions can share the center of a signal row. They belong to a
      // separate column and must not participate in signal pitch calculations.
      const groups = this.svg?.querySelector('g[id^="groups_"]');
      const bounds = groups?.querySelector('path') && getElementBounds(groups);
      this.frozenGroup = bounds ? { id: groups.id, width: bounds.x + bounds.width - this.svgMetrics.x + 4 } : null;
      const infoTexts = this.svg ? this.svg.querySelectorAll('g[id^="wavelane_"] text.info') : [];
      infoTexts.forEach((text) => {
        const bounds = getElementBounds(text);
        if (!bounds || !String(text.textContent || '').trim()) return;
        labels.push({ text: text.textContent, y: bounds.y + bounds.height / 2 });
      });
      this.frozenLabelData = labels.sort((left, right) => left.y - right.y);
      labels.forEach((label, index) => {
        label.pitch = Math.min(index ? label.y - labels[index - 1].y : Infinity,
          index + 1 < labels.length ? labels[index + 1].y - label.y : Infinity);
      });
      this.forEachPane(() => {
        this.frozenLabelNodes = [];
        this.frozenLabelView = null;
        this.frozenLabels.innerHTML = '';
      }, true);
      this.updateFrozenLabels();
      if (this.textEdit) this.positionTextEditor();
    }

    scheduleViewportUpdate() {
      if (this.viewportFrame || this.destroyed) return;
      this.viewportFrame = requestAnimationFrame(() => {
        this.viewportFrame = 0;
        if (this.destroyed) return;
        this.flushCanvasPan();
        this.updateFrozenLabels();
        if (this.textEdit) this.positionTextEditor();
      });
    }

    updateFrozenLabels() {
      this.scheduleZoomDetail();
      // Measure both scrollports before moving any labels. Otherwise every
      // read for the second pane forces layout of the first pane's text.
      const sizes = (this.split?.visiblePanes() || [this]).map(({ viewport }) => ({
        viewportWidth: viewport.clientWidth, height: viewport.clientHeight, scrollWidth: viewport.scrollWidth,
        scrollLeft: viewport.scrollLeft, scrollTop: viewport.scrollTop
      }));
      this.forEachPane(pane => this.updateFrozenPaneLabels(sizes[pane?.index || 0]));
    }

    updateFrozenPaneLabels({ viewportWidth, height, scrollWidth, scrollLeft, scrollTop }) {
      if (!this.frozenLabels || !this.svg || !this.svgMetrics || !this.plotBounds) return;
      const labels = this.frozenLabelData;
      const active = scrollWidth > viewportWidth + 4 && scrollLeft > 4 && (labels.length > 0 || !!this.frozenGroup);
      if (active !== this.frozenLabelsActive) {
        this.frozenLabels.classList.toggle('active', active);
        this.frozenLabelsActive = active;
      }
      if (!active) return;
      const offsetY = this.surfaceOrigin?.top || 0;
      const scale = this.scale;
      const originY = this.svgMetrics.y;
      const groupWidth = this.frozenGroup ? Math.min(144, this.frozenGroup.width * scale) : 0;
      const width = clamp((this.plotBounds.x - this.svgMetrics.x) * scale + 4, Math.max(84, groupWidth + 60), 230);
      const previous = this.frozenLabelView;
      if (!previous || previous.width !== width) this.frozenLabels.style.width = width + 'px';
      if (!previous || previous.height !== height) this.frozenLabels.style.height = height + 'px';
      if (previous && previous.scrollTop === scrollTop && previous.offsetY === offsetY
          && previous.scale === scale && previous.originY === originY && previous.height === height) return;

      let groups = previous?.groups;
      if (this.frozenGroup) {
        if (!groups) {
          groups = createSvgElement('svg', { class: 'presenter-frozen-groups', height: '100%', preserveAspectRatio: 'none' });
          groups.appendChild(createSvgElement('use', { href: '#' + this.frozenGroup.id }));
          this.frozenLabels.appendChild(groups);
        }
        if (!previous || previous.scale !== scale) {
          groups.setAttribute('width', groupWidth);
          this.frozenLabels.style.setProperty('--presenter-group-width', groupWidth + 'px');
        }
        groups.setAttribute('viewBox', [this.svgMetrics.x, originY + (scrollTop - offsetY) / scale,
          this.frozenGroup.width, height / scale].join(' '));
      } else if (!previous) this.frozenLabels.style.removeProperty('--presenter-group-width');

      // Only materialize visible names. Horizontal pan reuses the existing layout entirely.
      const minimumY = originY + (scrollTop - offsetY - 18) / scale;
      const maximumY = originY + (scrollTop - offsetY + height + 18) / scale;
      let low = 0;
      let high = labels.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (labels[middle].y < minimumY) low = middle + 1;
        else high = middle;
      }
      let count = 0;
      for (let index = low; index < labels.length && labels[index].y <= maximumY; index++) {
        const entry = labels[index];
        let label = this.frozenLabelNodes[count];
        if (!label) {
          label = document.createElement('span');
          label.className = 'presenter-frozen-label';
          this.frozenLabels.appendChild(label);
          this.frozenLabelNodes.push(label);
        }
        if (label.textContent !== entry.text) label.textContent = entry.text;
        const pitch = entry.pitch * scale;
        const size = pitch < 14 ? Math.max(1, Math.floor(pitch * 0.9)) + 'px' : '';
        if (label.style.fontSize !== size) label.style.fontSize = size;
        const top = (offsetY + (entry.y - originY) * scale - scrollTop - 9) + 'px';
        if (label.style.top !== top) label.style.top = top;
        count++;
      }
      while (this.frozenLabelNodes.length > count) this.frozenLabelNodes.pop().remove();
      this.frozenLabelView = { scrollTop: scrollTop, offsetY: offsetY, scale: scale, groups,
        originY: originY, height: height, width: width };
    }

    fitScale() {
      const panes = this.split ? this.split.visiblePanes() : [this];
      let scale = 2.2;
      for (const { viewport } of panes) {
        scale = Math.min(scale, Math.max(1, viewport.clientWidth - 58) / this.svgMetrics.width,
          Math.max(1, viewport.clientHeight - 46) / this.svgMetrics.height);
      }
      return scale;
    }

    limitScale(scale) {
      // The normal zoom floor must not crop a wide page in a narrow pane.
      const floor = scale < MIN_SCALE ? Math.min(MIN_SCALE, this.fitScale()) : MIN_SCALE;
      return clamp(scale, floor, MAX_SCALE);
    }

    setScale(scale, centerContent, options) {
      const settings = options || {};
      if (!settings.deferViewportSync && this.wheelZoomTimer) this.finishWheelZoom();
      const previousScale = this.scale;
      this.scale = this.limitScale(scale);
      const sizes = (this.split?.visiblePanes() || [this]).map(({ viewport }) => ({
        width: viewport.clientWidth, height: viewport.clientHeight
      }));
      // Contain each dense SVG (including the split pane's <use> mirror)
      // so Chromium can reuse it while repainting the annotation overlay.
      const cells = this.laneBounds.length * (this.renderWindow.end - this.renderWindow.start);
      // Long labels fitted with textLength still cost a repaint, even though
      // they cannot join a packed run of numbers.
      const dense = CHROMIUM_VERSION && this.dataLabelCount >= 6000 && (cells >= 65536 || CHROMIUM_VERSION <= 104);
      const overview = dense && this.svgMetrics.width * this.svgMetrics.height
        * (this.scale * root.devicePixelRatio) ** 2 * sizes.length <= PREVIEW_PIXELS;
      this.forEachPane(pane => {
        const display = pane?.display || this.display;
        display.style.contain = dense ? 'paint' : '';
        display.style.willChange = overview ? 'opacity' : '';
        this.setPaneScale(centerContent, sizes[pane?.index || 0]);
      });
      if (previousScale !== this.scale && this.markGeometry.size) this.rescaleAnnotations();
      if (!settings.deferViewportSync) {
        if (this.split) this.split.syncScroll(this.viewport, true);
        this.updateFrozenLabels();
        if (this.textEdit) this.positionTextEditor();
      }
    }

    setPaneScale(centerContent, { width, height }) {
      const scaledWidth = this.svgMetrics.width * this.scale;
      const scaledHeight = this.svgMetrics.height * this.scale;
      const marginX = 24, marginY = 20;
      // Keep a fixed layout origin: Chromium can round rotated group labels
      // differently in the SVG mirror when the entire margin is transformed.
      if (!this.surfaceOrigin) {
        this.surface.style.left = marginX + 'px';
        this.surface.style.top = marginY + 'px';
      }
      const left = Math.max(marginX, (width - scaledWidth) / 2);
      const top = Math.max(marginY, (height - scaledHeight) / 2);
      // Only the extra centering space moves during zoom.
      this.surfaceOrigin = { left, top };
      this.surface.style.transform = 'translate(' + (left - marginX) + 'px,' + (top - marginY) + 'px) scale(' + this.scale + ')';
      this.stageContent.style.width = Math.max(width, scaledWidth + left + marginX) + 'px';
      this.stageContent.style.height = Math.max(height, scaledHeight + top + marginY) + 'px';
      if (centerContent) {
        this.viewport.scrollLeft = Math.max(0, (this.stageContent.scrollWidth - this.viewport.clientWidth) / 2);
        this.viewport.scrollTop = Math.max(0, (this.stageContent.scrollHeight - this.viewport.clientHeight) / 2);
      }
    }

    scheduleRefit() {
      if (this.fitMode) requestAnimationFrame(() => {
        if (this.fitMode && !this.destroyed) this.fitToWindow(false);
      });
    }

    fitToWindow(showMessage) {
      if (!this.svg || !this.svgMetrics) return;
      this.clearPendingWheelZoom();
      this.fitMode = true;
      this.setScale(this.fitScale(), true);
      if (showMessage) this.showToast('已适应当前窗口');
    }

    handleWheel(event) {
      if (this.handleShapeWheel(event)) return;
      if (!event.ctrlKey || !this.svg) return;
      event.preventDefault();
      const viewport = event.currentTarget || this.viewport;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1;
      const pixels = event.deltaY * unit;
      if (!pixels || !Number.isFinite(pixels)) return;
      if (this.pendingWheelZoom && this.pendingWheelZoom.viewport !== viewport) this.flushWheelZoom();
      this.fitMode = false;
      this.pendingWheelZoom = {
        viewport, clientX: event.clientX, clientY: event.clientY,
        pixels: pixels + (this.pendingWheelZoom?.pixels || 0)
      };
      if (this.wheelZoomFrame) return;
      this.wheelZoomFrame = requestAnimationFrame(() => {
        this.wheelZoomFrame = 0;
        this.flushWheelZoom();
      });
    }

    flushWheelZoom() {
      const pending = this.pendingWheelZoom;
      if (!pending) return;
      this.clearPendingWheelZoom();
      if (!this.destroyed && this.svg) this.applyWheelZoom(pending);
    }

    clearPendingWheelZoom() {
      if (this.wheelZoomFrame) cancelAnimationFrame(this.wheelZoomFrame);
      this.wheelZoomFrame = 0;
      this.pendingWheelZoom = null;
    }

    scheduleZoomDetail() {
      const overview = this.zoomPreview;
      if (!overview?.images && !this.detailZoomOnly) return;
      const panes = this.split ? this.split.visiblePanes() : [this];
      // Panning before the zoom timeout must not expose a blank strip.
      if (this.wheelZoomTimer) {
        if (this.zoomDetail?.motion && !this.activeZoomImages) return;
        if ((overview?.images && this.activeZoomImages === overview.images) || coversZoomArea(this, panes)) return;
        this.finishWheelZoom();
      }
      const needDetail = this.detailZoomOnly ? !this.fitMode
        : this.scale * root.devicePixelRatio > overview.scale * 1.15;
      // At rest, leave room for the next zoom gesture, even when the old
      // preview still covers the current viewport at its resolution limit.
      const requiredScale = this.detailZoomOnly ? this.limitScale(this.scale * 1.5) : this.scale;
      if (needDetail && coversZoomArea(this, panes, requiredScale)) return;
      discardPreview(this.zoomDetail);
      this.zoomDetail = null;
      if (!needDetail) return;
      const detail = this.zoomDetail = { buffers: [] };
      detail.timer = setTimeout(() => {
        buildZoomDetail(this, detail).catch(() => {
          discardPreview(detail);
          if (this.zoomDetail === detail) this.zoomDetail = null;
        });
      }, 95);
    }

    finishWheelZoom(reuseMotion = false) {
      clearTimeout(this.wheelZoomTimer);
      this.wheelZoomTimer = 0;
      this.app?.classList.remove('is-wheel-zooming');
      const motion = this.zoomDetail?.motion ? this.zoomDetail : null;
      const keep = reuseMotion && motion && this.activeZoomImages;
      if (this.activeZoomImages) {
        for (const pane of this.split?.panes || [this]) pane.display.classList.remove('is-previewing');
        for (const image of this.activeZoomImages) image.remove();
        this.activeZoomImages = null;
      }
      if (keep) {
        // Show the real SVG now. Reuse the detached page only across short
        // pauses, then replace it with a sharper crop under the same budget.
        motion.timer = setTimeout(() => {
          if (motion !== this.zoomDetail) return;
          discardPreview(motion);
          this.zoomDetail = null;
          this.scheduleZoomDetail();
        }, 900);
      } else if (motion) {
        discardPreview(motion);
        this.zoomDetail = null;
      }
    }

    resetWheelZoom() {
      this.detailZoomOnly = false;
      this.motionZoomEnabled = false;
      this.clearPendingWheelZoom();
      this.finishWheelZoom();
      discardPreview(this.zoomDetail);
      this.zoomDetail = null;
      discardPreview(this.zoomPreview);
      this.zoomPreview = null;
    }

    beginWheelZoom(panes, scale) {
      const overview = this.zoomPreview;
      const images = overview?.images && scale * root.devicePixelRatio <= overview.scale * 1.15
        ? overview.images : coversZoomArea(this, panes) ? this.zoomDetail.images : null;
      if (this.activeZoomImages && this.activeZoomImages !== images) this.finishWheelZoom();
      if (!images && this.motionZoomEnabled && !this.zoomDetail?.motion
          && this.viewport.clientWidth * this.viewport.clientHeight * root.devicePixelRatio ** 2 > 2 * 1024 * 1024) {
        discardPreview(this.zoomDetail);
        const job = this.zoomDetail = { motion: true, buffers: [] };
        buildMotionPreview(this, job, panes.length).catch(() => discardPreview(job));
      }
      if (images && !this.activeZoomImages) {
        if (this.zoomDetail?.motion) clearTimeout(this.zoomDetail.timer);
        this.activeZoomImages = images;
        panes.forEach(({ display }, index) => {
          display.after(images[index]);
          display.classList.add('is-previewing');
        });
      }
      if (this.useWheelZoomLayer || images || this.zoomDetail?.motion) {
        if (images === overview?.images && this.zoomDetail) {
          discardPreview(this.zoomDetail);
          this.zoomDetail = null;
        }
        clearTimeout(this.wheelZoomTimer);
        this.wheelZoomTimer = setTimeout(() => {
          this.finishWheelZoom(true);
          this.scheduleZoomDetail();
        }, 200);
      }
    }

    applyWheelZoom(pending) {
      const scale = this.limitScale(this.scale * Math.exp(-pending.pixels * 0.0016));
      if (scale === this.scale) return;
      const panes = this.split ? this.split.visiblePanes() : [this];
      const source = panes.find(pane => pane.viewport === pending.viewport);
      if (!source) return;
      if (this.useWheelZoomLayer && !this.wheelZoomTimer) this.app.classList.add('is-wheel-zooming');
      const ratio = scale / this.scale;
      const rect = pending.viewport.getBoundingClientRect();
      // Scale the wave, not its centered margins. Keep the other pane centered
      // on its independent axis, even when both panes were showing different rows.
      const anchors = panes.map(pane => {
        const { viewport, surfaceOrigin, zoomOffset } = pane;
        const x = pane === source ? pending.clientX - rect.left : viewport.clientWidth / 2;
        const y = pane === source ? pending.clientY - rect.top : viewport.clientHeight / 2;
        const left = viewport.scrollLeft;
        const top = viewport.scrollTop;
        const previous = zoomOffset?.scale === this.scale && zoomOffset.sequence === this.renderSequence ? zoomOffset : null;
        const dx = previous?.left === left ? previous.dx : 0;
        const dy = previous?.top === top ? previous.dy : 0;
        return {
          pane,
          left: (left + x - surfaceOrigin.left) * ratio - x + clamp(dx * ratio, -0.5, 0.5),
          top: (top + y - surfaceOrigin.top) * ratio - y + clamp(dy * ratio, -0.5, 0.5)
        };
      });
      // Suppress the first expensive SVG layout before changing its transform.
      // The post-scroll check in scheduleZoomDetail revalidates both panes.
      this.beginWheelZoom(panes, scale);
      this.setScale(scale, false, { deferViewportSync: true });
      for (const anchor of anchors) {
        const { viewport, surfaceOrigin } = anchor.pane;
        anchor.left += surfaceOrigin.left;
        anchor.top += surfaceOrigin.top;
        if (anchor.pane === source || this.split.mode !== 'rows') viewport.scrollLeft = Math.round(anchor.left);
        if (anchor.pane === source || this.split.mode !== 'columns') viewport.scrollTop = Math.round(anchor.top);
      }
      if (this.split) this.split.syncScroll(pending.viewport, true);
      // WebKit truncates scroll positions. Carry only subpixel rounding forward,
      // never the distance lost to a scroll limit or a subsequent manual pan.
      const target = anchors.find(anchor => anchor.pane === source);
      for (const { pane, left, top } of anchors) {
        const x = pane.viewport.scrollLeft;
        const y = pane.viewport.scrollTop;
        const dx = (this.split?.mode === 'rows' ? target.left : left) - x;
        const dy = (this.split?.mode === 'columns' ? target.top : top) - y;
        pane.zoomOffset = { scale, sequence: this.renderSequence, left: x, top: y,
          dx: Math.abs(dx) < 1 ? dx : 0, dy: Math.abs(dy) < 1 ? dy : 0 };
      }
      this.updateFrozenLabels();
      if (this.textEdit) this.positionTextEditor();
    }

    updateWindowControls() {
      const total = Math.max(0, Number(this.metrics.maxWaveLength) || 0);
      const large = total > this.windowSize;
      this.windowControls.hidden = !large;
      if (!large) return;
      const start = this.renderWindow ? this.renderWindow.start : this.windowStart;
      const end = this.renderWindow ? this.renderWindow.end : Math.min(total, start + this.windowSize);
      this.windowRange.textContent = '列 ' + (start + 1) + '-' + end + ' / ' + total;
      const prev = this.windowControls.querySelector('[data-action="window-prev"]');
      const next = this.windowControls.querySelector('[data-action="window-next"]');
      prev.disabled = start <= 0;
      next.disabled = end >= total;
    }

    async moveWindow(direction) {
      const total = Math.max(0, Number(this.metrics.maxWaveLength) || 0);
      if (total <= this.windowSize) return;
      const maxStart = Math.max(0, total - this.windowSize);
      const current = clamp(this.windowStart, 0, maxStart);
      // A partial last page overlaps the previous one. Undo that overlap
      // when going back, except when a live edit clipped a longer step:
      // in that case move a full window from the currently visible start.
      const lastPage = current === maxStart && current === this.windowStart;
      const next = lastPage && direction < 0
        ? Math.max(0, (Math.ceil(current / this.windowSize) - 1) * this.windowSize)
        : clamp(current + direction * this.windowSize, 0, maxStart);
      if (next === current) return;
      this.windowStart = next;
      if (await this.renderWave({ preserveView: false })) {
        this.showToast('已显示列 ' + (this.renderWindow.start + 1) + '-' + this.renderWindow.end);
      }
    }

    setTool(tool, force) {
      if (this.split) this.split.close(false);
      const next = String(tool || '');
      this.finishTextEdit(true);
      this.finishGesture(false);
      const hadSelectedMark = !!this.selectedMarkId;
      this.selectedMarkId = null;
      this.markPick = null;
      this.lastHistoryEdit = null;
      this.closeShapeOptions();
      if (next === 'focus') {
        if (this.focusEnabled && !force) {
          this.clearFocus();
        } else {
          this.focusEnabled = true;
          this.tool = 'focus';
          this.focusOptions.hidden = false;
          this.positionFocusOptions();
        }
      } else {
        this.tool = !force && this.tool === next ? '' : next;
        this.closeFocusOptions();
      }
      if (this.tool !== 'pointer') {
        this.hideLaser();
        this.clearPointerStroke();
      }
      this.updateToolState();
      if (hadSelectedMark) this.refreshMarkSelection();
      if (isShapeKind(this.tool) || this.tool === 'pen' || this.tool === 'pointer') this.openShapeOptions();
      this.viewport.focus({ preventScroll: true });
    }

    selectCursor(cursor, force) {
      const next = cursor === 'B' ? 'B' : 'A';
      const active = this.tool === 'cursor' && this.activeCursor === next;
      this.activeCursor = next;
      this.setTool(!force && active ? '' : 'cursor', true);
    }

    updateToolState() {
      this.toolButtons.forEach((button) => {
        const active = button.dataset.tool === 'focus' ? this.focusEnabled : button.dataset.tool === this.tool;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', active ? 'true' : 'false');
        if (button.dataset.tool === 'focus') button.setAttribute('aria-expanded', this.focusOptions.hidden ? 'false' : 'true');
      });
      this.cursorButtons.forEach((button) => {
        const active = this.tool === 'cursor' && button.dataset.cursor === this.activeCursor;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      this.focusOptions.querySelectorAll('input').forEach((input) => { input.checked = input.value === this.focusMode; });
      this.forEachPane(() => {
        this.overlay.classList.remove('tool-pointer', 'tool-focus', 'tool-pen', 'tool-eraser', 'tool-text', 'tool-cursor', 'tool-arrow', 'tool-rectangle');
        if (this.tool) this.overlay.classList.add('tool-' + this.tool);
        this.viewport.classList.toggle('can-pan', !this.tool);
      });
      this.updateCopyControls();
      this.updateShapeControls();
      this.updateHistoryControls();
    }

    recordAnnotationChange(before, reason, mergeKey) {
      if (JSON.stringify(before) === JSON.stringify(this.annotations)) return false;
      const now = Date.now();
      const merge = mergeKey && this.lastHistoryEdit && this.lastHistoryEdit.key === mergeKey
        && now - this.lastHistoryEdit.time < 350 && !this.redoStack.length;
      if (!merge) this.undoStack.push(before);
      this.lastHistoryEdit = mergeKey ? { key: mergeKey, time: now } : null;
      if (this.undoStack.length > HISTORY_LIMIT) this.undoStack.shift();
      this.redoStack.length = 0;
      this.updateHistoryControls();
      this.updateSaveControls();
      this.log('presenter-annotation', { phase: reason, undoCount: this.undoStack.length, markCount: this.annotations.marks.length });
      return true;
    }

    updateHistoryControls() {
      if (!this.app) return;
      this.app.querySelector('[data-action="undo"]').disabled = !this.undoStack.length;
      this.app.querySelector('[data-action="redo"]').disabled = !this.redoStack.length;
    }

    restoreHistory(redo) {
      this.finishGesture(false);
      this.lastHistoryEdit = null;
      this.markPick = null;
      const from = redo ? this.redoStack : this.undoStack;
      const to = redo ? this.undoStack : this.redoStack;
      if (!from.length) return;
      to.push(cloneValue(this.annotations));
      this.annotations = from.pop();
      const selectedShape = this.selectedShape();
      if (selectedShape) this.shapeStyles[selectedShape.kind] = this.shapeStyle(selectedShape);
      this.focusEnabled = !!this.annotations.focus;
      if (this.annotations.focus) this.focusMode = this.annotations.focus.mode;
      else if (this.tool === 'focus') this.tool = '';
      this.closeFocusOptions();
      this.drawAnnotations();
      this.updateToolState();
      this.updateSaveControls();
      this.viewport.focus({ preventScroll: true });
    }

    clearFocus() {
      const before = cloneValue(this.annotations);
      this.annotations.focus = null;
      this.focusEnabled = false;
      if (this.tool === 'focus') this.tool = '';
      this.closeFocusOptions();
      this.recordAnnotationChange(before, 'focus-clear');
      this.forEachPane(() => this.drawFocusLayer());
      this.updateToolState();
    }

    setFocusMode(mode) {
      if (!['rows', 'columns', 'rectangle'].includes(mode)) return;
      const before = cloneValue(this.annotations);
      if (mode !== this.focusMode) this.annotations.focus = null;
      this.focusMode = mode;
      this.focusEnabled = true;
      this.tool = 'focus';
      this.selectedMarkId = null;
      this.markPick = null;
      this.closeShapeOptions();
      this.hideLaser();
      this.clearPointerStroke();
      this.recordAnnotationChange(before, 'focus-mode');
      this.forEachPane(() => this.drawFocusLayer());
      this.refreshMarkSelection();
      this.updateToolState();
    }

    closeFocusOptions() {
      if (!this.focusOptions) return;
      this.focusOptions.hidden = true;
      this.app.querySelector('[data-tool="focus"]').setAttribute('aria-expanded', 'false');
    }

    positionPopover(element, x, y, above) {
      const width = document.documentElement.clientWidth;
      const height = document.documentElement.clientHeight;
      const box = element.getBoundingClientRect();
      element.style.left = clamp(x, 8, Math.max(8, width - box.width - 8)) + 'px';
      element.style.top = clamp(above ? y - box.height - 8 : y + 10,
        8, Math.max(8, height - box.height - 8)) + 'px';
    }

    positionFocusOptions() {
      const button = this.app.querySelector('[data-tool="focus"]').getBoundingClientRect();
      this.positionPopover(this.focusOptions, button.left, button.top, true);
    }

    handleOutsidePointerDown(event) {
      if (this.settingsOptions && !this.settingsOptions.hidden && !this.settingsOptions.contains(event.target)
          && !event.target.closest('[data-action="settings"]')) this.closeSettings(false);
      if (this.textEdit && !this.textEditor.contains(event.target)) this.finishTextEdit(true, false);
      if (!this.focusOptions.hidden && !this.focusOptions.contains(event.target)
          && !event.target.closest('[data-tool="focus"]')) this.closeFocusOptions();
      if (this.shapeOptions && !this.shapeOptions.hidden && !this.shapeOptions.contains(event.target)
          && !event.target.closest('[data-action="shape-style"], [data-tool="arrow"], [data-tool="rectangle"]')) this.closeShapeOptions();
      if (this.copyOptions && !this.copyOptions.hidden && !this.copying && !this.gifController && !this.copyOptions.contains(event.target)
          && !event.target.closest('[data-action="copy-image"]')) this.closeCopyOptions();
    }

    updateCopyControls() {
      if (this.split) this.split.updateControls();
      if (!this.copyOptions) return;
      const ready = !!this.svg && !this.copying && !this.gifController;
      this.copyButton.disabled = !ready;
      this.copyOptions.setAttribute('aria-busy', String(this.copying || !!this.gifController));
      this.copyOptions.querySelector('[data-action="copy-full"]').disabled = !ready;
      const focusButton = this.copyOptions.querySelector('[data-action="copy-focus"]');
      const hasFocus = ready && !!this.getFocusBounds();
      focusButton.disabled = !hasFocus;
      this.setShortcutTitle(focusButton, hasFocus ? '复制聚焦区域、波形名和批注' : '请先选择聚焦区域');
      this.copyOptions.querySelector('[data-action="copy-close"]').disabled = this.copying;
      const gifButton = this.copyOptions.querySelector('[data-action="copy-gif"]');
      if (gifButton) gifButton.disabled = !ready;
      this.updateGifControls();
    }

    openCopyOptions() {
      this.updateCopyControls();
      this.copyStatus.hidden = true;
      this.copyOptions.hidden = false;
      this.copyButton.setAttribute('aria-expanded', 'true');
      this.positionCopyOptions();
    }

    closeCopyOptions() {
      if (!this.copyOptions) return;
      if (this.gifController) this.gifController.abort();
      this.clearGifResult();
      if (this.gifOptions) this.gifOptions.hidden = true;
      this.gifStepEntries = [];
      if (this.gifStepList) this.gifStepList.replaceChildren();
      const gifButton = this.copyOptions.querySelector('[data-action="copy-gif"]');
      if (gifButton) gifButton.setAttribute('aria-expanded', 'false');
      this.copyOptions.hidden = true;
      this.copyButton.setAttribute('aria-expanded', 'false');
    }

    positionCopyOptions() {
      const button = this.copyButton.getBoundingClientRect();
      this.positionPopover(this.copyOptions, button.left, button.bottom, false);
    }

    createScreenshot(request) {
      if (this.destroyed) throw new Error('capture-cancelled');
      const fullRender = request.mode === 'full' && request.total > request.window.size;
      if (fullRender && (request.total > 2000 || request.total * Math.max(1, request.rowKeys.length) > 50000)) {
        throw new Error('image-too-large');
      }
      const prefix = 'presenter-capture-' + (++this.copySequence) + '-';
      const host = document.createElement('div');
      // Match the live view's font metrics before WaveDrom measures names
      // and fits labels, even when the export regenerates the full SVG.
      host.className = 'presenter-wave-display';
      host.style.cssText = 'position:fixed;left:-100000px;top:0;opacity:0;pointer-events:none';
      document.body.appendChild(host);
      try {
        let svg = request.svg;
        if (fullRender || !svg) {
          const display = document.createElement('div');
          display.id = prefix + '0';
          host.appendChild(display);
          svg = this.prepareWave(prefix, cloneValue(request.source), display, request.parameterSource,
            fullRender ? null : request.parameterWindow);
        } else if (request.mode === 'focus' && host.attachShadow) {
          // The copy has its own WaveDrom stylesheet and repeats the live
          // glyph IDs. Isolate both to avoid relayout of the entire stage.
          // Annotations stay outside so they retain the presenter's styles.
          const holder = document.createElement('div');
          host.appendChild(holder);
          svg.style.textRendering = 'geometricPrecision';
          svg.style.display = 'block';
          holder.attachShadow({ mode: 'closed' }).appendChild(svg);
        } else {
          host.appendChild(svg);
        }
        const snapshot = new PresenterView({});
        snapshot.svg = svg;
        snapshot.svgMetrics = getSvgMetrics(svg);
        snapshot.renderSource = request.source;
        snapshot.renderWindow = fullRender ? { start: 0, end: request.total, size: request.total } : request.window;
        snapshot.rowKeys = request.rowKeys;
        snapshot.rowKeyIndices = new Map(request.rowKeys.map((key, index) => [key, index]));
        snapshot.annotations = request.annotations;
        snapshot.markClipId = prefix + 'marks';
        snapshot.buildFrozenLabels = function () {};
        snapshot.updateMeasurements = function () {};
        snapshot.collectGeometry();
        snapshot.overlay = createSvgElement('svg', {
          class: 'presenter-overlay', width: snapshot.svgMetrics.width, height: snapshot.svgMetrics.height,
          viewBox: [snapshot.svgMetrics.x, snapshot.svgMetrics.y, snapshot.svgMetrics.width, snapshot.svgMetrics.height].join(' ')
        });
        host.appendChild(snapshot.overlay);
        snapshot.drawAnnotations();
        const focus = snapshot.annotations.focus;
        let focusRows = [];
        if (focus) {
          const first = focus.mode === 'columns' ? 0 : Math.min(snapshot.resolveAnchorRow(focus.start), snapshot.resolveAnchorRow(focus.end));
          const last = focus.mode === 'columns' ? request.rowKeys.length - 1 : Math.max(snapshot.resolveAnchorRow(focus.start), snapshot.resolveAnchorRow(focus.end));
          for (let row = first; row <= last; row++) focusRows.push(row);
        }
        const bounds = snapshot.getFocusBounds();
        if (request.mode === 'focus' && bounds) unpackFocusLabels(svg, bounds);
        return root.VisualWaveDromPresenterExport.compose({
          svg: svg, overlay: snapshot.overlay, metrics: snapshot.svgMetrics, plot: snapshot.plotBounds,
          names: getLaneGroups(svg).map((lane) => getElementBounds(lane.querySelector('text.info'))),
          focus: bounds, focusRows: focusRows
        }, request.mode);
      } finally {
        host.remove();
      }
    }

    async copyScreenshot(mode) {
      if (this.copying || this.gifController || !this.svg) return false;
      const api = root.VisualWaveDromPresenterExport;
      if (!api || typeof this.adapter.renderScreenshot !== 'function') {
        this.showToast('图片复制模块未加载，请刷新页面后重试。', true);
        return false;
      }
      if (mode === 'focus' && !this.getFocusBounds()) {
        this.showToast('请先选择聚焦区域。', true);
        return false;
      }
      this.finishGesture(false);
      this.finishTextEdit(true);
      const fullRender = mode === 'full' && this.metrics.maxWaveLength > this.renderWindow.size;
      const request = {
        mode: mode, source: this.renderSource,
        svg: mode === 'focus' ? cloneFocusWave(this, this.getFocusBounds())
          : fullRender ? null : this.svg.cloneNode(true),
        parameterSource: this.source, parameterWindow: this.renderWindow,
        total: this.metrics.maxWaveLength,
        window: { start: this.renderWindow.start, end: this.renderWindow.end, size: this.renderWindow.size },
        rowKeys: this.rowKeys.slice(), annotations: cloneValue(this.annotations)
      };
      const filename = (this.titleEl.textContent.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 96) || 'VisualWaveDrom') + '.png';
      this.copying = true;
      this.copyStatus.hidden = false;
      this.copyStatus.textContent = '正在生成图片...';
      this.updateCopyControls();
      this.log('presenter-copy', { phase: 'start', mode: mode });
      const rendering = new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)))
        .then(() => this.createScreenshot(request))
        .then((result) => this.adapter.renderScreenshot(result.svg, result.metrics));
      try {
        const result = await api.writeImage(rendering, this.adapter.downloadImage, filename);
        if (!this.destroyed) {
          this.closeCopyOptions();
          this.showToast(result.copied ? '图片已复制到剪贴板。' : '图片剪贴板不可用，已下载 PNG。');
          this.log('presenter-copy', {
            phase: result.copied ? 'copied' : 'downloaded', mode: mode, reason: result.reason,
            width: result.image.width, height: result.image.height
          });
        }
        return true;
      } catch (error) {
        const messages = {
          'image-too-large': '整张图片过大，请缩小聚焦范围后选择“仅聚焦区域”。',
          'missing-focus': '请先选择聚焦区域。',
          'focus-outside-waveform': '聚焦区域未包含波形，请重新选择。',
          'missing-waveform': '当前波形未成功渲染，无法复制图片。',
          'clipboard-unavailable': '浏览器无法复制图片，请检查剪贴板权限。',
          'capture-cancelled': '已取消图片生成。'
        };
        if (!this.destroyed) {
          this.copyStatus.textContent = messages[error.message] || ('图片生成失败：' + error.message);
          this.log('presenter-copy', { phase: 'error', mode: mode, message: error.message });
        }
        return false;
      } finally {
        this.copying = false;
        if (!this.destroyed) this.updateCopyControls();
      }
    }

    toggleGifOptions() {
      if (this.copying || this.gifController) return;
      this.gifOptions.hidden = !this.gifOptions.hidden;
      this.copyOptions.querySelector('[data-action="copy-gif"]').setAttribute('aria-expanded', String(!this.gifOptions.hidden));
      if (!this.gifOptions.hidden) {
        this.refreshGifStepList(false);
        this.clearGifResult();
        this.copyStatus.hidden = true;
        this.updateGifControls();
      }
      this.positionCopyOptions();
    }

    refreshGifStepList(preserveSelection) {
      const previous = this.gifStepEntries || [];
      const selected = new Set(Array.from(this.gifStepList.querySelectorAll('input:checked'))
        .map(input => previous[Number(input.dataset.step)]).filter(Boolean).map(entry => entry.step));
      this.gifStepEntries = this.steps.map(step => ({ step, title: step.title || DEFAULT_STEP_TITLE }));
      this.gifStepList.replaceChildren();
      this.gifStepEntries.forEach((entry, index) => {
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.dataset.step = String(index);
        input.checked = !preserveSelection || selected.has(entry.step);
        const text = document.createElement('span');
        text.textContent = (index + 1) + '. ' + entry.title;
        label.append(input, text);
        this.gifStepList.appendChild(label);
      });
    }

    selectedGifSteps() {
      if (!this.gifStepList) return [];
      return Array.from(this.gifStepList.querySelectorAll('input:checked'))
        .map(input => Number(input.dataset.step)).filter(index => Number.isInteger(index) && index >= 0 && index < this.steps.length)
        .sort((a, b) => a - b);
    }

    updateGifControls() {
      if (!this.gifFields) return;
      const busy = !!this.gifController;
      const entries = this.gifStepEntries || [];
      if (!busy && !this.gifOptions.hidden && (entries.length !== this.steps.length
          || this.steps.some((step, index) => entries[index].step !== step || entries[index].title !== (step.title || DEFAULT_STEP_TITLE)))) {
        this.refreshGifStepList(true);
        if (this.gifResult) this.copyStatus.textContent += ' 演讲步骤已变化，已更新下次生成的步骤选择。';
      }
      const count = this.selectedGifSteps().length;
      const delay = Number(this.gifDelay.value);
      const validDelay = this.gifDelay.value.trim() !== '' && Number.isFinite(delay) && delay >= 0.1 && delay <= 60;
      this.gifFields.disabled = busy || this.copying;
      this.gifSelectAll.checked = this.steps.length > 0 && count === this.steps.length;
      this.gifSelectAll.indeterminate = count > 0 && count < this.steps.length;
      this.gifCount.textContent = '已选 ' + count + ' / ' + this.steps.length;
      this.gifDelay.setAttribute('aria-invalid', String(!validDelay));
      const generate = this.copyOptions.querySelector('[data-action="gif-generate"]');
      const maxFrames = root.VisualWaveDromPresenterGif ? root.VisualWaveDromPresenterGif.maxFrames : 200;
      generate.disabled = busy || this.copying || !this.svg || count < 2 || count > maxFrames || !validDelay;
      this.setShortcutTitle(generate, count < 2 ? '请至少选择两个步骤' : count > maxFrames ? '每次最多选择 ' + maxFrames + ' 个步骤'
        : !validDelay ? '切换间隔应为 0.1 到 60 秒' : '生成并下载 GIF');
      this.copyOptions.querySelector('[data-action="gif-cancel"]').hidden = !busy;
      this.copyOptions.querySelector('[data-action="gif-download"]').hidden = !this.gifResult;
      this.gifProgress.hidden = !busy;
    }

    clearGifResult() {
      if (this.gifResultUrl) root.URL.revokeObjectURL(this.gifResultUrl);
      this.gifResultUrl = '';
      this.gifResult = null;
      if (this.gifImageHost) this.gifImageHost.replaceChildren();
      if (this.gifPreview) this.gifPreview.hidden = true;
      if (this.copyOptions) {
        const button = this.copyOptions.querySelector('[data-action="gif-download"]');
        if (button) button.hidden = true;
      }
    }

    createGifFrame(step, context) {
      let window = context.window;
      let source = context.source;
      if (context.total > context.windowSize) {
        const page = resolveStepPage(step, context.total, context.windowSize, context.cycleWidth || this.cycleWidth);
        const start = clamp(page.start, 0, Math.max(0, context.total - context.windowSize));
        if (start !== window.start || window.size !== context.windowSize) {
          const bigApi = root.VisualWaveDromBigData;
          if (!bigApi || typeof bigApi.createRenderWindow !== 'function') throw new Error('missing-waveform');
          window = bigApi.createRenderWindow(source, { start, size: context.windowSize, metrics: context.metrics });
          source = this.prepareWindowSource(window.source);
        }
      }
      checkGifFrameSize(window, context.rowKeys);
      // Other pages render from their own source, not the current SVG.
      const svg = window === context.window ? context.svg.cloneNode(true) : null;
      return this.createScreenshot({ mode: 'step', source, svg, total: context.total,
        parameterSource: context.parameterSource, parameterWindow: window,
        window: { start: window.start, end: window.end, size: window.size }, rowKeys: context.rowKeys,
        annotations: step.annotations || emptyAnnotations() });
    }

    async generateGif() {
      if (this.copying || this.gifController || !this.svg) return false;
      const api = root.VisualWaveDromPresenterGif;
      if (!api) { this.showToast('GIF 模块未加载，请刷新页面后重试。', true); return false; }
      this.updateGifControls();
      const indices = this.selectedGifSteps();
      const delay = Number(this.gifDelay.value) * 1000;
      this.finishGesture(false);
      this.finishTextEdit(true);
      this.finishStepTitleEdit(true);
      const steps = indices.map(index => index === this.stepIndex ? this.captureStep() : cloneValue(this.steps[index]));
      const context = { source: this.renderSource, total: this.metrics.maxWaveLength,
        parameterSource: this.source,
        metrics: this.metrics, rowKeys: this.rowKeys.slice(), windowSize: this.windowSize, cycleWidth: this.cycleWidth,
        window: { start: this.renderWindow.start, end: this.renderWindow.end, size: this.renderWindow.size } };
      const filename = (this.titleEl.textContent.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 96) || 'VisualWaveDrom') + '-steps.gif';
      const controller = new AbortController();
      this.gifController = controller;
      this.clearGifResult();
      this.copyStatus.hidden = false;
      this.gifProgress.value = 0;
      this.gifProgress.max = Math.max(1, steps.length * 2);
      this.updateCopyControls();
      const started = Date.now();
      let phase = '正在准备 GIF...';
      const showProgress = () => { if (!this.destroyed) this.copyStatus.textContent = phase + ' · ' + ((Date.now() - started) / 1000).toFixed(1) + ' 秒'; };
      showProgress();
      const timer = setInterval(showProgress, 250);
      this.log('presenter-gif', { phase: 'start', steps: indices.map(index => index + 1), delay });
      try {
        checkGifFrameSize(context.window, context.rowKeys);
        context.svg = this.svg.cloneNode(true);
        const result = await api.generate({ count: steps.length, delay, signal: controller.signal,
          renderFrame: index => this.createGifFrame(steps[index], context),
          onProgress: progress => {
            phase = (progress.phase === 'prepare' ? '正在准备步骤 ' : '正在编码步骤 ') + (indices[progress.index] + 1)
              + '（' + (progress.index + 1) + '/' + steps.length + '）';
            this.gifProgress.value = progress.completed;
            showProgress();
          }
        });
        if (this.destroyed || controller.signal.aborted) return false;
        this.gifResult = { ...result, filename };
        this.gifResultUrl = root.URL.createObjectURL(result.blob);
        const image = document.createElement('img');
        image.src = this.gifResultUrl;
        image.alt = '演讲步骤 GIF 预览';
        image.width = result.width;
        image.height = result.height;
        this.gifImageHost.replaceChildren(image);
        this.gifPreview.hidden = false;
        this.gifDetails.textContent = steps.length + ' 步 · ' + delay / 1000 + ' 秒/步 · ' + result.width + ' × ' + result.height;
        clearInterval(timer);
        const downloaded = await this.downloadGif();
        if (downloaded && !this.destroyed) this.copyStatus.textContent = 'GIF 已生成并下载。';
        this.log('presenter-gif', { phase: 'done', count: result.count, width: result.width, height: result.height, bytes: result.blob.size });
        return true;
      } catch (error) {
        if (!this.destroyed) {
          const messages = {
            'gif-steps-required': '请至少选择两个演讲步骤。',
            'gif-too-many-steps': '每次最多选择 200 个步骤，请减少勾选的步骤。',
            'gif-invalid-delay': '切换间隔应为 0.1 到 60 秒。',
            'gif-module-missing': 'GIF 编码模块未加载，请刷新页面后重试。',
            'gif-source-too-large': '步骤图片总量过大，请减少勾选的步骤。',
            'gif-output-too-large': 'GIF 文件超过 64 MB，请减少勾选的步骤。',
            'image-too-large': '步骤波形过大，请缩小列范围或减少信号行后重试。',
            'gif-cancelled': '已取消 GIF 生成。',
            'gif-worker-failed': 'GIF 编码失败，请刷新页面后重试。',
            'gif-image-load-failed': '步骤图片加载失败，请重新生成。'
          };
          this.copyStatus.textContent = messages[error.message] || ('GIF 生成失败：' + error.message);
          this.log('presenter-gif', { phase: controller.signal.aborted ? 'cancelled' : 'error', message: error.message });
        }
        return false;
      } finally {
        clearInterval(timer);
        if (this.gifController === controller) this.gifController = null;
        if (!this.destroyed) this.updateCopyControls();
      }
    }

    async downloadGif() {
      if (!this.gifResult || typeof this.adapter.downloadImage !== 'function') return false;
      try {
        await this.adapter.downloadImage(this.gifResult.blob, this.gifResult.filename);
        return true;
      } catch (error) {
        if (!this.destroyed) this.copyStatus.textContent = 'GIF 已生成，但下载失败，请点击“下载 GIF”重试。';
        this.log('presenter-gif', { phase: 'download-error', message: error.message });
        return false;
      }
    }

    selectedMark() {
      return this.annotations.marks.find((mark) => mark.id === this.selectedMarkId);
    }

    selectedShape() {
      const mark = this.selectedMark();
      return mark && isShapeKind(mark.kind) ? mark : null;
    }

    shapeContext() {
      return this.selectedShape() || (isShapeKind(this.tool) ? { kind: this.tool, ...this.shapeStyles[this.tool] }
        : this.tool === 'pen' || this.tool === 'pointer' ? { kind: this.tool, color: this.penColor } : null);
    }

    shapeStyle(shape) {
      const width = Number(shape.width);
      return {
        color: SHAPE_COLORS.some((color) => color[0] === shape.color) ? shape.color : SHAPE_COLORS[0][0],
        width: clamp(Number.isFinite(width) ? Math.round(width) : 3, 1, 16)
      };
    }

    updateShapeControls() {
      if (!this.shapeOptions) return;
      if (!this.selectedMark()) this.selectedMarkId = null;
      const context = this.shapeContext();
      this.shapeStyleButton.disabled = !context;
      if (!context) {
        this.closeShapeOptions();
        return;
      }
      const style = this.shapeStyle(context);
      const colorOnly = !isShapeKind(context.kind);
      const isPointer = context.kind === 'pointer';
      const title = colorOnly ? (isPointer ? '指示设置' : '画笔颜色') : '图形颜色和线宽';
      this.setShortcutTitle(this.shapeStyleButton, title);
      this.shapeStyleButton.setAttribute('aria-label', title);
      this.shapeStyleButton.querySelector('.presenter-style-swatch').style.backgroundColor = style.color;
      this.app.querySelector('#presenter-shape-width-value').textContent = isPointer ? '设置' : colorOnly ? '颜色' : style.width + ' px';
      this.shapeWidthRow.hidden = colorOnly;
      if (this.pointerClearRow) {
        this.pointerClearRow.hidden = !isPointer;
        this.pointerClearRow.querySelectorAll('input').forEach((input) => {
          input.checked = input.value === this.pointerClearMode;
        });
      }
      this.shapeWidthInput.disabled = colorOnly;
      this.shapeWidthInput.value = String(style.width);
      this.app.querySelector('#presenter-shape-width-output').textContent = style.width + ' px';
      this.app.querySelector('#presenter-shape-options-title').textContent = colorOnly ? title
        : (context.kind === 'arrow' ? '箭头' : '矩形') + '样式';
      this.shapeOptions.querySelectorAll('[data-shape-color]').forEach((swatch) => {
        swatch.setAttribute('aria-pressed', String(swatch.dataset.shapeColor === style.color));
      });
    }

    openShapeOptions() {
      if (!this.shapeOptions || !this.shapeContext()) return;
      this.updateShapeControls();
      this.shapeOptions.hidden = false;
      this.shapeStyleButton.setAttribute('aria-expanded', 'true');
      if (this.pointerButton) this.pointerButton.setAttribute('aria-expanded', String(this.tool === 'pointer'));
      this.positionShapeOptions();
    }

    closeShapeOptions() {
      if (!this.shapeOptions) return;
      this.shapeOptions.hidden = true;
      this.shapeStyleButton.setAttribute('aria-expanded', 'false');
      if (this.pointerButton) this.pointerButton.setAttribute('aria-expanded', 'false');
    }

    positionShapeOptions() {
      const anchor = this.tool === 'pointer' && this.pointerButton ? this.pointerButton : this.shapeStyleButton;
      const button = anchor.getBoundingClientRect();
      this.positionPopover(this.shapeOptions, button.left, button.top, true);
    }

    applyShapeStyle(patch, continuous) {
      const context = this.shapeContext();
      if (!context) return;
      const style = this.shapeStyle(Object.assign({}, context, patch));
      if (isShapeKind(context.kind)) this.shapeStyles[context.kind] = style;
      else this.penColor = style.color;
      const mark = this.selectedShape();
      if (mark && (mark.color !== style.color || mark.width !== style.width)) {
        const before = this.drag ? null : cloneValue(this.annotations);
        Object.assign(mark, style);
        if (before) this.recordAnnotationChange(before, 'shape-style', continuous ? 'shape-width:' + mark.id : null);
        // Keep the live path nodes (and their drag references) in both panes.
        const selector = '[data-mark-id="' + CSS.escape(mark.id) + '"]';
        for (const overlay of this.annotationOverlays()) {
          const hit = overlay.querySelector('.presenter-shape-hit' + selector);
          const ink = overlay.querySelector('.presenter-shape-ink' + selector);
          if (hit && ink) this.paintShape(mark, hit, ink);
        }
        if (!this.drag) this.refreshMarkSelection();
      }
      this.updateShapeControls();
    }

    handleShapeWheel(event) {
      const context = this.shapeContext();
      if (!context || !isShapeKind(context.kind) || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || !event.deltaY) return false;
      event.preventDefault();
      event.stopPropagation();
      this.noteActivity();
      this.applyShapeStyle({ width: this.shapeStyle(context).width - Math.sign(event.deltaY) }, true);
      return true;
    }

    selectShape(id) {
      this.selectMark(id);
      if (this.selectedShape()) this.openShapeOptions();
    }

    selectMark(id) {
      this.selectedMarkId = id || null;
      this.markPick = null;
      const mark = this.selectedMark();
      if (!mark) this.selectedMarkId = null;
      else if (isShapeKind(mark.kind)) this.shapeStyles[mark.kind] = this.shapeStyle(mark);
      this.tool = '';
      this.lastHistoryEdit = null;
      this.closeFocusOptions();
      this.closeShapeOptions();
      this.updateToolState();
      this.drawAnnotations();
    }

    markBounds(mark) {
      const geometry = mark && this.markGeometry.get(mark.id);
      if (!geometry) return null;
      if (geometry.bounds) return geometry.bounds;
      const points = geometry.points;
      if (!points || !points.length) return null;
      let left = Infinity;
      let right = -Infinity;
      let top = Infinity;
      let bottom = -Infinity;
      points.forEach((point) => {
        left = Math.min(left, point.x);
        right = Math.max(right, point.x);
        top = Math.min(top, point.y);
        bottom = Math.max(bottom, point.y);
      });
      return { x: left, y: top, width: right - left, height: bottom - top };
    }

    pickMark(point) {
      const view = this.svgMetrics;
      const inside = point.x >= view.x && point.x <= view.x + view.width
        && point.y >= view.y && point.y <= view.y + view.height;
      const hits = inside ? this.annotations.marks.filter((mark) => {
        const geometry = this.markGeometry.get(mark.id);
        if (!geometry) return false;
        const radius = 6 / this.scale + (geometry.strokeWidth || 0) / 2;
        if (geometry.points) return geometry.points.some((end, index, points) =>
          segmentsNear(point, point, points[Math.max(0, index - 1)], end, radius));
        const box = geometry.bounds;
        return box && point.x >= box.x - radius && point.x <= box.x + box.width + radius
          && point.y >= box.y - radius && point.y <= box.y + box.height + radius;
      }).map((mark) => mark.id).reverse() : [];
      const last = this.markPick;
      const same = last && last.id === this.selectedMarkId
        && Math.hypot(last.point.x - point.x, last.point.y - point.y) * this.scale <= 5
        && hits.length === last.hits.length && hits.every((id, index) => id === last.hits[index]);
      const index = same && hits.length ? (hits.indexOf(this.selectedMarkId) + 1) % hits.length : 0;
      this.selectMark(hits[index]);
      this.markPick = hits.length ? { point: point, hits: hits, id: this.selectedMarkId } : null;
    }

    startMarkMove(event, point) {
      const mark = this.selectedMark();
      if (!mark || this.tool) return;
      this.markPick = null;
      this.lastHistoryEdit = null;
      this.closeShapeOptions();
      const anchors = mark.kind === 'pen' ? mark.points : isShapeKind(mark.kind) ? [mark.start, mark.end] : [mark.anchor];
      this.drag = {
        kind: 'move', pointerId: event.pointerId, before: cloneValue(this.annotations),
        mark: mark, startPoint: point, points: anchors.map((anchor) => this.pointFromAnchor(anchor)),
        previousSelectedMarkId: mark.id
      };
      this.syncBeforeUnload(true);
      try { this.overlay.setPointerCapture(event.pointerId); } catch (_error) { /* pointer already ended */ }
      this.annotationOverlays().forEach(overlay => overlay.querySelector('[data-mark-move-id]')?.classList.add('dragging'));
    }

    handleViewportPointerDown(event) {
      if (event.defaultPrevented || event.button !== 0 || event.isPrimary === false || this.tool || this.drag || !this.svg) return;
      const target = event.target;
      if (target && typeof target.closest === 'function'
          && target.closest('input, textarea, select, button, a, [contenteditable], [role="dialog"], .presenter-text-editor')) return;
      if (target === this.viewport) {
        const rect = this.viewport.getBoundingClientRect();
        if (event.clientX >= rect.left + this.viewport.clientLeft + this.viewport.clientWidth
            || event.clientY >= rect.top + this.viewport.clientTop + this.viewport.clientHeight) return;
      }
      this.startCanvasPan(event, null);
    }

    startCanvasPan(event, point) {
      event.preventDefault();
      this.viewport.focus({ preventScroll: true });
      this.drag = {
        kind: 'pan', pointerId: event.pointerId, point: point,
        startX: event.clientX, startY: event.clientY,
        left: this.viewport.scrollLeft, top: this.viewport.scrollTop, moved: false
      };
      try { this.viewport.setPointerCapture(event.pointerId); } catch (_error) { /* pointer already ended */ }
    }

    moveCanvasPan(event) {
      const drag = this.drag;
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      if (!drag.moved) {
        drag.moved = true;
        this.markPick = null;
        this.viewport.classList.add('is-panning');
      }
      drag.nextLeft = drag.left - dx;
      drag.nextTop = drag.top - dy;
      drag.pending = true;
      this.scheduleViewportUpdate();
    }

    flushCanvasPan() {
      const drag = this.drag;
      if (!drag || drag.kind !== 'pan' || !drag.pending) return;
      drag.pending = false;
      // Keep only the latest screen-space delta; read bounds before either scroll write.
      const maxLeft = Math.max(0, this.viewport.scrollWidth - this.viewport.clientWidth);
      const maxTop = Math.max(0, this.viewport.scrollHeight - this.viewport.clientHeight);
      const currentLeft = this.viewport.scrollLeft;
      const currentTop = this.viewport.scrollTop;
      const left = clamp(drag.nextLeft, 0, maxLeft);
      const top = clamp(drag.nextTop, 0, maxTop);
      if (left !== currentLeft) this.viewport.scrollLeft = left;
      if (top !== currentTop) this.viewport.scrollTop = top;
      if (this.split) this.split.syncScroll(this.viewport, true);
    }

    moveMark(point) {
      const drag = this.drag;
      const dx = point.x - drag.startPoint.x;
      const dy = point.y - drag.startPoint.y;
      if (!drag.moved && Math.hypot(dx, dy) * this.scale < 2) return;
      drag.moved = true;
      drag.dx = dx;
      drag.dy = dy;
    }

    commitMarkMove(drag) {
      const { dx, dy } = drag;
      if (!dx && !dy) return;
      // Always translate the original points, including across differently sized signal rows.
      const anchors = drag.points.map((original) => this.anchorFromPoint({ x: original.x + dx, y: original.y + dy }));
      if (drag.mark.kind === 'pen') drag.mark.points = anchors;
      else if (isShapeKind(drag.mark.kind)) [drag.mark.start, drag.mark.end] = anchors;
      else drag.mark.anchor = anchors[0];
    }

    deleteSelectedMark() {
      if (this.tool || !this.selectedMark()) return;
      this.finishGesture(false);
      const before = cloneValue(this.annotations);
      this.annotations.marks = this.annotations.marks.filter((mark) => mark.id !== this.selectedMarkId);
      this.selectMark(null);
      this.recordAnnotationChange(before, 'mark-delete');
    }

    resolveAnchorRow(anchor) {
      const byKey = this.rowKeyIndices.get(anchor.rowKey);
      return Number.isFinite(byKey) ? byKey : clamp(anchor.rowIndex, 0, Math.max(0, this.rowKeys.length - 1));
    }

    anchorBelowRows(anchor) {
      return anchor.rowIndex >= this.rowKeys.length && !this.rowKeyIndices.has(anchor.rowKey);
    }

    anchorFromPoint(point) {
      const rowIndex = this.laneIndexFromY(point.y);
      const lane = this.laneBounds[rowIndex];
      return {
        cycle: this.renderWindow.start + (point.x - this.plotBounds.x) / this.cycleWidth,
        rowIndex: rowIndex,
        rowKey: this.rowKeys[rowIndex] || '',
        offsetY: point.y - (lane ? lane.y + lane.height / 2 : this.svgMetrics.y)
      };
    }

    pointFromAnchor(anchor) {
      const lane = !this.anchorBelowRows(anchor) && this.laneBounds[this.resolveAnchorRow(anchor)];
      return {
        x: this.plotBounds.x + (anchor.cycle - this.renderWindow.start) * this.cycleWidth,
        y: lane ? lane.y + lane.height / 2 + anchor.offsetY : this.svgMetrics.y + this.svgMetrics.height + 1
      };
    }

    openTextEditor(point, id) {
      this.finishTextEdit(true, false);
      const mark = this.annotations.marks.find(function (item) { return item.id === id && item.kind === 'text'; });
      this.textEdit = { id: mark ? mark.id : null, anchor: mark ? cloneValue(mark.anchor) : this.anchorFromPoint(point) };
      this.textInput.value = mark ? mark.text : '';
      this.textEditor.hidden = false;
      this.resizeTextEditor();
      this.drawAnnotations();
      this.textInput.focus({ preventScroll: true });
      this.textInput.select();
    }

    resizeTextEditor() {
      if (!this.textEdit) return;
      // The mirror sizes the native textarea without rewriting its value or selection.
      this.textMeasure.textContent = this.textInput.value + '\u200b';
      this.positionTextEditor();
    }

    positionTextEditor() {
      if (!this.textEdit || !this.svgMetrics) return;
      const point = this.pointFromAnchor(this.textEdit.anchor);
      const widthRemaining = Math.max(1, this.svgMetrics.x + this.svgMetrics.width - point.x);
      const heightRemaining = Math.max(1, this.svgMetrics.y + this.svgMetrics.height - point.y);
      this.textField.style.left = (point.x - this.svgMetrics.x) + 'px';
      this.textField.style.top = (point.y - this.svgMetrics.y) + 'px';
      this.textField.style.minWidth = Math.min(56, widthRemaining) + 'px';
      this.textField.style.maxWidth = widthRemaining + 'px';
      this.textField.style.maxHeight = heightRemaining + 'px';
      const editor = this.textField.getBoundingClientRect();
      const origin = this.textEditor.getBoundingClientRect();
      const viewport = this.viewport.getBoundingClientRect();
      const width = this.textActions.offsetWidth;
      const height = this.textActions.offsetHeight;
      const left = clamp(editor.left, viewport.left + 8, viewport.left + this.viewport.clientWidth - width - 8);
      const preferredTop = editor.top - height - 8 >= viewport.top + 8
        ? editor.top - height - 8 : editor.bottom + 8;
      const top = clamp(preferredTop, viewport.top + 8, viewport.top + this.viewport.clientHeight - height - 8);
      // Text shares the image transform; its small action buttons remain screen-sized.
      this.textActions.style.transform = 'scale(' + (1 / this.scale) + ')';
      this.textActions.style.left = ((left - origin.left) / this.scale) + 'px';
      this.textActions.style.top = ((top - origin.top) / this.scale) + 'px';
    }

    getAnnotationTextMetrics() {
      if (this.annotationTextMetrics) return this.annotationTextMetrics;
      const ruler = document.createElement('span');
      ruler.className = 'presenter-text-ruler';
      ruler.textContent = 'M';
      const baseline = document.createElement('span');
      ruler.appendChild(baseline);
      document.body.appendChild(ruler);
      const bounds = ruler.getBoundingClientRect();
      this.annotationTextMetrics = {
        baseline: baseline.getBoundingClientRect().top - bounds.top,
        lineHeight: bounds.height
      };
      ruler.remove();
      return this.annotationTextMetrics;
    }

    finishTextEdit(commit, focus) {
      if (!this.textEdit) return;
      const edit = this.textEdit;
      this.textEdit = null;
      this.textEditor.hidden = true;
      if (commit) {
        const before = cloneValue(this.annotations);
        const value = this.textInput.value;
        const index = this.annotations.marks.findIndex(function (mark) { return mark.id === edit.id; });
        if (value.trim()) {
          if (index >= 0) {
            if (this.annotations.marks[index].text !== value) {
              this.annotations.marks[index] = Object.assign({}, this.annotations.marks[index], { anchor: edit.anchor, text: value });
            }
          } else {
            this.annotations.marks.push({ id: 'mark-' + (++this.markSequence), kind: 'text', anchor: edit.anchor, text: value });
          }
        } else if (index >= 0) {
          this.annotations.marks.splice(index, 1);
        }
        this.recordAnnotationChange(before, 'text');
      }
      this.drawAnnotations();
      if (focus !== false) this.viewport.focus({ preventScroll: true });
      this.updateSaveControls();
    }

    moveLaser(event) {
      if (this.tool !== 'pointer') return;
      this.laserPosition = { x: event.clientX, y: event.clientY };
      if (this.laserFrame) return;
      this.laserFrame = requestAnimationFrame(() => {
        this.laserFrame = 0;
        if (this.tool !== 'pointer' || !this.laserPosition || this.destroyed) return;
        this.laser.style.transform = 'translate3d(' + (this.laserPosition.x - 11) + 'px,'
          + (this.laserPosition.y - 11) + 'px,0)';
        this.laser.hidden = false;
      });
    }

    hideLaser() {
      cancelAnimationFrame(this.laserFrame);
      this.laserFrame = 0;
      this.laserPosition = null;
      if (this.laser) this.laser.hidden = true;
    }

    pulseLaser(event) {
      this.moveLaser(event);
      const pulse = document.createElement('span');
      pulse.className = 'presenter-pointer-pulse';
      pulse.setAttribute('aria-hidden', 'true');
      pulse.style.left = event.clientX + 'px';
      pulse.style.top = event.clientY + 'px';
      pulse.addEventListener('animationend', () => pulse.remove(), { once: true });
      const previous = this.app.querySelectorAll('.presenter-pointer-pulse');
      if (previous.length >= 5) previous[0].remove();
      this.app.appendChild(pulse);
    }

    setPointerClearMode(mode) {
      if (mode !== 'single' && mode !== 'double') return;
      this.pointerClearMode = mode;
      let saved = false;
      try {
        root.localStorage.setItem(POINTER_CLEAR_STORAGE_KEY, mode);
        saved = true;
      } catch (_error) { /* keep the current window preference if storage is blocked */ }
      this.updateShapeControls();
      this.log('presenter-pointer', { phase: 'clear-mode', mode, saved });
    }

    handlePointerDoubleClick(event) {
      if (this.tool !== 'pointer' || this.pointerClearMode !== 'double' || event.button !== 0 || this.drag) return;
      if (event.target && typeof event.target.closest === 'function'
        && event.target.closest('button, input, textarea, select, [contenteditable="true"]')) return;
      event.preventDefault();
      event.stopPropagation();
      this.clearPointerStroke();
    }

    discardPointerStroke(skipSync) {
      cancelAnimationFrame(this.pointerStrokeFrame);
      this.pointerStrokeFrame = 0;
      this.pointerStroke = [];
      const hadInk = !!this.pointerInk;
      if (this.pointerInk) this.pointerInk.remove();
      this.pointerInk = null;
      if (this.split && hadInk && !skipSync) this.split.syncAnnotations();
    }

    clearPointerStroke() {
      const hadInk = !!this.pointerInk || this.pointerStrokes.length > 0;
      this.discardPointerStroke(true);
      this.pointerStrokes.forEach((stroke) => { if (stroke.ink) stroke.ink.remove(); });
      this.pointerStrokes = [];
      if (this.split && hadInk) this.split.syncAnnotations();
    }

    schedulePointerStrokeDraw() {
      if (this.pointerStrokeFrame) return;
      this.pointerStrokeFrame = requestAnimationFrame(() => {
        this.pointerStrokeFrame = 0;
        if (!this.destroyed) this.drawPointerStroke(true);
      });
    }

    drawPointerStroke(skipSync) {
      cancelAnimationFrame(this.pointerStrokeFrame);
      this.pointerStrokeFrame = 0;
      if (!this.overlay || !this.svgMetrics) return;
      const pathData = (points) => points.map((anchor, index) => {
        const point = this.pointFromAnchor(anchor);
        return (index ? 'L' : 'M') + point.x.toFixed(2) + ' ' + point.y.toFixed(2);
      }).join(' ');
      const appendInk = (points, color) => {
        const ink = createSvgElement('path', {
          class: 'presenter-pointer-ink', 'aria-hidden': 'true',
          stroke: color, d: pathData(points),
          'clip-path': 'url(#' + (this.markClipId || 'presenter-mark-clip') + ')'
        });
        this.overlay.appendChild(ink);
        return ink;
      };
      // Completed strokes only need rebuilding when the annotation overlay is redrawn.
      this.pointerStrokes.forEach((stroke) => {
        if (!stroke.ink || stroke.ink.parentNode !== this.overlay) stroke.ink = appendInk(stroke.points, stroke.color);
      });
      if (this.pointerStroke.length < 2) {
        if (this.split && !skipSync) this.split.syncAnnotations();
        return;
      }
      if (!this.pointerInk || this.pointerInk.parentNode !== this.overlay) {
        this.pointerInk = appendInk(this.pointerStroke, this.pointerStrokeColor);
      } else {
        this.pointerInk.setAttribute('d', pathData(this.pointerStroke));
      }
      if (this.split) {
        if (skipSync && this.drag) this.split.syncLivePointer(this.drag, this.pointerInk);
        else if (!skipSync) this.split.syncAnnotations();
      }
    }

    scheduleAnnotationDraw() {
      if (this.annotationFrame) return;
      this.annotationFrame = requestAnimationFrame(() => {
        this.annotationFrame = 0;
        if (!this.destroyed && !this.drawLiveGesture()) this.drawAnnotations();
      });
    }

    annotationOverlays() {
      return this.split ? this.split.visiblePanes().map(pane => pane.overlay) : [this.overlay];
    }

    rescaleAnnotations() {
      // The surface transform scales the marks. Only arrowheads, hit widths and
      // selection controls have a fixed screen size.
      const arrows = new Map();
      for (const mark of this.annotations.marks) {
        const geometry = this.markGeometry.get(mark.id);
        if (!geometry || !geometry.points) continue;
        geometry.strokeWidth = (mark.kind === 'pen' ? 2.5 : this.shapeStyle(mark).width) / this.scale;
        if (mark.kind === 'arrow') {
          geometry.points = this.shapePoints(mark);
          geometry.bounds = null;
          arrows.set(mark.id, pointsPath(geometry.points));
        }
      }
      for (const overlay of this.annotationOverlays()) {
        if (arrows.size) {
          overlay.querySelectorAll('.presenter-shape-ink, .presenter-shape-hit').forEach(node => {
            const path = arrows.get(node.dataset.markId);
            if (path) node.setAttribute('d', path);
          });
        }
        if (this.selectedMarkId && this.drag?.kind !== 'move') {
          overlay.querySelector('.presenter-mark-controls')?.remove();
          this.drawMarkSelection(overlay);
        }
      }
    }

    drawLiveGesture() {
      const drag = this.drag;
      if (!drag) return false;
      if (drag.kind === 'move') {
        if (!drag.moved) return true;
        // Both panes use the same SVG coordinates, even when scrolled independently.
        if (!drag.moveNodes || !drag.moveNodes[0]?.isConnected) {
          drag.moveNodes = this.annotationOverlays().flatMap(overlay => Array.from(
            overlay.querySelectorAll('[data-mark-id], .presenter-mark-controls')
          ).filter(node => node.dataset.markId === drag.mark.id || node.classList.contains('presenter-mark-controls')));
        }
        const shift = 'translate(' + drag.dx + ' ' + drag.dy + ')';
        drag.moveNodes.forEach(node => node.setAttribute('transform', shift));
        return true;
      }
      if (drag.kind === 'cursor') {
        this.annotationOverlays().forEach(overlay => this.drawCursors(overlay));
        this.updateMeasurements();
        return true;
      }
      if (drag.kind === 'eraser') {
        if (drag.erased?.size) {
          this.annotationOverlays().forEach(overlay => {
            overlay.querySelectorAll('[data-mark-id]').forEach(node => {
              if (drag.erased.has(node.dataset.markId)) node.remove();
            });
          });
          drag.erased.clear();
        }
        return true;
      }
      if (drag.kind === 'focus') {
        this.drawFocusLayer();
        if (this.split) this.split.syncLiveGesture(drag);
        return true;
      }
      if (drag.kind === 'pen' && drag.mark) {
        return this.drawLivePen(drag);
      }
      if (isShapeKind(drag.kind) && drag.mark) {
        const points = this.shapePoints(drag.mark);
        const path = pointsPath(points);
        drag.livePaths = drag.livePaths || Array.from(
          this.overlay.querySelectorAll('path[data-mark-id="' + drag.mark.id + '"]')
        );
        if (!drag.livePaths.length) return false;
        drag.livePaths.forEach((element) => element.setAttribute('d', path));
        this.markGeometry.set(drag.mark.id, {
          points: points, strokeWidth: this.shapeStyle(drag.mark).width / this.scale
        });
        if (this.split) this.split.syncLiveGesture(drag);
        return true;
      }
      return false;
    }

    drawLivePen(drag) {
      if (!drag.liveInk || drag.liveInk.ownerSVGElement !== this.overlay) {
        drag.liveInk = this.overlay.querySelector(
          'path.presenter-annotation-ink[data-mark-id="' + drag.mark.id + '"]'
        );
        if (!drag.liveInk) return false;
        drag.liveInk.dataset.inkPart = '0';
        drag.livePointCount = 0;
        drag.livePartStart = 0;
        drag.livePath = '';
        drag.mirrorInk = null;
      }
      const points = drag.mark.points;
      if (drag.livePointCount === points.length) return true;
      const flush = () => {
        drag.liveInk.setAttribute('d', drag.livePath);
        if (this.split) this.split.syncLiveGesture(drag);
      };
      // Keep the in-progress SVG paths bounded. The saved mark is still one stroke.
      while (drag.livePointCount < points.length) {
        const index = drag.livePointCount++;
        if (index - drag.livePartStart >= LIVE_INK_CHUNK_POINTS) {
          flush();
          const next = drag.liveInk.cloneNode(false);
          next.dataset.inkPart = String(Number(drag.liveInk.dataset.inkPart) + 1);
          drag.liveInk.parentNode.appendChild(next);
          drag.liveInk = next;
          drag.livePartStart = index - 1;
          drag.livePath = pathPoint(drag.liveTail, 'M');
        }
        drag.liveTail = this.pointFromAnchor(points[index]);
        drag.livePath += (drag.livePath ? ' ' : '') + pathPoint(drag.liveTail, drag.livePath ? 'L' : 'M');
      }
      flush();
      return true;
    }

    pointerInverse() {
      try {
        return this.overlay?.getScreenCTM?.()?.inverse() || null;
      } catch (_error) {
        return null;
      }
    }

    clientPoint(event, inverse = this.pointerInverse()) {
      if (!inverse) return null;
      return {
        x: inverse.a * event.clientX + inverse.c * event.clientY + inverse.e,
        y: inverse.b * event.clientX + inverse.d * event.clientY + inverse.f
      };
    }

    cycleFromX(x) {
      if (!this.plotBounds || !this.renderWindow) return 0;
      const cycle = this.renderWindow.start + clamp(x - this.plotBounds.x, 0, this.plotBounds.width) / this.cycleWidth;
      return Math.round(cycle * 2) / 2;
    }

    xFromCycle(cycle) {
      if (!this.plotBounds || !this.renderWindow || !Number.isFinite(cycle)) return null;
      const offset = (cycle - this.renderWindow.start) * this.cycleWidth;
      return offset < 0 || offset > this.plotBounds.width ? null : this.plotBounds.x + offset;
    }

    laneIndexFromY(y) {
      if (!this.laneBounds.length) return -1;
      let nearest = -1;
      let distance = Infinity;
      this.laneBounds.forEach(function (bounds, index) {
        if (!bounds) return;
        if (y >= bounds.y && y <= bounds.y + bounds.height) {
          nearest = index;
          distance = 0;
          return;
        }
        const center = bounds.y + bounds.height / 2;
        const nextDistance = Math.abs(center - y);
        if (nextDistance < distance) {
          distance = nextDistance;
          nearest = index;
        }
      });
      return nearest;
    }

    handleOverlayPointerDown(event) {
      if (event.button !== 0 || this.drag || !this.svg) return;
      if (event.isPrimary === false) return;
      const cursor = event.target.dataset && event.target.dataset.cursor;
      const target = typeof event.target.closest === 'function' ? event.target.closest('[data-mark-id]') : event.target;
      const shape = target && this.annotations.marks.find((mark) => mark.id === target.dataset.markId && isShapeKind(mark.kind));
      const point = this.clientPoint(event);
      if (!point) return;
      event.preventDefault();
      this.viewport.focus({ preventScroll: true });
      if (!this.tool && !cursor) {
        const handle = typeof event.target.closest === 'function' ? event.target.closest('[data-mark-move-id]') : null;
        if (handle && handle.dataset.markMoveId === this.selectedMarkId) this.startMarkMove(event, point);
        else this.startCanvasPan(event, point);
        return;
      }
      if (shape && (!this.tool || isShapeKind(this.tool))) {
        this.selectShape(shape.id);
        return;
      }
      const previousSelectedMarkId = this.selectedMarkId;
      this.selectedMarkId = null;
      this.markPick = null;
      this.lastHistoryEdit = null;
      if (this.tool === 'pointer') {
        if (this.pointerClearMode === 'single') this.clearPointerStroke();
        else {
          if (this.pointerStroke.length > 1) {
            this.pointerStrokes.push({ points: this.pointerStroke, color: this.pointerStrokeColor, ink: this.pointerInk });
            this.pointerInk = null;
          }
          this.discardPointerStroke();
        }
        this.pointerStrokeColor = this.penColor;
        this.pointerStroke.push(this.anchorFromPoint(point));
        // Pointer ink is transient, so it must not snapshot or mutate annotations.
        this.drag = { kind: 'pointer', pointerId: event.pointerId, lastPoint: point };
        try { this.overlay.setPointerCapture(event.pointerId); } catch (_error) { /* pointer already ended */ }
        return;
      }
      if (this.tool === 'text') {
        const target = event.target.closest('[data-mark-id]');
        this.openTextEditor(point, target && target.dataset.markId);
        return;
      }
      if (!this.tool && cursor) {
        this.activeCursor = cursor;
        this.tool = 'cursor';
      }
      this.drag = {
        kind: this.tool, pointerId: event.pointerId, before: cloneValue(this.annotations),
        lastPoint: point, cursor: this.activeCursor, previousSelectedMarkId: previousSelectedMarkId
      };
      try { this.overlay.setPointerCapture(event.pointerId); } catch (_error) { /* pointer already ended */ }
      if (this.tool === 'cursor') {
        this.annotations[this.activeCursor === 'B' ? 'cursorB' : 'cursorA'] = this.cycleFromX(point.x);
      } else if (this.tool === 'focus') {
        const anchor = this.anchorFromPoint(point);
        if (this.focusMode === 'columns') anchor.cycle = this.cycleFromX(point.x);
        this.annotations.focus = { mode: this.focusMode, start: anchor, end: cloneValue(anchor) };
      } else if (this.tool === 'pen') {
        const anchor = this.anchorFromPoint(point);
        const mark = {
          id: 'mark-' + (++this.markSequence), kind: 'pen', color: this.penColor, points: [anchor, cloneValue(anchor)]
        };
        this.annotations.marks.push(mark);
        this.drag.mark = mark;
      } else if (isShapeKind(this.tool)) {
        const start = this.anchorFromPoint(point);
        const mark = Object.assign({
          id: 'mark-' + (++this.markSequence), kind: this.tool, start: start, end: cloneValue(start)
        }, this.shapeStyles[this.tool]);
        this.annotations.marks.push(mark);
        this.drag.mark = mark;
        this.selectedMarkId = mark.id;
      } else if (this.tool === 'eraser') {
        this.eraseMarks(point, point);
      }
      if (this.tool === 'cursor' || this.tool === 'eraser') {
        if (previousSelectedMarkId) {
          this.annotationOverlays().forEach(overlay => overlay.querySelector('.presenter-mark-controls')?.remove());
        }
        this.drawLiveGesture();
      } else {
        this.drawGestureChange(this.drag);
      }
      this.updateToolState();
    }

    handleOverlayPointerMove(event) {
      if (!this.drag || this.drag.pointerId !== event.pointerId) return;
      // Do not turn a hover after a missed release into another stroke.
      // The real pointerup below still contributes its final coordinates.
      if (event.type === 'pointermove' && (event.pointerType === 'mouse' || event.pointerType === 'pen')
          && !(event.buttons & 1)) {
        this.finishGesture(false);
        return;
      }
      if (this.drag.kind === 'pan') {
        this.moveCanvasPan(event);
        return;
      }
      if (this.drag.kind === 'pen' || this.drag.kind === 'pointer') {
        const pointer = this.drag.kind === 'pointer';
        const points = pointer ? this.pointerStroke : this.drag.mark.points;
        const inverse = this.pointerInverse();
        if (!inverse) return;
        const previousCount = points.length;
        const samples = typeof event.getCoalescedEvents === 'function' ? event.getCoalescedEvents() : [];
        for (const sample of samples.length ? samples : [event]) {
          const next = this.clientPoint(sample, inverse);
          if (Math.hypot(next.x - this.drag.lastPoint.x, next.y - this.drag.lastPoint.y) * this.scale < 1) continue;
          points.push(this.anchorFromPoint(next));
          this.drag.lastPoint = next;
        }
        if (points.length !== previousCount) {
          if (pointer) this.schedulePointerStrokeDraw();
          else this.scheduleAnnotationDraw();
        }
        return;
      }
      const point = this.clientPoint(event);
      if (!point) return;
      if (this.drag.kind === 'move') {
        this.moveMark(point);
      } else if (this.drag.kind === 'focus' && this.annotations.focus) {
        const anchor = this.anchorFromPoint(point);
        if (this.focusMode === 'columns') anchor.cycle = this.cycleFromX(point.x);
        this.annotations.focus.end = anchor;
      } else if (this.drag.kind === 'cursor') {
        this.annotations[this.drag.cursor === 'B' ? 'cursorB' : 'cursorA'] = this.cycleFromX(point.x);
      } else if (isShapeKind(this.drag.kind)) {
        this.drag.mark.end = this.anchorFromPoint(point);
      } else if (this.drag.kind === 'eraser') {
        this.eraseMarks(this.drag.lastPoint, point);
        this.drag.lastPoint = point;
      }
      this.scheduleAnnotationDraw();
    }

    handleOverlayPointerUp(event) {
      if (!this.drag || this.drag.pointerId !== event.pointerId) return;
      this.handleOverlayPointerMove(event);
      this.finishGesture(false, true);
    }

    finishGesture(cancel, completeClick) {
      if (!this.drag) return;
      const drag = this.drag;
      // A pointerup may deliver the last position before the scheduled frame.
      const flushLive = !cancel && (drag.kind === 'cursor' || drag.kind === 'eraser');
      if (flushLive && this.annotationFrame) {
        cancelAnimationFrame(this.annotationFrame);
        this.annotationFrame = 0;
        this.drawLiveGesture();
      }
      if (drag.kind === 'pan') {
        cancelAnimationFrame(this.viewportFrame);
        this.viewportFrame = 0;
        if (!cancel) this.flushCanvasPan();
      }
      this.drag = null;
      const capture = drag.kind === 'pan' ? this.viewport : this.overlay;
      try { capture.releasePointerCapture(drag.pointerId); } catch (_error) { /* already released */ }
      if (drag.kind === 'pan') {
        this.viewport.classList.remove('is-panning');
        if (cancel && drag.moved) {
          this.viewport.scrollLeft = drag.left;
          this.viewport.scrollTop = drag.top;
        } else if (!cancel && completeClick && !drag.moved) {
          if (drag.point) this.pickMark(drag.point);
          else this.selectMark(null);
        }
        if (this.split) this.split.syncScroll(this.viewport, true);
        this.updateFrozenLabels();
        if (this.textEdit) this.positionTextEditor();
        return;
      }
      if (drag.kind === 'pointer') {
        if (cancel) this.discardPointerStroke();
        else this.drawPointerStroke();
        return;
      }
      if (cancel) {
        this.annotations = drag.before;
        this.selectedMarkId = drag.previousSelectedMarkId || null;
      } else {
        if (drag.kind === 'move') this.commitMarkMove(drag);
        if (isShapeKind(drag.kind)) {
          const start = this.pointFromAnchor(drag.mark.start);
          const end = this.pointFromAnchor(drag.mark.end);
          const width = Math.abs(end.x - start.x) * this.scale;
          const height = Math.abs(end.y - start.y) * this.scale;
          const empty = drag.kind === 'rectangle' ? width < 4 || height < 4 : Math.hypot(width, height) < 4;
          if (empty) {
            this.annotations.marks = this.annotations.marks.filter((mark) => mark.id !== drag.mark.id);
            this.selectedMarkId = drag.previousSelectedMarkId || null;
          }
        }
        const focus = this.annotations.focus;
        if (drag.kind === 'focus' && focus) {
          if (focus.mode === 'columns' && focus.start.cycle === focus.end.cycle) {
            const start = this.renderWindow.start;
            const end = start + this.plotBounds.width / this.cycleWidth;
            focus.start.cycle = clamp(Math.floor(focus.start.cycle), start, Math.max(start, end - 1));
            focus.end.cycle = Math.min(end, focus.start.cycle + 1);
          } else if (focus.mode === 'rectangle') {
            const start = this.pointFromAnchor(focus.start);
            const end = this.pointFromAnchor(focus.end);
            if (Math.abs(start.x - end.x) * this.scale < 3 || Math.abs(start.y - end.y) * this.scale < 3) {
              this.annotations.focus = drag.before.focus;
            }
          }
        }
        this.recordAnnotationChange(drag.before, drag.kind);
      }
      if (!flushLive) this.drawGestureChange(drag);
      this.updateShapeControls();
      this.updateSaveControls();
    }

    eraseMarks(start, end) {
      const radius = 10 / this.scale;
      const left = Math.min(start.x, end.x) - radius;
      const right = Math.max(start.x, end.x) + radius;
      const top = Math.min(start.y, end.y) - radius;
      const bottom = Math.max(start.y, end.y) + radius;
      const hits = (geometry) => {
        if (geometry.points) {
          const strokeRadius = radius + (geometry.strokeWidth || 0) / 2;
          return geometry.points.some(function (point, index, points) {
            return segmentsNear(start, end, point, points[Math.max(0, index - 1)], strokeRadius);
          });
        }
        const box = geometry.bounds;
        const inside = start.x >= box.x - radius && start.x <= box.x + box.width + radius
          && start.y >= box.y - radius && start.y <= box.y + box.height + radius;
        if (inside) return true;
        const corners = [
          { x: box.x, y: box.y }, { x: box.x + box.width, y: box.y },
          { x: box.x + box.width, y: box.y + box.height }, { x: box.x, y: box.y + box.height }
        ];
        return corners.some(function (point, index) {
          return segmentsNear(start, end, point, corners[(index + 1) % 4], radius);
        });
      };
      this.annotations.marks = this.annotations.marks.filter((mark) => {
        const geometry = this.markGeometry.get(mark.id);
        if (!geometry) return true;
        // Reject distant strokes before testing their individual segments.
        const box = geometry.bounds || (geometry.bounds = this.markBounds(mark));
        const pad = (geometry.strokeWidth || 0) / 2;
        if (!box || box.x > right + pad || box.x + box.width < left - pad
            || box.y > bottom + pad || box.y + box.height < top - pad || !hits(geometry)) return true;
        if (!this.drag.erased) this.drag.erased = new Set();
        this.drag.erased.add(mark.id);
        this.markGeometry.delete(mark.id);
        return false;
      });
    }

    getFocusBounds() {
      const focus = this.annotations.focus;
      if (!focus) return null;
      if (focus.mode !== 'columns' && this.anchorBelowRows(focus.start) && this.anchorBelowRows(focus.end)) return null;
      const view = this.svgMetrics;
      const start = this.pointFromAnchor(focus.start);
      const end = this.pointFromAnchor(focus.end);
      let left = Math.min(start.x, end.x);
      let right = Math.max(start.x, end.x);
      let top = Math.min(start.y, end.y);
      let bottom = Math.max(start.y, end.y);
      if (focus.mode === 'rows') {
        const first = this.resolveAnchorRow(focus.start);
        const last = this.resolveAnchorRow(focus.end);
        const bounds = unionBounds(this.laneBounds.slice(Math.min(first, last), Math.max(first, last) + 1), view);
        left = view.x;
        right = view.x + view.width;
        top = bounds.y - 3;
        bottom = bounds.y + bounds.height + 3;
      } else {
        if (focus.mode === 'columns') {
          top = view.y;
          bottom = view.y + view.height;
        }
        left = Math.max(left, this.plotBounds.x);
        right = Math.min(right, this.plotBounds.x + this.plotBounds.width);
      }
      left = Math.max(view.x, left);
      right = Math.min(view.x + view.width, right);
      top = Math.max(view.y, top);
      bottom = Math.min(view.y + view.height, bottom);
      return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null;
    }

    shapePoints(mark) {
      const start = this.pointFromAnchor(mark.start);
      const end = this.pointFromAnchor(mark.end);
      if (mark.kind === 'rectangle') {
        return [start, { x: end.x, y: start.y }, end, { x: start.x, y: end.y }, start];
      }
      const dx = end.x - start.x;
      const dy = end.y - start.y;
      const length = Math.hypot(dx, dy);
      const ux = dx / (length || 1);
      const uy = dy / (length || 1);
      const head = Math.min(length * 0.45, (8 + this.shapeStyle(mark).width * 2) / this.scale);
      const back = { x: end.x - ux * head, y: end.y - uy * head };
      return [start, end, { x: back.x - uy * head * 0.55, y: back.y + ux * head * 0.55 },
        end, { x: back.x + uy * head * 0.55, y: back.y - ux * head * 0.55 }];
    }

    drawShape(layer, mark) {
      const hit = createSvgElement('path', { class: 'presenter-shape-hit', 'data-mark-id': mark.id });
      const ink = createSvgElement('path', { class: 'presenter-shape-ink', 'data-mark-id': mark.id });
      this.paintShape(mark, hit, ink);
      layer.append(hit, ink);
    }

    paintShape(mark, hit, ink) {
      const points = this.shapePoints(mark);
      const style = this.shapeStyle(mark);
      const path = pointsPath(points);
      hit.setAttribute('d', path);
      hit.setAttribute('stroke-width', Math.max(12, style.width + 8));
      ink.setAttribute('d', path);
      ink.setAttribute('stroke', style.color);
      ink.setAttribute('stroke-width', style.width);
      this.markGeometry.set(mark.id, { points: points, strokeWidth: style.width / this.scale });
    }

    drawStroke(layer, mark) {
      if (mark.kind === 'pen') {
        if (mark.points.every(anchor => this.anchorBelowRows(anchor))) return;
        const points = mark.points.map(anchor => this.pointFromAnchor(anchor));
        layer.appendChild(createSvgElement('path', {
          class: 'presenter-annotation-ink', d: pointsPath(points), 'data-mark-id': mark.id, stroke: this.shapeStyle(mark).color
        }));
        this.markGeometry.set(mark.id, { points: points, strokeWidth: 2.5 / this.scale });
      } else if (isShapeKind(mark.kind)) {
        if (this.anchorBelowRows(mark.start) && this.anchorBelowRows(mark.end)) return;
        this.drawShape(layer, mark);
      }
    }

    drawGestureChange(drag) {
      const focus = drag.kind === 'focus';
      if ((!focus && drag.kind !== 'pen' && !isShapeKind(drag.kind))
          || (this.drag && this.annotationFrame)) {
        this.drawAnnotations();
        return;
      }
      cancelAnimationFrame(this.annotationFrame);
      this.annotationFrame = 0;
      const overlays = this.annotationOverlays();
      if (focus) {
        this.forEachPane(() => this.drawFocusLayer());
        this.updateCopyControls();
      } else {
        const layers = overlays.map(overlay => overlay.querySelector('.presenter-marks'));
        if (layers.some(layer => !layer)) {
          this.drawAnnotations();
          return;
        }
        // New strokes are appended last. Consolidate their live paths without
        // remeasuring the labels or cloning the entire opposite pane.
        const mark = drag.mark;
        if (!this.drag) {
          for (const layer of layers) {
            while (layer.lastElementChild?.dataset.markId === mark.id) layer.lastElementChild.remove();
          }
          this.markGeometry.delete(mark.id);
        }
        const marks = this.annotations.marks;
        if (marks[marks.length - 1] === mark) {
          const stroke = document.createDocumentFragment();
          this.drawStroke(stroke, mark);
          layers.forEach((layer, i) => layer.appendChild(i === layers.length - 1 ? stroke : stroke.cloneNode(true)));
        }
      }
      this.refreshMarkSelection();
    }

    refreshMarkSelection() {
      for (const overlay of this.annotationOverlays()) {
        overlay.querySelector('.presenter-mark-controls')?.remove();
        if (!this.drag && this.selectedMarkId) this.drawMarkSelection(overlay);
      }
    }

    drawMarks() {
      this.markGeometry.clear();
      const defs = createSvgElement('defs');
      const markClipId = this.markClipId || 'presenter-mark-clip';
      const clip = createSvgElement('clipPath', { id: markClipId });
      clip.appendChild(createSvgElement('rect', this.svgMetrics));
      defs.appendChild(clip);
      this.overlay.appendChild(defs);
      const layer = createSvgElement('g', { class: 'presenter-marks', 'clip-path': 'url(#' + markClipId + ')' });
      this.overlay.appendChild(layer);
      const labels = [];
      this.annotations.marks.forEach((mark) => {
        if (this.textEdit && mark.id === this.textEdit.id) return;
        if (mark.kind === 'pen' || isShapeKind(mark.kind)) {
          this.drawStroke(layer, mark);
        } else if (mark.kind === 'text') {
          if (this.anchorBelowRows(mark.anchor)) return;
          const point = this.pointFromAnchor(mark.anchor);
          const metrics = this.getAnnotationTextMetrics();
          const group = createSvgElement('g', { 'data-mark-id': mark.id });
          const label = createSvgElement('text', { class: 'presenter-annotation-text', x: point.x, y: point.y + metrics.baseline });
          mark.text.split(/\r?\n/).forEach(function (line, index) {
            const span = createSvgElement('tspan', { x: point.x, dy: index ? metrics.lineHeight : 0 });
            span.textContent = line || '\u00a0';
            label.appendChild(span);
          });
          group.appendChild(label);
          layer.appendChild(group);
          const geometry = {};
          this.markGeometry.set(mark.id, geometry);
          labels.push({ geometry, label, group });
        }
      });
      // Measure all labels before inserting backgrounds to avoid one layout per label.
      labels.forEach(({ geometry, label }) => {
        const box = label.getBBox();
        geometry.bounds = { x: box.x - 3, y: box.y - 2, width: box.width + 6, height: box.height + 4 };
      });
      labels.forEach(({ geometry, label, group }) => {
        group.insertBefore(createSvgElement('rect', { class: 'presenter-annotation-text-bg', ...geometry.bounds, rx: 2 }), label);
      });
    }

    drawMarkSelection(overlay = this.overlay) {
      const mark = this.selectedMark();
      const bounds = this.markBounds(mark);
      if (!bounds || (this.drag && this.drag.kind !== 'move' && this.drag.kind !== 'pan')) return;
      const view = this.svgMetrics;
      const padding = (4 + (isShapeKind(mark.kind) ? this.shapeStyle(mark).width / 2 : 1.25)) / this.scale;
      const left = Math.max(view.x, bounds.x - padding);
      const top = Math.max(view.y, bounds.y - padding);
      const right = Math.min(view.x + view.width, bounds.x + bounds.width + padding);
      const bottom = Math.min(view.y + view.height, bounds.y + bounds.height + padding);
      if (right <= left || bottom <= top) return;
      const layer = createSvgElement('g', { class: 'presenter-mark-controls' });
      layer.appendChild(createSvgElement('rect', {
        class: 'presenter-shape-selection', x: left, y: top, width: right - left, height: bottom - top
      }));
      overlay.appendChild(layer);
      if (this.tool) return;
      const size = 24 / this.scale;
      const x = clamp(right + 3 / this.scale, view.x, view.x + view.width - size);
      const y = clamp(bottom + 3 / this.scale, view.y, view.y + view.height - size);
      const handle = createSvgElement('g', {
        class: 'presenter-mark-move-handle' + (this.drag && this.drag.kind === 'move' ? ' dragging' : ''),
        'data-mark-move-id': mark.id, 'aria-label': '拖动批注', transform: 'translate(' + x + ' ' + y + ') scale(' + 1 / this.scale + ')'
      });
      const title = createSvgElement('title');
      title.textContent = '按住拖动批注';
      handle.appendChild(title);
      handle.appendChild(createSvgElement('rect', { x: 0, y: 0, width: 24, height: 24, rx: 4 }));
      const glyph = createSvgElement('g', { class: 'presenter-mark-move-icon', transform: 'translate(4 4) scale(0.6666667)' });
      glyph.innerHTML = ICONS.move;
      handle.appendChild(glyph);
      layer.appendChild(handle);
    }

    drawFocusLayer() {
      let layer = this.focusLayer;
      if (layer && layer.parentNode !== this.overlay) layer = null;
      if (!this.annotations.focus) {
        if (layer) layer.remove();
        this.focusLayer = null;
        return;
      }
      if (!layer) {
        layer = createSvgElement('g', { class: 'presenter-focus-layer' });
        this.overlay.insertBefore(layer, this.overlay.querySelector('.presenter-cursors'));
      }
      this.focusLayer = layer;
      layer.replaceChildren();
      const view = this.svgMetrics;
      const bounds = this.getFocusBounds();
      if (!bounds) return;
      const shadeRects = [
        { x: view.x, y: view.y, width: view.width, height: bounds.y - view.y },
        { x: view.x, y: bounds.y + bounds.height, width: view.width, height: view.y + view.height - bounds.y - bounds.height },
        { x: view.x, y: bounds.y, width: bounds.x - view.x, height: bounds.height },
        { x: bounds.x + bounds.width, y: bounds.y, width: view.x + view.width - bounds.x - bounds.width, height: bounds.height }
      ];
      shadeRects.filter(function (rect) { return rect.width > 0 && rect.height > 0; }).forEach((rect) => {
        layer.appendChild(createSvgElement('rect', Object.assign({ class: 'presenter-focus-shade' }, rect)));
      });
      layer.appendChild(createSvgElement('rect', Object.assign({ class: 'presenter-focus-outline' }, bounds)));
    }

    drawAnnotations() {
      cancelAnimationFrame(this.annotationFrame);
      this.annotationFrame = 0;
      if (!this.overlay || !this.svgMetrics) return;
      while (this.overlay.firstChild) this.overlay.removeChild(this.overlay.firstChild);
      this.focusLayer = null;
      this.drawMarks();
      this.drawFocusLayer();
      this.drawCursors(this.overlay);
      this.drawPointerStroke(true);
      this.drawMarkSelection();
      this.updateMeasurements();
      this.updateCopyControls();
      if (this.split) this.split.syncAnnotations();
    }

    drawCursors(overlay) {
      let layer = overlay.querySelector('.presenter-cursors');
      if (!layer) {
        layer = createSvgElement('g', { class: 'presenter-cursors' });
        overlay.appendChild(layer);
      } else {
        layer.replaceChildren();
      }
      this.drawCursor(layer, 'A', this.annotations.cursorA);
      this.drawCursor(layer, 'B', this.annotations.cursorB);
    }

    drawCursor(layer, name, cycle) {
      const x = this.xFromCycle(cycle);
      if (x == null) return;
      const plot = this.plotBounds || this.svgMetrics;
      const lower = String(name).toLowerCase();
      const line = createSvgElement('line', {
        class: 'presenter-cursor-line cursor-' + lower,
        x1: x,
        x2: x,
        y1: plot.y,
        y2: plot.y + plot.height,
        'data-cursor': name
      });
      line.dataset.cursor = name;
      layer.appendChild(line);
      const labelY = this.svgMetrics.y + CURSOR_HEADER_HEIGHT / 2;
      const labelX = this.annotations.cursorA === this.annotations.cursorB
        ? x + (name === 'A' ? -9 : 9) : x;
      layer.appendChild(createSvgElement('rect', {
        class: 'presenter-cursor-label-bg cursor-' + lower,
        'data-cursor-x': x,
        x: labelX - 8,
        y: labelY - 8,
        width: 16,
        height: 16,
        rx: 3
      }));
      const text = createSvgElement('text', {
        class: 'presenter-cursor-label presenter-cursor-label-text',
        'data-cursor-x': x,
        x: labelX,
        y: labelY
      });
      text.textContent = name;
      layer.appendChild(text);
    }

    updateMeasurements() {
      const a = this.annotations.cursorA;
      const b = this.annotations.cursorB;
      const left = 'A: ' + formatCycle(a);
      const right = 'B: ' + formatCycle(b);
      const delta = 'B-A: ' + (Number.isFinite(a) && Number.isFinite(b)
        ? formatCycle(b - a)
        : '--');
      if (this.measureA.textContent !== left) this.measureA.textContent = left;
      if (this.measureB.textContent !== right) this.measureB.textContent = right;
      if (this.measureDelta.textContent !== delta) this.measureDelta.textContent = delta;
    }

    clearAnnotations() {
      this.finishGesture(false);
      this.clearPointerStroke();
      this.selectedMarkId = null;
      this.markPick = null;
      this.closeShapeOptions();
      const before = cloneValue(this.annotations);
      this.annotations = emptyAnnotations();
      this.focusEnabled = false;
      if (this.tool === 'focus') this.tool = '';
      this.closeFocusOptions();
      this.hideLaser();
      this.recordAnnotationChange(before, 'clear');
      this.drawAnnotations();
      this.updateToolState();
      this.showToast('已清除讲解标注');
    }

    saveStepNotes() {
      const step = this.steps[this.stepIndex];
      if (!step) return;
      step.notes = this.notesText.value;
      if (!this.pendingNotesView) step.notesView = {
        start: this.notesText.selectionStart,
        end: this.notesText.selectionEnd,
        direction: this.notesText.selectionDirection,
        top: this.notesText.scrollTop,
        left: this.notesText.scrollLeft
      };
      this.updateSaveControls();
    }

    showStepNotes(step) {
      this.notesText.value = typeof step.notes === 'string' ? step.notes : '';
      // Chromium can discard a selection applied to a hidden textarea. Keep
      // the step's view until it is visible, including across more step changes.
      this.pendingNotesView = step.notesView || {};
      this.restoreNotesView();
    }

    restoreNotesView() {
      const view = this.pendingNotesView;
      if (!view) return;
      // Let the step button's native click finish before restoring the selection.
      requestAnimationFrame(() => {
        if (this.destroyed || this.pendingNotesView !== view
            || (this.workspace.classList.contains('notes-collapsed') && !this.notesWindow?.detached)) return;
        this.pendingNotesView = null;
        this.notesText.setSelectionRange(view.start || 0, view.end || 0, view.direction || 'none');
        this.notesText.scrollTop = view.top || 0;
        this.notesText.scrollLeft = view.left || 0;
      });
    }

    captureStep() {
      this.flushWheelZoom();
      const step = {
        title: DEFAULT_STEP_TITLE,
        notes: this.notesText.value,
        annotations: cloneValue(this.annotations),
        focusEnabled: this.focusEnabled,
        focusMode: this.focusMode,
        tool: this.tool,
        activeCursor: this.activeCursor,
        windowStart: this.windowStart,
        page: { start: this.renderWindow.start, size: this.windowSize, total: this.metrics.maxWaveLength },
        scale: this.scale,
        fitMode: this.fitMode,
        scrollLeft: this.viewport.scrollLeft,
        scrollTop: this.viewport.scrollTop
      };
      if (this.split) step.splitView = this.split.snapshot();
      return step;
    }

    storeCurrentStep() {
      const step = this.steps[this.stepIndex];
      if (!step) return;
      this.saveStepNotes();
      Object.assign(step, this.captureStep(), { title: step.title || DEFAULT_STEP_TITLE });
    }

    presentationSignature() {
      // Playback navigation, zoom and panel layout are not content edits.
      return JSON.stringify(this.steps.map((step, index) => {
        const current = index === this.stepIndex;
        return {
          title: current && this.stepTitleEdit ? this.stepTitleInput.value.trim() || DEFAULT_STEP_TITLE : step.title,
          notes: current ? this.notesText.value : step.notes,
          annotations: current ? this.annotations : step.annotations
        };
      }));
    }

    hasUnsavedChanges() {
      if (!this.steps.length) return false;
      if (this.drag?.kind === 'move' && (this.drag.dx || this.drag.dy)) return true;
      // A failed reply may still have changed the file, even after the user
      // edits the notes back to the original text.
      if (this.unconfirmedPresentation && this.unconfirmedPresentation !== this.savedPresentation) return true;
      if (this.savedSignature !== this.presentationSignature()) return true;
      if (this.textEdit) {
        const mark = this.annotations.marks.find((item) => item.id === this.textEdit.id);
        if (this.textInput.value !== (mark ? mark.text : '') && (mark || this.textInput.value.trim())) return true;
      }
      return false;
    }

    syncBeforeUnload(enabled) {
      if (!this.eventsBound || enabled === this.beforeUnloadAttached) return;
      this.beforeUnloadAttached = enabled;
      if (enabled) root.addEventListener('beforeunload', this.boundBeforeUnload);
      else root.removeEventListener('beforeunload', this.boundBeforeUnload);
    }

    updateSaveControls() {
      if (!this.saveButton || this.destroyed) return;
      const dirty = this.hasUnsavedChanges();
      this.saveButton.disabled = this.saving || !this.steps.length;
      this.saveButton.setAttribute('aria-busy', String(this.saving));
      this.saveState.textContent = this.saving ? '正在保存...' : !this.steps.length ? '' : dirty ? '未保存'
        : this.savedPresentation ? '已保存' : '无改动';
      this.saveState.classList.toggle('is-dirty', dirty);
      this.syncBeforeUnload(this.saving || dirty);
      if (this.exitDialog) this.exitDialog.querySelectorAll('button').forEach((button) => { button.disabled = this.saving; });
    }

    savePresentation() {
      if (this.savePromise) return this.savePromise;
      if (!this.steps.length) return Promise.resolve(false);
      this.finishStepTitleEdit(true);
      this.finishGesture(false);
      this.finishTextEdit(true);
      this.storeCurrentStep();
      this.savingSignature = this.presentationSignature();
      const serialized = JSON.stringify({ kind: 'VisualWaveDromPresentation', version: 1,
        steps: this.steps, activeStep: this.stepIndex });
      this.saving = true;
      this.updateSaveControls();
      this.log('presenter-save', { phase: 'start', stepCount: this.steps.length });
      this.savePromise = Promise.resolve().then(async () => {
        if (typeof this.adapter.savePresentation !== 'function') throw new Error('保存模块未加载，请刷新页面后重试');
        if (this.unconfirmedPresentation && this.unconfirmedPresentation !== serialized) {
          // Only accept our own exact pending write as a new baseline. The
          // writer still checks it atomically in case a second window saves.
          const stored = await this.adapter.readSavedPresentation();
          if (stored === this.unconfirmedPresentation) this.savedPresentation = stored;
          else if (stored !== this.savedPresentation && stored !== serialized) {
            throw new Error('演讲步骤已被其他窗口修改，请重新打开演讲者模式后再保存');
          }
        }
        this.unconfirmedPresentation = serialized;
        return this.adapter.savePresentation(serialized, this.savedPresentation);
      }).then((result) => {
        if (!result || result.presentation !== serialized) throw new Error('未收到保存成功确认，请重试');
        this.unconfirmedPresentation = null;
        this.savedPresentation = serialized;
        this.savedSignature = this.savingSignature;
        if (this.document) this.document.presentation = serialized;
        if (!this.destroyed) this.showToast(result.downloaded ? '演讲步骤已保存，已导出 SQLite 波形库。' : '演讲步骤已保存。');
        this.log('presenter-save', { phase: 'saved', changedDuringSave: this.hasUnsavedChanges() });
        return true;
      }).catch((error) => {
        if (!this.destroyed) {
          this.showToast('保存失败：' + error.message, true);
          this.exitMessage.textContent = '保存失败：' + error.message;
        }
        this.log('presenter-save', { phase: 'error', message: error.message });
        return false;
      }).finally(() => {
        this.saving = false;
        this.savePromise = null;
        this.savingSignature = null;
        this.updateSaveControls();
      });
      return this.savePromise;
    }

    handleBeforeUnload(event) {
      if (this.allowClose || this.destroyed || (!this.saving && !this.hasUnsavedChanges())) return;
      event.preventDefault();
      event.returnValue = true;
    }

    requestExit() {
      this.finishStepTitleEdit(true);
      this.finishGesture(false);
      this.finishTextEdit(true);
      if (!this.saving && !this.hasUnsavedChanges()) {
        this.closePresenter();
        return;
      }
      this.exitMessage.textContent = this.saving ? '正在保存演讲步骤，请稍候。' : '演讲步骤有未保存的改动。';
      if (this.exitDialog.hidden) {
        this.exitDialog.hidden = false;
        if (typeof this.exitDialog.showModal === 'function') this.exitDialog.showModal();
        else this.exitDialog.setAttribute('open', '');
      }
      this.updateSaveControls();
      if (!this.saving) this.exitDialog.querySelector('[data-action="exit-save"]').focus();
      else void this.saveAndExit();
    }

    cancelExit() {
      if (typeof this.exitDialog.close === 'function') this.exitDialog.close();
      else this.exitDialog.removeAttribute('open');
      this.exitDialog.hidden = true;
      this.viewport.focus({ preventScroll: true });
    }

    async saveAndExit() {
      if (this.closingAfterSave) return;
      this.closingAfterSave = true;
      try {
        if (await this.savePresentation()) {
          if (!this.hasUnsavedChanges()) this.closePresenter();
          else this.exitMessage.textContent = '保存期间又有新的改动，请再次保存后退出。';
        }
      } finally {
        this.closingAfterSave = false;
      }
    }

    closePresenter() {
      this.allowClose = true;
      this.cancelExit();
      if (typeof this.adapter.close === 'function') this.adapter.close();
      else root.close();
      clearTimeout(this.closeTimer);
      this.closeTimer = setTimeout(() => { this.allowClose = false; }, 500);
    }

    resetStepEditing() {
      this.selectedMarkId = null;
      this.markPick = null;
      this.lastHistoryEdit = null;
      this.undoStack.length = 0;
      this.redoStack.length = 0;
      this.closeFocusOptions();
      this.closeShapeOptions();
      this.hideLaser();
    }

    recordStep() {
      if (!this.steps[this.stepIndex]) return;
      this.finishStepTitleEdit(true);
      this.finishGesture(false);
      this.clearPointerStroke();
      this.storeCurrentStep();
      const step = this.captureStep();
      this.stepIndex += 1;
      this.steps.splice(this.stepIndex, 0, step);
      this.resetStepEditing();
      this.showStepNotes(step);
      this.drawAnnotations();
      this.updateToolState();
      this.updateStepControls();
      this.updateSaveControls();
      this.showToast('已记录第 ' + (this.stepIndex + 1) + ' 个演讲步骤');
    }

    async goToStep(index) {
      if (index < 0 || index >= this.steps.length || index === this.stepIndex) return;
      this.finishStepTitleEdit(true);
      this.finishGesture(false);
      this.clearPointerStroke();
      this.storeCurrentStep();
      this.resetStepEditing();
      const step = cloneValue(this.steps[index]);
      this.stepIndex = index;
      this.showStepNotes(step);
      this.annotations = step.annotations || this.annotations;
      this.tool = step.tool || '';
      this.focusEnabled = !!step.focusEnabled || !!this.annotations.focus;
      this.focusMode = step.focusMode || 'rows';
      this.activeCursor = step.activeCursor || 'A';
      const total = Math.max(0, Number(this.metrics.maxWaveLength) || 0);
      const maxStart = Math.max(0, total - this.windowSize);
      const previousStart = clamp(this.windowStart, 0, maxStart);
      const page = resolveStepPage(step, total, this.windowSize, this.cycleWidth);
      this.windowStart = page.start;
      if (clamp(this.windowStart, 0, maxStart) !== previousStart) {
        await this.renderWave({ preserveView: false });
      }
      if (this.destroyed || this.stepIndex !== index) return;
      if (this.split) this.split.setMode(step.splitView ? step.splitView.mode : 'none', true);
      this.fitMode = !!step.fitMode;
      if (this.fitMode) this.fitToWindow(false);
      else this.setScale(step.scale || 1, false);
      const shift = this.fitMode ? 0 : page.shift * this.cycleWidth * this.scale;
      requestAnimationFrame(() => {
        if (this.destroyed || this.stepIndex !== index) return;
        if (shift && Array.isArray(step.splitView?.positions)) {
          for (const pos of step.splitView.positions) {
            if (pos && Number.isFinite(pos.left)) pos.left += shift;
          }
        }
        if (this.split && step.splitView) this.split.restorePositions(step.splitView);
        else {
          this.viewport.scrollLeft = (step.scrollLeft || 0) + shift;
          this.viewport.scrollTop = step.scrollTop || 0;
          if (this.split) this.split.syncScroll(this.viewport, true);
        }
        this.drawAnnotations();
        this.updateFrozenLabels();
      });
      this.updateToolState();
      this.updateStepControls();
      this.updateSaveControls();
    }

    updateStepControls() {
      const count = this.steps.length || 1;
      const index = this.stepIndex >= 0 ? this.stepIndex + 1 : 1;
      this.stepCount.textContent = index + ' / ' + count;
      const step = this.steps[this.stepIndex];
      if (this.stepTitleInput && !this.stepTitleEdit) {
        const title = step && step.title || DEFAULT_STEP_TITLE;
        if (this.stepTitleInput.value !== title) this.stepTitleInput.value = title;
        this.stepTitleInput.title = title;
        this.stepTitleInput.disabled = !step;
        this.resizeStepTitle();
        this.stepTitleInput.scrollTop = 0;
      }
      const previous = this.app.querySelector('[data-action="step-prev"]');
      const next = this.app.querySelector('[data-action="step-next"]');
      previous.disabled = this.stepIndex <= 0;
      next.disabled = this.stepIndex < 0 || this.stepIndex >= this.steps.length - 1;
    }

    resizeStepTitle() {
      const input = this.stepTitleInput;
      if (!input) return;
      input.style.height = 'auto';
      input.style.height = (input.scrollHeight + input.offsetHeight - input.clientHeight) + 'px';
    }

    finishStepTitleEdit(save) {
      const step = this.stepTitleEdit;
      if (!step) return;
      this.stepTitleEdit = null;
      if (save) {
        const title = this.stepTitleInput.value.trim() || DEFAULT_STEP_TITLE;
        if (step.title !== title) {
          step.title = title;
          this.log('presenter-step', { phase: 'rename', index: this.steps.indexOf(step), titleLength: title.length });
        }
      }
      if (document.activeElement === this.stepTitleInput) this.stepTitleInput.blur();
      this.updateStepControls();
      this.updateSaveControls();
    }

    toggleNotes() {
      if (this.notesWindow && this.notesWindow.detached) {
        this.notesWindow.focus();
        return;
      }
      const collapsed = this.workspace.classList.toggle('notes-collapsed');
      if (this.notesMedia.matches) this.restoreWideNotes = !collapsed;
      this.updateNotesControls();
      if (!collapsed) requestAnimationFrame(() => {
        if (!this.destroyed && !this.workspace.classList.contains('notes-collapsed')
            && this.notesPanel.ownerDocument === document) this.notesText.focus({ preventScroll: true });
      });
      this.scheduleRefit();
    }

    updateNotesControls() {
      const detached = !!(this.notesWindow && this.notesWindow.detached);
      const topButton = this.app.querySelector('.presenter-top-actions [data-action="notes"]');
      const visible = detached || !this.workspace.classList.contains('notes-collapsed');
      if (visible) this.restoreNotesView();
      if (!visible && this.notesPanel.contains(document.activeElement)) topButton.focus({ preventScroll: true });
      topButton.setAttribute('aria-pressed', visible ? 'true' : 'false');
      this.setShortcutTitle(topButton, detached ? '唤起独立备注窗口' : '显示或隐藏讲解备注');
      this.app.querySelector('.presenter-top-actions [data-action="notes-restore"]').hidden = !detached && !this.notesWindowOpening;
      this.notesPanel.querySelector('[data-action="notes-detach"]').hidden = detached;
      this.notesPanel.querySelector('[data-action="notes-detach"]').disabled = this.notesWindowOpening;
      this.notesPanel.querySelector('[data-action="notes-restore"]').hidden = !detached;
      this.notesPanel.querySelector('[data-action="notes"]').hidden = detached;
    }

    async toggleFullscreen() {
      if (this.fullscreenTimer) return;
      const exiting = !!document.fullscreenElement;
      // Some older browsers leave the native fullscreen request unsettled.
      const timer = this.fullscreenTimer = setTimeout(() => {
        this.fullscreenTimer = 0;
        if (!this.destroyed && !!document.fullscreenElement === exiting) {
          this.showToast('浏览器未确认全屏切换，请重试或使用浏览器全屏功能。', true);
        }
      }, 2500);
      try {
        if (exiting) await document.exitFullscreen();
        else if (document.documentElement.requestFullscreen) await document.documentElement.requestFullscreen();
        else this.showToast('当前浏览器不支持网页全屏', true);
      } catch (error) {
        if (!this.destroyed && this.fullscreenTimer === timer) {
          this.showToast('无法切换全屏，请使用浏览器全屏功能：' + error.message, true);
        }
      } finally {
        clearTimeout(timer);
        if (this.fullscreenTimer === timer) this.fullscreenTimer = 0;
      }
    }

    handleFullscreenChange() {
      clearTimeout(this.fullscreenTimer);
      this.fullscreenTimer = 0;
      this.app.classList.toggle('fullscreen', !!document.fullscreenElement);
      const button = this.app.querySelector('[data-action="fullscreen"] span');
      if (button) button.textContent = document.fullscreenElement ? '退出全屏' : '全屏';
      this.noteActivity();
      this.scheduleRefit();
    }

    noteActivity() {
      if (!this.app) return;
      this.app.classList.remove('controls-idle');
      clearTimeout(this.controlsTimer);
      if (!document.fullscreenElement) return;
      this.controlsTimer = setTimeout(() => {
        if (this.app.querySelector('.presenter-topbar :focus-visible, .presenter-tooltray :focus-visible')
            || document.activeElement === this.notesText || this.stepTitleEdit || this.textEdit || !this.focusOptions.hidden
            || (this.shapeOptions && !this.shapeOptions.hidden) || (this.copyOptions && !this.copyOptions.hidden)
            || (this.settingsOptions && !this.settingsOptions.hidden)
            || (this.exitDialog && !this.exitDialog.hidden) || this.drag) return;
        this.app.classList.add('controls-idle');
      }, 2600);
    }

    handleKeydown(event) {
      const target = event.target;
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const key = String(event.key || '').toLowerCase();
      if (key === 'tab' && document.fullscreenElement) this.noteActivity();
      if (this.exitDialog && !this.exitDialog.hidden) {
        if (key === 'escape') {
          event.preventDefault();
          event.stopPropagation();
          if (!this.saving) this.cancelExit();
        } else this.dispatchShortcut(event, this.exitDialog);
        return;
      }
      if (this.settingsOptions && !this.settingsOptions.hidden) {
        if (key === 'escape') {
          event.preventDefault();
          event.stopPropagation();
          if (!this.settingsShortcutsPage.hidden) this.showSettingsPage('main', true);
          else this.closeSettings();
        } else this.dispatchShortcut(event, this.settingsOptions);
        return;
      }
      if (target === this.stepTitleInput && (key === 'enter' || key === 'escape')) {
        event.preventDefault();
        event.stopPropagation();
        this.finishStepTitleEdit(key === 'enter');
        this.viewport.focus({ preventScroll: true });
        return;
      }
      if (key === 'escape') {
        event.preventDefault();
        if (this.textEdit) {
          this.finishTextEdit(false);
          return;
        }
        if (target === this.notesText) {
          target.blur();
          return;
        }
        if (this.copyOptions && !this.copyOptions.hidden) {
          if (!this.copying) this.closeCopyOptions();
          return;
        }
        if (this.selectedMarkId) {
          this.finishGesture(true);
          this.selectedMarkId = null;
          this.setTool('');
          this.drawAnnotations();
          return;
        }
        this.finishGesture(true);
        this.clearPointerStroke();
        if (this.focusEnabled || this.annotations.focus) this.clearFocus();
        else if (this.tool) this.setTool('');
        else if (document.fullscreenElement) void document.exitFullscreen();
        if (target && typeof target.blur === 'function') target.blur();
        this.viewport.focus({ preventScroll: true });
        return;
      }
      const dialog = this.textEdit && this.textEditor.contains(target) ? this.textEditor
        : target && typeof target.closest === 'function' ? target.closest('[role="dialog"], dialog') : null;
      const typing = target && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable);
      if (key === 'delete' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
          && !typing && !dialog && !this.tool && this.selectedMark()) {
        event.preventDefault();
        event.stopPropagation();
        this.deleteSelectedMark();
        return;
      }
      this.dispatchShortcut(event, dialog && this.app.contains(dialog) ? dialog : null);
    }

    destroy() {
      this.destroyed = true;
      this.resetWheelZoom();
      if (this.notesMedia) this.notesMedia.removeEventListener('change', this.onNotesSizeChange);
      if (this.split) this.split.destroy();
      if (this.gifController) this.gifController.abort();
      this.clearGifResult();
      this.syncBeforeUnload(false);
      if (this.notesWindow) this.notesWindow.destroy();
      clearTimeout(this.toastTimer);
      clearTimeout(this.fullscreenTimer);
      clearTimeout(this.liveTimer);
      clearTimeout(this.controlsTimer);
      clearTimeout(this.closeTimer);
      cancelAnimationFrame(this.annotationFrame);
      cancelAnimationFrame(this.viewportFrame);
      cancelAnimationFrame(this.resizeFrame);
      this.viewportFrame = 0;
      this.hideLaser();
      this.clearPointerStroke();
      if (this.resizeObserver) this.resizeObserver.disconnect();
      root.removeEventListener('storage', this.boundShortcutStorage);
      if (this.shortcutChannel) this.shortcutChannel.close();
      document.removeEventListener('keydown', this.boundKeydown);
      root.removeEventListener('blur', this.boundStageBlur);
      document.removeEventListener('visibilitychange', this.boundVisibility);
      document.removeEventListener('pointerdown', this.boundOutside, true);
      document.removeEventListener('fullscreenchange', this.boundFullscreen);
      document.removeEventListener('mousemove', this.boundActivity);
      document.removeEventListener('pointerdown', this.boundActivity);
      if (this.app) this.app.remove();
      if (root.__visualWaveDromPresenterView === this) delete root.__visualWaveDromPresenterView;
    }
  }

  async function mount(adapter) {
    if (root.__visualWaveDromPresenterView
        && typeof root.__visualWaveDromPresenterView.destroy === 'function') {
      root.__visualWaveDromPresenterView.destroy();
    }
    const view = new PresenterView(adapter || {});
    return view.mount();
  }

  return {
    version: '1.2.0',
    mount: mount
  };
}));
