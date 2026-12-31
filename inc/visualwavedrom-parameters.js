(function (global) {
  'use strict';
  const tokenPattern = new RegExp(global.VisualWaveDromBigData?.parameterToken ||
    /\{((?=[^{}]*(?:\$|:\s*(?:noTrans|noCalc)\b))\s*(?:[$+\-.\d(]|(?:max|min)\s*\()[^{}]*)\}/, 'g');
  const hasParameterToken = new RegExp(tokenPattern.source);
  const parameterValuePattern = /\{(\s*(?:[$+\-.\d(]|(?:max|min)\s*\()[^{}]*)\}/g;
  const variablePattern = /\$[^{}\s$(),]+/g;
  const dataTokenPattern = new RegExp('(?:' + tokenPattern.source + '|\\S)+', 'g');
  const numericPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
  const clone = (value) => JSON.parse(JSON.stringify(value));
  // Row strings are immutable. Snapshot the editable objects without encoding
  // all descriptions into one large JSON string on every blur.
  function catalogSnapshot(source) {
    const { tables, ...metadata } = source;
    return { ...clone(metadata), tables: tables.map(({ rows, ...table }) => ({
      ...clone(table),
      rows: rows.map((row) => {
        const copy = { ...row };
        for (const key of Object.keys(copy)) {
          if (copy[key] && typeof copy[key] === 'object') copy[key] = clone(copy[key]);
        }
        return copy;
      })
    })) };
  }
  const matrix = global.VWDParameterMatrix;
  const empty = () => ({ revision: 0, directories: [], tables: [], presets: [] });
  let catalog = empty(), libraryId = '', bridge = null, generation = 0;
  let cache = new WeakMap(), calculationCache = new WeakMap(), selectedFolder = '', selectedTable = '', activePage = 'wave';
  const parameterContexts = new Map();
  let parameterNameIndexes = new WeakMap();
  const textDecorations = new WeakMap();
  const referenceDocuments = new Map();
  let referenceRefresh = null, referenceScan = 0, referenceHighlight = null;
  let referenceChannel = null;
  const referenceClientId = id(), referenceRequests = new Map();
  let referenceWindowFamily = referenceClientId, lastReferenceJumpId = '';
  let dirty = 0, savedGeneration = 0, timer = null, saving = null, failure = '';
  let modal = null, channel = null;
  let pendingParameterView = null;
  let comparisonCommit = false;
  let tableViewId = '', selectedRow = null;
  let selectedRows = new Set(), rowSelectionAnchor = null;
  let referenceSelection = null;
  let standaloneTableId = '', standaloneLoading = false, standaloneError = '';
  const rowFilters = { name: '', val: '' };
  let matrixTables = [], matrixGeneration = -1;
  const clipboardKind = 'VisualWaveDromParametersClipboard';
  let parameterClipboard = null, clipboardRequest = 0;
  let parameterUndoStack = [], parameterRedoStack = [];
  let activeCellEdit = null;
  let matrixDispose = null, activeMatrixView = null;
  let pendingCatalog = null, syncedCatalog = null;
  let catalogLoadError = '', rejectedCatalog = null, catalogWarnings = [];
  const expanded = new Set(['']);
  const $ = (id) => document.getElementById(id);
  const element = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const paths = {
    plus: '<path d="M12 5v14M5 12h14"/>',
    swap: '<path d="M3 7h18l-4-4M21 17H3l4 4"/>',
    left: '<path d="m15 18-6-6 6-6"/>', right: '<path d="m9 18 6-6-6-6"/>',
    external: '<path d="M15 3h6v6M10 14 21 3M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5"/>',
    undo: '<path d="M3 10h11a7 7 0 0 1 0 14M3 10l6-6M3 10l6 6" transform="translate(0 -3)"/>',
    redo: '<path d="M21 10H10a7 7 0 0 0 0 14M21 10l-6-6M21 10l-6 6" transform="translate(0 -3)"/>',
    trash: '<path d="M3 6h18M9 6V4h6v2M5 6l1 14h12l1-14M10 10v6M14 10v6"/>',
    edit: '<path d="m16 3 5 5-12 12-6 1 1-6ZM14 5l5 5"/>',
    close: '<path d="m6 6 12 12M18 6 6 18"/>',
    copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/>',
    paste: '<rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>',
    up: '<path d="m6 14 6-6 6 6"/>', down: '<path d="m6 10 6 6 6-6"/>',
    grip: '<circle cx="9" cy="5" r="1"/><circle cx="15" cy="5" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="9" cy="19" r="1"/><circle cx="15" cy="19" r="1"/>',
    maximize: '<path d="M8 3H5a2 2 0 0 0-2 2v3m13-5h3a2 2 0 0 1 2 2v3M3 16v3a2 2 0 0 0 2 2h3m13-5v3a2 2 0 0 1-2 2h-3"/>',
    link: '<path d="m10 13 4-4M8 16l-1 1a4 4 0 0 1-6-6l5-5a4 4 0 0 1 6 0m4 2 1-1a4 4 0 0 1 6 6l-5 5a4 4 0 0 1-6 0"/>'
  };
  function button(label, action, icon) {
    const node = element('button', icon ? 'parameter-icon' : 'modal-btn', icon ? undefined : label);
    node.type = 'button'; node.title = label; node.setAttribute('aria-label', label);
    if (icon) node.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" class="lucide">' + paths[icon] + '</svg>';
    node.addEventListener('click', action);
    return node;
  }
  const parameterFields = ['name', 'val', 'description'];
  function isEmptyParameterRow(row) {
    return parameterFields.every((field) => !String(row[field] ?? '').trim());
  }
  function trimTrailingParameterRows(rows, isEmpty = isEmptyParameterRow) {
    let length = rows.length;
    while (length && isEmpty(rows[length - 1])) length--;
    return length === rows.length ? rows : rows.slice(0, length);
  }
  function normalize(value, warnings) {
    const next = Object.assign(empty(), value || {});
    ['directories', 'tables', 'presets'].forEach((key) => {
      next[key] = Array.isArray(next[key]) ? clone(next[key]).filter((item) => item && typeof item.id === 'string') : [];
    });
    next.tables.forEach((table) => { table.rows = Array.isArray(table.rows) ? table.rows : []; });
    matrix.normalize(next.tables, warnings);
    next.tables.forEach((table) => { table.rows = trimTrailingParameterRows(table.rows); });
    next.revision = Number(next.revision) || 0;
    return next;
  }
  function id() { return 'param-' + (global.crypto.randomUUID ? global.crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2)); }
  function emptyParameterRow() { return { id: id(), name: '', val: '', description: '' }; }
  function linked(source) { return source && Array.isArray(source.parameterTables) ? source.parameterTables : []; }
  function remember(map, key, value, limit) {
    if (!map.has(key) && map.size >= limit) map.delete(map.keys().next().value);
    map.set(key, value); return value;
  }
  function parameterContext(source) {
    const key = JSON.stringify(linked(source));
    let context = parameterContexts.get(key);
    if (!context) {
      context = { cached: true, stack: [], values: new Map(), nameIndexes: parameterNameIndexes,
        expressions: new Map(), hints: new Map(), references: new Map() };
      remember(parameterContexts, key, context, 32);
    }
    return context;
  }
  function effectiveTables() {
    if (catalogLoadError) return [];
    if (matrixGeneration !== generation) {
      matrix.normalize(catalog.tables); matrixTables = matrix.all(catalog.tables); matrixGeneration = generation;
    }
    return matrixTables;
  }
  function effectiveTable(tableId) { return effectiveTables().find((table) => table.id === tableId); }
  function decimalParts(raw) {
    const [mantissa, exponent = '0'] = raw.replace(/^[+-]/, '').split(/[eE]/);
    const [whole, fraction = ''] = mantissa.split('.');
    const digits = whole + fraction, start = digits.search(/[1-9]/);
    if (start < 0) return { sign: 0 };
    return { sign: raw.startsWith('-') ? -1 : 1, order: BigInt(exponent) + BigInt(whole.length - start),
      digits: digits.slice(start).replace(/0+$/, '') };
  }
  // Distinct decimal strings can round to the same Number.
  function compareDecimalTie(left, right) {
    if (left === right) return 0;
    const a = decimalParts(left), b = decimalParts(right);
    if (a.sign !== b.sign) return a.sign - b.sign;
    if (!a.sign) return 0;
    if (a.order !== b.order) return a.order > b.order ? a.sign : -a.sign;
    if (a.digits === b.digits) return 0;
    return a.digits > b.digits ? a.sign : -a.sign;
  }
  function parseExpression(raw) {
    const separator = raw.indexOf(':');
    const expression = (separator < 0 ? raw : raw.slice(0, separator)).trim();
    const options = separator < 0 ? [] : raw.slice(separator + 1).split(',').map((option) => option.trim());
    const unsupported = options.filter((option) => option !== 'noTrans' && option !== 'noCalc');
    const error = !expression ? '参数表达式不能为空'
      : unsupported.length ? '不支持的表达式配置：' + unsupported.map((option) => option || '(空配置)').join(', ') : '';
    return { expression, options, noTrans: options.includes('noTrans'), noCalc: options.includes('noCalc'), error };
  }
  function referenceNames(raw, names = new Set()) {
    if (typeof raw !== 'string' || !raw.includes('$')) return names;
    for (const match of raw.matchAll(tokenPattern)) {
      for (const variable of parseExpression(match[1]).expression.matchAll(variablePattern)) names.add(variable[0].slice(1));
    }
    return names;
  }
  function referenceKey(tableId, name) { return JSON.stringify([tableId, name]); }
  function referenceKeys(names, source) {
    const context = parameterContext(source), key = JSON.stringify([...names]);
    if (context.references.has(key)) return context.references.get(key);
    const keys = [];
    for (const name of names) {
      const found = resolveName(name, source, context);
      if (found) {
        keys.push(referenceKey(found.tableId, name));
        const owner = matrix.owner(catalog.tables, found.tableId);
        if (owner && owner.id !== found.tableId) keys.push(referenceKey(owner.id, name));
        if (found.sourceTableId) {
          keys.push(referenceKey(found.sourceTableId, name));
          const original = matrix.owner(catalog.tables, found.sourceTableId);
          if (original) keys.push(referenceKey(original.id, name));
        }
      }
    }
    return remember(context.references, key, [...new Set(keys)], 2048);
  }
  function matchesReference(raw, source, tableId, name) {
    if (Array.isArray(raw)) raw = global.VisualWaveDromWaveGeometry.dataLabelContent(raw);
    if (typeof raw !== 'string' || !raw.includes('$') || !raw.includes(name)) return false;
    return referenceKeys(referenceNames(raw), source).includes(referenceKey(tableId, name));
  }
  async function collectReferenceNames(source, current) {
    const names = new Set();
    let work = 0;
    let deadline = performance.now() + 6;
    function add(value) {
      if (typeof value === 'string') referenceNames(value, names);
      else if (Array.isArray(value)) value.forEach(add);
    }
    async function rows(items) {
      for (const row of items || []) {
        if (!current()) return;
        if (Array.isArray(row)) {
          if (typeof row[0] === 'string') add(row[0]);
          await rows(row);
        }
        else if (row && typeof row === 'object') {
          add(row.name);
          const values = Array.isArray(row.data) ? row.data : [row.data];
          for (const value of values) {
            if (typeof value === 'string' || Array.isArray(value)) add(value);
            // Yield by elapsed work, not by sample count. A timer for every
            // 4096 numeric samples can add seconds to a large library scan.
            if (++work % 4096 === 0 && performance.now() >= deadline) {
              await new Promise((resolve) => setTimeout(resolve, 0));
              if (!current()) return;
              deadline = performance.now() + 6;
            }
          }
        }
      }
    }
    await rows(source.signal);
    [source.title, source.head && source.head.text, source.foot && source.foot.text, source.description].forEach(add);
    (source.edge || []).forEach((edge) => add(String(edge).replace(/^\S+\s*/, '').replace(/^:\s*/, '')));
    return names;
  }
  function applyReferenceHighlight(node) {
    if (!referenceHighlight) {
      if (node.classList.contains('parameter-reference-highlight')) node.classList.remove('parameter-reference-highlight');
      return;
    }
    const card = node.closest('.wave-document-card');
    const hit = !!(referenceHighlight && card && card.dataset.documentName === referenceHighlight.waveId
      && (node.namespaceURI !== 'http://www.w3.org/2000/svg' || node.localName === 'text')
      && JSON.parse(node.dataset.parameterReferences || '[]').includes(referenceHighlight.key));
    node.classList.toggle('parameter-reference-highlight', hit);
  }
  function clearReferenceHighlight() {
    referenceHighlight = null;
    document.querySelectorAll('.parameter-reference-highlight').forEach((node) => node.classList.remove('parameter-reference-highlight'));
  }
  function referenceError(error) {
    if (activePage === 'wave') bridge.status(error.message);
    else status(error.message, true);
  }
  async function revealReference(target) {
    if (target.libraryId !== libraryId) throw new Error('波形库已切换，请重新选择参数');
    clearReferenceHighlight();
    referenceHighlight = { waveId: target.waveId, key: referenceKey(target.tableId, target.name) };
    try { await switchPage('wave'); await bridge.revealReference(target); }
    catch (error) { clearReferenceHighlight(); throw error; }
    document.querySelectorAll('[data-parameter-references]').forEach(applyReferenceHighlight);
    const first = document.querySelector('.parameter-reference-highlight');
    if (first) first.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  function sendReferenceMessage(message) {
    if (referenceChannel) referenceChannel.postMessage(Object.assign({ libraryId, clientId: referenceClientId }, message));
  }
  function referenceWindowInfo() {
    return { clientId: referenceClientId, libraryId, windowName: global.name, family: referenceWindowFamily };
  }
  function activateReferenceWindow(candidate) {
    if (candidate.clientId === referenceClientId) return true;
    // Named targets can only be reused in a related browsing-context group.
    // Never open a second copy of an independently opened tab just to focus it.
    if (!candidate.windowName || candidate.family !== referenceWindowFamily) return false;
    let opened;
    try {
      opened = global.open('', candidate.windowName);
      if (!opened) return false;
      const api = opened.VisualWaveDromParameters;
      const info = api && api.referenceWindowInfo();
      if (!info || info.clientId !== candidate.clientId || info.libraryId !== libraryId) {
        if (opened.location.href === 'about:blank') opened.close();
        return false;
      }
      opened.focus();
      return true;
    } catch (_) { return false; /* The tab may have closed or navigated away. */ }
  }
  async function jumpToReference(document, tableId, name) {
    const target = { libraryId, waveId: document.name, tableId, name };
    // Probe first, then command exactly one matching window. Other single-wave windows never navigate.
    const requestId = id(), replies = [];
    lastReferenceJumpId = requestId;
    const localRank = bridge.referenceTargetRank(target.waveId);
    if (localRank >= 0) replies.push(Object.assign(referenceWindowInfo(), { rank: localRank, visible: true }));
    referenceRequests.set(requestId, (data) => { if (data.type === 'candidate') replies.push(data); });
    sendReferenceMessage({ type: 'probe', requestId, target });
    if (referenceChannel) await new Promise((resolve) => setTimeout(resolve, 350));
    referenceRequests.delete(requestId);
    if (lastReferenceJumpId !== requestId || target.libraryId !== libraryId) return;
    replies.sort((a, b) => a.rank - b.rank
      || Number(a.clientId === referenceClientId) - Number(b.clientId === referenceClientId)
      || Number(b.visible) - Number(a.visible) || a.clientId.localeCompare(b.clientId));
    for (const candidate of replies) {
      // Focus from the clicked page before saving can consume the user-activation window.
      activateReferenceWindow(candidate);
      await flush();
      if (lastReferenceJumpId !== requestId || target.libraryId !== libraryId) return;
      if (candidate.clientId === referenceClientId) return revealReference(target);
      const accepted = await new Promise((resolve) => {
        const timeout = setTimeout(() => { referenceRequests.delete(requestId); resolve(false); }, 900);
        referenceRequests.set(requestId, (data) => {
          if (data.type !== 'accepted' || data.clientId !== candidate.clientId) return;
          clearTimeout(timeout); referenceRequests.delete(requestId); resolve(true);
        });
        sendReferenceMessage({ type: 'reveal', requestId, recipient: candidate.clientId, target, title: document.title });
      });
      if (accepted) { status('正在定位已打开的波形图：' + document.title); return; }
    }
    await flush();
    if (lastReferenceJumpId !== requestId || target.libraryId !== libraryId) return;
    if (standaloneTableId) await bridge.revealReference(target);
    else await revealReference(target);
  }
  function chooseReference(documents, tableId, name, anchor) {
    if (modal) return;
    const overlay = element('div', 'modal-overlay parameter-modal');
    const dialog = element('div', 'modal-dialog parameter-reference-dialog');
    dialog.setAttribute('role', 'dialog'); dialog.setAttribute('aria-modal', 'true'); dialog.setAttribute('aria-labelledby', 'parameter-reference-title');
    const header = element('div', 'modal-header'), title = element('h2', '', '跳转到引用 $' + name + ' 的时序图'); title.id = 'parameter-reference-title';
    const close = () => { closeParameterModal(overlay); if (anchor.isConnected) anchor.focus({ preventScroll: true }); };
    header.append(title, button('关闭', close, 'close'));
    const body = element('div', 'modal-body parameter-reference-choices');
    documents.forEach((document) => {
      const choice = button(document.title, () => {
        close(); void jumpToReference(document, tableId, name).catch(referenceError);
      });
      choice.className = 'parameter-reference-choice'; choice.append(element('small', '', document.location || document.name));
      body.append(choice);
    });
    let outside = false;
    overlay.addEventListener('pointerdown', (event) => { outside = event.target === overlay; });
    overlay.addEventListener('click', (event) => { if (outside && event.target === overlay) close(); });
    overlay.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Escape') { event.preventDefault(); close(); }
      if (event.key === 'Tab') {
        const controls = Array.from(dialog.querySelectorAll('button'));
        if (event.shiftKey && document.activeElement === controls[0]) { event.preventDefault(); controls[controls.length - 1].focus(); }
        else if (!event.shiftKey && document.activeElement === controls[controls.length - 1]) { event.preventDefault(); controls[0].focus(); }
      }
    });
    clipboardRequest++; dialog.append(header, body); overlay.append(dialog); document.body.append(overlay); modal = overlay;
    body.querySelector('button').focus();
  }
  function parameterReferenceJump(view, table) {
    const jump = button('正在查找引用...', (event) => {
      event.stopPropagation();
      const documents = view.references || [];
      if (!documents.length) return;
      const name = String(view.row.name || '');
      if (documents.length > 1) chooseReference(documents, table.id, name, jump);
      else void jumpToReference(documents[0], table.id, name).catch(referenceError);
    }, 'external');
    jump.disabled = true;
    jump.classList.add('parameter-reference-jump');
    view.jump = jump;
    view.table = table;
    paintReferenceJump(view);
    return jump;
  }
  function paintReferenceJump(view) {
    if (!view.jump) return;
    const count = view.references?.length;
    view.jump.disabled = !count;
    view.jump.title = view.referenceError || (!view.references ? '正在查找引用...'
      : count ? '跳转到引用此参数的时序图（' + count + ' 张）' : '没有时序图引用此参数');
    view.jump.setAttribute('aria-label', view.jump.title + '：' + String(view.row.name || ''));
  }
  async function updateReferenceButtons(views, workspace) {
    if (!views.length || !bridge || !bridge.referenceDocuments || !libraryId || activePage !== 'parameters') return;
    const sequence = ++referenceScan, identity = libraryId;
    const tableIds = new Set(views.map((view) => view.table.id));
    views.forEach((view) => { view.references = null; view.referenceError = ''; paintReferenceJump(view); });
    const found = new Map();
    let skipped = 0;
    const current = () => sequence === referenceScan && identity === libraryId && workspace.isConnected;
    try {
      const documents = await bridge.referenceDocuments();
      if (!current()) return;
      const live = new Set(documents.map((document) => identity + ':' + document.name));
      for (const key of referenceDocuments.keys()) if (!live.has(key)) referenceDocuments.delete(key);
      for (const document of documents) {
        if (!current()) return;
        if (!document.content && Array.isArray(document.parameterTables)
          && !document.parameterTables.some((key) => tableIds.has(key)
            || effectiveTable(key)?.rows.some((row) => tableIds.has(row.referenceSource?.tableId)))) continue;
        const key = identity + ':' + document.name;
        const stamp = document.content || JSON.stringify([document.revision, document.savedAt, document.contentLength]);
        let cached = referenceDocuments.get(key);
        if (!cached || cached.stamp !== stamp) {
          try {
            const source = document.content ? JSON.parse(document.content) : await document.read();
            if (!current()) return;
            cached = { stamp, names: await collectReferenceNames(source, current), parameterTables: linked(source).slice(), title: source.title || source.head && source.head.text || document.title };
            if (!current()) return;
            referenceDocuments.set(key, cached);
          } catch (_) { skipped++; continue; /* An invalid diagram must not block other references. */ }
        }
        const item = { name: document.name, title: text(String(cached.title || document.name), cached), location: document.location };
        referenceKeys(cached.names, cached).forEach((key) => {
          if (!found.has(key)) found.set(key, []);
          found.get(key).push(item);
        });
      }
      if (!current()) return;
      const nameIndexes = new Map();
      views.forEach((view) => {
        const table = view.table;
        const name = String(view.row.name || '');
        const matches = found.get(referenceKey(table.id, name));
        view.references = matches && firstNamedRow(nameIndexes, table, name) === view.row ? matches : [];
        paintReferenceJump(view);
      });
      if (skipped) status('已跳过 ' + skipped + ' 张无法读取或 JSON 无效的时序图；可正常跳转其余引用', true);
    } catch (error) {
      if (!current()) return;
      views.forEach((view) => { view.referenceError = '引用查找失败：' + error.message; paintReferenceJump(view); });
      status('引用查找失败：' + error.message, true);
    }
  }
  function resolveParameterRow(table, row, source, state) {
    const context = state || parameterContext(source);
    if (context.values.has(row)) return context.values.get(row);
    const name = String(row.name || '');
    const rawVal = row.val == null ? '' : String(row.val);
    const result = { name, table: table.name, tableId: table.id, val: rawVal, rawVal, description: String(row.description || ''), formula: false, error: '' };
    if (row.referenceSource) {
      result.inherited = true; result.sourceTableId = row.referenceSource.tableId; result.sourceTable = row.referenceSource.name;
    }
    const cycle = context.stack.findIndex((entry) => entry.row === row);
    if (cycle >= 0) {
      return Object.assign(result, { formula: true, error: '变量循环引用：' + context.stack.slice(cycle).map((entry) => entry.name).concat(name).join(' -> ') });
    }
    if (context.stack.length >= 128) return Object.assign(result, { formula: true, error: '变量依赖层级超过 128 层：' + name });
    context.stack.push({ row, name });
    try {
      if (rawVal.includes('{')) {
        const value = rawVal.replace(parameterValuePattern, (raw, expression) => {
          result.formula = true;
          const evaluated = evaluate(expression, source, context);
          if (evaluated.error) { result.error = result.error || evaluated.error; return raw; }
          if (evaluated.symbolic) result.symbolic = true;
          return evaluated.value;
        });
        if (!result.error) result.val = value;
      }
    } finally {
      context.stack.pop();
    }
    if (context.cached) remember(context.values, row, result, 4096);
    else context.values.set(row, result);
    return result;
  }
  function firstNamedRow(indexes, table, name) {
    if (!indexes.has(table)) {
      const index = new Map();
      for (const item of table.rows) {
        const key = String(item.name || '');
        if (!index.has(key)) index.set(key, item);
      }
      indexes.set(table, index);
    }
    return indexes.get(table).get(name);
  }
  function resolveName(name, source, state) {
    state = state || parameterContext(source);
    for (const tableId of linked(source)) {
      const table = state && state.tables ? state.tables.get(tableId) : effectiveTable(tableId);
      let row;
      if (table && state) {
        if (!state.nameIndexes) state.nameIndexes = new Map();
        row = firstNamedRow(state.nameIndexes, table, name);
      } else row = table && table.rows.find((item) => String(item.name || '') === name);
      if (row) return resolveParameterRow(table, row, source, state);
    }
    return null;
  }
  function formulaReferenceTokens(raw, tableId, row, origin = tableId) {
    const tokens = [];
    if (!raw.includes('$')) return tokens;
    const source = { parameterTables: [tableId] };
    // Reuse the catalog's name index, but keep draft values and cycle detection local.
    const table = effectiveTable(tableId);
    const name = String(row.name || '');
    const sameRow = (item) => item.id === row.id && (item.referenceSource?.tableId || tableId) === origin;
    const named = table && firstNamedRow(parameterNameIndexes, table, name);
    const self = named && sameRow(named) ? named : table?.rows.find(sameRow) || row;
    const context = { stack: [{ row: self, name }], values: new Map(), nameIndexes: parameterNameIndexes };
    const resolved = new Map();
    for (const match of raw.matchAll(parameterValuePattern)) {
      const parsed = parseExpression(match[1]);
      if (parsed.error) continue;
      const start = match.index + 1 + match[1].indexOf(parsed.expression);
      for (const variable of parsed.expression.matchAll(variablePattern)) {
        const name = variable[0].slice(1);
        if (!resolved.has(name)) resolved.set(name, resolveName(name, source, context));
        const found = resolved.get(name);
        if (found && !found.error) {
          tokens.push({ start: start + variable.index, text: variable[0], value: found.val });
        }
      }
    }
    return tokens;
  }
  function text(value, source, options) {
    if (!mayHaveExpression(value)) return value;
    return value.replace(tokenPattern, (raw, expression) => {
      const parsed = parseExpression(expression);
      if (parsed.noTrans && !parsed.error && (!options || options.mode !== 'calculate'))
        return parsed.expression.replace(/[$\s]/g, '');
      const result = evaluate(expression, source, undefined,
        { substituteOnly: parsed.noCalc && (!options || options.mode !== 'calculate') });
      if (options && options.onExpression) options.onExpression({ raw, expression: parsed.expression,
        options: parsed.options, value: result.value, error: result.error || '' });
      return result.error ? raw : result.value;
    });
  }
  function mayHaveExpression(value) {
    // A bus value like "12:3" must not trigger parameter lookup on every
    // mouseover. Test the same syntax as replacement without sharing lastIndex.
    return typeof value === 'string' && value.includes('{') && hasParameterToken.test(value);
  }
  // Keep whole numbers on the BigInt path. Fractions are reduced between
  // operations, so a decimal operand cannot round a large integer or hide a zero.
  const decimalPlacesLimit = 1024n;
  const decimalLimit = 10n ** decimalPlacesLimit;
  const maxSafeInteger = BigInt(Number.MAX_SAFE_INTEGER);
  function fraction(n, d) {
    if (!d) throw new Error('除数不能为 0');
    if (d < 0n) { n = -n; d = -d; }
    if (d === 1n || n % d === 0n) {
      const integer = d === 1n ? n : n / d;
      if (!Number.isFinite(Number(integer))) throw new Error('运算结果超出有效数字范围');
      return integer;
    }
    let a = n < 0n ? -n : n, b = d;
    while (b) [a, b] = [b, a % b];
    n /= a; d /= a;
    if (d > decimalLimit || n > decimalLimit || n < -decimalLimit) throw new Error('参数运算超出精度范围');
    return { n, d };
  }
  function fractionText(value) {
    if (typeof value !== 'object') return String(value);
    const { n, d } = value;
    const magnitude = n < 0n ? -n : n;
    // A reduced fraction terminates only if its denominator divides a power of ten.
    // Round a recurring quotient only when the entire expression has been evaluated.
    let places = 1, scale = 10n;
    if (decimalLimit % d !== 0n) {
      if (magnitude <= maxSafeInteger && d <= maxSafeInteger) return String(Number(n) / Number(d));
      places = Math.max(16, 16 + d.toString().length - magnitude.toString().length);
      scale = 10n ** BigInt(places);
    } else {
      while (scale % d) { scale *= scale; places *= 2; }
    }
    const digits = ((magnitude * scale + d / 2n) / d).toString().padStart(places + 1, '0');
    const sign = n < 0n ? '-' : '';
    const whole = digits.slice(0, -places), tail = digits.slice(-places).replace(/0+$/, '');
    if (!Number.isFinite(Number(whole))) throw new Error('运算结果超出有效数字范围');
    if (!tail) return sign + whole;
    if (whole === '0' && tail.startsWith('000000')) {
      const first = tail.search(/[1-9]/);
      return sign + tail[first] + (first + 1 < tail.length ? '.' + tail.slice(first + 1) : '') + 'e-' + (first + 1);
    }
    return sign + whole + '.' + tail;
  }
  function evaluate(expression, source, state, options) {
    const parsed = parseExpression(expression);
    if (parsed.error) return { error: parsed.error, variables: [] };
    expression = parsed.expression;
    const context = state || parameterContext(source);
    const cacheKey = JSON.stringify([expression, !!(options && options.substituteOnly)]);
    if (!state && context.expressions.has(cacheKey)) return context.expressions.get(cacheKey);
    const finish = (result) => state ? result : remember(context.expressions, cacheKey, result, 2048);
    const variables = new Map();
    const hasVariables = expression.includes('$');
    const directVariable = /^\$[^{}\s$(),]+$/.test(expression);
    let substitute = !!(options && options.substituteOnly);
    let offset = 0, depth = 0;
    function skipSpace() { while (/\s/.test(expression[offset] || '') && offset < expression.length) offset++; }
    function isNumber(value) {
      return numericPattern.test(String(value).trim()) && Number.isFinite(Number(value));
    }
    function number(value) {
      if (typeof value !== 'string') return value;
      if (!isNumber(value)) {
        throw new Error(String(value) + ' 不是有效数字，不能参与运算');
      }
      const raw = value.trim();
      if (/^[+-]?\d+$/.test(raw)) return BigInt(raw);
      const { sign, order, digits } = decimalParts(raw);
      if (!sign) return 0n;
      const power = order - BigInt(digits.length);
      if (power < -decimalPlacesLimit || power > decimalPlacesLimit) throw new Error('参数运算超出精度范围');
      const coefficient = BigInt(sign) * BigInt(digits);
      return power < 0n ? fraction(coefficient, 10n ** -power) : coefficient * 10n ** power;
    }
    function calculate(op, left, right) {
      const a = left.n ?? left, b = left.d ?? 1n, c = right.n ?? right, d = right.d ?? 1n;
      if (op === '*') return fraction(a * c, b * d);
      if (op === '/') return fraction(a * d, b * c);
      return fraction(op === '+' ? a * d + b * c : a * d - b * c, b * d);
    }
    function primary() {
      skipSpace();
      if (++depth > 64) throw new Error('公式嵌套超过 64 层');
      try {
        const rest = expression.slice(offset);
        const variable = /^\$[^{}\s$(),]+/.exec(rest);
        if (variable) {
          offset += variable[0].length;
          return variables.get(variable[0].slice(1)).val;
        }
        const literal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest);
        if (literal) { offset += literal[0].length; return literal[0]; }
        const call = /^(max|min)\s*\(/.exec(rest);
        if (call || expression[offset] === '(') {
          offset += call ? call[0].length : 1;
          skipSpace();
          if (expression[offset] === ')') throw new Error(call ? call[1] + ' 至少需要一个参数' : '括号内不能为空');
          let value = sum();
          if (call) {
            if (!substitute) value = number(value);
            skipSpace();
            while (expression[offset] === ',') {
              offset++;
              const argument = sum();
              if (!substitute) {
                const right = number(argument);
                const order = (right.n ?? right) * (value.d ?? 1n) - (value.n ?? value) * (right.d ?? 1n);
                if (call[1] === 'max' ? order > 0n : order < 0n) value = right;
              }
              skipSpace();
            }
          }
          skipSpace();
          if (expression[offset] !== ')') throw new Error('缺少右括号或函数参数分隔符（英文逗号）');
          offset++;
          return value;
        }
        throw new Error('表达式格式错误：仅支持变量、数字、加减乘除和 max/min');
      } finally { depth--; }
    }
    function operator(allowed) {
      skipSpace();
      const op = expression[offset];
      if (!op || !allowed.includes(op)) return '';
      if (hasVariables && (!/\s/.test(expression[offset - 1] || '') || !/\s/.test(expression[offset + 1] || ''))) {
        throw new Error('运算符两侧至少保留一个空格');
      }
      offset++;
      return op;
    }
    function product() {
      let value = primary(), op;
      while ((op = operator('*/'))) {
        const operand = primary();
        if (substitute) continue;
        value = calculate(op, number(value), number(operand));
      }
      return value;
    }
    function sum() {
      let value = product(), op;
      while ((op = operator('+-'))) {
        const operand = product();
        if (substitute) continue;
        value = calculate(op, number(value), number(operand));
      }
      return value;
    }
    try {
      // Decide before parsing any arithmetic, including subexpressions preceding a text parameter.
      for (const match of expression.matchAll(variablePattern)) {
        const name = match[0].slice(1);
        if (variables.has(name)) continue;
        const found = resolveName(name, source, context);
        if (!found) throw new Error('未找到变量：' + match[0] + '（运算符两侧需有空格）');
        if (found.error) throw new Error(found.error);
        variables.set(name, found);
        substitute = substitute || found.symbolic || !isNumber(found.val);
      }
      let result = sum(); skipSpace();
      if (offset !== expression.length) throw new Error('表达式格式错误：第 ' + (offset + 1) + ' 个字符附近有多余内容');
      if (!hasVariables && !substitute) result = number(result);
      if (substitute && !directVariable) {
        result = expression.replace(variablePattern, (token) => variables.get(token.slice(1)).val).replace(/\s/g, '');
        return finish({ value: result, variables: Array.from(variables.values()), symbolic: true });
      }
      const resolved = { value: fractionText(result), variables: Array.from(variables.values()) };
      if (directVariable && variables.get(expression.slice(1))?.symbolic) resolved.symbolic = true;
      return finish(resolved);
    } catch (error) {
      return finish({ error: error.message, variables: Array.from(variables.values()) });
    }
  }
  function details(value, source) {
    if (!mayHaveExpression(value)) return '';
    const context = parameterContext(source);
    if (context.hints.has(value)) return context.hints.get(value);
    const found = new Set();
    const hint = Array.from(value.matchAll(tokenPattern), (match) => {
      if (found.has(match[1])) return '';
      found.add(match[1]);
      const result = evaluate(match[1], source);
      const parsed = parseExpression(match[1]);
      const summary = result.error ? '\n' + result.error : '\n'
        + (result.symbolic ? '替换结果：' : parsed.noTrans || parsed.noCalc ? '时延计算结果：' : '结果：') + result.value;
      return match[0] + ((parsed.noTrans || parsed.noCalc) && !parsed.error ? '\n显示：'
        + text(match[0], source) + (parsed.noTrans ? '（noTrans）' : '（noCalc）') : '')
        + summary + result.variables.map((item) => '\n\n$' + item.name + '\n参数表：' + item.table
        + (item.sourceTable ? '\n定义来源：' + item.sourceTable : '')
        + '\n值：' + item.val + (item.formula ? '\n公式：' + item.rawVal : '') + '\n说明：' + (item.description || '无')).join('');
    }).filter(Boolean).join('\n\n');
    return remember(context.hints, value, hint, 1024);
  }
  function diagnostics(source) {
    const expressions = [];
    let scanned = 0, rowIndex = 0;
    function add(raw, path) {
      if (++scanned > 20000 || expressions.length >= 32 || !mayHaveExpression(raw)) return;
      for (const match of raw.matchAll(tokenPattern)) {
        const result = evaluate(match[1], source);
        expressions.push({ path, raw: match[0].slice(0, 240), display: String(text(match[0], source)).slice(0, 240),
          value: result.value, error: result.error || '', variables: result.variables.map((variable) => ({
            name: variable.name, tableId: variable.tableId, table: variable.table, value: String(variable.val).slice(0, 160)
          })) });
        if (expressions.length >= 32) break;
      }
    }
    function rows(items) {
      for (const item of items || []) {
        if (scanned > 20000 || expressions.length >= 32) break;
        if (Array.isArray(item)) {
          if (typeof item[0] === 'string') add(item[0], 'group');
          rows(item);
        }
        else if (item && typeof item === 'object') {
          const path = 'signal[' + rowIndex++ + ']'; add(item.name, path + '.name');
          if (Array.isArray(item.data)) {
            for (let index = 0; index < item.data.length && scanned <= 20000 && expressions.length < 32; index++) add(item.data[index], path + '.data[' + index + ']');
          } else add(item.data, path + '.data');
        }
      }
    }
    if (source) {
      ['title', 'description'].forEach((key) => add(source[key], key));
      ['head', 'foot'].forEach((key) => add(source[key] && source[key].text, key + '.text'));
      (source.edge || []).forEach((edge, index) => add(edge, 'edge[' + index + ']'));
      rows(source.signal);
    }
    return { build: '20261021-parameter-diagnostics-v1', libraryId, generation, revision: catalog.revision,
      pending: pendingParameterChanges(), tableCount: catalog.tables.length, loadError: catalogLoadError, compatibilityRepairs: catalogWarnings.slice(0, 16),
      links: linked(source).map((tableId) => { const table = effectiveTable(tableId);
        return { tableId, found: !!table, name: table && table.name, rowCount: table && table.rows.length }; }), expressions };
  }
  function resolve(source, options) {
    if (!source || typeof source !== 'object') return source;
    const calculate = options && options.mode === 'calculate', resolvedCache = calculate ? calculationCache : cache;
    const conversions = [], indices = new WeakMap();
    const publish = (entries) => { if (options && Array.isArray(options.conversions)) entries.forEach((entry) => options.conversions.push(entry)); };
    const old = resolvedCache.get(source);
    if (old && old.generation === generation) { publish(old.conversions); return old.value; }
    if (calculate) {
      let index = 0;
      const indexRows = (items) => (items || []).forEach((item) => {
        if (Array.isArray(item)) indexRows(item.slice(typeof item[0] === 'string' ? 1 : 0));
        else if (item && typeof item === 'object') indices.set(item, index++);
      });
      indexRows(source.signal);
    }
    function resolveText(raw, path, row) {
      if (!calculate) return text(raw, source);
      const expressions = [];
      const value = text(raw, source, { mode: 'calculate', onExpression: (entry) => expressions.push(entry) });
      if (expressions.length) conversions.push({ row, path, raw, value, expressions });
      return value;
    }
    function visit(value, path, row) {
      if (typeof value === 'string') return resolveText(value, path, row);
      if (!value || typeof value !== 'object') return value;
      // The compact importer checked this exact row while writing the JSON.
      if (options?.literalRows?.has(value)) return value;
      if (indices.has(value)) row = indices.get(value);
      let next = value;
      if (Array.isArray(value)) {
        // Most samples and bus labels are literals. Only expressions and
        // nested objects (including styled labels) need a recursive visit.
        for (let index = 0; index < value.length; index += 1) {
          const raw = value[index];
          if (typeof raw === 'string' ? !raw.includes('{') : raw == null || typeof raw !== 'object') continue;
          const result = visit(raw, calculate ? path.concat(index) : path, row);
          if (result !== raw) {
            if (next === value) next = value.slice();
            next[index] = result;
          }
        }
        return next;
      }
      Object.keys(value).forEach((key) => {
        if (key === 'parameterTables') return;
        const raw = value[key];
        const result = key === 'data' && mayHaveExpression(raw) && raw.match(tokenPattern)
          ? (raw.match(dataTokenPattern) || []).map((label, index) => resolveText(label, path.concat(key, index), row))
          : visit(raw, calculate ? path.concat(key) : path, row);
        if (result !== value[key]) {
          if (next === value) next = Array.isArray(value) ? value.slice() : Object.assign({}, value);
          next[key] = result;
        }
      });
      return next;
    }
    const value = visit(source, [], undefined);
    const entry = { generation, value, conversions };
    resolvedCache.set(source, entry);
    // Do not expand nested placeholders a second time when a render window
    // passes an already-resolved document through the rendering pipeline.
    if (value !== source) resolvedCache.set(value, entry);
    publish(conversions);
    return value;
  }
  function decorateText(node, raw, source, options) {
    if (!node) return;
    if (Array.isArray(raw)) raw = global.VisualWaveDromWaveGeometry.dataLabelContent(raw);
    const previous = textDecorations.get(node);
    const parameterized = mayHaveExpression(raw);
    if (!parameterized && !previous && !node.hasAttribute('data-parameter-hint') && !node.hasAttribute('data-parameter-references')) return;
    if (node.matches('input, textarea, .editing') || node.querySelector('textarea, input')) return;
    applyReferenceHighlight(node);
    const wholeLabel = !!(options && options.wholeLabel);
    const content = node.textContent;
    if (previous && previous.raw === raw && previous.source === source && previous.content === content && previous.generation === generation
      && previous.wholeLabel === wholeLabel
      && previous.spans.every((span) => node.contains(span))) return;
    node.querySelectorAll('[data-parameter-negative]').forEach((span) => span.replaceWith(...span.childNodes));
    if (!parameterized) {
      delete node.dataset.parameterHint;
      delete node.dataset.parameterReferences;
      textDecorations.delete(node);
      applyReferenceHighlight(node);
      return;
    }
    const hint = details(raw, source), references = JSON.stringify(referenceKeys(referenceNames(raw), source));
    if (node.dataset.parameterHint !== hint) node.dataset.parameterHint = hint;
    if (node.dataset.parameterReferences !== references) node.dataset.parameterReferences = references;
    applyReferenceHighlight(node);
    const ranges = [], spans = [];
    let end = 0, rendered = '';
    const value = typeof raw === 'string' ? raw : '';
    for (const match of value.matchAll(tokenPattern)) {
      rendered += value.slice(end, match.index);
      const parsed = parseExpression(match[1]);
      const result = evaluate(match[1], source, undefined, { substituteOnly: parsed.noCalc });
      const symbolic = parsed.noTrans && !parsed.error;
      const replacement = symbolic ? parsed.expression.replace(/[$\s]/g, '') : result.error ? match[0] : result.value;
      if (!symbolic && !result.symbolic && !result.error && numericPattern.test(replacement.trim()) && Number.isFinite(Number(replacement)) && Number(replacement) < 0) {
        ranges.push({ start: rendered.length, end: rendered.length + replacement.length });
      }
      rendered += replacement;
      end = match.index + match[0].length;
    }
    rendered += value.slice(end);
    const offset = content.endsWith(rendered) ? content.length - rendered.length : -1;
    if (ranges.length && offset >= 0) {
      if (wholeLabel) ranges.splice(0, ranges.length, { start: 0, end: rendered.length });
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT), texts = [];
      while (walker.nextNode()) texts.push(walker.currentNode);
      let position = 0;
      texts.forEach((textNode) => {
        const text = textNode.nodeValue, start = position; position += text.length;
        const matches = ranges.map((range) => ({ start: Math.max(0, range.start + offset - start), end: Math.min(text.length, range.end + offset - start) }))
          .filter((range) => range.end > range.start);
        if (!matches.length) return;
        const fragment = document.createDocumentFragment();
        let cursor = 0;
        matches.forEach((range) => {
          fragment.append(document.createTextNode(text.slice(cursor, range.start)));
          const svg = node.namespaceURI === 'http://www.w3.org/2000/svg';
          const span = svg ? document.createElementNS(node.namespaceURI, 'tspan') : document.createElement('span');
          span.dataset.parameterNegative = '1';
          span.style.color = '#c62828';
          if (svg) span.style.fill = '#c62828';
          span.textContent = text.slice(range.start, range.end);
          fragment.append(span); spans.push(span); cursor = range.end;
        });
        fragment.append(document.createTextNode(text.slice(cursor)));
        textNode.replaceWith(fragment);
      });
    }
    textDecorations.set(node, { raw, source, content, generation, spans, wholeLabel });
  }
  function decorate(host, source, renderWindow) {
    if (!host || !source || !linked(source).length) return;
    const bindings = new Map(), signals = [], groups = [], boundNodes = new WeakSet();
    function bind(node, raw, options) {
      if (!node) return;
      boundNodes.add(node); decorateText(node, raw, source, options); add(raw);
    }
    function add(raw) {
      if (!mayHaveExpression(raw)) return;
      const rendered = text(raw, source);
      const hint = details(raw, source);
      if (hint) {
        if (!bindings.has(rendered)) bindings.set(rendered, new Set());
        bindings.get(rendered).add(hint);
      }
    }
    function rows(items) {
      (items || []).forEach((row) => {
        if (Array.isArray(row)) {
          rows(row);
          groups.push(typeof row[0] === 'string' ? row[0] : '');
        }
        else if (row && typeof row === 'object') {
          signals.push(row);
        }
      });
    }
    if (host.querySelector('svg')) rows(source.signal);
    add(source.title); add(source.head && source.head.text); add(source.foot && source.foot.text); add(source.description);
    // Use row identity in previews so a literal value is not mistaken for an equal parameter result.
    host.querySelectorAll('g[id^="wavelane_"]').forEach((lane) => {
      const match = /^wavelane_(\d+)_/.exec(lane.id), row = match && signals[Number(match[1])];
      if (!row) return;
      const name = lane.querySelector('text.info');
      bind(name, row.name);
      // Dense buses can keep their labels in a translated group. Bind by
      // lane and slot before the fallback that matches other text by value.
      const draw = lane.querySelector('[id^="wavelane_draw_"]');
      if (!draw) return;
      const labels = draw.querySelectorAll('text');
      if (row.scope?.arrayGroup) {
        labels.forEach((node) => boundNodes.add(node));
        return;
      }
      const context = renderWindow?.rows?.[Number(match[1])];
      // A numeric strip groups several independent cells under each <text>.
      // Never attach a hint to the concatenated value or its literal siblings.
      const cells = draw.firstElementChild?.nextElementSibling?.__vwdSampleCells;
      if (cells) labels.forEach((node) => boundNodes.add(node));
      const slots = cells || labels;
      for (let index = 0; index < slots.length; index++) {
        const localIndex = index + (draw.__vwdDataOffset || 0);
        const fullIndex = context && context.dataIndices ? context.dataIndices[localIndex] : localIndex;
        bind(slots[index], global.VisualWaveDromBigData.dataLabelAt(row, fullIndex));
      }
    });
    host.querySelectorAll('[id^="gmarks_"] > text').forEach((node) => {
      const field = Number(node.getAttribute('y')) < 0 ? 'head' : 'foot';
      bind(node, source[field] && source[field].text || (field === 'head' ? source.title : ''));
    });
    host.querySelectorAll('path[id^="group_"]').forEach((path) => {
      const match = /^group_(\d+)_/.exec(path.id), label = path.nextElementSibling;
      if (match && label && label.localName === 'g') bind(label.querySelector('text'), groups[Number(match[1])]);
    });
    host.querySelectorAll('[id^="wavearcs_"]').forEach((group) => {
      const edges = new Map();
      const sourceEdges = source.edge || [];
      const visibleEdges = renderWindow && renderWindow.edgeIndexes ? renderWindow.edgeIndexes.map((index) => sourceEdges[index]) : sourceEdges;
      visibleEdges.forEach((edge) => {
        if (typeof edge !== 'string') return;
        const value = edge.trim(), token = value.split(/\s+/, 1)[0];
        const id = 'gmark_' + token[0] + '_' + token.slice(-1);
        if (!edges.has(id)) edges.set(id, []);
        edges.get(id).push(value.slice(token.length).trim().replace(/^:\s*/, ''));
      });
      Array.from(group.children).forEach((path) => {
        const matches = edges.get(path.id);
        if (!matches || !matches.length) return;
        const raw = matches.shift(), label = path.nextElementSibling;
        if (raw && label && label.localName === 'g') bind(label.querySelector('text'), raw, { wholeLabel: true });
      });
    });
    host.querySelectorAll('svg text, .wave-document-description:not(.editing), h2').forEach((node) => {
      if (boundNodes.has(node) || node.hasAttribute('data-parameter-hint')) return;
      const content = node.textContent;
      const hint = bindings.get(content) || (node.tagName === 'H2' && Array.from(bindings).find(([value]) => value && content.endsWith(value)) || [])[1];
      if (hint) node.dataset.parameterHint = [...hint].join('\n\n');
      else delete node.dataset.parameterHint;
    });
  }
  function status(message, error) {
    const node = $('parameter-status');
    if (node) { node.textContent = message; node.classList.toggle('error', !!error); }
  }
  function clipboardButton(type, action, label) {
    const node = button(label, () => {
      if (action === 'copy') void copyParameters(type);
      else void pasteParameters(type);
    }, action);
    node.dataset.parameterClipboard = type + '-' + action;
    node.title = label + (action === 'copy' ? ' (Ctrl+C)' : ' (Ctrl+V)');
    return node;
  }
  function setRowSelection(rows, active = rows[0] || null, anchor = active) {
    referenceSelection = null;
    selectedRows = new Set(rows);
    selectedRow = active;
    rowSelectionAnchor = anchor;
    clipboardRequest++;
  }
  function selectedReference(owner) {
    return referenceSelection && referenceSelection.owner === owner && catalog.tables.includes(referenceSelection.source)
      ? referenceSelection : null;
  }
  function parameterRowSelection(row, event, selected, anchor, visibleRows) {
    const toggle = !!(event && (event.ctrlKey || event.metaKey));
    if (event?.shiftKey && anchor) {
      const visible = visibleRows();
      const start = visible.indexOf(anchor), end = visible.indexOf(row);
      if (start >= 0 && end >= 0) {
        const range = visible.slice(Math.min(start, end), Math.max(start, end) + 1);
        return { rows: toggle ? [...selected, ...range] : range, active: row, anchor };
      }
    }
    if (!toggle) return { rows: [row], active: row, anchor: row };
    const rows = new Set(selected);
    if (rows.has(row)) rows.delete(row);
    else rows.add(row);
    return { rows: [...rows], active: rows.has(row) ? row : rows.values().next().value || null, anchor: row };
  }
  function referenceRowPatches(owner, path, addedRows, removedRows = []) {
    const ids = addedRows.map((row) => row.id);
    const removed = new Set(removedRows.map((row) => row.id));
    const patches = [];
    let table = owner;
    path.forEach((key) => {
      const ref = (table.references || []).find((item) => item.tableId === key);
      const source = matrix.owner(catalog.tables, key);
      if (!ref || !source) throw new Error('引用参数表已变化，请重新选择');
      if (matrix.own(ref, 'rowIds')) {
        const rowIds = [...new Set(ref.rowIds.filter((id) => !removed.has(id)).concat(ids))];
        const references = table.references.map((item) => item === ref
          ? Object.assign({}, ref, { rowIds }) : item);
        patches.push({ target: table, field: 'references', value: references, sourceTableId: table.id });
      }
      table = source;
    });
    return patches;
  }
  function updateClipboardButtons() {
    const table = catalog.tables.find((item) => item.id === selectedTable);
    const rows = selectedReference(table)?.rows || selectedRows;
    document.querySelectorAll('[data-parameter-clipboard]').forEach((node) => {
      const [type, action] = node.dataset.parameterClipboard.split('-');
      node.disabled = action === 'copy'
        ? !table || (type === 'row' && !rows.size)
        : (type === 'row' && !table) || !(parameterClipboard && parameterClipboard.type === type || global.navigator.clipboard && global.navigator.clipboard.readText);
    });
  }
  function clipboardSnapshot(type) {
    const owner = catalog.tables.find((item) => item.id === selectedTable);
    const ref = type === 'row' ? selectedReference(owner) : null;
    const table = ref?.source || owner;
    const selected = ref?.rows || selectedRows;
    const rows = type === 'row' && table ? table.rows.filter((row) => selected.has(row)) : [];
    if (!table || type === 'row' && !rows.length) throw new Error(type === 'table' ? '请先选中参数表' : '请先选中参数行');
    const payload = { kind: clipboardKind, version: 1, type };
    if (type === 'table') payload.table = table;
    else if (rows.length === 1) payload.row = rows[0];
    else payload.rows = rows;
    return clone(payload);
  }
  function parseClipboard(value, type, allowRows) {
    if (!value || value.length > 8 * 1024 * 1024) throw new Error('剪贴板为空或参数内容过大');
    let payload;
    try { payload = global.VisualWaveDromJsonBigData.parseParameterJson(value); } catch (_) { throw new Error('剪贴板中不是参数表或参数行'); }
    if (!payload || payload.kind !== clipboardKind || payload.version !== 1
        || (payload.type !== type && !(allowRows && payload.type === 'row'))) {
      throw new Error(type === 'table' ? '请先复制一张参数表或选中的参数行' : '请先复制参数行');
    }
    if (payload.type === 'row' && payload.rows === undefined) payload.rows = [payload.row];
    const table = payload.type === 'table' ? payload.table : { name: '参数行', rows: payload.rows };
    if (!table || typeof table.name !== 'string' || !Array.isArray(table.rows) || table.rows.some((row) =>
      !row || typeof row !== 'object' || Array.isArray(row) || typeof row.name !== 'string'
      || ![row.val, row.description].every((item) => item == null || ['string', 'number', 'boolean'].includes(typeof item)))
      || (payload.type === 'row' && !table.rows.length)) {
      throw new Error('剪贴板中的参数格式无效');
    }
    validate({ directories: [], presets: [], tables: [Object.assign({ id: 'clipboard' }, table)] });
    return payload;
  }
  async function copyParameters(type, event) {
    try {
      const payload = clipboardSnapshot(type), text = JSON.stringify(payload, null, 2);
      parameterClipboard = payload; const request = ++clipboardRequest; updateClipboardButtons();
      const label = type === 'table' ? '已复制参数表' : '已复制 ' + (payload.rows?.length || 1) + ' 行参数';
      if (event && event.clipboardData) {
        event.clipboardData.setData('text/plain', text); event.preventDefault(); status(label); return;
      }
      status(label);
      try {
        if (!global.navigator.clipboard || !global.navigator.clipboard.writeText) throw new Error('unavailable');
        await global.navigator.clipboard.writeText(text);
      } catch (_) { if (request === clipboardRequest) status(label + '，可在当前窗口粘贴'); }
    } catch (error) { status(error.message, true); }
  }
  function uniqueCopyName(name, existing, table) {
    if (!existing.has(name)) return name;
    const base = name + (table ? ' 副本' : '_copy'); let next = base, index = 2;
    while (existing.has(next)) next = base + index++;
    return next;
  }
  function focusTreeItem(type, value) {
    const node = Array.from($('parameter-tree').querySelectorAll('.parameter-tree-label')).find((item) => item.dataset[type] === value);
    if (node) node.focus({ preventScroll: true });
  }
  function captureParameterFocus(input) {
    if (input?.matches('.parameter-column-filter')) {
      return { filter: input.dataset.filter, start: input.selectionStart, end: input.selectionEnd,
        direction: input.selectionDirection, left: input.scrollLeft };
    }
    if (!input?.matches('[data-parameter-field]')) return null;
    const line = input.closest('tr');
    return {
      field: input.dataset.parameterField,
      row: input.dataset.parameterRowId || input.dataset.referenceRowId,
      source: input.dataset.referenceSourceId,
      section: input.closest('.parameter-reference-section')?.dataset.referenceId,
      draft: !!line?.classList.contains('parameter-append-row'),
      start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection,
      all: input.value.length > 0 && input.selectionStart === 0 && input.selectionEnd === input.value.length,
      left: input.scrollLeft, top: input.scrollTop
    };
  }
  function findParameterInput(container, saved) {
    if (!container || !saved) return;
    if (saved.filter) return container.querySelector('.parameter-column-filter[data-filter="' + saved.filter + '"]');
    activeMatrixView?.restore(saved);
    const fields = [...container.querySelectorAll('[data-parameter-field]')].filter((input) =>
      input.dataset.parameterField === saved.field && input.dataset.referenceSourceId === saved.source
      && input.closest('.parameter-reference-section')?.dataset.referenceId === saved.section
      && !input.closest('[hidden]'));
    return fields.find((node) => (node.dataset.parameterRowId || node.dataset.referenceRowId) === saved.row)
      || (saved.draft && fields.find((node) => node.closest('.parameter-append-row')));
  }
  function restoreParameterFocus(container, saved) {
    const input = findParameterInput(container, saved);
    if (!input) return;
    const folded = input.closest('details:not([open])');
    if (folded) folded.open = true;
    input.focus({ preventScroll: true });
    if (typeof saved.start === 'number') input.setSelectionRange(saved.start, saved.all ? input.value.length : saved.end, saved.direction);
    input.scrollLeft = saved.left; input.scrollTop = saved.top || 0;
  }
  function parameterScrollAnchor(scroll) {
    if (!scroll?.scrollTop) return;
    const rect = scroll.getBoundingClientRect();
    if (!rect.height) return;
    let line = document.activeElement?.closest('tbody tr');
    const pos = line?.getBoundingClientRect();
    if (!line || !scroll.contains(line) || pos.bottom <= rect.top || pos.top >= rect.bottom) {
      // The comparison dialog may cover the entire grid at save time.
      line = document.elementsFromPoint(rect.left + scroll.clientWidth / 2, rect.top + scroll.clientHeight / 2)
        .find((node) => scroll.contains(node))?.closest('tbody tr');
    }
    if (!line || !scroll.contains(line)) return;
    const field = captureParameterFocus(line.querySelector('[data-parameter-field]'));
    if (field && !field.draft) return { field, offset: line.getBoundingClientRect().top - rect.top };
  }
  function restoreParameterAnchor(scroll, anchor) {
    if (!scroll || !anchor) return;
    const line = findParameterInput(scroll, anchor.field)?.closest('tr');
    if (!line || !line.getClientRects().length) return;
    const align = () => {
      scroll.scrollTop += line.getBoundingClientRect().top - scroll.getBoundingClientRect().top - anchor.offset;
    };
    align();
    // The new grid measures wrapped descriptions on its first frame.
    // Do not fight a newer scroll gesture while those heights are settling.
    const top = scroll.scrollTop, covering = modal;
    requestAnimationFrame(() => {
      if ((scroll.scrollTop === top || (covering && modal === covering)) && line.isConnected && line.getClientRects().length) align();
    });
  }
  function revealParameterControl(control, wholeRow = false) {
    const scroller = control?.closest('.parameter-grid-scroll');
    const row = control?.closest('tbody tr');
    if (!scroller || !row || !control.getClientRects().length) return;
    // Native focus scrolling counts the area behind the sticky filters as visible.
    // Measure the current table: short screens and reference tables have static headers.
    const area = scroller.getBoundingClientRect();
    const header = row.closest('table').tHead?.querySelector('th');
    const top = Math.max(area.top, header?.getBoundingClientRect().bottom ?? area.top) + 3;
    const bottom = area.top + scroller.clientHeight - 3;
    const field = control.getBoundingClientRect();
    const box = wholeRow ? row.getBoundingClientRect() : field;
    if (box.top < top) scroller.scrollTop += box.top - top;
    else if (box.bottom > bottom) scroller.scrollTop += Math.min(box.top - top, box.bottom - bottom);
    const left = area.left + 3, right = area.left + scroller.clientWidth - 3;
    if (field.left < left) scroller.scrollLeft += field.left - left;
    else if (field.right > right) scroller.scrollLeft += Math.min(field.left - left, field.right - right);
  }
  function revealPastedRow(handle) {
    if (!handle) return;
    const folded = handle.closest('details:not([open])');
    if (folded) folded.open = true;
    handle.focus({ preventScroll: true });
    revealParameterControl(handle, true);
  }
  function applyClipboard(payload, type, ref) {
    if (type === 'table') {
      const source = clone(payload.table); source.id = source.id || 'clipboard'; matrix.normalize([source]);
      const table = matrix.cloneTable(source, id);
      table.name = uniqueCopyName(payload.table.name, new Set(catalog.tables.map((item) => item.name)), true); table.parentId = selectedFolder;
      insertTable(table); return;
    }
    const owner = catalog.tables.find((item) => item.id === selectedTable);
    const table = ref?.source || owner;
    if (!table) throw new Error('请先选中目标参数表');
    const existingNames = new Set(table.rows.map((row) => row.name));
    const reservedNames = new Set([...existingNames, ...payload.rows.map((row) => row.name)]);
    const renamed = new Map();
    const copied = payload.rows.map((source) => {
      const row = clone(source); row.id = id();
      if (row.name && existingNames.has(row.name)) {
        row.name = uniqueCopyName(source.name, reservedNames, false);
        renamed.set(source.name, row.name);
      }
      reservedNames.add(row.name);
      return row;
    });
    // Resolve the whole block first: a formula may precede its copied inputs.
    if (renamed.size) copied.forEach((row) => {
      if (typeof row.val !== 'string' || !row.val.includes('$')) return;
      row.val = row.val.replace(parameterValuePattern, (raw, body) => {
        const { expression, error } = parseExpression(body);
        if (error) return raw;
        const updated = expression.replace(variablePattern, (token) => '$' + (renamed.get(token.slice(1)) || token.slice(1)));
        return raw.replace(expression, () => updated);
      });
    });
    let index = -1;
    const selected = ref?.rows || selectedRows;
    table.rows.forEach((row, position) => { if (selected.has(row)) index = position; });
    const position = index < 0 ? table.rows.length : index + 1;
    const nextRows = trimTrailingParameterRows(table.rows.slice(0, position).concat(copied, table.rows.slice(position)));
    const patches = [{ target: table, field: 'rows', value: nextRows, sourceTableId: table.id }];
    if (ref) {
      patches.push(...referenceRowPatches(owner, ref.path, copied.filter((row) => row.name)));
      referenceSelection = Object.assign({}, ref, { rows: new Set(copied), anchor: copied[0] });
    } else setRowSelection(copied);
    rowFilters.name = ''; rowFilters.val = '';
    patchMatrix(owner, patches, true);
    const workspace = $('parameter-workspace');
    revealPastedRow(workspace.querySelector('tr.selected .parameter-row-select'));
  }
  async function pasteParameters(type, event) {
    const destination = { libraryId, folder: selectedFolder, table: selectedTable, row: selectedRow };
    const request = ++clipboardRequest;
    try {
      let text;
      if (event && event.clipboardData) { text = event.clipboardData.getData('text/plain'); event.preventDefault(); }
      else {
        try {
          if (!global.navigator.clipboard || !global.navigator.clipboard.readText) throw new Error('unavailable');
          text = await global.navigator.clipboard.readText();
        } catch (_) {
          if (!parameterClipboard) throw new Error('无法读取剪贴板，请先复制参数，或使用 Ctrl+V 粘贴');
          text = JSON.stringify(parameterClipboard);
        }
      }
      if (request !== clipboardRequest || destination.libraryId !== libraryId || activePage !== 'parameters'
          || destination.folder !== selectedFolder || destination.table !== selectedTable || destination.row !== selectedRow) {
        status('粘贴位置已改变，请重新粘贴', true); return;
      }
      const payload = parseClipboard(text, type, !!(event && type === 'table' && destination.table));
      const owner = catalog.tables.find((item) => item.id === selectedTable);
      applyClipboard(payload, payload.type, type === 'row' ? selectedReference(owner) : null);
      parameterClipboard = clone(payload); updateClipboardButtons();
    } catch (error) { status(error.message, true); }
  }
  function clipboardContext(target) {
    if (catalogLoadError) return null;
    if (activePage !== 'parameters' || modal || !target || !target.closest || target.closest('.modal-overlay')) return '';
    if (target.closest('#parameter-directory-page')) return 'table';
    if (target.closest('#parameter-workspace')) return 'row';
    return '';
  }
  function isTextInput(target) { return !!(target && target.closest && target.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"])')); }
  function parameterHistoryState() { return { canUndo: !!activeCellEdit || parameterUndoStack.length > 0, canRedo: !activeCellEdit && parameterRedoStack.length > 0 }; }
  function notifyParameterHistory() {
    const state = parameterHistoryState();
    const undo = $('parameter-single-undo'), redo = $('parameter-single-redo');
    if (undo) undo.disabled = !state.canUndo;
    if (redo) redo.disabled = !state.canRedo;
    if (bridge && bridge.historyChanged) bridge.historyChanged();
  }
  function recordParameterHistory(entry) {
    commitParameterCell();
    parameterUndoStack.push(entry);
    if (parameterUndoStack.length > 50) parameterUndoStack.shift();
    parameterRedoStack = [];
  }
  function editParameterCell(table, row, field, input, refresh, isAppendRow) {
    if (activeCellEdit && activeCellEdit.input !== input) commitParameterCell();
    const wasEditing = !!activeCellEdit;
    // Keep typing local to this control; no catalog writes, evaluation or wave invalidation.
    activeCellEdit = String(row[field] ?? '') === input.value ? null : { table, row, field, input, refresh, isAppendRow };
    if (wasEditing !== !!activeCellEdit) notifyParameterHistory();
  }
  function parameterCellPatches(table, row, field, value, isAppendRow) {
    const next = Object.assign({}, row, { [field]: value });
    if (isAppendRow && isEmptyParameterRow(next)) return [];
    const patches = [{ target: row, field, value, sourceTableId: table.id }];
    const rows = isAppendRow ? table.rows.concat(row) : table.rows;
    const trimmed = trimTrailingParameterRows(rows, (item) => isEmptyParameterRow(item === row ? next : item));
    if (trimmed !== table.rows) patches.push({ target: table, field: 'rows', value: trimmed, sourceTableId: table.id });
    return patches;
  }
  function commitParameterCell(undoing = false) {
    const edit = activeCellEdit;
    if (!edit) return false;
    activeCellEdit = null;
    if (edit.commit) { edit.commit(undoing); notifyParameterHistory(); return true; }
    const { table, row, field, input, refresh, isAppendRow } = edit;
    if (!catalog.tables.includes(table) || (!isAppendRow && !table.rows.includes(row))
      || String(row[field] ?? '') === input.value) return false;
    const patches = parameterCellPatches(table, row, field, input.value, isAppendRow);
    if (!patches.length) { input.value = ''; notifyParameterHistory(); return false; }
    if (patches.length > 1) {
      patchMatrix(table, patches);
      if (!undoing) refresh();
      return true;
    }
    recordParameterHistory({ kind: 'row-edit', tableId: table.id, row, field,
      before: row[field], beforePresent: Object.prototype.hasOwnProperty.call(row, field), after: input.value });
    row[field] = input.value;
    if (!undoing) { changed(false); refresh(); }
    return true;
  }
  function patchMatrix(table, patches, render) {
    commitParameterCell();
    const changes = patches.map((patch) => Object.assign({}, patch, {
      before: patch.target[patch.field], beforePresent: matrix.own(patch.target, patch.field), present: patch.present !== false
    }));
    if (!changes.length) return;
    recordParameterHistory({ kind: 'matrix-patch', tableId: table.id, changes });
    changes.forEach((patch) => { if (patch.present) patch.target[patch.field] = patch.value; else delete patch.target[patch.field]; });
    const scroller = $('parameter-workspace').querySelector('.parameter-grid-scroll');
    const position = scroller ? [scroller.scrollLeft, scroller.scrollTop] : [0, 0];
    changed(!!render);
    if (render) {
      const next = $('parameter-workspace').querySelector('.parameter-grid-scroll');
      if (next) { next.scrollLeft = position[0]; next.scrollTop = position[1]; }
    }
  }
  function openTableReferences(table, anchor, ordering) {
    if (modal) return;
    commitParameterCell();
    const identity = libraryId, stamp = generation;
    const overlay = element('div', 'modal-overlay parameter-modal');
    const dialog = element('form', 'modal-dialog parameter-matrix-merge-dialog parameter-reference-dialog-editor');
    dialog.setAttribute('role', 'dialog'); dialog.setAttribute('aria-modal', 'true'); dialog.setAttribute('aria-labelledby', 'parameter-references-title');
    let held = null;
    const close = () => { held = null; closeParameterModal(overlay); if (anchor && anchor.isConnected) anchor.focus({ preventScroll: true }); };
    const header = element('div', 'modal-header'), title = element('h2', '', ordering ? '修改引用顺序' : '引用参数表'); title.id = 'parameter-references-title';
    header.append(title, button('关闭', close, 'close')); dialog.append(header);
    const body = element('div', 'modal-body'), choices = element('div', 'parameter-reference-choices-editor');
    const error = element('p', 'parameter-count-error'); error.setAttribute('role', 'alert');
    const confirm = button('应用', () => {}); confirm.type = 'submit'; confirm.classList.add('modal-btn-primary');
    const columns = effectiveTables(), drafts = clone(table.references || []), states = [];
    function checkbox(label, checked) {
      const node = element('label'), input = element('input'); input.type = 'checkbox'; input.checked = checked; input.setAttribute('aria-label', label);
      node.append(input, element('span', '', label)); return { node, input };
    }
    if (ordering) {
      function renderOrder() {
        choices.replaceChildren();
        drafts.forEach((ref, index) => {
          const row = element('div', 'parameter-reference-order-row'); row.dataset.referenceId = ref.tableId;
          const source = columns.find((item) => item.id === ref.tableId);
          const grip = button('拖动引用表：' + (source ? source.name : ref.name || ref.tableId), () => {}, 'grip');
          const move = (to) => { if (to < 0 || to >= drafts.length) return; drafts.splice(to, 0, drafts.splice(index, 1)[0]); renderOrder(); };
          grip.addEventListener('pointerdown', (event) => {
            if (event.button !== 0) return;
            event.preventDefault(); held = { key: ref.tableId, x: event.clientX, y: event.clientY, pointer: event.pointerId };
            grip.setPointerCapture(event.pointerId); row.classList.add('dragging');
          });
          function mark(event) {
            if (!held) return;
            held.x = event.clientX; held.y = event.clientY;
            choices.querySelectorAll('.drop-before,.drop-after').forEach((item) => item.classList.remove('drop-before', 'drop-after'));
            const hit = document.elementFromPoint(held.x, held.y)?.closest('.parameter-reference-order-row');
            if (hit && hit !== row) hit.classList.add(held.y < hit.getBoundingClientRect().top + hit.offsetHeight / 2 ? 'drop-before' : 'drop-after');
          }
          grip.addEventListener('pointermove', mark);
          grip.addEventListener('pointerup', (event) => {
            if (!held) return; mark(event);
            const target = choices.querySelector('.drop-before,.drop-after'); held = null;
            if (!target) { row.classList.remove('dragging'); return; }
            const from = drafts.findIndex((item) => item.tableId === ref.tableId), to = drafts.findIndex((item) => item.tableId === target.dataset.referenceId) + (target.classList.contains('drop-after') ? 1 : 0);
            drafts.splice(to > from ? to - 1 : to, 0, drafts.splice(from, 1)[0]); renderOrder();
          });
          grip.addEventListener('lostpointercapture', () => { held = null; row.classList.remove('dragging'); });
          grip.addEventListener('keydown', (event) => { if (['ArrowUp', 'ArrowDown'].includes(event.key)) { event.preventDefault(); move(index + (event.key === 'ArrowUp' ? -1 : 1)); choices.children[index + (event.key === 'ArrowUp' ? -1 : 1)]?.querySelector('button')?.focus(); } });
          const up = button('提高引用优先级', () => move(index - 1), 'up'), down = button('降低引用优先级', () => move(index + 1), 'down');
          up.disabled = index === 0; down.disabled = index === drafts.length - 1;
          row.append(grip, element('span', 'parameter-reference-order-name', (index + 1) + '. ' + (source ? source.name : (ref.name || ref.tableId) + '（已删除）')), up, down); choices.append(row);
        });
      }
      renderOrder();
    } else {
      const all = checkbox('全选变量', false); body.append(all.node);
      function sync() {
        const checked = states.filter((state) => state.pick.checked);
        const entries = checked.flatMap((state) => state.variables.map((entry) => entry.input));
        all.input.disabled = !checked.length; all.input.checked = !!checked.length && entries.every((input) => input.checked);
        all.input.indeterminate = entries.some((input) => input.checked) && !all.input.checked;
        states.forEach((state) => { const inputs = state.variables.map((entry) => entry.input); state.all.checked = inputs.every((input) => input.checked); state.all.indeterminate = inputs.some((input) => input.checked) && !state.all.checked; });
      }
      all.input.addEventListener('change', () => { states.filter((state) => state.pick.checked).forEach((state) => state.variables.forEach((entry) => { entry.input.checked = all.input.checked; })); sync(); });
      const candidates = columns.filter((item) => matrix.owner(catalog.tables, item.id).id !== table.id);
      candidates.forEach((source) => {
        const previous = drafts.find((ref) => ref.tableId === source.id), section = element('section', 'parameter-reference-selection');
        const pick = checkbox('引用 ' + source.name, !!previous), selectAll = checkbox('全选变量：' + source.name, true);
        const namedRows = source.rows.filter((row) => matrix.raw(row.name).trim());
        const missingIds = previous && previous.rowIds ? previous.rowIds.filter((key) => !namedRows.some((row) => row.id === key)) : [];
        const state = { source, pick: pick.input, all: selectAll.input, variables: [], hasMissing: missingIds.length > 0 }; states.push(state);
        const details = element('details'); details.open = !!previous; details.append(element('summary', '', source.name + ' · ' + namedRows.length + ' 个变量'));
        details.append(selectAll.node);
        namedRows.forEach((row) => {
          const entry = checkbox(source.name + ' / ' + row.name, !previous || !matrix.own(previous, 'rowIds') || previous.rowIds.includes(row.id));
          entry.rowId = row.id; state.variables.push(entry); entry.node.append(element('small', '', matrix.raw(row.val)));
          entry.input.addEventListener('change', () => { if (entry.input.checked) state.pick.checked = true; sync(); }); details.append(entry.node);
        });
        missingIds.forEach((key) => {
          const entry = checkbox('已删除变量：' + source.name + ' / ' + key, true); entry.rowId = key;
          entry.node.classList.add('parameter-reference-missing-choice'); entry.node.title = '保留勾选后，源变量恢复时自动接续引用';
          entry.input.addEventListener('change', sync); state.variables.push(entry); details.append(entry.node);
        });
        pick.input.addEventListener('change', () => { if (pick.input.checked) details.open = true; sync(); });
        selectAll.input.addEventListener('change', () => { state.variables.forEach((entry) => { entry.input.checked = selectAll.input.checked; }); if (selectAll.input.checked) pick.input.checked = true; sync(); });
        section.append(pick.node, details); choices.append(section);
      });
      drafts.filter((ref) => !columns.some((source) => source.id === ref.tableId)).forEach((ref) => {
        const pick = checkbox('保留缺失引用：' + (ref.name || ref.tableId), true); choices.append(pick.node); states.push({ missing: ref, pick: pick.input, all: { checked: true }, variables: [] });
      });
      if (!states.length) choices.append(element('p', 'parameter-empty', '没有可引用的其他参数表'));
      sync();
    }
    body.append(choices, error); dialog.append(body);
    const footer = element('div', 'modal-footer'); footer.append(button('取消', close), confirm); dialog.append(footer);
    dialog.addEventListener('submit', (event) => {
      event.preventDefault();
      try {
        if (identity !== libraryId || stamp !== generation || !catalog.tables.includes(table)) throw new Error('参数目录已变化，请重新打开引用窗口');
        let references = drafts;
        if (!ordering) {
          const chosen = states.filter((state) => state.pick.checked).map((state) => {
            if (state.missing) return state.missing;
            const selected = state.variables.filter((entry) => entry.input.checked).map((entry) => entry.rowId);
            return { tableId: state.source.id, name: state.source.name, ...(!state.hasMissing && selected.length === state.variables.length ? {} : { rowIds: selected }) };
          });
          references = [...drafts.map((ref) => chosen.find((entry) => entry.tableId === ref.tableId)).filter(Boolean), ...chosen.filter((entry) => !drafts.some((ref) => ref.tableId === entry.tableId))];
        }
        const candidate = clone(catalog); candidate.tables.find((item) => item.id === table.id).references = references; validate(candidate);
        close();
        if (JSON.stringify(table.references || []) !== JSON.stringify(references)) patchMatrix(table, [{ target: table, field: 'references', value: references }], true);
        status(ordering ? '已更新引用顺序' : '已更新引用参数表');
      } catch (cause) { error.textContent = cause.message; }
    });
    let outside = false;
    overlay.addEventListener('pointerdown', (event) => { outside = event.target === overlay; });
    overlay.addEventListener('click', (event) => { if (outside && event.target === overlay) close(); });
    overlay.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Escape') { event.preventDefault(); close(); }
      if (event.key === 'Tab') {
        const controls = [...dialog.querySelectorAll('button:not(:disabled),input:not(:disabled),summary')].filter((node) => node.getClientRects().length);
        if (event.shiftKey && document.activeElement === controls[0]) { event.preventDefault(); controls.at(-1).focus(); }
        else if (!event.shiftKey && document.activeElement === controls.at(-1)) { event.preventDefault(); controls[0].focus(); }
      }
    });
    modal = overlay; overlay.append(dialog); document.body.append(overlay); header.querySelector('button').focus();
  }
  function pendingParameterChanges() { return !!activeCellEdit || dirty !== savedGeneration; }
  function folderAncestors(parentId) {
    const parents = [], seen = new Set();
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId); parents.push(parentId);
      parentId = (catalog.directories.find((dir) => dir.id === parentId) || {}).parentId;
    }
    return parents.concat('');
  }
  function captureTablePosition(entry) {
    const index = catalog.tables.indexOf(entry.table);
    entry.index = index; entry.previous = catalog.tables[index - 1]; entry.next = catalog.tables[index + 1];
    entry.parents = folderAncestors(entry.table.parentId);
    return entry;
  }
  function finishTableHistory(table, parentId) {
    clipboardRequest++;
    selectedTable = table ? table.id : ''; selectedFolder = table ? table.parentId || '' : parentId || '';
    folderAncestors(selectedFolder).forEach((id) => expanded.add(id));
    changed(true, true);
    focusTreeItem(table ? 'tableId' : 'folderId', table ? table.id : selectedFolder);
  }
  function insertTable(table) {
    table.rows = trimTrailingParameterRows(table.rows);
    catalog.tables.push(table);
    recordParameterHistory(captureTablePosition({ kind: 'table-add', table }));
    finishTableHistory(table);
  }
  function deleteTable(table) {
    const index = catalog.tables.indexOf(table); if (index < 0) return;
    recordParameterHistory(captureTablePosition({ kind: 'table-delete', table }));
    catalog.tables.splice(index, 1);
    finishTableHistory(null, table.parentId);
  }
  function finishRowHistory(table, row, scrollTop, preserveFilters = false) {
    clipboardRequest++;
    const switched = selectedTable !== table.id;
    selectedTable = table.id; selectedFolder = table.parentId || ''; tableViewId = table.id;
    setRowSelection(row ? [row] : []);
    if (switched) { rowFilters.name = ''; rowFilters.val = ''; }
    changed(true, true);
    const workspace = $('parameter-workspace');
    let handle = workspace.querySelector('tr.selected .parameter-row-select');
    if (row && !handle && !preserveFilters) {
      rowFilters.name = ''; rowFilters.val = ''; setRowSelection([row]);
      renderTable(); handle = workspace.querySelector('tr.selected .parameter-row-select');
    }
    const scroller = workspace.querySelector('.parameter-grid-scroll');
    if (scroller) scroller.scrollTop = switched ? 0 : scrollTop;
    workspace.tabIndex = -1;
    (handle || workspace).focus({ preventScroll: true });
    if (handle) revealParameterControl(handle);
  }
  function deleteSelectedRow() {
    if (activePage !== 'parameters' || modal || selectedRows.size !== 1) return false;
    const table = catalog.tables.find((item) => item.id === selectedTable);
    const index = table ? table.rows.indexOf(selectedRow) : -1;
    if (index < 0) return false;
    const row = selectedRow, patches = [{ target: table, field: 'rows', value: trimTrailingParameterRows(table.rows.filter((item) => item !== row)) }];
    setRowSelection([]); patchMatrix(table, patches, true);
    return true;
  }
  function itemPosition(items, item) {
    const index = items.indexOf(item);
    return { index, previous: items[index - 1], next: items[index + 1] };
  }
  function insertAtPosition(items, item, position) {
    const next = items.indexOf(position.next), previous = items.indexOf(position.previous);
    const index = next >= 0 ? next : previous >= 0 ? previous + 1 : Math.min(position.index, items.length);
    items.splice(index, 0, item);
  }
  function rowDropIndex(from, target, after) {
    if (from < 0 || target < 0) return -1;
    const boundary = target + (after ? 1 : 0);
    return from < boundary ? boundary - 1 : boundary;
  }
  function moveParameterRow(owner, table, row, target, after) {
    if (activePage !== 'parameters' || modal || selectedTable !== owner.id
        || !catalog.tables.includes(owner) || !catalog.tables.includes(table)) return false;
    const before = itemPosition(table.rows, row), targetIndex = table.rows.indexOf(target);
    const index = rowDropIndex(before.index, targetIndex, after);
    if (index < 0 || index === before.index) return false;
    const nextRows = table.rows.slice();
    nextRows.splice(before.index, 1); nextRows.splice(index, 0, row);
    const trimmed = trimTrailingParameterRows(nextRows);
    if (owner !== table) {
      patchMatrix(owner, [{ target: table, field: 'rows', value: trimmed }]);
      return true;
    }
    if (trimmed !== nextRows) {
      setRowSelection(trimmed.includes(row) ? [row] : []);
      patchMatrix(table, [{ target: table, field: 'rows', value: trimmed }], true);
      return true;
    }
    const scroller = $('parameter-workspace').querySelector('.parameter-grid-scroll');
    table.rows.splice(before.index, 1); table.rows.splice(index, 0, row);
    recordParameterHistory({ kind: 'row-move', tableId: table.id, row, before, after: itemPosition(table.rows, row) });
    finishRowHistory(table, row, scroller ? scroller.scrollTop : 0);
    return true;
  }
  function mergeHistoryList(current, from, to) {
    // A skipped operation can leave rows that neither side of this patch knew.
    // Keep them in order immediately before their next surviving neighbour.
    const known = new Set(from), live = new Set(current), wanted = new Set(to);
    const gaps = new Map();
    let extra = [];
    for (const item of current) {
      if (wanted.has(item)) {
        if (extra.length) { gaps.set(item, extra); extra = []; }
      } else if (!known.has(item)) extra.push(item);
    }
    const result = [];
    for (const item of to) {
      if (known.has(item) && !live.has(item)) continue;
      if (gaps.has(item)) for (const row of gaps.get(item)) result.push(row);
      result.push(item);
    }
    return result.concat(extra);
  }
  function rebaseListHistoryPatch(patch, redo) {
    const from = redo ? 'before' : 'value', to = redo ? 'value' : 'before';
    const current = patch.target[patch.field];
    if (current === patch[from] || !current || !patch[from] || !patch[to]) return;
    if (patch.field === 'rows') {
      patch[to] = mergeHistoryList(current, patch[from], patch[to]);
    } else {
      // A partial reference stores a separate list of selected row IDs.
      const previous = new Map(patch[from].map(ref => [ref.tableId, ref]));
      const live = new Map(current.map(ref => [ref.tableId, ref]));
      patch[to] = patch[to].map(ref => {
        const beforeIds = previous.get(ref.tableId)?.rowIds, ids = live.get(ref.tableId)?.rowIds;
        return ids && beforeIds && ref.rowIds
          ? { ...ref, rowIds: mergeHistoryList(ids, beforeIds, ref.rowIds) } : ref;
      });
    }
    // The inverse must restore the actual list, not the stale history snapshot.
    patch[from] = current;
  }
  function refreshFocusedHistoryCell(tableId, change) {
    const input = document.activeElement;
    const row = change.row || change.target;
    if (tableId !== selectedTable || !activeMatrixView || !input?.matches('[data-parameter-field]')
        || change.field !== input.dataset.parameterField
        || (change.sourceTableId || tableId) !== (input.dataset.referenceSourceId || tableId)
        || row.id !== (input.dataset.referenceRowId || input.dataset.parameterRowId)) return false;

    // Replacing the grid discards focus and all measured multiline row heights.
    // Anchor the caret to the unchanged suffix, including an empty suffix at EOF.
    const tail = input.value.slice(input.selectionStart);
    const start = input.selectionStart;
    changed(false, true);
    input.value = String(row[change.field] ?? '');
    const caret = input.value.endsWith(tail) ? input.value.length - tail.length : Math.min(start, input.value.length);
    input.setSelectionRange(caret, caret);
    global.VWDParameterMatrixView.resizeTextareas([input]);
    if (change.field === 'val') input.dispatchEvent(new Event('vwd-refresh-formula'));
    activeMatrixView.refreshCell();
    return true;
  }
  function applyParameterHistory(redo) {
    if (activePage !== 'parameters' || modal || catalogLoadError) return false;
    if (activeCellEdit) {
      if (redo) return false;
      const previous = parameterUndoStack.at(-1);
      // A rejected edit creates no history. Never undo an earlier, unrelated
      // change, or recalculate the whole grid for a transient draft.
      commitParameterCell(true);
      if (parameterUndoStack.at(-1) === previous) return true;
    }
    const from = redo ? parameterRedoStack : parameterUndoStack, to = redo ? parameterUndoStack : parameterRedoStack;
    const entry = from[from.length - 1]; if (!entry) return false;
    if (entry.kind === 'tree-move') {
      const { item, listKey } = entry, list = catalog[listKey], index = list.indexOf(item);
      if (index < 0) return false;
      const position = redo ? entry.after : entry.before;
      item.parentId = position.parents.find((key) => !key || (catalog.directories.some((dir) => dir.id === key)
        && !folderAncestors(key).includes(item.id))) || '';
      list.splice(index, 1); insertAtPosition(list, item, position);
      from.pop(); to.push(entry);
      finishParameterTreeMove(item, listKey);
      return true;
    }
    if (entry.kind === 'matrix-patch') {
      const table = catalog.tables.find((item) => item.id === entry.tableId); if (!table) return false;
      const scroller = $('parameter-workspace').querySelector('.parameter-grid-scroll');
      const position = scroller ? [scroller.scrollLeft, scroller.scrollTop] : [0, 0];
      (redo ? entry.changes : entry.changes.slice().reverse()).forEach((patch) => {
        if (patch.field === 'rows' || patch.field === 'references') rebaseListHistoryPatch(patch, redo);
        if (redo ? patch.present : patch.beforePresent) patch.target[patch.field] = redo ? patch.value : patch.before;
        else delete patch.target[patch.field];
      });
      from.pop(); to.push(entry);
      if (entry.changes.length === 1 && refreshFocusedHistoryCell(table.id, entry.changes[0])) return true;
      selectedTable = table.id;
      changed(true, true);
      const next = $('parameter-workspace').querySelector('.parameter-grid-scroll');
      if (next) { next.scrollLeft = position[0]; next.scrollTop = position[1]; }
      return true;
    }
    if (entry.kind === 'cell-batch') {
      const additions = entry.additions || [];
      if (entry.changes.some((change) => !catalog.tables.some((table) => table.id === change.tableId && table.rows.includes(change.row)))) return false;
      if (additions.some((item) => {
        const table = catalog.tables.find((table) => table.id === item.tableId);
        return !table || table.rows.includes(item.row) === redo;
      })) return false;
      additions.forEach((item) => {
        const table = catalog.tables.find((table) => table.id === item.tableId);
        if (redo) table.rows.splice(Math.min(item.index, table.rows.length), 0, item.row);
        else table.rows.splice(table.rows.indexOf(item.row), 1);
      });
      entry.changes.forEach((change) => {
        if (redo || change.beforePresent) change.row[change.field] = redo ? change.after : change.before;
        else delete change.row[change.field];
      });
      from.pop(); to.push(entry);
      const items = entry.changes.concat(additions);
      const change = items.find((item) => item.tableId === selectedTable) || items[0];
      const table = catalog.tables.find((table) => table.id === change.tableId);
      const scroller = $('parameter-workspace').querySelector('.parameter-grid-scroll');
      finishRowHistory(table, table.rows.includes(change.row) ? change.row : null, scroller ? scroller.scrollTop : 0);
      return true;
    }
    if (entry.kind === 'table-add' || entry.kind === 'table-delete') {
      const insert = (entry.kind === 'table-add') === redo;
      if (insert) {
        if (catalog.tables.some((table) => table.id === entry.table.id)) return false;
        const next = catalog.tables.indexOf(entry.next), previous = catalog.tables.indexOf(entry.previous);
        const index = next >= 0 ? next : previous >= 0 ? previous + 1 : Math.min(entry.index, catalog.tables.length);
        // Keep the original table identity so links, presets and older row history still refer to it.
        entry.table.parentId = entry.parents.find((id) => !id || catalog.directories.some((dir) => dir.id === id)) || '';
        catalog.tables.splice(index, 0, entry.table);
      } else {
        const index = catalog.tables.indexOf(entry.table); if (index < 0) return false;
        captureTablePosition(entry);
        catalog.tables.splice(index, 1);
      }
      from.pop(); to.push(entry);
      finishTableHistory(insert ? entry.table : null, entry.table.parentId);
      return true;
    }
    const table = catalog.tables.find((item) => item.id === entry.tableId);
    if (!table) return false;
    const scroller = $('parameter-workspace').querySelector('.parameter-grid-scroll');
    if (entry.kind === 'row-edit') {
      if (!table.rows.includes(entry.row)) return false;
      const focused = document.activeElement;
      const editingCell = focused && focused.matches('[data-parameter-field]');
      const caret = editingCell ? focused.selectionStart : null;
      if (redo || entry.beforePresent) entry.row[entry.field] = redo ? entry.after : entry.before;
      else delete entry.row[entry.field];
      from.pop(); to.push(entry);
      if (refreshFocusedHistoryCell(table.id, entry)) return true;
      finishRowHistory(table, entry.row, scroller ? scroller.scrollTop : 0, true);
      if (editingCell) {
        const input = $('parameter-workspace').querySelector('tr.selected [data-parameter-field="' + entry.field + '"]');
        if (input) {
          input.focus({ preventScroll: true });
          const position = Math.min(caret == null ? input.value.length : caret, input.value.length);
          input.setSelectionRange(position, position);
          revealParameterControl(input);
        }
      }
      return true;
    }
    if (entry.kind === 'row-move') {
      const index = table.rows.indexOf(entry.row); if (index < 0) return false;
      table.rows.splice(index, 1);
      insertAtPosition(table.rows, entry.row, redo ? entry.after : entry.before);
      from.pop(); to.push(entry);
      finishRowHistory(table, entry.row, scroller ? scroller.scrollTop : 0);
      return true;
    }
    if (redo) {
      const index = table.rows.indexOf(entry.row);
      if (index < 0) return false;
      entry.index = index; entry.previous = table.rows[index - 1]; entry.next = table.rows[index + 1];
      table.rows.splice(index, 1);
    } else {
      insertAtPosition(table.rows, entry.row, entry);
    }
    from.pop(); to.push(entry);
    finishRowHistory(table, redo ? null : entry.row, scroller ? scroller.scrollTop : 0);
    return true;
  }
  function onClipboardEvent(event) {
    // Firefox may dispatch to the old text selection's container after focus
    // has moved between a parameter row and the directory.
    const focused = document.activeElement;
    const target = clipboardContext(focused) ? focused : (bridge.clipboardEventTarget?.(event) || event.target);
    const type = clipboardContext(target); if (!type) return;
    event.stopPropagation();
    if (isTextInput(target)) {
      if (event.type === 'copy') { parameterClipboard = null; clipboardRequest++; updateClipboardButtons(); }
      return;
    }
    event.preventDefault();
    if (event.type === 'copy') void copyParameters(type, event);
    else void pasteParameters(type, event);
  }
  function parameterNameCounts(rows) {
    const counts = new Map();
    rows.forEach((row) => { const name = String(row.name || ''); counts.set(name, (counts.get(name) || 0) + 1); });
    return counts;
  }
  function parameterRowNameError(row, counts) {
    const name = String(row.name || '');
    if (isEmptyParameterRow(row)) return '';
    if (!name || /[{}\s$]/.test(name)) return '变量名不能为空或包含空白、{}、$';
    return counts.get(name) > 1 ? '变量名 ' + name + ' 重复' : '';
  }
  function tomlText(value) {
    const text = String(value);
    // In Unicode mode a valid surrogate pair is one non-BMP character.
    if (/[\ud800-\udfff]/u.test(text)) throw new Error('文本包含无效的 Unicode 字符');
    return text;
  }
  function tomlString(value) { return JSON.stringify(tomlText(value)).replace(/\u007f/g, '\\u007f'); }
  function tomlComment(value) {
    return tomlText(value).replace(/\r\n?/g, '\n').split('\n').map((line) => '# ' + line.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g,
      (character) => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'))).join('\n');
  }
  function tomlValue(value) {
    if (value === 'true' || value === 'false') return value;
    if (/^(?:[+-]?\d+|0[xX][\da-fA-F]+|0[bB][01]+|0[oO][0-7]+)$/.test(value)) {
      const integer = BigInt(value);
      if (integer >= -9223372036854775808n && integer <= 9223372036854775807n) return integer.toString();
    } else if (numericPattern.test(value) && Number.isFinite(Number(value))) {
      // Normalize decimal syntax without rounding long numeric literals through Number.
      return value.replace(/^([+-]?)0+(?=\d)/, '$1').replace(/^([+-]?)\./, (_match, sign) => sign + '0.')
        .replace(/\.(?=[eE]|$)/, '.0');
    }
    return tomlString(value);
  }
  async function parameterTableToml(table, includeDescriptions, maxBytes) {
    const chunks = [], lines = [tomlComment('参数表：' + table.name), ''];
    const names = parameterNameCounts(table.rows), source = { parameterTables: [table.id] };
    const context = { stack: [], values: new Map(), tables: new Map([[table.id, table]]) };
    let count = 0, size = 0, bytes = 0, started = performance.now();
    function flushChunk() {
      const part = new Blob([lines.join('\n')]);
      bytes += part.size;
      if (bytes > maxBytes) throw new Error('展开后的 TOML 超过 128 MiB，请减少变量或取消导出说明');
      chunks.push(part);
      // Preserve the separator between the last entry and the next chunk.
      lines.length = 0;
      lines.push('');
      size = 0;
    }
    for (let index = 0; index < table.rows.length; index++) {
      const row = table.rows[index];
      if (isEmptyParameterRow(row)) continue;
      const from = lines.length;
      try {
        const name = String(row.name ?? '');
        const nameError = parameterRowNameError(row, names);
        if (!name || nameError) throw new Error(nameError || '变量名不能为空');
        const result = resolveParameterRow(table, row, source, context);
        if (result.error) throw new Error(result.error);
        if (includeDescriptions && result.description) lines.push(tomlComment(result.description));
        if (result.formula) lines.push(tomlComment('公式：' + result.rawVal));
        const key = /^[A-Za-z0-9_-]+$/.test(name) ? name : tomlString(name);
        lines.push(key + ' = ' + (result.symbolic ? tomlString(result.val) : tomlValue(result.val)), ''); count++;
      } catch (error) { throw new Error('第 ' + (index + 1) + ' 行：' + error.message); }
      for (let i = from; i < lines.length; i++) size += lines[i].length + 1;
      // A small catalog can expand into many MiB when formulas reuse long values.
      if (size >= 256 * 1024) flushChunk();
      if (performance.now() - started >= 8) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        started = performance.now();
      }
    }
    if (!chunks.length) return { content: lines.join('\n'), count };
    if (size) flushChunk();
    return { content: new Blob(chunks, { type: 'application/toml;charset=utf-8' }), count };
  }
  function tomlFilenameWithUnderscores(path) {
    const start = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1;
    return path.slice(0, start) + path.slice(start).replace(/ /g, '_');
  }
  function exportParameterTableToml(tableId, anchor) {
    if (modal) return;
    try {
      commitParameterCell();
      const table = effectiveTable(tableId);
      if (!table) throw new Error('参数表不存在或已被删除');
      let name = String(table.name || '参数表').trim().replace(/\.toml$/i, '')
        .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_');
      // Leave room for ".toml" on filesystems limiting each path component to 255 bytes.
      const chars = Array.from(name).slice(0, 100), encoder = new TextEncoder();
      while (encoder.encode(chars.join('')).length > 250) chars.pop();
      name = chars.join('').replace(/[. ]+$/g, '') || '参数表';
      if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = '_' + name;
      const filename = name + '.toml';
      const identity = libraryId, serviceMode = bridge.tomlExportService && bridge.tomlExportService();
      const canPick = typeof global.showSaveFilePicker === 'function';
      const overlay = element('div', 'modal-overlay parameter-modal');
      const dialog = element('form', 'modal-dialog parameter-export-dialog'); dialog.noValidate = true;
      dialog.setAttribute('role', 'dialog'); dialog.setAttribute('aria-modal', 'true'); dialog.setAttribute('aria-labelledby', 'parameter-export-title');
      let busy = false, closed = false, completed = false, confirmedPath = '';
      function close() {
        if (busy || closed) return;
        closed = true; closeParameterModal(overlay);
        if (anchor && anchor.isConnected) anchor.focus({ preventScroll: true });
      }
      const header = element('div', 'modal-header'), title = element('h2', '', '导出 TOML'); title.id = 'parameter-export-title';
      const dismiss = button('关闭', close, 'close'); header.append(title, dismiss); dialog.append(header);
      const body = element('div', 'modal-body');
      const label = element('label', 'parameter-count-label', serviceMode ? '保存路径' : '文件名');
      const path = element('input'); path.id = 'parameter-export-path'; path.value = tomlFilenameWithUnderscores(filename); label.htmlFor = path.id;
      path.autocomplete = 'off'; path.spellcheck = false;
      function exportPath(value) {
        let target = value.trim();
        if (serviceMode && /^(["']).*\1$/.test(target)) target = target.slice(1, -1).trim();
        if (!target || /[\\/]$/.test(target)) return '';
        return /\.toml$/i.test(target) ? target : target + '.toml';
      }
      const location = element('div', 'parameter-export-location'); location.append(path);
      const choose = button('选择保存路径', async () => {
        if (busy) return;
        setBusy(true); error.textContent = '';
        let picked = false;
        try {
          const initial = exportPath(path.value) || (replaceSpaces.checked ? tomlFilenameWithUnderscores(filename) : filename);
          const result = await bridge.tomlExportRequest({ action: 'pick', path: initial });
          if (!result.cancelled && result.path) {
            path.value = result.path; confirmedPath = result.exists ? result.path : '';
            overwrite.checked = false; overwriteLabel.hidden = true;
            path.removeAttribute('aria-invalid');
            picked = !result.manual;
          }
          if (result.manual) error.textContent = '文件窗口不可用，请直接输入保存路径';
        } catch (cause) { error.textContent = cause.message; }
        finally { setBusy(false); if (!closed) (picked ? save : path).focus({ preventScroll: true }); }
      }, 'external'); choose.hidden = !serviceMode; location.append(choose);
      const option = element('label', 'parameter-export-option');
      const descriptions = element('input'); descriptions.type = 'checkbox'; descriptions.id = 'parameter-export-descriptions';
      option.append(descriptions, element('span', '', '导出变量说明'));
      const filenameOption = element('label', 'parameter-export-option');
      const replaceSpaces = element('input'); replaceSpaces.type = 'checkbox'; replaceSpaces.checked = true;
      filenameOption.append(replaceSpaces, element('span', '', '自动替换文件名中的空格为下划线'));
      const error = element('p', 'parameter-count-error'); error.id = 'parameter-export-error'; error.setAttribute('role', 'alert');
      path.setAttribute('aria-describedby', error.id);
      const overwriteLabel = element('label', 'parameter-export-option'); overwriteLabel.hidden = true;
      const overwrite = element('input'); overwrite.type = 'checkbox'; overwriteLabel.append(overwrite, element('span', '', '覆盖已有文件'));
      function resetOverwrite() {
        overwrite.checked = false; overwriteLabel.hidden = true; error.textContent = ''; path.removeAttribute('aria-invalid');
      }
      path.addEventListener('input', () => { confirmedPath = ''; resetOverwrite(); });
      replaceSpaces.addEventListener('change', () => {
        const normalized = tomlFilenameWithUnderscores(filename);
        if (!confirmedPath && path.value === (replaceSpaces.checked ? filename : normalized)) {
          path.value = replaceSpaces.checked ? normalized : filename;
        }
        resetOverwrite();
      });
      body.append(label, location, option, filenameOption, overwriteLabel, error); dialog.append(body);
      if (!serviceMode && !canPick) body.append(element('p', 'parameter-export-note', '保存位置由浏览器下载设置决定。'));
      const footer = element('div', 'modal-footer'), cancel = button('取消', close), save = button('导出', () => {});
      save.type = 'submit'; save.classList.add('modal-btn-primary'); footer.append(cancel, save); dialog.append(footer);
      function setBusy(value) {
        busy = value; dialog.setAttribute('aria-busy', String(value));
        [path, descriptions, replaceSpaces, overwrite, choose, cancel, dismiss, save].forEach((control) => { control.disabled = value; });
        save.textContent = value ? '正在导出...' : '导出';
      }
      function showExportResult(savedPath, count) {
        completed = true;
        const downloaded = !serviceMode && !canPick;
        title.textContent = downloaded ? 'TOML 下载已开始' : 'TOML 导出完成';
        const resultLabel = element('label', 'parameter-count-label', serviceMode ? '实际保存路径' : '文件名');
        const resultPath = element('textarea');
        resultPath.id = 'parameter-export-result'; resultPath.rows = 3;
        resultPath.readOnly = true; resultPath.spellcheck = false; resultPath.value = savedPath;
        resultLabel.htmlFor = resultPath.id;
        const feedback = element('p', 'parameter-export-note', '已导出 ' + count + ' 个变量' +
          (serviceMode ? '' : downloaded ? '。保存位置请查看浏览器下载记录。' : '。浏览器未提供完整路径。'));
        feedback.setAttribute('role', 'status');
        const copy = button(serviceMode ? '复制保存路径' : '复制文件名', async () => {
          try { await global.navigator.clipboard.writeText(savedPath); }
          catch (_) {
            if (closed) return;
            resultPath.focus(); resultPath.select();
            if (!document.execCommand('copy')) { feedback.textContent = '无法访问剪贴板，请手动复制已选中的内容。'; return; }
          }
          feedback.textContent = serviceMode ? '已复制保存路径' : '已复制文件名';
        }, 'copy');
        const resultLocation = element('div', 'parameter-export-location');
        resultLocation.append(resultPath, copy);
        body.replaceChildren(resultLabel, resultLocation, feedback);
        body.scrollTop = 0;
        const done = button('完成', close); done.classList.add('modal-btn-primary');
        footer.replaceChildren(done);
        done.focus({ preventScroll: true });
        status((downloaded ? '正在下载 ' : '已导出 ') + savedPath);
      }
      dialog.addEventListener('submit', async (event) => {
        event.preventDefault(); if (busy || closed || completed || event.isComposing) return;
        error.textContent = ''; path.removeAttribute('aria-invalid');
        const target = exportPath(path.value);
        if (!target) { error.textContent = '请输入保存路径或文件名'; path.setAttribute('aria-invalid', 'true'); path.focus(); return; }
        if (!serviceMode && /[<>:"/\\|?*\u0000-\u001f\u007f]/.test(target)) {
          error.textContent = '请输入文件名，保存目录将在浏览器保存窗口中选择'; path.setAttribute('aria-invalid', 'true'); path.focus(); return;
        }
        path.value = target;
        setBusy(true);
        try {
          commitParameterCell();
          // Remote updates normally wait until the dialog closes. Resolve them before exporting.
          if (pendingCatalog && saving) await saving;
          if (identity !== libraryId) throw new Error('波形库已切换，请关闭后重新导出');
          if (pendingCatalog) rebasePendingCatalog();
          const current = effectiveTable(tableId);
          if (!current) throw new Error('目标参数表已变化，请关闭后重新导出');
          const revision = generation;
          const result = await parameterTableToml(current, descriptions.checked, serviceMode ? 128 * 1024 * 1024 : Infinity);
          if (identity !== libraryId || revision !== generation || pendingCatalog || closed) {
            throw new Error('参数表已更新，请重新导出');
          }
          const output = replaceSpaces.checked ? tomlFilenameWithUnderscores(target) : target;
          let savedPath = output;
          if (serviceMode) {
            const response = await bridge.tomlExportRequest({ action: 'save', path: output, content: result.content,
              replaceSpaces: replaceSpaces.checked, overwrite: overwrite.checked || confirmedPath === output });
            if (response.requiresOverwrite) {
              error.textContent = '目标文件已存在：' + response.path;
              overwriteLabel.hidden = false; return;
            }
            if (!response.path) throw new Error('服务未返回保存路径，请重启 BAT / SH 后重试');
            savedPath = response.path;
          } else {
            const blob = result.content instanceof Blob ? result.content : new Blob([result.content], { type: 'application/toml;charset=utf-8' });
            if (canPick) {
              const handle = await global.showSaveFilePicker({ id: 'vwd-parameter-toml', suggestedName: output,
                types: [{ description: 'TOML 参数表', accept: { 'application/toml': ['.toml'] } }] });
              const writable = await handle.createWritable();
              try { await writable.write(blob); await writable.close(); }
              catch (cause) { try { await writable.abort(); } catch (_) {} throw cause; }
              savedPath = handle.name;
            } else bridge.download(blob, output);
          }
          setBusy(false);
          showExportResult(savedPath, result.count);
        } catch (cause) {
          if (cause.name !== 'AbortError') error.textContent = '导出 TOML 失败：' + cause.message;
        } finally {
          setBusy(false);
          if (!completed && !closed) {
            (overwriteLabel.hidden ? path : overwrite).focus({ preventScroll: true });
            if (error.textContent) error.scrollIntoView({ block: 'nearest' });
          }
        }
      });
      let startedOutside = false;
      overlay.addEventListener('pointerdown', (event) => { startedOutside = event.target === overlay; });
      overlay.addEventListener('click', (event) => { if (startedOutside && event.target === overlay) close(); });
      overlay.addEventListener('keydown', (event) => {
        event.stopPropagation();
        if (event.key === 'Escape') { event.preventDefault(); close(); }
        if (event.key === 'Enter' && event.isComposing) event.preventDefault();
        if (event.key === 'Tab') {
          const controls = Array.from(dialog.querySelectorAll('button:not(:disabled),input:not(:disabled),textarea:not(:disabled)')).filter((node) => !node.closest('[hidden]'));
          if (!controls.length) { event.preventDefault(); return; }
          if (event.shiftKey && document.activeElement === controls[0]) { event.preventDefault(); controls[controls.length - 1].focus(); }
          else if (!event.shiftKey && document.activeElement === controls[controls.length - 1]) { event.preventDefault(); controls[0].focus(); }
        }
      });
      clipboardRequest++; modal = overlay; overlay.append(dialog); document.body.append(overlay); path.focus(); path.select();
    } catch (error) { status('导出 TOML 失败：' + error.message, true); }
  }
  function validate(value) {
    matrix.normalize(value.tables);
    const ids = new Set();
    ['directories', 'tables', 'presets'].forEach((key) => value[key].forEach((item) => {
      if (ids.has(item.id)) throw new Error('重复的参数目录标识');
      ids.add(item.id);
      if (!String(item.name || '').trim()) throw new Error('名称不能为空');
    }));
    value.tables.forEach((table) => {
      const names = parameterNameCounts(table.rows);
      table.rows.forEach((row, index) => {
        const error = parameterRowNameError(row, names);
        if (error) throw new Error(table.name + ' 第 ' + (index + 1) + ' 行：' + error);
      });
    });
    matrix.validate(value.tables);
  }
  function invalidate() {
    generation++; cache = new WeakMap(); calculationCache = new WeakMap();
    parameterContexts.clear(); parameterNameIndexes = new WeakMap();
    if (bridge) bridge.changed();
  }
  function changed(render, applyingHistory) {
    if (!applyingHistory) parameterRedoStack = [];
    dirty++; failure = ''; invalidate();
    if (render) { renderTree(); renderTable(); }
    notifyParameterHistory();
    status('正在保存参数目录...');
    clearTimeout(timer); timer = setTimeout(() => { void flush(false).catch(() => {}); }, 220);
  }
  // The service can reorder JSON keys. Property order is irrelevant, row order is not.
  function sameParameterValue(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => matrix.own(b, key) && sameParameterValue(a[key], b[key]));
  }
  // Only send fields when the complete catalog shape still matches the saved
  // revision. Moves, insertions, removals and updates to metadata use a full save.
  function parameterRowEdits(base, next) {
    if (!base || base.revision !== next.revision || base.tables.length !== next.tables.length
        || !sameParameterValue({ ...base, tables: null }, { ...next, tables: null })) return null;
    // Check all table shapes before walking the rows: an override may have
    // been appended in a small table after a very large, unchanged source.
    for (let table = 0; table < next.tables.length; table++) {
      const prev = base.tables[table], current = next.tables[table];
      if (prev.rows.length !== current.rows.length
          || !sameParameterValue({ ...prev, rows: null }, { ...current, rows: null })) return null;
    }
    const edits = [];
    for (let table = 0; table < next.tables.length; table++) {
      const prev = base.tables[table], current = next.tables[table];
      for (let row = 0; row < current.rows.length; row++) {
        const before = prev.rows[row], after = current.rows[row];
        if (sameParameterValue(before, after)) continue;
        if (before.id !== after.id || edits.length >= 512) return null;
        const fields = {};
        for (const key of parameterFields) {
          if (before[key] !== after[key] && after[key] !== undefined) fields[key] = after[key];
        }
        if (!sameParameterValue({ ...before, ...fields }, after)) return null;
        edits.push({ table, tableId: current.id, row, rowId: after.id, fields });
      }
    }
    return edits.length ? edits : null;
  }
  function saveParameterSnapshot(value) {
    validate(value);
    const edits = bridge.supportsRowEdits && parameterRowEdits(syncedCatalog, value);
    return bridge.save(value, value.revision, edits);
  }
  function mergeParameterFields(base, local, remote, tableName) {
    const merged = { ...remote };
    for (const field of parameterFields) {
      if (local[field] === base[field]) continue;
      if (remote[field] !== base[field] && remote[field] !== local[field]) {
        const label = { name: '变量名', val: '变量值', description: '变量说明' }[field];
        throw new Error('参数表“' + tableName + '”中“' + base.name + '”的' + label + '已在其他窗口修改，当前输入未覆盖对方的修改。');
      }
      if (matrix.own(local, field)) merged[field] = local[field];
      else delete merged[field];
    }
    return merged;
  }
  function matchingRowStructure(base, other) {
    if (base.length !== other.length) return false;
    return base.every((row, i) => {
      const b = other[i];
      return row.id === b.id && Object.keys(row).concat(Object.keys(b))
        .every((key) => parameterFields.includes(key) || sameParameterValue(row[key], b[key]));
    });
  }
  function rebasePendingCatalog() {
    if (!pendingCatalog || pendingCatalog.libraryId !== libraryId || Number(pendingCatalog.catalog.revision) <= catalog.revision) { pendingCatalog = null; return false; }
    const incoming = normalize(pendingCatalog.catalog), baseline = syncedCatalog;
    if (!baseline) return false;
    const next = {}, mergedTables = new Map(), remoteFields = new Map();
    for (const field of ['tables', 'directories', 'presets']) {
      const before = new Map(baseline[field].map((item) => [item.id, item]));
      const local = new Map(catalog[field].map((item) => [item.id, item]));
      const remote = new Map(incoming[field].map((item) => [item.id, item]));
      next[field] = [];
      const localOrderUnchanged = JSON.stringify([...local.keys()]) === JSON.stringify([...before.keys()]);
      const order = localOrderUnchanged ? [...remote.keys(), ...local.keys()] : [...local.keys(), ...remote.keys()];
      for (const key of new Set(order)) {
        const b = before.get(key), l = local.get(key), r = remote.get(key);
        let chosen = l;
        if (!sameParameterValue(r, b) && !sameParameterValue(l, r)) {
          if (field === 'tables' && b && l && r && [l, r].every((table) =>
            sameParameterValue({ ...b, rows: null }, { ...table, rows: null }) && matchingRowStructure(b.rows, table.rows))) {
            const rows = l.rows.map((row, index) => {
              const current = r.rows[index], base = b.rows[index];
              const changed = parameterFields.filter((name) => current[name] !== base[name]);
              if (changed.length) remoteFields.set(row, changed);
              return mergeParameterFields(base, row, current, l.name);
            });
            chosen = { ...l, rows };
            mergedTables.set(chosen, l);
          } else if (sameParameterValue(l, b)) chosen = r;
          else throw new Error('参数表在其他窗口也被修改，请保留当前输入后重新打开：' + (l?.name || r?.name || key));
        }
        if (chosen) next[field].push(chosen);
      }
    }
    validate(next);
    // Keep live row identities for undo, but never let undo restore a peer's old value.
    next.tables = next.tables.map((table) => {
      const live = mergedTables.get(table);
      if (!live) return table;
      live.rows.forEach((row, index) => {
        for (const field of remoteFields.get(row) || []) {
          if (matrix.own(table.rows[index], field)) row[field] = table.rows[index][field];
          else delete row[field];
        }
      });
      return live;
    });
    const replaced = new Set(catalog.tables.filter((table) => next.tables.find((item) => item.id === table.id) !== table).map((table) => table.id));
    const touched = (change) => remoteFields.get(change.row || change.target)?.includes(change.field);
    function changesRemoteRows(change) {
      if (change.field !== 'rows' || !remoteFields.size) return false;
      const before = new Set(change.before), after = new Set(change.value);
      for (const row of remoteFields.keys()) {
        // Undoing an addition and redoing a deletion can both remove a peer's edit.
        if (before.has(row) !== after.has(row)) return true;
      }
      return false;
    }
    const unaffected = (entry) => (entry.kind !== 'tree-move' || next[entry.listKey].includes(entry.item))
      && !replaced.has(entry.tableId || entry.table?.id)
      && !touched(entry) && !entry.table?.rows.some((row) => remoteFields.has(row))
      && !(entry.additions || []).some((item) => replaced.has(item.tableId) || remoteFields.has(item.row))
      && !(entry.changes || []).some((change) => replaced.has(change.tableId || change.sourceTableId) || touched(change)
        || changesRemoteRows(change));
    parameterUndoStack = parameterUndoStack.filter(unaffected); parameterRedoStack = parameterRedoStack.filter(unaffected);
    const workspace = $('parameter-workspace');
    const scroll = workspace?.querySelector('.parameter-grid-scroll');
    const focus = captureParameterFocus(document.activeElement);
    const position = scroll && [scroll.scrollLeft, scroll.scrollTop];
    // Field-only merges keep the row objects alive. Preserve their measured
    // heights, selections and native input focus instead of replacing the grid.
    const reuseGrid = activeMatrixView && scroll && !replaced.size && next.tables.length === catalog.tables.length;
    const anchor = !reuseGrid && parameterScrollAnchor(scroll);
    Object.assign(catalog, next, { revision: incoming.revision });
    syncedCatalog = catalogSnapshot(incoming); pendingCatalog = null;
    invalidate(); renderTree();
    if (reuseGrid) {
      if (remoteFields.size) activeMatrixView.refreshCell(remoteFields);
      notifyParameterHistory();
      return true;
    }
    renderTable();
    const nextScroll = workspace?.querySelector('.parameter-grid-scroll');
    if (nextScroll && position) { nextScroll.scrollLeft = position[0]; nextScroll.scrollTop = position[1]; }
    restoreParameterFocus(nextScroll, focus);
    restoreParameterAnchor(nextScroll, anchor);
    return true;
  }
  function closeParameterModal(overlay) {
    overlay.remove();
    modal = null;
    queueMicrotask(applyPendingCatalog);
  }
  function applyPendingCatalog() {
    if (!pendingCatalog || modal || activeCellEdit || saving) return;
    if (catalogLoadError) { const incoming = pendingCatalog; pendingCatalog = null; setCatalog(incoming.catalog, incoming.libraryId); return; }
    if (dirty !== savedGeneration) { void flush(false).catch(() => {}); return; }
    try { rebasePendingCatalog(); }
    catch (error) { status(error.message, true); return; }
  }
  function acceptParameterSave(saved, at) {
    catalog.revision = saved.revision; savedGeneration = at; failure = '';
    syncedCatalog = catalogSnapshot(saved);
    if (channel) channel.postMessage({ libraryId, catalog: saved });
    // Some file:// tabs share IndexedDB and storage events, but not BroadcastChannel.
    if (global.location.protocol === 'file:') {
      try {
        global.localStorage.setItem(revisionKey(), String(saved.revision));
      } catch (_) { /* A blocked notification must not undo a successful save. */ }
    }
  }
  function revisionKey() { return 'vwd-parameter-revision:' + global.location.pathname + ':' + libraryId; }

  async function syncParameterCatalog(identity, revision) {
    if (!identity || identity !== libraryId || bridge.identity() !== identity) return;
    if (revision && (revision <= catalog.revision || revision <= pendingCatalog?.catalog.revision)) return;
    try {
      const value = await bridge.load();
      if (queueParameterUpdate(identity, value)) applyPendingCatalog();
    } catch (error) {
      if (identity === libraryId) status(error?.message || '参数目录同步失败', true);
    }
  }
  function queueParameterUpdate(identity, value) {
    if (identity !== libraryId || !value || !(Number(value.revision) > catalog.revision)) return false;
    if (!pendingCatalog || Number(value.revision) > Number(pendingCatalog.catalog.revision)) pendingCatalog = { libraryId, catalog: value };
    return true;
  }
  async function flush(includeDraft = true, retry = true) {
    if (catalogLoadError) return;
    if (includeDraft) commitParameterCell();
    clearTimeout(timer);
    if (saving) { await saving; if (dirty !== savedGeneration) return flush(false); return; }
    if (pendingCatalog && !modal && !activeCellEdit) {
      try { rebasePendingCatalog(); }
      catch (error) { failure = error.message; status(failure, true); throw error; }
    }
    else if (pendingCatalog && activeCellEdit) return;
    if (dirty === savedGeneration) return;
    const at = dirty, identity = libraryId;
    const value = catalogSnapshot(catalog);
    saving = (async () => {
      const saved = await saveParameterSnapshot(value);
      if (identity !== libraryId) throw new Error('保存期间波形库已切换');
      acceptParameterSave(saved, at);
      status('已保存到工作库');
    })().catch((error) => {
      failure = error.message; status(failure, true); throw error;
    }).finally(() => { saving = null; });
    try { await saving; }
    catch (error) {
      if (queueParameterUpdate(identity, error.parameters) && retry && !modal && !activeCellEdit) return flush(false, false);
      throw error;
    }
    if (dirty !== savedGeneration) return flush(false);
    applyPendingCatalog();
  }
  function setCatalog(value, identity, options) {
    if (comparisonCommit && identity === libraryId) return;
    if (identity === libraryId && (pendingParameterChanges() || Number(value && value.revision) < catalog.revision)) return;
    if (options?.skipUnchanged && identity === libraryId && !pendingCatalog && !catalogLoadError
        && sameParameterValue(catalog, value)) return;
    if (identity !== libraryId) { referenceDocuments.clear(); clearReferenceHighlight(); }
    let next; catalogLoadError = ''; rejectedCatalog = null; catalogWarnings = [];
    try { next = normalize(value, catalogWarnings); matrix.validate(next.tables); }
    catch (error) {
      catalogLoadError = error.message; rejectedCatalog = clone(value || empty()); next = empty();
      next.revision = Number(value && value.revision) || 0;
    }
    const sameContent = identity === libraryId && (parameterUndoStack.length || parameterRedoStack.length)
      && ['directories', 'tables', 'presets'].every((key) => sameParameterValue(catalog[key], next[key]));
    if (sameContent) catalog.revision = next.revision;
    else { catalog = next; parameterUndoStack = []; parameterRedoStack = []; }
    libraryId = identity || '';
    syncedCatalog = catalogSnapshot(next); pendingCatalog = null;
    dirty = savedGeneration = 0; failure = '';
    if (catalogLoadError) { parameterUndoStack = []; parameterRedoStack = []; }
    if (!catalog.tables.some((table) => table.id === selectedTable)) selectedTable = '';
    if (!catalog.directories.some((dir) => dir.id === selectedFolder)) selectedFolder = '';
    // A restored JSON document can be unchanged while its parameter values differ.
    // Invalidate the host's rendered-wave caches as well as the resolver cache.
    invalidate();
    renderTree(); renderTable(); notifyParameterHistory();
    return { ok: !catalogLoadError, error: catalogLoadError, repairedRows: catalogWarnings.length };
  }
  async function refresh() {
    if (!bridge || !bridge.identity()) throw new Error('波形库仍在加载，请稍后再试');
    await flush();
    const identity = bridge.identity();
    const loadGeneration = dirty;
    const value = await bridge.load();
    if (identity !== bridge.identity() || dirty !== loadGeneration) return;
    setCatalog(value, identity);
    if (catalogLoadError) throw new Error('参数表暂不可用：' + catalogLoadError + '；原始数据已保留');
  }
  function namePrompt(label, initial) { const answer = global.prompt(label, initial || ''); return answer == null ? null : answer.trim(); }
  function addDirectory(parentId) {
    if (catalogLoadError) return;
    const name = namePrompt('新标题名称'); if (!name) return;
    const dir = { id: id(), name, parentId: parentId || '' };
    catalog.directories.push(dir); expanded.add(dir.parentId); selectedFolder = dir.id; expanded.add(dir.id); changed(true);
  }
  function addTable() {
    if (catalogLoadError) return;
    const name = namePrompt('参数表名称'); if (!name) return;
    const table = { id: id(), name, parentId: selectedFolder, rows: [] };
    insertTable(table);
    const input = $('parameter-workspace').querySelector('tbody input'); if (input) input.focus();
  }
  function rename(item) {
    const name = namePrompt('修改名称', item.name); if (!name || name === item.name) return;
    item.name = name; changed(true);
  }
  function removeDirectory(dir) {
    if (!global.confirm('删除标题“' + dir.name + '”？其中的标题和参数表将移到上一级。')) return;
    catalog.directories.filter((item) => item.parentId === dir.id).forEach((item) => { item.parentId = dir.parentId || ''; });
    catalog.tables.filter((item) => item.parentId === dir.id).forEach((item) => { item.parentId = dir.parentId || ''; });
    catalog.directories = catalog.directories.filter((item) => item !== dir);
    selectedFolder = dir.parentId || ''; changed(true);
  }
  function folderPath(idValue) {
    const names = [], seen = new Set();
    while (idValue && !seen.has(idValue)) {
      seen.add(idValue); const dir = catalog.directories.find((item) => item.id === idValue);
      if (!dir) break; names.unshift(dir.name); idValue = dir.parentId;
    }
    return names.join(' / ');
  }
  function finishParameterTreeMove(item, listKey) {
    folderAncestors(item.parentId).forEach((key) => expanded.add(key));
    const current = catalog.tables.find((table) => table.id === selectedTable);
    if (current) selectedFolder = current.parentId || '';
    changed(false, true); renderTree();
    if (!current) renderTable();
    focusTreeItem(listKey === 'tables' ? 'tableId' : 'folderId', item.id);
  }
  function moveParameterTreeItem(item, listKey, target, position, parentId) {
    commitParameterCell();
    const list = catalog[listKey], before = { ...itemPosition(list, item), parents: folderAncestors(item.parentId) };
    const index = position === 'inside' ? list.length - 1 : rowDropIndex(before.index, list.indexOf(target), position === 'after');
    if (before.index < 0 || index < 0) return;
    if ((item.parentId || '') === parentId && (index === before.index || position === 'inside')) return;
    list.splice(before.index, 1); list.splice(index, 0, item); item.parentId = parentId;
    const after = { ...itemPosition(list, item), parents: folderAncestors(parentId) };
    recordParameterHistory({ kind: 'tree-move', item, listKey, before, after });
    finishParameterTreeMove(item, listKey);
  }
  function renderTree() {
    if (standaloneTableId) return;
    const tree = $('parameter-tree'); if (!tree) return;
    tree.replaceChildren();
    if ($('parameter-add-table')) $('parameter-add-table').disabled = !!catalogLoadError;
    if ($('parameter-toggle-all')) $('parameter-toggle-all').disabled = !!catalogLoadError;
    if (catalogLoadError) { tree.append(element('p', 'parameter-status error', '参数表载入失败，原始数据已保留')); return; }
    let drag = null, hint = null;
    const identity = libraryId;
    function showDrop(node, position) {
      if (hint?.node === node && hint.position === position) return;
      if (hint) hint.node.classList.remove('parameter-tree-drop-' + hint.position);
      hint = node ? { node, position } : null;
      if (hint) node.classList.add('parameter-tree-drop-' + position);
    }
    function finishDrag() {
      if (drag) drag.node.classList.remove('parameter-tree-dragging');
      drag = null; showDrop(null);
    }
    function bindTreeDrag(node, label, item, listKey) {
      if (item) {
        label.draggable = true;
        label.title = listKey === 'directories' ? '拖到标题上缘或下缘排序，拖到中间移入' : '拖动排序，或移入标题';
        label.addEventListener('dragstart', (event) => {
          if (!event.dataTransfer || activePage !== 'parameters' || modal || identity !== libraryId) { event.preventDefault(); return; }
          finishDrag(); drag = { node, item, listKey };
          node.classList.add('parameter-tree-dragging');
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('application/x-vwd-parameter', item.id);
        });
        label.addEventListener('dragend', finishDrag);
      }
      function targetAt(event) {
        if (!drag || identity !== libraryId || modal || activePage !== 'parameters'
            || !drag.node.isConnected || drag.item === item) return null;
        const folder = listKey === 'directories';
        if (!folder && drag.listKey !== listKey) return null;
        const { top, height } = node.getBoundingClientRect(), offset = (event.clientY - top) / height;
        const position = !item || (folder && (drag.listKey !== listKey || (offset >= .25 && offset <= .75)))
          ? 'inside' : offset < .5 ? 'before' : 'after';
        const parentId = position === 'inside' ? item?.id || '' : item.parentId || '';
        if (drag.listKey === 'directories' && folderAncestors(parentId).includes(drag.item.id)) return null;
        return { position, parentId };
      }
      node.addEventListener('dragover', (event) => {
        const target = targetAt(event);
        if (!target) { showDrop(null); return; }
        event.preventDefault(); event.dataTransfer.dropEffect = 'move'; showDrop(node, target.position);
      });
      node.addEventListener('dragleave', (event) => {
        if (hint?.node === node && !node.contains(event.relatedTarget)) showDrop(null);
      });
      node.addEventListener('drop', (event) => {
        const target = targetAt(event); if (!target) return;
        event.preventDefault(); event.stopPropagation();
        const source = drag; finishDrag();
        moveParameterTreeItem(source.item, source.listKey, item, target.position, target.parentId);
      });
    }
    function directory(parentId, depth, number, seen) {
      if (seen.has(parentId)) return;
      const nextSeen = new Set(seen); nextSeen.add(parentId);
      const dir = catalog.directories.find((item) => item.id === parentId);
      const line = element('div', 'parameter-tree-row'); line.style.setProperty('--depth', depth);
      const choose = button((dir ? number + ' ' + dir.name : '参数表'), () => {
        selectedFolder = parentId; selectedTable = '';
        if (expanded.has(parentId)) expanded.delete(parentId); else expanded.add(parentId);
        renderTree(); renderTable(); focusTreeItem('folderId', parentId);
      });
      choose.dataset.folderId = parentId;
      choose.className = 'parameter-tree-label'; choose.classList.toggle('active', !selectedTable && selectedFolder === parentId);
      const chevron = element('span', 'parameter-tree-chevron', expanded.has(parentId) ? '−' : '+');
      choose.prepend(chevron); choose.setAttribute('aria-expanded', String(expanded.has(parentId))); line.append(choose);
      line.append(button('新增子标题', () => addDirectory(parentId), 'plus'));
      if (dir) { line.append(button('修改标题名称', () => rename(dir), 'edit'), button('删除标题', () => removeDirectory(dir), 'trash')); }
      bindTreeDrag(line, choose, dir, 'directories'); tree.append(line);
      if (!expanded.has(parentId)) return;
      catalog.directories.filter((item) => (item.parentId || '') === parentId).forEach((item, index) => directory(item.id, depth + 1, number + (index + 1) + '.', nextSeen));
      catalog.tables.filter((item) => (item.parentId || '') === parentId).forEach((table) => {
        const row = element('div', 'parameter-tree-row'); row.style.setProperty('--depth', depth + 1);
        row.dataset.tableId = table.id;
        const pick = button(table.name, () => { selectedTable = table.id; selectedFolder = parentId; renderTree(); renderTable(); focusTreeItem('tableId', table.id); });
        pick.dataset.tableId = table.id;
        pick.className = 'parameter-tree-label'; pick.classList.toggle('active', selectedTable === table.id);
        bindTreeDrag(row, pick, table, 'tables');
        row.append(pick, element('span', 'parameter-count', table.rows.filter((item) => item.name).length)); tree.append(row);
      });
    }
    directory('', 0, '', new Set());
  }
  function renderTable() {
    const workspace = $('parameter-workspace'); if (!workspace) return;
    referenceScan++; referenceRefresh = null;
    commitParameterCell();
    if (matrixDispose) { matrixDispose(); matrixDispose = null; activeMatrixView = null; }
    if (standaloneTableId) selectedTable = (matrix.owner(catalog.tables, standaloneTableId) || {}).id || standaloneTableId;
    const table = catalog.tables.find((item) => item.id === selectedTable);
    if (standaloneTableId) document.title = (effectiveTable(standaloneTableId) || table || { name: '参数表' }).name + ' - VisualWaveDrom';
    if (tableViewId !== (table && table.id || '')) {
      tableViewId = table && table.id || ''; setRowSelection([]);
      rowFilters.name = ''; rowFilters.val = '';
    }
    const surviving = table ? table.rows.filter((row) => selectedRows.has(row)) : [];
    if (surviving.length !== selectedRows.size) setRowSelection(surviving);
    const ref = selectedReference(table);
    if (ref && (table.references || []).some((entry) => entry.tableId === ref.path[0])) {
      ref.rows = new Set(ref.source.rows.filter((row) => ref.rows.has(row)));
    } else referenceSelection = null;
    workspace.replaceChildren();
    if (catalogLoadError) {
      workspace.append(element('h2', 'parameter-workspace-header', '参数表暂不可用'),
        element('p', 'parameter-status error', catalogLoadError + '；已禁止覆盖参数表，原始数据保持不变，波形图仍可查看。'));
      return;
    }
    const toolbar = element('header', 'parameter-workspace-header');
    let deleteRowButton;
    const heading = element('h2');
    if (table) {
      const name = button(table.name, () => {
        rename(table);
        workspace.querySelector('.parameter-table-name').focus({ preventScroll: true });
      });
      name.className = 'parameter-table-name'; name.title = '点击修改参数表名称';
      name.setAttribute('aria-label', '修改参数表名称：' + table.name);
      heading.append(name);
    } else heading.textContent = folderPath(selectedFolder) || '参数目录';
    toolbar.append(heading);
    if (table) {
      deleteRowButton = button('删除选中行', deleteSelectedRow, 'trash');
      deleteRowButton.disabled = selectedRows.size !== 1; toolbar.append(deleteRowButton);
      const rowActions = element('div', 'parameter-row-actions');
      rowActions.append(clipboardButton('row', 'copy', '复制行'), clipboardButton('row', 'paste', '粘贴行')); toolbar.append(rowActions);
      toolbar.append(button('删除参数表', () => {
        if (!global.confirm('删除参数表“' + table.name + '”？已链接的波形会保留引用，并提示参数表缺失。')) return;
        deleteTable(table);
      }, 'trash'));
      const compare = button('比较参数表', () => openComparison(table.id, compare));
      compare.classList.add('parameter-compare-open'); toolbar.append(compare);
      const exportToml = button('导出 TOML', (event) => exportParameterTableToml(table.id, event.currentTarget));
      exportToml.classList.add('parameter-export-toml');
      exportToml.insertAdjacentHTML('afterbegin', '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="lucide" aria-hidden="true">' + paths.download + '</svg>');
      exportToml.disabled = standaloneLoading || !!standaloneError; toolbar.append(exportToml);
    } else if (!standaloneTableId) toolbar.append(button('新增参数表', addTable));
    if (table && !standaloneTableId) {
      const open = button('单独打开', async () => {
        open.disabled = true;
        try { await bridge.openTable(table.id); }
        catch (error) { status(error.message, true); }
        finally { open.disabled = false; }
      });
      open.classList.add('parameter-open-single');
      open.insertAdjacentHTML('afterbegin', '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="lucide" aria-hidden="true">' + paths.external + '</svg>');
      toolbar.append(open);
    }
    if (table || !standaloneTableId) {
      const undo = button('撤销', () => applyParameterHistory(false), 'undo'); undo.id = 'parameter-single-undo';
      const redo = button('重做', () => applyParameterHistory(true), 'redo'); redo.id = 'parameter-single-redo';
      // Blur would commit or reject the draft before click sees it.
      for (const control of [undo, redo]) {
        control.addEventListener('mousedown', (event) => {
          if (event.button === 0 && document.activeElement?.matches('[data-parameter-field]')) event.preventDefault();
        });
      }
      toolbar.append(undo, redo);
    }
    const saveLibrary = button('保存波形库', async () => {
      saveLibrary.disabled = true;
      try {
        await flush();
        if (await bridge.saveLibrary()) status('已保存波形库');
        else status('波形库保存失败，请重试', true);
      }
      catch (error) { status(error.message, true); }
      finally { saveLibrary.disabled = false; }
    });
    saveLibrary.classList.add('parameter-library-save'); toolbar.append(saveLibrary);
    saveLibrary.disabled = standaloneLoading || !!standaloneError;
    workspace.append(toolbar);
    notifyParameterHistory();
    updateClipboardButtons();
    const state = element('div', 'parameter-status'); state.id = 'parameter-status'; state.setAttribute('role', 'status');
    state.textContent = failure || (dirty !== savedGeneration ? '正在保存参数目录...' : ''); workspace.append(state);
    if (!table) {
      workspace.append(element('p', 'parameter-empty', standaloneTableId
        ? (standaloneLoading ? '正在加载参数表...' : standaloneError || '此参数表不存在或已被删除') : '未选中参数表'));
      return;
    }
    const scroller = element('div', 'parameter-grid-scroll'); const grid = element('table', 'parameter-grid');
    const head = element('thead'); const tr = element('tr');
    const filterInputs = {}, filterCount = element('span', 'parameter-filter-count');
    let matrixView = null;
    const clearFilters = button('清除筛选', () => {
      ['name', 'val'].forEach((field) => { rowFilters[field] = ''; filterInputs[field].value = ''; });
      if (matrixView) matrixView.clearFilters();
      applyFilters(); filterInputs.name.focus();
    }, 'close');
    ['name', 'val', 'description'].forEach((field) => {
      const label = { name: '变量名 name', val: '变量值 val', description: '变量说明 description' }[field];
      const th = element('th'); th.scope = 'col'; th.append(element('span', 'parameter-column-label', label));
      if (field !== 'description') {
        const input = element('input', 'parameter-column-filter');
        input.dataset.filter = field;
        input.type = 'search'; input.value = rowFilters[field]; input.spellcheck = false;
        input.placeholder = field === 'name' ? '筛选变量名' : '筛选变量值'; input.setAttribute('aria-label', input.placeholder);
        input.addEventListener('input', () => { rowFilters[field] = input.value; applyFilters(); });
        filterInputs[field] = input; th.append(input);
      } else {
        const controls = element('div', 'parameter-filter-summary'); controls.append(filterCount, clearFilters); th.append(controls);
      }
      tr.append(th);
    });
    head.append(tr); grid.append(head);
    const body = element('tbody');
    const rowViews = [];
    const rowWindow = table.rows.length > 256 ? global.VWDParameterMatrixView.rowWindow(body,
      mountRow, (view) => {
        view.jump = view.rowHandle = view.rowError = view.rowNumber = view.nameInput = null;
        view.inputs = view.valueError = view.renderValue = null;
      }) : null;
    const rowDropViews = new WeakMap();
    let appendRow = emptyParameterRow();
    const dragLibraryId = libraryId;
    let dropTarget = null, rowDrag = null, rowDragFrame = 0;
    function clearDropTarget() {
      if (dropTarget) dropTarget.line.classList.remove('parameter-drop-before', 'parameter-drop-after');
      dropTarget = null;
    }
    function clearRowDrag() {
      const previous = rowDrag; rowDrag = null;
      global.removeEventListener('keydown', cancelRowDrag, true);
      global.removeEventListener('blur', clearRowDrag);
      global.removeEventListener('lostpointercapture', rowPointerReleased, true);
      if (rowDragFrame) { global.cancelAnimationFrame(rowDragFrame); rowDragFrame = 0; }
      clearDropTarget();
      if (previous) previous.view.line.classList.remove('parameter-row-dragging');
      scroller.classList.remove('parameter-row-reordering');
      if (previous && previous.handle.hasPointerCapture(previous.pointerId)) previous.handle.releasePointerCapture(previous.pointerId);
    }
    function cancelRowDrag(event) {
      if (rowDrag && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); clearRowDrag(); }
    }
    function rowPointerReleased(event) {
      if (rowDrag && rowDrag.pointerId === event.pointerId) clearRowDrag();
    }
    function acceptsRowDrag(view) {
      return dragLibraryId === libraryId && !modal && activePage === 'parameters' && selectedTable === table.id
        && catalog.tables.includes(table) && catalog.tables.includes(view.source || table) && view.line.isConnected;
    }
    function findRowDrop(event) {
      if (!rowDrag?.started || !acceptsRowDrag(rowDrag.view)) return null;
      const moving = rowDrag.view, source = moving.source || table;
      const bounds = scroller.getBoundingClientRect();
      const headerBottom = moving.source ? bounds.top : Math.max(bounds.top, ...Array.from(tr.children, (cell) => cell.getBoundingClientRect().bottom));
      if (event.clientX < bounds.left || event.clientX >= bounds.right || event.clientY < headerBottom || event.clientY >= bounds.bottom) return null;
      const underPointer = document.elementFromPoint(event.clientX, event.clientY);
      let view = rowDropViews.get(underPointer && underPointer.closest('tr'));
      if (moving.source) {
        // The visible and shadowed rows are distinct groups, even within one source.
        if (!view || view.source !== source || view.line.parentElement !== moving.line.parentElement) return null;
      } else if (underPointer?.closest('.parameter-reference-sections')) return null;
      let after;
      if (view?.row === appendRow) {
        view = rowViews.slice(0, -1).filter((item) => !item.line.hidden).at(-1);
        if (!view) return null;
        after = true;
      } else if (view && !view.line.hidden) {
        const bounds = view.line.getBoundingClientRect(); after = event.clientY >= bounds.top + bounds.height / 2;
      } else {
        const visible = rowViews.filter((item) => item.row !== appendRow && !item.line.hidden);
        if (!visible.length) return null;
        const first = visible[0], last = visible[visible.length - 1];
        if (event.clientY < first.line.getBoundingClientRect().top) { view = first; after = false; }
        else if (event.clientY >= last.line.getBoundingClientRect().bottom) { view = last; after = true; }
        else return null;
      }
      const from = source.rows.indexOf(moving.row), index = rowDropIndex(from, source.rows.indexOf(view.row), after);
      return index < 0 || from === index ? null : { view, after };
    }
    function updateRowDrop(event) {
      const next = findRowDrop(event);
      // Scrolling can unmount the previous target and later remount the same
      // variable with a new element. Clear the marker on the original element.
      if (dropTarget && next && dropTarget.line === next.view.line && dropTarget.after === next.after) return;
      clearDropTarget();
      if (!next) return;
      dropTarget = { line: next.view.line, after: next.after };
      dropTarget.line.classList.add(next.after ? 'parameter-drop-after' : 'parameter-drop-before');
    }
    // Pointer capture keeps wheel scrolling available while a row is held.
    scroller.addEventListener('scroll', () => {
      if (!rowDrag?.started || rowDragFrame) return;
      rowDragFrame = global.requestAnimationFrame(() => {
        rowDragFrame = 0;
        if (rowDrag && acceptsRowDrag(rowDrag.view)) updateRowDrop({ clientX: rowDrag.x, clientY: rowDrag.y });
        else clearRowDrag();
      });
    }, { passive: true });
    function bindRowDrag(view, handle, select) {
      rowDropViews.set(view.line, view);
      handle.addEventListener('pointerdown', (event) => {
        if (event.button !== 0 || !event.isPrimary || !acceptsRowDrag(view)) return;
        event.preventDefault(); event.stopPropagation(); clearRowDrag();
        handle.focus({ preventScroll: true });
        if (!acceptsRowDrag(view) || event.ctrlKey || event.metaKey || event.shiftKey) return;
        select();
        if (!(view.source || table).rows.includes(view.row)) return;
        rowDrag = { view, handle, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY, started: false };
        global.addEventListener('keydown', cancelRowDrag, true);
        global.addEventListener('blur', clearRowDrag);
        global.addEventListener('lostpointercapture', rowPointerReleased, true);
        try { handle.setPointerCapture(event.pointerId); }
        catch (_) { clearRowDrag(); }
      });
      handle.addEventListener('pointermove', (event) => {
        if (rowDrag?.handle !== handle || rowDrag.pointerId !== event.pointerId) return;
        rowDrag.x = event.clientX; rowDrag.y = event.clientY;
        if (!rowDrag.started) {
          if (Math.hypot(event.clientX - rowDrag.startX, event.clientY - rowDrag.startY) < 4) return;
          rowDrag.started = true;
          view.line.classList.add('parameter-row-dragging'); scroller.classList.add('parameter-row-reordering');
        }
        event.preventDefault(); updateRowDrop(event);
      });
      handle.addEventListener('pointerup', (event) => {
        if (rowDrag?.handle !== handle || rowDrag.pointerId !== event.pointerId) return;
        const target = findRowDrop(event);
        clearRowDrag();
        if (target && moveParameterRow(table, view.source || table, view.row, target.view.row, target.after) && view.source) {
          refreshCommittedCell(); matrixView.focusReferenceRow(view);
        }
      });
      handle.addEventListener('pointercancel', rowPointerReleased);
    }
    const valueSource = { parameterTables: [table.id] };
    let resolveCellValue;
    function refreshValues() {
      const context = { stack: [], values: new Map(), nameIndexes: parameterNameIndexes };
      const names = parameterNameCounts(table.rows);
      resolveCellValue = (view) => {
        if (view.valueResult) return view.valueResult;
        view.valueResult = resolveParameterRow(table, view.row, valueSource, context);
        view.nameError = parameterRowNameError(view.row, names);
        return view.valueResult;
      };
      rowViews.forEach((view) => {
        view.valueResult = null;
        if (view.renderValue) view.renderValue();
      });
      if (matrixView) matrixView.refresh();
    }
    function refreshRemoteInputs(fields) {
      const focused = document.activeElement;
      const focus = captureParameterFocus(focused);
      // Computed values and reference rows are repainted by refreshValues.
      for (const view of rowViews) {
        if (!view.inputs || !fields.has(view.row)) continue;
        for (const field of fields.get(view.row)) {
          const input = view.inputs[field];
          if (field !== 'val' && input !== focused) input.value = matrix.raw(view.row[field]);
        }
      }
      if (!focus?.field || focus.draft || !scroller.contains(focused)) return;
      const source = focus.source ? matrix.owner(catalog.tables, focus.source) : table;
      const row = source?.rows.find((item) => item.id === focus.row);
      if (fields.get(row)?.includes(focus.field)) {
        focused.value = matrix.raw(row[focus.field]);
        restoreParameterFocus(scroller, focus);
      }
      if (focus.field === 'val') focused.dispatchEvent(new Event('vwd-refresh-formula'));
    }
    function refreshCommittedCell(remoteFields) {
      if (remoteFields) refreshRemoteInputs(remoteFields);
      const rowsChanged = syncAppendRow();
      refreshValues();
      if (rowsChanged || rowFilters.name || rowFilters.val) applyFilters();
      if (referenceRefresh) referenceRefresh();
      const treeRow = Array.from($('parameter-tree').querySelectorAll('[data-table-id]')).find((item) => item.dataset.tableId === table.id);
      if (treeRow) treeRow.querySelector('.parameter-count').textContent = table.rows.filter((item) => item.name).length;
    }
    function updateRowSelection() {
      rowViews.forEach(({ row, line, rowHandle }) => {
        if (!rowHandle) return;
        const selected = selectedRows.has(row);
        if (rowHandle.getAttribute('aria-pressed') === String(selected)) return;
        line.classList.toggle('selected', selected);
        line.setAttribute('aria-selected', String(selected));
        rowHandle.setAttribute('aria-pressed', String(selected));
      });
      deleteRowButton.disabled = selectedRows.size !== 1;
      deleteRowButton.title = deleteRowButton.disabled ? '删除选中行' : '删除第 ' + (table.rows.indexOf(selectedRow) + 1) + ' 行';
      if (matrixView) matrixView.syncSelection();
      updateClipboardButtons();
    }
    function selectRow(row, event) {
      if (row === appendRow) { setRowSelection([]); updateRowSelection(); return; }
      const next = parameterRowSelection(row, event, selectedRows, rowSelectionAnchor, () =>
        rowViews.filter((view) => view.row !== appendRow && !view.line.hidden).map((view) => view.row));
      setRowSelection(next.rows, next.active, next.anchor);
      updateRowSelection();
    }
    function updateRowPosition(view, index) {
      const draft = view.row === appendRow;
      view.index = index;
      if (!view.rowHandle) return;
      view.line.classList.toggle('parameter-append-row', draft);
      view.rowHandle.disabled = draft;
      view.rowHandle.setAttribute('aria-label', draft ? '空白录入行' : '选中第 ' + (index + 1) + ' 行');
      view.rowNumber.textContent = index + 1;
      view.nameInput.placeholder = draft ? '名称' : '';
      view.valueError.id = 'parameter-value-error-' + index;
      view.inputs.val.setAttribute('aria-describedby', view.valueError.id);
      parameterFields.forEach((field) => {
        view.inputs[field].setAttribute('aria-label', (draft ? '新增变量' : '第 ' + (index + 1) + ' 行') + ' ' + field);
      });
    }
    function appendRowView(row, index) {
      const line = element('tr');
      const view = { row, line, table, index }; rowViews.push(view);
      line.addEventListener('click', () => selectRow(row));
      line.addEventListener('focusin', (event) => {
        if (!event.target.closest('.parameter-row-select')) selectRow(row);
      });
      if (rowWindow) rowWindow.add(view, row === selectedRow || row === appendRow);
      else { mountRow(view); body.append(line); }
    }
    function mountRow(view) {
      const { row, line, index } = view;
      view.inputs = {};
      const selected = selectedRows.has(row);
      line.setAttribute('aria-selected', String(selected));
      line.classList.toggle('selected', selected);
      parameterFields.forEach((field) => {
        const td = element('td'); const fieldBox = element('div', 'parameter-cell');
        const input = element(field === 'name' ? 'input' : 'textarea');
        view.inputs[field] = input;
        if (field === 'name') {
          fieldBox.append(parameterReferenceJump(view, table));
          const handle = button('选中第 ' + (index + 1) + ' 行', (event) => {
            event.stopPropagation(); selectRow(row, event);
          });
          handle.className = 'parameter-row-select';
          bindRowDrag(view, handle, () => selectRow(row));
          const marker = element('span', 'parameter-row-error'); marker.hidden = true; marker.setAttribute('aria-hidden', 'true');
          marker.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="lucide">' + paths.close + '</svg>';
          view.rowNumber = element('span', 'parameter-row-number');
          handle.replaceChildren(marker, view.rowNumber);
          view.rowError = marker; view.rowHandle = handle; view.nameInput = input;
          fieldBox.append(handle);
        }
        input.value = row[field] == null ? '' : String(row[field]);
        input.dataset.parameterField = field;
        input.dataset.parameterRowId = row.id;
        input.spellcheck = false; if (field !== 'name') input.rows = 1;
        const resize = () => { if (field !== 'name' && !line.hidden) global.VWDParameterMatrixView.resizeTextareas([input]); };
        if (field === 'val') {
          fieldBox.classList.add('parameter-value-cell');
          const error = element('span', 'parameter-value-error'); error.hidden = true;
          view.valueError = error;
          view.renderValue = () => {
            const result = resolveCellValue(view);
            const rowError = [view.nameError, result.error].filter(Boolean).join('\n');
            view.rowError.hidden = !rowError;
            view.rowHandle.title = row === appendRow ? '空白录入行'
              : '选中第 ' + (view.index + 1) + ' 行；Ctrl/⌘ 多选，Shift 连选，拖动排序' + (rowError ? '\n' + rowError : '');
            if (rowError) view.rowHandle.setAttribute('aria-description', rowError);
            else view.rowHandle.removeAttribute('aria-description');
            view.nameInput.setAttribute('aria-invalid', String(!!view.nameError)); view.nameInput.title = view.nameError;
            const valueChanged = document.activeElement !== input && input.value !== result.val;
            if (valueChanged) input.value = result.val;
            const isFormula = result.formula && !result.error;
            const numericValue = Number(result.val);
            input.classList.toggle('parameter-formula-value', isFormula);
            input.classList.toggle('parameter-negative-value', !result.error && !result.symbolic && Number.isFinite(numericValue) && numericValue < 0);
            input.setAttribute('aria-invalid', String(!!result.error));
            input.title = result.formula ? '公式：' + result.rawVal : '';
            input.placeholder = '';
            error.hidden = !result.error; error.textContent = result.error;
          };
          input.addEventListener('focus', () => {
            const raw = String(row.val ?? '');
            if (input.value !== raw) input.value = raw;
            resize();
          });
          fieldBox.append(error);
        }
        input.addEventListener('input', () => {
          editParameterCell(table, row, field, input, refreshCommittedCell, row === appendRow);
          resize();
        });
        input.addEventListener('beforeinput', (event) => {
          if (event.inputType !== 'historyUndo' && event.inputType !== 'historyRedo') return;
          event.preventDefault(); applyParameterHistory(event.inputType === 'historyRedo');
        });
        input.addEventListener('blur', () => {
          const committed = activeCellEdit && activeCellEdit.input === input && commitParameterCell();
          // Rebuilding the grid after a remote change also blurs the focused control.
          if (committed) void flush(false).catch(() => {});
          else global.VWDParameterMatrixView.restoreCellDisplay(input, view.valueResult);
        });
        input.addEventListener('keydown', (event) => {
          if (event.isComposing || field === 'description') return;
          if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey) { event.preventDefault(); event.stopPropagation(); input.blur(); }
          if (event.key === 'Escape') {
            event.preventDefault(); event.stopPropagation();
            if (activeCellEdit && activeCellEdit.input === input) { activeCellEdit = null; notifyParameterHistory(); }
            input.value = String(row[field] ?? ''); input.blur();
          }
        });
        if (field === 'val') fieldBox.prepend(global.VWDParameterMatrixView.formulaEditor(input,
          (raw) => formulaReferenceTokens(raw, table.id, row)));
        else fieldBox.append(input);
        td.append(fieldBox); line.append(td);
      });
      updateRowPosition(view, index);
      view.rowHandle.setAttribute('aria-pressed', String(selected));
      if (resolveCellValue) view.renderValue();
    }
    const emptyRow = element('tr'), emptyCell = element('td', 'parameter-empty'); emptyCell.colSpan = 3;
    emptyCell.id = 'parameter-filter-message';
    emptyRow.append(emptyCell); body.append(emptyRow);
    function syncAppendRow() {
      const rows = table.rows;
      if (rowViews.length === rows.length + 1 && rowViews.at(-1)?.row === appendRow) return false;
      // Promote the existing editor in place so Tab and clicks keep their target.
      if (rows.includes(appendRow)) appendRow = emptyParameterRow();
      const nextRows = rows.concat(appendRow), wanted = new Set(nextRows);
      const previous = new Map(rowViews.map((view) => [view.row, view]));
      rowViews.forEach((view) => {
        // Comparison can append rows without promoting the blank input row.
        // Mount that input last, including in the virtualized block order.
        if (!wanted.has(view.row) || (view.row === appendRow && nextRows.length > rowViews.length)) {
          previous.delete(view.row);
          rowWindow?.remove(view); rowDropViews.delete(view.line); view.line.remove();
        }
      });
      rowViews.length = 0;
      nextRows.forEach((row, index) => {
        const view = previous.get(row);
        if (view) { updateRowPosition(view, index); rowViews.push(view); }
        else appendRowView(row, index);
      });
      body.insertBefore(emptyRow, rowViews.at(-1).line);
      return true;
    }
    function applyFilters() {
      const name = rowFilters.name.trim().toLowerCase(), val = rowFilters.val.trim().toLowerCase();
      const comparison = val.match(/^(>=|<=|>|<)\s*(.*)$/);
      const limit = comparison ? Number(comparison[2]) : 0;
      const filterError = comparison && (!numericPattern.test(comparison[2]) || !Number.isFinite(limit))
        ? '比较符后需要有效数字，例如 >1 或 <=-0.5' : '';
      filterInputs.val.setAttribute('aria-invalid', String(!!filterError));
      filterInputs.val.title = filterError;
      if (filterError) filterInputs.val.setAttribute('aria-describedby', emptyCell.id);
      else filterInputs.val.removeAttribute('aria-describedby');
      let count = 0;
      const matches = (result) => {
          const displayedValue = String(result ? result.val ?? '' : '').trim();
          let matchesValue;
          if (comparison) {
            const value = Number(displayedValue);
            matchesValue = !filterError && !(result && (result.error || result.symbolic))
              && numericPattern.test(displayedValue) && Number.isFinite(value);
            if (matchesValue) {
              const order = value === limit ? compareDecimalTie(displayedValue, comparison[2]) : value - limit;
              switch (comparison[1]) {
                case '>': matchesValue = order > 0; break;
                case '<': matchesValue = order < 0; break;
                case '>=': matchesValue = order >= 0; break;
                case '<=': matchesValue = order <= 0; break;
              }
            }
          } else {
            matchesValue = String(result ? result.rawVal ?? '' : '').toLowerCase().includes(val)
              || displayedValue.toLowerCase().includes(val);
          }
          return matchesValue;
      };
      if (matrixView) matrixView.filterReferences(matches);
      const visibleSelection = [];
      rowViews.forEach((view) => {
        if (view.row === appendRow) return;
        const visible = String(view.row.name ?? '').toLowerCase().includes(name)
          && (!val || matches(resolveCellValue(view)));
        const wasHidden = view.line.hidden; view.line.hidden = !visible;
        if (visible) {
          count++;
          if (selectedRows.has(view.row)) visibleSelection.push(view.row);
        }
        if (visible && wasHidden) matrixView.queueResize();
      });
      emptyRow.hidden = count > 0;
      matrixView.filterWindows();
      emptyCell.textContent = filterError || (name || val ? '没有匹配的变量' : '暂无变量');
      emptyCell.classList.toggle('parameter-value-error', !!filterError);
      filterCount.textContent = count + ' / ' + table.rows.length;
      clearFilters.disabled = !rowFilters.name && !rowFilters.val;
      if (visibleSelection.length !== selectedRows.size) setRowSelection(visibleSelection);
      updateRowSelection();
    }
    matrixView = global.VWDParameterMatrixView.attach({ table, toolbar, grid, headRow: tr, rows: rowViews, workspace, emptyCell, scroller,
      filters: rowFilters, element, button, id, status,
      commit: (input) => { if (!input || activeCellEdit?.input === input) commitParameterCell(); },
      patch: (patches, render) => patchMatrix(table, patches, render),
      bindRowDrag,
      jumpButton: parameterReferenceJump,
      captureFocus: captureParameterFocus,
      restoreFocus: restoreParameterFocus,
      captureAnchor: parameterScrollAnchor,
      restoreAnchor: restoreParameterAnchor,
      referenceSelection: () => selectedReference(table),
      selectReference: (view, event, visibleRows) => {
        const current = selectedReference(table);
        const sameSource = current?.source === view.source && current.path[0] === view.path[0];
        const next = view.draft ? { rows: [], anchor: null }
          : parameterRowSelection(view.row, event, sameSource ? current.rows : [], sameSource ? current.anchor : null, visibleRows);
        setRowSelection([]);
        referenceSelection = { owner: table, source: view.source, path: view.path, rows: new Set(next.rows), anchor: next.anchor };
        updateRowSelection();
      },
      retainReferenceSelection: (rows) => {
        const current = selectedReference(table);
        if (!current || current.rows.size === rows.length) return;
        setRowSelection([]);
        if (rows.length) referenceSelection = Object.assign({}, current, { rows: new Set(rows), anchor: rows.includes(current.anchor) ? current.anchor : rows[0] });
        updateRowSelection();
      },
      newRow: emptyParameterRow,
      formulaReferenceTokens,
      editSource: (source, row, field, input, original, path, draft) => {
        if (activeCellEdit && activeCellEdit.input !== input) commitParameterCell();
        activeCellEdit = input.value === original ? null : { input, original, commit: (undoing) => {
          if (!catalog.tables.includes(source) || (!draft && !source.rows.includes(row))) { status('源参数已变化，请重新编辑', true); return; }
          if (draft && field !== 'name') {
            if (undoing) input.value = original;
            else row[field] = input.value;
            return;
          }
          if (draft && !input.value.trim()) { input.value = ''; return; }
          if (!draft && field === 'name' && !input.value.trim()
              && !isEmptyParameterRow(Object.assign({}, row, { name: '' }))) {
            input.value = original;
            status('请先清空变量值和说明，再清空变量名', true);
            return;
          }
          const patches = parameterCellPatches(source, row, field, input.value, draft);
          if (draft) patches.push(...referenceRowPatches(table, path, [row]));
          else if (field === 'name' && !input.value.trim()) patches.push(...referenceRowPatches(table, path, [], [row]));
          patchMatrix(table, patches);
          if (!undoing) { renderTree(); refreshCommittedCell(); }
        } };
        notifyParameterHistory();
      },
      history: applyParameterHistory,
      tables: effectiveTables, resolve: (column, row, context) => resolveParameterRow(column, row, { parameterTables: [column.id] }, context),
      filter: applyFilters,
      references: (event) => openTableReferences(table, event.currentTarget),
      orderReferences: (event) => openTableReferences(table, event.currentTarget, true),
      rawTables: () => catalog.tables,
      open: (key) => { void bridge.openTable(key).catch((error) => status(error.message, true)); },
      showSource: (key) => {
        commitParameterCell();
        const source = catalog.tables.find((item) => item.id === key);
        if (!source) return;
        if (standaloneTableId) { void bridge.openTable(key).catch((error) => status(error.message, true)); return; }
        selectedTable = source.id; selectedFolder = source.parentId || '';
        folderAncestors(selectedFolder).forEach((key) => expanded.add(key));
        renderTree(); renderTable(); focusTreeItem('tableId', source.id);
      },
      sourceTable: (key) => catalog.tables.find((item) => item.id === key),
      export: exportParameterTableToml, compare: openComparison
    });
    if (rowWindow) matrixView.addWindow(rowWindow);
    matrixView.refreshCell = refreshCommittedCell;
    activeMatrixView = matrixView;
    matrixDispose = () => { clearRowDrag(); matrixView.dispose(); };
    syncAppendRow(); refreshValues(); applyFilters();
    grid.append(body); workspace.append(scroller);
    referenceRefresh = () => {
      const views = rowViews.filter((view) => view.row !== appendRow).concat(matrixView.referenceJumpViews());
      void updateReferenceButtons(views, workspace);
    };
    referenceRefresh();
  }
  async function switchPage(page) {
    if (standaloneTableId) return;
    pendingParameterView = null;
    if (page === activePage) return;
    if (page === 'parameters') {
      const request = { page };
      pendingParameterView = request;
      try {
        await refresh();
      } catch (error) {
        if (pendingParameterView !== request) return;
        if (bridge) bridge.status(error.message);
        if (!catalogLoadError) { pendingParameterView = null; return; }
      }
      if (pendingParameterView !== request) return;
      pendingParameterView = null;
    }
    activePage = page;
    if (page !== 'parameters') referenceScan++;
    $('parameter-workspace').hidden = page !== 'parameters';
    $('parameter-directory-page').hidden = page !== 'parameters';
    $('wave-directory-page').hidden = page !== 'wave';
    document.querySelector('.app > main.main').hidden = page !== 'wave';
    $('wave-directory-tab').setAttribute('aria-selected', String(page === 'wave'));
    $('parameter-directory-tab').setAttribute('aria-selected', String(page === 'parameters'));
    document.body.classList.toggle('parameter-page-active', page === 'parameters');
    window.dispatchEvent(new CustomEvent('vwd-directory-page-change'));
    if (page === 'wave' && bridge) bridge.changed();
    if (page === 'parameters' && referenceRefresh) referenceRefresh();
    notifyParameterHistory();
  }
  // A single edited output cannot affect another row if its name occurs in
  // no expression. A prefix match is deliberately conservative. For structural
  // changes, errors or multiple changed values, run the full resolver.
  function reusableComparisonRows(before, rows) {
    if (!before || before.length !== rows.length) return null;
    let changed = '';
    for (let i = 0; i < rows.length; i++) {
      const prior = before[i], row = rows[i];
      if (!prior || prior.error || prior.name !== row.name) return null;
      if (prior.raw !== String(row.val ?? '')) {
        if (changed) return null;
        changed = '$' + prior.name;
      }
    }
    if (changed && rows.some((row) => String(row.val ?? '').includes(changed))) return null;
    return before;
  }
  function compareTables(left, right, previousRows) {
    function indexRows(table) {
      const prior = reusableComparisonRows(previousRows.get(table.id), table.rows);
      const groups = new Map(), names = prior ? null : parameterNameCounts(table.rows);
      const entries = new Array(table.rows.length);
      const context = { stack: [], values: new Map(), tables: new Map([[table.id, table]]) }, source = { parameterTables: [table.id] };
      table.rows.forEach((row, index) => {
        if (['name', 'val', 'description'].every((field) => !String(row[field] ?? '').trim())) return;
        const name = String(row.name || ''), key = name || Symbol();
        const raw = String(row.val ?? ''), old = prior && prior[index];
        const value = old && old.raw === raw ? null : resolveParameterRow(table, row, source, context);
        const nameError = prior ? '' : name ? parameterRowNameError(row, names) : '变量名不能为空';
        const entry = { index, name, raw, value: value ? value.val : old.value,
          formula: value ? value.formula : old.formula, description: String(row.description ?? ''),
          error: [nameError, value?.error].filter(Boolean).join('\n') };
        entries[index] = entry;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(entry);
      });
      previousRows.set(table.id, entries);
      return groups;
    }
    const a = indexRows(left), b = indexRows(right);
    const tableIds = { left: left.id, right: right.id };
    return Array.from(new Set([...a.keys(), ...b.keys()]), (key) => {
      const l = a.get(key) || [], r = b.get(key) || [];
      const entry = { name: typeof key === 'string' ? key : '第 ' + ((l[0] || r[0]).index + 1) + ' 行（无变量名）',
        tableIds, left: l, right: r, kind: 'same', reasons: [], flags: {} };
      if (l.concat(r).some((item) => item.error)) entry.kind = 'error';
      else if (!l.length) entry.kind = 'right';
      else if (!r.length) entry.kind = 'left';
      else {
        entry.flags.raw = l[0].raw !== r[0].raw;
        entry.flags.value = l[0].value !== r[0].value;
        entry.flags.description = l[0].description !== r[0].description;
        if (entry.flags.raw) entry.reasons.push(l[0].formula || r[0].formula ? '公式不同' : '变量值不同');
        if (entry.flags.value && !entry.reasons.includes('变量值不同')) entry.reasons.push('计算结果不同');
        if (entry.flags.description) entry.reasons.push('说明不同');
        if (entry.reasons.length) entry.kind = 'different';
      }
      return entry;
    });
  }
  function openComparison(tableId, anchor) {
    if (modal) return;
    const identity = libraryId, drafts = new Map(), editedRows = new Map();
    const previousRows = new Map();
    const fields = ['name', 'val', 'description'], draftUndo = [], draftRedo = [];
    const previewReferences = new WeakMap();
    let editor = null, busy = false, lastComparison = null;
    // Only name, val and description can be assigned in the editor. Keep each
    // snapshot's rows separate without serializing the reference metadata again.
    function copyRows(table) {
      return { ...table, rows: table.rows.map((row) => ({ ...row })) };
    }
    function comparisonBase(table) {
      const { rows, ...metadata } = table;
      return copyRows({ ...clone(metadata), rows });
    }
    function draftTable(id) {
      if (!drafts.has(id)) {
        const table = effectiveTable(id);
        if (table) {
          const base = comparisonBase(table), draft = copyRows(base);
          drafts.set(id, { base, draft, missingRows: new Map(), compared: { table: copyRows(base), rows: draft.rows.slice() } });
        }
      }
      return drafts.has(id) ? drafts.get(id).draft : null;
    }
    function formValue(inputs, field) {
      return field === 'name' ? inputs[field].value.trim() : inputs[field].value;
    }
    function differs(inputs, row) {
      return fields.some((field) => formValue(inputs, field) !== String(row[field] ?? ''));
    }
    function formChanged() {
      return !!editor && editor.forms.some(({ item, inputs }) => differs(inputs, item.row));
    }
    function hasChanges() {
      if (!editor) return editedRows.size > 0;
      let pending = editedRows.size;
      return editor.forms.some(({ item, inputs }) => {
        if (editedRows.has(item.row)) pending--;
        const index = item.table.rows.indexOf(item.row);
        const base = drafts.get(item.table.id).base.rows[index];
        return base ? differs(inputs, base) : index >= 0 || differs(inputs, item.row);
      }) || pending > 0;
    }
    const overlay = element('div', 'modal-overlay parameter-modal');
    const dialog = element('div', 'modal-dialog parameter-compare-dialog');
    dialog.setAttribute('role', 'dialog'); dialog.setAttribute('aria-modal', 'true'); dialog.setAttribute('aria-labelledby', 'parameter-compare-title');
    const header = element('div', 'modal-header');
    const heading = element('h2', '', '参数表比较'); heading.id = 'parameter-compare-title';
    function close(discard) {
      if (busy) return;
      if (discard !== true) applyEditor();
      if (discard !== true && hasChanges()) { message.textContent = '本次修改尚未保存，请选择“保存修改”或“不保存”。'; return; }
      global.removeEventListener('keydown', onKey, true);
      global.removeEventListener('beforeunload', onUnload);
      closeParameterModal(overlay);
      const target = anchor && anchor.isConnected ? anchor : document.querySelector('.parameter-compare-open');
      if (target) target.focus({ preventScroll: true });
    }
    const closeButton = button('关闭比较', () => close(), 'close'); header.append(heading, closeButton); dialog.append(header);
    const content = element('div', 'parameter-compare-body');
    dialog.append(content);
    const controls = element('div', 'parameter-compare-controls');
    function tableSelect(caption) {
      const label = element('label', 'parameter-compare-select'), select = element('select');
      select.setAttribute('aria-label', caption); select.add(new Option('选择参数表', ''));
      effectiveTables().forEach((table) => select.add(new Option((folderPath(table.parentId) || '根目录') + ' / ' + table.name, table.id)));
      label.append(element('span', '', caption), select); return { label, select };
    }
    const left = tableSelect('左侧参数表'), right = tableSelect('右侧参数表'); left.select.value = tableId;
    right.select.value = (effectiveTables().find((table) => table.id !== tableId) || {}).id || '';
    const swap = button('交换左右参数表', () => {
      const previous = left.select.value; left.select.value = right.select.value; right.select.value = previous; rebuild();
    }, 'swap');
    controls.append(left.label, swap, right.label); content.append(controls);
    const filters = element('div', 'parameter-compare-filters');
    const search = element('input'); search.type = 'search'; search.placeholder = '筛选变量名'; search.setAttribute('aria-label', '比较中筛选变量名');
    const onlyDifferent = element('input'); onlyDifferent.type = 'checkbox'; onlyDifferent.checked = true;
    const onlyLabel = element('label', 'parameter-compare-toggle'); onlyLabel.append(onlyDifferent, element('span', '', '只看差异'));
    filters.append(search, onlyLabel); content.append(filters);
    const summary = element('div', 'parameter-compare-summary'); summary.setAttribute('role', 'status'); content.append(summary);
    const scroll = element('div', 'parameter-compare-scroll'); scroll.tabIndex = 0; scroll.setAttribute('aria-label', '参数表比较结果');
    const grid = element('table', 'parameter-compare-grid'), head = element('thead'), headers = element('tr');
    const leftHeading = element('th'), rightHeading = element('th');
    headers.append(element('th', '', '变量名 / 比较结果'), leftHeading, rightHeading);
    Array.from(headers.children).forEach((th) => { th.scope = 'col'; }); head.append(headers);
    const body = element('tbody'); grid.append(head, body); scroll.append(grid); content.append(scroll);
    function comparisonViewport() {
      return getComputedStyle(scroll).overflowY === 'visible' ? content : scroll;
    }
    function captureComparisonPosition(closingRow) {
      const viewport = comparisonViewport();
      const scrollTop = viewport.scrollTop;
      const top = leftHeading.getBoundingClientRect().bottom;
      // Only the current page is in the DOM. Anchor the first visible row even
      // when the editor being collapsed or undone is several rows above it.
      const row = Array.from(body.rows).find(tr => tr.getBoundingClientRect().bottom > top);
      const name = row?.dataset.name;
      const y = row?.getBoundingClientRect().top;
      return () => {
        if (!row?.isConnected || row.dataset.name !== name) {
          viewport.scrollTop = scrollTop;
          return;
        }
        // A tall editor may have scrolled its own name behind the sticky header.
        const target = row === closingRow ? Math.max(top, y) : y;
        // Round both positions, not the delta: scrollTop can truncate fractions
        // and otherwise drift by one pixel per undo/redo pair.
        const delta = Math.round(row.getBoundingClientRect().top) - Math.round(target);
        if (delta) viewport.scrollTop += delta;
      };
    }
    scroll.addEventListener('focusin', (event) => {
      const field = event.target;
      if (!field.matches('[data-compare-field]')) return;
      // On short screens the filters and grid share one scroll area. Keep
      // the first line of the focused field below the sticky column titles.
      const viewport = comparisonViewport();
      const area = viewport.getBoundingClientRect();
      const bounds = field.getBoundingClientRect();
      const top = area.top + head.offsetHeight + 4;
      const bottom = area.bottom - 4;
      if (bounds.top < top || bounds.bottom > bottom) {
        viewport.scrollTop += bounds.top - top - Math.max(0, (bottom - top - bounds.height) / 2);
      }
    });
    const footer = element('div', 'modal-footer parameter-compare-footer');
    const pageInfo = element('span');
    function changePage(step) {
      page += step; render();
      // On short screens bring the header and first result into view together.
      if (comparisonViewport() === content) {
        content.scrollTop += scroll.getBoundingClientRect().top - content.getBoundingClientRect().top;
      }
    }
    const previous = button('上一页', () => changePage(-1), 'left');
    const next = button('下一页', () => changePage(1), 'right');
    const undoDraft = button('撤销比较修改', () => draftHistory(false), 'undo');
    const redoDraft = button('重做比较修改', () => draftHistory(true), 'redo');
    const save = button('保存修改', () => { void saveChanges(); });
    function comparisonKey() {
      return JSON.stringify([generation, left.select.value, right.select.value]);
    }
    const refreshCompare = button('更新比较', () => {
      applyEditor();
      try {
        if (identity !== libraryId) throw new Error('波形库已切换，请重新打开比较。');
        if (pendingCatalog && saving) throw new Error('参数表正在同步，请稍后重试。');
        if (pendingCatalog) rebasePendingCatalog();
        const key = comparisonKey();
        if (key !== lastComparison) {
          refreshComparisonDrafts();
          rebuild(true);
          lastComparison = key;
        }
        message.textContent = editedRows.size ? '比较结果已更新，修改尚未保存。' : '比较结果已更新。';
      } catch (error) {
        message.textContent = '更新比较失败：' + error.message;
      }
    });
    const discard = button('不保存', () => close(true));
    const message = element('div', 'parameter-compare-message'); message.setAttribute('role', 'status');
    dialog.append(message);
    footer.append(pageInfo, previous, next, undoDraft, redoDraft, discard, refreshCompare, save); dialog.append(footer);
    const labels = { same: '相同', different: '不同', left: '仅左侧', right: '仅右侧', error: '异常' };
    let records = [], page = 0, pageCount = 0, problem = ''; const pageSize = 100;
    let locked = false;
    function updateActions() {
      save.disabled = busy || !hasChanges(); discard.disabled = closeButton.disabled = busy;
      save.classList.toggle('modal-btn-primary', !save.disabled);
      const changed = formChanged();
      undoDraft.disabled = busy || (!draftUndo.length && !changed);
      redoDraft.disabled = busy || changed || !draftRedo.length;
      refreshCompare.disabled = busy || !!problem;
      if (locked !== busy) {
        locked = busy;
        save.textContent = busy ? '正在保存...' : '保存修改';
        [left.select, right.select, swap, search, onlyDifferent].forEach((input) => { input.disabled = busy; });
        dialog.querySelectorAll('.parameter-compare-edit').forEach((input) => { input.disabled = busy; });
      }
      previous.disabled = busy || page === 0; next.disabled = busy || page + 1 >= pageCount;
    }
    function trackRow(item) {
      const index = item.table.rows.indexOf(item.row), base = drafts.get(item.table.id).base.rows[index];
      if (index >= 0 && (!base || fields.some((field) => item.row[field] !== base[field]))) editedRows.set(item.row, item);
      else editedRows.delete(item.row);
    }
    function draftHistory(redo) {
      if (busy) return;
      applyEditor();
      const from = redo ? draftRedo : draftUndo, to = redo ? draftUndo : draftRedo;
      const entry = from.pop(); if (!entry) return;
      lastComparison = null;
      (redo ? entry : entry.slice().reverse()).forEach((change) => {
        const value = redo ? change.after : change.before;
        if (change.added) {
          if (redo) change.item.table.rows.splice(Math.min(change.index, change.item.table.rows.length), 0, change.item.row);
          else change.item.table.rows.splice(change.item.table.rows.indexOf(change.item.row), 1);
        }
        fields.forEach((field) => {
          if (Object.prototype.hasOwnProperty.call(value, field)) change.item.row[field] = value[field];
          else delete change.item.row[field];
        });
        trackRow(change.item);
      });
      to.push(entry); message.textContent = '已暂存修改，比较结果待更新。'; render(true); scroll.focus({ preventScroll: true });
    }
    function applyEditor() {
      if (!editor) return;
      const active = editor, changes = [];
      const restorePosition = captureComparisonPosition(active.tr);
      editor = null;
      active.forms.forEach(({ item, inputs }) => {
        if (!differs(inputs, item.row)) return;
        const before = clone(item.row), index = item.table.rows.indexOf(item.row), added = index < 0;
        const base = drafts.get(item.table.id).base.rows[index] || {};
        fields.forEach((field) => {
          const value = formValue(inputs, field);
          if (value === String(base[field] ?? '')) {
            if (Object.prototype.hasOwnProperty.call(base, field)) item.row[field] = base[field];
            else delete item.row[field];
          } else item.row[field] = value;
        });
        if (added) item.table.rows.push(item.row);
        if (added || fields.some((field) => before[field] !== item.row[field])) {
          changes.push({ item, before, after: clone(item.row), added, index: item.table.rows.indexOf(item.row) });
          trackRow(item);
        }
      });
      if (changes.length) {
        lastComparison = null;
        draftUndo.push(changes);
        if (draftUndo.length > 50) draftUndo.shift();
        draftRedo.length = 0;
        message.textContent = '已暂存修改，比较结果待更新。';
      }
      renderEntry(active.tr, active.entry);
      updateActions(); restorePosition();
      if (!overlay.contains(document.activeElement)) scroll.focus({ preventScroll: true });
    }
    function entryItems(entry, side) {
      const table = draftTable(entry.tableIds[side]), state = drafts.get(table.id);
      // Results stay frozen until "更新比较". Bind only displayed items to the
      // current drafts, including rows remapped after a save or a rename.
      if (entry[side].length) return entry[side].map((item) => ({
        ...item, table, row: state.compared.rows[item.index]
      }));
      const other = entry[side === 'left' ? 'right' : 'left'][0];
      const name = other ? other.name : '';
      if (!state.missingRows.has(name)) state.missingRows.set(name, { ...emptyParameterRow(), name });
      return [{ table, row: state.missingRows.get(name), name }];
    }
    function openEditor(entry, tr, side, selectedItem) {
      if (busy) return;
      applyEditor();
      const forms = [];
      editor = { entry, tr, forms }; tr.classList.add('editing');
      ['left', 'right'].forEach((currentSide, column) => {
        const td = tr.children[column + 1]; td.replaceChildren();
        entryItems(entry, currentSide).forEach((item) => {
          const form = element('div', 'parameter-compare-editor'), inputs = {};
          const captions = { name: '变量名', val: '变量值 / 公式', description: '变量说明' };
          form.setAttribute('role', 'group'); form.setAttribute('aria-label', (currentSide === 'left' ? '左侧' : '右侧') + '参数编辑');
          fields.forEach((field) => {
            const label = element('label'), input = element(field === 'name' ? 'input' : 'textarea');
            input.value = String(item.row[field] ?? ''); input.dataset.compareField = field;
            input.setAttribute('aria-label', captions[field]); input.spellcheck = false;
            if (field !== 'name') input.rows = 3;
            input.addEventListener('input', updateActions);
            label.append(element('span', '', captions[field]), input); form.append(label); inputs[field] = input;
          });
          forms.push({ item, inputs, side: currentSide });
          td.append(form);
        });
      });
      updateActions();
      const focused = forms.find((form) => form.side === side && form.item.row === selectedItem.row) || forms[0];
      focused.inputs.val.focus({ preventScroll: true });
    }
    // Row IDs are unique only within a source table. Names can be exchanged
    // while the comparison still shows the previous pair of rows.
    function indexInheritedRows(rows) {
      const sources = new Map();
      rows.forEach((row, index) => {
        if (!row.referenceSource) return;
        const source = row.referenceSource.tableId;
        if (!sources.has(source)) sources.set(source, new Map());
        sources.get(source).set(row.id, index);
      });
      return (row) => sources.get(row.referenceSource.tableId)?.get(row.id);
    }
    function refreshComparisonDrafts() {
      const selected = new Set([left.select.value, right.select.value]);
      const live = new Map(effectiveTables().map((table) => [table.id, table]));
      const updates = [];
      function queueMerge(base, local, row, name) {
        if (sameParameterValue(base, row)) return;
        updates.push({ base, local, row, merged: mergeParameterFields(base, local, row, name) });
      }
      for (const [key, state] of drafts) {
        const current = live.get(key);
        if (!current) throw new Error('参数表“' + state.base.name + '”已被删除，请重新打开比较。');
        if (sameParameterValue(state.base, current)) continue;
        if (!matchingRowStructure(state.base.rows, current.rows)) {
          if (editedRows.size) throw new Error('参数表“' + current.name + '”的行或引用已变化，请保留所需内容后重新打开比较。');
          drafts.delete(key);
          draftUndo.length = draftRedo.length = 0;
          continue;
        }
        current.rows.forEach((row, index) => {
          queueMerge(state.base.rows[index], state.draft.rows[index], row, current.name);
        });
      }
      // Edited previews are appended as local overrides. Rebase their fields
      // and undo snapshots separately from the inherited row they shadow.
      for (const item of editedRows.values()) {
        const origin = previewReferences.get(item.row);
        if (!origin) continue;
        const current = live.get(item.table.id);
        queueMerge(origin.base, item.row, current.rows[origin.index], current.name);
      }
      // Check every conflict before changing any draft. Undo must never
      // restore a peer's old value when a different field was edited here.
      const historyByRow = new Map();
      if (updates.length) {
        for (const group of [...draftUndo, ...draftRedo]) {
          for (const { item, before, after } of group) {
            if (!historyByRow.has(item.row)) historyByRow.set(item.row, []);
            historyByRow.get(item.row).push(before, after);
          }
        }
      }
      for (const { base, local, row, merged } of updates) {
        for (const field of fields) {
          if (base[field] === row[field]) continue;
          for (const snapshot of historyByRow.get(local) || []) {
            if (matrix.own(row, field)) snapshot[field] = row[field];
            else delete snapshot[field];
          }
          if (matrix.own(row, field)) {
            base[field] = row[field]; local[field] = merged[field];
          } else {
            delete base[field]; delete local[field];
          }
        }
        if (editedRows.has(local)) trackRow(editedRows.get(local));
      }
      for (const key of selected) draftTable(key);
      // Resolve the entire reference chain using local rows and explicit
      // overrides only. Flattened inherited copies must not shadow the draft.
      const bindings = new Map();
      const tables = catalog.tables.map((table) => {
        const state = drafts.get(table.id);
        if (!state) return table;
        const rows = [];
        for (const row of state.draft.rows) {
          if (!row.referenceSource) rows.push(row);
          else if (editedRows.has(row)) {
            const override = { id: id(), name: row.name, val: row.val, description: row.description };
            rows.push(override); bindings.set(override, row);
          }
        }
        return { ...table, rows };
      });
      for (const table of matrix.all(tables)) {
        if (!selected.has(table.id)) continue;
        const state = drafts.get(table.id);
        const inheritedIndex = indexInheritedRows(state.draft.rows);
        const rows = table.rows.map(row => {
          if (!row.referenceSource) return bindings.get(row) || row;
          const index = inheritedIndex(row);
          const previous = index === undefined ? null : state.draft.rows[index];
          if (previous && sameParameterValue(previous, row)) return previous;
          // A draft can rename an inherited parameter. IDs are only unique
          // within their source table. Brand-new rows have no prior fields.
          const preview = { id: id(), name: row.name, val: row.val, description: row.description };
          previewReferences.set(preview, previous ? { index, base: { ...state.base.rows[index] } } : null);
          return preview;
        });
        state.compared = { table: copyRows(table), rows };
        state.missingRows.clear();
      }
    }
    function acceptSavedDrafts() {
      const liveTables = new Map(effectiveTables().map((table) => [table.id, table]));
      drafts.forEach((state, key) => {
        const live = liveTables.get(key);
        if (!live) { drafts.delete(key); return; }
        const base = comparisonBase(live), draft = copyRows(base);
        let byId, byName, inheritedIndex;
        // Keep the last comparison results until the user explicitly refreshes them.
        const remap = (row, index) => {
          // Previews have temporary IDs; their source is in the comparison snapshot.
          // An edited inherited row was saved as a new local override instead.
          const source = previewReferences.has(row) ? state.compared.table.rows[index] : row;
          const sameSlot = draft.rows[index];
          if (!source.referenceSource) {
            if (sameSlot && sameSlot.id === row.id && !sameSlot.referenceSource) return sameSlot;
            if (!byId) byId = new Map(draft.rows.filter((item) => !item.referenceSource).map((item) => [item.id, item]));
            if (byId.has(row.id)) return byId.get(row.id);
          } else if (!editedRows.has(row)) {
            if (sameSlot && sameSlot.id === source.id && sameSlot.referenceSource?.tableId === source.referenceSource.tableId) return sameSlot;
            if (!inheritedIndex) inheritedIndex = indexInheritedRows(draft.rows);
            const match = inheritedIndex(source);
            if (match !== undefined) return draft.rows[match];
          }
          if (!byName) byName = new Map(draft.rows.map((item) => [item.name, item]));
          return byName.get(row.name) || { ...emptyParameterRow(), name: row.name };
        };
        state.compared.rows = state.compared.rows.map(remap);
        state.missingRows.forEach((row, name) => state.missingRows.set(name, remap(row)));
        state.base = base; state.draft = draft;
      });
      editedRows.clear(); draftUndo.length = 0; draftRedo.length = 0;
      busy = false;
      message.textContent = '修改已保存到参数表。';
      rebuild(true, { keepResults: true });
      scroll.focus({ preventScroll: true });
    }
    function refreshAfterComparison(changes, additions = []) {
      invalidate();
      const added = new Set(additions.map((item) => item.tableId));
      const affected = new Set(added), fields = new Map();
      for (const change of changes) {
        const owner = change.sourceTableId || change.tableId;
        affected.add(owner);
        if (change.field === 'rows') { added.add(owner); continue; }
        const row = change.target || change.row;
        if (!fields.has(row)) fields.set(row, []);
        fields.get(row).push(change.field);
      }
      if (added.size || changes.some((change) => change.field === 'name')) renderTree();
      notifyParameterHistory();

      // A comparison can edit either side, even after switching table pairs.
      // Only recalculate the visible grid when it or a transitive source changed.
      const tables = new Map(catalog.tables.map((table) => [table.id, table]));
      const sources = new Set([selectedTable]);
      for (const key of sources) {
        for (const ref of tables.get(key)?.references || []) sources.add(ref.tableId);
      }
      if (![...affected].some((key) => sources.has(key))) {
        referenceRefresh?.();
        return;
      }
      const workspace = $('parameter-workspace');
      const scroll = workspace?.querySelector('.parameter-grid-scroll');
      const top = scroll?.scrollTop || 0, left = scroll?.scrollLeft || 0;
      const bottom = top > 0 && scroll.scrollHeight - scroll.clientHeight - top <= 1;
      const anchor = !bottom && parameterScrollAnchor(scroll);
      if (activeMatrixView) activeMatrixView.refreshCell(fields);
      else renderTable();
      const next = workspace?.querySelector('.parameter-grid-scroll');
      if (!next) return;
      if (next !== scroll) { next.scrollLeft = left; next.scrollTop = top; }
      if (bottom) {
        next.scrollTop = next.scrollHeight;
        // Firefox can clamp scrollTop while textareas briefly have auto height.
        requestAnimationFrame(() => {
          if (modal === overlay && next.isConnected) next.scrollTop = next.scrollHeight;
        });
      } else restoreParameterAnchor(next, anchor);
    }
    async function saveChanges() {
      if (busy) return;
      applyEditor();
      if (!editedRows.size) return;
      busy = true; comparisonCommit = true; updateActions(); message.textContent = '正在保存修改...';
      clearTimeout(timer);
      try {
        if (saving) { try { await saving; } catch (_) { /* Validate the repaired draft below before retrying. */ } }
        if (identity !== libraryId) throw new Error('波形库已切换，请重新打开比较。');
        if (pendingCatalog) rebasePendingCatalog();
        const current = catalog, at = dirty, candidate = catalogSnapshot(current), changes = [], additions = [];
        const checked = new Map();
        function comparisonEdit(item) {
          const key = item.table.id, base = drafts.get(key).base;
          if (!checked.has(key)) {
            const live = effectiveTable(key);
            if (!live || !matchingRowStructure(base.rows, live.rows)) {
              throw new Error('参数表“' + item.table.name + '”的行或引用已变化，请保留所需内容后重新打开比较。');
            }
            checked.set(key, live);
          }
          const origin = previewReferences.get(item.row);
          const index = origin?.index ?? item.table.rows.indexOf(item.row), before = checked.get(key).rows[index];
          const after = before ? mergeParameterFields(origin?.base || base.rows[index], item.row, before, item.table.name) : clone(item.row);
          return { index, before, after };
        }
        if ([...editedRows.values()].some((item) => {
          const owner = matrix.owner(current.tables, item.table.id);
          return item.table.referenceOwnerId || owner && owner.references && owner.references.length;
        })) {
          const grouped = new Map();
          editedRows.forEach((item) => {
            if (!grouped.has(item.table.id)) grouped.set(item.table.id, []);
            grouped.get(item.table.id).push(comparisonEdit(item));
          });
          grouped.forEach((edits, key) => matrix.editEffective(candidate.tables, key, edits, id));
          let saved;
          try { saving = saveParameterSnapshot(candidate); saved = await saving; }
          finally { saving = null; }
          if (identity !== libraryId || current !== catalog || at !== dirty) throw new Error('保存期间参数发生变化，请重新打开比较');
          const patches = [];
          candidate.tables.forEach((next) => {
            if (!grouped.has(next.id)) return;
            const original = current.tables.find((item) => item.id === next.id);
            const existingRows = new Map(original.rows.map((row) => [row.id, row]));
            const rows = next.rows.map((row) => {
              const existing = existingRows.get(row.id);
              if (!existing) return row;
              ['name', 'val', 'description'].forEach((field) => {
                if (existing[field] !== row[field] || matrix.own(existing, field) !== matrix.own(row, field)) patches.push({ sourceTableId: original.id, target: existing, field, value: row[field], present: matrix.own(row, field) });
              });
              return existing;
            });
            if (rows.length !== original.rows.length) patches.push({ sourceTableId: original.id, target: original, field: 'rows', value: rows });
          });
          const operations = patches.map((patch) => ({ ...patch, before: patch.target[patch.field], beforePresent: matrix.own(patch.target, patch.field), present: patch.present !== false }));
          if (operations.length) recordParameterHistory({ kind: 'matrix-patch', tableId: matrix.owner(current.tables, grouped.keys().next().value).id, changes: operations });
          operations.forEach((patch) => { if (patch.present) patch.target[patch.field] = patch.value; else delete patch.target[patch.field]; });
          acceptParameterSave(saved, ++dirty);
          refreshAfterComparison(operations);
          status('比较修改已保存到工作库'); acceptSavedDrafts(); return;
        }
        editedRows.forEach((item) => {
          const table = current.tables.find((entry) => entry.id === item.table.id);
          const { index, before, after } = comparisonEdit(item);
          if (!before) {
            additions.push({ tableId: table.id, row: after, index }); return;
          }
          const target = candidate.tables.find((entry) => entry.id === table.id).rows[index], row = table.rows[index];
          fields.forEach((field) => {
            if (row[field] === after[field]) return;
            changes.push({ tableId: table.id, row, field, before: row[field], beforePresent: Object.prototype.hasOwnProperty.call(row, field), after: after[field] });
            target[field] = after[field];
          });
        });
        additions.sort((a, b) => a.index - b.index);
        additions.forEach((item) => {
          const table = candidate.tables.find((entry) => entry.id === item.tableId);
          table.rows.splice(Math.min(item.index, table.rows.length), 0, item.row);
        });
        // Persist the candidate before touching live rows, so a failed save can still be discarded.
        saving = (async () => {
          const saved = await saveParameterSnapshot(candidate);
          if (identity !== libraryId || current !== catalog || at !== dirty) throw new Error('保存期间原参数表发生变化，请重新打开比较。');
          additions.forEach((item) => {
            const table = catalog.tables.find((entry) => entry.id === item.tableId);
            table.rows.splice(Math.min(item.index, table.rows.length), 0, item.row);
          });
          changes.forEach((change) => { change.row[change.field] = change.after; });
          if (changes.length || additions.length) recordParameterHistory({ kind: 'cell-batch', changes, additions });
          acceptParameterSave(saved, ++dirty);
          refreshAfterComparison(changes, additions);
          status('比较修改已保存到工作库');
        })().finally(() => { saving = null; });
        await saving;
        acceptSavedDrafts();
      } catch (error) {
        queueParameterUpdate(identity, error.parameters);
        message.textContent = '保存失败：' + error.message;
      } finally {
        busy = false; comparisonCommit = false; updateActions();
        if (dirty !== savedGeneration) timer = setTimeout(() => { void flush(false).catch(() => {}); }, 220);
      }
    }
    // Keep the hundred page slots mounted. Only replace text elements when
    // the row changes shape (e.g. a formula becomes a missing variable).
    function writeLabels(parent, offset, parts) {
      for (const [tag, className, text] of parts) {
        let node = parent.children[offset++];
        if (node?.localName !== tag) {
          const next = element(tag, className, text);
          if (node) node.replaceWith(next); else parent.append(next);
        } else {
          if (node.className !== className) node.className = className;
          if (!node.firstChild) node.textContent = text;
          else if (node.firstChild.data !== text) node.firstChild.data = text;
        }
      }
      while (parent.childElementCount > offset) parent.lastElementChild.remove();
    }
    const editTargets = new WeakMap();
    function editComparedItem(event) {
      const { entry, tr, side, item } = editTargets.get(event.currentTarget);
      openEditor(entry, tr, side, item);
    }
    function cell(td, entry, side, tr) {
      const items = entryItems(entry, side), flags = entry.flags;
      items.forEach((item, index) => {
        let content = td.children[index];
        if (!content) { content = element('div', 'parameter-compare-entry'); td.append(content); }
        const missing = !previewReferences.has(item.row) && !item.table.rows.includes(item.row);
        const label = (missing ? '添加 ' : '编辑 ') + item.table.name + ' 的 ' + (item.row.name || '参数');
        let edit = content.firstElementChild;
        if (!edit || editTargets.get(edit)?.missing !== missing) {
          edit = button(label, editComparedItem, missing ? 'plus' : 'edit');
          edit.disabled = busy; edit.classList.add('parameter-compare-edit'); content.replaceChildren(edit);
        } else if (edit.title !== label) {
          edit.title = label; edit.setAttribute('aria-label', label);
        }
        editTargets.set(edit, { entry, tr, side, item, missing });
        if (missing) { writeLabels(content, 1, [['span', 'parameter-compare-missing', '无此变量']]); return; }
        const parts = [];
        const raw = String(item.row.val ?? ''), description = String(item.row.description ?? '');
        const stale = item.raw !== raw || item.name !== item.row.name || item.description !== description;
        if (editedRows.has(item.row)) parts.push(['small', 'parameter-compare-unsaved', '未保存']);
        if (stale) parts.push(['small', 'parameter-compare-pending', '待更新比较']);
        if (items.length > 1) parts.push(['small', '', '第 ' + (item.index + 1) + ' 行']);
        if (item.row.name !== item.name) parts.push(['strong', '', item.row.name || '（无变量名）']);
        parts.push(['div', 'parameter-compare-value' + (flags.value ? ' difference' : ''), stale ? raw || '（空）' : item.error ? '存在异常' : item.value || '（空）']);
        if (!stale && (item.formula || item.error)) {
          parts.push(['small', '', item.formula ? '公式' : '原值']);
          parts.push(['code', 'parameter-compare-raw' + (flags.raw ? ' difference' : ''), item.raw || '（空）']);
        }
        if (description || flags.description) {
          parts.push(['small', '', '说明']);
          parts.push(['div', 'parameter-compare-description' + (flags.description ? ' difference' : ''), description || '（空）']);
        }
        if (!stale && item.error) parts.push(['div', 'parameter-compare-error', item.error]);
        writeLabels(content, 1, parts);
      });
      while (td.childElementCount > items.length) td.lastElementChild.remove();
    }
    function renderEntry(tr, entry) {
      if (!tr.cells.length || tr.classList.contains('editing')) {
        const name = element('th'); name.scope = 'row';
        tr.classList.remove('editing'); tr.replaceChildren(name, element('td'), element('td'));
      }
      tr.dataset.kind = entry.kind; tr.dataset.name = entry.name;
      const parts = [['strong', '', entry.name], ['span', 'parameter-compare-state ' + entry.kind, labels[entry.kind]]];
      if (entry.reasons.length) parts.push(['small', '', entry.reasons.join('、')]);
      writeLabels(tr.cells[0], 0, parts);
      cell(tr.cells[1], entry, 'left', tr); cell(tr.cells[2], entry, 'right', tr);
    }
    let renderedPage = [];
    function render(preserveScroll) {
      applyEditor();
      const restorePosition = preserveScroll && captureComparisonPosition();
      const query = search.value.trim().toLowerCase();
      const differences = onlyDifferent.checked;
      const filtered = !query && !differences ? records
        : records.filter((entry) => (!differences || entry.kind !== 'same') && (!query || entry.name.toLowerCase().includes(query)));
      pageCount = Math.ceil(filtered.length / pageSize);
      page = Math.max(0, Math.min(page, pageCount - 1));
      const start = page * pageSize, shown = filtered.slice(start, start + pageSize);
      // Filtering often leaves all 100 visible entries unchanged. History and
      // explicit refreshes render with preserveScroll and always repaint edits.
      if (!shown.length) {
        const tr = element('tr'), td = element('td', 'parameter-empty'); td.colSpan = 3;
        td.textContent = problem || (query ? '没有匹配的变量' : !records.length ? '两张参数表均无变量' : '没有差异，两张参数表内容相同');
        tr.append(td); body.replaceChildren(tr);
      } else if (preserveScroll || shown.length !== renderedPage.length || shown.some((entry, i) => entry !== renderedPage[i])) {
        if (!renderedPage.length) body.replaceChildren();
        while (body.rows.length > shown.length) body.lastElementChild.remove();
        shown.forEach((entry, index) => renderEntry(body.rows[index] || body.insertRow(), entry));
      }
      renderedPage = shown;
      pageInfo.textContent = filtered.length ? (start + 1) + '-' + (start + shown.length) + ' / ' + filtered.length : '0 / 0';
      updateActions();
      if (restorePosition) restorePosition();
      else scroll.scrollTop = 0;
    }
    function rebuild(preserveScroll, { keepResults = false } = {}) {
      applyEditor();
      const l = draftTable(left.select.value), r = draftTable(right.select.value);
      leftHeading.textContent = leftHeading.title = l ? l.name : '左侧参数表';
      rightHeading.textContent = rightHeading.title = r ? r.name : '右侧参数表';
      problem = !l || !r ? (effectiveTables().length < 2 ? '当前波形库不足两张参数表' : '请选择两张参数表') : l.id === r.id ? '请选择两张不同的参数表' : '';
      if (problem) records = [];
      for (const key of previousRows.keys()) {
        if (problem || (key !== l.id && key !== r.id)) previousRows.delete(key);
      }
      if (!problem) {
        const a = drafts.get(l.id).compared, b = drafts.get(r.id).compared;
        // Pair selection uses the last explicit comparison snapshots, not unapplied draft results.
        // Saving changes the editable rows but not the last explicit comparison.
        if (!keepResults) records = compareTables(a.table, b.table, previousRows);
      }
      if (preserveScroll !== true) page = 0;
      const counts = { same: 0, different: 0, left: 0, right: 0, error: 0 }; records.forEach((entry) => counts[entry.kind]++);
      summary.textContent = problem || '共 ' + records.length + ' 项 · ' + Object.keys(counts).map((key) => labels[key] + ' ' + counts[key]).join(' · ');
      render(preserveScroll === true);
    }
    function onKey(event) {
      if (!overlay.contains(event.target)) return;
      event.stopPropagation();
      if (busy) { event.preventDefault(); return; }
      if (event.key === 'Escape' && !event.isComposing) {
        event.preventDefault();
        if (editor) { applyEditor(); scroll.focus({ preventScroll: true }); } else close();
      }
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.isComposing && editor) { event.preventDefault(); applyEditor(); }
      if (!isTextInput(event.target)) {
        const action = bridge && bridge.historyShortcut ? bridge.historyShortcut(event) : '';
        if (action) { event.preventDefault(); draftHistory(action === 'redo'); }
      }
      if (event.key === 'Tab') {
        const inputs = Array.from(dialog.querySelectorAll('button:not(:disabled),select:not(:disabled),input:not(:disabled),textarea,[tabindex="0"]'));
        if (event.shiftKey && event.target === inputs[0]) { event.preventDefault(); inputs[inputs.length - 1].focus(); }
        else if (!event.shiftKey && event.target === inputs[inputs.length - 1]) { event.preventDefault(); inputs[0].focus(); }
      }
    }
    left.select.addEventListener('change', rebuild); right.select.addEventListener('change', rebuild);
    search.addEventListener('input', () => { page = 0; render(); }); onlyDifferent.addEventListener('change', () => { page = 0; render(); });
    let startedOutside = false, startedInEditor = false;
    overlay.addEventListener('pointerdown', (event) => {
      startedOutside = event.target === overlay;
      startedInEditor = !!editor && editor.tr.contains(event.target) && !!event.target.closest('.parameter-compare-editor');
    });
    overlay.addEventListener('click', (event) => {
      if (busy || !editor || event.target.closest('.parameter-compare-editor, .parameter-compare-edit')) return;
      if (event.detail && startedInEditor) return;
      applyEditor();
    }, true);
    overlay.addEventListener('click', (event) => { if (startedOutside && event.target === overlay) close(); });
    modal = overlay; overlay.append(dialog); document.body.append(overlay);
    function onUnload(event) { if (busy || hasChanges()) { event.preventDefault(); event.returnValue = ''; } }
    global.addEventListener('beforeunload', onUnload);
    global.addEventListener('keydown', onKey, true); rebuild(); lastComparison = comparisonKey(); right.select.focus();
  }
  async function openLinks(documentName, anchor) {
    if (modal || pendingParameterView?.documentName === documentName) return;
    // A later directory switch or a different card supersedes this async load.
    const request = { documentName };
    pendingParameterView = request;
    const identity = bridge.identity();
    const current = () => pendingParameterView === request && !modal && activePage === 'wave' && bridge.identity() === identity;
    let source;
    try {
      await refresh();
      if (!current()) return;
      source = await bridge.source(documentName);
      if (!current()) return;
    } catch (error) {
      if (current()) bridge.status(error.message);
      return;
    } finally {
      if (pendingParameterView === request) pendingParameterView = null;
    }
    let order = linked(source).slice(), presetId = typeof source.parameterPreset === 'string' ? source.parameterPreset : '', dragging = '';
    const initialOrder = order.slice(), initialPreset = presetId;
    const knownTables = new Set(catalog.tables.map(table => table.id));
    // Older documents saved only the table order, so recover only an unambiguous preset.
    if (!Object.prototype.hasOwnProperty.call(source, 'parameterPreset')) {
      const matches = catalog.presets.filter((item) => Array.isArray(item.tableIds)
        && item.tableIds.length === order.length && item.tableIds.every((tableId, index) => tableId === order[index]));
      if (matches.length === 1) presetId = matches[0].id;
    }
    if (!catalog.presets.some((item) => item.id === presetId)) presetId = '';
    const overlay = element('div', 'modal-overlay parameter-modal');
    const dialog = element('div', 'modal-dialog parameter-link-dialog'); dialog.setAttribute('role', 'dialog'); dialog.setAttribute('aria-modal', 'true'); dialog.setAttribute('aria-labelledby', 'parameter-link-title');
    modal = overlay;
    const header = element('div', 'modal-header'); const heading = element('h2', '', '链接参数表'); heading.id = 'parameter-link-title';
    let busy = false;
    function close() {
      if (busy || modal !== overlay) return;
      closeParameterModal(overlay);
      if (anchor && anchor.isConnected) anchor.focus({ preventScroll: true });
    }
    header.append(heading, button('关闭', close, 'close')); dialog.append(header);
    const body = element('div', 'modal-body parameter-link-body');
    const presetBar = element('div', 'parameter-preset-bar'); const presets = element('select'); presets.setAttribute('aria-label', '加载预设');
    function presetOptions() { presets.replaceChildren(new Option('自定义参数表组合', '')); catalog.presets.forEach((item) => presets.add(new Option(item.name, item.id))); presets.value = presetId; }
    presetOptions(); presets.addEventListener('change', () => { presetId = presets.value; const item = catalog.presets.find((entry) => entry.id === presetId); if (item) order = (item.tableIds || []).slice(); renderLists(); });
    const presetSelect = element('span', 'parameter-preset-select');
    presetSelect.append(presets);
    presetBar.append(element('label', '', '加载预设'), presetSelect);
    const message = element('p', 'parameter-status'); message.setAttribute('role', 'status');
    function checkCatalog(action, selected) {
      if (modal !== overlay || identity !== libraryId || bridge.identity() !== identity) throw new Error('波形库已切换，请重新打开链接参数表');
      const latest = pendingCatalog?.catalog || catalog;
      if (selected && action !== 'add') {
        const live = (latest.presets || []).find(item => item.id === selected.id);
        if (!live) throw new Error('此预设已在其他窗口删除，请取消后重新打开');
        if (action === 'apply' ? !sameParameterValue(selected.tableIds, live.tableIds) : !sameParameterValue(selected, live)) {
          throw new Error('此预设已在其他窗口修改，请取消后重新打开');
        }
      }
      if (action === 'rename' || action === 'delete') return;
      const tables = new Set((latest.tables || []).map(table => table.id));
      const removed = order.find(key => knownTables.has(key) && !tables.has(key));
      if (removed) throw new Error('参数表“' + (effectiveTable(removed)?.name || removed) + '”已删除，请移除该项或重新打开');
    }
    async function savePreset(action, name) {
      if (pendingCatalog) rebasePendingCatalog();
      const current = catalog, at = dirty, candidate = clone(current);
      const item = candidate.presets.find(entry => entry.id === presetId);
      let nextId = presetId;
      if (action === 'add') {
        nextId = id();
        candidate.presets.push({ id: nextId, name, tableIds: order.slice() });
      } else if (action === 'delete') {
        candidate.presets = candidate.presets.filter(entry => entry !== item);
        nextId = '';
      } else if (action === 'rename') item.name = name;
      else item.tableIds = order.slice();
      validate(candidate);
      // Keep failed writes out of the live catalog and the autosave queue.
      saving = (async () => {
        const saved = await bridge.save(candidate, current.revision);
        if (identity !== libraryId || current !== catalog || at !== dirty) throw new Error('保存期间参数目录已变更，请重新打开');
        catalog.presets = candidate.presets;
        presetId = nextId;
        parameterRedoStack = [];
        acceptParameterSave(saved, ++dirty);
        invalidate(); notifyParameterHistory();
      })().finally(() => { saving = null; });
      await saving;
      catalog.tables.forEach(table => knownTables.add(table.id));
      presetOptions(); renderLists();
      message.textContent = '预设已保存';
    }
    async function linkAction(action) {
      if (busy) return;
      message.textContent = '';
      const selected = catalog.presets.find(entry => entry.id === presetId);
      if (!selected && action !== 'add' && action !== 'apply') { message.textContent = '请先选择一个预设'; return; }
      let name;
      if (action === 'add' || action === 'rename') {
        name = namePrompt('预设名称', action === 'rename' ? selected.name : '');
        if (!name) return;
      }
      if (action === 'delete' && !global.confirm('删除预设“' + selected.name + '”？不会取消波形已加载的参数表。')) return;
      const focus = document.activeElement;
      busy = body.inert = apply.disabled = true;
      try {
        await flush();
        if (action !== 'apply') {
          queueParameterUpdate(identity, await bridge.load());
          checkCatalog(action, selected);
          return await savePreset(action, name);
        }
        await bridge.bind(documentName, order, presetId, (parsed, parameters) => {
          queueParameterUpdate(identity, parameters);
          checkCatalog(action, selected);
          const currentId = typeof parsed.parameterPreset === 'string' ? parsed.parameterPreset : '';
          const matches = (ids, key) => currentId === key && sameParameterValue(linked(parsed), ids);
          if (!matches(initialOrder, initialPreset) && !matches(order, presetId)) {
            throw new Error('此图的参数表链接已在其他窗口修改，未覆盖，请取消后重新打开');
          }
        });
      } catch (error) {
        message.textContent = queueParameterUpdate(identity, error.parameters)
          ? '参数目录已在其他窗口修改，请取消后重新打开' : error.message;
        message.scrollIntoView({ block: 'nearest' });
        return;
      } finally {
        busy = body.inert = apply.disabled = false;
        if (dialog.contains(focus)) focus.focus({ preventScroll: true });
      }
      close();
    }
    presetBar.append(button('添加预设', () => linkAction('add'), 'plus'));
    presetBar.append(button('修改预设名称', () => linkAction('rename'), 'edit'));
    presetBar.append(button('保存当前顺序到预设', () => linkAction('order')));
    presetBar.append(button('删除预设', () => linkAction('delete'), 'trash'));
    body.append(presetBar);
    const columns = element('div', 'parameter-link-columns'); const available = element('section'); const selected = element('section');
    available.append(element('h3', '', '参数表')); selected.append(element('h3', '', '加载顺序 · 上方优先'));
    const search = element('input', 'parameter-search'); search.placeholder = '搜索参数表'; search.setAttribute('aria-label', '搜索参数表'); available.append(search);
    const choices = element('div', 'parameter-choices'), priority = element('div', 'parameter-priority'); available.append(choices); selected.append(priority); columns.append(available, selected); body.append(columns, message);
    function move(from, to) { if (to < 0 || to >= order.length || from === to) return; order.splice(to, 0, order.splice(from, 1)[0]); renderLists(); }
    function openTableButton(table) {
      const open = button(table ? '单独打开参数表：' + table.name : '参数表已删除，无法单独打开', async (event) => {
        event.preventDefault(); event.stopPropagation();
        open.disabled = true; message.textContent = '';
        try { await bridge.openTable(table.id); }
        catch (error) { message.textContent = error.message; }
        finally { open.disabled = false; }
      }, 'external');
      open.classList.add('parameter-link-open'); open.disabled = !table;
      if (table) open.dataset.tableId = table.id;
      open.addEventListener('dragstart', (event) => { event.preventDefault(); event.stopPropagation(); });
      return open;
    }
    function renderLists() {
      const focused = document.activeElement;
      const focusRow = focused && focused.closest('.parameter-priority-row');
      const focusId = focusRow ? focusRow.dataset.tableId : focused && focused.dataset.tableId;
      const focusLabel = focused && focused.getAttribute('aria-label');
      choices.replaceChildren(); priority.replaceChildren();
      effectiveTables().filter((table) => (folderPath(table.parentId) + table.name).toLowerCase().includes(search.value.toLowerCase())).forEach((table) => {
        const row = element('div', 'parameter-choice-row');
        const label = element('label', 'parameter-choice'); const check = element('input'); check.type = 'checkbox'; check.checked = order.includes(table.id); check.setAttribute('aria-label', table.name);
        check.dataset.tableId = table.id;
        check.addEventListener('change', () => { order = order.filter((entry) => entry !== table.id); if (check.checked) order.push(table.id); renderLists(); });
        const caption = element('span'); caption.append(element('strong', '', table.name), element('small', '', folderPath(table.parentId) || '根目录')); label.append(check, caption);
        row.append(label, openTableButton(table)); choices.append(row);
      });
      if (!choices.childNodes.length) choices.append(element('p', 'parameter-empty', '没有匹配的参数表'));
      order.forEach((tableId, index) => {
        const table = effectiveTable(tableId); const row = element('div', 'parameter-priority-row'); row.draggable = true; row.dataset.tableId = tableId;
        row.addEventListener('dragstart', (event) => { dragging = tableId; event.dataTransfer.setData('text/plain', tableId); event.dataTransfer.effectAllowed = 'move'; });
        row.addEventListener('dragover', (event) => { if (dragging) { event.preventDefault(); row.classList.add('drop-target'); } });
        row.addEventListener('dragleave', () => row.classList.remove('drop-target'));
        row.addEventListener('drop', (event) => { event.preventDefault(); row.classList.remove('drop-target'); const from = order.indexOf(dragging); if (from >= 0) move(from, index); dragging = ''; });
        row.addEventListener('dragend', () => { dragging = ''; priority.querySelectorAll('.drop-target').forEach((node) => node.classList.remove('drop-target')); });
        const handle = button('拖动改变优先级', () => {}, 'grip'); handle.tabIndex = -1; const name = element('span', 'parameter-priority-name', (index + 1) + '. ' + (table ? table.name : '参数表已删除'));
        if (!table) name.classList.add('error');
        const up = button('提高优先级', () => move(index, index - 1), 'up'); up.disabled = index === 0;
        const down = button('降低优先级', () => move(index, index + 1), 'down'); down.disabled = index === order.length - 1;
        row.append(handle, name, up, down, button('取消加载', () => { order.splice(index, 1); renderLists(); }, 'close'), openTableButton(table)); priority.append(row);
      });
      if (!order.length) priority.append(element('p', 'parameter-empty', '未加载参数表'));
      if (focusId) {
        const area = focusRow ? priority : choices;
        const nextRow = Array.from(area.querySelectorAll('[data-table-id]')).find((item) => item.dataset.tableId === focusId);
        const control = focusRow && nextRow
          ? Array.from(nextRow.querySelectorAll('button:not(:disabled)')).find((item) => item.getAttribute('aria-label') === focusLabel) || nextRow.querySelector('button:not(:disabled):not([tabindex="-1"])')
          : nextRow;
        (control || area.querySelector('input,button:not(:disabled):not([tabindex="-1"])') || presets).focus({ preventScroll: true });
      }
    }
    search.addEventListener('input', renderLists); renderLists(); dialog.append(body);
    const footer = element('div', 'modal-footer'); const apply = button('应用', () => linkAction('apply'));
    apply.classList.add('modal-btn-primary'); footer.append(button('取消', close), apply); dialog.append(footer); overlay.append(dialog); document.body.append(overlay);
    let startedOutside = false;
    overlay.addEventListener('pointerdown', (event) => { startedOutside = event.target === overlay; });
    overlay.addEventListener('click', (event) => { if (startedOutside && event.target === overlay) close(); });
    overlay.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.isComposing) return;
      if (event.key === 'Escape') { event.preventDefault(); close(); }
      if (event.key === 'Tab') {
        const controls = Array.from(dialog.querySelectorAll('button:not(:disabled),select,input')).filter((node) => node.tabIndex !== -1);
        if (event.shiftKey && document.activeElement === controls[0]) { event.preventDefault(); controls[controls.length - 1].focus(); }
        else if (!event.shiftKey && document.activeElement === controls[controls.length - 1]) { event.preventDefault(); controls[0].focus(); }
      }
    }); presets.focus();
  }
  function mount(api) {
    bridge = api;
    if (!global.name) global.name = 'vwd-reference-' + referenceClientId;
    try {
      const key = 'vwd-reference-window-family:' + global.location.pathname;
      referenceWindowFamily = global.sessionStorage.getItem(key) || referenceClientId;
      global.sessionStorage.setItem(key, referenceWindowFamily);
    } catch (_) { /* Cross-tab highlighting still works when session storage is unavailable. */ }
    standaloneTableId = api.singleTableId || '';
    standaloneLoading = !!standaloneTableId;
    if (standaloneTableId) {
      activePage = 'parameters';
      document.body.classList.add('parameter-page-active', 'single-parameter-view');
      $('parameter-workspace').hidden = false;
      document.querySelector('.app > main.main').hidden = true;
    }
    global.addEventListener('keydown', (event) => {
      if (activePage !== 'parameters' || modal || event.target.closest('.modal-overlay')) return;
      event.stopPropagation();
      if (event.key === 'Tab' && !event.defaultPrevented && !event.ctrlKey && !event.altKey && !event.metaKey) {
        activeMatrixView?.prepareTab(event.target, event.shiftKey);
        const previous = event.target;
        requestAnimationFrame(() => {
          if (document.activeElement !== previous) revealParameterControl(document.activeElement);
        });
      }
      if (!event.isComposing && event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey
          && event.target.matches('[data-parameter-field]:not([data-parameter-field="description"])')) {
        event.preventDefault(); event.target.blur(); return;
      }
      if (event.key === 'Escape' && !event.isComposing && isTextInput(event.target)) {
        if (activeCellEdit && activeCellEdit.input === event.target) {
          const edit = activeCellEdit; activeCellEdit = null;
          event.target.value = edit.original !== undefined ? edit.original : String(edit.row[edit.field] ?? '');
          notifyParameterHistory();
        }
        const line = event.target.closest('tbody tr');
        if (line) {
          event.preventDefault();
          const target = line.querySelector('.parameter-row-select:not(:disabled)') || line.closest('.parameter-reference-section')?.querySelector('.parameter-reference-name');
          if (target) {
            target.focus({ preventScroll: true });
            revealParameterControl(target);
          } else event.target.blur();
        }
      }
      if (event.key === 'Escape' && !event.isComposing && !isTextInput(event.target)
          && $('parameter-workspace').classList.contains('parameter-matrix-fullscreen')) {
        event.preventDefault(); $('parameter-workspace').querySelector('.parameter-matrix-fullscreen-toggle').click(); return;
      }
      if (event.isComposing) return;
      if (isTextInput(event.target) && !event.target.matches('[data-parameter-field]')) return;
      const action = bridge.historyShortcut ? bridge.historyShortcut(event) : '';
      if (action === 'undo' || action === 'redo') { event.preventDefault(); applyParameterHistory(action === 'redo'); return; }
      if (isTextInput(event.target)) return;
      if (!event.altKey && !event.shiftKey && (event.ctrlKey || event.metaKey)
          && /^[cv]$/i.test(event.key) && clipboardContext(event.target)) {
        bridge.prepareClipboardTarget?.(event);
        return;
      }
      if (event.key === 'Delete' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
          && event.target.closest('#parameter-workspace')) { event.preventDefault(); deleteSelectedRow(); }
    }, true);
    global.addEventListener('copy', onClipboardEvent, true);
    global.addEventListener('paste', onClipboardEvent, true);
    $('wave-directory-tab').addEventListener('click', () => { void switchPage('wave'); });
    $('parameter-directory-tab').addEventListener('click', () => { void switchPage('parameters'); });
    $('parameter-add-table').addEventListener('click', addTable);
    $('parameter-toggle-all').addEventListener('click', () => {
      const all = ['', ...catalog.directories.map((dir) => dir.id)]; const collapse = all.every((entry) => expanded.has(entry));
      all.forEach((entry) => collapse ? expanded.delete(entry) : expanded.add(entry));
      $('parameter-toggle-all').textContent = collapse ? '全部展开' : '全部收起'; renderTree();
    });
    document.querySelector('.app > main.main').id = 'wave-workspace';
    const tooltip = element('div', 'parameter-tooltip'); tooltip.hidden = true; tooltip.setAttribute('role', 'tooltip'); document.body.append(tooltip);
    let tooltipTimer = null;
    function showHint(target, hint, x, y) {
      tooltip.hidden = false; tooltip.textContent = hint;
      tooltip.style.left = '8px'; tooltip.style.top = '8px';
      const bounds = tooltip.getBoundingClientRect();
      // An editor closing under the pointer can expose the previous hint
      // over the next cell. Keep long hints scrollable outside text editing.
      const wave = target.closest('#wave-container, .wave-document-card, .wave-text-edit-overlay');
      tooltip.style.pointerEvents = wave && (target.closest('.text-edit-mode, .wave-text-edit-overlay')
        || tooltip.scrollHeight <= tooltip.clientHeight) ? 'none' : '';
      tooltip.style.left = Math.max(8, Math.min(x + 12, innerWidth - bounds.width - 8)) + 'px';
      tooltip.style.top = Math.max(8, Math.min(y + 18, innerHeight - bounds.height - 8)) + 'px';
    }
    // A column jump may rebind the same text node without a mouseover.
    // Observe just the hovered label, including a literal becoming a formula.
    let hoverX, hoverY;
    const hintChanges = new MutationObserver(([record]) => {
      const node = record.target;
      clearTimeout(tooltipTimer);
      tooltip.hidden = true;
      if (!node.dataset.parameterHint) return;
      tooltipTimer = setTimeout(() => {
        if (node.isConnected && node.matches(':hover') && node.dataset.parameterHint) {
          showHint(node, node.dataset.parameterHint, hoverX, hoverY);
        }
      }, 80);
    });
    document.addEventListener('mouseover', (event) => {
      clearTimeout(tooltipTimer);
      hintChanges.disconnect();
      if (tooltip.contains(event.target)) return;
      const label = event.target.closest('.wave-data-text');
      if (label) {
        hoverX = event.clientX;
        hoverY = event.clientY;
        hintChanges.observe(label, { attributeFilter: ['data-parameter-hint'] });
      }
      let hint = ''; const target = event.target.closest('[data-parameter-hint], input, textarea, .cm-parameter');
      if (target) {
        hint = target.dataset.parameterHint || '';
        const value = target.value || target.textContent || '';
        if (!hint && mayHaveExpression(value) && !target.closest('#parameter-workspace, .parameter-modal')) {
          try { hint = details(value, bridge.currentSource()); } catch (_) { /* Invalid JSON stays editable. */ }
        }
      }
      if (hint) showHint(target, hint, event.clientX, event.clientY);
      else if (tooltip.style.pointerEvents === 'none') tooltip.hidden = true;
      else tooltipTimer = setTimeout(() => { tooltip.hidden = true; }, 120);
    });
    function clearHint() {
      hintChanges.disconnect();
      clearTimeout(tooltipTimer);
      tooltip.hidden = true;
    }
    // Leaving the document has no following mouseover to retire the hint.
    document.addEventListener('mouseout', (event) => {
      if (!event.relatedTarget) clearHint();
    }, true);
    global.addEventListener('blur', clearHint);
    document.addEventListener('pointerdown', (event) => {
      if (!tooltip.contains(event.target)) clearHint();
      if (referenceHighlight && event.target.closest('#wave-workspace')
          && !event.target.closest('[data-parameter-references], button, input, textarea, path, use, text, .wave-cell-hit-target')) clearReferenceHighlight();
    }, true);
    global.addEventListener('focus', () => { if (referenceRefresh) referenceRefresh(); });
    global.addEventListener('beforeunload', (event) => { if (pendingParameterChanges()) { event.preventDefault(); event.returnValue = ''; } });
    document.addEventListener('focusout', () => { queueMicrotask(applyPendingCatalog); });
    if (global.location.protocol === 'file:') {
      let lastNotice = '';
      const checkRevision = () => {
        if (document.hidden || !libraryId) return;
        let revision;
        try { revision = Number(global.localStorage.getItem(revisionKey())); }
        catch (_) { return; }
        const notice = libraryId + ':' + revision;
        if (notice === lastNotice || !Number.isSafeInteger(revision)) return;
        lastNotice = notice;
        if (revision > catalog.revision) void syncParameterCatalog(libraryId, revision);
      };
      // A file tab can share storage but miss both the broadcast and storage
      // event. Check only the revision, never poll the SQLite contents.
      global.addEventListener('focus', checkRevision);
      document.addEventListener('visibilitychange', checkRevision);
      let revisionTimer = global.setInterval(checkRevision, 1000);
      global.addEventListener('pagehide', () => { clearInterval(revisionTimer); revisionTimer = null; });
      global.addEventListener('pageshow', () => {
        if (!revisionTimer) revisionTimer = global.setInterval(checkRevision, 1000);
      });
    }
    global.addEventListener('pagehide', () => {
      referenceChannel?.close(); referenceChannel = null;
      channel?.close(); channel = null;
    });
    global.addEventListener('pageshow', (event) => {
      if (!event.persisted) return;
      connectParameterChannels();
      // Changes sent while this document was frozen are not replayed. Use
      // the normal merge queue so a draft or comparison is never overwritten.
      void syncParameterCatalog(libraryId);
    });
    connectParameterChannels();
    renderTree(); renderTable();
  }

  function connectParameterChannels() {
    try {
      referenceChannel = new BroadcastChannel('vwd-parameter-navigation:' + global.location.pathname);
      referenceChannel.onmessage = (event) => {
        const data = event.data;
        if (!data || data.libraryId !== libraryId || data.clientId === referenceClientId) return;
        const pending = referenceRequests.get(data.requestId);
        if (pending) pending(data);
        if (data.type === 'revealed' && data.recipient === referenceClientId && data.requestId === lastReferenceJumpId) {
          status(data.active ? '已激活并定位到波形图：' + data.title
            : '已高亮波形图“' + data.title + '”；浏览器未允许自动激活，请切换到该标签页');
          return;
        }
        if (!data.target || data.target.libraryId !== libraryId) return;
        const rank = bridge.referenceTargetRank(data.target.waveId);
        if (data.type === 'probe' && rank >= 0) {
          sendReferenceMessage(Object.assign(referenceWindowInfo(), { type: 'candidate', requestId: data.requestId, rank, visible: document.visibilityState === 'visible' }));
        } else if (data.type === 'reveal' && data.recipient === referenceClientId && rank >= 0) {
          sendReferenceMessage({ type: 'accepted', requestId: data.requestId });
          global.focus();
          void revealReference(data.target).then(() => {
            sendReferenceMessage({ type: 'revealed', requestId: data.requestId, recipient: data.clientId,
              title: data.title || data.target.waveId, active: document.visibilityState === 'visible' && document.hasFocus() });
          }).catch((error) => {
            referenceError(error);
            sendReferenceMessage({ type: 'failed', recipient: data.clientId, message: error.message });
          });
        }
      };
      referenceChannel.addEventListener('message', (event) => {
        const data = event.data;
        if (data && data.libraryId === libraryId && data.type === 'failed' && data.recipient === referenceClientId) status('跳转失败：' + data.message, true);
      });
    } catch (_) { /* Without cross-tab messaging, navigation stays in the current tab. */ }
    try {
      channel = new BroadcastChannel('vwd-parameters:' + global.location.pathname);
      channel.onmessage = (event) => {
        const data = event.data;
        if (data && queueParameterUpdate(data.libraryId, data.catalog)) applyPendingCatalog();
      };
    } catch (_) { /* Explicit refresh on opening either parameter surface remains available. */ }
  }
  function finishSingleLoad(error) {
    standaloneLoading = false; standaloneError = error || '';
    renderTable();
    if (error) status(error, true);
  }
  global.VisualWaveDromParameters = { mount, setCatalog, finishSingleLoad, getCatalog: () => clone(rejectedCatalog || catalog), getLoadError: () => catalogLoadError, getRevision: () => generation, evaluate, resolve, text, details, diagnostics, decorate, decorateText, resolveName,
    revealReference, clearReferenceHighlight, matchesReference, referenceWindowInfo,
    openLinks, flush, refresh, page: () => activePage, pending: pendingParameterChanges,
    historyState: parameterHistoryState, undo: () => applyParameterHistory(false), redo: () => applyParameterHistory(true) };
})(window);
