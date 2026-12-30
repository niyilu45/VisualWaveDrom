(function () {
  'use strict';

  const STORAGE_KEY = 'visualwavedrom.ui.font.v1';
  const root = document.documentElement;
  const defaults = { automatic: true, scale: 100 };
  let settings = readSettings();
  let refreshFrame = 0;
  let measureFrame = 0;
  let previousFocus = null;
  let backdropPress = false;
  let storageAvailable = true;
  let channel = null;
  let browserProbe = null;
  let systemProbe = null;
  let modal = null;
  let trigger = null;
  let autoInput = null;
  let scaleInput = null;
  let percentInput = null;
  let sizeOutput = null;
  let statusOutput = null;

  function normalize(value) {
    const source = value && typeof value === 'object' ? value : {};
    const scale = Number(source.scale);
    return {
      automatic: source.automatic !== false,
      scale: Number.isFinite(scale) && scale >= 80 && scale <= 200
        ? Math.round(scale)
        : 100
    };
  }

  function readSettings() {
    try {
      return normalize(JSON.parse(window.localStorage.getItem(STORAGE_KEY)));
    } catch (_error) {
      return { automatic: true, scale: 100 };
    }
  }

  // Browser zoom already handles display DPI. Measure native text, not screen width.
  function baseFontSize() {
    const browserSize = browserProbe
      ? parseFloat(getComputedStyle(browserProbe).fontSize) || 16
      : 16;
    const systemSize = systemProbe
      ? parseFloat(getComputedStyle(systemProbe).fontSize) || browserSize
      : browserSize;
    return {
      browser: browserSize,
      size: settings.automatic ? Math.max(browserSize, systemSize) : browserSize
    };
  }

  function refreshEditors() {
    refreshFrame = 0;
    document.querySelectorAll('.CodeMirror').forEach((element) => {
      const editor = element.CodeMirror;
      if (!editor || !element.getClientRects().length) return;
      const scroll = editor.getScrollInfo();
      editor.refresh();
      editor.setOption('cursorScrollMargin', editor.defaultTextHeight() * 2);
      editor.scrollTo(scroll.left, scroll.top);
    });
    window.dispatchEvent(new CustomEvent('vwd-ui-font-change'));
  }

  function updateControls() {
    if (!modal) return;
    autoInput.checked = settings.automatic;
    scaleInput.value = String(settings.scale);
    scaleInput.setAttribute('aria-valuetext', settings.scale + '%');
    if (document.activeElement !== percentInput) percentInput.value = String(settings.scale);
    sizeOutput.textContent = settings.scale + '%';
    statusOutput.hidden = storageAvailable;
    statusOutput.textContent = storageAvailable
      ? ''
      : '\u5b57\u4f53\u5df2\u5e94\u7528\uff0c\u4f46\u6d4f\u89c8\u5668\u672a\u5141\u8bb8\u4fdd\u5b58\u8bbe\u7f6e';
  }

  function apply() {
    const base = baseFontSize();
    const percentage = Number((settings.scale * base.size / base.browser).toFixed(4)) + '%';
    if (root.style.fontSize !== percentage) {
      root.style.fontSize = percentage;
      if (!refreshFrame) refreshFrame = requestAnimationFrame(refreshEditors);
    }
    updateControls();
  }

  function scheduleMeasure() {
    if (measureFrame) return;
    measureFrame = requestAnimationFrame(() => {
      measureFrame = 0;
      apply();
    });
  }

  function saveAndApply() {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
      storageAvailable = true;
    } catch (_error) {
      storageAvailable = false;
    }
    if (channel) {
      try { channel.postMessage(settings); } catch (_error) { /* A closing window can lose its channel. */ }
    }
    apply();
  }

  function close() {
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    const target = previousFocus && previousFocus.isConnected ? previousFocus : trigger;
    target.focus({ preventScroll: true });
  }

  function open() {
    previousFocus = document.activeElement;
    modal.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    updateControls();
    autoInput.focus({ preventScroll: true });
  }

  function addClassifierSettings() {
    const button = document.createElement('button');
    button.id = 'ui-settings-classifier';
    button.type = 'button';
    button.className = 'modal-btn ui-settings-shortcuts';
    button.textContent = '\u6ce2\u5f62\u5206\u7c7b\u5668';
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-controls', 'wave-classifier-modal');
    document.getElementById('ui-settings-shortcuts').after(button);
    let dialog = null;
    let draft = [];
    let backdrop = false;
    const classifier = () => window.visualWaveDromClassifier;
    const visibleClasses = () => draft.slice(0, Number(dialog.querySelector('#wave-classifier-count').value));

    function closeClassifier() {
      dialog.hidden = true;
      modal.hidden = false;
      button.focus({ preventScroll: true });
    }

    function validateDraft() {
      const count = dialog.querySelector('#wave-classifier-count');
      const result = count.value === '' || !count.validity.valid
        ? { error: '\u5206\u7c7b\u6570\u91cf\u5e94\u4e3a 0 \u81f3 ' + classifier().maxClasses + ' \u7684\u6574\u6570', index: -1 }
        : classifier().validate(visibleClasses());
      dialog.querySelector('#wave-classifier-status').textContent = result.error || '';
      dialog.querySelector('#wave-classifier-save').disabled = !!result.error;
      count.setAttribute('aria-invalid', String(result.index === -1));
      dialog.querySelectorAll('[data-class-index]').forEach(input => {
        input.setAttribute('aria-invalid', String(Number(input.dataset.classIndex) === result.index));
      });
      return result;
    }

    function renderRows() {
      const list = dialog.querySelector('#wave-classifier-list');
      list.replaceChildren();
      visibleClasses().forEach((value, index) => {
        const label = document.createElement('label');
        label.className = 'wave-classifier-row';
        const name = document.createElement('span');
        name.textContent = '\u5206\u7c7b ' + (index + 1);
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'modal-input';
        input.dataset.classIndex = String(index);
        input.value = value;
        input.autocomplete = 'off';
        input.spellcheck = false;
        input.title = '\u6309\u5b57\u7b26\u6392\u5217\u987a\u5e8f\u5faa\u73af\u5207\u6362\uff1b\u7559\u7a7a\u4e0d\u53c2\u4e0e\u5207\u6362';
        input.setAttribute('aria-describedby', 'wave-classifier-status');
        input.addEventListener('input', () => { draft[index] = input.value; validateDraft(); });
        label.append(name, input);
        list.appendChild(label);
      });
      validateDraft();
    }

    button.addEventListener('click', () => {
      if (!classifier()) return;
      if (!dialog) {
        dialog = document.createElement('div');
        dialog.id = 'wave-classifier-modal';
        dialog.className = 'modal-overlay ui-settings-overlay';
        dialog.hidden = true;
        dialog.innerHTML = `
          <div class="modal-dialog ui-settings-dialog wave-classifier-dialog" role="dialog" aria-modal="true" aria-labelledby="wave-classifier-title">
            <div class="modal-header" id="wave-classifier-title">\u6ce2\u5f62\u5206\u7c7b\u5668</div>
            <div class="modal-body">
              <label class="ui-settings-auto" for="wave-classifier-enabled">
                <span>\u542f\u7528\u6ce2\u5f62\u5206\u7c7b\u5668</span>
                <input type="checkbox" id="wave-classifier-enabled" checked>
              </label>
              <p class="wave-classifier-help" id="wave-classifier-help"></p>
              <label class="wave-classifier-row">\u5206\u7c7b\u6570\u91cf
                <input id="wave-classifier-count" class="modal-input" type="number" min="0" step="1" required aria-describedby="wave-classifier-status">
              </label>
              <div id="wave-classifier-list"></div>
            </div>
            <div id="wave-classifier-status" class="wave-shortcut-feedback" role="status" aria-live="polite"></div>
            <div class="modal-footer">
              <button type="button" class="modal-btn" id="wave-classifier-reset">\u6062\u590d\u9ed8\u8ba4</button>
              <button type="button" class="modal-btn" id="wave-classifier-cancel">\u53d6\u6d88</button>
              <button type="button" class="modal-btn modal-btn-primary" id="wave-classifier-save">\u4fdd\u5b58</button>
            </div>
          </div>`;
        document.body.appendChild(dialog);
        const count = dialog.querySelector('#wave-classifier-count');
        count.max = String(classifier().maxClasses);
        count.addEventListener('input', () => {
          if (count.value !== '' && count.validity.valid) {
            // A count like 10 passes through 1 while typing. Only discard hidden rows on save.
            while (draft.length < Number(count.value)) draft.push('');
            renderRows();
          } else validateDraft();
        });
        dialog.querySelector('#wave-classifier-reset').addEventListener('click', () => {
          draft = classifier().defaults.slice();
          dialog.querySelector('#wave-classifier-enabled').checked = true;
          count.value = String(draft.length);
          renderRows();
        });
        dialog.querySelector('#wave-classifier-cancel').addEventListener('click', closeClassifier);
        dialog.querySelector('#wave-classifier-save').addEventListener('click', () => {
          const checked = validateDraft();
          if (checked.error) return;
          const result = classifier().save(checked.classes, dialog.querySelector('#wave-classifier-enabled').checked);
          if (result.persisted) closeClassifier();
          else dialog.querySelector('#wave-classifier-status').textContent =
            '\u5206\u7c7b\u5df2\u5e94\u7528\uff0c\u4f46\u6d4f\u89c8\u5668\u672a\u5141\u8bb8\u4fdd\u5b58\u8bbe\u7f6e\uff1b\u5173\u95ed\u9875\u9762\u540e\u5c06\u6062\u590d\u539f\u914d\u7f6e\u3002';
        });
        dialog.addEventListener('pointerdown', event => { backdrop = event.target === dialog; });
        dialog.addEventListener('click', event => {
          if (backdrop && event.target === dialog) closeClassifier();
          backdrop = false;
        });
        dialog.addEventListener('keydown', event => {
          event.stopPropagation();
          if (event.key === 'Escape') { event.preventDefault(); closeClassifier(); }
          if (event.key !== 'Tab') return;
          const controls = Array.from(dialog.querySelectorAll('input, button')).filter(el => !el.disabled);
          const first = controls[0];
          const last = controls[controls.length - 1];
          if (document.activeElement === (event.shiftKey ? first : last)) {
            event.preventDefault();
            (event.shiftKey ? last : first).focus();
          }
        });
      }
      draft = classifier().snapshot();
      dialog.querySelector('#wave-classifier-enabled').checked = classifier().isEnabled();
      const cycleKey = window.visualWaveDromShortcuts.label('cycleWave') || '\u5206\u7c7b\u5207\u6362\u5feb\u6377\u952e';
      dialog.querySelector('#wave-classifier-help').textContent = "\u9ed8\u8ba4\u5206\u4e3a 2345678= \u548c\u5176\u4f59\u5168\u90e8\u6ce2\u5f62\u4e24\u7c7b\u3002\u5355\u683c\u9009\u4e2d\u540e\u6309 {key} \u6216\u53cc\u51fb\uff0c\u53ef\u6309\u6240\u5c5e\u5206\u7c7b\u5faa\u73af\u5207\u6362\u3002\u53cc\u51fb\u65f6\u7b2c\u4e8c\u4e0b\u6309\u4f4f\u7ea6\u534a\u79d2\uff0c\u6253\u5f00\u5168\u90e8\u6ce2\u5f62\u83dc\u5355\uff1a\u6bcf\u4e2a\u5206\u7c7b\u5360\u4e00\u5217\uff0c\u672a\u5206\u7c7b\u7684\u653e\u5728\u6700\u540e\u4e00\u5217\u3002\u677e\u5f00\u540e\u53ef\u8de8\u5206\u7c7b\u70b9\u51fb\u9009\u62e9\uff1b\u5206\u7c7b\u8f83\u591a\u65f6\u53ef\u6a2a\u5411\u6eda\u52a8\u3002\u70b9\u51fb\u83dc\u5355\u5916\u6216\u6309 Esc \u53ef\u5173\u95ed\u83dc\u5355\u5e76\u53d6\u6d88\u9009\u533a\u3002\u672a\u5206\u7c7b\u6ce2\u5f62\u4e0d\u5faa\u73af\u5207\u6362\uff0c\u4f46\u53ef\u4ee5\u6253\u5f00\u83dc\u5355\u3002\u6587\u672c\u7f16\u8f91\u3001\u753b\u7b14\u3001\u5206\u7ec4\u53ca\u8fde\u63a5\u9009\u70b9\u65f6\u4e0d\u89e6\u53d1\u3002".replace('{key}', cycleKey);
      dialog.querySelector('#wave-classifier-count').value = String(draft.length);
      dialog.querySelector('#wave-classifier-help').textContent += '\u5173\u95ed\u5206\u7c7b\u5668\u540e\uff0c\u4e0a\u8ff0\u5feb\u6377\u952e\u548c\u9f20\u6807\u5207\u6362\u5747\u4e0d\u89e6\u53d1\uff0c\u666e\u901a\u6ce2\u5f62\u6309\u94ae\u4ecd\u53ef\u4f7f\u7528\u3002\u70b9\u51fb\u4fdd\u5b58\u540e\u751f\u6548\u3002';
      renderRows();
      modal.hidden = true;
      dialog.hidden = false;
      dialog.querySelector('.modal-body').scrollTop = 0;
      dialog.querySelector('input').focus({ preventScroll: true });
    });
  }

  function initCacheDialog() {
    const get = name => document.getElementById('cache-' + name);
    const trigger = document.getElementById('ui-settings-cache');
    const dialog = get('dialog');
    if (!trigger || !dialog) return;
    const directory = get('directory');
    const status = get('status');
    const browserOnly = !/^https?:$/.test(location.protocol);
    if (browserOnly) {
      get('path-controls').hidden = true;
      get('free').parentElement.hidden = true;
      get('save').hidden = true;
      get('clean').title = '只清理已关闭窗口的撤销记录，保留正在编辑的内容和旧版记录';
    }
    const size = n => n < 0 ? '未知' : n >= 1073741824 ? (n / 1073741824).toFixed(2) + ' GiB'
      : n >= 1048576 ? (n / 1048576).toFixed(2) + ' MiB' : Math.ceil(n / 1024) + ' KiB';
    let info = null;
    let busy = false;
    function controls() {
      for (const control of get('form').elements) {
        control.disabled = control !== get('close') && (busy || !info || (browserOnly && control !== get('clean')));
      }
      get('save').disabled ||= !directory.value.trim() || directory.value.trim() === info?.directory;
    }
    async function run(action) {
      if (busy || (action && !info)) return;
      busy = true;
      controls();
      status.dataset.error = 'false';
      status.textContent = action === 'clean' ? '正在清理缓存…' : action === 'save' ? '正在检查目录…' : '正在读取…';
      try {
        if (browserOnly) {
          info = await window.VisualWaveDromUndoArchive.browserCache(action === 'clean');
          get('current').textContent = '浏览器撤销缓存（不含旧版记录）';
          get('size').textContent = size(info.bytes);
          get('unused').textContent = size(info.unused);
          get('target').textContent = '仅清理已关闭窗口的撤销记录。通过 BAT 或 SH 启动可设置本地缓存目录。';
          status.textContent = action === 'clean' ? '已清理 ' + size(info.released) + '。' : '';
          return;
        }
        const options = { cache: 'no-store' };
        if (action) {
          options.method = 'POST';
          options.headers = { 'Content-Type': 'application/json', 'X-VWD-Version-Token': info.token };
          options.body = JSON.stringify({ action, directory: directory.value.trim() });
        }
        const response = await fetch('/api/cache', options);
        if (response.status === 404) throw new Error('当前服务不支持缓存管理，请更新 bin 并重启服务。');
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || '缓存操作失败');
        if (action === 'pick') {
          if (!data.canceled) directory.value = data.directory;
          status.textContent = '';
          return;
        }
        info = data;
        get('current').textContent = '当前目录：' + info.current;
        get('size').textContent = size(info.usage.bytes);
        get('unused').textContent = size(info.usage.unused);
        get('free').textContent = size(info.usage.free);
        get('target').textContent = info.pending ? '关闭全部窗口并重启服务后迁移至：' + info.target : '';
        if (action !== 'clean') directory.value = info.directory;
        status.dataset.error = String(!!info.warning);
        status.textContent = (action === 'clean' ? '已释放 ' + size(info.released) + '。' : action === 'save' ? '缓存目录已保存。' : '')
          + (info.warning || '');
      } catch (error) {
        status.dataset.error = 'true';
        status.textContent = error.message;
      } finally {
        busy = false;
        controls();
      }
    }
    trigger.addEventListener('click', () => {
      if (busy) { dialog.showModal(); return; }
      info = null;
      for (const name of ['current','size','unused','free','target']) get(name).textContent = '';
      directory.value = '';
      dialog.showModal();
      void run();
    });
    directory.addEventListener('input', controls);
    get('reset').addEventListener('click', () => { directory.value = info.default; controls(); });
    get('close').addEventListener('click', () => dialog.close());
    get('pick').addEventListener('click', () => run('pick'));
    get('clean').addEventListener('click', () => run('clean'));
    get('form').addEventListener('submit', event => { event.preventDefault(); if (!browserOnly) void run('save'); });
    dialog.addEventListener('keydown', event => event.stopPropagation());
  }

  function init() {
    initCacheDialog();
    const probes = document.createElement('div');
    probes.className = 'ui-font-probes';
    probes.setAttribute('aria-hidden', 'true');
    browserProbe = document.createElement('span');
    browserProbe.style.font = 'initial';
    systemProbe = document.createElement('span');
    systemProbe.style.font = 'menu';
    if (!systemProbe.style.font) systemProbe.style.font = 'initial';
    probes.append(browserProbe, systemProbe);
    document.body.appendChild(probes);
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(scheduleMeasure);
      observer.observe(browserProbe);
      observer.observe(systemProbe);
    }

    modal = document.getElementById('ui-settings-modal');
    trigger = document.getElementById('btn-settings');
    autoInput = document.getElementById('ui-font-auto');
    scaleInput = document.getElementById('ui-font-scale');
    percentInput = document.getElementById('ui-font-percent');
    sizeOutput = document.getElementById('ui-font-size');
    statusOutput = document.getElementById('ui-settings-status');
    if (modal && trigger) {
      trigger.addEventListener('click', open);
      autoInput.addEventListener('change', () => {
        settings.automatic = autoInput.checked;
        saveAndApply();
      });
      scaleInput.addEventListener('input', () => {
        settings.scale = Number(scaleInput.value);
        percentInput.value = String(settings.scale);
        saveAndApply();
      });
      percentInput.addEventListener('input', () => {
        const value = Number(percentInput.value);
        if (!Number.isFinite(value) || value < 80 || value > 200) return;
        settings.scale = Math.round(value);
        saveAndApply();
      });
      percentInput.addEventListener('blur', () => {
        percentInput.value = String(settings.scale);
      });
      document.getElementById('ui-settings-done').addEventListener('click', close);
      const shortcutsButton = document.getElementById('ui-settings-shortcuts');
      if (shortcutsButton) shortcutsButton.addEventListener('click', () => {
        if (!window.visualWaveDromShortcuts) return;
        modal.hidden = true;
        window.visualWaveDromShortcuts.open(() => {
          modal.hidden = false;
          shortcutsButton.focus({ preventScroll: true });
        });
      });
      if (shortcutsButton) addClassifierSettings();
      document.getElementById('ui-settings-reset').addEventListener('click', () => {
        settings = Object.assign({}, defaults);
        percentInput.value = String(settings.scale);
        saveAndApply();
      });
      modal.addEventListener('pointerdown', (event) => { backdropPress = event.target === modal; });
      modal.addEventListener('click', (event) => {
        if (event.target === modal && backdropPress) close();
        backdropPress = false;
      });
      modal.addEventListener('keydown', (event) => {
        event.stopPropagation();
        if (event.key === 'Escape') {
          event.preventDefault();
          close();
        } else if (event.key === 'Tab') {
          const controls = Array.from(modal.querySelectorAll('button, input')).filter((element) => !element.disabled);
          const next = event.shiftKey ? controls[controls.length - 1] : controls[0];
          const boundary = event.shiftKey ? controls[0] : controls[controls.length - 1];
          if (document.activeElement === boundary) {
            event.preventDefault();
            next.focus();
          }
        }
      });
    }
    try {
      channel = new BroadcastChannel(STORAGE_KEY);
      channel.addEventListener('message', (event) => {
        settings = normalize(event.data);
        apply();
      });
    } catch (_error) { /* Storage events still synchronize supported browser windows. */ }
    apply();
  }

  root.style.fontSize = settings.scale + '%';
  window.addEventListener('storage', (event) => {
    if (event.key !== STORAGE_KEY && event.key !== null) return;
    settings = readSettings();
    apply();
  });
  window.addEventListener('focus', scheduleMeasure);
  window.addEventListener('resize', scheduleMeasure);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) scheduleMeasure();
  });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
