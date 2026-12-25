(function (root, factory) {
  'use strict';

  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.VisualWaveDromWaveGeometry = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ALIGNED_ATTRIBUTE = 'data-vwd-cycle-aligned';
  const ARCS_ALIGNED_ATTRIBUTE = 'data-vwd-cycle-arcs-aligned';
  const DATA_TRANSITION_RE = /^(?:vm(?:v|0|1|x|d|u|z)|(?:0|1|x|d|u|z)mv)(?:-|$)/;
  const DATA_STABLE_RE = /^vvv-/;
  const DATA_ENTRY_RE = /^[01xduzv]mv-(?:[2-9]-)?([2-9])$/;
  const TRANSITION_OFFSET_X = -6;
  const TRANSITION_TAIL_X = 14;
  const TRANSITION_TAIL_WIDTH = 6;
  let clipSequence = 0;

  function cleanNumber(value) {
    return Number(value.toFixed(6));
  }

  function getHref(element) {
    if (!element) return '';
    const href = element.getAttribute('href')
      || element.getAttributeNS('http://www.w3.org/1999/xlink', 'href')
      || element.getAttribute('xlink:href')
      || '';
    return String(href).replace(/^#/, '');
  }

  function appendTransform(element, transform) {
    const current = String(element.getAttribute('transform') || '').trim();
    element.setAttribute('transform', current ? current + ' ' + transform : transform);
  }

  function localTransform(element) {
    const list = element.transform.baseVal;
    if (!list.numberOfItems) return null;
    // Reading an origin must not invalidate layout by rewriting the transform list.
    let matrix = list.getItem(0).matrix;
    for (let i = 1; i < list.numberOfItems; i++) matrix = matrix.multiply(list.getItem(i).matrix);
    return matrix;
  }

  function createTailClip(svg) {
    let defs = svg.querySelector('defs');
    if (!defs) {
      defs = document.createElementNS(SVG_NS, 'defs');
      svg.insertBefore(defs, svg.firstChild);
    }
    const id = 'vwd-data-transition-tail-' + (++clipSequence);
    const clip = document.createElementNS(SVG_NS, 'clipPath');
    const rect = document.createElementNS(SVG_NS, 'rect');
    clip.setAttribute('id', id);
    clip.setAttribute('clipPathUnits', 'userSpaceOnUse');
    rect.setAttribute('x', String(TRANSITION_TAIL_X));
    rect.setAttribute('y', '-2');
    rect.setAttribute('width', String(TRANSITION_TAIL_WIDTH));
    rect.setAttribute('height', '24');
    clip.appendChild(rect);
    defs.appendChild(clip);
    return id;
  }

  function appendTransitionTail(draw, transition, nextUse, clipId) {
    if (!clipId) return false;
    // The next transition is itself shifted left and covers this interval.
    if (nextUse && DATA_TRANSITION_RE.test(getHref(nextUse))) return false;
    const last = !nextUse && DATA_ENTRY_RE.exec(getHref(transition));
    if (!nextUse && !last) return false;
    const patch = document.createElementNS(SVG_NS, 'g');
    const stable = (nextUse || transition).cloneNode(false);
    const transitionTransform = String(transition.getAttribute('transform') || '').trim();
    patch.setAttribute('class', 'vwd-data-transition-tail');
    patch.setAttribute('aria-hidden', 'true');
    patch.setAttribute('pointer-events', 'none');
    patch.setAttribute('clip-path', 'url(#' + clipId + ')');
    if (transitionTransform) patch.setAttribute('transform', transitionTransform);
    // A final transition-only cell has no following stable glyph to borrow.
    if (last) stable.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', '#vvv-' + last[1]);
    stable.setAttribute('transform', 'translate(' + TRANSITION_TAIL_X + ' 0)'
      + (last ? ' scale(' + TRANSITION_TAIL_WIDTH / 20 + ' 1)' : ''));
    patch.appendChild(stable);
    draw.insertBefore(patch, nextUse || transition.nextSibling);
    return true;
  }

  // A "|" masks the signal beneath it. Place the whole label in the
  // widest clear interval instead of splitting its digits across the gap.
  function labelArea(left, right, gaps) {
    let start = left + 5, end = right - 5;
    let best = start, width = 0;
    if (gaps) {
      for (const gap of gaps) {
        if (gap - 10 - start > width) {
          best = start;
          width = gap - 10 - start;
        }
        start = gap + 10;
      }
    }
    if (end - start > width) {
      best = start;
      width = end - start;
    }
    return { x: best + width / 2, width: Math.max(10, width) };
  }

  function dataLabelContent(value, resolveLabel) {
    if (Array.isArray(value)) {
      const from = value[0] === 'tspan' ? 1 : 0;
      return value.slice(from).map(item => dataLabelContent(item, resolveLabel)).join('');
    }
    if (value == null || typeof value === 'object') return '';
    return resolveLabel && typeof value === 'string' && value.includes('{') ? resolveLabel(value) : String(value);
  }

  // WaveDrom consumes labels in order but only emits one per stable run.
  // Reuse those nodes unless the clipped prefix also lost a data cell.
  function restoreShortLabels(draw, labels, count, source) {
    const data = Array.isArray(source) ? source : String(source).trim().split(/\s+/);
    const skip = draw.__vwdDataOffset;
    const visible = Math.min(count, Math.max(0, data.length - skip));
    while (labels.length > visible) labels.pop().remove();
    for (let index = skip ? 0 : labels.length; index < visible; index++) {
      let text = labels[index];
      if (!text) {
        text = draw.ownerDocument.createElementNS(SVG_NS, 'text');
        text.setAttribute('y', '15');
        text.setAttribute('text-anchor', 'middle');
        text.setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:space', 'preserve');
        draw.appendChild(text);
        labels.push(text);
      }
      const value = dataLabelContent(data[index + skip]);
      if (text.textContent !== value) text.textContent = value;
    }
  }

  function glyphPathAt(d, x) {
    // The 0-to-Z and X-to-Z glyphs switch from relative lines to an
    // absolute cubic. Only the latter's coordinates need the X offset.
    let prefix = '';
    if (d[0] === 'm') {
      const cubic = d.indexOf('C');
      prefix = 'M' + x + ',0';
      if (cubic < 0) return prefix + d;
      prefix += d.slice(0, cubic);
      d = d.slice(cubic);
    }
    return prefix + d.replace(/([\d.]+),/g, (_, dx) => (x + Number(dx)) + ',');
  }

  function repeatedGlyphPaths(svg, first, second, count) {
    // Keep only the last length per glyph pair. Paths come from the active
    // skin; unknown geometry must fall back to the individual use elements.
    const cache = svg.__vwdGlyphPaths ||= new Map();
    const last = cache.get(first);
    if (last?.count === count) return last.group.cloneNode(true);
    const group = document.createElementNS(SVG_NS, 'g');
    const pair = first === second ? [first] : [first, second];
    for (const [offset, ref] of pair.entries()) {
      const glyph = (svg.__vwdPreviewSkin || svg).getElementById(ref);
      if (!glyph?.children.length || glyph.hasAttribute('transform')) return null;
      for (const part of glyph.children) {
        const d = part.getAttribute('d');
        if (part.localName !== 'path' || part.id || part.hasAttribute('transform')
            || !/^[Mm]\d+,\d+( \d+,-?\d+)*( z)?$/.test(d)) return null;
        const path = part.cloneNode(false);
        let run = '';
        for (let i = offset; i < 2 * count; i += pair.length) {
          run += glyphPathAt(d, 20 * i);
        }
        path.setAttribute('d', run);
        group.appendChild(path);
      }
    }
    cache.set(first, { group, count });
    return group.cloneNode(true);
  }

  // Even a short run of alternating levels creates hundreds of shadow
  // paths for unknowns. Keep the original subpaths, grouped by stroke.
  function batchLogicBand(draw, uses, hrefs) {
    const svg = draw.ownerSVGElement;
    const skinName = svg.__vwdRowRenderState.source?.config?.skin;
    if ((skinName && skinName !== 'default') || draw.__vwdClipX
        || draw.childElementCount !== uses.length
        || !hrefs.every(ref => /^(000|111|xxx|zzz|[01xz]m[01xz]|[pn]clk)$/.test(ref))) return false;
    const skin = svg.__vwdPreviewSkin || svg;
    const glyphs = svg.__vwdLogicGlyphs ||= new Map();
    const strokes = new Map();
    for (let i = 0; i < uses.length; i++) {
      const x = 20 * i;
      if (uses[i].getAttribute('transform') !== (i ? 'translate(' + x + ')' : null)) return false;
      const ref = hrefs[i];
      let parts = glyphs.get(ref);
      if (!parts) {
        const glyph = skin.getElementById(ref);
        if (!glyph?.children.length || glyph.hasAttribute('transform')) return false;
        parts = [];
        for (const part of glyph.children) {
          const d = part.getAttribute('d'), style = part.getAttribute('class');
          if (part.localName !== 'path' || part.id || part.hasAttribute('transform')
              || (style !== 's1' && style !== 's2')
              || !/^(?:M[\d., ]+|m[-\d., c]+)(?:C [\d., ]+)?$/.test(d)) return false;
          parts.push({ part, style, d });
        }
        glyphs.set(ref, parts);
      }
      for (const { part, style, d } of parts) {
        if (!strokes.has(style)) strokes.set(style, { path: part.cloneNode(false), d: '' });
        strokes.get(style).d += glyphPathAt(d, x);
      }
    }
    const band = document.createElementNS(SVG_NS, 'g');
    for (const { path, d } of strokes.values()) {
      path.setAttribute('d', d);
      band.appendChild(path);
    }
    draw.replaceChildren(band);
    return true;
  }

  function batchGlyphRuns(draw, uses, hrefs) {
    const svg = draw.ownerSVGElement;
    // Only combine pairs on the regular 20-unit grid. Keep individually
    // transformed endpoints, gaps, text and hit targets intact.
    if (uses.length < 12 || batchLogicBand(draw, uses, hrefs)) return;
    for (let i = 0; i + 1 < uses.length; i++) {
      const first = hrefs[i];
      const match = /^vmv-([2-9])-\1$/.exec(first);
      // Explicit repeats have a transition glyph, unlike a run of dots.
      // Keep that glyph (including the small notch on 0m0 and 1m1).
      const repeat = /^([01xz])m\1$/.exec(first);
      const second = repeat ? repeat[1].repeat(3) : match ? 'vvv-' + match[1] : first === 'pclk' ? 'nclk' : first === 'nclk' ? 'pclk'
        : /^(000|111|xxx|zzz|vvv-[2-9])$/.test(first) ? first : null;
      if (!second || hrefs[i + 1] !== second || (match && !i)) continue;
      const shift = match ? TRANSITION_OFFSET_X : 0;
      const suffix = shift ? ' translate(' + shift + ' 0)' : '';
      const regular = j => uses[j].getAttribute('transform') === (j ? 'translate(' + (20 * j) + ')' + suffix : null);
      let end = i;
      while (end + 1 < uses.length && hrefs[end] === first && hrefs[end + 1] === second
          && regular(end) && regular(end + 1)) end += 2;
      // A flat bus glyph alone contains a fill plus two rails. Even four
      // adjacent copies cost more to instantiate than the three joined paths.
      if (end - i >= (match ? 24 : DATA_STABLE_RE.test(first) ? 4 : 12)) {
        const band = repeatedGlyphPaths(svg, first, second, (end - i) / 2);
        if (band) {
          band.setAttribute('transform', 'translate(' + (20 * i + shift) + ' 0)');
          draw.insertBefore(band, uses[i]);
          for (let j = i; j < end; ++j) uses[j].remove();
        }
      }
      if (end > i) i = end - 1;
    }
  }

  function busFillPath(left, right, previousLevel, nextLevel) {
    const x1 = left ? left + 3 : 0;
    let path = 'M' + (previousLevel === '1' ? left - 3 : x1) + ' 0H';
    if (nextLevel === '1') path += (right + 3) + 'l-6 20';
    else if (nextLevel === '0') path += (right - 3) + 'l6 20';
    else if (nextLevel === 'v') path += (right - 3) + 'l3 10 -3 10';
    else path += right + 'V20';
    path += 'H' + (previousLevel === '0' ? left - 3 : x1);
    return path + (previousLevel === 'v' ? 'l-3 -10Z' : 'Z');
  }

  // In a dense bus, instantiating every SVG use (including its shadow tree
  // and clipped transition tail) dominates layout. Combine the default
  // skin's fills by colour and draw the two rails through each crossing.
  function batchDataBand(draw, uses, hrefs, signal) {
    const svg = draw.ownerSVGElement;
    const state = svg?.__vwdRowRenderState;
    if (!state || uses.length < 12 || draw.__vwdClipX
        || draw.__vwdPeriod !== 1 || !/^(?:vvv-[2-9]|000|111)$/.test(hrefs[0])) return false;
    if (hrefs[0][0] !== 'v' && !hrefs.some(ref => DATA_STABLE_RE.test(ref))) return false;
    // A chart with multiline data owns its skin. Compact the other lanes
    // using those definitions, but keep stretched strokes on their own row.
    if (!svg.__vwdPreviewSkin) {
      const skinName = state.source?.config?.skin;
      if (skinName && skinName !== 'default') return false;
      if (Number(draw.getAttribute('data-vwd-data-height')) > 20 || dataRowExtraHeight(signal)) return false;
    }
    const skin = svg.__vwdPreviewSkin || svg;
    const fills = new Map();
    let left = 0, glyph = hrefs[0], previousLevel = '';
    let top = glyph === '000' ? '' : 'M0 0';
    let bottom = glyph === '111' ? '' : 'M0 20';
    for (let i = 0; i <= uses.length; i++) {
      const last = i === uses.length;
      const next = hrefs[i + 1];
      const level = glyph[0], nextLevel = next?.[0];
      if (!last) {
        if (uses[i].getAttribute('transform') !== (i ? 'translate(' + (20 * i) + ')' : null)) return false;
        if (hrefs[i] === glyph) continue;
        if (!/^(?:vvv-[2-9]|000|111)$/.test(next)) return false;
        if (level !== 'v' && nextLevel !== 'v') return false;
        const crossing = level + 'm' + nextLevel
          + (level === 'v' ? '-' + glyph[4] : '') + (nextLevel === 'v' ? '-' + next[4] : '');
        if (hrefs[i] !== crossing) return false;
      }
      const right = i * 20;
      // Between buses a single binary level continues one rail. The
      // opposite rail ends at that level and restarts at the next bus.
      if (level !== 'v') {
        if (level === '1') {
          top += 'H' + (last ? right : right + 3);
          if (!last) bottom += 'M' + (right - 3) + ' 0l6 20';
        } else {
          bottom += 'H' + (last ? right : right + 3);
          if (!last) top += 'M' + (right - 3) + ' 20l6 -20';
        }
      } else {
        const fill = busFillPath(left, right, previousLevel, nextLevel);
        fills.set(glyph, (fills.get(glyph) || '') + fill);
        const end = 'H' + (last ? right : right - 3);
        top += end;
        bottom += end;
        if (nextLevel === '1') bottom += 'l6 -20';
        else if (nextLevel === '0') top += 'l6 20';
        else if (nextLevel === 'v') [top, bottom] = [bottom + 'l6 -20', top + 'l6 20'];
      }
      if (last) break;
      left = right;
      previousLevel = level;
      glyph = next;
    }
    const band = document.createElementNS(SVG_NS, 'g');
    for (const [ref, d] of fills) {
      const fill = skin.getElementById(ref)?.firstElementChild?.cloneNode(false);
      if (fill?.localName !== 'path') return false;
      fill.setAttribute('d', d);
      band.appendChild(fill);
    }
    const rails = skin.getElementById(glyph)?.lastElementChild?.cloneNode(false);
    if (rails?.localName !== 'path') return false;
    rails.setAttribute('d', top + bottom);
    band.appendChild(rails);
    draw.insertBefore(band, uses[0]);
    for (const use of uses) use.remove();
    return true;
  }

  function alignLane(draw, getClipId, gapGroup, signal, xmin, hscale) {
    if (!draw || draw.getAttribute(ALIGNED_ATTRIBUTE) === '1') return { transitions: 0, labels: 0 };

    draw.__vwdPeriod = Number(signal?.period) || 1;
    draw.__vwdClipX = Math.max(0, Math.ceil(2 * (Number(signal?.phase) || 0) + (xmin || 0))) * 20;
    const uses = Array.from(draw.children).filter(function (node) {
      return node.namespaceURI === SVG_NS && node.localName === 'use';
    });
    const hrefs = uses.map(getHref);
    // Slicing replaces a leading "|" with the preceding state. Restore
    // just its mask at WaveDrom's first cycle centre before fitting labels.
    if (signal?._vwdLeadingGap && gapGroup && uses.length) {
      const scale = Math.min(100, Math.max(1, Math.round(Number(hscale)) || 1));
      const x = 20 * (draw.__vwdPeriod * scale - 2 * (Number(signal.phase) || 0) - xmin);
      const marker = document.createElementNS(SVG_NS, 'use');
      marker.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', '#gap');
      marker.setAttribute('transform', 'translate(' + x + ')');
      gapGroup.prepend(marker);
    }
    const batched = batchDataBand(draw, uses, hrefs, signal);
    // The crossing moves left by 6 units. The preceding flat data block
    // must end there too, otherwise its fill and rails protrude into the X.
    function beforeCrossing(index) {
      return DATA_STABLE_RE.test(hrefs[index]) && DATA_TRANSITION_RE.test(hrefs[index + 1]);
    }
    // Each data run is made of 20-unit stable glyphs plus its leading
    // transition. Use the rendered run, including phase and fractional periods.
    const areas = [];
    const forFocus = draw.ownerSVGElement?.hasAttribute('data-vwd-focusable');
    const gaps = gapGroup?.children;
    const origin = gaps?.length ? localTransform(draw)?.e || 0 : 0;
    let runStart = -1, gapIndex = 0, hasShortCell = false;
    function endRun(end) {
      if (runStart < 0) return;
      if (end === runStart + 1) hasShortCell = true;
      const left = runStart * 20, right = end * 20;
      let positions;
      while (gapIndex < gaps?.length) {
        const x = localTransform(gaps[gapIndex]).e - origin;
        if (x >= right) break;
        if (x > left) (positions ||= []).push(x);
        gapIndex++;
      }
      const area = labelArea(left, right, positions);
      // A cloned presentation can later be cropped across this cell.
      // Retain only its own gap positions; other rows never affect it.
      if (forFocus) area.cell = [left, right, ...(positions || [])].join(' ');
      areas.push(area);
      runStart = -1;
    }
    let transitions = 0;
    uses.forEach(function (use, index) {
      let href = hrefs[index];
      if (!index && draw.__vwdClipX) {
        const entry = DATA_ENTRY_RE.exec(href);
        if (entry) {
          href = hrefs[index] = 'vvv-' + entry[1];
          use.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', '#' + href);
        }
      }
      if (DATA_STABLE_RE.test(href)) {
        if (runStart < 0) runStart = index;
        if (!batched && beforeCrossing(index)) {
          // At the very left edge there is no preceding block to overlap.
          appendTransform(use, index ? 'translate(' + TRANSITION_OFFSET_X + ' 0)' : 'scale(' + TRANSITION_TAIL_X / 20 + ' 1)');
        }
        return;
      }
      endRun(index);
      if (!DATA_TRANSITION_RE.test(href)) return;
      // A half-cycle cell can consist solely of its incoming transition.
      if (DATA_ENTRY_RE.test(href)) runStart = index;
      transitions += 1;
      if (batched) return;
      // A shifted flat block already starts at the end of this crossing.
      if (!beforeCrossing(index + 1)) appendTransitionTail(draw, use, uses[index + 1], getClipId());
      appendTransform(use, 'translate(' + TRANSITION_OFFSET_X + ' 0)');
    });

    endRun(uses.length);
    const labels = Array.from(draw.children).filter(function (node) {
      return node.namespaceURI === SVG_NS && node.localName === 'text';
    });
    draw.__vwdDataOffset = 0;
    if (draw.__vwdClipX && areas.length && typeof signal?.wave === 'string') {
      const count = (signal.wave.match(/[=2-9]/g) || []).length;
      draw.__vwdDataOffset = Math.max(0, count - areas.length);
    }
    if (signal?.data != null && (hasShortCell || (draw.__vwdDataOffset && draw.__vwdPeriod < 1))) {
      restoreShortLabels(draw, labels, areas.length, signal.data);
    }
    labels.forEach(function (label, index) {
      const area = areas[index];
      if (!area) return;
      label.setAttribute('x', String(area.x));
      label.__vwdDataWidth = area.width;
      if (area.cell) label.setAttribute('data-vwd-cell', area.cell);
    });

    if (!batched && draw.ownerSVGElement?.__vwdRowRenderState
        && !hasShortCell && !(signal?._vwdDataLineCount > 1)
        && !labels.some(label => /\r|\n/.test(label.textContent))) {
      batchGlyphRuns(draw, uses, hrefs);
    }
    draw.setAttribute(ALIGNED_ATTRIBUTE, '1');
    return { transitions: transitions, labels: labels.length };
  }

  function alignWaveArcs(svg) {
    let count = 0;
    Array.from(svg.querySelectorAll('[id^="wavearcs_"]')).forEach(function (group) {
      const parent = group.parentNode;
      const gapsId = group.id.replace(/^wavearcs_/, 'wavegaps_');
      const gaps = Array.from(parent.children).find(function (child) { return child.id === gapsId; });
      // Keep paths and their editable label groups together, above the gap masks.
      if (gaps && (group.compareDocumentPosition(gaps) & Node.DOCUMENT_POSITION_FOLLOWING)) {
        parent.insertBefore(group, gaps.nextSibling);
      }
      if (group.getAttribute(ARCS_ALIGNED_ATTRIBUTE) === '1') return;
      appendTransform(group, 'translate(' + TRANSITION_OFFSET_X + ' 0)');
      group.setAttribute(ARCS_ALIGNED_ATTRIBUTE, '1');
      count += 1;
    });
    return count;
  }

  function collectEdgeLabels(svg, source) {
    const labels = new Set();
    if (!source || !Array.isArray(source.edge)) return labels;
    svg.querySelectorAll('[id^="wavearcs_"]').forEach(function (group) {
      const paths = new Map();
      Array.from(group.children).forEach(function (child) {
        if (child.localName !== 'path' || !child.id.startsWith('gmark_')) return;
        if (!paths.has(child.id)) paths.set(child.id, []);
        paths.get(child.id).push(child);
      });
      source.edge.forEach(function (edge) {
        if (typeof edge !== 'string') return;
        const text = edge.trim();
        const token = text.split(/\s+/, 1)[0];
        const matches = paths.get('gmark_' + token[0] + '_' + token.slice(-1));
        const path = matches && matches.shift();
        if (!path || !text.slice(token.length).trim()) return;
        // Only labeled edges own the following group; trailing groups are node names.
        const label = path.nextElementSibling;
        if (!label || label.localName !== 'g') return;
        labels.add(label);
      });
    });
    return labels;
  }

  function fitEdgeLabelBackgrounds(labels) {
    const backgrounds = [];
    labels.forEach(function (label) {
      const labelText = label.querySelector('text');
      let bounds = null;
      try {
        const box = labelText && labelText.getBBox();
        if (box && box.width > 0 && box.height > 0
          && [box.x, box.y, box.width, box.height].every(Number.isFinite)) bounds = box;
      } catch (_) { /* Retain the renderer's dimensions when text cannot be measured. */ }
      Array.from(label.children).forEach(function (child) {
        if (child.localName === 'rect') backgrounds.push({ rect: child, bounds: bounds });
      });
    });
    // Batch measurements before changing SVG geometry to avoid repeated layout work.
    backgrounds.forEach(function (item) {
      item.rect.style.fill = '#fff';
      if (!item.bounds) return;
      ['x', 'y', 'width', 'height'].forEach(function (name) {
        item.rect.setAttribute(name, String(item.bounds[name]));
      });
    });
  }

  function readPathGeometry(path) {
    const tokens = String(path.getAttribute('d') || '').match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][-+]?\d+)?/g) || [];
    const sizes = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7 };
    const output = [], yIndices = [];
    let simple = true;
    let command = '', x = 0, y = 0, startX = 0, startY = 0, index = 0;
    while (index < tokens.length) {
      if (/^[a-zA-Z]$/.test(tokens[index])) command = tokens[index++];
      const upper = command.toUpperCase();
      if (output.length ? upper !== 'L' && upper !== 'C' : upper !== 'M') simple = false;
      if (upper === 'Z') {
        output.push('Z'); x = startX; y = startY; command = ''; continue;
      }
      const size = sizes[upper];
      if (!size || index + size > tokens.length) return;
      const values = tokens.slice(index, index + size).map(Number);
      if (!values.every(Number.isFinite)) return;
      index += size;
      const relative = command !== upper;
      const baseX = relative ? x : 0, baseY = relative ? y : 0;
      if (upper === 'H') {
        x = baseX + values[0]; output.push('H', cleanNumber(x));
      } else if (upper === 'V') {
        y = baseY + values[0];
        yIndices.push(output.length + 1);
        output.push('V', y);
      } else {
        const first = upper === 'A' ? 5 : 0;
        for (let part = first; part < size; part += 2) {
          const px = baseX + values[part], py = baseY + values[part + 1];
          yIndices.push(output.length + part + 2);
          values[part] = cleanNumber(px); values[part + 1] = py;
          if (part === size - 2) { x = px; y = py; }
        }
        output.push(upper, ...values);
        if (upper === 'M') { startX = x; startY = y; command = relative ? 'l' : 'L'; }
      }
    }
    // WaveDrom uses one open subpath of lines and cubic curves. Its
    // endpoints are explicit; brackets also have monotone control points.
    simple = simple && yIndices.length > 1;
    return {
      simple, from: startY, to: y,
      monotone: simple && yIndices.every((i, n) => !n || output[i] >= output[yIndices[n - 1]]),
      remap(mapY) {
        for (const i of yIndices) output[i] = cleanNumber(mapY(output[i]));
        path.setAttribute('d', output.join(' '));
      }
    };
  }

  // Only explicit line breaks change a signal's height. Long labels fit
  // horizontally after layout, even when a window clips their data cell.
  function labelLines(value) {
    return typeof value === 'string' && /[\r\n]/.test(value) ? value.split(/\r\n?|\n/).length : 1;
  }

  function fitDataLabels(texts, edgeLabels) {
    const transforms = [];
    for (const text of texts) {
      const width = text.__vwdDataWidth;
      if (!width || !text.textContent) continue;
      // Offscreen anchor rows already have real labels but display:none
      // prevents reliable font measurement, especially in Firefox.
      if (text.parentNode.hasAttribute('data-vwd-culled')) {
        text.parentNode.__vwdFitOnReveal = true;
        continue;
      }
      const x = Number(text.getAttribute('x'));
      let box;
      try { box = text.getBBox(); } catch (_) { continue; }
      if (!box || !(box.width > 0)) continue;
      const extent = 2 * Math.max(x - box.x, box.x + box.width - x);
      const height = Number(text.parentNode.getAttribute('data-vwd-data-height')) || 20;
      // Font ascent and descent can exceed the nominal band (notably in Firefox).
      const overflowY = box.y < 0 || box.y + box.height > height;
      if (extent <= width && !overflowY) continue;
      const sx = Math.min(1, width / extent);
      const sy = overflowY ? Math.min(1, (height - 2) / box.height) : 1;
      const dy = overflowY ? height / 2 - (box.y + box.height / 2) * sy : 0;
      transforms.push([text, 'matrix(' + [sx, 0, 0, sy, x * (1 - sx), dy].join(' ') + ')']);
    }
    // Measure edge labels before the first text transform invalidates layout.
    if (edgeLabels) fitEdgeLabelBackgrounds(edgeLabels);
    for (const [text, transform] of transforms) text.setAttribute('transform', transform);
  }

  function restoreLabelBreaks(text, value) {
    const styled = Array.isArray(value);
    const raw = styled ? dataLabelContent(value) : value;
    if (typeof raw !== 'string' || !/[\r\n]/.test(raw)) return;
    const original = raw.replace(/\r\n?/g, '\n');
    if (text.textContent === original) return;
    if (!styled) {
      text.textContent = original;
      return;
    }
    // WaveDrom can trim newlines at tspan boundaries. Put the breaks back
    // without replacing its styled elements or interpreting the label as markup.
    if (text.textContent.replace(/\n/g, '') !== original.replace(/\n/g, '')) return;
    const walker = text.ownerDocument.createTreeWalker(text, NodeFilter.SHOW_TEXT);
    let start = 0, node;
    while ((node = walker.nextNode())) {
      const length = node.data.replace(/\n/g, '').length;
      let end = start;
      for (let n = 0; n < length && end < original.length; end++) {
        if (original[end] !== '\n') n++;
      }
      node.data = original.slice(start, end);
      start = end;
    }
    if (start < original.length) text.append(original.slice(start));
  }

  function splitTextLines(node) {
    if (node.nodeType === 3) {
      return node.textContent.split(/\r\n?|\n/).map(part => node.ownerDocument.createTextNode(part));
    }
    const lines = [node.cloneNode(false)];
    Array.from(node.childNodes).forEach(function (child) {
      splitTextLines(child).forEach(function (part, index) {
        if (index) lines.push(node.cloneNode(false));
        lines[lines.length - 1].appendChild(part);
      });
    });
    return lines;
  }

  function layoutRowDraw(draw, texts, height) {
    const added = height - 20;
    Array.from(draw.children).forEach(function (child) {
      if (child.localName !== 'text') {
        child.setAttribute('transform', 'scale(1 ' + height / 20 + ') ' + (child.getAttribute('transform') || ''));
      }
    });
    texts.forEach(function (text) {
      if (!/[\r\n]/.test(text.textContent)) {
        text.setAttribute('y', String(15 + added / 2));
        return;
      }
      const lines = splitTextLines(text);
      const x = text.getAttribute('x');
      const baseline = 15 + added / 2 - (lines.length - 1) * 7;
      text.setAttribute('y', String(baseline));
      if (lines.length === 1) return;
      text.replaceChildren();
      lines.forEach(function (line, lineIndex) {
        if (lineIndex) text.appendChild(document.createTextNode('\n'));
        const span = document.createElementNS(SVG_NS, 'tspan');
        span.setAttribute('x', x);
        span.setAttribute('y', String(baseline + lineIndex * 14));
        span.append(...Array.from(line.childNodes));
        text.appendChild(span);
      });
    });
  }

  function leftClipHalfCycles(source) {
    // Match WaveDrom's floor/ceil bounds on both initial and deferred rows.
    const bounds = source?.config?.hbounds;
    if (!Array.isArray(bounds) || bounds.length !== 2) return 0;
    const start = Math.floor(Number(bounds[0]));
    return Number.isFinite(start) && start < Math.ceil(Number(bounds[1])) ? start * 2 : 0;
  }

  function alignRow(draw, signal, pendingLabels) {
    const svg = draw.ownerSVGElement;
    const source = svg.__vwdRowRenderState?.source;
    draw.removeAttribute(ALIGNED_ATTRIBUTE);
    alignLane(draw, function () {
      return svg.__vwdRowTailClip || (svg.__vwdRowTailClip = createTailClip(svg));
    }, svg.querySelector('#' + draw.id.replace('wavelane_draw_', 'wavegap_')),
      signal, leftClipHalfCycles(source), source?.config?.hscale);
    const texts = Array.from(draw.children).filter(function (child) { return child.localName === 'text'; });
    texts.forEach(function (text, index) {
      const value = Array.isArray(signal.data) && signal.data[index + draw.__vwdDataOffset];
      restoreLabelBreaks(text, value);
    });
    const height = Math.max(20, Number(draw.getAttribute('data-vwd-data-height')) || 20);
    if (height > 20) layoutRowDraw(draw, texts, height);
    if (pendingLabels) {
      for (const text of texts) pendingLabels.push(text);
    } else fitDataLabels(texts);
  }

  // Slicing replaces an initial "|" with its underlying state. A masked
  // first cell has different label geometry even when the strings match.
  function rowTemplateKey(signal) {
    return signal?._vwdLeadingGap ? '!' + signal.wave : signal?.wave;
  }

  // Rows in one horizontal window share a skin and scale.
  function canTemplateRow(signal, labelLimit = 160) {
    const { wave } = signal;
    const data = signal.data ?? [];
    return Number(signal.period ?? 1) === 1 && Number(signal.phase ?? 0) === 0
      && !(signal._vwdDataLineCount > 1)
      && typeof wave === 'string' && wave.length > 0 && wave.length <= 320 && /^[01xzpPnN.=2-9|]+$/.test(wave)
      && Array.isArray(data) && data.length <= labelLimit && data.length === (wave.match(/[=2-9]/g) || []).length
      // Short plain bus tokens share the same text structure as numbers.
      // Keep markup, parameter expressions and multiline labels on the full renderer.
      && data.every(v => typeof v === 'string' && v.length <= 32 && /^[A-Za-z0-9._:+-]+$/.test(v));
  }

  // Horizontal motion revisits different phases of a short periodic bus.
  // Bound both the shape count and the number of cached columns per SVG.
  function canCacheShape(templates, wave) {
    return templates.size < (wave.length <= 64 ? 36 : 12);
  }

  // Scrolling a dense bus often changes only the text. Both the
  // renderer's plain tspan and a restored template's text node are safe here.
  function updatePlainLabels(row, labels) {
    const { previousSignal, signal, draw } = row;
    if (rowTemplateKey(previousSignal) !== rowTemplateKey(signal) || !signal.data?.length
        || !canTemplateRow(previousSignal) || draw.__vwdDataOffset) return false;
    const texts = draw.querySelectorAll('text');
    if (texts.length !== signal.data.length) return false;
    const values = [];
    for (const text of texts) {
      if (!text.__vwdDataWidth || text.childNodes.length !== 1 || text.hasAttribute('data-parameter-hint')) return false;
      let value = text.firstChild;
      if (value.localName === 'tspan' && !value.hasAttributes() && value.childNodes.length === 1) value = value.firstChild;
      if (value.nodeType !== Node.TEXT_NODE || value.data !== previousSignal.data[values.length]) return false;
      values.push(value);
    }
    row.texts = texts;
    values.forEach((value, i) => {
      if (value.data === signal.data[i]) return;
      value.data = signal.data[i];
      texts[i].removeAttribute('transform');
      labels.push(texts[i]);
    });
    return true;
  }

  function restoreRowTemplate(row, labels) {
    const { draw, signal } = row;
    const state = draw.ownerSVGElement.__vwdRowRenderState;
    if (!state || state.source.config?.hbounds || Number(draw.getAttribute('data-vwd-data-height')) > 20
        || !canTemplateRow(signal, state.labelLimit)) return false;
    if (updatePlainLabels(row, labels)) return true;
    const { wave, data = [] } = signal;
    const templates = state.rowTemplates ||= new Map();
    const template = templates.get(rowTemplateKey(signal));
    const needsGap = signal._vwdLeadingGap || wave.includes('|');
    // Editing an already drawn row can reuse a gap-free template over a
    // previous "|". Its mask lives outside the drawing we replace below.
    const replaceGap = needsGap || (template && state.loaded.has(row.index));
    const gap = replaceGap && draw.ownerSVGElement.getElementById(draw.id.replace('wavelane_draw_', 'wavegap_'));
    if (needsGap && !gap) return false;
    if (!template) {
      if (canCacheShape(templates, wave)) {
        row.templates = templates;
        row.gap = gap;
      }
      return false;
    }
    const copy = template.draw.cloneNode(true);
    const fontsReady = document.fonts?.status === 'loaded';
    row.texts = copy.querySelectorAll('text');
    row.texts.forEach((text, i) => {
      text.__vwdDataWidth = template.widths[i];
      const value = text.firstChild;
      if (template.fitted && fontsReady && value.data === data[i]) return;
      value.data = data[i];
      text.removeAttribute('transform');
      labels.push(text);
    });
    draw.replaceChildren(copy);
    if (needsGap) gap.replaceChildren(...Array.from(template.gap.cloneNode(true).childNodes));
    else if (gap?.firstChild) gap.replaceChildren();
    return true;
  }

  function rememberRowTemplate({ draw, signal, templates, gap }, fitted) {
    if (!templates || !canCacheShape(templates, signal.wave)) return;
    const key = rowTemplateKey(signal);
    if (templates.has(key)) return;
    const texts = Array.from(draw.querySelectorAll('text'));
    if (texts.length !== (signal.data?.length || 0) || texts.some((text, i) =>
      !text.__vwdDataWidth || text.childNodes.length !== 1 || text.firstChild.localName !== 'tspan'
      || text.firstChild.hasAttributes() || text.firstChild.childNodes.length !== 1
      || text.firstChild.firstChild.data !== signal.data[i])) return;
    // Plain labels need no nested tspan. Keep each text element
    // addressable for measurement, parameter decoration and inline edits.
    const fragment = document.createDocumentFragment();
    for (const child of draw.childNodes) {
      if (child.localName === 'text') {
        const label = child.cloneNode(false);
        label.textContent = child.textContent;
        fragment.appendChild(label);
      } else fragment.appendChild(child.cloneNode(true));
    }
    templates.set(key, { draw: fragment, gap: gap && gap.cloneNode(true), fitted,
      widths: texts.map(text => text.__vwdDataWidth) });
  }

  function cacheVisibleRow(draw, signal) {
    if (draw.__vwdFitOnReveal) return;
    const svg = draw.ownerSVGElement;
    const needsGap = signal._vwdLeadingGap || signal.wave.includes('|');
    const gap = needsGap && svg.getElementById(draw.id.replace('wavelane_draw_', 'wavegap_'));
    if (needsGap && !gap) return;
    const templates = svg.__vwdRowRenderState.rowTemplates ||= new Map();
    rememberRowTemplate({ draw, signal, templates, gap }, false);
  }

  function alignRows(rows, labels = [], initialLayout = false, edgeLabels) {
    // Measuring one row after each DOM insertion forces a layout of every
    // visible SVG use. Finish all geometry writes before the first getBBox.
    for (const row of rows) alignRow(row.draw, row.signal, labels);
    if (!initialLayout) fitDataLabels(labels, edgeLabels);
    for (const row of rows) rememberRowTemplate(row, !initialLayout);
  }

  function dataRowExtraHeight(signal, texts, resolveLabel) {
    let count = Math.max(1, Number(signal && signal._vwdDataLineCount) || 1);
    if (texts && texts.length) {
      for (const text of texts) count = Math.max(count, labelLines(text.textContent));
    } else if (signal && signal.data && typeof signal.wave === 'string') {
      // Virtualized rows have no SVG yet. Reserve the same height before
      // scrolling them into view, and when computing moved edge offsets.
      const data = Array.isArray(signal.data) ? signal.data : String(signal.data).trim().split(/\s+/);
      const wave = signal.wave;
      let index = 0;
      for (let col = 0; col < wave.length && index < data.length; col++) {
        if (!/[=2-9]/.test(wave[col])) continue;
        count = Math.max(count, labelLines(dataLabelContent(data[index++], resolveLabel)));
      }
    }
    return (count - 1) * 14;
  }

  function signalRows(source) {
    const signals = [];
    function collect(list) {
      (Array.isArray(list) ? list : []).forEach(function (signal) {
        if (Array.isArray(signal)) collect(signal);
        else if (signal && typeof signal === 'object') {
          const children = Array.isArray(signal.children);
          if (!children || ['name', 'wave', 'node', 'data'].some(function (key) {
            return Object.prototype.hasOwnProperty.call(signal, key);
          })) signals.push(signal);
          if (children) collect(signal.children);
        }
      });
    }
    collect(source && source.signal);
    return signals;
  }

  function rowHeightMapper(rows) {
    // Retain the vertical offsets, not the initial window's label nodes.
    const bands = rows.map(({ top, offset, added }) => ({ top, offset, added }));
    return function (y) {
      let low = 0, high = bands.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (bands[middle].top <= y) low = middle + 1;
        else high = middle;
      }
      const row = bands[low - 1];
      if (!row) return y;
      return y + row.offset + Math.min(20, y - row.top) * row.added / 20;
    };
  }

  function moveOrigin(group, mapper) {
    const matrix = localTransform(group);
    appendTransform(group, 'translate(0 ' + (mapper(matrix.f) - matrix.f) + ')');
  }

  function layoutMultilineArcs(svg, edgeLabels, mapY) {
    const endpoints = new Map();
    svg.querySelectorAll('[id^="wavearcs_"] > path').forEach(function (path) {
      const geometry = readPathGeometry(path);
      endpoints.set(path, geometry?.simple ? geometry : {
        from: path.getPointAtLength(0).y, to: path.getPointAtLength(path.getTotalLength()).y,
        remap: geometry?.remap
      });
    });
    svg.querySelectorAll('[id^="wavearcs_"]').forEach(function (arcs) {
      const movedLabels = new Set();
      Array.from(arcs.children).forEach(function (child) {
        if (child.localName === 'path') {
          const { from, to, remap } = endpoints.get(child);
          const mappedFrom = mapY(from), mappedTo = mapY(to);
          // An edge spans rows, but does not stretch independently at every intermediate row.
          const edgeY = Math.abs(to - from) < 0.000001
            ? function (y) { return y + mappedFrom - from; }
            : function (y) { return mappedFrom + (y - from) * (mappedTo - mappedFrom) / (to - from); };
          remap?.(edgeY);
          const label = child.nextElementSibling;
          if (edgeLabels.has(label)) { moveOrigin(label, edgeY); movedLabels.add(label); }
        } else if (child.localName === 'g' && child.hasAttribute('transform') && !movedLabels.has(child)) {
          moveOrigin(child, mapY);
        }
      });
    });
  }

  function refreshWaveArcs(svg, source, rendered) {
    const current = svg.querySelector('[id^="wavearcs_"]');
    const next = rendered.querySelector('[id^="wavearcs_"]');
    if (!current || !next) throw new Error('Missing WaveDrom edge group');
    // Keep the aligned parent above the gap masks; replace only its content.
    current.replaceChildren(...Array.from(next.childNodes));
    const labels = collectEdgeLabels(svg, source);
    const mapY = svg.__vwdRowRenderState?.mapY;
    if (mapY) layoutMultilineArcs(svg, labels, mapY);
    return labels;
  }

  function layoutMultilineData(svg, signals, edgeLabels, gapsByDrawId) {
    if (svg.getAttribute('data-vwd-multiline-layout') === '1') return;
    svg.setAttribute('data-vwd-multiline-layout', '1');
    let extra = 0;
    const rows = Array.from(svg.querySelectorAll('[id^="wavelane_"]')).filter(function (lane) {
      return /^wavelane_\d+_/.test(lane.id);
    }).map(function (lane, index) {
      const draw = lane.querySelector('[id^="wavelane_draw_"]');
      const texts = draw ? Array.from(draw.children).filter(function (child) { return child.localName === 'text'; }) : [];
      const data = signals[index] && signals[index].data;
      texts.forEach(function (text, dataIndex) {
        const value = Array.isArray(data) && data[dataIndex + (draw.__vwdDataOffset || 0)];
        restoreLabelBreaks(text, value);
      });
      const top = localTransform(lane).f;
      const added = dataRowExtraHeight(signals[index], texts);
      const row = { lane: lane, draw: draw, texts: texts, top: top, offset: extra, added: added, height: 20 + added };
      extra += added;
      return row;
    });
    if (!extra) return rows;
    const lockStroke = function (shape) {
      shape.style.vectorEffect = 'non-scaling-stroke';
    };
    svg.querySelectorAll('defs path, defs line, defs polyline, defs polygon, defs rect').forEach(lockStroke);
    if (svg.__vwdGlyphPaths) {
      // Compacted glyphs are copies made before the defs acquired their stroke style.
      svg.querySelectorAll('[id^="wavelane_draw_"] > g > path').forEach(lockStroke);
      svg.__vwdGlyphPaths.clear();
    }
    // Stretch only each affected waveform band; following rows retain their own height.
    rows.forEach(function (row) {
      appendTransform(row.lane, 'translate(0 ' + row.offset + ')');
      if (!row.added) return;
      row.draw.setAttribute('data-vwd-data-height', String(row.height));
      layoutRowDraw(row.draw, row.texts, row.height);
      const name = row.lane.querySelector('text.info');
      if (name) {
        name.setAttribute('y', String(Number(name.getAttribute('y')) + row.added / 2));
        delete name.__vwdNameBounds;
      }
    });
    const mapY = rowHeightMapper(rows);
    if (svg.__vwdRowRenderState) svg.__vwdRowRenderState.mapY = mapY;
    const lanes = rows[0].lane.parentNode;
    const laneY = localTransform(lanes).f;
    const mapRootY = function (y) { return laneY + mapY(y - laneY); };
    rows.forEach(function (row) {
      const gap = gapsByDrawId.get(row.draw?.id);
      if (!gap) return;
      // The gap glyph spans y=-2..22. Keep its two-unit overhang on both sides.
      const scale = (row.height + 4) / 24;
      const shift = row.offset + 2 * (scale - 1);
      appendTransform(gap, 'translate(0 ' + shift + ') scale(1 ' + scale + ')');
    });
    svg.querySelectorAll('[id^="gmarks_"] line').forEach(function (line) {
      ['y1', 'y2'].forEach(function (attr) { line.setAttribute(attr, String(mapY(Number(line.getAttribute(attr) || 0)))); });
    });
    svg.querySelectorAll('[id^="gmarks_"] text').forEach(function (text) {
      text.setAttribute('y', String(mapY(Number(text.getAttribute('y') || 0))));
    });
    // Avoid laying out the whole SVG just to read the original paths.
    // Batch browser measurements for nonstandard shapes before path edits.
    const brackets = Array.from(svg.querySelectorAll('[id^="groups_"] path'), path => {
      const geometry = readPathGeometry(path);
      if (geometry?.monotone) return { path, geometry };
      const box = path.getBBox();
      return { path, geometry, center: box.y + box.height / 2 };
    });
    layoutMultilineArcs(svg, edgeLabels, mapY);
    for (const { geometry } of brackets) geometry?.remap(mapRootY);
    const shifts = [];
    for (const { path, geometry, center } of brackets) {
      const label = path.nextElementSibling;
      if (!label || label.localName !== 'g' || !label.hasAttribute('transform')) continue;
      if (geometry?.monotone) {
        const { from, to } = geometry;
        shifts.push({ label, shift: (mapRootY(from) - from + mapRootY(to) - to) / 2 });
        continue;
      }
      const after = path.getBBox();
      shifts.push({ label, shift: after.y + after.height / 2 - center });
    }
    for (const { label, shift } of shifts) moveOrigin(label, y => y + shift);
    const background = svg.querySelector('[id^="waves_"] > rect');
    if (background) background.setAttribute('height', String(Number(background.getAttribute('height')) + extra));
    svg.setAttribute('height', String(svg.height.baseVal.value + extra));
    const viewBox = svg.viewBox.baseVal;
    svg.setAttribute('viewBox', [viewBox.x, viewBox.y, viewBox.width, viewBox.height + extra].join(' '));
    return rows;
  }

  function tileCycleGrid(svg) {
    // Tall diagrams can have hundreds of thousands of individual dashes.
    // Only tile WaveDrom's uniform default grid; leave custom marks alone.
    const first = svg.querySelector('[id^="gmarks_"] > g > line');
    if (!first) return;
    const group = first.parentNode;
    const lines = group.children;
    const step = Number(lines[1]?.getAttribute('x1'));
    const height = Number(first.getAttribute('y2'));
    if (!(step > 0 && height * lines.length >= 100000)
        || group.getAttribute('style') !== 'stroke:#888;stroke-width:0.5;stroke-dasharray:1,3') return;
    for (let i = 0; i < lines.length; ++i) {
      const line = lines[i];
      if (line.localName !== 'line' || Number(line.getAttribute('x1')) !== i * step
          || Number(line.getAttribute('x2')) !== i * step || Number(line.getAttribute('y1')) !== 0
          || Number(line.getAttribute('y2')) !== height) return;
    }
    const tile = document.createElementNS(SVG_NS, 'pattern');
    tile.id = 'vwd-cycle-tile-' + (++clipSequence);
    tile.setAttribute('patternUnits', 'userSpaceOnUse');
    // WaveDrom translates the lanes by half a pixel. Offset the tile, not
    // the grid, so the browser does not resample each dot across three pixels.
    const center = step / 2 + 0.5;
    tile.setAttribute('x', String(-center));
    tile.setAttribute('y', '-0.5');
    tile.setAttribute('width', String(step));
    tile.setAttribute('height', '4');
    const dash = document.createElementNS(SVG_NS, 'rect');
    dash.setAttribute('x', String(center - 0.25));
    dash.setAttribute('y', '0.5');
    dash.setAttribute('width', '0.5');
    dash.setAttribute('height', '1');
    dash.setAttribute('fill', '#888');
    dash.setAttribute('stroke', 'none');
    tile.appendChild(dash);
    const grid = document.createElementNS(SVG_NS, 'rect');
    grid.setAttribute('x', '-0.5');
    grid.setAttribute('width', String((lines.length - 1) * step + 1));
    grid.setAttribute('height', String(height));
    grid.setAttribute('fill', 'url(#' + tile.id + ')');
    grid.setAttribute('stroke', 'none');
    group.replaceChildren(tile, grid);
  }

  function alignDataTransitions(svg, source, fillRepeated) {
    if (!svg || typeof svg.querySelectorAll !== 'function') {
      return { lanes: 0, transitions: 0, labels: 0, arcGroups: 0 };
    }
    const totals = { lanes: 0, transitions: 0, labels: 0, arcGroups: 0 };
    let clipId = '';
    const getClipId = function () {
      if (!clipId) clipId = createTailClip(svg);
      return clipId;
    };
    // WaveDrom omits gap groups for rows without a wave string. Match both
    // the signal index and the render suffix, never the order of SVG groups.
    const gapsByDrawId = new Map();
    svg.querySelectorAll('[id^="wavegap_"]').forEach(function (gap) {
      gapsByDrawId.set(gap.id.replace(/^wavegap_/, 'wavelane_draw_'), gap);
    });
    const signals = signalRows(source);
    const xmin = leftClipHalfCycles(source);
    Array.from(svg.querySelectorAll('[id^="wavelane_draw_"]')).forEach(function (draw, index) {
      const result = alignLane(draw, getClipId, gapsByDrawId.get(draw.id), signals[index], xmin, source?.config?.hscale);
      if (!result.transitions && !result.labels) return;
      totals.lanes += 1;
      totals.transitions += result.transitions;
      totals.labels += result.labels;
    });
    // Insert repeated lanes before measuring any labels. Otherwise their SVG
    // glyphs invalidate the layout just measured for the first copy and edges.
    if (fillRepeated) fillRepeated();
    totals.arcGroups = alignWaveArcs(svg);
    const edgeLabels = collectEdgeLabels(svg, source);
    const rows = layoutMultilineData(svg, signals, edgeLabels, gapsByDrawId);
    if (svg.__vwdRowRenderState && rows) tileCycleGrid(svg);
    // Measure the final labels in one layout after the glyphs are in place.
    fitEdgeLabelBackgrounds(edgeLabels);
    svg.querySelectorAll('text.info').forEach(function (name) {
      try { name.__vwdNameBounds = { text: name.textContent, box: name.getBBox() }; }
      catch (_) { delete name.__vwdNameBounds; }
    });
    svg.querySelectorAll('[id^="groups_"] text').forEach(function (text) {
      try { text.__vwdGroupBounds = text.getBBox(); } catch (_) { /* No visible group text. */ }
    });
    if (rows) fitDataLabels(rows.flatMap(function (row) { return row.texts; }));
    return totals;
  }

  return {
    alignRow: alignRow,
    rowTemplateKey: rowTemplateKey,
    canTemplateRow: canTemplateRow,
    cacheVisibleRow: cacheVisibleRow,
    restoreRowTemplate: restoreRowTemplate,
    alignRows: alignRows,
    refreshWaveArcs: refreshWaveArcs,
    fitDataLabels: fitDataLabels,
    labelArea: labelArea,
    dataRowExtraHeight: dataRowExtraHeight,
    alignDataTransitions: alignDataTransitions,
    isDataTransition: function (href) {
      return DATA_TRANSITION_RE.test(String(href || '').replace(/^#/, ''));
    },
    version: '1.2.1'
  };
}));
