(function (global) {
  'use strict';

  function open(button, signals, hidden, apply, options = {}) {
    const doc = button.ownerDocument;
    if (doc.querySelector('.scope-signal-filter-card')) return;
    const draft = new Set(signals.filter(signal => hidden.has(signal.id)).map(signal => signal.id));
    const card = doc.createElement('dialog');
    card.className = 'scope-signal-filter-card';
    card.setAttribute('aria-label', '信号筛选');
    card.innerHTML = `
      <form>
        <strong>信号筛选</strong>
        <label class="scope-filter-search">信号名（正则）
          <input type="search" autocomplete="off" spellcheck="false">
        </label>
        ${options.currentDifferences ? '<label class="scope-filter-current"><input type="checkbox">当前差异</label>' : ''}
        <label class="scope-filter-all"><input type="checkbox">全选匹配信号</label>
        <div class="scope-filter-list" role="group" aria-label="匹配信号" tabindex="-1"></div>
        <output class="scope-filter-status" aria-live="polite"></output>
        <footer><button type="button">取消</button><button type="submit">确定</button></footer>
      </form>`;
    const search = card.querySelector('input[type="search"]');
    const current = card.querySelector('.scope-filter-current input');
    const all = card.querySelector('.scope-filter-all input');
    const list = card.querySelector('.scope-filter-list');
    const status = card.querySelector('output');
    let matches = [], invalid = false, checked = 0;
    let rowHeight = 0, first = 0, end = 0;
    let differences = null, loadingDifferences = false, differenceError = '';
    let syncMessage = '', revision = 0;

    function updateSelection() {
      all.disabled = !matches.length;
      all.checked = matches.length > 0 && checked === matches.length;
      all.indeterminate = checked > 0 && checked < matches.length;
      status.textContent = syncMessage ? syncMessage : invalid ? '正则表达式无效' : current?.checked && loadingDifferences ? '正在查询游标 C 处的差异…'
        : current?.checked && differenceError ? differenceError : matches.length
        ? '匹配 ' + matches.length + ' 项 · 共勾选 ' + (signals.length - draft.size) + ' 项'
        : '无匹配信号 · 共勾选 ' + (signals.length - draft.size) + ' 项';
    }

    const canApply = () => !syncMessage && !invalid && !(current?.checked && (loadingDifferences || differenceError));

    // Keep the draft for every match, but only mount checkboxes near the viewport.
    function renderRows(scrollTop) {
      const visible = rowHeight ? Math.max(0, Math.min(matches.length - 1, Math.floor(scrollTop / rowHeight))) : 0;
      const start = Math.max(0, visible - 8);
      const stop = rowHeight ? Math.min(matches.length, visible + Math.ceil(280 / rowHeight) + 8) : matches.length;
      if (start === first && stop === end) return;
      // Unmounting a focused checkbox otherwise sends keystrokes to the window.
      const focused = doc.activeElement;
      if (focused?.type === 'checkbox' && list.contains(focused)
          && (Number(focused.value) < start || Number(focused.value) >= stop)) {
        list.focus({ preventScroll: true });
      }
      // Retain overlapping nodes so a keyboard-focused checkbox keeps focus while scrolling.
      while (first < end && first < start) {
        list.firstElementChild.remove();
        first++;
      }
      while (end > first && end > stop) {
        list.lastElementChild.remove();
        end--;
      }
      for (let index = start; index < stop; index++) {
        if (index >= first && index < end) continue;
        const signal = matches[index];
        const label = doc.createElement('label');
        const input = doc.createElement('input');
        input.type = 'checkbox';
        input.value = String(index);
        input.checked = !draft.has(signal.id);
        if (rowHeight) label.title = signal.name;
        label.append(input, signal.name);
        list.insertBefore(label, list.children[index - start] || null);
      }
      first = start;
      end = stop;
      if (rowHeight) {
        list.style.setProperty('--filter-top', first * rowHeight + 'px');
        list.style.setProperty('--filter-bottom', (matches.length - end) * rowHeight + 'px');
      }
    }

    function render() {
      const pattern = search.value;
      let regex;
      try { regex = new RegExp(pattern, /\p{Lu}/u.test(pattern) ? '' : 'i'); } catch (_) { regex = null; }
      invalid = !regex;
      search.setAttribute('aria-invalid', String(invalid));
      const onlyDifferences = !!current?.checked;
      matches = regex ? signals.filter(signal => regex.test(signal.name)
        && (!onlyDifferences || differences?.has(signal.id))) : [];
      checked = matches.reduce((count, signal) => count + Number(!draft.has(signal.id)), 0);
      rowHeight = matches.length > 80
        ? Math.max(26, Math.ceil(parseFloat(doc.defaultView.getComputedStyle(list).fontSize) * 2)) : 0;
      list.classList.toggle('windowed', !!rowHeight);
      if (rowHeight) list.style.setProperty('--filter-row', rowHeight + 'px');
      if (list.contains(doc.activeElement)) search.focus({ preventScroll: true });
      list.replaceChildren();
      first = end = 0;
      renderRows(0);
      list.scrollTop = list.scrollLeft = 0;
      card.querySelector('[type="submit"]').disabled = !canApply();
      updateSelection();
    }

    search.addEventListener('input', render);
    list.addEventListener('scroll', () => {
      if (rowHeight) renderRows(list.scrollTop);
    });
    list.addEventListener('change', event => {
      const input = event.target;
      const signal = matches[Number(input.value)];
      if (input.checked) draft.delete(signal.id);
      else draft.add(signal.id);
      checked += input.checked ? 1 : -1;
      updateSelection();
    });
    async function updateDifferences() {
      if (syncMessage || !current?.checked || differences || loadingDifferences) { render(); return; }
      const request = ++revision;
      differenceError = '';
      loadingDifferences = true;
      render();
      try {
        const names = await options.currentDifferences();
        if (request !== revision || !card.open) return;
        differences = new Set(names);
      } catch (error) {
        if (request !== revision || !card.open) return;
        differenceError = error.message || '无法查询当前差异';
      }
      loadingDifferences = false;
      render();
    }
    current?.addEventListener('change', updateDifferences);
    all.addEventListener('change', () => {
      matches.forEach(signal => {
        if (all.checked) draft.delete(signal.id);
        else draft.add(signal.id);
      });
      checked = all.checked ? matches.length : 0;
      for (const label of list.children) label.firstElementChild.checked = all.checked;
      updateSelection();
    });
    // Keep Escape and text entry local to the filter, including in the comparison popup.
    card.addEventListener('keydown', event => {
      event.stopPropagation();
      // Repeated Tab presses can outrun the browser's next scroll event.
      if (rowHeight && event.key === 'Tab' && !event.altKey && !event.ctrlKey && !event.metaKey) {
        let index = -1;
        if (list.contains(event.target) && event.target.type === 'checkbox') {
          index = Number(event.target.value) + (event.shiftKey ? -1 : 1);
        } else if (event.target === list && !event.shiftKey) {
          index = Math.min(matches.length - 1, Math.ceil(list.scrollTop / rowHeight));
        } else if (event.target === all && !event.shiftKey) index = 0;
        else if (event.target.type === 'button' && event.shiftKey) index = matches.length - 1;
        if (index >= 0 && index < matches.length) {
          event.preventDefault();
          if (index < first || index >= end) {
            list.scrollTop = index * rowHeight;
            renderRows(list.scrollTop);
          }
          list.children[index - first].firstElementChild.focus();
        }
      }
      if (event.key === 'Escape' && !event.isComposing) {
        event.preventDefault();
        card.close();
      }
    });
    card.querySelector('[type="button"]').addEventListener('click', () => card.close());
    card.querySelector('form').addEventListener('submit', event => {
      event.preventDefault();
      if (canApply()) { card.close(); apply(draft); }
    });
    card.addEventListener('close', () => {
      options.onClose?.();
      card.remove();
      button.setAttribute('aria-expanded', 'false');
      button.focus({ preventScroll: true });
    }, { once: true });
    doc.body.append(card);
    button.setAttribute('aria-expanded', 'true');
    render();
    card.showModal();
    search.focus();
    // The source can be reimported from another window while this dialog is open.
    return {
      suspend(message = '正在同步比较数据…') {
        if (!card.open) return;
        syncMessage = message;
        revision++;
        card.querySelector('[type="submit"]').disabled = true;
        updateSelection();
      },
      refresh(nextSignals, remap) {
        if (!card.open) return;
        revision++;
        const next = remap(draft);
        draft.clear();
        next.forEach(id => draft.add(id));
        signals = nextSignals;
        syncMessage = '';
        loadingDifferences = false;
        differences = null;
        differenceError = '';
        void updateDifferences();
      }
    };
  }

  global.VisualWaveDromScopeSignalFilter = { open };
})(window);
