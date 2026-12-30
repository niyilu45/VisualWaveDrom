(function (root) {
  'use strict';

  async function packBlob(raw, text, compress) {
    if (compress) {
      const gzip = await new Response(raw.stream().pipeThrough(new CompressionStream('gzip'))).blob();
      if (gzip.size < raw.size) return { blob: gzip, bytes: gzip.size, gzip: true, text };
    }
    return { blob: raw, bytes: raw.size, gzip: false, text };
  }

  // One worker per large snapshot. Only the page can commit it to storage
  // after checking that the undo entry still belongs to the current history.
  if (typeof window === 'undefined') {
    const parts = [];
    let received = 0;
    root.onmessage = async ({ data }) => {
      try {
        if (typeof data === 'string') {
          parts.push(new Blob([data]));
          received += data.length;
          return;
        }
        if (data.length !== received) return root.postMessage(null);
        root.postMessage(await packBlob(new Blob(parts), true, data.compress));
      } catch { root.postMessage(null); }
    };
    return;
  }

  const workerUrl = root.document.currentScript?.src;
  async function packLargeText(content, compress) {
    let worker, timer, failed = false;
    try {
      worker = new Worker(workerUrl);
      const result = new Promise(resolve => {
        const fail = () => { failed = true; resolve(null); };
        worker.onmessage = ({ data }) => data ? resolve(data) : fail();
        worker.onmessageerror = fail;
        worker.onerror = event => { event.preventDefault(); fail(); };
        timer = setTimeout(fail, 15000);
      });
      // Posting a whole multi-megabyte string can itself block a frame.
      let deadline = performance.now() + 4;
      for (let start = 0; start < content.length;) {
        let end = Math.min(start + 512 * 1024, content.length);
        const last = content.charCodeAt(end - 1);
        if (end < content.length && last >= 0xd800 && last <= 0xdbff) end++;
        worker.postMessage(content.slice(start, end));
        start = end;
        if (start < content.length && performance.now() >= deadline) {
          await new Promise(resolve => setTimeout(resolve, 0));
          if (failed) return null;
          deadline = performance.now() + 4;
        }
      }
      worker.postMessage({ compress, length: content.length });
      const packed = await result;
      return packed?.blob instanceof Blob && packed.bytes === packed.blob.size && packed.bytes > 0 ? packed : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      worker?.terminate();
    }
  }

  let database;
  const lockName = owner => 'visualwavedrom:undo:' + owner;
  const range = prefix => IDBKeyRange.bound(prefix + ':', prefix + ';', true, true);

  async function queryBrowser(mode, run) {
    if (!database) {
      database = new Promise((resolve, reject) => {
        const request = indexedDB.open('visualwavedrom-undo-archive', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('snapshots');
        request.onsuccess = () => {
          const db = request.result;
          db.onclose = () => { database = null; };
          db.onversionchange = () => { db.close(); database = null; };
          resolve(db);
        };
        request.onerror = () => reject(request.error);
      }).catch(error => { database = null; throw error; });
    }
    const db = await database;
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('snapshots', mode);
      const request = run(transaction.objectStore('snapshots'));
      transaction.oncomplete = () => resolve(request?.result);
      transaction.onerror = event => reject(event.target.error || transaction.error || new Error('Undo archive request failed'));
      transaction.onabort = () => reject(transaction.error || new Error('Undo archive transaction aborted'));
    });
  }

  // Only v2 owners hold a Web Lock until their page is discarded. Never infer
  // that an old or suspended editor has gone away from the age of its records.
  async function browserCache(clean = false) {
    const locks = root.navigator.locks;
    if (!locks?.request || !locks.query) throw new Error('当前浏览器无法安全识别其他窗口的撤销缓存。');
    // Order matters: each random owner acquires its lock before its first
    // write, never reuses it, and holds it for the lifetime of the undo stack.
    const keys = await queryBrowser('readonly', store => store.getAllKeys(range('v2')));
    const active = new Set((await locks.query()).held.map(lock => lock.name));
    const stale = new Set();
    let bytes = 0, unused = 0;
    for (const key of keys) {
      const match = /^v2:([0-9a-f]{32}):\d+:(\d+)$/.exec(key);
      if (!match) continue;
      bytes += Number(match[2]);
      if (!active.has(lockName(match[1]))) {
        unused += Number(match[2]);
        stale.add(match[1]);
      }
    }
    if (clean && stale.size) {
      await queryBrowser('readwrite', store => {
        for (const owner of stale) store.delete(range('v2:' + owner));
      });
      return { bytes: bytes - unused, unused: 0, released: unused };
    }
    return { bytes, unused, released: 0 };
  }

  function create() {
    const owner = Array.from(crypto.getRandomValues(new Uint8Array(16)), value => value.toString(16).padStart(2, '0')).join('');
    let server = /^https?:$/.test(location.protocol);
    let useBuffers = false;
    let nextId = 0;
    let prefix = owner;
    let browserReady, release;

    async function prepareBrowser() {
      try {
        const locks = root.navigator.locks;
        if (!locks?.request || !locks.query) return;
        const held = await new Promise((resolve, reject) => {
          locks.request(lockName(owner), { ifAvailable: true }, lock => {
            resolve(!!lock);
            if (lock) return new Promise(done => { release = done; });
          }).catch(reject);
        });
        if (!held) return;
        prefix = 'v2:' + owner;
        await browserCache(true);
      } catch {
        // Denied locks leave the original page-local format in place.
        // Maintenance failure must not prevent storing a new undo record.
      }
    }

    const address = (action, id, limit) => '/api/undo-history?' + new URLSearchParams({ action, owner, id, limit });
    // Keep the byte count in the key so maintenance never loads snapshot data.
    const key = record => prefix + ':' + record.id + (prefix === owner ? '' : ':' + record.bytes);
    function request(action, id, limit, body, keepalive) {
      return fetch(address(action, id, limit), { method: 'POST', cache: 'no-store',
        headers: { 'X-VWD-Undo': '1' }, body, keepalive });
    }

    async function pack(content) {
      // Blob.text() strips a leading BOM, and Blob replaces lone UTF-16
      // surrogates. JSON quoting preserves both without wrapping normal text.
      const text = typeof content === 'string' && content.charCodeAt(0) !== 0xfeff
        && !/[\uD800-\uDFFF]/u.test(content);
      const compress = typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';
      if (text && content.length >= 2 * 1024 * 1024 && server && workerUrl && typeof Worker === 'function') {
        const packed = await packLargeText(content, compress);
        if (packed) return packed;
      }
      return packBlob(new Blob([text ? content : JSON.stringify(content)]), text, compress);
    }

    async function write(content, limit, remaining) {
      const id = ++nextId;
      const { blob, gzip, text } = content?.blob instanceof Blob ? content : await pack(content);
      if (blob.size > remaining()) return null;
      if (server) {
        const response = await request('write', id, limit, blob);
        if (response.ok) return { id, gzip, text, bytes: blob.size, server: true };
        if (response.status === 507 || response.status === 413) return null;
        if (response.status !== 404) throw new Error('SQLite undo archive: ' + response.status);
        server = false;
      }
      // Some file:// contexts allow IndexedDB but cannot store Blob objects.
      await (browserReady ||= prepareBrowser());
      const record = { id, gzip, text, bytes: blob.size, server: false };
      if (!useBuffers) {
        try {
          await queryBrowser('readwrite', store => store.put(blob, key(record)));
          return record;
        } catch (error) {
          if (error?.name !== 'UnknownError' && error?.name !== 'DataCloneError') throw error;
          useBuffers = true;
        }
      }
      const bytes = await blob.arrayBuffer();
      await queryBrowser('readwrite', store => store.put(bytes, key(record)));
      return record;
    }

    async function read(record) {
      let blob;
      if (record.server) {
        const response = await request('read', record.id);
        if (!response.ok) throw new Error('undo archive: ' + response.status);
        blob = await response.blob();
      } else blob = record.blob || await queryBrowser('readonly', store => store.get(key(record)));
      if (!blob) throw new Error('undo snapshot missing');
      if (blob instanceof ArrayBuffer) blob = new Blob([blob]);
      const text = record.gzip
        ? await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).text()
        : await blob.text();
      return record.text ? text : JSON.parse(text);
    }

    function remove(record) {
      if (record.blob) return Promise.resolve();
      return record.server ? request('delete', record.id) : queryBrowser('readwrite', store => store.delete(key(record)));
    }

    function clear() {
      if (server) void request('clear', '', '', undefined, true).catch(() => {});
      if (browserReady) {
        void queryBrowser('readwrite', store => store.delete(range(prefix))).catch(() => {});
        release?.();
      }
    }

    // Back/forward cache retains the undo stack, including its archive handles.
    // Auxiliary windows often never write an archive. Do not start an empty
    // keepalive request as their document is being discarded on reload.
    root.addEventListener('pagehide', event => { if (nextId && !event.persisted) clear(); });
    return { pack, write, read, remove };
  }

  root.VisualWaveDromUndoArchive = { create, browserCache };
}(self));
