(function (global) {
  'use strict';

  const LIBRARY_KIND = 'VisualWaveDromWaveLibrary';
  const SNAPSHOT_DB_NAME = 'VisualWaveDromSQLite';
  const SNAPSHOT_STORE_NAME = 'waveLibraries';
  const SNAPSHOT_KEY = 'active:' + encodeURIComponent(global.location.pathname || 'VisualWaveDrom.html');
  const LIBRARY_KEY_PREFIX = SNAPSHOT_KEY + ':library:';
  const CATALOG_KEY_PREFIX = SNAPSHOT_KEY + ':catalog:';
  const FILE_STAMP_PREFIX = SNAPSHOT_KEY + ':disk:';
  const SQLITE_HEADER = 'SQLite format 3\0';
  const DOCUMENT_CHUNK_THRESHOLD = 256 * 1024;
  const DOCUMENT_CHUNK_SIZE = 64 * 1024;
  const moduleBaseUrl = new URL('.', document.currentScript.src).href;
  let sqlitePromise = null;

  const schemaSql = `
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS vwd_parameters (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), content TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS vwd_document_clock (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), min_revision INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS vwd_library (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      kind TEXT NOT NULL,
      version INTEGER NOT NULL,
      library_id TEXT NOT NULL UNIQUE,
      updated_at TEXT NOT NULL,
      directories_json TEXT NOT NULL DEFAULT '[]',
      root_documents_json TEXT NOT NULL DEFAULT '[]',
      active_document_name TEXT NOT NULL DEFAULT '',
      selected_directory_id TEXT NOT NULL DEFAULT 'nav-root'
    );
    CREATE TABLE IF NOT EXISTS vwd_documents (
      name TEXT PRIMARY KEY,
      sort_order INTEGER NOT NULL,
      content TEXT NOT NULL,
      hscale REAL NOT NULL DEFAULT 1,
      wave_edit_mode TEXT NOT NULL DEFAULT 'modify',
      revision INTEGER NOT NULL DEFAULT 0,
      saved_at TEXT NOT NULL DEFAULT '',
      title_cache TEXT NOT NULL DEFAULT '',
      description_cache TEXT NOT NULL DEFAULT '',
      content_length INTEGER NOT NULL DEFAULT 0,
      extra_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS vwd_documents_sort_order
      ON vwd_documents(sort_order, name);
    CREATE TABLE IF NOT EXISTS vwd_document_chunks (
      document_name TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      content_chunk TEXT NOT NULL,
      PRIMARY KEY (document_name, chunk_index),
      FOREIGN KEY (document_name) REFERENCES vwd_documents(name) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS vwd_document_chunks_document
      ON vwd_document_chunks(document_name, chunk_index);
    PRAGMA user_version=2;
  `;

  function loadScript(relativePath) {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = new URL(relativePath, moduleBaseUrl).href;
      script.onload = resolve;
      script.onerror = () => reject(new Error('无法加载 SQLite 运行文件: ' + relativePath));
      document.head.appendChild(script);
    });
  }

  function decodeBase64(value) {
    const binary = global.atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  }

  async function loadSqlite() {
    if (sqlitePromise) return sqlitePromise;
    sqlitePromise = (async () => {
      if (!global.VWD_SQLITE_WASM_BASE64) await loadScript('sqlite/sqlite3-wasm-data.js');
      if (typeof global.sqlite3InitModule !== 'function') await loadScript('sqlite/sqlite3.js');
      const wasmBinary = decodeBase64(global.VWD_SQLITE_WASM_BASE64 || '');
      const sqlite3 = await global.sqlite3InitModule({
        wasmBinary,
        instantiateWasm(imports, receiveInstance) {
          WebAssembly.instantiate(wasmBinary, imports).then((result) => {
            receiveInstance(result.instance, result.module);
          });
          return {};
        }
      });
      global.VWD_SQLITE_WASM_BASE64 = '';
      return sqlite3;
    })();
    return sqlitePromise;
  }

  function openSnapshotDatabase() {
    return new Promise((resolve, reject) => {
      if (!global.indexedDB) {
        reject(new Error('当前浏览器不支持 IndexedDB'));
        return;
      }
      const request = global.indexedDB.open(SNAPSHOT_DB_NAME, 1);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(SNAPSHOT_STORE_NAME)) {
          database.createObjectStore(SNAPSHOT_STORE_NAME, { keyPath: 'id' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('无法打开浏览器数据库'));
    });
  }

  function readSnapshot(database, key = SNAPSHOT_KEY) {
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(SNAPSHOT_STORE_NAME, 'readonly');
      const request = transaction.objectStore(SNAPSHOT_STORE_NAME).get(key);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error || new Error('无法读取浏览器数据库'));
    });
  }

  function writeSnapshot(database, record, remove = [], guard) {
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(SNAPSHOT_STORE_NAME, 'readwrite');
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error || new Error('无法保存浏览器数据库'));
      transaction.onabort = () => reject(transaction.error || new Error('浏览器数据库写入已中止'));
      const store = transaction.objectStore(SNAPSHOT_STORE_NAME);
      const submit = () => {
        try {
          (Array.isArray(record) ? record : [record]).forEach(item => store.put(item));
          remove.forEach(key => store.delete(key));
        } catch (error) {
          // A synchronous put failure does not roll back the snapshot requests already queued.
          try { transaction.abort(); } catch (_) { /* already inactive */ }
          reject(error);
        }
      };
      if (!guard) return submit();
      // Web Locks are not available in every file: context. Compare the small
      // catalog record in the same transaction that replaces the SQLite bytes.
      const current = store.get(guard.key);
      current.onsuccess = () => {
        if (!current.result?.writeId || current.result.writeId === guard.writeId) return submit();
        const error = new Error('其他窗口已更新此波形库，未覆盖新数据，请重试');
        error.code = 'WAVE_SNAPSHOT_CHANGED';
        reject(error);
        transaction.abort();
      };
    });
  }

  // Read a File in bounded chunks; the exported Uint8Array is already in memory.
  // The disk stamp must survive draft saves without persisting another SQLite copy.
  async function fileStamp(data) {
    const bytes = data instanceof Uint8Array;
    const size = bytes ? data.byteLength : data.size;
    const step = 4 * 1024 * 1024;
    const parts = [String(size)];
    for (let at = 0; at < size; at += step) {
      const block = bytes ? data.subarray(at, at + step) : await data.slice(at, at + step).arrayBuffer();
      const hash = await global.crypto.subtle.digest('SHA-256', block);
      parts.push(btoa(String.fromCharCode(...new Uint8Array(hash))));
    }
    return parts.join(':');
  }

  function fileConflict(message) {
    const error = new Error(message);
    error.code = 'WAVE_FILE_CHANGED';
    return error;
  }

  function parseJson(value, fallback, parse = JSON.parse) {
    try {
      return parse(String(value == null ? '' : value));
    } catch (_) {
      return fallback;
    }
  }

  function newLibraryId() {
    if (global.crypto && typeof global.crypto.randomUUID === 'function') {
      return 'library-' + global.crypto.randomUUID();
    }
    return 'library-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  }

  function documentMetadata(content, fallbackName) {
    const source = JSON.parse(String(content));
    if (!source || typeof source !== 'object' || Array.isArray(source)) {
      throw new Error('波形 JSON 根节点必须是对象');
    }
    const captions = global.getWaveDocumentCaptions?.(source, content);
    const title = captions?.title ?? (typeof source.title === 'string' ? source.title.trim() : '');
    const head = typeof source.head?.text === 'string' ? source.head.text.trim() : '';
    return {
      titleCache: title || head || fallbackName || '',
      parameterTables: Array.isArray(source.parameterTables) ? source.parameterTables : [],
      descriptionCache: captions?.description ?? (typeof source.description === 'string' ? source.description : '')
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

  function splitDocumentContent(content) {
    const text = String(content == null ? '' : content);
    if (text.length < DOCUMENT_CHUNK_THRESHOLD) return [];
    const chunks = [];
    let start = 0;
    while (start < text.length) {
      let end = safeChunkEnd(text, start, start + DOCUMENT_CHUNK_SIZE);
      if (end <= start) end = Math.min(text.length, start + DOCUMENT_CHUNK_SIZE);
      chunks.push(text.slice(start, end));
      start = end;
    }
    return chunks;
  }

  const knownDocumentFields = new Set([
    'name', 'content', 'json', 'hscale', 'waveEditMode', 'revision', 'savedAt',
    'deferred', 'titleCache', 'descriptionCache', 'contentLength', 'sortOrder'
  ]);

  function prepareDocument(document, sortOrder) {
    if (!document || typeof document.name !== 'string' || typeof document.content !== 'string') {
      throw new Error('波形图数据无效');
    }
    const name = document.name.trim();
    if (!name) throw new Error('波形图标识不能为空');
    const metadata = documentMetadata(document.content, name);
    const contentChunks = splitDocumentContent(document.content);
    const extra = {};
    Object.keys(document).forEach((key) => {
      if (!knownDocumentFields.has(key) && document[key] !== undefined) extra[key] = document[key];
    });
    extra.parameterTables = metadata.parameterTables;
    return {
      name,
      sortOrder: Number.isInteger(sortOrder) ? sortOrder : Number(document.sortOrder || 0),
      content: document.content,
      inlineContent: contentChunks.length ? '' : document.content,
      contentChunks,
      hscale: Number.isFinite(Number(document.hscale)) ? Number(document.hscale) : 1,
      waveEditMode: document.waveEditMode === 'insert' ? 'insert' : 'modify',
      revision: Number.isInteger(document.revision) && document.revision >= 0 ? document.revision : 0,
      savedAt: typeof document.savedAt === 'string' ? document.savedAt : '',
      titleCache: metadata.titleCache,
      descriptionCache: metadata.descriptionCache,
      contentLength: document.content.length,
      extraJson: JSON.stringify(extra)
    };
  }

  function normalizeBundle(bundle) {
    if (!bundle || bundle.kind !== LIBRARY_KIND || !Array.isArray(bundle.documents)) {
      throw new Error('波形库文件格式无效');
    }
    return {
      kind: LIBRARY_KIND,
      version: Math.max(2, Number(bundle.version) || 2),
      libraryId: String(bundle.libraryId || newLibraryId()),
      updatedAt: typeof bundle.updatedAt === 'string' ? bundle.updatedAt : new Date().toISOString(),
      directories: Array.isArray(bundle.directories) ? bundle.directories : [],
      rootDocuments: Array.isArray(bundle.rootDocuments) ? bundle.rootDocuments : [],
      parameters: bundle.parameters || { revision: 0, directories: [], tables: [], presets: [] },
      activeDocumentName: typeof bundle.activeDocumentName === 'string' ? bundle.activeDocumentName : '',
      selectedDirectoryId: typeof bundle.selectedDirectoryId === 'string' ? bundle.selectedDirectoryId : 'nav-root',
      documents: bundle.documents.map((document, index) => prepareDocument(document, index))
    };
  }

  class BrowserWaveLibraryStore {
    constructor(sqlite3, snapshotDatabase, libraryId) {
      this.sqlite3 = sqlite3;
      this.snapshotDatabase = snapshotDatabase;
      this.db = null;
      this.libraryId = String(libraryId || '');
      this.fileName = 'VisualWaveDrom-library.sqlite';
      this.openEmpty();
    }

    uniquePath() {
      return '/vwd-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) + '.sqlite';
    }

    releaseTemporaryDatabase(db, filePath = db?.filename) {
      // Closing a SQLite handle does not remove its in-memory POSIX file.
      // Only unlink the private working copy, never a snapshot or user filename.
      const { capi, wasm } = this.sqlite3;
      const vfs = db ? capi.sqlite3_js_db_vfs(db.pointer) : capi.sqlite3_vfs_find(null);
      if (db) db.close();
      if (!vfs || !/^\/vwd-[a-z0-9]+-[a-z0-9]*\.sqlite$/.test(filePath)) return;
      try {
        const rc = wasm.xCallWrapped('sqlite3__wasm_vfs_unlink', 'int', ['*', 'string'], vfs, filePath);
        if (rc) console.warn('SQLite temporary file cleanup failed:', rc);
      } catch (error) {
        console.warn('SQLite temporary file cleanup failed:', error);
      }
    }

    openEmpty() {
      const filePath = this.uniquePath();
      let empty;
      try {
        empty = new this.sqlite3.oo1.DB(filePath, 'ct');
        empty.exec(schemaSql);
      } catch (error) {
        this.releaseTemporaryDatabase(empty, filePath);
        throw error;
      }
      if (this.db) this.releaseTemporaryDatabase(this.db);
      this.db = empty;
      this.snapshotChanges = null;
    }

    changeCount() {
      return this.query('SELECT total_changes() AS count')[0].count;
    }

    query(sql, bind) {
      const rows = [];
      this.db.exec({
        sql,
        bind: bind || undefined,
        rowMode: 'object',
        callback: (row) => rows.push(row)
      });
      return rows;
    }

    transaction(callback) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const result = callback();
        this.db.exec('COMMIT');
        return result;
      } catch (error) {
        try { this.db.exec('ROLLBACK'); } catch (_) { /* keep the original error */ }
        throw error;
      }
    }

    validate() {
      const row = this.query('SELECT kind, library_id FROM vwd_library WHERE singleton=1 LIMIT 1')[0];
      if (!row || row.kind !== LIBRARY_KIND || !row.library_id) {
        throw new Error('不是有效的 VisualWaveDrom SQLite 波形库');
      }
      return row.library_id;
    }

    libraryRow(includeParameters = true) {
      const row = this.query(`SELECT kind, version, library_id, updated_at, directories_json,
        root_documents_json, active_document_name, selected_directory_id
        FROM vwd_library WHERE singleton=1 LIMIT 1`)[0];
      if (!row || row.kind !== LIBRARY_KIND) throw new Error('SQLite 波形库缺少库信息');
      return {
        kind: LIBRARY_KIND,
        version: Math.max(2, Number(row.version) || 2),
        libraryId: String(row.library_id || ''),
        updatedAt: String(row.updated_at || ''),
        directories: parseJson(row.directories_json, []),
        rootDocuments: parseJson(row.root_documents_json, []),
        parameters: includeParameters ? this.readParameters() : undefined,
        activeDocumentName: String(row.active_document_name || ''),
        selectedDirectoryId: String(row.selected_directory_id || 'nav-root')
      };
    }

    writeLibraryRow(library) {
      this.db.exec({
        sql: `INSERT INTO vwd_library (
          singleton, kind, version, library_id, updated_at, directories_json,
          root_documents_json, active_document_name, selected_directory_id
        ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(singleton) DO UPDATE SET
          kind=excluded.kind, version=excluded.version, library_id=excluded.library_id,
          updated_at=excluded.updated_at, directories_json=excluded.directories_json,
          root_documents_json=excluded.root_documents_json,
          active_document_name=excluded.active_document_name,
          selected_directory_id=excluded.selected_directory_id`,
        bind: [
          library.kind, library.version, library.libraryId, library.updatedAt,
          JSON.stringify(library.directories), JSON.stringify(library.rootDocuments),
          library.activeDocumentName, library.selectedDirectoryId
        ]
      });
    }

    writeDocument(document) {
      this.db.exec({
        sql: `INSERT INTO vwd_documents (
          name, sort_order, content, hscale, wave_edit_mode, revision, saved_at,
          title_cache, description_cache, content_length, extra_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET
          sort_order=excluded.sort_order, content=excluded.content, hscale=excluded.hscale,
          wave_edit_mode=excluded.wave_edit_mode, revision=excluded.revision,
          saved_at=excluded.saved_at, title_cache=excluded.title_cache,
          description_cache=excluded.description_cache, content_length=excluded.content_length,
          extra_json=CASE WHEN json_type(vwd_documents.extra_json, '$.presentation')='text'
            THEN json_set(excluded.extra_json, '$.presentation', json_extract(vwd_documents.extra_json, '$.presentation'))
            ELSE excluded.extra_json END`,
        bind: [
          document.name, document.sortOrder, document.inlineContent, document.hscale,
          document.waveEditMode, document.revision, document.savedAt, document.titleCache,
          document.descriptionCache, document.contentLength, document.extraJson
        ]
      });
      // Trim removed blocks (including a return to inline storage) but leave identical
      // SQLite pages untouched. Compare the actual text, not a lossy fingerprint.
      const chunks = document.contentChunks;
      this.db.exec({
        sql: 'DELETE FROM vwd_document_chunks WHERE document_name=? AND chunk_index>=?',
        bind: [document.name, chunks.length]
      });
      if (!chunks.length) return;
      const encoder = new TextEncoder();
      const statement = this.db.prepare(`INSERT INTO vwd_document_chunks (
        document_name, chunk_index, content_chunk
      ) VALUES (?, ?, CAST(? AS TEXT))
      ON CONFLICT(document_name, chunk_index) DO UPDATE SET content_chunk=excluded.content_chunk
      WHERE vwd_document_chunks.content_chunk IS NOT excluded.content_chunk`);
      try {
        for (let index = 0; index < chunks.length; index++) {
          statement.bind([document.name, index, encoder.encode(chunks[index])]).stepReset();
        }
      } finally {
        statement.finalize();
      }
    }

    writeBundle(bundle) {
      const library = normalizeBundle(bundle);
      this.transaction(() => {
        this.db.exec('DELETE FROM vwd_documents; DELETE FROM vwd_library;');
        this.writeLibraryRow(library);
        this.writeParameters(library.parameters);
        library.documents.forEach((document) => this.writeDocument(document));
      });
      return this.readSummary();
    }

    readParameters() {
      const row = this.query('SELECT content FROM vwd_parameters WHERE singleton=1')[0];
      return row ? parseJson(row.content, {}, global.VisualWaveDromJsonBigData.parseParameterJson)
        : { revision: 0, directories: [], tables: [], presets: [] };
    }

    writeParameters(parameters, content = JSON.stringify(parameters)) {
      this.db.exec({ sql: 'INSERT INTO vwd_parameters(singleton,content) VALUES(1,CAST(? AS TEXT)) ON CONFLICT(singleton) DO UPDATE SET content=excluded.content',
        bind: [content] });
    }

    updateParameters(parameters, expectedRevision, content) {
      return this.transaction(() => {
        // Keep large catalog strings inside SQLite unless a conflict needs the full state.
        const current = this.query("SELECT json_extract(content, '$.revision') AS revision FROM vwd_parameters WHERE singleton=1")[0];
        if (Number(current?.revision || 0) !== expectedRevision) {
          const error = new Error('参数目录已被其他窗口修改，请重新加载后再修改');
          error.parameters = this.readParameters();
          throw error;
        }
        const next = Object.assign({}, parameters, { revision: expectedRevision + 1 });
        this.writeParameters(next, content);
        this.db.exec({ sql: 'UPDATE vwd_library SET updated_at=? WHERE singleton=1', bind: [new Date().toISOString()] });
        return next;
      });
    }

    async saveParameters(parameters, expectedRevision) {
      const db = this.db;
      const yieldToBrowser = async () => {
        if (!document.hidden) await new Promise((resolve) => setTimeout(resolve, 0));
        if (this.db !== db) throw new Error('波形库已重新载入，请重试参数保存');
      };
      // Cooperate between the expensive steps, never inside a SQLite transaction.
      const json = JSON.stringify({ ...parameters, revision: expectedRevision + 1 });
      const large = json.length >= 256 * 1024;
      const content = large ? new TextEncoder().encode(json) : json;
      if (large) await yieldToBrowser();
      const result = this.updateParameters(parameters, expectedRevision, content);
      if (large) await yieldToBrowser();
      await this.persist();
      return result;
    }

    documentFromRow(row, summaryOnly, chunkContent) {
      const document = Object.assign({}, parseJson(row.extra_json, {}), {
        name: String(row.name || ''),
        hscale: Number(row.hscale),
        waveEditMode: String(row.wave_edit_mode || 'modify'),
        revision: Number(row.revision) || 0,
        savedAt: String(row.saved_at || '')
      });
      if (summaryOnly) {
        document.deferred = true;
        document.titleCache = String(row.title_cache || document.name);
        document.descriptionCache = String(row.description_cache || '');
        document.contentLength = Number(row.content_length) || 0;
      } else {
        document.content = chunkContent === undefined
          ? String(row.content || '')
          : String(chunkContent);
      }
      return document;
    }

    readDocumentChunkContent(row, validateOnly = false) {
      if (row.content) return undefined;
      let next = 0, length = 0;
      const chunks = validateOnly ? null : [];
      const fail = () => { throw new Error('波形图 ' + row.name + ' 分块不完整，请检查原始波形库'); };
      this.db.exec({
        sql: 'SELECT chunk_index, content_chunk FROM vwd_document_chunks WHERE document_name=? ORDER BY chunk_index',
        bind: [row.name],
        rowMode: 'array',
        callback: ([index, part]) => {
          if (index !== next || !part) fail();
          next++;
          length += part.length;
          if (chunks) chunks.push(part);
        }
      });
      if (!next || (row.content_length > 0 && length !== row.content_length)) fail();
      return chunks?.join('');
    }

    readDocumentRevisions() {
      return this.query('SELECT name, revision FROM vwd_documents');
    }

    readSummary() {
      const library = this.libraryRow();
      library.documents = this.query(`SELECT name, hscale, wave_edit_mode, revision, saved_at,
        title_cache, description_cache, content_length, extra_json
        FROM vwd_documents ORDER BY sort_order, name`).map((row) => this.documentFromRow(row, true));
      return library;
    }

    readBundle() {
      const library = this.libraryRow();
      library.documents = this.query(`SELECT name, content, hscale, wave_edit_mode, revision, saved_at,
        title_cache, description_cache, content_length, extra_json
        FROM vwd_documents ORDER BY sort_order, name`).map((row) => this.documentFromRow(
        row,
        false,
        this.readDocumentChunkContent(row)
      ));
      return library;
    }

    readDocument(name, summaryOnly = false) {
      const row = this.query(`SELECT name, ${summaryOnly ? '' : 'content,'} hscale, wave_edit_mode, revision, saved_at,
        title_cache, description_cache, content_length, extra_json
        FROM vwd_documents WHERE name=? LIMIT 1`, [String(name || '')])[0];
      return row ? this.documentFromRow(row, summaryOnly, summaryOnly ? null : this.readDocumentChunkContent(row)) : null;
    }

    patchState(payload, options = {}) {
      const library = this.libraryRow(false);
      if (payload.libraryId && payload.libraryId !== library.libraryId) throw new Error('波形库已切换');
      if (payload.expectedDirectoryState && (payload.directories || payload.rootDocuments)) {
        const layout = (value) => JSON.stringify([value.directories, value.rootDocuments]);
        const current = layout(library);
        // A lost acknowledgement may replay the exact request that just succeeded.
        if (current !== layout(payload.expectedDirectoryState) && current !== layout({ ...library, ...payload })) {
          const error = new Error('目录冲突：其他窗口已修改波形目录，本次修改未写入。请保留所需内容后重新加载波形库。');
          error.code = 'WAVE_DIRECTORY_CONFLICT';
          throw error;
        }
      }
      const deletedNames = new Set(Array.isArray(payload.deletedDocuments)
        ? payload.deletedDocuments.map((name) => String(name || '')).filter(Boolean)
        : []);
      const incomingDocuments = Array.isArray(payload.documents) ? payload.documents : [];
      const preparedDocuments = [];
      const revisions = [];
      const nextRow = this.query('SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM vwd_documents')[0];
      let nextSortOrder = Number(nextRow && nextRow.next_order) || 0;
      const minRevision = Number(this.query('SELECT min_revision FROM vwd_document_clock WHERE singleton=1')[0]?.min_revision || 0);

      incomingDocuments.forEach((incoming) => {
        const name = incoming && String(incoming.name || '').trim();
        if (!name || typeof incoming.content !== 'string') throw new Error('波形图数据无效');
        // Normal edits replace all content. Read the old chunks only to verify a replay.
        const row = this.query(`SELECT name, sort_order, hscale, wave_edit_mode, revision, saved_at,
          extra_json FROM vwd_documents WHERE name=?`, [name])[0];
        const previous = row && this.documentFromRow(row, true);
        if (!previous && !payload.directories && !options.restoreMissing) {
          const error = new Error('波形图已在其他窗口删除，未覆盖当前波形库：' + name);
          error.code = 'WAVE_DELETE_CONFLICT';
          throw error;
        }
        const expectedRevision = Number(incoming.revision);
        if (previous && Number.isInteger(expectedRevision) && expectedRevision !== previous.revision) {
          const sameState = Number(incoming.hscale) === Number(previous.hscale)
            && incoming.waveEditMode === previous.waveEditMode
            && incoming.content === this.readDocument(name).content;
          if (!sameState) {
            const error = new Error('波形图版本冲突，未覆盖其他窗口的修改：' + name);
            error.code = 'WAVE_DOCUMENT_CONFLICT';
            throw error;
          }
          revisions.push({ name, revision: previous.revision, savedAt: previous.savedAt });
          return;
        }
        const savedAt = new Date().toISOString();
        const document = prepareDocument(Object.assign({}, previous || {}, incoming, {
          name,
          revision: previous ? previous.revision + 1 : minRevision,
          savedAt
        }), row ? Number(row.sort_order) : nextSortOrder++);
        preparedDocuments.push(document);
        revisions.push({ name, revision: document.revision, savedAt });
      });

      const updated = Object.assign({}, library, {
        directories: Array.isArray(payload.directories) ? payload.directories : library.directories,
        rootDocuments: Array.isArray(payload.rootDocuments) ? payload.rootDocuments : library.rootDocuments,
        activeDocumentName: typeof payload.activeDocumentName === 'string'
          ? payload.activeDocumentName : library.activeDocumentName,
        selectedDirectoryId: typeof payload.selectedDirectoryId === 'string'
          ? payload.selectedDirectoryId : library.selectedDirectoryId,
        updatedAt: new Date().toISOString()
      });
      this.transaction(() => {
        deletedNames.forEach((name) => {
          if (payload.deletedDocumentRevisions) {
            const expected = payload.deletedDocumentRevisions[name];
            const row = this.query('SELECT revision FROM vwd_documents WHERE name=?', [name])[0];
            if (row && Number(row.revision) !== expected) {
              const error = new Error('删除冲突：这张波形图已在其他窗口修改，未删除。请重新加载波形库后确认。');
              error.code = 'WAVE_DELETE_CONFLICT';
              throw error;
            }
          }
          // Match the service: undo must never reuse a version held by a stale tab.
          this.db.exec({
            sql: `INSERT INTO vwd_document_clock(singleton,min_revision)
              SELECT 1, revision + 1 FROM vwd_documents WHERE name=?
              ON CONFLICT(singleton) DO UPDATE SET min_revision=MAX(min_revision,excluded.min_revision)`,
            bind: [name]
          });
          this.db.exec({ sql: 'DELETE FROM vwd_documents WHERE name=?', bind: [name] });
        });
        preparedDocuments.forEach((document) => this.writeDocument(document));
        this.writeLibraryRow(updated);
      });
      return { revisions, deletedDocuments: Array.from(deletedNames) };
    }

    savePresentation(name, value, expected) {
      const state = JSON.parse(value);
      if (!state || state.kind !== 'VisualWaveDromPresentation' || state.version !== 1
          || !Array.isArray(state.steps) || !state.steps.length) throw new Error('演讲步骤数据无效');
      return this.transaction(() => {
        const row = this.query('SELECT extra_json FROM vwd_documents WHERE name=?', [name])[0];
        if (!row) throw new Error('波形不存在，请先在主界面保存波形库');
        const extra = JSON.parse(row.extra_json);
        const previous = typeof extra.presentation === 'string' ? extra.presentation : '';
        if (previous === value) return value;
        if (expected !== undefined && previous !== expected && previous !== value) {
          throw new Error('演讲步骤已被其他窗口修改，请重新打开演讲者模式后再保存');
        }
        extra.presentation = value;
        this.db.exec({ sql: 'UPDATE vwd_documents SET extra_json=? WHERE name=?', bind: [JSON.stringify(extra), name] });
        this.db.exec({ sql: 'UPDATE vwd_library SET updated_at=? WHERE singleton=1', bind: [new Date().toISOString()] });
        return value;
      });
    }

    exportBytes() {
      return this.sqlite3.capi.sqlite3_js_db_export(this.db.pointer);
    }

    async saveLinkedFile(bytes, newHandle = null) {
      const handle = newHandle || this.fileHandle;
      const key = FILE_STAMP_PREFIX + this.libraryId;
      const previous = newHandle ? null : await readSnapshot(this.snapshotDatabase, key);
      const changed = '原文件已被修改，未覆盖该文件。请使用“另存为”保留当前草稿。';
      const occupied = '目标文件已存在，请选择新的文件名，避免覆盖其他波形库';
      const before = await handle.getFile();
      if (newHandle && before.size) throw new Error(occupied);
      if (previous && previous.size !== before.size) throw fileConflict(changed);
      const stamp = await fileStamp(bytes);
      const current = newHandle ? null : await fileStamp(before);
      if (!newHandle && current !== stamp && current !== previous?.stamp) {
        throw fileConflict(previous ? changed : '无法确认原文件是否已修改，请使用“另存为”保留当前草稿。');
      }
      if (current !== stamp) {
        const output = await handle.createWritable({ mode: 'exclusive' });
        try {
          await output.write(bytes);
          // Writes are staged until close. Recheck after the picker and any slow
          // I/O so a newly occupied Save As destination is protected as well.
          const latest = await handle.getFile();
          if (newHandle && latest.size) throw new Error(occupied);
          if (!newHandle && (latest.size !== before.size || latest.lastModified !== before.lastModified)) {
            throw fileConflict(changed);
          }
          if (!newHandle && await this.snapshotChanged()) {
            throw new Error('其他窗口已更新此波形库，未覆盖原文件，请重新保存。');
          }
          await output.close();
        } catch (error) {
          await output.abort().catch(() => {});
          throw error;
        }
      }
      this.fileHandle = handle;
      if (previous?.stamp !== stamp) {
        try { await writeSnapshot(this.snapshotDatabase, { id: key, stamp, size: bytes.byteLength }); }
        catch (_) { throw new Error('文件已保存到 ' + handle.name + '，但浏览器未能记录文件版本。'); }
      }
    }

    async importBytes(bytes, fileName, snapshot = null) {
      let data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
      let header = '';
      for (let index = 0; index < Math.min(SQLITE_HEADER.length, data.length); index += 1) {
        header += String.fromCharCode(data[index]);
      }
      if (header !== SQLITE_HEADER) throw new Error('所选文件不是 SQLite 波形库');
      // Older service builds used WAL mode. A standalone main database has no
      // companion -wal file, and the browser VFS cannot open its WAL header.
      // Service writes checkpointed every transaction, so switching the copied
      // header back to the portable rollback-journal format preserves its data.
      if (data.length > 19 && (data[18] === 2 || data[19] === 2)) {
        data = data.slice();
        data[18] = 1;
        data[19] = 1;
      }
      const filePath = this.uniquePath();
      const previous = this.db;
      let imported, summary;
      try {
        this.sqlite3.capi.sqlite3_js_posix_create_file(filePath, data);
        imported = new this.sqlite3.oo1.DB(filePath, 'w');
        this.db = imported;
        this.db.exec('PRAGMA journal_mode=DELETE');
        const importedId = this.validate();
        // A fallback snapshot may belong to a different library. Check its actual
        // SQLite identity before retiring the current database or its save target.
        if (snapshot?.expectedId && importedId !== snapshot.expectedId) return null;
        this.db.exec(schemaSql);
        // Validate external files before releasing the current library. Local snapshots
        // are checked per document, not rescanned in full on every incremental save.
        if (!snapshot) {
          const chunked = this.query("SELECT name, content_length FROM vwd_documents WHERE content=''");
          chunked.forEach(row => this.readDocumentChunkContent(row, true));
        }
        summary = snapshot ? this.libraryRow(false) : this.readSummary();
      } finally {
        if (!summary) {
          this.db = previous;
          this.releaseTemporaryDatabase(imported, filePath);
        }
      }
      if (previous) this.releaseTemporaryDatabase(previous);
      this.snapshotChanges = null;
      this.fileName = String(fileName || this.fileName || 'VisualWaveDrom-library.sqlite');
      this.libraryId = summary.libraryId;
      return summary;
    }

    exitPrefix() {
      return SNAPSHOT_KEY + ':exit:' + encodeURIComponent(this.libraryId) + ':';
    }

    queueExitChanges(clientId, state) {
      if (!this.libraryId || state.libraryId !== this.libraryId) throw new Error('波形库已切换');
      // An unload handler cannot await a Web Lock or another SQLite load. Submit
      // only the changed rows before returning, not a potentially stale full file.
      const id = this.exitPrefix() + Date.now() + ':' + clientId;
      const entry = { id, state, inFlight: this.inFlight };
      // Small edits can be handed off synchronously, even when multiple tabs
      // close together. Avoid serializing large documents into localStorage.
      if (state.documents.reduce((size, doc) => size + doc.content.length, 0) <= 65536) {
        try {
          localStorage.setItem(id, JSON.stringify(entry));
          return;
        } catch (_) { /* quota or disabled: use the IndexedDB journal */ }
      }
      const tx = this.snapshotDatabase.transaction(SNAPSHOT_STORE_NAME, 'readwrite');
      tx.objectStore(SNAPSHOT_STORE_NAME).put(entry);
      tx.commit?.();
    }

    localExitChanges(prefix) {
      const entries = [];
      let keys;
      try { keys = Object.keys(localStorage); } catch (_) { return entries; }
      for (const key of keys) {
        if (!key.startsWith(prefix)) continue;
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        try {
          const entry = JSON.parse(raw);
          if (entry.id === key) entries.push(entry);
        } catch (_) { /* Keep a damaged draft for inspection without blocking the library. */ }
      }
      return entries;
    }

    async readExitChanges() {
      const prefix = this.exitPrefix();
      const entries = await new Promise((resolve, reject) => {
        const tx = this.snapshotDatabase.transaction(SNAPSHOT_STORE_NAME, 'readonly');
        const request = tx.objectStore(SNAPSHOT_STORE_NAME).getAll(IDBKeyRange.bound(prefix, prefix + '\uffff'));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      return entries.concat(this.localExitChanges(prefix)).sort((a, b) => a.id.localeCompare(b.id));
    }

    async snapshotChanged(onlyDocument) {
      return await this.snapshotStatus(onlyDocument) === 'changed';
    }

    async snapshotStatus(onlyDocument) {
      if (!this.libraryId) return 'missing';
      const libraryId = this.libraryId;
      // Closing before the debounce expires leaves a journal entry, not a new catalog revision.
      // Only inspect the key of a large draft until the writer lock has been acquired.
      const prefix = this.exitPrefix();
      if (this.localExitChanges(prefix).length) return 'changed';
      return new Promise((resolve, reject) => {
        const tx = this.snapshotDatabase.transaction(SNAPSHOT_STORE_NAME, 'readonly');
        const store = tx.objectStore(SNAPSHOT_STORE_NAME);
        const catalog = store.get(CATALOG_KEY_PREFIX + libraryId);
        const library = store.getKey(LIBRARY_KEY_PREFIX + libraryId);
        const draft = store.getKey(IDBKeyRange.bound(prefix, prefix + '\uffff'));
        tx.oncomplete = () => {
          if (draft.result) return resolve('changed');
          const entry = catalog.result;
          if (!library.result || !entry?.writeId || entry.libraryId !== libraryId) return resolve('missing');
          if (entry.writeId === this.snapshotId) return resolve('current');
          // A single view may ignore unrelated edits for display only. Keep snapshotId
          // at the actual SQLite version so its next write still reloads the full library.
          const seen = this.observedSnapshot;
          const base = seen && seen.name === onlyDocument && seen.snapshotId === this.snapshotId
            ? seen.writeId : this.snapshotId;
          if (onlyDocument && base && entry.changedDocument && entry.changedDocument !== onlyDocument
              && (entry.previousWriteId === base || entry.writeId === base)) {
            this.observedSnapshot = { name: onlyDocument, snapshotId: this.snapshotId, writeId: entry.writeId };
            return resolve('unrelated');
          }
          resolve('changed');
        };
        tx.onabort = () => reject(tx.error || new Error('无法检查浏览器波形库更新'));
      });
    }

    async loadPersisted(withLock) {
      // Never reuse an uncommitted database, including after a failed IndexedDB write.
      const current = this.db;
      if (this.snapshotId && this.snapshotChanges != null && await this.snapshotStatus() === 'current'
          && this.db === current && this.snapshotChanges === this.changeCount()) return true;
      let record = this.libraryId
        ? await readSnapshot(this.snapshotDatabase, LIBRARY_KEY_PREFIX + this.libraryId)
        : await readSnapshot(this.snapshotDatabase);
      // Migrate the old single-library snapshot without replacing another library.
      if (!record && this.libraryId) {
        const legacy = await readSnapshot(this.snapshotDatabase);
        if (legacy && legacy.bytes) record = legacy;
      }
      const expectedId = this.libraryId || record?.libraryId;
      if (record && !record.bytes && record.libraryId) {
        if (record.libraryId !== expectedId) return false;
        record = await readSnapshot(this.snapshotDatabase, LIBRARY_KEY_PREFIX + record.libraryId);
      }
      if (!record || !record.bytes) return false;
      if (!this.libraryId && expectedId) this.libraryId = expectedId;
      const pending = this.libraryId ? await this.readExitChanges() : [];
      if (pending.length && withLock) {
        // Initial reads don't normally need the writer lock. Refresh after
        // acquiring it so another tab's completed save is always the baseline.
        return withLock(() => this.loadPersisted(), this.libraryId);
      }
      const summary = await this.importBytes(new Uint8Array(record.bytes), record.fileName, { expectedId });
      if (!summary) return false;
      // Saving/exporting can load a peer's edits before the editor's next refresh.
      if (this.snapshotId && this.snapshotId !== record.writeId) this.revisionsPending = true;
      this.snapshotId = record.writeId;
      this.snapshotChanges = this.changeCount();
      this.fileHandle = record.fileHandle || null;
      if (pending.length) {
        const archives = [];
        for (const change of pending) {
          const { state, inFlight } = change;
          try {
            if (state.libraryId !== this.libraryId) throw new Error('临时修改不属于当前波形库');
            // A commit can finish just before its tab unloads, before the
            // acknowledgement updates the editor. Rebase only that exact save.
            if (inFlight && inFlight.id === record.writeId) {
              for (const {name, revision} of inFlight.revisions) {
                const doc = state.documents.find(item => item.name === name);
                if (doc) doc.revision = revision;
                if (state.deletedDocuments.includes(name)) state.deletedDocumentRevisions[name] = revision;
              }
              if (inFlight.structure && state.expectedDirectoryState) {
                state.expectedDirectoryState = { directories: summary.directories, rootDocuments: summary.rootDocuments };
              }
            }
            this.patchState(state);
          } catch (error) {
            archives.push({ ...change, id: SNAPSHOT_KEY + ':recovery:' + change.id, reason: error.message });
          }
        }
        // Remove a journal entry only in the transaction that stores its result.
        await this.persist({ makeActive: record.id === SNAPSHOT_KEY,
          archives, consumed: pending.map(item => item.id) });
        for (const item of pending) {
          try { localStorage.removeItem(item.id); } catch (_) { /* replay remains revision checked */ }
        }
        this.recovery = { restored: pending.length - archives.length, archived: archives.length };
        this.revisionsPending = true;
      } else if (record.id === SNAPSHOT_KEY) await this.persist({ makeActive: true });
      return true;
    }

    persist(options) {
      this.libraryId = this.validate();
      const db = this.db;
      const changes = this.changeCount();
      const documentCount = this.query('SELECT COUNT(*) AS total FROM vwd_documents')[0].total;
      const bytes = this.exportBytes();
      const copy = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? bytes.buffer : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      const record = {
        id: LIBRARY_KEY_PREFIX + this.libraryId,
        writeId: options?.write?.id || newLibraryId(),
        libraryId: this.libraryId,
        fileName: this.fileName,
        fileHandle: this.fileHandle || null,
        bytes: copy,
        updatedAt: new Date().toISOString()
      };
      const records = [record, {
        id: CATALOG_KEY_PREFIX + this.libraryId,
        writeId: record.writeId,
        libraryId: this.libraryId,
        name: this.fileName,
        documentCount,
        updatedAt: record.updatedAt
      }];
      const write = options?.write;
      if (this.snapshotId && !write?.structure && write?.revisions?.length === 1) {
        records[1].previousWriteId = this.snapshotId;
        records[1].changedDocument = write.revisions[0].name;
      }
      if (options && options.makeActive) records.push({ id: SNAPSHOT_KEY, libraryId: this.libraryId });
      if (options?.archives) records.push(...options.archives);
      const saving = writeSnapshot(this.snapshotDatabase, records, options?.consumed, {
        key: CATALOG_KEY_PREFIX + this.libraryId, writeId: this.snapshotId
      }).then(() => {
        if (this.db !== db) throw new Error('波形库已重新载入，请核对保存结果');
        this.snapshotId = record.writeId;
        this.snapshotChanges = changes;
        return new Uint8Array(copy);
      });
      if (!options?.write) return saving;
      this.inFlight = options.write;
      return saving.finally(() => {
        if (this.inFlight === options.write) this.inFlight = null;
      });
    }

    async forkLibrary(identity, fileName) {
      const copy = await global.VWDSqliteLibrary.createStore(identity);
      try {
        await copy.importBytes(this.exportBytes(), fileName);
        copy.db.exec({sql: 'UPDATE vwd_library SET library_id=? WHERE singleton=1', bind: [identity]});
        copy.libraryId = identity;
        return copy;
      } catch (error) { copy.close(); throw error; }
    }

    remember() {
      return writeSnapshot(this.snapshotDatabase, { id: SNAPSHOT_KEY, libraryId: this.libraryId });
    }

    close() {
      if (this.db) this.releaseTemporaryDatabase(this.db);
      this.db = null;
      this.snapshotDatabase.close();
    }
  }

  global.VWDSqliteLibrary = {
    kind: LIBRARY_KIND,
    // Open before editing: pagehide cannot wait for indexedDB.open or SQLite.
    async openServerExitJournal() {
      const db = await openSnapshotDatabase().catch(() => null);
      const prefix = libraryId => 'vwd-server-exit-v1:' + encodeURIComponent(libraryId) + ':';
      return {
        queue(pending, waveId, allowAsync) {
          const key = prefix(pending.libraryId) + pending.markedAt + ':' + pending.token;
          const id = key + ':z';
          let text;
          // Closing the last tab can abort even an explicitly committed IDB
          // transaction. Prefer a synchronous, self-contained copy when it fits.
          try {
            const codec = global.fflate;
            const raw = codec.strToU8(JSON.stringify({ id, pending, waveId }));
            const compressed = codec.zlibSync(raw, { level: 1 });
            text = codec.strFromU8(compressed, true);
            localStorage.setItem(id, text);
            return id;
          } catch (error) {
            // Keep the browser's leave warning if only best-effort asynchronous
            // storage is available. pagehide will retry if the user proceeds.
            if (!allowAsync) throw error;
          }
          // Session storage survives a refresh, but not closing the tab. Use
          // the same key for both copies so recovery never replays them twice.
          let inTab = false;
          if (text) {
            try { sessionStorage.setItem(id, text); inTab = true; } catch (_) { /* quota */ }
          }
          try {
            const tx = db.transaction(SNAPSHOT_STORE_NAME, 'readwrite');
            tx.objectStore(SNAPSHOT_STORE_NAME).put({ id, pending, waveId });
            tx.commit?.();
          } catch (error) {
            if (!inTab) throw error;
          }
          return id;
        },
        async keys(libraryId) {
          const start = prefix(libraryId);
          const ids = !db ? [] : await new Promise((resolve, reject) => {
            const tx = db.transaction(SNAPSHOT_STORE_NAME, 'readonly');
            const request = tx.objectStore(SNAPSHOT_STORE_NAME).getAllKeys(IDBKeyRange.bound(start, start + '\uffff'));
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          for (const name of ['localStorage', 'sessionStorage']) {
            try { ids.push(...Object.keys(global[name]).filter(key => key.startsWith(start))); }
            catch (_) { /* Storage unavailable. */ }
          }
          return Array.from(new Set(ids)).sort();
        },
        read(libraryId, id) {
          if (!id.startsWith(prefix(libraryId))) return null;
          let text;
          try { text = localStorage.getItem(id); } catch (_) { /* storage unavailable */ }
          if (!text) {
            try { text = sessionStorage.getItem(id); } catch (_) { /* storage unavailable */ }
          }
          if (!text) return db && readSnapshot(db, id);
          const codec = global.fflate;
          const record = JSON.parse(codec.strFromU8(codec.unzlibSync(codec.strToU8(text, true))));
          if (record.id !== id) throw new Error('波形恢复记录不匹配');
          return record;
        },
        async remove(id) {
          try {
            if (localStorage.getItem(id) !== null) {
              localStorage.removeItem(id);
              return;
            }
          } catch (_) { /* storage unavailable */ }
          if (db) await writeSnapshot(db, [], [id]);
          try { sessionStorage.removeItem(id); } catch (_) { /* storage unavailable */ }
        },
        close: () => db?.close()
      };
    },
    async archiveRecovery(key, record) {
      const database = await openSnapshotDatabase();
      const id = SNAPSHOT_KEY + ':recovery:' + key;
      try {
        if (!await readSnapshot(database, id)) await writeSnapshot(database, { id, ...record });
        return id;
      } finally { database.close(); }
    },
    async createStore(libraryId) {
      const results = await Promise.all([loadSqlite(), openSnapshotDatabase()]);
      return new BrowserWaveLibraryStore(results[0], results[1], libraryId);
    },
    async listLibraries() {
      const database = await openSnapshotDatabase();
      try {
        return await new Promise((resolve, reject) => {
          const result = [];
          const transaction = database.transaction(SNAPSHOT_STORE_NAME, 'readonly');
          const range = IDBKeyRange.bound(CATALOG_KEY_PREFIX, CATALOG_KEY_PREFIX + '\uffff');
          const request = transaction.objectStore(SNAPSHOT_STORE_NAME).openCursor(range);
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) { resolve(result.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))); return; }
            result.push(cursor.value);
            cursor.continue();
          };
          request.onerror = () => reject(request.error);
        });
      } finally { database.close(); }
    }
  };
})(window);
