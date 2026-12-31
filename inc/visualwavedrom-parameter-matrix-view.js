(function (global) {
  'use strict';
  const M = global.VWDParameterMatrix;
  function resizeTextareas(inputs) {
    const visible = Array.from(inputs).filter((input) => input.tagName === 'TEXTAREA' && input.getClientRects().length);
    visible.forEach((input) => { input.style.height = 'auto'; });
    const heights = visible.map((input) => {
      const height = input.scrollHeight + input.offsetHeight - input.clientHeight;
      return input.dataset.parameterField === 'description' ? height : Math.min(220, height);
    });
    visible.forEach((input, index) => { input.style.height = heights[index] + 'px'; });
  }
  function restoreCellDisplay(input, result) {
    // Switching windows can fire blur while this is still the active editor.
    // Replacing the formula then would discard its selection.
    if (!input.isConnected || document.activeElement === input) return;
    if (input.dataset.parameterField === 'val' && result && input.value !== result.val) input.value = result.val;
    resizeTextareas([input]);
  }
  let formulaTooltip, tooltipOwner, tooltipNativeTitle, tooltipAnchor, stopActiveFormulaEditor;
  function formulaTokenAt(span, x, y) {
    return Array.from(span.getClientRects()).some((rect) =>
      x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom);
  }
  function hideFormulaTooltip(owner) {
    if (!formulaTooltip || (owner && tooltipOwner !== owner)) return;
    formulaTooltip.hidden = true;
    if (tooltipOwner && tooltipNativeTitle && !tooltipOwner.title) tooltipOwner.title = tooltipNativeTitle;
    tooltipOwner = null;
    tooltipNativeTitle = null;
    tooltipAnchor = null;
  }
  function showFormulaTooltip(input, hit, event) {
    if (!formulaTooltip) {
      formulaTooltip = document.createElement('div');
      formulaTooltip.className = 'parameter-formula-tooltip';
      formulaTooltip.setAttribute('role', 'tooltip');
      document.body.append(formulaTooltip);
      global.addEventListener('scroll', () => {
        if (!tooltipAnchor) return;
        const { span, x, y } = tooltipAnchor;
        if (document.elementFromPoint(x, y) !== tooltipOwner || !formulaTokenAt(span, x, y)) hideFormulaTooltip();
      }, true);
      document.addEventListener('pointermove', (pointer) => {
        if (tooltipOwner && pointer.target !== tooltipOwner) hideFormulaTooltip();
      });
    }
    if (tooltipOwner !== input) {
      hideFormulaTooltip();
      tooltipOwner = input;
      tooltipNativeTitle = input.title;
      input.title = '';
    }
    tooltipAnchor = { span: hit.span, x: event.clientX, y: event.clientY };
    const text = hit.token.text + ' = ' + (hit.token.value || '（空值）');
    if (formulaTooltip.textContent !== text) formulaTooltip.textContent = text;
    formulaTooltip.hidden = false;
    const left = Math.min(event.clientX + 12, global.innerWidth - formulaTooltip.offsetWidth - 8);
    const below = event.clientY + 16;
    const top = below + formulaTooltip.offsetHeight <= global.innerHeight - 8
      ? below : event.clientY - formulaTooltip.offsetHeight - 12;
    formulaTooltip.style.left = Math.max(8, left) + 'px';
    formulaTooltip.style.top = Math.max(8, top) + 'px';
  }
  function formulaEditor(input, resolveTokens) {
    const wrapper = document.createElement('div');
    wrapper.className = 'parameter-formula-editor';
    wrapper.append(input);
    let layer, content, observer, composing = false, spans = [];
    function hide() {
      if (layer) layer.hidden = true;
      input.classList.remove('parameter-formula-mirrored');
      hideFormulaTooltip(input);
    }
    function syncScroll() {
      if (content) content.style.transform = 'translate(' + (-input.scrollLeft) + 'px,' + (-input.scrollTop) + 'px)';
    }
    function align() {
      if (!layer || layer.hidden) return;
      const style = global.getComputedStyle(input);
      Object.assign(layer.style, { top: input.clientTop + 'px', left: input.clientLeft + 'px',
        width: input.clientWidth + 'px', height: input.clientHeight + 'px' });
      for (const name of ['font-family', 'font-size', 'font-weight', 'font-style', 'font-variant-ligatures',
        'line-height', 'letter-spacing', 'word-spacing', 'white-space', 'overflow-wrap', 'word-break',
        'text-align', 'text-indent', 'tab-size', 'direction', 'padding']) {
        content.style.setProperty(name, style.getPropertyValue(name));
      }
      syncScroll();
    }
    function render() {
      hideFormulaTooltip(input);
      if (composing || document.activeElement !== input) { hide(); return; }
      const raw = input.value;
      let tokens = [];
      try { if (raw.length <= 16384) tokens = resolveTokens(raw); }
      catch (_) { hide(); return; }
      if (!tokens.length) { hide(); return; }
      if (!layer) {
        layer = document.createElement('div');
        layer.className = 'parameter-formula-layer';
        layer.setAttribute('aria-hidden', 'true');
        content = document.createElement('div');
        layer.append(content); wrapper.prepend(layer);
      }
      const fragment = document.createDocumentFragment();
      let end = 0;
      spans = tokens.map((token) => {
        const span = document.createElement('span');
        span.className = 'parameter-formula-token';
        span.textContent = token.text;
        fragment.append(raw.slice(end, token.start), span);
        end = token.start + token.text.length;
        return { span, token };
      });
      fragment.append(raw.slice(end) + (raw.endsWith('\n') ? '\u200b' : ''));
      content.replaceChildren(fragment);
      layer.hidden = false;
      input.classList.add('parameter-formula-mirrored');
      align();
    }
    function stop() {
      observer?.disconnect(); observer = null;
      hide();
      if (stopActiveFormulaEditor === stop) stopActiveFormulaEditor = null;
    }
    input.addEventListener('focus', () => {
      stopActiveFormulaEditor?.();
      stopActiveFormulaEditor = stop;
      if (typeof global.ResizeObserver === 'function') {
        observer = new global.ResizeObserver(align);
        observer.observe(input);
      }
      render();
    });
    input.addEventListener('blur', stop);
    input.addEventListener('input', render);
    input.addEventListener('vwd-refresh-formula', render);
    input.addEventListener('compositionstart', () => { composing = true; hide(); });
    input.addEventListener('compositionend', () => { composing = false; render(); });
    input.addEventListener('scroll', syncScroll);
    input.addEventListener('pointerleave', () => hideFormulaTooltip(input));
    input.addEventListener('pointerdown', () => hideFormulaTooltip(input));
    input.addEventListener('pointermove', (event) => {
      if (!layer || layer.hidden || event.buttons) return;
      const hit = spans.find(({ span }) => formulaTokenAt(span, event.clientX, event.clientY));
      if (!hit) { hideFormulaTooltip(input); return; }
      showFormulaTooltip(input, hit, event);
    });
    return wrapper;
  }
  // One placeholder per off-screen block keeps the native scrollbar and
  // table headers. The model, not the mounted inputs, owns the visible order.
  function rowWindow(body, mount, release) {
    const blocks = [], live = new Set();
    let visible = [];
    let singleHeight = 48, lineHeight = 0, columns = 0;
    function detach(view) {
      view.line.remove(); view.line.replaceChildren();
      release(view);
    }
    function estimate(view) {
      if (view.height) return view.height;
      const text = view.row.description;
      if (!columns || typeof text !== 'string' || (text.length <= columns && !/[\r\n]/.test(text))) return singleHeight;
      // Approximate narrow/wide characters as 6/10 tenths of an em without layout.
      // A measured height replaces this estimate once the row leaves the viewport.
      let lines = 0;
      for (const part of text.split(/\r\n?|\n/)) {
        let width = 0;
        if (part.length > columns) {
          for (let i = 0; i < part.length; i++) width += part.charCodeAt(i) < 128 ? 6 : 10;
        }
        lines += Math.max(1, Math.ceil(width / (columns * 10)));
      }
      return singleHeight + Math.round(lines * lineHeight) - Math.round(lineHeight);
    }
    function spacer(block) {
      block.gap.hidden = !block.shown.length;
      block.gap.style.height = block.shown.reduce((h, view) => h + estimate(view), 0) + 'px';
    }
    function setRowMetrics(single, line, capacity) {
      if (singleHeight === single && lineHeight === line && columns === capacity) return;
      singleHeight = single; lineHeight = line; columns = capacity;
      for (const block of blocks) {
        for (const view of block.rows) if (view.height) view.height = 0;
        if (block.shown && !live.has(block)) spacer(block);
      }
    }
    function pinned(block) {
      return block.rows.some(({ line }) => line && (line.contains(document.activeElement)
        || line.classList.contains('parameter-row-dragging') || line.classList.contains('parameter-append-row')));
    }
    function show(block) {
      if (!block || live.has(block)) return;
      const fragment = document.createDocumentFragment();
      for (const view of block.shown || block.rows) {
        if (!view.excluded) { mount(view); fragment.append(view.line); }
      }
      block.gap.hidden = true;
      block.gap.before(fragment);
      live.add(block);
    }
    function add(view, important) {
      let block = blocks.at(-1);
      if (!block || block.rows.length === 20) {
        const gap = document.createElement('tr');
        gap.setAttribute('aria-hidden', 'true');
        body.append(gap);
        block = { rows: [], gap };
        blocks.push(block);
      }
      view.block = block;
      if (important || blocks.length === 1) show(block);
      block.rows.push(view);
      if (!view.excluded && live.has(block)) { mount(view); block.gap.before(view.line); }
    }
    function remove(view) {
      const block = view.block;
      block.rows.splice(block.rows.indexOf(view), 1);
      if (!block.rows.length) {
        live.delete(block);
        blocks.splice(blocks.indexOf(block), 1);
        block.gap.remove();
      }
    }
    function filter(slotsChanged = false) {
      visible = [];
      for (const block of blocks) {
        const before = block.shown;
        block.shown = block.rows.filter(view => !(view.excluded || view.hidden || view.line?.hidden));
        if (block.shown.length) visible.push(block);
        if (before && before.length === block.shown.length && before.every((view, i) => block.shown[i] === view)) continue;
        // replaceSlot already disposed the affected inputs; leave neighbours in place.
        if (!slotsChanged && live.has(block) && before && !pinned(block)) {
          for (const view of block.rows) if (view.line?.parentNode) detach(view);
          live.delete(block);
        }
        if (!live.has(block)) spacer(block);
        else {
          let next = block.gap;
          for (let i = block.shown.length - 1; i >= 0; i--) {
            const view = block.shown[i];
            if (!view.line?.parentNode) { mount(view); next.before(view.line); }
            next = view.line;
          }
        }
      }
    }
    function update(bounds, added) {
      if (!visible.length || !body.getClientRects().length) return;
      const pad = Math.max(400, bounds.height * .75);
      function firstBelow(y) {
        let low = 0, high = visible.length;
        while (low < high) {
          const mid = (low + high) >>> 1, block = visible[mid];
          const last = live.has(block) ? block.shown.at(-1).line : block.gap;
          if (last.getBoundingClientRect().bottom <= y) low = mid + 1;
          else high = mid;
        }
        return low;
      }
      const start = firstBelow(bounds.top - pad), end = firstBelow(bounds.bottom + pad);
      const removing = [];
      for (const block of live) {
        const first = block.shown[0]?.line, last = block.shown.at(-1)?.line;
        if (first && last.getBoundingClientRect().bottom >= bounds.top - pad * 2
          && first.getBoundingClientRect().top <= bounds.bottom + pad * 2) continue;
        // Focus and pointer capture must survive scroll, even across the whole table.
        if (pinned(block)) continue;
        for (const view of block.shown) view.height = view.line.getBoundingClientRect().height;
        removing.push(block);
      }
      for (const block of removing) {
        spacer(block);
        for (const view of block.rows) if (view.line?.parentNode) detach(view);
        live.delete(block);
      }
      for (let i = start; i <= end && i < visible.length; i++) {
        const block = visible[i];
        if (!live.has(block)) {
          show(block);
          added.push(...block.shown);
        }
      }
    }
    return {
      add, remove, update, filter, setRowMetrics,
      replaceSlot(view, next) {
        if (view.line) detach(view);
        next.block = view.block;
        view.block.rows[view.block.rows.indexOf(view)] = next;
      },
      prepareTab(target, back) {
        if (!visible.length || body.closest('details:not([open])')) return;
        // Let the browser choose the next focusable control, but ensure
        // the logical neighbour is present even after scrolling focus away.
        if (!body.contains(target)) {
          const order = target.compareDocumentPosition(body);
          if (order & (back ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING))
            show(visible.at(back ? -1 : 0));
          return;
        }
        const line = target.closest('tr');
        for (const block of live) {
          if (block.shown.at(back ? 0 : -1)?.line !== line) continue;
          show(visible[visible.indexOf(block) + (back ? -1 : 1)]);
          break;
        }
      },
      show(view) { show(view.block); },
      folded() { return !!body.closest('details:not([open])'); },
      restore(saved) {
        if (body.closest('.parameter-reference-section')?.dataset.referenceId !== saved.section) return;
        const block = visible.find(b => b.shown.some(view => view.row.id === saved.row && view.source?.id === saved.source));
        show(block);
      }
    };
  }
  function attach(api) {
    const { table, toolbar, button, element } = api;
    toolbar.append(button('引用参数表', api.references));
    if ((table.references || []).length > 1) toolbar.append(button('修改引用顺序', api.orderReferences));
    const fullscreen = button('参数区域全屏', () => {
      api.workspace.classList.toggle('parameter-matrix-fullscreen');
      const active = api.workspace.classList.contains('parameter-matrix-fullscreen');
      fullscreen.title = active ? '退出全屏' : '参数区域全屏'; fullscreen.setAttribute('aria-label', fullscreen.title); fullscreen.setAttribute('aria-pressed', String(active));
    }, 'maximize');
    fullscreen.classList.add('parameter-matrix-fullscreen-toggle');
    fullscreen.setAttribute('aria-pressed', String(api.workspace.classList.contains('parameter-matrix-fullscreen')));
    toolbar.append(fullscreen);
    const references = element('div', 'parameter-reference-sections');
    const content = element('div', 'parameter-grid-content');
    content.append(api.grid, references);
    api.scroller.append(content);
    const expandedUnused = new Set();
    const drafts = new Map();
    let signature = '', rowViews = [], resizeFrame = 0, resolveView = null;
    const windows = new Set();
    const referenceWindows = new Set();
    const groups = [];
    const windowThreshold = 256;
    let lastScrollTop = 0;
    // A changing scroll range makes Chromium lose part of a native thumb drag.
    // Keep rendering rows, but hold the range until release or the last screen.
    let thumb = null;
    function releaseRange(event) {
      if (!thumb || (event?.pointerId != null && event.pointerId !== thumb.id)) return;
      const drag = thumb;
      thumb = null;
      global.removeEventListener('pointerup', releaseRange, true);
      global.removeEventListener('pointercancel', releaseRange, true);
      global.removeEventListener('blur', releaseRange);
      content.style.height = content.style.width = content.style.overflow = '';
      // Only a return trip should restore the original row, never a track click.
      if (event?.type === 'pointerup' && event.clientY === drag.y && drag.anchor &&
          drag.travel > Math.abs(api.scroller.scrollTop - drag.top) + 1) {
        api.restoreAnchor(api.scroller, drag.anchor);
        queueResize();
      }
    }
    function holdRange(event) {
      const { scroller } = api;
      if (!windows.size || event.button !== 0 || event.target !== scroller || thumb) return;
      const box = scroller.getBoundingClientRect();
      if (event.clientX < box.left + scroller.clientLeft + scroller.clientWidth ||
          event.clientY >= box.top + scroller.clientTop + scroller.clientHeight ||
          scroller.scrollHeight <= scroller.clientHeight * 2) return;
      thumb = { id: event.pointerId, y: event.clientY, top: scroller.scrollTop,
        travel: 0, anchor: api.captureAnchor(scroller) };
      const width = scroller.scrollWidth, height = scroller.scrollHeight;
      content.style.width = width + 'px';
      content.style.height = height + 'px';
      content.style.overflow = 'clip';
      global.addEventListener('pointerup', releaseRange, true);
      global.addEventListener('pointercancel', releaseRange, true);
      global.addEventListener('blur', releaseRange);
    }
    function measureRowMetrics() {
      // Calibrate from the empty input row only, never a multiline draft.
      const empty = api.grid.querySelector('.parameter-append-row');
      const input = empty?.querySelector('textarea[data-parameter-field=description]');
      if (!input || input.value || empty.querySelector('textarea[data-parameter-field=val]')?.value) return;
      // The last row can include only half of the collapsed table border.
      const single = Math.round(empty.getBoundingClientRect().height);
      const style = getComputedStyle(input);
      const line = parseFloat(style.lineHeight);
      const width = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const capacity = Math.floor(width / parseFloat(style.fontSize));
      if (single && line && capacity > 0) {
        for (const rows of windows) rows.setRowMetrics(single, line, capacity);
      }
    }
    function updateWindows(fullResize) {
      const { scroller } = api;
      if (thumb) thumb.travel = Math.max(thumb.travel, Math.abs(scroller.scrollTop - thumb.top));
      if (thumb && (fullResize || scroller.scrollTop + 2 * scroller.clientHeight >= scroller.scrollHeight)) {
        const atEnd = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 1;
        releaseRange();
        if (atEnd) scroller.scrollTop = scroller.scrollHeight;
      }
      // Virtual rows replace spacers as we scroll. Native anchoring can apply
      // a second correction in Firefox and stall the next scroll updates.
      if (fullResize) scroller.style.overflowAnchor = windows.size ? 'none' : '';
      if (!windows.size) {
        if (fullResize) resizeTextareas(scroller.querySelectorAll('.parameter-cell textarea'));
        return;
      }
      const bounds = scroller.getBoundingClientRect();
      if (!bounds.height) return;
      const bottom = scroller.scrollTop > 0 && scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 1;
      // Undo and paste may just have revealed a row next to the sticky header.
      // Preserve it while measuring descriptions, but never chase off-screen focus.
      let anchor = null;
      if (!thumb && !bottom && scroller.scrollTop > 0) {
        const focused = document.activeElement?.closest('tbody tr');
        const rect = focused && scroller.contains(focused) && focused.getBoundingClientRect();
        if (rect && rect.bottom > bounds.top && rect.top < bounds.bottom) anchor = focused;
        else {
          const x = bounds.left + scroller.clientWidth / 2, y = bounds.top + scroller.clientHeight / 2;
          // Resizing can reflow thousands of descriptions beneath an open dialog.
          const hit = fullResize
            ? document.elementsFromPoint(x, y).find(node => scroller.contains(node))
            : document.elementFromPoint(x, y);
          const middle = hit?.closest('tbody tr');
          if (middle?.cells.length && scroller.contains(middle)) anchor = middle;
        }
      }
      const top = anchor?.getBoundingClientRect().top;
      // A fast upward jump can land entirely on spacers. Keep the distance
      // from the bottom when the newly measured blocks above change height.
      const fromBottom = !thumb && !anchor && !fullResize && scroller.scrollTop > 0 && scroller.scrollTop < lastScrollTop
        ? scroller.scrollHeight - scroller.scrollTop : 0;
      const added = [];
      for (const rows of windows) rows.update(bounds, added);
      if (fullResize) {
        resizeTextareas(scroller.querySelectorAll('.parameter-cell textarea'));
        measureRowMetrics();
      } else if (added.length) resizeTextareas(added.flatMap(view => Array.from(view.line.querySelectorAll('textarea'))));
      if (bottom && (added.length || fullResize)) scroller.scrollTop = scroller.scrollHeight;
      else if ((added.length || fullResize) && anchor?.isConnected) {
        const delta = anchor.getBoundingClientRect().top - top;
        if (Math.abs(delta) >= 1) scroller.scrollTop += delta;
      } else if (added.length && fromBottom) {
        scroller.scrollTop = scroller.scrollHeight - fromBottom;
      }
      lastScrollTop = scroller.scrollTop;
    }
    const scroll = () => updateWindows(false);
    function filterWindows() {
      for (const rows of windows) rows.filter();
      queueResize();
    }
    api.scroller.addEventListener('scroll', scroll, { passive: true });
    api.scroller.addEventListener('pointerdown', holdRange, { passive: true });
    const matchesSelection = (view, selection) => selection?.source === view.source && selection.path[0] === view.path[0];
    const isVisible = (view) => !view.hidden && !(view.windowed ? view.windowed.folded() : view.line.closest('details:not([open])'));
    function select(view, event) {
      api.selectReference(view, event, () => rowViews.filter((item) =>
        !item.draft && item.source === view.source && item.path[0] === view.path[0] && isVisible(item)
      ).map((item) => item.row));
    }
    function paintSelection(view, selection) {
      if (!view.handle) return;
      const selected = !view.draft && matchesSelection(view, selection) && selection.rows.has(view.row);
      view.line.classList.toggle('selected', selected);
      view.line.setAttribute('aria-selected', String(selected));
      view.handle.setAttribute('aria-pressed', String(selected));
    }
    function syncSelection() {
      const selection = api.referenceSelection();
      rowViews.forEach(view => paintSelection(view, selection));
    }
    function resize(input) { resizeTextareas([input]); }
    function queueResize() {
      if (!resizeFrame) resizeFrame = requestAnimationFrame(() => {
        resizeFrame = 0;
        updateWindows(true);
      });
    }
    let lastWidth = -1;
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver((entries) => {
      const width = entries[0].contentRect.width;
      if (Math.abs(width - lastWidth) > .5) { lastWidth = width; queueResize(); }
    }) : null;
    if (observer) observer.observe(api.scroller);
    global.addEventListener('resize', queueResize);
    global.addEventListener('vwd-ui-font-change', queueResize);
    // Keep revision-specific values outside the long-lived grid handlers.
    function valueResolver(columns, rowIndex) {
      const byId = new Map(columns.map((column) => [column.id, column])), contexts = new Map();
      return (view) => {
        if (view.result) return view.result;
        const { origin, muted, sourceId } = view;
        const target = byId.get(muted ? sourceId : table.id);
        const row = target?.rows[rowIndex(target, origin, view.row.id)];
        if (!row) return;
        if (!contexts.has(target.id)) contexts.set(target.id, { stack: [], values: new Map() });
        view.result = api.resolve(target, row, contexts.get(target.id));
        view.sourceName = byId.get(sourceId)?.name || sourceId;
        return view.result;
      };
    }
    function refresh() {
      resolveView = null;
      const columns = api.tables(), sections = M.referenceSections(api.rawTables(), table.id, columns);
      // Row IDs are unique only within the original table. Index each source
      // once per refresh, including rows reached through nested references.
      const sources = new Map(api.rawTables().map(source => [source.id, source]));
      const indexes = new WeakMap();
      function rowIndex(target, origin, key) {
        if (!target) return;
        if (!indexes.has(target)) {
          const byOwner = new Map();
          target.rows.forEach((row, i) => {
            const owner = row.referenceSource?.tableId || target.id;
            if (!byOwner.has(owner)) byOwner.set(owner, new Map());
            byOwner.get(owner).set(row.id, i);
          });
          indexes.set(target, byOwner);
        }
        return indexes.get(target).get(origin)?.get(key);
      }
      // A local override changes ownership, not the order of the source rows.
      // Keep the window and its measured heights when only that mask changes.
      const next = JSON.stringify(sections.map((section) => [section.reference, section.source?.name, section.missingRows,
        section.rows.map(({row}) => [row.id, row.referenceSource?.tableId, row.referencePath])]));
      const focused = document.activeElement;
      const focus = references.contains(focused) ? api.captureFocus(focused) : null;
      const top = api.scroller.scrollTop;
      let regroup = next !== signature;
      if (regroup) {
        referenceWindows.forEach(rows => windows.delete(rows));
        referenceWindows.clear(); groups.length = 0;
        signature = next; references.replaceChildren(); rowViews = [];
        sections.forEach((section, index) => {
          const { reference } = section;
          // Button handlers only need the source identity, not the old resolved rows.
          const source = section.source && { id: section.source.id, name: section.source.name };
          const band = element('section', 'parameter-reference-section'); band.dataset.referenceId = reference.tableId;
          const header = element('header', 'parameter-reference-header'), heading = element('h3');
          const title = button(source ? source.name : reference.name || reference.tableId, () => { api.commit(); api.showSource(reference.tableId); });
          title.className = 'parameter-reference-name'; title.disabled = !source; title.title = '跳转到参数表：' + title.textContent;
          heading.append(element('span', 'parameter-reference-number', '引用 ' + (index + 1) + ' · '), title);
          const open = button('单独打开引用表：' + (source ? source.name : reference.name || reference.tableId), () => { api.commit(); api.open(reference.tableId); }, 'external'); open.disabled = !source;
          header.append(heading, open); band.append(header);
          if (!source) band.append(element('p', 'parameter-value-error', '引用表不存在或已删除；恢复源表后将自动更新。'));
          else {
            if (section.missingRows) band.append(element('p', 'parameter-value-error', section.missingRows + ' 个选定变量已不存在'));
            function buildGrid(entries, muted, appendOnly = false) {
              const views = [];
              const list = element('table', 'parameter-grid parameter-reference-grid'), head = element('thead'), labels = element('tr');
              if (appendOnly) {
                const columns = element('colgroup');
                columns.append(element('col'), element('col'), element('col'));
                list.append(columns);
              } else {
                ['变量名 name', '变量值 val', '变量说明 description'].forEach((label) => { const th = element('th', '', label); th.scope = 'col'; labels.append(th); }); head.append(labels); list.append(head);
              }
              const body = element('tbody');
              const windowed = entries.length > windowThreshold && rowWindow(body, mount, view => {
                view.line = view.editors = view.handle = view.jump = null;
              });
              if (windowed) { windows.add(windowed); referenceWindows.add(windowed); }
              const selection = api.referenceSelection();
              function createView(entry) {
                if (windowed && entry.used === muted) return { excluded: true };
                const origin = entry.row.referenceSource?.tableId || source.id;
                const original = sources.get(origin), draft = appendOnly;
                const position = draft ? original.rows.length : rowIndex(original, origin, entry.row.id);
                const row = draft ? entry.row : original?.rows[position];
                if (!original || !row) return windowed ? { excluded: true } : null;
                const path = [reference.tableId, ...(entry.row.referencePath || [])];
                const view = { row, line: null, hidden: false, source: original, table: original, path, draft, position, origin, sourceId: source.id, muted, windowed };
                if (muted) view.shadowedByReference = !!entry.winner?.referencePath;
                return view;
              }
              entries.forEach((entry) => {
                const view = createView(entry);
                if (!view) return;
                views.push(view);
                if (windowed) windowed.add(view, !view.excluded && matchesSelection(view, selection) && selection.anchor === view.row);
                else { mount(view); body.append(view.line); }
              });
              if (windowed) windowed.filter();
              list.append(body); return { list, views, windowed, createView };
              function mount(view) {
                const { row, source: original, path, draft, position, origin } = view;
                const line = element('tr', draft ? 'parameter-append-row parameter-reference-append-row' : muted ? 'parameter-reference-unused' : '');
                view.line = line;
                if (!draft) line.dataset.referenceRowId = row.id;
                line.addEventListener('click', () => select(view));
                line.addEventListener('focusin', (event) => {
                  if (event.target.matches('[data-parameter-field]')) select(view);
                });
                if (muted) line.title = unusedReason(view);
                view.editors = [];
                ['name', 'val', 'description'].forEach((field) => {
                  const td = element('td'), box = element('div', 'parameter-cell' + (field === 'val' ? ' parameter-value-cell' : ''));
                  const input = element(field === 'name' ? 'input' : 'textarea'); input.spellcheck = false; if (field !== 'name') input.rows = 1;
                  input.dataset.parameterField = field; input.dataset.referenceSourceId = origin; input.dataset.referenceRowId = row.id;
                  input.setAttribute('aria-label', source.name + ' / ' + (draft ? '空白录入行' : row.name) + ' / ' + field);
                  if (field === 'name') {
                    const jump = draft ? button('空白录入行', () => {}, 'external') : api.jumpButton(view, original);
                    if (draft) { jump.disabled = true; jump.classList.add('parameter-reference-jump'); }
                    const index = position + 1;
                    const handle = button(draft ? '空白录入行' : '选中 ' + original.name + ' 第 ' + index + ' 行', (event) => {
                      event.stopPropagation(); select(view, event);
                    });
                    handle.className = 'parameter-row-select parameter-reference-row-select';
                    handle.textContent = index; handle.disabled = draft;
                    if (!draft) {
                      handle.title += '；Ctrl/⌘ 多选，Shift 连选，拖动可调整源表行顺序';
                      api.bindRowDrag(view, handle, () => select(view));
                    }
                    view.handle = handle;
                    box.append(jump, handle);
                    if (draft) input.placeholder = '名称';
                  }
                  const error = element('span', 'parameter-value-error'); error.hidden = true;
                  const raw = () => M.raw(row[field]);
                  input.value = raw();
                  input.addEventListener('focus', () => {
                    if (input.value !== raw()) input.value = raw();
                    resize(input);
                  });
                  input.addEventListener('input', () => { api.editSource(original, row, field, input, raw(), path, draft); resize(input); });
                  input.addEventListener('keydown', (event) => {
                    if (field !== 'description' && event.key === 'Enter' && !event.isComposing
                        && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
                      event.preventDefault(); event.stopPropagation(); input.blur();
                    }
                  });
                  input.addEventListener('blur', (event) => {
                    const next = event.relatedTarget;
                    const focus = next?.dataset.referenceSourceId ? api.captureFocus(next) : null;
                    // A source edit already refreshes its dependents during commit.
                    api.commit(input);
                    restoreCellDisplay(input, view.result);
                    if (focus && !next.isConnected) api.restoreFocus(references, focus);
                  });
                  input.addEventListener('beforeinput', (event) => { if (['historyUndo', 'historyRedo'].includes(event.inputType)) { event.preventDefault(); api.history(event.inputType === 'historyRedo'); } });
                  if (field === 'val') box.append(formulaEditor(input, (value) =>
                    api.formulaReferenceTokens(value, draft ? origin : muted ? source.id : table.id, row, origin)), error);
                  else box.append(input);
                  td.append(box); line.append(td);
                  if (!draft) view.editors.push({ input, error, field });
                });
                paintSelection(view, api.referenceSelection());
                if (!draft && resolveView) renderReference(view);
              }
            }
            const original = api.sourceTable(source.id);
            let append;
            if (original) {
              let draft = drafts.get(source.id);
              if (!draft || original.rows.includes(draft)) { draft = api.newRow(); drafts.set(source.id, draft); }
              append = buildGrid([{ row: draft }], false, true);
              band.append(append.list);
            }
            let active, folded, previousMask, details;
            function unusedReason(view) {
              return '未使用：' + (view.shadowedByReference ? '上方引用表' : '本表') + ' 已定义同名变量';
            }
            function showUnused() {
              details = element('details', 'parameter-reference-unused-group'); details.open = expandedUnused.has(source.id);
              details.append(element('summary'));
              details.addEventListener('toggle', (event) => {
                if (event.currentTarget !== details || !details.isConnected) return;
                if (details.open) expandedUnused.add(source.id);
                else {
                  expandedUnused.delete(source.id);
                  retainSelection(isVisible);
                }
                queueResize();
              });
              band.insertBefore(details, append?.list || null);
            }
            function updateGrid(grid, rows, muted, count) {
              if (count && grid?.windowed) {
                // Both groups use source order. Keep a slot even for rows in
                // the other group so a single override never shifts all blocks.
                grid.views.forEach((view, i) => {
                  const entry = rows[i];
                  if (!!view.excluded !== (entry.used === muted)) {
                    const replacement = grid.createView(entry);
                    grid.windowed.replaceSlot(view, replacement);
                    grid.views[i] = replacement;
                  } else if (muted && !view.excluded) {
                    view.shadowedByReference = !!entry.winner?.referencePath;
                    if (view.line) view.line.title = unusedReason(view);
                  }
                });
                grid.windowed.filter(true);
                return grid;
              }
              if (grid) {
                windows.delete(grid.windowed); referenceWindows.delete(grid.windowed);
                grid.list.remove();
              }
              if (!count) return null;
              const entries = count > windowThreshold ? rows : rows.filter(entry => entry.used !== muted);
              const created = buildGrid(entries, muted);
              if (muted) details.append(created.list);
              else band.insertBefore(created.list, details || append?.list || null);
              return created;
            }
            if (!section.rows.length) band.insertBefore(element('p', 'parameter-empty', '暂无可用的引用变量'), append?.list || null);
            groups.push({
              index,
              update(rows) {
                const mask = rows.map(entry => entry.used ? 1 : entry.winner?.referencePath ? 2 : 0);
                if (previousMask && mask.every((value, i) => value === previousMask[i])) return false;
                previousMask = mask;
                const unused = rows.reduce((n, entry) => n + Number(!entry.used), 0);
                active = updateGrid(active, rows, false, rows.length - unused);
                if (unused && !details) showUnused();
                folded = updateGrid(folded, rows, true, unused);
                if (unused) details.firstElementChild.textContent = '未使用变量（' + unused + '）';
                else if (details) { details.remove(); details = null; }
                return true;
              },
              collect(views) {
                for (const grid of [active, folded, append]) {
                  if (grid) for (const view of grid.views) if (!view.excluded) views.push(view);
                }
              }
            });
          }
          references.append(band);
        });
      }
      groups.forEach(group => { if (group.update(sections[group.index].rows)) regroup = true; });
      if (regroup) {
        rowViews = [];
        groups.forEach(group => group.collect(rowViews));
        api.scroller.scrollTop = top;
        if (focus && !focused.isConnected) api.restoreFocus(references, focus);
      }
      resolveView = valueResolver(columns, rowIndex);
      rowViews.forEach((view) => {
        if (view.draft) return;
        view.result = null;
        if (view.editors) renderReference(view);
      });
      syncSelection();
      queueResize();
    }
    function renderReference(view) {
      if (!resolveView(view)) return;
      const { row: original, source, origin } = view;
      view.editors.forEach(({ input, error, field }) => {
        input.setAttribute('aria-label', view.sourceName + ' / ' + original.name + ' / ' + field);
        const result = field === 'val' ? view.result : null;
        if (document.activeElement !== input) input.value = result ? result.val : M.raw(original[field]);
        input.classList.toggle('parameter-formula-value', !!result?.formula && !result.error);
        input.classList.toggle('parameter-negative-value', !!result && !result.error && !result.symbolic && Number.isFinite(Number(result.val)) && Number(result.val) < 0);
        input.setAttribute('aria-invalid', String(!!result?.error));
        input.title = (result?.error || (result?.formula ? '公式：' + result.rawVal + '\n' : '')) + '编辑源表：' + (source.name || origin);
        error.textContent = result?.error || ''; error.hidden = !result?.error;
      });
    }
    function filterReferences(test) {
      let revealed = false;
      const filter = api.filters.name.trim().toLowerCase();
      const byValue = !!api.filters.val.trim();
      rowViews.forEach((view) => {
        if (view.draft) return;
        const hidden = !M.raw(view.row.name).toLowerCase().includes(filter) || (byValue && !test(resolveView(view)));
        if (view.hidden && !hidden) revealed = true;
        view.hidden = hidden;
        if (view.line) view.line.hidden = hidden;
      });
      retainSelection((view) => !view.hidden);
      if (revealed) queueResize();
    }
    function retainSelection(visible) {
      const selection = api.referenceSelection();
      if (!selection?.rows.size) return;
      const retained = rowViews.filter((view) => matchesSelection(view, selection)
        && selection.rows.has(view.row) && visible(view)).map((view) => view.row);
      api.retainReferenceSelection(retained);
    }
    return { refresh, queueResize, filterReferences, syncSelection, referenceJumpViews: () => rowViews.filter((view) => !view.draft),
      addWindow(rows) { windows.add(rows); },
      filterWindows,
      prepareTab(target, back) { for (const rows of windows) rows.prepareTab(target, back); },
      restore(saved) { for (const rows of windows) rows.restore(saved); },
      focusReferenceRow(view) {
        const current = rowViews.find((item) => item.row === view.row && matchesSelection(item, view) && isVisible(item));
        if (current?.windowed) current.windowed.show(current);
        current?.handle.focus({ preventScroll: true });
      },
      clearFilters() {}, dispose() {
      cancelAnimationFrame(resizeFrame); if (observer) observer.disconnect();
      releaseRange();
      api.scroller.removeEventListener('pointerdown', holdRange);
      api.scroller.removeEventListener('scroll', scroll);
      global.removeEventListener('resize', queueResize); global.removeEventListener('vwd-ui-font-change', queueResize);
    } };
  }
  global.VWDParameterMatrixView = Object.freeze({ attach, resizeTextareas, restoreCellDisplay, formulaEditor, rowWindow });
})(window);
