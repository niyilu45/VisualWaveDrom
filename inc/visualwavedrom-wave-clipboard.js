(function (root, factory) {
  'use strict';
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.VisualWaveDromWaveClipboard = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';
  const format = 'VisualWaveDrom.WaveSelection';
  const mime = 'application/x-visualwavedrom-wave-selection+json';
  const maxSize = 16 * 1024 * 1024;
  const nodeIds = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const clone = value => JSON.parse(JSON.stringify(value));

  function nodeExpansionError(endpoints) {
    // Endpoints on the same signal share one padded node string.
    const growth = new Map();
    for (const [signal, col] of endpoints) {
      const extra = col + 1 - (signal.node?.length || 0);
      growth.set(signal, Math.max(growth.get(signal) || 0, extra));
    }
    let count = 0;
    for (const extra of growth.values()) count += extra;
    return Number.isSafeInteger(count) && count <= maxSize
      ? '' : '连接端点需生成的占位符过多，请将所需片段复制到新图开头再连接';
  }

  function signalsIn(source) {
    const rows = [];
    function visit(items) {
      (items || []).forEach(item => {
        if (Array.isArray(item)) visit(item);
        else if (item && typeof item === 'object') rows.push(item);
      });
    }
    visit(source.signal);
    return rows;
  }

  function connectionParts(edge) {
    if (typeof edge !== 'string') return null;
    const words = edge.match(/^(\s*)(\S+)([\s\S]*)$/);
    const token = words && words[2].match(/^([^a-zA-Z0-9]*)([a-zA-Z0-9])([^a-zA-Z0-9]+)([a-zA-Z0-9])$/);
    return token ? { leading: words[1], prefix: token[1], from: token[2], arrow: token[3], to: token[4], suffix: words[3] } : null;
  }

  function cloneConnections(connections) {
    return Array.isArray(connections) ? clone(connections) : [];
  }

  function collectConnections(source, block) {
    if (!Array.isArray(source.edge) || !source.edge.length) return [];
    const endpoints = new Map(), duplicates = new Set();
    signalsIn(source).forEach((signal, row) => {
      for (const match of String(signal.node || '').matchAll(/[a-zA-Z0-9]/g)) {
        const id = match[0], col = match.index;
        if (endpoints.has(id)) duplicates.add(id);
        endpoints.set(id, { row, col });
      }
    });
    const inside = point => point && point.row >= block.startRow && point.row <= block.endRow
      && point.col >= block.start && point.col <= block.end + 1;
    const relative = point => ({ row: point.row - block.startRow, col: point.col - block.start });
    return source.edge.flatMap((edge, index) => {
      const parsed = connectionParts(edge);
      if (!parsed || duplicates.has(parsed.from) || duplicates.has(parsed.to)) return [];
      const from = endpoints.get(parsed.from), to = endpoints.get(parsed.to);
      if (!inside(from) || !inside(to) || from.row === to.row && from.col === to.col) return [];
      const option = source.edgeOptions && source.edgeOptions[index];
      return [{ edge, from: relative(from), to: relative(to), option: option && typeof option === 'object' && !Array.isArray(option) ? clone(option) : null }];
    });
  }

  function repeatConnections(connections, columns, count, rowCount) {
    if (!connections || !connections.length) return [];
    // Each tile needs at least one distinct starting endpoint.
    if (count * (rowCount || 1) > nodeIds.length) {
      throw new Error('连接端点标识已用完，未粘贴波形或连接线');
    }
    const repeated = [];
    for (let row = 0; row < (rowCount || 1); row++) for (let index = 0; index < count; index++) {
      cloneConnections(connections).forEach(connection => {
        for (const point of [connection.from, connection.to]) { point.row += row; point.col += index * columns; }
        repeated.push(connection);
      });
    }
    return repeated;
  }

  function pasteConnections(source, connections, startRow, startCol) {
    if (!connections || !connections.length) return 0;
    const rows = signalsIn(source), used = new Set(), counts = new Map(), plans = new Map(), additions = [];
    rows.forEach(signal => {
      for (const match of String(signal.node || '').matchAll(/[a-zA-Z0-9]/g)) {
        used.add(match[0]); counts.set(match[0], (counts.get(match[0]) || 0) + 1);
      }
    });
    (Array.isArray(source.edge) ? source.edge : []).forEach(edge => {
      const parsed = connectionParts(edge);
      if (parsed) { used.add(parsed.from); used.add(parsed.to); }
    });
    function endpoint(point) {
      const row = startRow + point.row, col = startCol + point.col, key = row + ':' + col;
      if (plans.has(key)) return plans.get(key).id;
      let id = String(rows[row].node || '')[col];
      if (/[a-zA-Z0-9]/.test(id || '')) {
        if (counts.get(id) !== 1) throw new Error('目标波形的连接端点标识重复，无法粘贴连接线');
      } else {
        id = Array.from(nodeIds).find(candidate => !used.has(candidate));
        if (!id) throw new Error('连接端点标识已用完，未粘贴波形或连接线');
        used.add(id);
      }
      plans.set(key, { row, col, id });
      return id;
    }
    for (const connection of connections) {
      const parsed = connectionParts(connection.edge);
      if (!parsed || !rows[startRow + connection.from.row] || !rows[startRow + connection.to.row]) continue;
      const from = endpoint(connection.from), to = endpoint(connection.to);
      additions.push({ edge: parsed.leading + parsed.prefix + from + parsed.arrow + to + parsed.suffix, option: connection.option ? clone(connection.option) : null });
    }
    if (!additions.length) return 0;
    const error = nodeExpansionError(Array.from(plans.values(), ({ row, col }) => [rows[row], col]));
    if (error) throw new Error(error);
    // Allocate every endpoint first: a full node pool must not leave half a paste.
    plans.forEach(({ row, col, id }) => {
      const node = String(rows[row].node || '').padEnd(col + 1, '.');
      rows[row].node = node.slice(0, col) + id + node.slice(col + 1);
    });
    const edges = Array.isArray(source.edge) ? source.edge.slice() : [];
    const options = Array.isArray(source.edgeOptions) ? source.edgeOptions.slice() : [];
    additions.forEach(addition => {
      while (options.length < edges.length) options.push(null);
      options[edges.length] = addition.option;
      edges.push(addition.edge);
    });
    source.edge = edges;
    if (options.some(Boolean)) source.edgeOptions = options;
    return additions.length;
  }

  function prepare(value) {
    if (!value || value.format !== format || value.version !== 1
        || !Number.isSafeInteger(value.columns) || value.columns < 1 || value.columns > maxSize
        || !Array.isArray(value.rows) || !value.rows.length || value.rows.length > 4096
        || value.rows.length * value.columns > maxSize) return null;
    const rows = [];
    for (const row of value.rows) {
      if (!row || typeof row.text !== 'string' || row.text.length !== value.columns
          || /[\x00-\x20\x7f]/.test(row.text) || !Array.isArray(row.dataSlots)
          || row.dataSlots.length > value.columns) return null;
      let lastOffset = -1;
      let ordered = true;
      const dataSlots = [];
      for (const slot of row.dataSlots) {
        if (!slot || !Number.isSafeInteger(slot.offset) || slot.offset < 0 || slot.offset >= value.columns
            || slot.offset === lastOffset || !/[2-9=]/.test(row.text[slot.offset])) return null;
        if (slot.offset < lastOffset) ordered = false;
        lastOffset = slot.offset;
        // Only explicitly marked numeric literals regain number type on paste.
        // Old clients can still display the exact digits as an ordinary label.
        if (slot.numeric === true) {
          if (typeof slot.value !== 'string' || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(slot.value)) return null;
          dataSlots.push({ offset: slot.offset, value: slot.value, numeric: true });
          continue;
        }
        const label = slot.value ?? '';
        if (slot.labelJson == null && (typeof label === 'string' || typeof label === 'boolean' || Number.isFinite(label))) {
          dataSlots.push({ offset: slot.offset, value: label });
          continue;
        }
        try {
          const encoded = JSON.stringify(label);
          const copy = { offset: slot.offset, value: JSON.parse(encoded) };
          if (slot.labelJson != null) {
            if (!Array.isArray(copy.value) || typeof slot.labelJson !== 'string'
                || JSON.stringify(JSON.parse(slot.labelJson)) !== encoded) return null;
            copy.labelJson = slot.labelJson;
          }
          dataSlots.push(copy);
        }
        catch (_error) { return null; }
      }
      // Paste walks these slots in column order. Accept out-of-order input
      // from other clients, but never accept two labels for the same column.
      if (!ordered) {
        dataSlots.sort((a, b) => a.offset - b.offset);
        if (dataSlots.some((slot, i) => i && slot.offset === dataSlots[i - 1].offset)) return null;
      }
      rows.push({ text: row.text, dataSlots });
    }
    const result = { format, version: 1, columns: value.columns, rows };
    if (value.connections !== undefined) {
      if (!Array.isArray(value.connections)) return null;
      const inside = point => point && Number.isSafeInteger(point.row) && point.row >= 0 && point.row < rows.length
        && Number.isSafeInteger(point.col) && point.col >= 0 && point.col <= value.columns;
      for (const connection of value.connections) {
        if (!connection || !connectionParts(connection.edge) || !inside(connection.from) || !inside(connection.to)
            || connection.from.row === connection.to.row && connection.from.col === connection.to.col
            || connection.option != null && (typeof connection.option !== 'object' || Array.isArray(connection.option))) return null;
      }
      try { if (value.connections.length) result.connections = cloneConnections(value.connections); }
      catch (_error) { return null; }
    }
    try {
      const text = JSON.stringify(result);
      return text.length <= maxSize ? { payload: result, text } : null;
    }
    catch (_error) { return null; }
  }

  function normalize(value) {
    return prepare(value)?.payload || null;
  }

  function parse(text) {
    if (typeof text !== 'string' || text.length > maxSize) return null;
    try { return normalize(JSON.parse(text)); } catch (_error) { return null; }
  }

  function create(onReceive) {
    const name = 'visualwavedrom-wave-selection-v1';
    const sender = Math.random().toString(36).slice(2) || '0';
    let latest = null;
    let revision = '';
    let channel = null;
    let inbox = null;
    let pending = '';
    let retry = null;
    const sources = new Set();

    function post(message, target) {
      if (!channel) return;
      let direct;
      try {
        if (target) direct = new root.BroadcastChannel(name + ':' + target);
        (direct || channel).postMessage({ ...message, sender });
      } catch (_error) { /* System clipboard remains available. */ }
      finally { if (direct) direct.close(); }
    }
    function cancelFetch() {
      clearTimeout(retry);
      retry = null;
      pending = '';
      sources.clear();
    }
    function fetchNext() {
      const peer = sources.values().next().value;
      if (!peer) return cancelFetch();
      sources.delete(peer);
      // Another tab can supply the same snapshot if the first one closes.
      retry = setTimeout(fetchNext, 1000);
      post({ type: 'fetch', revision: pending }, peer);
    }
    function request() {
      post({ type: 'request', offers: true, revision });
    }
    function receive(event) {
      const message = event.data;
      if (!channel || !message || !message.sender || message.sender === sender) return;
      if (message.type === 'request') {
        if (!latest) return;
        // Older tabs expect a broadcast. New tabs fetch just one private copy.
        if (!message.offers) post({ type: 'selection', revision, payload: latest });
        else if (revision > message.revision) post({ type: 'offer', revision }, message.sender);
        return;
      }
      const next = message.revision;
      if (typeof next !== 'string' || !/^[0-9a-z]{10}-\d{8}-[0-9a-z]*$/.test(next)) return;
      if (message.type === 'fetch') {
        if (latest && revision >= next) post({ type: 'selection', revision, payload: latest }, message.sender);
        return;
      }
      if (next <= revision || next < pending) return;
      if (message.type === 'offer') {
        if (next > pending) cancelFetch();
        pending = next;
        sources.add(message.sender);
        if (retry === null) fetchNext();
        return;
      }
      if (message.type !== 'selection') return;
      const payload = normalize(message.payload);
      if (!payload) return;
      cancelFetch();
      latest = payload;
      revision = next;
      if (onReceive) onReceive(payload);
    }
    try {
      channel = new root.BroadcastChannel(name);
      inbox = new root.BroadcastChannel(name + ':' + sender);
      channel.addEventListener('message', receive);
      inbox.addEventListener('message', receive);
      request();
    } catch (_error) { close(); }
    function publish(rows, connections, options) {
      const prepared = prepare({ format, version: 1, columns: rows[0] && rows[0].text.length, rows, connections });
      if (!prepared) return null;
      const { payload } = prepared;
      // Advance the last observed v1 timestamp even with coarse or resetting clocks.
      const previous = parseInt((pending || revision).slice(0, 10), 36) || 0;
      const stamp = Math.max(Date.now(), previous + 1);
      cancelFetch();
      latest = payload;
      revision = stamp.toString(36).padStart(10, '0') + '-00000001-' + sender;
      post({ type: 'selection', revision, payload });
      return options?.includeText ? prepared : payload;
    }
    function close() {
      cancelFetch();
      if (inbox) inbox.close();
      if (channel) channel.close();
      inbox = channel = null;
    }
    if (root.addEventListener) {
      root.addEventListener('pagehide', event => { if (!event.persisted) close(); });
      root.addEventListener('pageshow', event => { if (event.persisted) request(); });
    }
    return { publish, close };
  }
  return { create, parse, normalize, mime, maxSize, nodeExpansionError, collectConnections, pasteConnections, cloneConnections, repeatConnections };
}));
