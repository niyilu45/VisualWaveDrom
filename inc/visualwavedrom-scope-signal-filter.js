(function (global) {
  'use strict';

  const TAG_SELECT_LIMIT = 512;
  const tagLabel = value => value === '' ? '全部标签' : value === '-' ? '未设置标签' : value.slice(1);

  // A native select creates and lays out every option, including off-screen tags.
  function createTagPicker(card, field, choose) {
    const doc = card.ownerDocument;
    const input = doc.createElement('input');
    input.type = 'text';
    input.id = 'scope-tag-search';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-expanded', 'false');
    const menu = doc.createElement('div');
    menu.id = 'scope-filter-tags';
    menu.hidden = true;
    menu.setAttribute('role', 'listbox');
    menu.setAttribute('aria-label', '标签');
    input.setAttribute('aria-controls', menu.id);
    const track = doc.createElement('div');
    menu.append(track);
    field.append(input);
    card.append(menu);

    const height = 26;
    let values = [], selected = '', choices = [], active = -1;
    let windowKey = '';
    function draw() {
      if (menu.hidden) return;
      const first = Math.max(0, Math.floor(menu.scrollTop / height) - 4);
      const end = Math.min(choices.length, Math.ceil((menu.scrollTop + menu.clientHeight) / height) + 4);
      const key = first + ':' + end + ':' + active;
      if (key === windowKey) return;
      windowKey = key;
      const nodes = doc.createDocumentFragment();
      input.removeAttribute('aria-activedescendant');
      for (let i = first; i < end; i++) {
        const option = doc.createElement('div');
        option.id = menu.id + '-' + i;
        option.dataset.index = i;
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', String(choices[i] === selected));
        option.setAttribute('aria-posinset', i + 1);
        option.setAttribute('aria-setsize', choices.length);
        option.style.top = (i * height) + 'px';
        option.title = option.textContent = tagLabel(choices[i]);
        if (i === active) {
          option.className = 'active';
          input.setAttribute('aria-activedescendant', option.id);
        }
        nodes.appendChild(option);
      }
      track.replaceChildren(choices.length ? nodes : '没有匹配的标签');
    }

    function position() {
      if (menu.hidden) return;
      const box = input.getBoundingClientRect(), frame = card.getBoundingClientRect();
      menu.style.top = box.bottom - frame.top - card.clientTop + card.scrollTop + 2 + 'px';
      menu.style.left = box.left - frame.left - card.clientLeft + 'px';
      menu.style.width = box.width + 'px';
      menu.style.maxHeight = Math.max(height + 2, Math.min(210, frame.bottom - box.bottom - 10)) + 'px';
    }
    const resize = new doc.defaultView.ResizeObserver(() => {
      if (menu.hidden) return;
      // The first notification can arrive after the user has already scrolled.
      const y = active * height - menu.scrollTop;
      const inView = y >= -1 && y + height <= menu.clientHeight + 1;
      position();
      if (inView) move(active);
      else draw();
    });
    function close() {
      resize.disconnect();
      menu.hidden = true;
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
      input.value = '';
      choices = [];
      track.replaceChildren();
    }
    function move(index) {
      active = Math.min(choices.length - 1, Math.max(0, index));
      const y = active * height;
      if (y < menu.scrollTop) menu.scrollTop = y;
      else if (y + height > menu.scrollTop + menu.clientHeight) menu.scrollTop = y + height - menu.clientHeight;
      draw();
    }
    function show() {
      windowKey = '';
      const query = input.value.toLowerCase();
      choices = query ? values.filter(value => tagLabel(value).toLowerCase().includes(query)) : values;
      active = query ? 0 : choices.indexOf(selected);
      track.style.height = Math.max(1, choices.length) * height + 'px';
      if (menu.hidden) {
        menu.hidden = false;
        input.setAttribute('aria-expanded', 'true');
        resize.observe(card);
        resize.observe(input);
      }
      position();
      move(active);
    }
    function pick(index) {
      const value = choices[index];
      if (value === undefined) return;
      close();
      set(values, value);
      choose(value);
      input.focus({ preventScroll: true });
    }
    function set(next, value) {
      values = next;
      selected = value;
      input.placeholder = input.title = tagLabel(value);
      if (!menu.hidden) show();
    }

    input.addEventListener('click', () => { if (menu.hidden) show(); });
    input.addEventListener('input', show);
    input.addEventListener('keydown', event => {
      if (event.isComposing || event.keyCode === 229) return;
      const key = event.key;
      if (key === 'Tab') { close(); return; }
      if (menu.hidden) {
        if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(key)) return;
        show();
      } else if (key === 'Escape') close();
      else if (key === 'Enter') pick(active);
      else if (key === 'ArrowDown' || key === 'ArrowUp') move(active + (key === 'ArrowDown' ? 1 : -1));
      else if (key === 'PageDown' || key === 'PageUp') {
        move(active + (key === 'PageDown' ? 1 : -1) * Math.max(1, Math.floor(menu.clientHeight / height)));
      } else if (!input.value && (key === 'Home' || key === 'End')) move(key === 'Home' ? 0 : choices.length - 1);
      else return;
      event.preventDefault();
      event.stopPropagation();
    });
    menu.addEventListener('scroll', draw);
    menu.addEventListener('mousedown', event => { if (event.target !== menu) event.preventDefault(); });
    menu.addEventListener('click', event => {
      const target = event.target.closest('[role=option]');
      if (target) pick(Number(target.dataset.index));
    });
    const dismiss = event => {
      if (!menu.hidden && !field.contains(event.target) && !menu.contains(event.target)) close();
    };
    card.addEventListener('pointerdown', dismiss);
    card.addEventListener('focusin', dismiss);
    card.addEventListener('close', close);
    return { input, set, close };
  }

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
        <label class="scope-filter-tag" hidden>标签<select></select></label>
        ${options.currentDifferences ? '<label class="scope-filter-current"><input type="checkbox">当前差异</label>' : ''}
        <label class="scope-filter-all"><input type="checkbox">全选匹配信号</label>
        <div class="scope-filter-list" role="group" aria-label="匹配信号" tabindex="-1"></div>
        <output class="scope-filter-status" aria-live="polite"></output>
        <footer>
          <button type="button" class="scope-filter-only" hidden>仅选匹配</button>
          <button type="button" class="scope-filter-cancel">取消</button>
          <button type="submit">确定</button>
        </footer>
      </form>`;
    const search = card.querySelector('input[type="search"]');
    const tagField = card.querySelector('.scope-filter-tag');
    let tagSelect = tagField.querySelector('select');
    let tagPicker, selectedTag = '';
    let tagNames = [], includesUntagged = false;
    const only = card.querySelector('.scope-filter-only');
    const submit = card.querySelector('[type="submit"]');
    const current = card.querySelector('.scope-filter-current input');
    const all = card.querySelector('.scope-filter-all input');
    const list = card.querySelector('.scope-filter-list');
    const status = card.querySelector('output');
    let matches = [], invalid = false, checked = 0;
    let rowHeight = 0, first = 0, end = 0;
    let differences = null, loadingDifferences = false, differenceError = '';
    let syncMessage = '', revision = 0, preparing = false;

    function refreshTags() {
      const tags = new Set();
      let hasUntagged = false;
      for (const signal of signals) {
        if (!signal.tags?.length) hasUntagged = true;
        else for (const tag of signal.tags) tags.add(tag);
      }
      tagField.hidden = only.hidden = !tags.size;
      const names = Array.from(tags);
      if (hasUntagged === includesUntagged && names.length === tagNames.length
          && names.every((name, i) => name === tagNames[i])) return;
      tagNames = names;
      includesUntagged = hasUntagged;

      const focused = tagField.contains(doc.activeElement);
      if (selectedTag === '-' ? !hasUntagged : !tags.has(selectedTag.slice(1))) selectedTag = '';
      const values = hasUntagged ? ['', '-'] : [''];
      for (const tag of names) values.push(':' + tag);
      const large = names.length > TAG_SELECT_LIMIT;
      tagField.classList.toggle('searchable', large);
      if (large) tagField.htmlFor = 'scope-tag-search';
      else tagField.removeAttribute('for');
      if (large) {
        tagPicker ??= createTagPicker(card, tagField, chooseTag);
        tagPicker.input.hidden = false;
        tagPicker.set(values, selectedTag);
      } else if (tagPicker) {
        tagPicker.close();
        tagPicker.input.hidden = true;
        tagPicker.set([], '');
      }
      // Removing options one by one from a live select is quadratic in WebKit.
      const next = tagSelect.cloneNode(false);
      next.hidden = large;
      if (!large) {
        const options = doc.createDocumentFragment();
        for (const value of values) {
          const option = doc.createElement('option');
          option.textContent = tagLabel(value);
          option.value = value;
          option.selected = value === selectedTag;
          options.appendChild(option);
        }
        next.appendChild(options);
      }
      tagSelect.replaceWith(next);
      tagSelect = next;
      if (focused) (tagField.hidden ? search : large ? tagPicker.input : tagSelect).focus({ preventScroll: true });
    }

    function chooseTag(value) {
      cancelPreparation();
      selectedTag = value;
      render();
    }

    function updateSelection() {
      all.disabled = !matches.length;
      only.disabled = !matches.length || !canApply();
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
        const name = doc.createElement('span');
        name.className = 'scope-filter-name';
        name.textContent = signal.name;
        label.append(input, name);
        if (signal.tags?.length) {
          const tag = doc.createElement('span');
          tag.className = 'scope-filter-tag-value';
          tag.textContent = signal.tags.join(' / ');
          label.appendChild(tag);
          label.title = signal.name + ' · ' + tag.textContent;
        } else if (rowHeight) label.title = signal.name;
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
      const selected = selectedTag;
      const tag = selected.slice(1);
      matches = regex ? signals.filter(signal => regex.test(signal.name)
        && (!selected || (selected === '-' ? !signal.tags?.length : signal.tags?.includes(tag)))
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
      submit.disabled = !canApply();
      updateSelection();
    }

    search.addEventListener('input', render);
    tagField.addEventListener('change', event => {
      if (event.target === tagSelect) chooseTag(tagSelect.value);
    });
    only.addEventListener('click', () => {
      if (!canApply() || !matches.length) return;
      draft.clear();
      for (const signal of signals) draft.add(signal.id);
      for (const signal of matches) draft.delete(signal.id);
      checked = matches.length;
      for (const label of list.children) label.firstElementChild.checked = true;
      updateSelection();
    });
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
        else if (event.target === card.querySelector('footer button:not([hidden]):enabled') && event.shiftKey) index = matches.length - 1;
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
    card.querySelector('.scope-filter-cancel').addEventListener('click', () => card.close());
    function cancelPreparation() {
      if (!preparing) return;
      revision++;
      preparing = false;
      submit.disabled = !canApply();
      // A tag search can be dismissed without committing a new selection.
      updateSelection();
    }
    tagField.addEventListener('focusin', cancelPreparation);
    card.addEventListener('input', cancelPreparation, true);
    card.querySelector('form').addEventListener('submit', async event => {
      event.preventDefault();
      if (!canApply() || preparing) return;
      const pending = options.prepare?.(draft);
      let prepared;
      if (pending) {
        const request = ++revision;
        preparing = true;
        only.disabled = submit.disabled = true;
        const notice = global.setTimeout(() => {
          if (card.open && request === revision) status.textContent = '正在准备可见信号…';
        }, 150);
        prepared = await pending;
        global.clearTimeout(notice);
        if (!card.open || request !== revision) return;
        preparing = false;
      }
      card.close();
      apply(draft, prepared);
    });
    card.addEventListener('close', () => {
      options.onClose?.();
      card.remove();
      button.setAttribute('aria-expanded', 'false');
      button.focus({ preventScroll: true });
    }, { once: true });
    doc.body.append(card);
    button.setAttribute('aria-expanded', 'true');
    refreshTags();
    render();
    card.showModal();
    search.focus();
    // The source can be reimported from another window while this dialog is open.
    return {
      suspend(message = '正在同步比较数据…') {
        if (!card.open) return;
        syncMessage = message;
        revision++;
        submit.disabled = true;
        updateSelection();
      },
      refresh(nextSignals, remap) {
        if (!card.open) return;
        revision++;
        preparing = false;
        const next = remap(draft);
        draft.clear();
        next.forEach(id => draft.add(id));
        signals = nextSignals;
        refreshTags();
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
