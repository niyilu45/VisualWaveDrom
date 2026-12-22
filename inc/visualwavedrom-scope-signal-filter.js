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
        <div class="scope-filter-list" role="group" aria-label="匹配信号"></div>
        <output class="scope-filter-status" aria-live="polite"></output>
        <footer><button type="button">取消</button><button type="submit">确定</button></footer>
      </form>`;
    const search = card.querySelector('input[type="search"]');
    const current = card.querySelector('.scope-filter-current input');
    const all = card.querySelector('.scope-filter-all input');
    const list = card.querySelector('.scope-filter-list');
    const status = card.querySelector('output');
    let matches = [], invalid = false;
    let differences = null, loadingDifferences = false, differenceError = '';
    let syncMessage = '', revision = 0;

    function updateSelection() {
      const checked = matches.reduce((count, signal) => count + Number(!draft.has(signal.id)), 0);
      all.disabled = !matches.length;
      all.checked = matches.length > 0 && checked === matches.length;
      all.indeterminate = checked > 0 && checked < matches.length;
      status.textContent = syncMessage ? syncMessage : invalid ? '正则表达式无效' : current?.checked && loadingDifferences ? '正在查询游标 C 处的差异…'
        : current?.checked && differenceError ? differenceError : matches.length
        ? '匹配 ' + matches.length + ' 项 · 共勾选 ' + (signals.length - draft.size) + ' 项'
        : '无匹配信号 · 共勾选 ' + (signals.length - draft.size) + ' 项';
    }

    const canApply = () => !syncMessage && !invalid && !(current?.checked && (loadingDifferences || differenceError));

    function render() {
      const pattern = search.value;
      let regex;
      try { regex = new RegExp(pattern, /\p{Lu}/u.test(pattern) ? '' : 'i'); } catch (_) { regex = null; }
      invalid = !regex;
      search.setAttribute('aria-invalid', String(invalid));
      const onlyDifferences = !!current?.checked;
      matches = regex ? signals.filter(signal => regex.test(signal.name)
        && (!onlyDifferences || differences?.has(signal.id))) : [];
      const fragment = doc.createDocumentFragment();
      matches.forEach(signal => {
        const label = doc.createElement('label');
        const input = doc.createElement('input');
        input.type = 'checkbox';
        input.checked = !draft.has(signal.id);
        input.addEventListener('change', () => {
          if (input.checked) draft.delete(signal.id);
          else draft.add(signal.id);
          updateSelection();
        });
        label.append(input, signal.name);
        fragment.append(label);
      });
      list.replaceChildren(fragment);
      list.scrollTop = 0;
      card.querySelector('[type="submit"]').disabled = !canApply();
      updateSelection();
    }

    search.addEventListener('input', render);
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
      matches.forEach((signal, index) => {
        if (all.checked) draft.delete(signal.id);
        else draft.add(signal.id);
        list.children[index].firstElementChild.checked = all.checked;
      });
      updateSelection();
    });
    // Keep Escape and text entry local to the filter, including in the comparison popup.
    card.addEventListener('keydown', event => {
      event.stopPropagation();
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
