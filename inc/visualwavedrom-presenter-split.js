(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.VisualWaveDromPresenterSplit = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const XLINK_NS = 'http://www.w3.org/1999/xlink';
  const MODES = { none: '不分屏', rows: '上下分屏', columns: '左右分屏' };
  const PANE_FIELDS = ['viewport', 'stageContent', 'surface', 'surfaceOrigin', 'overlay', 'frozenLabels',
    'frozenLabelNodes', 'frozenLabelView', 'frozenLabelsActive', 'markClipId', 'focusLayer'];
  const position = (value) => Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;

  function waveReference(source) {
    const use = source.ownerDocument.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', '#' + source.id);
    use.setAttributeNS(XLINK_NS, 'xlink:href', '#' + source.id);
    return use;
  }

  // A single <use> of the whole SVG rebuilds every lane on each live text edit.
  // Keep the viewport and group transforms, but reference each lane separately.
  function laneMirror(source, lanes) {
    const copy = source.cloneNode(false);
    copy.removeAttribute('id');
    for (const child of source.children) {
      if (child.localName === 'style' || child.localName === 'defs') continue;
      if (child.contains(lanes)) {
        const branch = laneMirror(child, lanes);
        if (!branch) return null;
        copy.appendChild(branch);
      } else if (child.id) {
        copy.appendChild(waveReference(child));
      } else if (!child.hasChildNodes()) {
        copy.appendChild(child.cloneNode(false));
      } else {
        return null;
      }
    }
    return copy;
  }

  class SplitView {
    constructor(view) {
      this.view = view;
      this.mode = 'none';
      this.container = view.app.querySelector('#presenter-stage-panes');
      this.button = view.splitButton;
      this.options = view.splitOptions;
      this.embedded = !!(this.options && this.options.dataset.embedded === 'true');
      this.panes = [{ element: view.app.querySelector('#presenter-stage-primary'),
        display: view.display, index: 0, synced: {} }];
      this.active = this.panes[0];
      view.markClipId = 'presenter-mark-clip-0';
      this.storePane(this.active);
      this.options.addEventListener('change', (event) => {
        if (event.target.name === 'presenter-split-mode') this.setMode(event.target.value);
      });
      this.updateControls();
    }

    storePane(pane) {
      PANE_FIELDS.forEach(key => { pane[key] = this.view[key]; });
    }

    usePane(pane) {
      PANE_FIELDS.forEach(key => { this.view[key] = pane[key]; });
    }

    visiblePanes() {
      return this.mode === 'none' ? this.panes.slice(0, 1) : this.panes;
    }

    forEachPane(callback, includeHidden) {
      this.storePane(this.active);
      try {
        (includeHidden ? this.panes : this.visiblePanes()).forEach(pane => {
          this.usePane(pane);
          callback(pane);
          this.storePane(pane);
        });
      } finally {
        this.usePane(this.active);
      }
    }

    activateViewport(viewport) {
      const pane = this.panes.find(item => item.viewport === viewport);
      if (!pane || pane === this.active) return true;
      if (this.view.drag || (this.mode === 'none' && pane.index !== 0)) return false;
      this.view.finishTextEdit(true, false);
      this.storePane(this.active);
      this.active = pane;
      this.usePane(pane);
      pane.surface.appendChild(this.view.textEditor);
      this.panes.forEach(item => item.element.classList.toggle('active', item === pane));
      this.view.markPick = null;
      // Mirrored overlays are already current. Only rebuild when transient pointer ink
      // needs fresh DOM references in the newly active pane.
      if (this.view.pointerStroke.length > 1 || this.view.pointerStrokes.length) {
        this.view.drawAnnotations();
      }
      this.view.updateToolState();
      return true;
    }

    createSecondary() {
      if (this.panes.length > 1) return;
      const document = this.container.ownerDocument;
      const element = document.createElement('section');
      element.className = 'presenter-stage-pane';
      element.setAttribute('aria-label', '波形分区 2');
      element.innerHTML = '<div class="presenter-stage-viewport" tabindex="0" aria-label="波形分区 2 演讲与标注区域">'
        + '<div class="presenter-stage-content"><div class="presenter-wave-surface">'
        + '<div class="presenter-wave-display" aria-hidden="true"></div>'
        + '<svg class="presenter-overlay" aria-label="演讲标注层"></svg>'
        + '</div></div></div><div class="presenter-frozen-labels" aria-hidden="true"></div>';
      this.container.appendChild(element);
      const pane = { element, index: 1, synced: {},
        viewport: element.querySelector('.presenter-stage-viewport'),
        stageContent: element.querySelector('.presenter-stage-content'),
        surface: element.querySelector('.presenter-wave-surface'),
        display: element.querySelector('.presenter-wave-display'),
        overlay: element.querySelector('.presenter-overlay'),
        frozenLabels: element.querySelector('.presenter-frozen-labels'),
        frozenLabelNodes: [], frozenLabelView: null, frozenLabelsActive: false,
        markClipId: 'presenter-mark-clip-1', focusLayer: null };
      this.panes.push(pane);
      this.view.bindStageEvents(pane.viewport, pane.overlay);
      if (this.view.resizeObserver) this.view.resizeObserver.observe(pane.viewport);
    }

    refreshWave() {
      const view = this.view;
      if (!view.svg || !view.svgMetrics) return;
      const metrics = view.svgMetrics;
      const secondary = this.panes[1];
      if (secondary && this.mode !== 'none') {
        const lanes = view.numericCount && view.svg.querySelector('g[id^="lanes_"]');
        let svg = lanes && laneMirror(view.svg, lanes);
        if (!svg) {
          if (!view.svg.id) view.svg.id = 'presenter-split-wave-' + view.renderSequence;
          svg = secondary.display.ownerDocument.createElementNS(SVG_NS, 'svg');
          svg.setAttribute('width', metrics.width);
          svg.setAttribute('height', metrics.height);
          const use = waveReference(view.svg);
          use.setAttribute('width', metrics.width);
          use.setAttribute('height', metrics.height);
          svg.appendChild(use);
        }
        secondary.display.replaceChildren(svg);
      }
      this.forEachPane(() => {
        view.surface.style.width = metrics.width + 'px';
        view.surface.style.height = metrics.height + 'px';
        view.overlay.setAttribute('viewBox', [metrics.x, metrics.y, metrics.width, metrics.height].join(' '));
        view.overlay.setAttribute('width', metrics.width);
        view.overlay.setAttribute('height', metrics.height);
        view.overlay.style.width = metrics.width + 'px';
        view.overlay.style.height = metrics.height + 'px';
      });
    }

    syncAnnotations() {
      if (this.mode === 'none' || this.view.destroyed) return;
      this.storePane(this.active);
      const source = this.view.overlay;
      const sourceClip = this.view.markClipId;
      this.panes.forEach(pane => {
        if (pane.overlay === source) return;
        const fragment = source.ownerDocument.createDocumentFragment();
        Array.from(source.childNodes).forEach(child => fragment.appendChild(child.cloneNode(true)));
        fragment.querySelectorAll('[id]').forEach(node => {
          if (node.id === sourceClip) node.id = pane.markClipId;
        });
        fragment.querySelectorAll('[clip-path]').forEach(node => {
          if (node.getAttribute('clip-path') === 'url(#' + sourceClip + ')') {
            node.setAttribute('clip-path', 'url(#' + pane.markClipId + ')');
          }
        });
        pane.overlay.replaceChildren(fragment);
        pane.focusLayer = pane.overlay.querySelector('.presenter-focus-layer');
      });
    }

    syncLiveGesture(drag) {
      if (this.mode === 'none' || !drag) return;
      const target = this.panes.find(pane => pane !== this.active);
      if (!target) return;
      if (drag.kind === 'focus') {
        const sourceLayer = this.view.focusLayer;
        const targetLayer = target.focusLayer;
        if (!sourceLayer || !targetLayer) return;
        const fragment = sourceLayer.ownerDocument.createDocumentFragment();
        Array.from(sourceLayer.childNodes).forEach(child => fragment.appendChild(child.cloneNode(true)));
        targetLayer.replaceChildren(fragment);
        return;
      }
      if (drag.kind === 'pen' && drag.mark) {
        const part = drag.liveInk.dataset.inkPart;
        const selector = 'path.presenter-annotation-ink[data-mark-id="' + drag.mark.id + '"]';
        if (drag.mirrorInk?.ownerSVGElement !== target.overlay || drag.mirrorInk.dataset.inkPart !== part) {
          const first = target.overlay.querySelector(selector);
          if (!first) return;
          if (part === '0') {
            drag.mirrorInk = first;
            first.dataset.inkPart = part;
          } else {
            drag.mirrorInk = target.overlay.querySelector(selector + '[data-ink-part="' + part + '"]');
            if (!drag.mirrorInk) {
              drag.mirrorInk = drag.liveInk.cloneNode(false);
              first.parentNode.appendChild(drag.mirrorInk);
            }
          }
        }
        drag.mirrorInk.setAttribute('d', drag.liveInk.getAttribute('d'));
        return;
      }
      if ((drag.kind === 'arrow' || drag.kind === 'rectangle') && drag.mark) {
        if (!drag.mirrorPaths || drag.mirrorPaths.some(element => element.parentNode == null)) {
          drag.mirrorPaths = Array.from(target.overlay.querySelectorAll('path[data-mark-id="' + drag.mark.id + '"]'));
        }
        if (drag.livePaths && drag.mirrorPaths.length === drag.livePaths.length) {
          drag.mirrorPaths.forEach((element, index) => {
            element.setAttribute('d', drag.livePaths[index].getAttribute('d'));
          });
        }
      }
    }

    syncLivePointer(drag, ink) {
      if (this.mode === 'none' || !drag || !ink) return;
      const target = this.panes.find(pane => pane !== this.active);
      if (!target) return;
      if (!drag.mirrorPointer || drag.mirrorPointer.parentNode == null) {
        drag.mirrorPointer = ink.cloneNode(true);
        drag.mirrorPointer.setAttribute('clip-path', 'url(#' + target.markClipId + ')');
        target.overlay.appendChild(drag.mirrorPointer);
      } else {
        drag.mirrorPointer.setAttribute('d', ink.getAttribute('d'));
        drag.mirrorPointer.setAttribute('stroke', ink.getAttribute('stroke'));
      }
    }

    syncScroll(viewport, force) {
      if (this.mode === 'none') return;
      const source = this.panes.find(pane => pane.viewport === viewport);
      if (!source) return;
      const horizontal = this.mode === 'rows';
      const axis = horizontal ? 'scrollLeft' : 'scrollTop';
      const extent = horizontal ? 'scrollWidth' : 'scrollHeight';
      const size = horizontal ? 'clientWidth' : 'clientHeight';
      const current = viewport[axis];
      if (!force && source.synced[axis] === current) return;
      const states = this.panes.map(pane => ({ pane, current: pane.viewport[axis],
        limit: Math.max(0, pane.viewport[extent] - pane.viewport[size]) }));
      const value = Math.max(0, Math.min(current, ...states.map(state => state.limit)));
      // Remember programmatic positions before writes so echoed scroll events cannot feed back.
      states.forEach(state => { state.pane.synced[axis] = value; });
      states.forEach(state => {
        if (state.current !== value) state.pane.viewport[axis] = value;
      });
    }

    snapshot() {
      return { mode: this.mode, active: this.active.index, positions: this.visiblePanes().map(pane => ({
        left: pane.viewport.scrollLeft, top: pane.viewport.scrollTop
      })) };
    }

    restorePositions(state) {
      if (!state || !Array.isArray(state.positions)) return;
      this.visiblePanes().forEach((pane, index) => {
        const saved = state.positions[index];
        if (!saved || typeof saved !== 'object') return;
        pane.viewport.scrollLeft = position(saved.left);
        pane.viewport.scrollTop = position(saved.top);
      });
      const active = this.mode !== 'none' && state.active === 1 ? this.panes[1] : this.panes[0];
      this.activateViewport(active.viewport);
      this.syncScroll(active.viewport, true);
      this.view.updateFrozenLabels();
    }

    setMode(mode, restore) {
      if (!Object.prototype.hasOwnProperty.call(MODES, mode) || !this.view.svg) return false;
      const view = this.view;
      view.finishGesture(false);
      view.finishTextEdit(true, false);
      // Resolve the wheel anchor before the source pane moves or disappears.
      view.flushWheelZoom();
      const previous = this.mode;
      const saved = { left: view.viewport.scrollLeft, top: view.viewport.scrollTop };
      if (mode !== 'none') this.createSecondary();
      if (mode === 'none') this.activateViewport(this.panes[0].viewport);
      this.mode = mode;
      this.container.classList.toggle('split-rows', mode === 'rows');
      this.container.classList.toggle('split-columns', mode === 'columns');
      const mirror = this.panes[1];
      if (mirror) mirror.element.hidden = mode === 'none';
      if (!restore) view.fitMode = false;
      if (mode === 'none' && previous !== 'none') {
        mirror.display.replaceChildren();
        mirror.overlay.replaceChildren();
        mirror.focusLayer = null;
        mirror.frozenLabels.replaceChildren();
        mirror.frozenLabelNodes = [];
        mirror.frozenLabelView = null;
      } else if (previous === 'none' && mode !== 'none') {
        this.refreshWave();
      }
      if (previous !== mode) this.panes.forEach(pane => { pane.zoomOffset = null; });
      view.setScale(view.scale, false);
      if (mode === 'none' || previous === 'none') {
        this.visiblePanes().forEach(pane => {
          pane.viewport.scrollLeft = saved.left;
          pane.viewport.scrollTop = saved.top;
        });
      }
      this.syncScroll(view.viewport, true);
      view.updateFrozenLabels();
      view.drawAnnotations();
      view.updateToolState();
      if (!this.embedded) this.close(false);
      this.updateControls();
      if (!restore && !this.embedded) view.viewport.focus({ preventScroll: true });
      view.log('presenter-split', { phase: 'layout', mode, active: this.active.index });
      return true;
    }

    toggleOptions() {
      if (this.embedded) {
        if (this.view.settingsOptions.hidden) this.view.openSettings();
        else this.view.showSettingsPage('main', true);
        const selected = this.options.querySelector('input:checked');
        if (selected) selected.focus({ preventScroll: true });
        return;
      }
      if (!this.options.hidden) return this.close(true);
      this.view.closeFocusOptions();
      this.view.closeShapeOptions();
      if (!this.view.copying) this.view.closeCopyOptions();
      this.options.hidden = false;
      this.button.setAttribute('aria-expanded', 'true');
      this.positionOptions();
      const selected = this.options.querySelector('input:checked');
      if (selected) selected.focus({ preventScroll: true });
      this.view.noteActivity();
    }

    close(focus) {
      if (this.embedded) return;
      this.options.hidden = true;
      this.button.setAttribute('aria-expanded', 'false');
      if (focus) this.button.focus({ preventScroll: true });
    }

    positionOptions() {
      if (this.embedded || this.options.hidden) return;
      const rect = this.button.getBoundingClientRect();
      this.view.positionPopover(this.options, rect.left, rect.bottom, false);
    }

    updateControls() {
      if (this.button) {
        this.button.disabled = !this.view.svg;
        this.button.classList.toggle('active', this.mode !== 'none');
        this.button.dataset.shortcutTitle = '分屏：' + MODES[this.mode];
        this.button.title = this.button.dataset.shortcutTitle;
      }
      this.options.querySelectorAll('input[name="presenter-split-mode"]').forEach(input => {
        input.checked = input.value === this.mode;
        input.disabled = !this.view.svg;
      });
    }

    destroy() {
      this.close(false);
      if (this.view.resizeObserver && this.panes[1]) this.view.resizeObserver.unobserve(this.panes[1].viewport);
    }
  }

  return { create: view => new SplitView(view) };
}));
