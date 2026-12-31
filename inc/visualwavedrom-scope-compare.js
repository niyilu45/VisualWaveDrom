(function (global) {
  'use strict';
  const AXIS_HEIGHT = 38;
  const CURSOR_TAB_HEIGHT = 18;
  const CURSOR_TAB_WIDTH = 20;
  const NAME_WIDTH = 160;
  const COLLAPSED_ROW_HEIGHT = 24;
  const OVERLAY_PAIR_GAP = 6;
  const MIN_ROW_HEIGHT = 28;
  const MAX_ROW_HEIGHT = 480;
  const ROW_NAME_X = 32;
  const COLORS = ['#176ca5', '#b45c0c'];
  const CURSOR_COLORS = { A: '#1f68d5', B: '#d93025', C: '#565e68' };
  const CURSORS = ['A', 'B', 'C'];
  const SIDES = ['left', 'right'];
  const CAP_SIZE = 4;
  const DENSE_MARKERS = 128;
  const capLeft = (x, dpr, first, last) => Math.max(first, Math.min(Math.round(x * dpr), last));
  const capRight = (x, dpr, left) => Math.max(left + 1, Math.round(x * dpr));
  const icons = {
    prev: '<path d="m15 18-6-6 6-6"/>', next: '<path d="m9 18 6-6-6-6"/>',
    close: '<path d="m18 6-12 12M6 6l12 12"/>', plus: '<path d="M12 5v14M5 12h14"/>',
    minus: '<path d="M5 12h14"/>', edit: '<path d="m16 3 5 5-12 12H4v-5zM14 5l5 5"/>',
    swap: '<path d="m16 3 4 4-4 4M20 7H4m4 14-4-4 4-4m-4 4h16"/>'
  };
  function icon(name) { return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">' + icons[name] + '</svg>'; }
  function button(action, label, symbol) {
    return '<button type="button" data-action="' + action + '" title="' + label + '" aria-label="' + label + '">' + (symbol ? icon(symbol) : label) + '</button>';
  }
  function display(value) { return value == null ? '无数据' : value.unknown ? 'x' : typeof value === 'object' ? JSON.stringify(value) : String(value); }

  class ScopeComparison {
    constructor(scope) {
      this.scope = scope;
      this.active = false;
      this.generation = 0;
      this.tags = [];
      this.onTagStorage = event => {
        if (this.active && this.loadedNames && !this.tagsLocalOnly &&
            (event.key === this.tagKey() || event.key == null)) this.readTags();
      };
      this.selectedError = null;
      this.cache = null;
      this.scrollTop = 0;
      this.start = 0;
      this.end = 1;
      this.layout = 'vertical';
      this.sequence = 0;
      this.pendingChanges = new Map();
      this.previewIds = new Map();
      this.cursorSequence = 0;
      this.pairKeys = new Map();
      this.busTiles = new Map();
      this.collapsedPairs = new Set();
      this.manuallyHiddenPairs = new Set();
      this.currentDifferenceFilter = null;
      this.filteredPairs = new Set();
      this.namesHidden = { left: false, right: true };
    }

    async open() {
      if (this.active && !this.popup.closed) { this.popup.focus(); return; }
      if (this.active) this.close({ fromWindow: true });
      const width = Math.min(1440, global.screen.availWidth);
      const height = Math.min(940, global.screen.availHeight);
      const popup = global.open('', '_blank', 'popup=yes,resizable=yes,width=' + width + ',height=' + height);
      if (!popup) { this.scope.setStatus('浏览器阻止了比较窗口，请允许弹出式窗口', true); return; }
      this.popup = popup;
      this.active = true;
      global.addEventListener('storage', this.onTagStorage);
      this.layout = 'vertical';
      this.collapsedPairs.clear();
      this.manuallyHiddenPairs.clear();
      this.currentDifferenceFilter = this.differenceFilterRequest = null;
      this.filteredPairs.clear();
      this.signalRowHeight = null;
      this.namesHidden = { left: false, right: true };
      this.delayOverrides = { left: new Map(), right: new Map() };
      const opening = ++this.sequence;
      const doc = popup.document;
      doc.title = this.scope.meta.title + ' - 示波器比较';
      doc.documentElement.lang = 'zh-CN';
      document.querySelectorAll('link[href*="visualwavedrom-scope-compare.css"], link[href*="visualwavedrom-scope.css"]').forEach(css => {
        // Size the new window before the first canvas measurement, even when
        // the popup cannot reload styles from its opener.
        try {
          const rules = css.sheet?.cssRules;
          if (rules?.length) {
            const style = doc.createElement('style');
            style.textContent = Array.from(rules, rule => rule.cssText).join('\n');
            doc.head.appendChild(style);
            if (style.sheet) return;
          }
        } catch (_error) { /* file: documents may not expose CSS rules */ }
        const link = doc.createElement('link');
        link.rel = 'stylesheet'; link.href = css.href; doc.head.appendChild(link);
      });
      const viewport = doc.createElement('meta');
      viewport.name = 'viewport'; viewport.content = 'width=device-width,initial-scale=1';
      doc.head.appendChild(viewport);
      popup.addEventListener('pagehide', () => {
        if (this.popup === popup) this.close({ fromWindow: true });
      }, { once: true });
      this.root = doc.createElement('section');
      this.root.className = 'scope-comparison';
      this.root.setAttribute('aria-label', '示波器比较');
      this.root.innerHTML = `
        <div class="scope-compare-tools">
          <header class="scope-compare-toolbar">
            <strong>示波器比较</strong>
            <label>布局 <select class="scope-compare-layout" aria-label="比较布局">
              <option value="vertical">上下分屏</option><option value="horizontal">左右分屏</option><option value="overlay">信号重叠</option>
            </select></label>
            <button type="button" data-action="swap" title="交换比较图 A 和 B">${icon('swap')}交换</button>
            ${button('expand-all', '全部展开')}
            <div class="scope-compare-signal-filters">
              <button type="button" data-action="filter-signals" aria-haspopup="dialog">信号筛选</button>
              <button type="button" data-action="filter-current-differences" title="按当前选中的游标筛选">隐藏当前无差异信号</button>
            </div>
            ${button('close', '退出比较', 'close')}
          </header>
          <div class="scope-compare-controls">
            ${button('prev', '上一个错误', 'prev')}${button('next', '下一个错误', 'next')}
            <span class="scope-compare-count"></span>
            ${button('tag', '添加错误标签')}
            <label>起始 cycle <input class="scope-compare-start" type="number" min="0" step="0.5" value="0"></label>
            <label>显示 cycle <input class="scope-compare-span" type="number" min="0.5" step="0.5" value="1"></label>
            ${button('zoom-in', '放大', 'plus')}${button('zoom-out', '缩小', 'minus')}${button('fit', '适应窗口')}
            <button type="button" data-action="fit-cursors" title="显示 A、B 游标之间的区域">适应游标</button>
            <button type="button" data-action="fit-selection" title="显示当前框选区域（Z）" aria-keyshortcuts="z">适应选区</button>
          </div>
          <div class="scope-compare-cursors">
            <span>选择游标</span>
            ${CURSORS.map(name => `<button type="button" data-cursor="${name}" title="选择游标 ${name}（${name.toLowerCase()}）" aria-keyshortcuts="${name}" aria-pressed="false">${name}</button>`).join('')}
            <span>跳转到游标</span>
            ${CURSORS.map(name => `<button type="button" data-locate="${name}" aria-keyshortcuts="Shift+${name}"><span></span></button>`).join('')}
            <span class="scope-compare-cursor-signal"></span>
            <div class="scope-compare-edge">
              <label>跳转 <input type="text" class="scope-compare-condition" aria-label="游标跳转值或条件" placeholder="1,2 或 &gt;=1"></label>
              ${button('edge-prev', '跳到上一个匹配边沿（左方向键 / 鼠标上侧键）', 'prev')}
              ${button('edge-next', '跳到下一个匹配边沿（右方向键 / 鼠标下侧键）', 'next')}
            </div>
            <output class="scope-compare-measurements"><span></span> <span></span> <span></span></output>
          </div>
          <div class="scope-compare-tags" aria-label="错误位置标签"></div>
        </div>
        <div id="scope-compare-panes" class="scope-compare-panes" data-layout="vertical"></div>
        <div class="scope-compare-pan"><div class="scope-compare-pan-thumb" role="scrollbar" tabindex="-1"
          aria-controls="scope-compare-panes" aria-orientation="horizontal" aria-label="横向滚动比较波形"
          aria-valuemin="0" aria-valuemax="0" aria-valuenow="0" aria-disabled="true"></div></div>
        <footer class="scope-compare-status" role="status" aria-live="polite"></footer>
        <form class="scope-compare-delay-card" role="dialog" aria-labelledby="scope-compare-delay-title" hidden>
          <strong id="scope-compare-delay-title"></strong>
          <label class="scope-compare-delay-side">比较图 <select aria-label="偏移作用于比较图">
            <option value="left">A</option><option value="right">B</option>
          </select></label>
          <div class="scope-compare-delay-fields">
            <label title="当前比较图的公共偏移（cycle）">commDly <input name="commDly" type="number" min="-10000000" max="10000000" step="0.5" placeholder="0"></label>
            <label title="信号偏移（cycle）">dly <input name="dly" type="number" min="-10000000" max="10000000" step="0.5" placeholder="0"></label>
          </div>
          <div class="scope-compare-delay-actions"><button type="button" data-close-delay>取消</button>
            <button type="submit">应用</button></div>
        </form>`;
      doc.body.appendChild(this.root);
      this.activeCursor = ''; this.cursorPositions = { A: null, B: null, C: null };
      this.rangeSelection = null;
      this.cursorPair = 0; this.cursorSide = 'left';
      this.panesRoot = this.root.querySelector('.scope-compare-panes');
      this.selects = Object.fromEntries(SIDES.map((side, index) => {
        const select = doc.createElement('select');
        const label = index ? 'B' : 'A';
        select.className = 'scope-compare-source-select';
        select.setAttribute('aria-label', '选择比较图 ' + label);
        select.append(new popup.Option(index ? '选择比较图 B（可选）' : '请选择波形图', ''));
        select.addEventListener('change', () => {
          if (this.selects.left.value) void this.load();
        });
        return [side, select];
      }));
      this.count = this.root.querySelector('.scope-compare-count');
      this.status = this.root.querySelector('.scope-compare-status');
      this.startInput = this.root.querySelector('.scope-compare-start');
      this.spanInput = this.root.querySelector('.scope-compare-span');
      this.pan = this.root.querySelector('.scope-compare-pan');
      this.panThumb = this.pan.firstElementChild;
      this.condition = this.root.querySelector('.scope-compare-condition');
      this.navigateCursor = this.scope.createCursorNavigator(
        () => this.cursorSequence, (direction, count) => this.jumpCursor(direction, count)
      );
      this.navigate = this.scope.createCursorNavigator(
        () => this.cursorSequence, (direction, count) => this.jumpDifference(direction, count)
      );
      this.condition.addEventListener('input', () => { this.cursorSequence++; });
      this.cursorSignal = this.root.querySelector('.scope-compare-cursor-signal');
      this.measurements = this.root.querySelector('.scope-compare-measurements');
      this.delayCard = this.root.querySelector('.scope-compare-delay-card');
      this.delaySide = this.delayCard.querySelector('select');
      this.delayCard.addEventListener('submit', (event) => {
        event.preventDefault();
        void this.applyPairDelay();
      });
      this.delayCard.querySelector('[data-close-delay]').addEventListener('click', () => this.closeDelayCard());
      this.delaySide.addEventListener('change', () => this.fillDelayCard());
      this.root.addEventListener('pointerdown', (event) => {
        if (!this.delayCard.contains(event.target)) this.closeDelayCard();
      }, { capture: true });
      this.root.addEventListener('click', (event) => {
        const cursor = event.target.closest('[data-cursor], [data-locate]');
        if (cursor?.dataset.cursor) { this.selectCursor(cursor.dataset.cursor); return; }
        if (cursor?.dataset.locate) { this.locateCursor(cursor.dataset.locate); return; }
        const target = event.target.closest('[data-action]');
        if (target) void Promise.resolve(this.action(target.dataset.action)).catch((error) => {
          if (this.active) this.status.textContent = error.message;
        });
      });
      this.bindShortcuts(doc);
      this.root.querySelector('.scope-compare-layout').addEventListener('change', (event) => {
        const top = this.result ? this.pairAtOffset(this.scrollTop) : -1;
        const fraction = this.pairHeight(top) > 0
          ? (this.scrollTop - this.rowOffsets[top]) / this.pairHeight(top) : 0;
        this.layout = event.target.value;
        if (this.result) {
          this.rebuildRowOffsets();
          if (top >= 0 && top < this.result.pairs.length) {
            this.scrollTop = this.rowOffsets[top] + fraction * this.pairHeight(top);
          }
        }
        this.buildPanes();
      });
      this.startInput.addEventListener('change', () => this.setView(Number(this.startInput.value), this.end - this.start));
      this.spanInput.addEventListener('change', () => this.setView(this.start, Number(this.spanInput.value)));
      this.bindPan();
      this.resizeObserver = new popup.ResizeObserver(() => this.schedule());
      this.resizeObserver.observe(this.panesRoot);
      this.buildPanes();
      this.setBusy(true, '正在读取波形目录…');
      try {
        const documents = await this.scope.adapter.listComparisonDocuments();
        if (!this.active || opening !== this.sequence) return;
        const choices = documents.some(item => item.name === this.scope.document.name) ? documents
          : [{ name: this.scope.document.name, title: this.scope.meta.title }, ...documents];
        SIDES.forEach(side => this.populateSources(this.selects[side], choices));
        this.selects.left.value = this.scope.document.name;
        this.selects.left.options[0].disabled = true;
        this.setBusy(false);
        await this.load();
      } catch (error) { if (this.active && opening === this.sequence) this.setBusy(false, '读取目录失败：' + error.message); }
    }

    bindShortcuts(doc) {
      this.shortcutEvents = new this.popup.AbortController();
      const { signal } = this.shortcutEvents;
      doc.addEventListener('keydown', (event) => {
        if (!this.active || this.signalFilterDialog || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
        if (event.key === 'Escape') {
          if (!this.delayCard.hidden) { event.preventDefault(); this.closeDelayCard(); }
          else this.close();
          return;
        }
        if (event.ctrlKey || event.altKey || event.metaKey) return;
        if (event.target === this.condition && event.key === 'Enter') {
          event.preventDefault();
          void this.navigateCursor(event.shiftKey ? -1 : 1);
          return;
        }
        if (this.scope.isCursorShortcutInput(event.target) || this.busy || !this.result) return;
        if (/^[abc]$/i.test(event.key)) {
          event.preventDefault();
          if (!event.repeat) (event.shiftKey ? this.locateCursor : this.selectCursor).call(this, event.key.toUpperCase());
        } else if (/^(ArrowLeft|ArrowRight)$/.test(event.key)) {
          event.preventDefault();
          void this.navigateCursor(event.key === 'ArrowRight' ? 1 : -1);
        } else if (event.key.toLowerCase() === 'z' && !event.shiftKey) {
          event.preventDefault();
          if (!event.repeat) this.fitSelection();
        }
      }, { signal });
      this.scope.bindCursorSideButtons(doc, direction => { void this.navigateCursor(direction); }, signal);
    }

    populateSources(select, choices) {
      const doc = select.ownerDocument;
      const groups = new Map();
      choices.forEach(item => {
        const key = item.directoryId || 'nav-root';
        if (!groups.has(key)) {
          const group = doc.createElement('optgroup');
          group.label = item.directoryPath?.join(' / ') || '根目录';
          groups.set(key, group);
        }
        const group = groups.get(key);
        const option = new this.popup.Option(
          (item.number ? item.number + ' ' : '') + (item.title || item.name), item.name
        );
        if (item.number) option.dataset.number = item.number;
        group.appendChild(option);
      });
      const fragment = doc.createDocumentFragment();
      groups.forEach(group => fragment.appendChild(group));
      select.appendChild(fragment);
    }

    setBusy(busy, message) {
      this.busy = busy;
      this.root.setAttribute('aria-busy', String(busy));
      this.root.querySelectorAll('[data-action]').forEach((el) => {
        const action = el.dataset.action;
        el.disabled = action !== 'close' && (busy || !this.result
          || (action === 'swap' && (!this.loadedNames.right || this.loadedNames.left === this.loadedNames.right)));
      });
      SIDES.forEach(side => { this.selects[side].disabled = busy; });
      this.delaySide.disabled = busy;
      this.delayCard.querySelector('[type="submit"]').disabled = busy;
      this.root.querySelector('.scope-compare-layout').disabled = busy || !this.result || !this.loadedNames.right;
      this.startInput.disabled = this.spanInput.disabled = busy || !this.result;
      this.updatePan();
      if (message) this.status.textContent = message;
      this.updateErrorControls();
      this.updateCursorControls();
      this.updateExpandAllControl();
      this.updateSignalFilterControls();
    }

    async action(action) {
      if (action === 'close') return this.close();
      if (this.busy) return;
      if (!this.result) return;
      if (action === 'filter-signals') {
        this.signalFilterDialog = global.VisualWaveDromScopeSignalFilter.open(
          this.root.querySelector('[data-action="filter-signals"]'), this.filterSignals(), this.manuallyHiddenPairs,
          ids => this.applySignalFilter(ids), {
            currentDifferences: this.loadedNames.right ? () => this.currentDifferenceSignals() : null,
            onClose: () => { this.signalFilterDialog = null; }
          });
        return;
      }
      if (action === 'filter-current-differences') return this.toggleCurrentDifferenceFilter();
      if (action === 'swap') return this.swap();
      if (action === 'expand-all') {
        this.collapsedPairs.clear();
        this.refreshCollapsedLayout();
        return;
      }
      if (action === 'prev' || action === 'next') return this.navigate(action === 'next' ? 1 : -1);
      if (action === 'edge-prev' || action === 'edge-next') return this.navigateCursor(action === 'edge-next' ? 1 : -1);
      if (action === 'tag') return this.addTag();
      if (action === 'fit') return this.setView(0, this.result.total);
      if (action === 'fit-cursors') return this.fitCursors();
      if (action === 'fit-selection') return this.fitSelection();
      if (action.startsWith('zoom-')) this.zoomBy(action === 'zoom-in' ? 0.5 : 2);
    }

    async currentDifferenceSignals(cursor = 'C') {
      if (!this.loadedNames.right) throw new Error('请先加载两张波形图');
      const column = this.cursorPositions[cursor];
      if (column == null) throw new Error('请先定位游标 ' + cursor);
      const generation = this.generation;
      const names = await this.scope.worker.call('compare-current-differences', { generation, column });
      if (!this.active || this.busy || generation !== this.generation || !Array.isArray(names)) {
        throw new Error('比较数据已更新，请重开信号筛选');
      }
      return names;
    }

    async toggleCurrentDifferenceFilter() {
      if (this.differenceFilterRequest) return;
      if (this.currentDifferenceFilter) {
        this.currentDifferenceFilter = null;
        this.syncSignalVisibility();
        this.status.textContent = '已恢复原信号筛选';
        return;
      }
      const cursor = this.activeCursor || 'C';
      const column = this.cursorPositions[cursor];
      const request = this.differenceFilterRequest = this.currentDifferenceSignals(cursor);
      this.updateSignalFilterControls();
      try {
        const names = await request;
        if (this.differenceFilterRequest !== request) return;
        this.currentDifferenceFilter = { column, names: new Set(names) };
        this.syncSignalVisibility();
        const shown = this.result.pairs.length - this.filteredPairs.size;
        this.status.textContent = `游标 ${cursor} · ${column} cycle · ${shown} 个差异信号`;
      } catch (error) {
        if (this.differenceFilterRequest === request) throw error;
      } finally {
        if (this.differenceFilterRequest === request) {
          this.differenceFilterRequest = null;
          this.updateSignalFilterControls();
        }
      }
    }

    watches(name) {
      return this.active && !!this.loadedNames && Object.values(this.loadedNames).includes(name);
    }

    sourceChanged(name, document, previewId) {
      if (!this.watches(name)) return;
      const latest = this.previewIds.get(name);
      if (previewId && latest) {
        // An older save can finish after the next edit has already been
        // painted. Sequence numbers are only comparable within one editor.
        if (latest === previewId) return;
        const [sender, order] = previewId.split(':');
        const [previousSender, previousOrder] = latest.split(':');
        if (sender === previousSender && Number(order) < Number(previousOrder)) return;
      }
      if (previewId) this.previewIds.set(name, previewId);
      else this.previewIds.delete(name);
      this.pendingChanges.set(name, document || null);
      this.scheduleRefresh();
    }

    scheduleRefresh() {
      if (!this.active || this.busy || !(this.result || this.refreshAnchor) || !this.pendingChanges.size) return;
      clearTimeout(this.refreshTimer);
      this.refreshTimer = setTimeout(() => {
        if (!this.active || this.busy) return;
        if (this.scope.formulaRefreshInFlight || this.scope.formulaApplyInFlight) { this.scheduleRefresh(); return; }
        const changes = this.pendingChanges;
        this.pendingChanges = new Map();
        void this.load(changes);
      }, 160);
    }

    async swap() {
      if (!this.loadedNames.right || this.loadedNames.left === this.loadedNames.right) return;
      this.cursorSequence++;
      const sequence = ++this.sequence;
      const generation = this.generation;
      const selected = this.selectedError && { ...this.selectedError,
        leftValue: this.selectedError.rightValue, rightValue: this.selectedError.leftValue };
      this.setBusy(true);
      try {
        const result = await this.scope.worker.call('compare-swap', { generation });
        if (!this.active || sequence !== this.sequence) return;
        this.resetWindowRequests();
        this.generation = this.result.generation = result.generation;
        [this.result.left, this.result.right] = [this.result.right, this.result.left];
        [this.leftRenderer, this.rightRenderer] = [this.rightRenderer, this.leftRenderer];
        [this.loadedNames.left, this.loadedNames.right] = [this.loadedNames.right, this.loadedNames.left];
        [this.delayOverrides.left, this.delayOverrides.right] = [this.delayOverrides.right, this.delayOverrides.left];
        this.result.pairs.forEach(pair => {
          [pair.left, pair.right] = [pair.right, pair.left];
          pair.diagnostics = [pair.diagnostics[1], pair.diagnostics[0]];
        });
        SIDES.forEach(side => { this.selects[side].value = this.loadedNames[side]; });
        this.updatePaneTitles();
        this.cursorSide = this.cursorSide === 'left' ? 'right' : 'left';
        if (this.cache?.view.generation === generation) {
          [this.cache.left, this.cache.right] = [this.cache.right, this.cache.left];
          this.cache.view.generation = this.generation;
          if (this.drawnView) this.drawnView.generation = this.generation;
        }
        this.selectedError = selected;
        this.setBusy(false, '已交换比较图 A 和 B');
        if (selected) this.chooseError(selected);
        this.schedule();
      } finally {
        if (this.active && sequence === this.sequence) {
          if (this.busy) this.setBusy(false);
          this.scheduleRefresh();
        }
      }
    }

    updatePaneTitles() {
      SIDES.forEach(side => {
        const option = this.selects[side].selectedOptions[0];
        if (option?.value && this.result[side].title) {
          option.textContent = (option.dataset.number ? option.dataset.number + ' ' : '') + this.result[side].title;
        }
      });
    }

    async load(changes, { followFullExtent = false } = {}) {
      if (!this.selects.left.value || this.busy) return;
      const refresh = !!changes;
      const editingSide = this.delaySide.value;
      const editing = refresh && this.delayPair && this.result?.[editingSide].rows[this.delayPair[editingSide]];
      if (!editing) this.closeDelayCard();
      const sequence = ++this.sequence;
      if (!refresh) {
        this.refreshAnchor = null;
        this.hiddenPairAnchor = null;
        this.rangeSelection = null;
        this.loadedNames = Object.fromEntries(SIDES.map(side => [side, this.selects[side].value]));
        this.scope.adapter.watchComparisonDocuments?.(Object.values(this.loadedNames).filter(Boolean));
        this.pendingChanges.clear();
        this.previewIds.clear();
      }
      const { left: leftName, right: rightName } = this.loadedNames;
      this.differenceFilterRequest = null;
      if (!refresh || !rightName) this.currentDifferenceFilter = null;
      const reuseLeft = refresh && !!this.leftRenderer && !changes.has(leftName);
      const reuseRight = refresh && !!this.rightRenderer && !changes.has(rightName);
      const leftDisplay = refresh && !reuseLeft ? this.captureDisplay(this.leftRenderer) : null;
      const rightDisplay = refresh && !reuseRight ? this.captureDisplay(this.rightRenderer) : null;
      if (refresh && this.result) {
        this.refreshAnchor = {
          start: this.start, span: this.end - this.start, scroll: this.scrollTop,
          ...this.capturePairAnchor()
        };
      }
      const anchor = this.refreshAnchor;
      this.scope.log('scope-compare', { phase: 'load-start', source: leftName, target: rightName });
      this.signalFilterDialog?.suspend();
      this.setBusy(true, refresh ? '正在同步比较数据…' : '正在载入比较图并计算公式…');
      this.cursorSequence++;
      this.result = this.cache = this.selectedError = null;
      this.rowOffsets = [];
      this.displayRows = [];
      this.collapsedRuns?.clear();
      this.count.textContent = '';
      this.count.style.minWidth = '';
      // Keep only the last painted pixels while refreshing the same charts.
      // The old comparison and its hit targets must no longer be usable.
      this.releaseCanvasBuffers(refresh);
      if (!reuseLeft) this.leftRenderer = null;
      if (!reuseRight) this.rightRenderer = null;
      if (!refresh) {
        this.releaseBusTiles();
        this.tags = [];
        this.tagsLocalOnly = false;
        this.renderTags();
        this.buildPanes();
      }
      const started = performance.now();
      let polling = false;
      const timer = this.progressTimer = setInterval(async () => {
        if (polling || !this.active) return;
        polling = true;
        try {
          const progress = await this.scope.worker.call('compare-progress');
          if (this.active && this.sequence === sequence) this.status.textContent =
            (progress && progress.phase || '正在载入') + (progress && progress.name ? '：' + progress.name : '')
            + (progress && progress.rows ? ' ' + progress.row + '/' + progress.rows : '')
            + ' · ' + ((performance.now() - started) / 1000).toFixed(1) + ' s';
        } catch (_error) { /* closing the scope also closes its worker */ }
        finally { polling = false; }
      }, 250);
      try {
        // Keep only the untouched source, not the old difference table or viewport.
        this.resetWindowRequests();
        // Closing invalidates the worker snapshot. Late replies are discarded
        // by readWindow; their delivery need not delay the next chart.
        await this.scope.worker.call('compare-close', { keepLeft: reuseLeft, keepRight: reuseRight });
        if (!this.active || sequence !== this.sequence) return;
        const ownSource = this.scope.document.name;
        const documents = new Map();
        const getDocument = name => {
          if (!documents.has(name)) documents.set(name, changes?.get(name) || (name === ownSource
            ? this.scope.getComparisonDocument() : this.scope.adapter.loadComparisonDocument(name)));
          return documents.get(name);
        };
        const [leftDocument, document] = await Promise.all([
          !reuseLeft && (leftName !== ownSource || changes?.get(leftName) || this.scope.dataDraftDirty)
            ? getDocument(leftName) : null,
          reuseRight ? null : rightName ? getDocument(rightName) : { content: '{}' }
        ]);
        if (!this.active || sequence !== this.sequence) return;
        const result = await this.scope.worker.call('compare-start', { content: document?.content, transient: document?.transientState,
          leftParameterData: this.scope.parameterDataFor(leftDocument?.content),
          rightParameterData: this.scope.parameterDataFor(document?.content),
          single: !rightName,
          leftDelays: this.delayOverrides.left.get(leftName),
          rightDelays: this.delayOverrides.right.get(rightName),
          leftDocument, reuseLeft, reuseRight,
          currentNames: leftDocument ? null : this.scope.meta.rows.map((row) => this.scope.signalDisplayName(row.index)) });
        if (!this.active || sequence !== this.sequence) return;
        if (this.currentDifferenceFilter) {
          const column = this.snapColumn(this.currentDifferenceFilter.column, result.total);
          const names = await this.scope.worker.call('compare-current-differences', {
            generation: result.generation, column
          });
          if (!this.active || sequence !== this.sequence) return;
          this.currentDifferenceFilter = { column, names: new Set(names) };
        }
        this.result = result;
        this.generation = result.generation;
        if (editing && this.delayPair) {
          // A refresh may renumber duplicates or delete the row being edited.
          const rows = result[editingSide].rows;
          const pair = result.pairs.find(item => rows[item[editingSide]]?.delayKey === editing.delayKey);
          if (pair) {
            this.delayPair = pair;
            this.fillDelayCard(editing.delays);
          } else this.closeDelayCard();
        }
        this.updatePaneTitles();
        if (!reuseLeft) this.leftRenderer = this.scope.createComparisonRenderer(result.left,
          leftDocument ? leftDocument.display || this.remapDisplay(leftDisplay, result.left)
            : this.scope.comparisonDisplay(),
          leftDocument ? leftDocument.transientState : this.scope.transientFormulaState);
        else this.leftRenderer.meta = result.left;
        if (!reuseRight) this.rightRenderer = this.scope.createComparisonRenderer(result.right,
          document.display || this.remapDisplay(rightDisplay, result.right), document.transientState);
        else this.rightRenderer.meta = result.right;
        const remap = this.rebindSignals(anchor);
        this.filteredPairs = this.hiddenSignalPairs();
        this.rebuildRowOffsets();
        this.selectedError = null;
        if (anchor) {
          this.restorePairAnchor(anchor);
          for (const name of CURSORS) if (this.cursorPositions[name] != null) {
            this.cursorPositions[name] = Math.min(this.cursorPositions[name], this.snapColumn(result.total));
          }
          if (this.rangeSelection) {
            const pair = result.pairs.findIndex(item => item.name === this.rangeSelection.signal);
            const end = Math.min(result.total, this.rangeSelection.end);
            if (pair < 0 || this.filteredPairs.has(this.rangeSelection.signal) ||
                end <= this.rangeSelection.start) this.rangeSelection = null;
            else Object.assign(this.rangeSelection, { pair, end });
          }
          this.syncPaneGeometry();
          this.renderTags();
        } else {
          this.scrollTop = 0;
          this.activeCursor = ''; this.cursorPositions = { A: 0, B: Math.max(0, result.total - 1), C: null };
          this.cursorPair = 0; this.cursorSide = 'left';
          this.readTags();
          this.buildPanes();
        }
        this.ensureVisibleCursorPair();
        const warnings = result.pairs.filter((pair) => pair.diagnostics.some(Boolean));
        this.setBusy(false, warnings.length ? warnings.map((pair) => pair.name + '：' + pair.diagnostics.filter(Boolean).join('；')).join(' / ')
          : rightName ? '比较完成 · ' + result.pairs.length + ' 对信号 · ' + result.errorCount + ' 处差异'
            : result.pairs.length + ' 个信号 · 可选择比较图 B');
        this.count.textContent = rightName ? (result.errorCount ? result.errorCount + ' 处差异' : '无差异') : '';
        // Reserve the full "index / total" width before the first jump.
        this.count.style.minWidth = rightName && result.errorCount
          ? 'calc(3em + ' + (String(result.errorCount).length * 2 + 4) + 'ch)' : '';
        this.signalFilterDialog?.refresh(this.filterSignals(), remap);
        this.setView(anchor?.start ?? 0, followFullExtent ? result.total : anchor?.span ?? result.total);
        if (!refresh) this.panes[0]?.canvas.focus({ preventScroll: true });
        this.refreshAnchor = null;
        this.scope.log('scope-compare', { phase: 'ready', target: rightName, pairs: result.pairs.length,
          errorCount: result.errorCount, totalColumns: result.total, elapsedMs: Math.round(performance.now() - started) });
      } catch (error) {
        if (this.active && sequence === this.sequence) {
          this.closeDelayCard();
          this.releaseCanvasBuffers();
          this.result = this.cache = this.leftRenderer = this.rightRenderer = null;
          this.previewIds.clear();
          if (!anchor) this.pendingChanges.clear();
          await this.scope.worker.call('compare-close').catch(() => {});
          if (!this.active || sequence !== this.sequence) return;
          this.setBusy(false, '比较失败：' + error.message);
          this.signalFilterDialog?.suspend('同步失败，已暂停筛选。请检查波形数据或重新选择比较图。');
          this.scope.log('scope-compare', { phase: 'error', target: rightName, message: error.message });
        }
      } finally {
        clearInterval(timer);
        if (this.progressTimer === timer) this.progressTimer = 0;
        this.scheduleRefresh();
      }
    }

    pairDelayLabel(pair, side) {
      const left = this.result.left.rows[pair.left]?.delays;
      const right = this.result.right.rows[pair.right]?.delays;
      if (side !== 'overlay') return this.scope.signalDelayLabel(pair.name, side === 'left' ? left : right);
      if ((left?.offset || 0) === (right?.offset || 0)) return this.scope.signalDelayLabel(pair.name, left);
      const sides = [['A', left], ['B', right]].filter(([, delay]) => delay?.offset)
        .map(([label, delay]) => label + ' ' + (delay.offset > 0 ? '+' : '') + delay.offset);
      return pair.name + ' (' + sides.join(', ') + ')';
    }

    // Keep both the signal prefix and the distinguishing suffix. Reuse the
    // measured label for the lifetime of the visible row, not the whole file.
    fitSignalName(ctx, entry, text, width) {
      if (entry?.name === text && entry.width === width) return entry.label;
      let label = text;
      if (ctx.measureText(text).width > width) {
        const chars = Array.from(text);
        let lo = 0, hi = Math.min(chars.length - 1, Math.ceil(width));
        label = '…';
        while (lo < hi) {
          const n = Math.ceil((lo + hi) / 2);
          const candidate = chars.slice(0, Math.ceil(n / 2)).join('') + '…'
            + chars.slice(chars.length - Math.floor(n / 2)).join('');
          if (ctx.measureText(candidate).width > width) hi = n - 1;
          else { label = candidate; lo = n; }
        }
      }
      if (entry) Object.assign(entry, { name: text, width, label });
      return label;
    }

    openDelayCard(pair, side, x, y) {
      if (pair.left < 0 && pair.right < 0) return;
      if (side !== 'overlay' && pair[side] < 0) return;
      this.delayPair = pair;
      const chooseSide = side === 'overlay';
      this.delaySide.value = !chooseSide ? side
        : pair[this.cursorSide] >= 0 ? this.cursorSide : pair.left >= 0 ? 'left' : 'right';
      this.fillDelayCard();
      this.delayCard.hidden = false;
      const rect = this.delayCard.getBoundingClientRect();
      this.delayCard.style.left = Math.max(8, Math.min(x, this.popup.innerWidth - rect.width - 8)) + 'px';
      this.delayCard.style.top = Math.max(8, Math.min(y + 10, this.popup.innerHeight - rect.height - 8)) + 'px';
    }

    fillDelayCard(previous) {
      const side = this.delaySide.value;
      const row = this.result?.[side].rows[this.delayPair?.[side]];
      if (!row) return;
      this.delaySide.closest('label').hidden = this.layout !== 'overlay' || this.delayPair.left < 0 || this.delayPair.right < 0;
      this.delayCard.querySelector('strong').textContent = (side === 'left' ? 'A · ' : 'B · ') + this.delayPair.name;
      for (const key of ['commDly', 'dly']) {
        const input = this.delayCard.elements[key];
        if (previous && input.value !== String(previous[key] || 0)) continue;
        const value = String(row.delays?.[key] || 0);
        if (value !== input.value) input.value = value;
      }
    }

    closeDelayCard() {
      if (this.delayCard) this.delayCard.hidden = true;
      this.delayPair = null;
    }

    async applyPairDelay() {
      if (this.busy || !this.delayPair || !this.delayCard.reportValidity()) return;
      const side = this.delaySide.value;
      const row = this.result[side].rows[this.delayPair[side]];
      if (!row) return;
      const delay = Object.fromEntries(['commDly', 'dly'].map(key => [key, Number(this.delayCard.elements[key].value) || 0]));
      this.closeDelayCard();
      if (delay.commDly === row.delays.commDly && delay.dly === row.delays.dly) return;
      const name = this.loadedNames[side];
      const overrides = this.delayOverrides[side].get(name) || { signals: Object.create(null) };
      if (delay.commDly !== row.delays.commDly) overrides.commDly = delay.commDly;
      if (delay.dly !== row.delays.dly) overrides.signals[row.delayKey] = delay.dly;
      this.delayOverrides[side].set(name, overrides);
      const followFullExtent = this.start === 0 && this.end === this.result.total;
      await this.load(new Map(), { followFullExtent });
    }

    captureDisplay(renderer) {
      if (!renderer) return null;
      const rows = new Map();
      renderer.meta.rows.forEach(row => {
        rows.set(row.delayKey, {
          sourceBusFormat: row.busFormat,
          sourceAnalogFormat: row.analogFormat,
          modes: renderer.modes[row.index], busFormats: renderer.busFormats[row.index],
          analogFormats: renderer.analogFormats[row.index], rowStyles: renderer.rowStyles[row.index],
          rowHeights: renderer.rowHeights[row.index]
        });
      });
      return rows;
    }

    remapDisplay(rows, meta) {
      if (!rows) return null;
      const display = { modes: {}, busFormats: {}, analogFormats: {}, rowStyles: {}, rowHeights: {} };
      meta.rows.forEach(row => {
        const entry = rows.get(row.delayKey);
        if (!entry) return;
        Object.keys(display).forEach(key => { display[key][row.index] = entry[key]; });
        display.busFormats[row.index] = this.scope.refreshedBusFormat(row.busFormat, entry.busFormats, entry.sourceBusFormat);
        display.analogFormats[row.index] = this.scope.refreshedAnalogFormat(row.analogFormat, entry.analogFormats, entry.sourceAnalogFormat);
      });
      return display;
    }

    rebuildRowOffsets() {
      // The canvas can still show the previous rows while an expanded
      // signal loads. Only draw() can make the new hit coordinates valid.
      this.drawnView = null;
      this.rowOffsets = [0];
      this.displayRows = [];
      this.collapsedRuns = new Map();
      this.overlayLastPair = -1;
      if (this.layout === 'overlay' && this.loadedNames.right) {
        for (let index = this.result.pairs.length - 1; index >= 0; index--) {
          if (this.filteredPairs.has(this.result.pairs[index].name)) continue;
          this.overlayLastPair = index;
          break;
        }
      }
      let run = null;
      this.result.pairs.forEach((pair, index) => {
        if (this.filteredPairs.has(pair.name)) {
          this.rowOffsets.push(this.rowOffsets.at(-1));
          return;
        }
        const collapsed = this.collapsedPairs.has(pair.name);
        let height;
        if (collapsed) {
          // Consecutive visible rows may have filtered-out indices between them.
          height = run ? 0 : COLLAPSED_ROW_HEIGHT;
          if (!run) {
            run = [];
            this.collapsedRuns.set(index, run);
          }
          run.push(index);
        } else {
          run = null;
          height = this.signalRowHeight ?? Math.max(
            pair.left < 0 ? 0 : this.leftRenderer.rowHeight(pair.left),
            pair.right < 0 ? 0 : this.rightRenderer.rowHeight(pair.right));
          if (height) height += this.pairGap(index);
        }
        if (height > 0) this.displayRows.push(index);
        this.rowOffsets.push(this.rowOffsets.at(-1) + height);
      });
    }

    updateExpandAllControl() {
      this.root.querySelector('[data-action="expand-all"]').disabled =
        this.busy || !this.result || !this.collapsedPairs.size;
    }

    filterSignals() {
      const { pairs, left, right } = this.result;
      return pairs.map(pair => {
        const a = left.rows[pair.left]?.tag, b = right.rows[pair.right]?.tag;
        return { id: pair.name, name: pair.name, tags: [a, b !== a && b].filter(Boolean) };
      });
    }

    rebindSignals(anchor) {
      // Switching charts matches display names. Refreshing the same charts must
      // also distinguish a preset signal from an independent copy with that name.
      const previous = this.pairKeys;
      const counts = new Map(), names = new Map();
      const reverse = this.loadedNames.left > this.loadedNames.right;
      const nextKey = (name, ...sources) => {
        const group = JSON.stringify([name, ...sources]);
        const occurrence = counts.get(group) || 0;
        counts.set(group, occurrence + 1);
        return JSON.stringify([name, occurrence, ...sources]);
      };
      this.pairKeys = new Map();
      for (const pair of this.result.pairs) {
        const left = this.result.left.rows[pair.left], right = this.result.right.rows[pair.right];
        const base = String((left || right).name || '');
        // Order by document, not pane, so swapping A and B keeps the same binding.
        const a = left?.importPreset || '', b = right?.importPreset || '';
        const keys = {
          byName: nextKey(base),
          binding: reverse ? nextKey(base, b, a) : nextKey(base, a, b),
          members: reverse ? [right?.delayKey, left?.delayKey] : [left?.delayKey, right?.delayKey]
        };
        this.pairKeys.set(pair.name, keys);
        names.set(keys.byName, pair.name);
        if (anchor) names.set(keys.binding, pair.name);
      }
      // Importing or removing a counterpart changes the binding, not the surviving
      // signal. Never borrow a duplicate that already has an exact match.
      if (anchor) {
        const claimed = new Set();
        for (const { binding } of previous.values()) {
          if (names.has(binding)) claimed.add(names.get(binding));
        }
        for (const { binding, byName, members } of previous.values()) {
          if (names.has(binding)) continue;
          const candidate = names.get(byName);
          if (candidate == null || claimed.has(candidate)) continue;
          const next = this.pairKeys.get(candidate).members;
          if (members.some((key, i) => key != null && key === next[i]
              && (members[1 - i] == null) !== (next[1 - i] == null))) {
            names.set(binding, candidate);
          }
        }
      }
      const renamed = name => names.get(previous.get(name)?.[anchor ? 'binding' : 'byName']);
      const remap = ids => new Set(Array.from(ids, renamed).filter(name => name != null));
      this.manuallyHiddenPairs = remap(this.manuallyHiddenPairs);
      this.collapsedPairs = remap(this.collapsedPairs);
      if (anchor) {
        anchor.signal = renamed(anchor.signal);
        anchor.topSignal = renamed(anchor.topSignal);
        if (this.rangeSelection) this.rangeSelection.signal = renamed(this.rangeSelection.signal);
      }
      return remap;
    }

    applySignalFilter(ids) {
      if (!this.result || this.busy) return;
      this.manuallyHiddenPairs = ids;
      this.syncSignalVisibility();
    }

    hiddenSignalPairs() {
      const matches = this.currentDifferenceFilter?.names;
      return new Set(this.result.pairs.map(pair => pair.name).filter(name => this.manuallyHiddenPairs.has(name)
        || (matches && !matches.has(name))));
    }

    updateSignalFilterControls() {
      this.root.querySelector('[data-action="filter-signals"]').classList.toggle('is-filtered', this.manuallyHiddenPairs.size > 0);
      const button = this.root.querySelector('[data-action="filter-current-differences"]');
      button.disabled = this.busy || !this.result || !this.loadedNames?.right || !!this.differenceFilterRequest;
      button.classList.toggle('is-filtered', !!this.currentDifferenceFilter);
      button.textContent = this.currentDifferenceFilter ? '展开当前无差异信号' : '隐藏当前无差异信号';
    }

    ensureVisibleCursorPair() {
      const pairs = this.result.pairs;
      if (!pairs[this.cursorPair] || this.filteredPairs.has(pairs[this.cursorPair].name)) {
        this.cursorPair = pairs.findIndex(pair => !this.filteredPairs.has(pair.name));
      }
    }

    capturePairAnchor() {
      if (this.hiddenPairAnchor) return this.hiddenPairAnchor;
      const top = this.pairAtOffset(this.scrollTop);
      return {
        signal: this.result.pairs[this.cursorPair]?.name,
        topSignal: this.result.pairs[top]?.name,
        topOffset: this.scrollTop - this.rowOffsets[top]
      };
    }

    restorePairAnchor({ signal, topSignal, topOffset, scroll = 0 }) {
      this.hiddenPairAnchor = this.displayRows.length ? null : { signal, topSignal, topOffset };
      const pairs = this.result.pairs;
      const top = pairs.findIndex(pair => pair.name === topSignal);
      this.cursorPair = Math.max(0, pairs.findIndex(pair => pair.name === signal));
      this.scrollTop = top < 0 ? scroll
        : this.rowOffsets[top] + Math.min(topOffset, Math.max(0, this.pairHeight(top) - 1));
    }

    syncSignalVisibility() {
      this.updateSignalFilterControls();
      const ids = this.hiddenSignalPairs();
      if (ids.size === this.filteredPairs.size && [...ids].every(id => this.filteredPairs.has(id))) return;
      const hidden = this.hiddenPairAnchor;
      const anchor = hidden || (ids.size === this.result.pairs.length ? this.capturePairAnchor() : null);
      this.filteredPairs = ids;
      // Filtering changes row positions, not samples. Keep the last bounded
      // window, keyed by original pair index, until its replacement is ready.
      // A response for the previous filter cannot be painted. Do not make
      // the new selection wait for its computation or message delivery.
      if (this.loadingView) this.cancelWindow(this.loadingView);
      this.resetWindowRequests();
      if (ids.has(this.rangeSelection?.signal)) this.rangeSelection = null;
      if (!anchor) this.ensureVisibleCursorPair();
      this.cursorSequence++;
      this.refreshCollapsedLayout(anchor);
      if (!this.displayRows.length) {
        // Keep the scroll anchor even if the browser reclaims the last screen.
        if (this.hiddenPairAnchor && this.cache && typeof WeakRef === 'function') {
          this.hiddenPairAnchor.samples = new WeakRef(this.cache);
        }
        this.cache = null;
        this.releaseBusTiles();
      } else if (hidden) {
        const previous = hidden.samples?.deref();
        // A swap or reload while hidden invalidates both the rows and errors.
        if (previous?.view.generation === this.generation) this.cache = previous;
      }
      // A narrower selection can fit the cached window without a new request.
      // Evict only explicitly deselected rows and mark the holes so reselecting
      // them requests fresh samples. A temporary cursor filter can reuse them.
      if (this.cache && this.manuallyHiddenPairs.size) {
        const { view, left, right, errors } = this.cache;
        for (const index of view.indices) {
          const pair = this.result.pairs[index];
          if (!this.manuallyHiddenPairs.has(pair.name)) continue;
          left.delete(pair.left);
          right.delete(pair.right);
          errors.delete(index);
          view.filteredPairs.add(pair.name);
        }
      }
      // Leave the controls beside the last painted rows until draw() replaces
      // both together. A null drawnView prevents interaction with stale rows.
      if (!this.canPreview(this.cache?.view, this.viewport())) this.resetPaneInteractions();
    }

    refreshCollapsedLayout(anchor) {
      const top = this.pairAtOffset(this.scrollTop);
      const offset = this.scrollTop - this.rowOffsets[top];
      this.rebuildRowOffsets();
      if (anchor) {
        this.restorePairAnchor(anchor);
        this.ensureVisibleCursorPair();
      } else if (top < this.result.pairs.length) {
        this.scrollTop = this.rowOffsets[top] + (this.pairHeight(top) ? Math.min(offset, this.pairHeight(top) - 1) : 0);
      }
      this.syncPaneGeometry();
      this.updateExpandAllControl();
      this.updateCursorControls();
      this.schedule();
    }

    togglePairCollapsed(index, pane) {
      const pair = this.result?.pairs[index];
      if (!pair || this.busy || this.filteredPairs.has(pair.name)) return;
      if (!this.collapsedPairs.delete(pair.name)) {
        this.collapsedPairs.add(pair.name);
        if (this.rangeSelection?.pair === index) this.rangeSelection = null;
      }
      if (pane) pane.focusPairToggle = index;
      this.refreshCollapsedLayout();
    }

    createPairToggle(doc, index, collapsed) {
      const button = doc.createElement('button');
      button.type = 'button';
      button.dataset.pair = String(index);
      button.title = (collapsed ? '展开信号：' : '收起信号：') + this.result.pairs[index].name;
      button.setAttribute('aria-label', button.title);
      button.setAttribute('aria-expanded', String(!collapsed));
      button.innerHTML = icon(collapsed ? 'plus' : 'minus');
      return button;
    }

    drawRowControls(pane, view, height, nameWidth) {
      const visible = new Set();
      let previous = null;
      const width = nameWidth + 'px';
      if (pane.rowControls.style.width !== width) pane.rowControls.style.width = width;
      for (const index of view.indices) {
        const y = this.rowOffsets[index] - view.scrollTop;
        const rowHeight = this.pairContentHeight(index);
        if (!rowHeight || y + rowHeight <= 0 || y >= height) continue;
        visible.add(index);
        const run = this.collapsedRuns.get(index);
        let entry = pane.rowButtons.get(index);
        if (entry?.run && run && entry.run !== run && entry.run.length === run.length
            && run.every((row, i) => row === entry.run[i])) entry.run = run;
        if (!entry || entry.run !== run) {
          const doc = pane.rowControls.ownerDocument;
          let element;
          if (run) {
            element = doc.createElement('div');
            element.className = 'scope-compare-collapsed-run';
            element.setAttribute('role', 'group');
            element.setAttribute('aria-label', '连续收起的 ' + run.length + ' 个信号');
            for (const row of run) {
              element.appendChild(this.createPairToggle(doc, row, true));
            }
          } else {
            element = doc.createElement('div');
            element.className = 'scope-compare-expanded-row';
            const handle = doc.createElement('span');
            handle.className = 'scope-compare-row-resize';
            handle.dataset.resizePair = String(index);
            handle.tabIndex = 0;
            handle.title = '拖动调整所有信号行高';
            handle.setAttribute('role', 'separator');
            handle.setAttribute('aria-label', handle.title);
            handle.setAttribute('aria-orientation', 'horizontal');
            handle.setAttribute('aria-valuemin', String(MIN_ROW_HEIGHT));
            handle.setAttribute('aria-valuemax', String(MAX_ROW_HEIGHT));
            element.append(this.createPairToggle(doc, index, false), handle);
          }
          // Preserve tab order while reusing the rows that stayed on screen.
          if (entry) entry.element.replaceWith(element);
          else pane.rowControls.insertBefore(element, previous ? previous.nextElementSibling : pane.rowControls.firstElementChild);
          entry = { element, run };
          pane.rowButtons.set(index, entry);
        }
        previous = entry.element;
        const top = y + 'px';
        if (entry.element.style.top !== top) entry.element.style.top = top;
        if (!run) {
          const height = rowHeight + 'px';
          if (entry.element.style.height !== height) {
            entry.element.style.height = height;
            entry.element.lastElementChild.setAttribute('aria-valuenow', String(rowHeight));
          }
        }
      }
      for (const [index, entry] of pane.rowButtons) {
        if (visible.has(index)) continue;
        entry.element.remove();
        pane.rowButtons.delete(index);
      }
      if (pane.focusPairToggle != null) {
        const button = pane.rowControls.querySelector('button[data-pair="' + pane.focusPairToggle + '"]');
        if (button) {
          button.focus({ preventScroll: true });
          const run = button.closest('.scope-compare-collapsed-run');
          if (run && button.offsetLeft + button.offsetWidth > run.scrollLeft + run.clientWidth) {
            run.scrollLeft = button.offsetLeft + button.offsetWidth - run.clientWidth;
          }
        }
        pane.focusPairToggle = null;
      }
    }

    pairHeight(index) { return this.rowOffsets[index + 1] - this.rowOffsets[index]; }

    pairGap(index) {
      const pair = this.result?.pairs[index];
      return pair && index < this.overlayLastPair && !this.filteredPairs.has(pair.name)
        && !this.collapsedPairs.has(pair.name) ? OVERLAY_PAIR_GAP : 0;
    }

    pairContentHeight(index) { return Math.max(0, this.pairHeight(index) - this.pairGap(index)); }

    resizeSignalRows(height, anchor) {
      height = Math.max(MIN_ROW_HEIGHT, Math.min(MAX_ROW_HEIGHT, Math.round(height)));
      if (!this.result || this.busy || height === this.signalRowHeight) return;
      // Resizing all rows also moves every boundary above the handle. Keep
      // the grabbed row's top fixed so its lower edge tracks the pointer.
      const index = anchor?.index ?? this.pairAtOffset(this.scrollTop);
      const top = anchor?.top ?? this.rowOffsets[index] - this.scrollTop;
      this.signalRowHeight = height;
      this.rebuildRowOffsets();
      if (index < this.result.pairs.length) {
        this.scrollTop = this.rowOffsets[index] - top;
      }
      this.syncPaneGeometry();
      this.schedule();
    }

    bindRowResize(controls) {
      const anchorFor = (handle, scrollTop) => {
        const index = Number(handle.dataset.resizePair);
        return { index, top: this.rowOffsets[index] - scrollTop };
      };
      controls.addEventListener('pointerdown', event => {
        const handle = event.target.closest('[data-resize-pair]');
        if (!handle || event.isPrimary === false || event.button !== 0 || this.busy || !this.drawnView || this.rowResize) return;
        event.preventDefault();
        controls.setPointerCapture(event.pointerId);
        this.rowResize = {
          controls, id: event.pointerId, y: event.clientY,
          anchor: anchorFor(handle, this.drawnView?.scrollTop ?? this.scrollTop),
          height: this.pairContentHeight(Number(handle.dataset.resizePair))
        };
        controls.classList.add('is-resizing');
      });
      controls.addEventListener('pointermove', event => {
        const drag = this.rowResize;
        if (!drag || drag.controls !== controls || drag.id !== event.pointerId) return;
        this.pendingRowResize = { height: drag.height + event.clientY - drag.y, anchor: drag.anchor };
        this.schedule();
      });
      const finish = event => {
        const drag = this.rowResize;
        if (!drag || drag.controls !== controls || drag.id !== event.pointerId) return;
        this.rowResize = null;
        controls.classList.remove('is-resizing');
        if (controls.hasPointerCapture(event.pointerId)) controls.releasePointerCapture(event.pointerId);
      };
      controls.addEventListener('pointerup', finish);
      controls.addEventListener('pointercancel', finish);
      controls.addEventListener('lostpointercapture', finish);
      controls.addEventListener('keydown', event => {
        const handle = event.target.closest('[data-resize-pair]');
        if (!handle || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault();
        if (!this.drawnView || this.busy || this.rowResize) return;
        // Accumulate key repeats before the next paint, just like a drag.
        const anchor = anchorFor(handle, this.scrollTop);
        const current = this.pendingRowResize?.height ?? this.pairContentHeight(anchor.index);
        const height = Math.max(MIN_ROW_HEIGHT, Math.min(MAX_ROW_HEIGHT, current + (event.key === 'ArrowDown' ? 4 : -4)));
        this.pendingRowResize = { height, anchor };
        this.schedule();
      });
    }

    displayIndexAt(offset) {
      let lo = 0, hi = this.displayRows.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (this.rowOffsets[this.displayRows[mid] + 1] <= offset) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    }

    pairAtOffset(offset) {
      return this.displayRows[this.displayIndexAt(offset)] ?? this.result.pairs.length;
    }

    // Budget scroll buffers in displayed rows, but keep original pair
    // indices for hit testing, difference markers and cache intersections.
    displayRange(first, limit) {
      const indices = this.displayRows.slice(first, limit);
      const rowStart = indices[0] ?? this.result.pairs.length;
      return { first, indices, rowStart, rowEnd: indices.length ? indices.at(-1) + 1 : rowStart };
    }

    syncPaneGeometry() {
      const total = this.rowOffsets.at(-1);
      this.panes.forEach(pane => { pane.spacer.style.height = total + 'px'; });
      const height = Math.max(...this.panes.map(pane => pane.viewport.clientHeight));
      this.scrollTop = Math.max(0, Math.min(this.scrollTop, total - height));
      this.panes.forEach(pane => { pane.viewport.scrollTop = this.scrollTop; });
    }

    fitCursors() {
      if (!this.result || this.busy) return;
      const { A, B } = this.cursorPositions;
      if (A == null || B == null) return;
      const span = Math.max(1, Math.abs(B - A));
      this.setView((A + B - span) / 2, span);
    }

    fitSelection() {
      if (!this.result || this.busy) return;
      const range = this.rangeSelection;
      clearTimeout(this.selectionHintTimer);
      if (!range || range.end <= range.start) {
        const previous = this.status.textContent;
        const message = '请选中一段波形';
        this.status.textContent = message;
        this.selectionHintTimer = setTimeout(() => {
          if (this.active && this.status.textContent === message) this.status.textContent = previous === message ? '' : previous;
        }, 1000);
        return;
      }
      this.setView(range.start, range.end - range.start);
    }

    updatePan() {
      const total = this.result?.total || 1;
      const span = this.result ? this.end - this.start : total;
      const max = Math.max(0, total - span);
      const enabled = !this.busy && max > 1e-9;
      if (!enabled) this.finishPanDrag();
      const progress = max > 0 ? Math.min(max, this.start) / max * 100 : 0;
      this.panThumb.style.width = Math.min(100, span / total * 100) + '%';
      // The offset uses the actual thumb width, including the CSS minimum.
      this.panThumb.style.left = progress + '%';
      this.panThumb.style.transform = 'translateX(' + -progress + '%)';
      this.panThumb.tabIndex = enabled ? 0 : -1;
      this.panThumb.setAttribute('aria-disabled', String(!enabled));
      this.panThumb.setAttribute('aria-valuemax', String(Number(max.toFixed(6))));
      this.panThumb.setAttribute('aria-valuenow', String(Number(Math.min(max, this.start).toFixed(6))));
    }

    finishPanDrag() {
      const drag = this.panDrag;
      if (!drag) return;
      this.panDrag = null;
      this.pan.classList.remove('dragging');
      if (this.pan.hasPointerCapture(drag.id)) this.pan.releasePointerCapture(drag.id);
    }

    bindPan() {
      const pan = this.pan, thumb = this.panThumb;
      const move = (event) => {
        const drag = this.panDrag;
        if (!drag || drag.id !== event.pointerId || drag.generation !== this.generation || this.busy || !this.result) return;
        this.setView(drag.start + (event.clientX - drag.x) * drag.scale, drag.span, true);
      };
      pan.addEventListener('pointerdown', event => {
        if (event.isPrimary === false || event.button !== 0 || thumb.tabIndex < 0 || this.panDrag) return;
        const rect = pan.getBoundingClientRect();
        const handle = thumb.getBoundingClientRect();
        const travel = rect.width - handle.width;
        if (travel <= 0) return;
        event.preventDefault();
        const span = this.end - this.start;
        const scale = (this.result.total - span) / travel;
        // A rounded CSS position can be thousands of cycles off on sparse traces.
        const start = event.target === thumb ? this.start : (event.clientX - rect.left - handle.width / 2) * scale;
        thumb.focus({ preventScroll: true });
        pan.setPointerCapture(event.pointerId);
        this.panDrag = { id: event.pointerId, x: event.clientX, start, span, scale, generation: this.generation };
        pan.classList.add('dragging');
        if (event.target !== thumb) move(event);
      });
      pan.addEventListener('pointermove', move);
      const finish = event => {
        if (this.panDrag?.id === event.pointerId) this.finishPanDrag();
      };
      for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) pan.addEventListener(type, finish);
      for (const type of ['blur', 'resize']) {
        this.popup.addEventListener(type, () => this.finishPanDrag(), { signal: this.shortcutEvents.signal });
      }
      thumb.addEventListener('keydown', event => {
        if (thumb.tabIndex < 0) return;
        const span = this.end - this.start;
        const key = event.key;
        const step = Math.max(0.5, span / 20);
        const target = { ArrowLeft: this.start - step, ArrowRight: this.start + step,
          PageUp: this.start - span, PageDown: this.start + span, Home: 0, End: this.result.total }[key];
        if (target === undefined) return;
        event.preventDefault(); event.stopPropagation();
        this.setView(target, span);
      });
    }

    releasePanePan(pane) {
      const drag = pane.drag;
      if (!drag) return;
      pane.drag = null;
      drag.events.abort();
      if (drag.id != null && pane.canvas.hasPointerCapture(drag.id)) {
        pane.canvas.releasePointerCapture(drag.id);
      }
    }

    releaseBusTiles() {
      this.busTiles.forEach(tile => { tile.width = tile.height = 0; });
      this.busTiles.clear();
    }

    resetPaneInteractions() {
      this.finishPanDrag();
      this.drawnView = null;
      this.rowResize = null;
      this.pendingRowResize = null;
      this.panes?.forEach(pane => {
        this.releasePanePan(pane);
        pane.rangeDrag = pane.cursorDrag = null;
        pane.rowControls.classList.remove('is-resizing');
      });
    }

    releaseCanvasBuffers(keepFrame = false) {
      this.resetPaneInteractions();
      // Return scratch surfaces now, even when the last frame stays visible.
      // Firefox shares its analog buffer with the main scope.
      for (const renderer of [this.leftRenderer, this.rightRenderer]) {
        const strip = renderer?.analogStrip;
        if (strip?.ctx && strip !== this.scope.analogStrip) {
          strip.ctx.canvas.width = strip.ctx.canvas.height = 0;
          renderer.analogStrip = {};
        }
        renderer?.unknownStrips?.forEach(({ surface }) => {
          if (surface) surface.canvas.width = surface.canvas.height = 0;
        });
        renderer?.unknownStrips?.clear();
      }
      this.panes?.forEach(pane => {
        if (!keepFrame) pane.canvas.width = pane.canvas.height = pane.cursorCanvas.width = pane.cursorCanvas.height = 0;
        pane.rowControls.replaceChildren();
        pane.rowButtons.clear();
      });
    }

    buildPanes() {
      const document = this.panesRoot.ownerDocument;
      this.releaseCanvasBuffers();
      this.panesRoot.replaceChildren();
      this.panes = [];
      const single = !this.selects.right.value;
      this.panesRoot.dataset.layout = single ? 'single' : this.layout;
      (single ? ['left'] : this.layout === 'overlay' ? ['overlay'] : ['left', 'right']).forEach((side) => {
        const pane = document.createElement('section');
        pane.className = 'scope-compare-pane';
        const heading = document.createElement('header');
        (single || side === 'overlay' ? SIDES : [side]).forEach((source) => {
          const label = document.createElement('span');
          label.style.color = COLORS[source === 'left' ? 0 : 1];
          label.textContent = source === 'left' ? 'A' : 'B';
          heading.append(label, this.selects[source]);
        });
        const body = document.createElement('div');
        body.className = 'scope-compare-canvas-wrap';
        const viewport = document.createElement('div');
        viewport.className = 'scope-compare-scroll';
        const spacer = document.createElement('div');
        spacer.style.height = (this.result ? this.rowOffsets.at(-1) : 0) + 'px';
        viewport.appendChild(spacer);
        const canvas = document.createElement('canvas');
        // The plot is always white-backed. Only the cursor layer needs alpha.
        // An opaque canvas is initially black until its first complete frame.
        canvas.style.visibility = 'hidden';
        this.scope.preparePlotCanvas(canvas, { opaque: true });
        canvas.tabIndex = 0;
        const cursorCanvas = document.createElement('canvas');
        cursorCanvas.className = 'scope-compare-cursor-layer';
        cursorCanvas.setAttribute('aria-hidden', 'true');
        canvas.setAttribute('aria-label', side === 'overlay' ? 'A 与 B 重叠波形'
          : (side === 'left' ? 'A 波形' : 'B 波形'));
        canvas.setAttribute('role', 'img');
        const rowControls = document.createElement('div');
        rowControls.className = 'scope-compare-row-controls';
        this.bindRowResize(rowControls);
        rowControls.addEventListener('click', (event) => {
          const control = event.target.closest('button[data-pair]');
          if (control && this.drawnView) this.togglePairCollapsed(Number(control.dataset.pair), item);
        });
        body.append(viewport, canvas, cursorCanvas, rowControls);
        pane.append(heading, body);
        this.panesRoot.appendChild(pane);
        const item = { side, viewport, spacer, canvas, cursorCanvas, rowControls, rowButtons: new Map() };
        if (!single && this.layout === 'horizontal') {
          const names = this.root.ownerDocument.createElement('div');
          names.className = 'scope-compare-name-header';
          const label = this.root.ownerDocument.createElement('span');
          label.textContent = '信号 / cycle';
          const toggle = this.root.ownerDocument.createElement('button');
          toggle.type = 'button';
          const update = () => {
            const hidden = this.namesHidden[side];
            const title = (hidden ? '显示' : '隐藏') + (side === 'left' ? ' A ' : ' B ') + '信号名';
            toggle.title = title;
            toggle.setAttribute('aria-label', title);
            toggle.setAttribute('aria-expanded', String(!hidden));
            toggle.innerHTML = icon(hidden ? 'next' : 'prev');
            names.classList.toggle('is-hidden', hidden);
            label.hidden = hidden;
            rowControls.hidden = hidden;
          };
          toggle.addEventListener('click', () => {
            this.namesHidden[side] = !this.namesHidden[side];
            update();
            this.schedule();
          });
          names.append(label, toggle);
          body.append(names);
          item.namesHeader = names;
          update();
        }
        this.panes.push(item);
        viewport.scrollTop = this.scrollTop;
        const syncScroll = () => {
          // A mirrored scroll event can arrive after the other pane has already
          // received the next wheel input. Never write the old offset back.
          if (!this.panes.includes(item) || viewport.scrollTop === this.scrollTop) return;
          const limit = Math.min(...this.panes.map(pane => pane.viewport.scrollHeight - pane.viewport.clientHeight));
          const next = Math.min(viewport.scrollTop, limit);
          const changed = next !== this.scrollTop;
          this.scrollTop = next;
          this.panes.forEach(other => { if (other.viewport.scrollTop !== this.scrollTop) other.viewport.scrollTop = this.scrollTop; });
          if (changed) {
            this.schedule();
            this.scheduleScrollStop();
          }
        };
        viewport.addEventListener('scroll', syncScroll);
        body.addEventListener('wheel', (event) => {
          event.preventDefault();
          const names = this.nameWidth(item);
          const width = Math.max(1, canvas.clientWidth - names);
          const { horizontal, pixels } = this.scope.wheelMotion(event, width, viewport.clientHeight);
          if (!pixels) return;
          if (event.ctrlKey || event.metaKey) {
            const rect = canvas.getBoundingClientRect();
            const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left - names) / Math.max(1, rect.width - names)));
            this.zoomBy(Math.exp(Math.max(-1, Math.min(1, pixels / 400))), ratio);
          } else if (horizontal) {
            const run = event.target.closest('.scope-compare-collapsed-run');
            if (run && run.scrollWidth > run.clientWidth) {
              run.scrollLeft += pixels;
              return;
            }
            this.setView(this.start + pixels * (this.end - this.start) / width, this.end - this.start, true);
          } else {
            // The next wheel event can land in the other pane before the
            // browser delivers either pane's scroll event.
            this.scope.scrollViewportBy(viewport, pixels * 0.5, this);
            syncScroll();
          }
        }, { passive: false });
        let stalePress = false;
        canvas.addEventListener('click', (event) => {
          // A release can produce a click after the replacement frame arrives.
          if (stalePress && event.detail) { stalePress = false; return; }
          if (performance.now() < (item.suppressClickUntil || 0)) return;
          void this.selectAt(event, item);
        });
        const startDrag = event => {
          if (event.isPrimary === false || item.drag || item.cursorDrag || item.rangeDrag) return;
          stalePress = event.button === 0 && (!this.drawnView || this.busy);
          if (stalePress || !this.result || this.busy) return;
          // Suppress the click from the previous gesture, not a new press.
          item.suppressClickUntil = 0;
          const touch = event.pointerType === 'touch';
          if (event.button === 0 || event.button === 1) {
            canvas.focus({ preventScroll: true });
          }
          if (event.button === 0 && this.startCursorDrag(event, item)) return;
          if (event.button === 0 && !touch && this.startRangeDrag(event, item)) return;
          if (event.button !== 1 && !touch) return;
          event.preventDefault();
          if (event.pointerId != null) canvas.setPointerCapture(event.pointerId);
          const events = new this.popup.AbortController();
          item.drag = { id: event.pointerId, events, x: event.clientX, y: event.clientY,
            lastX: event.clientX, lastY: event.clientY, touch, moved: false };
          this.popup.addEventListener('blur', () => this.releasePanePan(item), { signal: events.signal });
          if (event.pointerId == null) {
            const options = { capture: true, signal: events.signal };
            this.popup.addEventListener('mousemove', moveDrag, options);
            this.popup.addEventListener('mouseup', up => {
              if (up.button === 1) finishDrag(up);
            }, options);
          }
        };
        canvas.addEventListener('pointerdown', startDrag);
        // Some Firefox versions report a middle press as pointermove + mousedown.
        canvas.addEventListener('mousedown', event => {
          if (event.button === 1 && !(event.buttons & 1)) startDrag(event);
        });
        const moveDrag = event => {
          if (item.cursorDrag) { this.moveCursorDrag(event, item); return; }
          if (item.rangeDrag) { this.moveRangeDrag(event, item); return; }
          const drag = item.drag;
          if (!drag || drag.id !== event.pointerId) {
            let title = '';
            if (this.drawnView && this.result && event.offsetX < item.nameWidth && event.offsetY >= AXIS_HEIGHT) {
              const y = event.offsetY - AXIS_HEIGHT + this.drawnView.scrollTop;
              const row = this.pairAtOffset(y);
              const entry = item.rowButtons.get(row);
              if (entry?.name && y - this.rowOffsets[row] < this.pairContentHeight(row)) title = entry.name;
            }
            if (canvas.title !== title) canvas.title = title;
            return;
          }
          const dx = event.clientX - drag.x;
          const dy = event.clientY - drag.y;
          if (!drag.moved && Math.abs(dx) + Math.abs(dy) <= 5) return;
          drag.moved = true;
          // A wheel or a cursor jump may have changed the view since the press.
          if (drag.touch && Math.abs(dy) >= Math.abs(dx)) {
            this.scope.scrollViewportBy(viewport, drag.lastY - event.clientY, drag);
            syncScroll();
          } else {
            const span = this.end - this.start;
            const width = Math.max(1, canvas.clientWidth - this.nameWidth(item));
            this.setView(this.start + (drag.lastX - event.clientX) * span / width, span, true);
          }
          drag.lastX = event.clientX;
          drag.lastY = event.clientY;
        };
        canvas.addEventListener('pointermove', moveDrag);
        const finishDrag = event => {
          if (item.cursorDrag) { this.finishCursorDrag(event, item); return; }
          if (item.rangeDrag) { this.finishRangeDrag(event, item); return; }
          const drag = item.drag;
          if (!drag || drag.id !== event.pointerId) return;
          this.releasePanePan(item);
          if (drag.moved) item.suppressClickUntil = performance.now() + 400;
          else if (drag.touch) {
            item.suppressClickUntil = performance.now() + 400;
            void this.selectAt(event, item);
          }
        };
        canvas.addEventListener('pointerup', finishDrag);
        const cancelDrag = event => {
          if (item.rangeDrag) this.finishRangeDrag(event, item, true);
          if (item.drag?.id === event.pointerId) this.releasePanePan(item);
          if (item.cursorDrag?.pointerId === event.pointerId) {
            const drag = item.cursorDrag;
            item.cursorDrag = null;
            if (drag.moved && drag.generation === this.generation) {
              this.cursorPositions[drag.name] = drag.previous;
              this.updateCursorControls();
              this.drawCursorOverlays();
            }
          }
        };
        canvas.addEventListener('pointercancel', cancelDrag);
        canvas.addEventListener('lostpointercapture', cancelDrag);
      });
      if (this.result) {
        this.syncPaneGeometry();
        const view = this.viewport();
        if (this.covers(this.cache?.view, view, false)) this.draw(view);
      }
      this.schedule();
    }

    nameWidth(pane = this.panes[0]) {
      if (pane?.namesHeader && this.namesHidden[pane.side]) return 0;
      const width = pane?.canvas.clientWidth || 600;
      const tabSpace = CURSORS.length * (CURSOR_TAB_WIDTH + 2);
      return Math.min(NAME_WIDTH, Math.max(54, width - tabSpace),
        Math.max(pane?.namesHeader ? 105 : 85, width * 0.26));
    }

    zoomBy(factor, pointerRatio) {
      if (!this.result || this.busy) return;
      const old = this.end - this.start;
      const span = Math.max(0.5, Math.min(this.result.total, old * factor));
      // Clamp before computing the anchor so zooming at the limit cannot pan.
      if (Math.abs(span - old) < 1e-9) return;
      if (pointerRatio != null) {
        this.setView(this.start + pointerRatio * (old - span), span);
        return;
      }
      const selected = this.selectedError?.position ?? this.selectedError?.start;
      const center = selected != null && selected >= this.start && selected < this.end
        ? selected : (this.start + this.end) / 2;
      this.setView(center - span / 2, span);
    }

    setView(start, span, panning = false) {
      if (!this.result) return;
      if (!Number.isFinite(span) || !Number.isFinite(start)) return;
      this.allowPanPreview = panning;
      span = Math.max(0.5, Math.min(this.result.total, span));
      if (this.panDrag && (!panning || span !== this.panDrag.span)) this.finishPanDrag();
      const nextStart = Math.max(0, Math.min(this.result.total - span, start));
      const nextEnd = nextStart + span;
      const changed = this.start !== nextStart || this.end !== nextEnd;
      this.start = nextStart;
      this.end = nextEnd;
      this.startInput.value = Number(this.start.toFixed(3));
      this.spanInput.value = Number(span.toFixed(3));
      if (this.spanInput.max !== String(this.result.total)) {
        this.startInput.max = Math.max(0, this.result.total - 0.5);
        this.spanInput.max = this.result.total;
        const digits = String(Math.ceil(this.result.total)).length;
        this.root.style.setProperty('--scope-cycle-width', (digits + 4) + 'ch');
      }
      this.updatePan();
      if (changed || this.drawnView?.start !== nextStart || this.drawnView?.end !== nextEnd) this.schedule();
    }

    schedule() {
      if (!this.active || !this.result) return;
      if (this.frame) return;
      this.frame = this.popup.requestAnimationFrame(() => {
        if (this.pendingRowResize) {
          const { height, anchor } = this.pendingRowResize;
          this.pendingRowResize = null;
          this.resizeSignalRows(height, anchor);
        }
        this.frame = 0;
        void this.render();
      });
    }

    viewportRows(scrollTop, height) {
      const first = this.displayIndexAt(scrollTop);
      const last = this.displayIndexAt(scrollTop + height);
      return { scrollTop, ...this.displayRange(first, last + 1) };
    }

    viewport() {
      const width = Math.max(32, ...this.panes.map(pane => pane.canvas.clientWidth - this.nameWidth(pane)));
      const height = Math.max(0, ...this.panes.map(pane => pane.canvas.clientHeight - AXIS_HEIGHT));
      return { start: this.start, end: this.end, ...this.viewportRows(this.scrollTop, height),
        width, height, generation: this.generation };
    }

    // Fast scrolling can outrun every worker response. Show the nearest
    // complete viewport on the way to the target without moving the scrollbar.
    scrollPreview(coverage, view) {
      // Filtering clears the last frame. Use the request's starting point
      // until the first complete screen has arrived.
      const drawn = this.drawnView || coverage?.origin;
      if (!coverage || !drawn || drawn.generation !== view.generation || coverage.generation !== view.generation
          || coverage.filteredPairs !== this.filteredPairs
          || drawn.width !== view.width || drawn.height !== view.height) return null;
      if (drawn.start !== view.start || drawn.end !== view.end) {
        // Keep a pending time strip if it can still advance the whole screen
        // toward the latest target. Never stretch it on zoom or overshoot a turn.
        const span = view.end - view.start;
        if (!this.allowPanPreview || drawn.scrollTop !== view.scrollTop
            || Math.abs(drawn.end - drawn.start - span) > 1e-7
            || coverage.end - coverage.start < span) return null;
        const start = Math.max(coverage.start, Math.min(coverage.end - span, view.start));
        const progress = (start - drawn.start) / (view.start - drawn.start);
        if (!(progress > 0 && progress <= 1)) return null;
        const preview = { ...view, start, end: start + span };
        return this.covers(coverage, preview) ? preview : null;
      }
      if (drawn.scrollTop === view.scrollTop) return null;
      const min = this.rowOffsets[coverage.rowStart];
      // displayIndexAt includes the row touching the lower edge.
      const max = this.rowOffsets[coverage.rowEnd] - view.height - 1;
      if (min > max) return null;
      const scrollTop = Math.max(min, Math.min(max, view.scrollTop));
      // A direction change can leave an older request beyond the new target.
      const progress = (scrollTop - drawn.scrollTop) / (view.scrollTop - drawn.scrollTop);
      if (!(progress > 0 && progress <= 1)) return null;
      const preview = { ...view, ...this.viewportRows(scrollTop, view.height) };
      return this.covers(coverage, preview) ? preview : null;
    }

    hasPair(coverage, index) {
      if (index < coverage.rowStart || index >= coverage.rowEnd) return false;
      const name = this.result.pairs[index].name;
      return !coverage.filteredPairs.has(name) && !coverage.collapsedPairs.has(name);
    }

    covers(coverage, view, precise = true) {
      if (!coverage || coverage.generation !== view.generation) return false;
      if (!this.displayRows.length) return true;
      if (coverage.start > view.start + 1e-9
          || coverage.end < view.end - 1e-9 || coverage.rowStart > view.rowStart || coverage.rowEnd < view.rowEnd) return false;
      // A previous filter or collapsed group can leave holes inside the range.
      if (coverage.filteredPairs !== this.filteredPairs || coverage.collapsedPairs.size) {
        for (const index of view.indices) {
          if (!this.collapsedPairs.has(this.result.pairs[index].name) && !this.hasPair(coverage, index)) return false;
        }
      }
      if (!precise) return true;
      const density = view.width / (view.end - view.start);
      if (coverage.exactRows && density >= coverage.density) return true;
      return Math.abs(coverage.density - density) <= density * 0.05;
    }

    canPreview(coverage, view) {
      if (!this.covers(coverage, view, false)) return false;
      const ratio = coverage.density * (view.end - view.start) / view.width;
      return ratio >= 0.5 && ratio <= 2;
    }

    windowPayload(view, reuse, old = this.cache?.view) {
      // Cloning every signal's display settings on each scroll is expensive.
      // Multi-wave rows also need the analog formats of off-screen sources.
      const { start, end, width, generation, windowToken, rowStart, rowEnd } = view;
      const compatible = reuse && old && !old.cancelled && old.generation === generation
        && old.start === start && old.end === end && old.width === width;
      const pairIndices = [];
      for (const i of view.indices) {
        if (view.collapsedPairs.has(this.result.pairs[i].name)) continue;
        if (compatible && this.hasPair(old, i)) reuse.push(i);
        else pairIndices.push(i);
      }
      const request = { start, end, width, generation, windowToken, rowStart, rowEnd, pairIndices, compactDifferences: true };
      for (const side of SIDES) {
        const renderer = side === 'left' ? this.leftRenderer : this.rightRenderer;
        const rows = pairIndices.map(i => this.result.pairs[i][side]).filter(i => i >= 0);
        const formats = renderer.windowRowFormats(renderer, rows);
        request[side + 'Modes'] = formats.modes;
        request[side + 'BusFormats'] = formats.busFormats;
        request[side + 'AnalogFormats'] = formats.analogFormats;
      }
      return request;
    }

    resetWindowRequests() {
      clearTimeout(this.scrollStopTimer);
      this.scrollStopTimer = 0;
      // The worker cancels through the latest token, but either reply may
      // already be on its way to this window.
      if (this.loadingView) this.loadingView.cancelled = true;
      if (this.earlierView) this.earlierView.cancelled = true;
      this.earlierView = this.earlierRequest = null;
      this.loadingView = this.windowRequest = null;
      this.rendering = this.renderQueued = false;
    }

    cancelWindow(view) {
      if (view.cancelled) return;
      view.cancelled = true;
      void this.scope.worker.call('compare-cancel-window', {
        generation: view.generation, token: view.windowToken
      }).catch(() => {});
    }

    scheduleScrollStop() {
      clearTimeout(this.scrollStopTimer);
      this.scrollStopTimer = 0;
      if (!this.loadingView) return;
      const timer = setTimeout(async () => {
        // A second read may have skipped ahead of a wheel gesture that has
        // just stopped. Reuse the first available slot for the actual rows.
        if (this.earlierRequest) await this.earlierRequest.catch(() => {});
        if (timer !== this.scrollStopTimer) return;
        this.scrollStopTimer = 0;
        const loading = this.loadingView;
        if (!this.active || !this.result || this.busy || !loading || this.earlierView
            || loading.origin.start !== this.start || loading.origin.end !== this.end) return;
        const target = this.viewport();
        if (this.covers(this.cache?.view, target) || (!loading.cancelled && this.covers(loading, target))) return;
        void this.readAlongside(target, 0);
      }, 24);
      this.scrollStopTimer = timer;
    }

    readAlongside(viewport, step) {
      this.earlierView = this.loadingView;
      this.earlierRequest = this.windowRequest;
      return this.fetchWindow(viewport, step, { parallel: true });
    }

    async render() {
      if (!this.active || !this.result || !this.panes.length) return;
      const viewport = this.viewport();
      const step = this.drawnView ? viewport.first - this.drawnView.first : 0;
      const ready = this.covers(this.cache?.view, viewport);
      const previewable = !ready && this.canPreview(this.cache?.view, viewport);
      const span = viewport.end - viewport.start;
      const pending = this.loadingView;
      // Don't wait for an obsolete zoom response to release the read slot.
      // Keep a useful intermediate frame if the cache can't show this range.
      if (pending && !this.earlierView && !this.allowPanPreview && !step
          && pending.generation === viewport.generation
          && pending.origin.scrollTop === viewport.scrollTop
          && Math.abs(pending.origin.end - pending.origin.start - span) > 1e-7
          && !this.covers(pending, viewport)
          && (ready || previewable || !this.canPreview(pending, viewport))) {
        this.cancelWindow(pending);
        this.resetWindowRequests();
      }
      if (ready) {
        this.draw(viewport);
        if (!step || this.rendering) return;
        // Refill while the last buffered rows are still on screen.
        const edge = step < 0 ? viewport.first : viewport.first + viewport.indices.length - 1;
        const next = this.displayRows[Math.max(0, Math.min(this.displayRows.length - 1, edge + step * 2))];
        if (next == null || (this.cache.view.rowStart <= next && next < this.cache.view.rowEnd)) return;
      } else if (previewable) {
        const cache = this.cache;
        const ratio = cache.view.density * span / viewport.width;
        if (!this.rendering && !step && !this.allowPanPreview && cache.view.zoomOvertaken
            && span > 0.5 && span < this.result.total && ratio > 0.8 && ratio < 1.25) {
          // During continuous zoom a nearby preview covers the next wheel
          // step. Let that input replace this read before sending it.
          this.draw(viewport);
          await new Promise(resolve => setTimeout(resolve, 0));
          if (!this.active || this.frame || this.rendering || this.cache !== cache || this.drawnView !== viewport) return;
          return this.fetchWindow(viewport, step);
        }
        // Let the worker build full-resolution samples during the preview paint.
        const request = !this.rendering && this.fetchWindow(viewport, step);
        this.draw(viewport);
        if (request) return request;
      } else {
        const preview = this.scrollPreview(this.cache?.view, viewport);
        if (preview) this.draw(preview);
      }
      if (this.rendering) {
        this.renderQueued = true;
        const loading = this.loadingView;
        if (loading?.generation === viewport.generation && !loading.cancelled) {
          const origin = loading.origin;
          const advance = viewport.first - origin.first;
          const continuing = loading.skip * advance > 0
            && origin.start === viewport.start && origin.end === viewport.end;
          const available = !this.earlierView && performance.now() - loading.requestedAt >= 24;
          // Once the first read has advanced the screen, keep the free slot
          // busy without waiting for the second window to scroll out entirely.
          if (available && continuing && loading.priorTravel * advance > 0
              && Math.abs(advance) > 18 && Math.abs(advance) <= 48) {
            return this.readAlongside(viewport, advance);
          }
          if (!this.canPreview(loading, viewport)) {
            const preview = this.scrollPreview(loading, viewport);
            if (!preview) {
              if (!continuing) this.cancelWindow(loading);
            } else if (available && preview.scrollTop !== viewport.scrollTop
                && (viewport.rowStart >= loading.rowEnd || viewport.rowEnd <= loading.rowStart)) {
              return this.readAlongside(viewport, advance);
            }
          }
        }
        return;
      }
      return this.fetchWindow(viewport, step, { ready });
    }

    async readWindow(view, parallel) {
      // On a stop, the outstanding read can already contain part of the final
      // screen. Fetch only the missing rows while that read finishes.
      const reuse = [];
      const payload = this.windowPayload(view, reuse, parallel ? this.earlierView : this.cache?.view);
      const pending = parallel && reuse.length ? this.earlierRequest : null;
      const data = payload.pairIndices.length ? await this.scope.worker.call('compare-window', payload)
        : { errors: [], left: { rows: [] }, right: { rows: [] } };
      if (view.cancelled || data.cancelled) return null;
      const previous = pending ? await pending : this.cache;
      if (view.cancelled || !this.result || view.generation !== this.generation || (reuse.length && !previous)) return null;
      const errors = new Map();
      for (const { pair, ticks } of data.errorBounds || []) {
        const items = new Array(ticks.length / 2);
        for (let i = 0; i < items.length; i++) {
          items[i] = { pair, start: ticks[i * 2] / 2, end: ticks[i * 2 + 1] / 2 };
        }
        errors.set(pair, items);
      }
      data.errors.forEach(error => {
        if (!errors.has(error.pair)) errors.set(error.pair, []);
        errors.get(error.pair).push(error);
      });
      const next = { view, errors,
        left: new Map(data.left.rows.map(row => [row.index, row])),
        right: new Map(data.right.rows.map(row => [row.index, row])) };
      // Zoom in without another worker round trip only when every trace
      // and difference is exact, including each visible multi-wave source.
      const fullSeries = series => series.kind === 'points' && !series.decimated;
      view.exactRows = (!reuse.length || previous.view.exactRows)
        && SIDES.every(side => data[side].rows.every(({ mode, data }) => {
          if (mode === 'analog') return data.kind === 'multi-analog'
            ? data.series.every(entry => fullSeries(entry.data)) : fullSeries(data);
          return mode === 'bus' && data.kind === 'segments' && !data.packedArray
            && !data.clockEdges?.length && !data.gaps?.length;
        }))
        && !data.errors.some(error => error.bucketWidth);
      // Carry only the intersection forward, never retain scrolled-out rows.
      for (const i of reuse) {
        const pair = this.result.pairs[i];
        for (const side of SIDES) {
          const row = previous[side].get(pair[side]);
          if (row) next[side].set(row.index, row);
        }
        if (previous.errors.has(i)) errors.set(i, previous.errors.get(i));
      }
      return next;
    }

    async fetchWindow(viewport, step, { ready = false, parallel = false } = {}) {
      this.rendering = true;
      const { generation } = viewport;
      const span = viewport.end - viewport.start;
      const density = viewport.width / span;
      const start = Math.max(0, viewport.start - span / 2);
      const end = Math.min(this.result.total, viewport.end + span / 2);
      const margin = Math.min(8, Math.max(2, Math.ceil(viewport.indices.length / 3)));
      // A fast wheel step can exceed the normal 12-row lead. Borrow from
      // the trailing margin instead of increasing the total cache budget.
      const distance = Math.abs(step);
      const lead = Math.min(12, Math.max(5, margin + 2, distance * 2 + 1));
      const extra = Math.min(margin - 1, Math.max(0, distance + 1 - lead));
      // Project one more measured step for sustained fast scrolling. Only
      // the speculative read can skip rows; a stop always requests step 0.
      let skip = 0;
      if (parallel && distance > 18 && distance <= 48) {
        // Follow measured row travel, not elapsed time: scrollbar events can
        // arrive a frame later than wheel input. Leave room for a slowdown.
        const travel = this.earlierView?.priorTravel || 0;
        const rows = travel * step > 0 ? Math.min(distance * 2, 48, Math.floor(Math.abs(travel) * 0.75))
          : Math.min(28, distance);
        skip = Math.sign(step) * rows;
      }
      const first = Math.max(0, Math.min(this.displayRows.length - viewport.indices.length, viewport.first + skip));
      const ahead = skip ? 2 : lead + extra;
      const behind = parallel ? 0 : margin - extra;
      const view = { start, end, origin: viewport, skip,
        ...this.displayRange(Math.max(0, first - (step < 0 ? ahead : behind)),
          first + viewport.indices.length + (step > 0 ? ahead : behind)),
        generation, density, width: Math.min(8192, Math.ceil((end - start) * density)),
        requestedAt: performance.now(),
        windowToken: (this.windowToken = (this.windowToken || 0) + 1),
        collapsedPairs: new Set(this.collapsedPairs),
        filteredPairs: this.filteredPairs };
      this.loadingView = view;
      let paintedCurrent = false, follow = null;
      try {
        this.windowRequest = this.readWindow(view, parallel);
        const next = await this.windowRequest;
        if (next && !view.cancelled && this.active && this.result && generation === this.generation
            && view.filteredPairs === this.filteredPairs) {
          const target = this.viewport();
          let current = target;
          const exact = this.covers(view, current);
          if (!exact && this.covers(this.cache?.view, current)) return;
          if (!exact && !this.canPreview(view, current)) {
            current = this.scrollPreview(view, current);
            if (!current) {
              if (skip) follow = target;
              return;
            }
            // While a wheel gesture outruns a slow response, request the
            // remaining rows as soon as this preview has been accepted.
            if (current.scrollTop !== target.scrollTop && current.start === target.start) follow = target;
            this.renderQueued = true;
          }
          view.zoomOvertaken = !exact && !!this.frame && (target.end - target.start !== span);
          this.cache = next;
          // Paint the intermediate frame before the next result can replace
          // it. A prefetch alone changes no visible pixels.
          const drawn = this.drawnView;
          // During a zoom the previous request can finish after the preview
          // is already on screen. Go straight to the final resolution instead
          // of drawing that preview again here and on the next animation frame.
          if (!exact && !step && !parallel && this.renderQueued && !this.frame && current === target
              && drawn?.start === target.start && drawn.end === target.end && drawn.scrollTop === target.scrollTop
              && drawn.width === target.width && drawn.height === target.height) {
            follow = target;
            return;
          }
          if ((!this.frame || this.earlierView === view) && (!ready || !drawn || current.scrollTop !== drawn.scrollTop
              || current.start !== drawn.start || current.end !== drawn.end
              || current.width !== drawn.width || current.height !== drawn.height)) this.draw(current);
          if (this.earlierView === view && this.loadingView) {
            this.loadingView.priorTravel = target.first - view.origin.first;
          }
          paintedCurrent = exact;
        }
      } catch (error) {
        if (this.loadingView === view && !view.cancelled && this.active && !this.busy && generation === this.generation) {
          if (!this.drawnView) this.releaseCanvasBuffers();
          this.status.textContent = error.message;
        }
      }
      finally {
        if (this.earlierView === view) this.earlierView = this.earlierRequest = null;
        if (this.loadingView === view) {
          if (this.earlierView) this.cancelWindow(this.earlierView);
          this.windowRequest = this.loadingView = null;
          this.rendering = false;
          if (this.renderQueued) {
            this.renderQueued = false;
            if (follow && this.windowToken === view.windowToken) {
              void this.fetchWindow(follow, follow.first - viewport.first);
            } else if (!paintedCurrent) this.schedule();
          }
        }
      }
    }

    // Store just two scanlines per dense row: the translucent fill and
    // the solid tips. The exact intervals stay intact for picking and jumps.
    differenceStrip(pane, intervals, view, names, width, dpr, first, last) {
      const span = view.end - view.start;
      // At this zoom even a half-cycle has room for a regular outline.
      if (intervals.length < DENSE_MARKERS || span * CAP_SIZE <= width / 2 || last < first || last < 0 || last >= 16384) return null;
      const cache = pane.differenceStrips ??= new WeakMap();
      const entry = cache.get(intervals);
      if (entry && entry.start === view.start && entry.end === view.end
          && entry.names === names && entry.width === width && entry.dpr === dpr) return entry;
      const canvas = entry?.canvas || pane.canvas.ownerDocument.createElement('canvas');
      if (canvas.height !== 2) canvas.height = 2;
      if (canvas.width !== last + 1) canvas.width = last + 1;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      // putImageData copies synchronously: one scratch buffer serves all rows.
      if (pane.stripImage?.width !== canvas.width) pane.stripImage = ctx.createImageData(canvas.width, 2);
      const image = pane.stripImage;
      const pixels = image.data;
      pixels.fill(0);
      const wide = entry?.wide || [];
      wide.length = 0;
      for (const error of intervals) {
        if (error.end <= view.start) continue;
        if (error.start >= view.end) break;
        const left = Math.max(0, (error.start - view.start) / span * width);
        const right = Math.min(width, (error.end - view.start) / span * width);
        if (right <= left) continue;
        if (right - left >= CAP_SIZE) { wide.push(error); continue; }
        const from = (names + left) * dpr, to = (names + right) * dpr;
        // Partial pixels carry only their share of the 12% background tint.
        for (let x = Math.floor(from); x < to && x <= last; x++) {
          const i = x * 4;
          const alpha = 0.12 * (Math.min(x + 1, to) - Math.max(x, from));
          pixels[i] = 189; pixels[i + 1] = 38; pixels[i + 2] = 56;
          pixels[i + 3] += (255 - pixels[i + 3]) * alpha;
        }
        const x0 = capLeft(names + left, dpr, first, last);
        const x1 = Math.min(last + 1, capRight(names + right, dpr, x0));
        for (let x = x0; x < x1; x++) {
          const i = (image.width + x) * 4;
          pixels[i] = 189; pixels[i + 1] = 38; pixels[i + 2] = 56; pixels[i + 3] = 255;
        }
      }
      ctx.putImageData(image, 0, 0);
      const strip = { canvas, wide, start: view.start, end: view.end, names, width, dpr };
      cache.set(intervals, strip);
      return strip;
    }

    draw(view = this.drawnView) {
      if (!this.cache || this.cache.view.generation !== this.generation) return;
      view = view || this.viewport();
      this.drawnView = view;
      const { errors } = this.cache;
      const scrollTop = view.scrollTop;
      const renderers = { left: this.leftRenderer, right: this.rightRenderer };
      SIDES.forEach(side => {
        renderers[side].viewStart = view.start;
        renderers[side].viewEnd = view.end;
      });
      for (const pane of this.panes) {
        const nameWidth = this.nameWidth(pane);
        if (pane.nameWidth !== nameWidth) {
          pane.nameWidth = nameWidth;
          if (pane.namesHeader) pane.namesHeader.style.width = nameWidth ? nameWidth + 'px' : '';
        }
        if (pane.canvas.title) pane.canvas.removeAttribute('title');
        const width = pane.canvas.clientWidth;
        const height = pane.canvas.clientHeight;
        const dpr = Math.min(2, this.popup.devicePixelRatio || 1);
        const pixelWidth = Math.max(1, Math.round(width * dpr));
        const pixelHeight = Math.max(1, Math.round(height * dpr));
        if (pane.canvas.width !== pixelWidth) pane.canvas.width = pixelWidth;
        if (pane.canvas.height !== pixelHeight) pane.canvas.height = pixelHeight;
        const ctx = pane.canvas.getContext('2d');
        // Fractional device scales can round up the last row or column.
        ctx.resetTransform();
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, pixelWidth, pixelHeight);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        const plotWidth = Math.max(1, width - nameWidth);
        const plotHeight = Math.max(0, height - AXIS_HEIGHT);
        // A partially clipped device pixel can make an edge marker almost invisible.
        const lastPixel = Math.max(0, Math.floor(width * dpr) - 1);
        const firstPixel = Math.min(lastPixel, Math.ceil(nameWidth * dpr));
        const overlay = pane.side === 'overlay';
        const sides = overlay ? SIDES : [pane.side];
        const renderer = renderers[sides[0]];
        ctx.save(); ctx.translate(nameWidth, 0);
        ctx.beginPath(); ctx.rect(0, 0, plotWidth, height); ctx.clip();
        renderer.drawTimeAxis(ctx, plotWidth, AXIS_HEIGHT);
        ctx.translate(0, AXIS_HEIGHT);
        ctx.beginPath(); ctx.rect(0, 0, plotWidth, plotHeight); ctx.clip();
        if (!overlay) for (const index of view.indices) {
          const pair = this.result.pairs[index];
          if (!this.pairHeight(index) || this.collapsedPairs.has(pair.name)) continue;
          const row = pair[pane.side];
          if (row >= 0) renderer.drawRowBackground(ctx, row, this.rowOffsets[index] - scrollTop, this.pairHeight(index), plotWidth);
        }
        renderer.drawGridLines(ctx, plotWidth, plotHeight);
        for (const index of view.indices) {
          const pair = this.result.pairs[index];
          const y = this.rowOffsets[index] - scrollTop;
          const rowHeight = this.pairContentHeight(index);
          if (!rowHeight) continue;
          ctx.strokeStyle = '#dfe2e6'; ctx.beginPath(); ctx.moveTo(0, y + rowHeight - 0.5); ctx.lineTo(plotWidth, y + rowHeight - 0.5); ctx.stroke();
          if (this.collapsedPairs.has(pair.name)) continue;
          // Keep the tint below the data, but draw borders over dense bus
          // strokes. Batch one row at a time to bound the temporary paths.
          let borders, caps, selectedBorder, activeTint;
          const selected = this.selectedError;
          const intervals = errors.get(index) || [];
          const strip = selected?.pair === index ? null
            : this.differenceStrip(pane, intervals, view, nameWidth, plotWidth, dpr, firstPixel, lastPixel);
          if (strip) {
            ctx.save();
            ctx.imageSmoothingEnabled = false;
            ctx.drawImage(strip.canvas, 0, 0, strip.canvas.width, 1, -nameWidth, y + 1, strip.canvas.width / dpr, rowHeight - 3);
            ctx.restore();
          }
          for (const error of strip?.wide || intervals) {
            if (error.end <= view.start) continue;
            if (error.start >= view.end) break;
            const left = Math.max(0, renderer.xForColumn(error.start, plotWidth));
            const right = Math.min(plotWidth, renderer.xForColumn(error.end, plotWidth));
            if (right <= left) continue;
            const active = selected?.pair === index && selected.start < error.end && selected.end > error.start;
            if (activeTint !== active) {
              ctx.fillStyle = active ? 'rgba(189, 38, 56, 0.18)' : 'rgba(189, 38, 56, 0.12)';
              activeTint = active;
            }
            ctx.fillRect(left, y + 1, right - left, rowHeight - 3);
            if (right - left < CAP_SIZE) {
              // A full outline would obscure a narrow pulse. Keep at least
              // one physical pixel at the top and bottom, even at the edges.
              const pixel = capLeft(nameWidth + left, dpr, firstPixel, lastPixel);
              const x = pixel / dpr - nameWidth;
              const w = (capRight(nameWidth + right, dpr, pixel) - pixel) / dpr;
              caps ??= new Path2D();
              caps.rect(x, y, w, CAP_SIZE);
              caps.rect(x, y + rowHeight - CAP_SIZE, w, CAP_SIZE);
            } else if (active) {
              selectedBorder = [left + 0.5, y + 1, right - left - 1, rowHeight - 3];
            } else {
              borders ??= new Path2D();
              borders.rect(left + 0.5, y + 1, right - left - 1, rowHeight - 3);
            }
          }
          sides.forEach((side, layer) => {
            const row = this.cache[side].get(pair[side]);
            if (!row) return;
            const source = renderers[side];
            const naturalHeight = overlay ? rowHeight / 2 : this.signalRowHeight ?? source.rowHeight(row.index);
            const top = y + (overlay ? layer * naturalHeight : (rowHeight - naturalHeight) / 2);
            const padding = overlay ? 0 : 3;
            ctx.save(); ctx.beginPath();
            ctx.rect(0, overlay ? top : y, plotWidth, overlay ? naturalHeight : rowHeight - 1); ctx.clip();
            // Keep both bus values readable if a single pair exceeds the pane.
            const visibleTop = Math.max(0, top), visibleBottom = Math.min(plotHeight, top + naturalHeight);
            const labelY = rowHeight > plotHeight && visibleBottom - visibleTop >= 14
              ? (visibleTop + visibleBottom) / 2 : undefined;
            source.drawSegments(ctx, row, row.index, top + padding, top + naturalHeight - padding, plotWidth,
              overlay ? COLORS[layer] : source.rowWaveColor(row.index), overlay, labelY);
            ctx.restore();
          });
          ctx.strokeStyle = ctx.fillStyle = '#bd2638';
          if (strip) {
            const w = strip.canvas.width;
            ctx.save();
            ctx.imageSmoothingEnabled = false;
            ctx.drawImage(strip.canvas, 0, 1, w, 1, -nameWidth, y, w / dpr, CAP_SIZE);
            ctx.drawImage(strip.canvas, 0, 1, w, 1, -nameWidth, y + rowHeight - CAP_SIZE, w / dpr, CAP_SIZE);
            ctx.restore();
          }
          if (borders) ctx.stroke(borders);
          if (caps) ctx.fill(caps);
          if (selectedBorder) {
            ctx.lineWidth = 2;
            ctx.strokeRect(...selectedBorder);
            ctx.lineWidth = 1;
          }
        }
        ctx.restore();
        ctx.fillStyle = '#f0f2f5'; ctx.fillRect(0, 0, nameWidth, AXIS_HEIGHT);
        ctx.font = '12px "Segoe UI", "Microsoft YaHei", sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        if (!pane.namesHeader) {
          ctx.fillStyle = '#42505d'; ctx.fillText('信号 / cycle', 8, AXIS_HEIGHT / 2);
        }
        ctx.save(); ctx.beginPath(); ctx.rect(0, AXIS_HEIGHT, nameWidth, plotHeight); ctx.clip();
        if (nameWidth) this.drawRowControls(pane, view, plotHeight, nameWidth);
        if (nameWidth) for (const index of view.indices) {
          const pair = this.result.pairs[index], y = AXIS_HEIGHT + this.rowOffsets[index] - scrollTop;
          const h = this.pairContentHeight(index);
          if (!h) continue;
          const collapsed = this.collapsedPairs.has(pair.name);
          ctx.fillStyle = collapsed ? '#edf0f3' : '#f7f8fa'; ctx.fillRect(0, y, nameWidth, h - 1);
          if (collapsed) continue;
          ctx.fillStyle = '#25313e';
          const showStatus = this.loadedNames.right;
          const label = this.fitSignalName(ctx, pane.rowButtons.get(index),
            this.pairDelayLabel(pair, pane.side), nameWidth - ROW_NAME_X - 4);
          ctx.fillText(label, ROW_NAME_X, y + h / 2 - (showStatus ? 6 : 0));
          if (!showStatus) continue;
          const missing = pair.left < 0 ? 'A' : pair.right < 0 ? 'B' : '';
          ctx.fillStyle = '#626b75';
          const compact = nameWidth - ROW_NAME_X < 66;
          const status = missing ? missing + (compact ? ' 缺' : ' 缺少信号')
            : pair.errorCount ? (compact ? '差 ' + pair.errorCount : pair.errorCount + ' 处差异') : '一致';
          ctx.fillText(status, ROW_NAME_X, y + h / 2 + 8);
        }
        ctx.restore();
        if (pane.canvas.style.visibility === 'hidden') pane.canvas.style.visibility = '';
      }
      this.drawCursorOverlays();
    }

    // A visible cap can be just one device pixel wide, even when that pixel
    // represents millions of cycles. Hit-test the same rounded bounds as draw().
    differenceMarkerAt(event, pane) {
      const view = this.drawnView;
      if (!view || view.generation !== this.generation || !this.cache) return null;
      const rect = pane.canvas.getBoundingClientRect();
      const x = event.clientX - rect.left, y = event.clientY - rect.top - AXIS_HEIGHT;
      const names = this.nameWidth(pane), width = pane.canvas.clientWidth;
      if (y < 0 || x < names || x >= width || width <= names) return null;
      const row = this.pairAtOffset(y + view.scrollTop);
      const errors = this.cache.errors.get(row);
      if (!errors || this.collapsedPairs.has(this.result.pairs[row].name)) return null;
      const h = this.pairContentHeight(row), offset = y + view.scrollTop - this.rowOffsets[row];
      if (offset < 0 || offset >= h || (offset >= CAP_SIZE && offset < h - CAP_SIZE)) return null;
      const dpr = Math.min(2, this.popup.devicePixelRatio || 1);
      const last = Math.floor(width * dpr) - 1, first = Math.min(last, Math.ceil(names * dpr));
      // Some engines discard the fractional part of clientX, not of canvas X.
      const pixel = Math.floor(x * dpr);
      const pixelEnd = Number.isInteger(event.clientX) ? (x + 1) * dpr : pixel + 1;
      const step = (view.end - view.start) / (width - names);
      const column = view.start + (x - names) * step;
      let hit = null, distance = Infinity;
      for (const error of errors) {
        const start = Math.max(error.start, view.start), end = Math.min(error.end, view.end);
        if (end <= start) continue;
        if (end - start >= step * CAP_SIZE) {
          // A merged band contains one or more real differences per bucket.
          // Limit lookup to the clicked bucket, not the full highlighted band.
          if (error.bucketWidth && column >= start && column < end) {
            const slot = Math.floor((column - error.start) / error.bucketWidth);
            const from = error.start + slot * error.bucketWidth;
            return { start: Math.max(start, from), end: Math.min(end, from + error.bucketWidth), column };
          }
          continue;
        }
        const left = capLeft(names + (start - view.start) / step, dpr, first, last);
        if (pixelEnd <= left || pixel >= capRight(names + (end - view.start) / step, dpr, left)) continue;
        const gap = Math.max(0, start - column, column - end);
        if (gap < distance) {
          hit = { start, end, column };
          distance = gap;
        }
      }
      return hit;
    }

    async selectAt(event, pane) {
      if (!this.drawnView || this.drawnView.generation !== this.generation || this.busy) return;
      const rect = pane.canvas.getBoundingClientRect();
      if (event.clientY - rect.top < AXIS_HEIGHT) return;
      const y = event.clientY - rect.top - AXIS_HEIGHT + this.drawnView.scrollTop;
      const row = this.pairAtOffset(y);
      const pair = this.result.pairs[row];
      const inNameColumn = event.clientX - rect.left < this.nameWidth(pane);
      if (!pair || y - this.rowOffsets[row] >= this.pairContentHeight(row)
          || (!inNameColumn && this.collapsedPairs.has(pair.name))) return;
      this.cursorPair = row;
      if (pane.side !== 'overlay') this.cursorSide = pane.side;
      else if (!inNameColumn) this.cursorSide = this.overlaySideAt(event, pane, row);
      if (inNameColumn) {
        this.cursorSequence++;
        this.updateCursorControls();
        this.openDelayCard(pair, pane.side, event.clientX, event.clientY);
        return;
      }
      if (!this.activeCursor) this.rangeSelection = null;
      const cursor = this.activeCursor || 'C';
      const marker = this.differenceMarkerAt(event, pane);
      const column = this.clickedColumn(event, pane, row);
      this.moveCursor(cursor, marker ? Math.max(Math.floor(marker.start * 2) / 2,
        Math.min(column, (Math.ceil(marker.end * 2) - 1) / 2)) : column);
      const generation = this.generation, sequence = this.cursorSequence;
      const error = await this.scope.worker.call('compare-inspect', { generation, pair: row, column: this.cursorPositions[cursor], marker });
      if (this.active && !this.busy && generation === this.generation && sequence === this.cursorSequence && error) {
        if (marker && error.position !== this.cursorPositions[cursor]) this.moveCursor(cursor, error.position);
        this.chooseError(error);
        this.schedule();
      }
    }

    columnAt(event, pane) {
      const rect = pane.canvas.getBoundingClientRect();
      const { start, end } = this.drawnView;
      const names = this.nameWidth(pane);
      return start + (event.clientX - rect.left - names)
        / Math.max(1, rect.width - names) * (end - start);
    }

    clickedColumn(event, pane, row) {
      const column = this.columnAt(event, pane);
      const nearest = this.snapColumn(column);
      const { start, end } = this.drawnView;
      if (nearest < start) return Math.ceil(start * 2) / 2;
      if (nearest >= end) return (Math.ceil(end * 2) - 1) / 2;
      // At a visible error boundary, keep a click on the side it landed on.
      // Allow one CSS pixel for browsers that round pointer coordinates.
      const pixel = (end - start) / Math.max(1, pane.canvas.clientWidth - this.nameWidth(pane));
      if (nearest - column > pixel && nearest - 0.5 >= start &&
          this.cache?.errors.get(row)?.some(error => error.start === nearest || error.end === nearest)) {
        return nearest - 0.5;
      }
      return nearest;
    }

    snapColumn(column, total = this.result.total) {
      return Math.max(0, Math.min(Math.round(column * 2) / 2, global.VisualWaveDromScopeWorkerCore.lastCursorColumn(total)));
    }

    selectCursor(name) {
      if (!this.result || this.busy) return;
      this.cursorSequence++;
      this.activeCursor = name === 'C' || name === this.activeCursor ? '' : name;
      if (name === 'C' && this.cursorPositions.C == null) this.cursorPositions.C = this.snapColumn(this.start);
      this.updateCursorControls();
      this.drawCursorOverlays();
    }

    locateCursor(name) {
      if (!this.result || this.busy || this.cursorPositions[name] == null) return;
      const span = this.end - this.start;
      this.setView(this.cursorPositions[name] - span / 2, span);
    }

    positionCursor(name, column) {
      this.cursorSequence++;
      this.cursorPositions[name] = this.snapColumn(column);
      this.updateCursorControls();
    }

    moveCursor(name, column) {
      this.positionCursor(name, column);
      if (this.selectedError) {
        this.chooseError(null);
        this.schedule();
      }
      this.drawCursorOverlays();
    }

    cursorTrack(pane) {
      const offset = this.nameWidth(pane), width = Math.max(1, pane.canvas.clientWidth - offset);
      const view = this.drawnView || { start: this.start, end: this.end };
      const cursors = CURSORS.filter(name => this.cursorPositions[name] != null).map(name => {
        const column = this.cursorPositions[name];
        const x = offset + (column - view.start) / (view.end - view.start) * width;
        return { name, x, inView: column >= view.start && column <= view.end };
      });
      const reserved = !offset && pane.namesHeader ? pane.namesHeader.offsetWidth : 0;
      this.scope.layoutCursorTabs(cursors, offset + reserved, offset + width, CURSOR_TAB_WIDTH);
      return cursors.sort((a, b) => Number(a.name === (this.activeCursor || 'C')) - Number(b.name === (this.activeCursor || 'C')));
    }

    drawCursorOverlays() {
      if (!this.result || !this.drawnView) return;
      for (const pane of this.panes) {
        const { canvas, cursorCanvas } = pane;
        const dpr = Math.min(2, this.popup.devicePixelRatio || 1);
        const width = canvas.clientWidth, height = canvas.clientHeight;
        const names = this.nameWidth(pane);
        // Vertical scrolling only moves a range selection, never the cursors.
        const headerWidth = names ? 0 : pane.namesHeader?.offsetWidth || 0;
        const { A, B, C } = this.cursorPositions;
        const key = this.rangeSelection ? null : [width, height, dpr, names, headerWidth,
          this.drawnView.start, this.drawnView.end, A, B, C, this.activeCursor].join('/');
        if (key && key === pane.cursorLayerKey && cursorCanvas.width === canvas.width
            && cursorCanvas.height === canvas.height) continue;
        if (cursorCanvas.width !== canvas.width) cursorCanvas.width = canvas.width;
        if (cursorCanvas.height !== canvas.height) cursorCanvas.height = canvas.height;
        pane.cursorLayerKey = key;
        const ctx = cursorCanvas.getContext('2d');
        ctx.resetTransform();
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.save(); ctx.beginPath(); ctx.rect(names, 0, width - names, height); ctx.clip();
        if (this.rangeSelection && this.result.pairs[this.rangeSelection.pair]) {
          const view = this.drawnView;
          const { start, end, pair } = this.rangeSelection;
          const left = names;
          const scale = (width - left) / (view.end - view.start);
          const x = left + (Math.max(start, view.start) - view.start) * scale;
          const right = left + (Math.min(end, view.end) - view.start) * scale;
          const y = AXIS_HEIGHT + this.rowOffsets[pair] - view.scrollTop;
          const top = Math.max(y, AXIS_HEIGHT), bottom = Math.min(y + this.pairContentHeight(pair), height);
          if (right > x && bottom > top) {
            ctx.fillStyle = 'rgba(31, 104, 213, 0.13)'; ctx.fillRect(x, top, right - x, bottom - top);
            ctx.strokeStyle = '#1f68d5'; ctx.lineWidth = 1;
            ctx.strokeRect(x + 0.5, top + 0.5, Math.max(0.5, right - x - 1), Math.max(0.5, bottom - top - 1));
          }
        }
        for (const cursor of this.cursorTrack(pane)) {
          const active = cursor.name === (this.activeCursor || 'C');
          const color = CURSOR_COLORS[cursor.name];
          if (cursor.inView) {
            ctx.strokeStyle = color; ctx.lineWidth = active ? 2 : 1.25;
            ctx.setLineDash(cursor.name === 'C' ? [9, 5] : []);
            ctx.beginPath(); ctx.moveTo(cursor.x, AXIS_HEIGHT); ctx.lineTo(cursor.x, height); ctx.stroke();
          }
          const tabHeight = active ? CURSOR_TAB_HEIGHT : CURSOR_TAB_HEIGHT - 2;
          ctx.fillStyle = color;
          ctx.fillRect(cursor.marker - CURSOR_TAB_WIDTH / 2, AXIS_HEIGHT - tabHeight, CURSOR_TAB_WIDTH, tabHeight);
          ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.font = 'bold 11px "Segoe UI", sans-serif';
          ctx.fillText(cursor.name, cursor.marker, AXIS_HEIGHT - tabHeight / 2);
        }
        ctx.restore();
      }
    }

    startRangeDrag(event, pane) {
      if (!this.drawnView || this.drawnView.generation !== this.generation || this.busy) return false;
      const rect = pane.canvas.getBoundingClientRect();
      if (event.clientX - rect.left < this.nameWidth(pane) || event.clientY - rect.top < AXIS_HEIGHT) return false;
      const y = event.clientY - rect.top - AXIS_HEIGHT + this.drawnView.scrollTop;
      const pair = this.pairAtOffset(y);
      const signal = this.result.pairs[pair]?.name;
      if (signal == null || this.collapsedPairs.has(signal)
          || y - this.rowOffsets[pair] >= this.pairContentHeight(pair)) return false;
      const column = this.rangeColumn(event, pane);
      pane.rangeDrag = { id: event.pointerId, x: event.clientX, column, pair, signal,
        previous: this.rangeSelection, cursor: this.cursorPositions.C, moved: false };
      event.preventDefault();
      pane.canvas.setPointerCapture(event.pointerId);
      return true;
    }

    rangeColumn(event, pane) {
      return Math.max(0, Math.min(Math.ceil(this.result.total) - 1, Math.floor(this.columnAt(event, pane))));
    }

    overlaySideAt(event, pane, index) {
      const y = event.clientY - pane.canvas.getBoundingClientRect().top - AXIS_HEIGHT + this.drawnView.scrollTop;
      return y - this.rowOffsets[index] < this.pairContentHeight(index) / 2 ? 'left' : 'right';
    }

    moveRangeDrag(event, pane) {
      const drag = pane.rangeDrag;
      if (drag.id !== event.pointerId || !this.drawnView || !this.result || this.busy) return;
      if (!drag.moved && Math.abs(event.clientX - drag.x) < 4) return;
      drag.moved = true;
      const column = this.rangeColumn(event, pane);
      const start = Math.min(column, drag.column), end = Math.min(this.result.total, Math.max(column, drag.column) + 1);
      if (this.rangeSelection?.start === start && this.rangeSelection?.end === end && this.rangeSelection?.pair === drag.pair) return;
      this.rangeSelection = { start, end, pair: drag.pair, signal: drag.signal };
      this.cursorPair = drag.pair;
      this.cursorSide = pane.side === 'overlay' ? this.overlaySideAt(event, pane, drag.pair) : pane.side;
      this.moveCursor('C', start);
    }

    finishRangeDrag(event, pane, cancelled) {
      const drag = pane.rangeDrag;
      if (drag.id !== event.pointerId) return;
      pane.rangeDrag = null;
      pane.suppressClickUntil = performance.now() + 400;
      if (cancelled && drag.moved) {
        this.rangeSelection = drag.previous;
        this.cursorPositions.C = drag.cursor;
        this.updateCursorControls();
        this.drawCursorOverlays();
      } else if (!cancelled && !drag.moved) void this.selectAt(event, pane);
    }

    startCursorDrag(event, pane) {
      if (!this.result || !this.drawnView || this.drawnView.generation !== this.generation || this.busy) return false;
      const rect = pane.canvas.getBoundingClientRect();
      const x = event.clientX - rect.left, y = event.clientY - rect.top;
      if (x < this.nameWidth(pane)) return false;
      const marker = this.cursorTrack(pane).reverse().find(cursor => y < AXIS_HEIGHT
        ? y >= AXIS_HEIGHT - CURSOR_TAB_HEIGHT && Math.abs(x - cursor.marker) <= CURSOR_TAB_WIDTH / 2
        : y >= AXIS_HEIGHT && cursor.name !== 'C' && cursor.inView && Math.abs(x - cursor.x) <= 4);
      if (!marker) return false;
      event.preventDefault();
      pane.canvas.setPointerCapture(event.pointerId);
      pane.cursorDrag = { ...marker, pointerId: event.pointerId, startX: event.clientX, moved: false, onLine: y >= AXIS_HEIGHT,
        grabOffset: marker.inView && y < AXIS_HEIGHT ? x - marker.x : 0,
        previous: this.cursorPositions[marker.name], generation: this.generation };
      return true;
    }

    moveCursorDrag(event, pane) {
      const drag = pane.cursorDrag;
      if (drag.pointerId !== event.pointerId || !this.drawnView || this.busy) return;
      if (Math.abs(event.clientX - drag.startX) > 2) drag.moved = true;
      if (drag.moved) this.moveCursor(drag.name, this.columnAt({ clientX: event.clientX - drag.grabOffset }, pane));
    }

    finishCursorDrag(event, pane) {
      const drag = pane.cursorDrag;
      if (drag.pointerId !== event.pointerId) return;
      pane.cursorDrag = null;
      pane.suppressClickUntil = performance.now() + 400;
      if (!drag.moved) {
        if (drag.onLine && this.differenceMarkerAt(event, pane)) return void this.selectAt(event, pane);
        this.selectCursor(drag.name);
        if (!drag.inView) this.locateCursor(drag.name);
      }
    }

    updateCursorControls() {
      const ready = !!this.result && !this.busy;
      const format = value => value == null ? '未设置' : value + ' cycle';
      for (const name of CURSORS) {
        const select = this.root.querySelector('[data-cursor="' + name + '"]');
        const locate = this.root.querySelector('[data-locate="' + name + '"]');
        const value = this.cursorPositions[name];
        select.disabled = !ready;
        select.setAttribute('aria-pressed', String(name === this.activeCursor || (name === 'C' && !this.activeCursor && value != null)));
        locate.disabled = !ready || value == null;
        this.scope.renderCursorLocationText(locate.firstElementChild, name + ' · ' + format(value));
        locate.title = '跳转到游标 ' + name + '（Shift+' + name + '）';
      }
      const { A, B, C } = this.cursorPositions;
      const delta = (x, y) => x == null || y == null ? '--' : (x - y > 0 ? '+' : '') + (x - y) + ' cycle';
      const values = ['B-A：' + delta(B, A), 'Cur-A：' + delta(C, A), 'Cur-B：' + delta(C, B)];
      values.forEach((value, i) => {
        const field = this.measurements.children[i];
        if (field.textContent !== value) field.textContent = value;
      });
      const candidate = this.result?.pairs[this.cursorPair];
      const pair = this.filteredPairs.has(candidate?.name) ? null : candidate;
      const side = pair?.[this.cursorSide] >= 0 ? this.cursorSide : this.cursorSide === 'left' ? 'right' : 'left';
      const signal = pair ? (side === 'left' ? 'A · ' : 'B · ') + pair.name : '';
      if (this.cursorSignal.textContent !== signal) {
        this.cursorSignal.textContent = signal;
        this.cursorSignal.title = signal;
      }
      const enabled = ready && !!pair;
      this.condition.disabled = !enabled;
      for (const action of ['edge-prev', 'edge-next']) this.root.querySelector('[data-action="' + action + '"]').disabled = !enabled;
    }

    async jumpCursor(direction, count) {
      const pair = this.result?.pairs[this.cursorPair];
      if (!pair || this.busy) return;
      const side = pair[this.cursorSide] >= 0 ? this.cursorSide : this.cursorSide === 'left' ? 'right' : 'left';
      const renderer = side === 'left' ? this.leftRenderer : this.rightRenderer;
      const rowIndex = pair[side], name = this.activeCursor || 'C';
      const condition = this.condition.value.trim();
      const sequence = ++this.cursorSequence, generation = this.generation;
      try {
        const result = await this.scope.worker.call('compare-navigate', { generation, side, rowIndex, count,
          column: this.cursorPositions[name] ?? this.start, direction, kind: condition ? 'condition' : 'edge',
          includeStart: this.cursorPositions[name] == null, busFormat: renderer.busFormats[rowIndex],
          condition, mode: renderer.modes[rowIndex], analogFormat: renderer.analogFormats[rowIndex],
          analogFormats: renderer.multiWaveCursorFormats(rowIndex) });
        if (!this.active || sequence !== this.cursorSequence || generation !== this.generation) return;
        if (!result.found) {
          this.status.textContent = pair.name + '：' + (result.currentMatches ? '当前值已匹配，' : '')
            + (direction < 0 ? '前方' : '后方') + '没有其他匹配边沿';
          return this.cursorSequence;
        }
        this.moveCursor(name, result.column);
        if (result.column < this.start || result.column >= this.end) this.locateCursor(name);
        this.status.textContent = name + ' 已跳到 ' + pair.name + ' 的匹配边沿：' + result.column + ' cycle';
        return this.cursorSequence;
      } catch (error) {
        if (this.active && sequence === this.cursorSequence) this.status.textContent = error.message;
      }
    }

    async jumpDifference(direction, count) {
      if (!this.active || this.busy || !this.result?.errorCount) return;
      const generation = this.generation, sequence = ++this.cursorSequence;
      const name = this.activeCursor || 'C';
      const position = this.cursorPositions[name];
      const column = position ?? (direction > 0 ? this.start : this.end);
      try {
        const error = await this.scope.worker.call('compare-difference', {
          generation, column, direction, count, hasCursor: position != null, filteredPairs: this.filteredPairs
        });
        if (!this.active || this.busy || generation !== this.generation || sequence !== this.cursorSequence) return;
        if (!error || this.snapColumn(error.runStart) === position) {
          this.status.textContent = (direction > 0 ? '后方' : '前方') + '没有更多差异';
          return this.cursorSequence;
        }
        this.jump(error.pair, error.runStart, error.runEnd, error);
        const hidden = this.filteredPairs.has(this.result.pairs[error.pair].name);
        this.status.textContent += ' · 连续差异 cycle ' + error.runStart + '–' + error.runEnd
          + (hidden ? ' · 该信号已被筛选隐藏' : '');
        return this.cursorSequence;
      } catch (error) {
        if (this.active && sequence === this.cursorSequence && generation === this.generation && !this.busy) {
          this.status.textContent = error.message;
        }
      }
    }

    chooseError(error) {
      this.selectedError = error;
      this.updateErrorControls();
      if (!error) {
        this.count.textContent = this.result.errorCount + ' 处差异';
        this.status.textContent = '';
        return;
      }
      const pair = this.result.pairs[error.pair];
      this.count.textContent = (error.index + 1) + ' / ' + this.result.errorCount + ' 处差异';
      this.status.textContent = 'cycle ' + error.start + '–' + error.end + ' · ' + error.reason
        + ' · cycle ' + (error.position == null ? error.start : error.position)
        + ' 的值 A: ' + display(error.leftValue) + ' · B: ' + display(error.rightValue) + ' · ' + pair.name;
      this.status.scrollTop = 0;
    }

    updateErrorControls() {
      if (!this.root) return;
      for (const action of ['prev', 'next']) this.root.querySelector('[data-action="' + action + '"]').disabled = this.busy || !this.result || !this.result.errorCount;
      this.root.querySelector('[data-action="tag"]').disabled = this.busy || !this.selectedError;
    }

    jump(pair, start, end, error) {
      // Commit the selection and viewport together instead of painting the
      // previous viewport once to clear the old highlight and again to move.
      this.rangeSelection = null;
      const name = this.result.pairs[pair]?.name;
      if (!this.filteredPairs.has(name)) {
        this.cursorPair = pair;
        if (this.collapsedPairs.delete(name)) {
          this.rebuildRowOffsets();
          this.updateExpandAllControl();
        }
      }
      this.positionCursor(this.activeCursor || 'C', start);
      this.chooseError(error);
      if (!this.filteredPairs.has(name)) {
        // Center an oversized row so its name and values are visible.
        const height = Math.min(...this.panes.map(pane => pane.viewport.clientHeight));
        const spare = height - this.pairContentHeight(pair);
        const margin = spare < 0 ? Math.round(spare / 2) : Math.min(12, Math.max(0, spare - 1));
        this.scrollTop = Math.max(0, this.rowOffsets[pair] - margin);
        this.syncPaneGeometry();
      }
      const span = Math.max(8, Math.min(this.end - this.start, Math.max(16, (end - start) * 3)));
      this.setView(start - span / 4, span);
      this.schedule();
    }

    tagKey() {
      return 'vwd-scope-comparison-tags-v2:' + JSON.stringify([
        this.scope.adapter.comparisonLibraryId || '', ...Object.values(this.loadedNames).sort()
      ]);
    }
    readTags(render = true) {
      const read = key => {
        try {
          return JSON.parse(localStorage.getItem(key) || '[]').filter((tag) =>
            tag && typeof tag.name === 'string' && Number.isFinite(tag.start) && Number.isFinite(tag.end));
        } catch (_error) { return []; }
      };
      const key = this.tagKey();
      this.tags = read(key);
      try {
        if (localStorage.getItem(key) == null) {
          const library = this.scope.adapter.comparisonLibraryId || '';
          const { left, right } = this.loadedNames;
          const legacyKeys = [[left, right], [right, left]].map(pair =>
            'vwd-scope-comparison-tags:' + JSON.stringify([library, ...pair]));
          const legacy = new Map(legacyKeys.flatMap(read).map(tag => [JSON.stringify([tag.name, tag.signal, tag.start, tag.end]), tag]));
          this.tags = [...legacy.values()];
          if (this.tags.length) localStorage.setItem(key, JSON.stringify(this.tags));
        }
      } catch (_error) { /* Browser storage is optional. */ }
      if (render) this.renderTags();
    }
    async changeTag(previous, next) {
      const key = this.tagKey(), root = this.root;
      // Other windows may edit the same pair, even with A and B reversed.
      const apply = () => {
        if (this.root !== root || !this.loadedNames || key !== this.tagKey()) return;
        if (!this.tagsLocalOnly) this.readTags(false);
        if (previous) {
          const index = this.tags.findIndex(tag => tag.id === previous.id && tag.name === previous.name &&
            tag.signal === previous.signal && tag.start === previous.start && tag.end === previous.end);
          if (index < 0) {
            this.status.textContent = '该错误标签已在其他窗口修改或删除';
            this.renderTags();
            return;
          }
          if (next) this.tags[index] = next;
          else this.tags.splice(index, 1);
        } else this.tags.push(next);
        try { localStorage.setItem(key, JSON.stringify(this.tags)); this.tagsLocalOnly = false; }
        catch (_error) {
          this.tagsLocalOnly = true;
          this.status.textContent = '浏览器未允许保存错误标签，本次窗口内仍可使用';
        }
        this.renderTags();
      };
      try {
        if (global.navigator.locks?.request) return await global.navigator.locks.request(key, apply);
      } catch (error) {
        if (error.name !== 'SecurityError') throw error;
      }
      apply();
    }
    addTag() {
      if (!this.selectedError) return;
      const error = this.selectedError;
      const pair = this.result.pairs[error.pair];
      const start = error.position == null ? error.start : error.position;
      const name = this.popup.prompt('错误标签名称', pair.name + ' @ ' + start);
      if (name == null || !name.trim()) return;
      const id = global.crypto?.randomUUID?.() || Date.now() + '-' + Math.random();
      const keys = this.pairKeys.get(pair.name);
      return this.changeTag(null, { id, name: name.trim(), signal: pair.name,
        signalKey: keys.byName, binding: keys.binding, start, end: error.end });
    }
    renderTags() {
      const host = this.root.querySelector('.scope-compare-tags');
      host.replaceChildren();
      if (!this.tags.length) return;
      const names = new Map();
      this.pairKeys.forEach(({ binding, byName }, name) => {
        names.set(binding, name);
        names.set(byName, name);
      });
      this.tags.forEach(tag => {
        const group = document.createElement('span');
        group.className = 'scope-compare-tag';
        const jump = document.createElement('button');
        jump.textContent = tag.name;
        const key = tag.binding ?? tag.signalKey;
        const signal = key == null ? tag.signal : names.get(key);
        // Older tags had only a name and ordinal. Resolve once, before a refresh
        // can reuse that ordinal for another signal.
        if (signal != null && !tag.binding) tag.binding = this.pairKeys.get(signal)?.binding;
        jump.title = (signal ?? tag.signal) + ' · cycle ' + tag.start + '–' + tag.end;
        jump.addEventListener('click', async () => {
          if (this.busy) return;
          const pair = this.result && this.result.pairs.findIndex((item) => item.name === signal);
          if (pair == null || pair < 0) { this.status.textContent = '该标签对应的信号已不存在'; return; }
          const generation = this.generation, sequence = ++this.cursorSequence;
          const error = await this.scope.worker.call('compare-inspect', { generation, pair, column: tag.start });
          if (!this.active || this.busy || this.generation !== generation || sequence !== this.cursorSequence) return;
          if (tag.start < 0 || tag.start >= this.result.total) {
            this.status.textContent = tag.name + ' · 该标签已超出当前波形范围';
            return;
          }
          this.jump(pair, tag.start, tag.end, error);
          this.status.textContent = tag.name + ' · ' + jump.title + (error ? ' · A: ' + display(error.leftValue) + ' · B: ' + display(error.rightValue) : ' · 此处已无差异');
        });
        group.appendChild(jump);
        for (const [symbol, label] of [['edit', '重命名错误标签'], ['close', '删除错误标签']]) {
          const control = document.createElement('button');
          control.innerHTML = icon(symbol); control.title = label; control.setAttribute('aria-label', label);
          control.addEventListener('click', () => {
            if (this.busy || !this.result) return;
            if (symbol === 'close') return this.changeTag(tag, null);
            const name = this.popup.prompt('错误标签名称', tag.name);
            if (name == null || !name.trim()) return;
            return this.changeTag(tag, { ...tag, name: name.trim() });
          });
          group.appendChild(control);
        }
        host.appendChild(group);
      });
    }

    close(options) {
      if (!this.active) return;
      this.active = false;
      global.removeEventListener('storage', this.onTagStorage);
      this.pairKeys.clear();
      this.releaseBusTiles();
      this.collapsedPairs.clear();
      this.collapsedRuns?.clear();
      this.manuallyHiddenPairs.clear();
      this.filteredPairs.clear();
      this.signalFilterDialog = null;
      this.currentDifferenceFilter = this.differenceFilterRequest = null;
      this.shortcutEvents?.abort();
      this.shortcutEvents = null;
      this.sequence += 1;
      this.cursorSequence += 1;
      clearInterval(this.progressTimer); this.progressTimer = 0;
      this.result = null;
      this.cache = null;
      this.selectedError = this.refreshAnchor = this.hiddenPairAnchor = this.rangeSelection = null;
      this.tags = this.rowOffsets = this.displayRows = [];
      clearTimeout(this.refreshTimer); this.refreshTimer = 0;
      clearTimeout(this.selectionHintTimer);
      this.pendingChanges.clear();
      this.previewIds.clear();
      this.scope.adapter.watchComparisonDocuments?.([]);
      if (this.frame) this.popup.cancelAnimationFrame(this.frame);
      this.frame = 0;
      this.resetWindowRequests();
      if (this.resizeObserver) this.resizeObserver.disconnect();
      this.resizeObserver = null;
      this.releaseCanvasBuffers();
      this.panes = []; this.leftRenderer = this.rightRenderer = null; this.loadedNames = null; this.renderQueued = false;
      this.root.remove();
      this.root.replaceChildren();
      this.root = this.panesRoot = null;
      this.selects = this.count = this.status = this.startInput = this.spanInput = this.pan = this.panThumb = null;
      this.condition = this.cursorSignal = this.measurements = null;
      this.delayCard = this.delaySide = this.delayPair = null;
      this.delayOverrides = null;
      const popup = this.popup;
      this.popup = null;
      if (!options?.fromWindow && !popup.closed) popup.close();
      if (!options?.destroying) {
        void this.scope.worker.call('compare-close').catch(() => {});
        this.scope.root.querySelector('#scope-compare')?.focus();
      }
    }
  }
  global.VisualWaveDromScopeComparison = ScopeComparison;
})(window);
