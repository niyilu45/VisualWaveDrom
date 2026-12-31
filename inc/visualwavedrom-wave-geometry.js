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
  const EDITOR_TEMPLATE_COLUMNS = 320;
  const ARRAY_BUS_RE = /^[=2-9x][=2-9x.|]*$/;
  const SAMPLED_BUS_RE = /^[=x][=x.]*$/;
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

  function waveDefs(svg) {
    let defs = svg.querySelector('defs');
    if (!defs) {
      defs = document.createElementNS(SVG_NS, 'defs');
      svg.insertBefore(defs, svg.firstChild);
    }
    return defs;
  }

  function createTailClip(svg) {
    const defs = waveDefs(svg);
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

  // WaveDrom draws lower-case node names over the waveform. Inside a
  // held bus these occupy space just like gap masks, but at a boundary.
  function hasBusNodes(signal) {
    return signal?.data?.length && typeof signal.node === 'string' && /[^.A-Z]/.test(signal.node);
  }

  // Place the whole label in the widest clear interval.
  function labelArea(left, right, gaps) {
    // Leave room for wide names such as "w" on both adjacent cells.
    let start = left + (gaps?.[0] === left ? 8 : 5);
    const end = right - (gaps?.[gaps.length - 1] === right ? 8 : 5);
    const minWidth = Math.max(1, Math.min(10, end - start));
    let best = start, width = 0;
    if (gaps) {
      for (const gap of gaps) {
        if (gap <= left || gap >= right) continue;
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
    return { x: best + width / 2, width: Math.max(minWidth, width),
      gapOnly: left === 0 && width === 0 && gaps?.[0] === 10 };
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
  function restoreShortLabels(draw, labels, count, source, refresh = false) {
    const data = Array.isArray(source) ? source : String(source).trim().split(/\s+/);
    const skip = draw.__vwdDataOffset || 0;
    const visible = Math.min(count, Math.max(0, data.length - skip));
    while (labels.length > visible) labels.pop().remove();
    for (let index = skip || refresh ? 0 : labels.length; index < visible; index++) {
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
      const node = refresh && plainLabelNode(text);
      if (node) {
        if (node.data !== value) node.data = value;
      } else if (text.textContent !== value) text.textContent = value;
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
        || (uses && draw.childElementCount !== uses.length)
        || !hrefs.every(ref => /^(000|111|xxx|zzz|[01xz]m[01xz]|[pPnN]clk)$/.test(ref))) return false;
    const arrows = hrefs.includes('Pclk') || hrefs.includes('Nclk');
    if (arrows) {
      if (draw.__vwdPeriod !== 1 || Number(svg.__vwdRowRenderState.source.config?.hscale ?? 1) !== 1) return false;
      // Leave runs of six identical pairs to batchGlyphRuns. In particular
      // a long X run already has its own hatch pattern and end caps.
      let equal = 0;
      for (let i = 2; i < hrefs.length; i++) {
        equal = hrefs[i] === hrefs[i - 2] ? equal + 1 : 0;
        if (equal >= 10) return false;
      }
    }
    const skin = svg.__vwdPreviewSkin || svg;
    const glyphs = svg.__vwdLogicGlyphs ||= new Map();
    const strokes = new Map();
    const chunk = svg.__vwdStrokeChunk || Infinity;
    const band = document.createElementNS(SVG_NS, 'g');
    for (let i = 0; i < hrefs.length; i++) {
      const x = 20 * i;
      if (uses && uses[i].getAttribute('transform') !== (i ? 'translate(' + x + ')' : null)) return false;
      const ref = hrefs[i];
      // Retain the individual diagonal strokes and hatching on arrow rows.
      // Combining them with clock edges changes their antialiasing.
      if (arrows && !/^(000|111|zzz|[pPnN]clk)$/.test(ref)) {
        const node = document.createElementNS(SVG_NS, 'use');
        node.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', '#' + ref);
        if (i) node.setAttribute('transform', 'translate(' + x + ')');
        band.appendChild(node);
        continue;
      }
      let parts = glyphs.get(ref);
      if (!parts) {
        const glyph = skin.getElementById(ref);
        if (!glyph?.children.length || glyph.hasAttribute('transform')) return false;
        parts = [];
        for (const part of glyph.children) {
          const d = part.getAttribute('d'), style = part.getAttribute('class');
          if (part.localName !== 'path' || part.id || part.hasAttribute('transform')) return false;
          if (style === 's6' && (ref === 'Pclk' || ref === 'Nclk')) {
            parts.push({ part, tip: true });
            continue;
          }
          if ((style !== 's1' && style !== 's2') || !/^(?:M[\d., ]+|m[-\d., c]+)(?:C [\d., ]+)?$/.test(d)) return false;
          parts.push({ part, style, d, positions: [] });
        }
        glyphs.set(ref, parts);
      }
      for (const { part, style, d, positions, tip } of parts) {
        if (tip) {
          const arrow = part.cloneNode(false);
          if (i) arrow.setAttribute('transform', 'translate(' + x + ')');
          band.appendChild(arrow);
          continue;
        }
        // Adjacent clock strokes share a round cap; paint them separately.
        const key = arrows ? style + (i % 2) : style;
        let stroke = strokes.get(key);
        if (!stroke) {
          stroke = { part, d: '', end: i + chunk };
          strokes.set(key, stroke);
        } else if (i >= stroke.end) {
          // Keep the skin's paint order even for overlapping X hatches.
          (stroke.chunks ||= []).push(stroke.d);
          stroke.d = '';
          stroke.end = i + chunk;
        }
        // Reuse translated subpaths across lanes, bounded even for wide exports.
        stroke.d += i < 256 ? (positions[i] ||= glyphPathAt(d, x)) : glyphPathAt(d, x);
      }
    }
    for (const { part, d, chunks } of strokes.values()) {
      const append = data => {
        const path = part.cloneNode(false);
        path.setAttribute('d', data);
        band.appendChild(path);
      };
      if (chunks) chunks.forEach(append);
      append(d);
    }
    draw.replaceChildren(band);
    return true;
  }

  // Mixed buses and arrow clocks cannot share a single compound path.
  // Inline simple strokes without regrouping their joins or changing paint order.
  function inlineLevelStrokes(draw, uses, hrefs) {
    const svg = draw.ownerSVGElement;
    const name = svg.__vwdRowRenderState.source?.config?.skin;
    if ((name && name !== 'default') || draw.__vwdClipX || draw.__vwdPeriod !== 1) return;
    const skin = svg.__vwdPreviewSkin || svg;
    const glyphs = svg.__vwdSimpleStrokes ||= new Map();
    for (let i = 0; i < uses.length; i++) {
      const ref = hrefs[i];
      if (uses[i].parentNode !== draw || !/^(000|111|zzz|[01z]m[01z]|[pn]clk)$/.test(ref)) continue;
      let path = glyphs.get(ref);
      if (path === undefined) {
        const glyph = skin.getElementById(ref);
        const part = glyph?.firstElementChild;
        path = glyph?.childElementCount === 1 && !glyph.hasAttribute('transform')
          && part.localName === 'path' && part.getAttribute('class') === 's1'
          && !part.id && !part.hasAttribute('transform') ? part : null;
        glyphs.set(ref, path);
      }
      if (!path) continue;
      const line = path.cloneNode(false);
      const translate = uses[i].getAttribute('transform');
      if (translate) line.setAttribute('transform', translate);
      draw.replaceChild(line, uses[i]);
    }
  }

  function batchGlyphRuns(draw, uses, hrefs) {
    const svg = draw.ownerSVGElement;
    // Only combine pairs on the regular 20-unit grid. Keep individually
    // transformed endpoints, gaps, text and hit targets intact.
    if (uses.length < 12) return false;
    if (batchLogicBand(draw, uses, hrefs)) return true;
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
    inlineLevelStrokes(draw, uses, hrefs);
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

  // An X between two data runs has the same rails as a bus, but its
  // diagonal strokes come from the skin's entry, flat and exit glyphs.
  function unknownBusHatch(skin, refs) {
    const hatch = skin.getElementById('xxx')?.querySelector('path.s2')?.cloneNode(false);
    if (!hatch) return null;
    const paths = skin.__vwdBusHatches ||= new Map();
    let d = '';
    for (let i = 0; i < refs.length; i++) {
      const ref = refs[i];
      if (!ref.includes('x')) continue;
      // The default skin uses the same hatch for all eight fill colours.
      const kind = ref.slice(0, 3);
      let glyph = paths.get(kind);
      if (!glyph) {
        const strokes = skin.getElementById(ref)?.querySelectorAll('path.s2');
        if (!strokes?.length) return null;
        glyph = { parts: Array.from(strokes, part => part.getAttribute('d')), positions: [] };
        paths.set(kind, glyph);
      }
      // Reuse each translated hatch across rows, not across source columns.
      // Bound the cache to the same half-cell range as the logic glyphs.
      if (glyph.positions[i]) {
        d += glyph.positions[i];
        continue;
      }
      const x = i * 20;
      const origin = kind === 'xxx' ? x : x + TRANSITION_OFFSET_X;
      let segment = '';
      for (const part of glyph.parts) segment += glyphPathAt(part, origin);
      if (kind === 'vmx') {
        // The six visible units of the clipped flat tail in appendTransitionTail.
        const tail = x + TRANSITION_TAIL_X;
        segment += 'M' + tail + ' 5l5 -5M' + tail + ' 10l6 -6M' + tail + ' 15l6 -6'
          + 'M' + tail + ' 20l6 -6M' + (tail + 5) + ' 20l1 -1';
      }
      if (i < 256) glyph.positions[i] = segment;
      d += segment;
    }
    hatch.setAttribute('d', d);
    return hatch;
  }

  // In a dense bus, instantiating every SVG use (including its shadow tree
  // and clipped transition tail) dominates layout. Combine the default
  // skin's fills by colour and draw the two rails through each crossing.
  function batchDataBand(draw, uses, hrefs, previousBand) {
    const svg = draw.ownerSVGElement;
    const state = svg?.__vwdRowRenderState;
    if (!state || hrefs.length < 12 || draw.__vwdClipX) return false;
    // The default skin draws x-to-x exactly like a held x. Normalize only
    // the drawing references, never the editable wave or its column map.
    if (state.rowTilesLeft != null && hrefs.includes('xmx')) {
      hrefs = hrefs.map(ref => ref === 'xmx' ? 'xxx' : ref);
    }
    const mixed = state.rowTilesLeft != null && draw.__vwdPeriod === 1
      && (hrefs[0] === 'xxx' || DATA_STABLE_RE.test(hrefs[0])) && hrefs.includes('xxx')
      && hrefs.some(ref => ref.startsWith('vmx-') || ref.startsWith('xmv-'))
      && hrefs.every(ref => /^(?:xxx|(?:vmx|xmv|vvv)-[2-9]|vmv-[2-9]-[2-9])$/.test(ref));
    if (!mixed && !/^(?:vvv-[2-9]|000|111)$/.test(hrefs[0])) return false;
    // Non-unit periods must be pure data and fit the half-cell grid.
    if (draw.__vwdPeriod !== 1 && (!(draw.__vwdPeriod > 0 && Number.isInteger(draw.__vwdPeriod * 2))
        || !hrefs.every(ref => /^(?:vvv-[2-9]|vmv-[2-9]-[2-9])$/.test(ref)))) return false;
    if (hrefs[0][0] !== 'v' && !hrefs.some(ref => DATA_STABLE_RE.test(ref))) return false;
    // A chart with multiline data owns its skin rather than sharing it.
    if (!svg.__vwdPreviewSkin) {
      const skinName = state.source?.config?.skin;
      if (skinName && skinName !== 'default') return false;
    }
    const skin = svg.__vwdPreviewSkin || svg;
    let hatch;
    if (mixed) {
      hatch = unknownBusHatch(skin, hrefs);
      if (!hatch) return false;
      // Treat the hatched runs as an unfilled bus for crossing geometry only.
      hrefs = hrefs.map(ref => ref === 'xxx' ? 'vvv-x'
        : ref.startsWith('vmx-') ? 'vmv-' + ref[4] + '-x'
        : ref.startsWith('xmv-') ? 'vmv-x-' + ref[4] : ref);
    }
    const fills = new Map();
    let left = 0, glyph = hrefs[0], previousLevel = '';
    let top = glyph === '000' ? '' : 'M0 0';
    let bottom = glyph === '111' ? '' : 'M0 20';
    for (let i = 0; i <= hrefs.length; i++) {
      const last = i === hrefs.length;
      // A half-cycle cell may consist solely of a crossing (vmv-A-B).
      // Its destination colour is B even if there is no flat glyph after it.
      const next = !last && hrefs[i].startsWith('vmv-') ? 'vvv-' + hrefs[i][6] : hrefs[i + 1];
      const level = glyph[0], nextLevel = next?.[0];
      if (!last) {
        if (uses && uses[i].getAttribute('transform') !== (i ? 'translate(' + (20 * i) + ')' : null)) return false;
        if (hrefs[i] === glyph) continue;
        if (!/^(?:vvv-[2-9]|000|111)$/.test(next) && !(mixed && next === 'vvv-x')) return false;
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
        if (glyph !== 'vvv-x') {
          const fill = busFillPath(left, right, previousLevel, nextLevel);
          fills.set(glyph, (fills.get(glyph) || '') + fill);
        }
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
    if (hatch) band.appendChild(hatch);
    for (const [ref, d] of fills) {
      const fill = skin.getElementById(ref)?.firstElementChild?.cloneNode(false);
      if (fill?.localName !== 'path') return false;
      fill.setAttribute('d', d);
      band.appendChild(fill);
    }
    const rails = skin.getElementById(mixed ? 'vvv-2' : glyph)?.lastElementChild?.cloneNode(false);
    if (rails?.localName !== 'path') return false;
    rails.setAttribute('d', top + bottom);
    band.appendChild(rails);
    if (uses) {
      draw.insertBefore(band, uses[0]);
      for (const use of uses) use.remove();
    } else if (previousBand) previousBand.replaceWith(band);
    else draw.replaceChildren(band);
    return true;
  }

  // WaveDrom rounds each clock half up to a whole 20-unit glyph, but
  // non-clock cells round only once. Reserve exactly the cell's width
  // with its final level, so transitions, ticks and nodes stay in sync.
  function oddClockWidth(signal, hscale) {
    if (!signal?.period || Number.isInteger(signal.period) || typeof signal.wave !== 'string') return 0;
    const scale = Math.min(100, Math.max(1, Math.round(Number(hscale)) || 1));
    const width = 2 * signal.period * scale;
    return width > 0 && Number.isInteger(width) && width % 2
      && /[pPnN]/.test(signal.wave) && !/[<>]/.test(signal.wave) ? width : 0;
  }

  function prepareClockSource(source) {
    function prepare(list) {
      let result = list;
      for (let i = 0; i < list.length; ++i) {
        const item = list[i];
        let next = item;
        if (Array.isArray(item)) next = prepare(item);
        else if (item && typeof item === 'object') {
          if (oddClockWidth(item, source.config?.hscale)) {
            const wave = item.wave.replace(/[pPnN]/g, c => c === 'p' || c === 'P' ? '0' : '1');
            next = { ...item, wave };
          }
          if (Array.isArray(item.children)) {
            const children = prepare(item.children);
            if (children !== item.children) next = { ...next, children };
          }
        }
        if (next !== item) {
          if (result === list) result = list.slice();
          result[i] = next;
        }
      }
      return result;
    }
    if (!Array.isArray(source?.signal)) return source;
    const signal = prepare(source.signal);
    const aliases = source._vwdBoundaryNodes;
    if (aliases instanceof Map && Array.isArray(source.edge)) {
      // Borrow the boundary marker for layout only. Never change the
      // original edge token, its label, or its position in the edge list.
      const edge = source.edge.map(value => value.replace(/^(\s*)(\S)(\S*?)(\S)(?=\s|$)/,
        (_, space, from, shape, to) => space + (aliases.get(from) || from) + shape + (aliases.get(to) || to)));
      return { ...source, signal, edge };
    }
    return signal === source.signal ? source : { ...source, signal };
  }

  // The middle glyph changes level at x=10. Reuse the skin's arrow and
  // stroke at their original thickness instead of scaling the SVG row.
  function clockMiddle(svg, first, positive) {
    const ids = svg.__vwdClockMiddles ||= new Map();
    if (ids.has(first)) return ids.get(first);
    const original = (svg.__vwdPreviewSkin || svg).getElementById(first);
    const glyph = document.createElementNS(SVG_NS, 'g');
    glyph.id = 'vwd-clock-' + first + '-' + (++clipSequence);
    const arrow = original?.querySelector('path.s6');
    if (arrow) glyph.appendChild(arrow.cloneNode(false));
    const stroke = document.createElementNS(SVG_NS, 'path');
    stroke.setAttribute('class', 's1');
    const start = positive ? 20 : 0, level = 20 - start;
    const edge = first.endsWith('clk') ? 'M0,' + start + 'V' + level : 'M0,' + level;
    stroke.setAttribute('d', edge + 'H10V' + start + 'H20');
    glyph.appendChild(stroke);
    waveDefs(svg).appendChild(glyph);
    ids.set(first, glyph.id);
    return glyph.id;
  }

  function restoreClockCells(draw, uses, wave, width) {
    const mid = Math.floor(width / 2), clip = draw.__vwdClipX / 20;
    let token = '', previous = '';
    for (let i = 0, x = -clip; i < wave.length && x < uses.length; ++i, x += width) {
      const c = wave[i];
      if (c !== '.' && c !== '|') {
        previous = token;
        token = c;
      }
      if (x + width <= 0) continue;
      const positive = token === 'p' || token === 'P';
      if (!positive && token !== 'n' && token !== 'N') {
        // Preserve WaveDrom's edge suppression for n -> h and p -> l.
        if (x >= 0 && ((c === 'h' && /[nN]/.test(previous)) || (c === 'l' && /[pP]/.test(previous)))) {
          uses[x].setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', c === 'h' ? '#111' : '#000');
        }
        continue;
      }
      const flat = positive ? '111' : '000';
      const suppress = token === 'p' && /[hH]/.test(previous) || token === 'n' && /[lL]/.test(previous);
      for (let j = Math.max(0, -x); j < width && x + j < uses.length; ++j) {
        let ref = !j && !suppress ? token + 'clk' : flat;
        if (j === mid) ref = clockMiddle(draw.ownerSVGElement, ref, positive);
        if (j > mid) ref = positive ? '000' : '111';
        uses[x + j].setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', '#' + ref);
      }
    }
  }

  function alignLane(draw, getClipId, gapGroup, signal, xmin, hscale) {
    if (!draw || draw.getAttribute(ALIGNED_ATTRIBUTE) === '1') return { transitions: 0, labels: 0 };

    draw.__vwdPeriod = Number(signal?.period) || 1;
    draw.__vwdClipX = Math.max(0, Math.ceil(2 * (Number(signal?.phase) || 0) + (xmin || 0))) * 20;
    const uses = Array.from(draw.children).filter(function (node) {
      return node.namespaceURI === SVG_NS && node.localName === 'use';
    });
    const clockWidth = oddClockWidth(signal, hscale);
    if (clockWidth && uses.length) restoreClockCells(draw, uses, signal.wave, clockWidth);
    const hrefs = uses.map(getHref);
    draw.__vwdShapeWidth = uses.length * 20;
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
    const batched = batchDataBand(draw, uses, hrefs);
    // The crossing moves left by 6 units. The preceding flat data block
    // must end there too, otherwise its fill and rails protrude into the X.
    function beforeCrossing(index) {
      return DATA_STABLE_RE.test(hrefs[index]) && DATA_TRANSITION_RE.test(hrefs[index + 1]);
    }
    // Each data run is made of 20-unit stable glyphs plus its leading
    // transition. Use the rendered run, including phase and fractional periods.
    const areas = [];
    const forFocus = draw.ownerSVGElement?.hasAttribute('data-vwd-focusable');
    const gaps = signal && !signal.data?.length ? null : gapGroup?.children;
    const nodes = hasBusNodes(signal);
    const origin = gaps?.length || nodes ? localTransform(draw)?.e || 0 : 0;
    const masks = gaps?.length ? Array.from(gaps, gap => (localTransform(gap)?.e || 0) - origin) : [];
    if (nodes) {
      const scale = Math.min(100, Math.max(1, Math.round(Number(hscale)) || 1));
      const shift = 20 * (2 * (Number(signal.phase) || 0) + xmin) + origin;
      for (let i = 0; i < signal.node.length; i++) {
        const name = signal.node[i];
        if (name !== '.' && name === name.toLowerCase()) masks.push(i * 40 * draw.__vwdPeriod * scale - shift);
      }
      if (gaps?.length) masks.sort((a, b) => a - b);
    }
    let runStart = -1, maskIndex = 0, hasShortCell = false;
    function endRun(end) {
      if (runStart < 0) return;
      if (end === runStart + 1) hasShortCell = true;
      const left = runStart * 20, right = end * 20;
      let positions = null;
      if (maskIndex < masks.length) {
        // A marker at the right edge also bounds the next data run.
        while (masks[maskIndex] < left) maskIndex++;
        const first = maskIndex;
        while (masks[maskIndex] < right) maskIndex++;
        const last = maskIndex + Number(masks[maskIndex] === right);
        if (first < last) positions = masks.slice(first, last);
      }
      const area = labelArea(left, right, positions);
      // A cloned presentation can later be cropped across this cell.
      // Retain only its own masks; other rows never affect it.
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
      // The value starts offscreen. Keep the slot, but not a fragment of
      // its text underneath a gap occupying the entire visible half-cycle.
      if (signal?._vwdLeadingGap && area.gapOnly) label.setAttribute('visibility', 'hidden');
      if (area.cell) label.setAttribute('data-vwd-cell', area.cell);
    });

    const state = draw.ownerSVGElement?.__vwdRowRenderState;
    let logicBand = false;
    if (!batched && state
        && !hasShortCell && !(signal?._vwdDataLineCount > 1)
        && !labels.some(label => /\r|\n/.test(label.textContent))) {
      logicBand = batchGlyphRuns(draw, uses, hrefs);
    }
    if ((batched || logicBand) && state?.rowTilesLeft != null && draw.__vwdPeriod === 1
        && hrefs.length === signal?.wave?.length * 2 && !signal.phase && !state.source.config?.hbounds
        && signal.wave.length <= 320 && SIMPLE_BAND.test(signal.wave)) {
      bandGlyphs(state, signal.wave, hrefs);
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
    const aliases = source._vwdBoundaryNodes instanceof Map ? source._vwdBoundaryNodes : null;
    svg.querySelectorAll('[id^="wavearcs_"]').forEach(function (group) {
      const paths = new Map();
      Array.from(group.children).forEach(function (child) {
        if (child.localName !== 'path' || !child.id.startsWith('gmark_')) return;
        if (!paths.has(child.id)) paths.set(child.id, []);
        paths.get(child.id).push(child);
      });
      for (const queue of paths.values()) queue.reverse();
      source.edge.forEach(function (edge) {
        if (typeof edge !== 'string') return;
        const text = edge.trim();
        const token = text.split(/\s+/, 1)[0];
        const from = token[0], to = token.slice(-1);
        const key = 'gmark_' + (aliases?.get(from) || from) + '_' + (aliases?.get(to) || to);
        const path = paths.get(key)?.pop();
        // Several edges may now share a path key. Consume them in source
        // order and restore identity before styling and binding hit targets.
        if (path && aliases) path.id = 'gmark_' + from + '_' + to;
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
    // Keep WaveDrom's common straight edges in their original form,
    // without normalizing horizontal coordinates or allocating command lists.
    if (tokens.length === 5 && tokens[0] === 'M' && tokens.slice(1).every(v => Number.isFinite(+v))) {
      const from = +tokens[2], to = +tokens[4];
      return {
        simple: true, from, to, monotone: to >= from,
        remap(mapY) {
          path.setAttribute('d', 'M ' + tokens[1] + ',' + cleanNumber(mapY(from))
            + ' ' + tokens[3] + ',' + cleanNumber(mapY(to)));
        }
      };
    }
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

  const PLAIN_NUMBER = /^[+-]?\d+(?:\.\d+)?$/;

  function plainLabelNode(text) {
    if (text.childNodes.length !== 1) return null;
    let value = text.firstChild;
    if (value.localName === 'tspan' && !value.hasAttributes() && value.childNodes.length === 1) value = value.firstChild;
    return value.nodeType === Node.TEXT_NODE ? value : null;
  }

  function fitNumberWidth(text, width, moving = false) {
    // WebKit ignores textLength on the parent of even an unstyled tspan.
    if (text.firstElementChild) {
      const value = plainLabelNode(text);
      if (value) text.replaceChildren(value);
    }
    text.setAttribute('lengthAdjust', 'spacingAndGlyphs');
    text.setAttribute('textLength', String(width));
    // Keep the same glyph origin before and after a pan. Blink rounds
    // compressed digits differently at fractional zoom or large coordinates.
    if (moving) {
      text.__vwdNumberX ??= text.getAttribute('x');
      text.setAttribute('x', '0');
      text.setAttribute('transform', 'translate(' + text.__vwdNumberX + ')');
    }
  }

  function labelTransform(box, height, x, sx, overflowY) {
    const sy = overflowY ? Math.min(1, (height - 2) / box.height) : 1;
    const dy = overflowY ? height / 2 - (box.y + box.height / 2) * sy : 0;
    return 'matrix(' + [sx, 0, 0, sy, x * (1 - sx), dy].join(' ') + ')';
  }

  function fitDataLabels(texts, edgeLabels) {
    const transforms = [];
    const fontsReady = texts.length && document.fonts?.status === 'loaded';
    for (const text of texts) {
      const width = text.__vwdDataWidth;
      const value = text.textContent;
      if (!width || !value) continue;
      // Offscreen anchor rows already have real labels but display:none
      // prevents reliable font measurement, especially in Firefox.
      const parent = text.parentNode;
      const lane = parent.__vwdLabelOffset == null ? parent : parent.parentNode;
      if (lane.hasAttribute('data-vwd-culled')) {
        lane.__vwdFitOnReveal = true;
        continue;
      }
      // A single recurring signed value can force layout of every visible
      // row on each pan. Reuse only plain numbers with spare horizontal room
      // in this SVG's default skin. Vertical fitting is independent of x.
      const height = Number(lane.getAttribute('data-vwd-data-height')) || 20;
      const state = lane.ownerSVGElement?.__vwdRowRenderState;
      const cacheable = fontsReady && height === 20 && state?.rowTilesLeft != null
        && value.length <= 8 && PLAIN_NUMBER.test(value) && plainLabelNode(text)
        && text.getAttribute('y') === '15' && text.getAttribute('text-anchor') === 'middle'
        && !text.hasAttribute('transform') && !text.hasAttribute('textLength')
        && !text.hasAttribute('style') && !text.hasAttribute('font-size');
      const fits = cacheable ? (state.numberFits ||= new Map()) : null;
      const known = fits?.get(value);
      if (known && known.extent + 1 <= width) {
        if (known.transform) transforms.push([text, known.transform]);
        continue;
      }
      const x = Number(text.getAttribute('x'));
      let box;
      try { box = text.getBBox(); } catch (_) { continue; }
      if (!box || !(box.width > 0)) continue;
      const extent = 2 * Math.max(x - box.x, box.x + box.width - x);
      // Font ascent and descent can exceed the nominal band (notably in Firefox).
      const overflowY = box.y < 0 || box.y + box.height > height;
      const remember = fits && fits.size < 128 && extent + 1 <= width;
      if (remember && !overflowY) fits.set(value, { extent });
      if (extent <= width && !overflowY) continue;
      // Dense buses can have thousands of overflowing numbers. Let the
      // browser fit plain digits without compositing a transform per cell.
      // The initial renderer wraps plain digits in an unstyled tspan. A
      // recycled cell has a text node instead. Fit them identically so the
      // digits do not change size when scrolling back to the same column.
      const plain = !text.firstElementChild || (height === 20 && lane.ownerSVGElement?.__vwdRowRenderState && plainLabelNode(text));
      const fitNumber = extent > width && plain && !text.hasAttribute('transform')
        && text.getAttribute('text-anchor') === 'middle' && PLAIN_NUMBER.test(text.textContent);
      if (fitNumber) {
        // textLength constrains the advance, not the overhang of a glyph.
        // Preserve the clear margin when fitting a tall font on both axes.
        const advance = overflowY ? text.getComputedTextLength() : 0;
        const moving = !overflowY && height === 20 && lane.ownerSVGElement?.__vwdRowRenderState?.rowTilesLeft != null;
        transforms.push([text, advance > 0 && advance < extent ? width * advance / extent : width, moving]);
        if (!overflowY) continue;
      }
      // Keep the numeric width fixed even if a tall font needs vertical
      // scaling. Scaling both axes can change glyph advances in Chromium.
      const sx = fitNumber ? 1 : Math.min(1, width / extent);
      const transform = labelTransform(box, height, x, sx, overflowY);
      if (remember) fits.set(value, { extent, transform });
      transforms.push([text, transform]);
    }
    // Measure edge labels before the first text transform invalidates layout.
    if (edgeLabels) fitEdgeLabelBackgrounds(edgeLabels);
    for (const [text, transform, moving] of transforms) {
      if (typeof transform === 'number') fitNumberWidth(text, transform, moving);
      else text.setAttribute('transform', transform);
    }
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

  function lockStroke(shape) {
    shape.style.vectorEffect = 'non-scaling-stroke';
  }

  // SVG fragment IDs resolve across the entire page. A preceding preview can
  // otherwise replace a stretched row's non-scaling strokes with normal ones.
  function bindStretchedGlyphs(group) {
    const svg = group?.ownerSVGElement;
    const local = svg?.__vwdStretchedGlyphs;
    if (!local) return;
    for (const use of group.querySelectorAll('use')) {
      const ref = getHref(use);
      let id = local.get(ref);
      if (!id) {
        const glyph = (svg.__vwdPreviewSkin || svg).getElementById(ref);
        if (glyph?.parentNode?.localName !== 'defs') continue;
        const copy = glyph.cloneNode(true);
        id = 'vwd-stretched-' + (++clipSequence);
        copy.id = id;
        copy.querySelectorAll('path, line, polyline, polygon, rect').forEach(lockStroke);
        waveDefs(svg).appendChild(copy);
        local.set(ref, id);
      }
      if (use.hasAttribute('href')) use.setAttribute('href', '#' + id);
      else use.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', '#' + id);
    }
  }

  function layoutRowDraw(draw, texts, height) {
    bindStretchedGlyphs(draw);
    // A compact bus has local paths instead of references to the skin.
    // Stretch its fills and crossings without thickening the rails.
    draw.querySelectorAll('g > path').forEach(lockStroke);
    bindStretchedGlyphs(draw.ownerSVGElement.getElementById(draw.id.replace('wavelane_draw_', 'wavegap_')));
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

  // Keep mixed strokes in a moving coordinate system. The origin is bounded
  // so even a long scroll never pushes SVG coordinates out of pixel precision.
  function reconcileStrip(draw, next, shift) {
    let strip = draw.firstElementChild;
    let offset = strip?.__vwdOffset + shift;
    if (!Number.isFinite(offset) || Math.abs(offset) > 16384) {
      strip = document.createElementNS(SVG_NS, 'g');
      draw.replaceChildren(strip);
      offset = 0;
    }
    strip.__vwdOffset = offset;
    strip.setAttribute('transform', 'translate(' + -offset + ')');
    // Text is viewport-relative and must be rebound to its new source index.
    while (strip.nextSibling) strip.nextSibling.remove();
    let old = strip.firstChild;
    for (const node of Array.from(next.children)) {
      if (node.localName === 'text') {
        draw.appendChild(node);
        continue;
      }
      // Preserve the separate crossing correction, scaling and clipped tails.
      const transform = node.getAttribute('transform') || '';
      const pos = /^translate\((-?\d+)(?: 0)?\)/.exec(transform);
      const x = offset + (pos ? Number(pos[1]) : 0);
      node.__vwdX = x;
      node.setAttribute('transform', 'translate(' + x + ')' + (pos ? transform.slice(pos[0].length) : transform));
      while (old && old.__vwdX < x) {
        const stale = old;
        old = old.nextSibling;
        stale.remove();
      }
      // Same column alone is insufficient: the first/last glyphs can change
      // when an adjacent transition crosses the viewport boundary.
      if (old && old.isEqualNode(node)) old = old.nextSibling;
      else strip.insertBefore(node, old);
    }
    while (old) {
      const stale = old;
      old = old.nextSibling;
      stale.remove();
    }
  }

  function alignRow(draw, signal, pendingLabels, pendingDraw, pan) {
    const svg = draw.ownerSVGElement;
    const state = svg.__vwdRowRenderState;
    const source = state?.source;
    const height = Math.max(20, Number(draw.getAttribute('data-vwd-data-height')) || 20);
    let target = draw;
    if (pendingDraw) {
      if (height === 20 && state?.rowTilesLeft != null && Number(source.config?.hscale ?? 1) === 1
          && canTemplateRow(signal, state.labelLimit)) {
        // The temporary SVG has no definitions of its own.
        target = pendingDraw;
        target.ownerSVGElement.__vwdPreviewSkin = svg.__vwdPreviewSkin || svg;
        target.ownerSVGElement.__vwdRowRenderState = state;
      } else draw.replaceChildren(...Array.from(pendingDraw.childNodes));
    }
    target.removeAttribute(ALIGNED_ATTRIBUTE);
    alignLane(target, function () {
      return svg.__vwdRowTailClip || (svg.__vwdRowTailClip = createTailClip(svg));
    }, svg.getElementById(draw.id.replace('wavelane_draw_', 'wavegap_')),
      signal, leftClipHalfCycles(source), source?.config?.hscale);
    if (target !== draw) {
      reconcileStrip(draw, target, pan * 40);
      draw.__vwdDataOffset = target.__vwdDataOffset;
      draw.__vwdShapeWidth = target.__vwdShapeWidth;
      draw.__vwdPeriod = target.__vwdPeriod;
      draw.__vwdClipX = target.__vwdClipX;
      draw.setAttribute(ALIGNED_ATTRIBUTE, '1');
    }
    const texts = Array.from(draw.children).filter(function (child) { return child.localName === 'text'; });
    texts.forEach(function (text, index) {
      const value = Array.isArray(signal.data) && signal.data[index + draw.__vwdDataOffset];
      restoreLabelBreaks(text, value);
    });
    if (height > 20) layoutRowDraw(draw, texts, height);
    // Group newly visible imported labels before measuring them. Moving
    // already laid-out text on the first pan would force a second layout.
    if (height === 20 && state?.rowTilesLeft != null && texts.length >= 16
        && signal.scope && signal.wave?.includes('x') && ARRAY_BUS_RE.test(signal.wave)
        && draw.firstElementChild?.localName === 'g' && draw.childElementCount === texts.length + 1
        && canTemplateRow(signal, state.labelLimit)) {
      groupBusLabels(draw).__vwdLabelOffset = 0;
    }
    if (pendingLabels) {
      for (const text of texts) pendingLabels.push(text);
    } else fitDataLabels(texts);
  }

  // Slicing replaces an initial "|" with its underlying state. A masked
  // first cell has different label geometry even when the strings match.
  function rowTemplateKey(signal) {
    const wave = signal?._vwdLeadingGap ? '!' + signal.wave : signal?.wave;
    const period = Number(signal?.period ?? 1);
    // A bus without a data field has no text nodes to update on reuse.
    const key = signal?.data == null && /[=2-9]/.test(wave) ? '~' + wave : wave;
    return period === 1 ? key : period + ':' + key;
  }

  function plainBusToken(value) {
    return typeof value === 'string' && value.length <= 32 && /^[A-Za-z0-9._:+-]+$/.test(value);
  }

  // Rows in one horizontal window share a skin and scale.
  function canTemplateRow(signal, labelLimit = EDITOR_TEMPLATE_COLUMNS, period = 1) {
    const { wave } = signal;
    const data = signal.data ?? [];
    // A dense bus can have one label per visible column. A presentation can
    // reuse a whole direct page and drops the templates after alignment.
    const columnLimit = Math.max(EDITOR_TEMPLATE_COLUMNS, labelLimit);
    return Number(signal.period ?? 1) === period && Number(signal.phase ?? 0) === 0
      && !(signal._vwdDataLineCount > 1)
      && typeof wave === 'string' && wave.length > 0 && wave.length <= columnLimit && /^[01xXzZpPnNhHlL.=2-9|]+$/.test(wave)
      && Array.isArray(data) && data.length <= labelLimit
      // A row template shared by shape does not know where its nodes are.
      && !hasBusNodes(signal)
      && (signal.data == null || data.length === (wave.match(/[=2-9]/g) || []).length)
      // Short plain bus tokens share the same text structure as numbers.
      // Keep markup, parameter expressions and multiline labels on the full renderer.
      && data.every(plainBusToken);
  }

  // Horizontal motion revisits different phases of a short periodic bus.
  // Bound both the shape count and the number of cached columns per SVG.
  function rowTemplateLimit(columns) {
    return columns <= 64 ? 36 : 12;
  }

  function trimRowTemplates(state, columns, jumped) {
    const templates = state.rowTemplates;
    const limit = rowTemplateLimit(columns);
    if (!templates?.size || (!jumped && templates.size + state.wanted.length <= limit)) return;
    // Leave space for new phases of repeated rows. Otherwise a few small
    // pans can fill the map permanently and every later copy renders afresh.
    const active = new Set(state.wanted.map(index => rowTemplateKey(state.rows[index])));
    let keep = limit;
    if (!jumped) for (const key of active) if (!templates.has(key)) keep--;
    for (const [key, template] of templates) {
      if (!jumped && templates.size <= keep) break;
      if (active.has(key) || (!jumped && template.tile)) continue;
      templates.delete(key);
      if (template.tile) {
        template.tile.remove();
        state.rowTilesLeft++;
      }
    }
  }

  // Some fonts exceed the row by a pixel even though all digits have the
  // same advance. Check repeated digits for kerning and measure the ink at
  // both ends: e.g. a final "4" can be wider than its advance in Firefox.
  function measureDigitBounds(draw, sample, box, advance) {
    const probes = [];
    try {
      for (let i = 0; i < 10; ++i) {
        const node = sample.cloneNode(false);
        node.textContent = String(i).repeat(4);
        probes.push(node);
        draw.appendChild(node);
      }
      const left = [], right = [];
      for (const node of probes) {
        const b = node.getBBox(), length = node.getComputedTextLength();
        if (!(b.width > 0 && length > 0) || Math.abs(length - advance * 4) > 0.01
            || b.y !== box.y || b.height !== box.height) return null;
        left.push(Math.max(0, -b.x - length / 2));
        right.push(Math.max(0, b.x + b.width - length / 2));
      }
      if (box.y >= 0 && box.y + box.height <= 20) return { left, right, transform: '' };
      const sy = Math.min(1, 18 / box.height);
      const dy = 10 - (box.y + box.height / 2) * sy;
      return { left, right, transform: 'matrix(1 0 0 ' + sy + ' 0 ' + dy + ')' };
    } finally {
      for (const node of probes) node.remove();
    }
  }

  const DIGIT_PAIRS = Array.from({ length: 100 }, (_, i) => String(i).padStart(2, '0'));

  // Measure the active SVG's own font once, not every number in a newly
  // visible screen. Non-tabular digits still need the exact fit.
  function measureBusLabel(draw, label, array = false, forStrip = false) {
    if (label.getAttribute('text-anchor') !== 'middle' || label.getAttribute('y') !== '15') return null;
    const sample = label.cloneNode(false);
    sample.removeAttribute('transform');
    sample.removeAttribute('textLength');
    sample.removeAttribute('lengthAdjust');
    sample.setAttribute('x', '0');
    const prefix = '0123456789.+- ';
    sample.textContent = array ? 'arr' : prefix + DIGIT_PAIRS.join(' ');
    draw.appendChild(sample);
    try {
      const box = sample.getBBox();
      // A baseline offset can push an otherwise fitting number outside
      // the lane. Genuinely oversized fonts still need per-label fitting.
      if (!(box.height > 0) || box.height > 20) return null;
      if (array) {
        const overflow = box.y < 0 || box.y + box.height > 20;
        if (!(box.width > 0) || (overflow && !forStrip)) return null;
        return { arrayExtent: 2 * Math.max(-box.x, box.x + box.width),
          transform: overflow ? labelTransform(box, 20, 0, 1, true) : null };
      }
      const widths = Array.from({ length: 10 }, (_, i) => sample.getSubStringLength(i, 1));
      const min = Math.min(...widths), max = Math.max(...widths);
      if (box.y < 0 || box.y + box.height > 20) {
        if (!(min > 0 && max - min < 0.001)) return null;
        const tall = measureDigitBounds(draw, sample, box, min);
        return tall && { min, max, tall };
      }
      if (!(min > 0 && max - min < 0.25)) return null;
      // Equal single-digit widths do not rule out kerning. In Helvetica,
      // "1111" fits a 30px cell even though four individual digits don't.
      let maxPairWidth = 0;
      const pairLoss = new Float64Array(100);
      let tabular = forStrip && min === max && Number.isInteger(min);
      const pairs = DIGIT_PAIRS.filter((pair, i) => {
        const actual = sample.getSubStringLength(prefix.length + i * 3, 2);
        if (actual !== min * 2) tabular = false;
        maxPairWidth = Math.max(maxPairWidth, actual);
        const loss = widths[pair[0]] + widths[pair[1]] - actual;
        pairLoss[i] = Math.max(0, loss);
        return Math.abs(loss) > 0.1;
      });
      // With whole-pixel advances three digits can fit a 30px cell exactly.
      // Check the actual ink overhang before sharing a text layout across cells.
      const bounds = tabular ? measureDigitBounds(draw, sample, box, min) : null;
      return { min, max, maxPairWidth, pairLoss, kerned: pairs.length ? new RegExp(pairs.join('|')) : null, bounds };
    } catch (_) {
      return null;
    } finally {
      sample.remove();
    }
  }

  // null requires exact layout, zero keeps the natural width, otherwise
  // return the target SVG textLength. Both new and recycled cells use it.
  function busNumberWidth(value, digits, width) {
    if (!digits || !PLAIN_NUMBER.test(value)) return null;
    if (digits.kerned?.test(value)) {
      if (!/^\d+$/.test(value)) return null;
      if (value.length === 2) return digits.maxPairWidth < width - 1.5 ? 0 : null;
      if (value.length === 3) return 2 * digits.maxPairWidth - digits.min < width - 1.5 ? 0 : null;
      // A pair like "11" need not force a layout of the whole window.
      // Deduct every possible contraction, including overlapping pairs.
      let advance = digits.min * value.length;
      for (let i = 1; i < value.length; ++i) {
        advance -= digits.pairLoss[Number(value.slice(i - 1, i + 1))];
      }
      return advance > width + 1 ? width : null;
    }
    const count = value.length - Number(value.includes('.')) - Number(value[0] === '-' || value[0] === '+');
    if (digits.tall) {
      if (count !== value.length) return null;
      const { left, right } = digits.tall;
      const advance = count * digits.min;
      const extent = advance + 2 * Math.max(left[value[0]], right[value[count - 1]]);
      if (Math.abs(extent - width) < 0.25) return null;
      return extent > width ? width * advance / extent : 0;
    }
    // Allow for rounding and glyph overhang. Signs and decimal points
    // only add width, so digits alone can establish overflow.
    if (count === value.length && count * digits.max < width - 1.5) return 0;
    return count * digits.min > width + 1.5 ? width : null;
  }

  function applyBusNumberWidth(text, width, digits, moving = true) {
    if (width == null) return false;
    if (width) fitNumberWidth(text, width, moving && !digits.tall);
    if (digits.tall && !text.parentNode?.__vwdBaseline) text.setAttribute('transform', digits.tall.transform);
    return true;
  }

  function fitBusNumber(text, value, digits, moving = true) {
    return applyBusNumberWidth(text, busNumberWidth(value, digits, text.__vwdDataWidth), digits, moving);
  }

  // Scrolling or editing a bus often changes only the text. Both the
  // renderer's plain tspan and a restored template's text node are safe here.
  function updatePlainLabels(row, labels, digits, period) {
    const { signal, draw } = row;
    const previousSignal = row.editedFrom || row.previousSignal;
    if (!previousSignal || rowTemplateKey(previousSignal) !== rowTemplateKey(signal)
        || !signal.data?.length || draw.__vwdDataOffset) return false;
    if (row.editedFrom) {
      // Same row and viewport: the rails, nodes and gaps are already in place.
      // Check the complete label set before touching any of the existing DOM.
      if (!Array.isArray(signal.data) || !Array.isArray(previousSignal.data)
          || previousSignal.data.length !== signal.data.length
          || !signal.data.every(plainBusToken) || !previousSignal.data.every(plainBusToken)) return false;
    } else if (!canTemplateRow(previousSignal, EDITOR_TEMPLATE_COLUMNS, period)) return false;
    const texts = draw.querySelectorAll('text');
    if (texts.length !== signal.data.length) return false;
    const values = [];
    for (const text of texts) {
      if (!text.__vwdDataWidth || text.hasAttribute('data-parameter-hint')) return false;
      const value = plainLabelNode(text);
      if (!value || value.data !== previousSignal.data[values.length]) return false;
      values.push(value);
    }
    row.texts = texts;
    values.forEach((value, i) => {
      if (value.data === signal.data[i]) return;
      value.data = signal.data[i];
      const text = texts[i];
      const width = value.parentNode === text ? busNumberWidth(value.data, digits, text.__vwdDataWidth) : null;
      // Large jumps change thousands of strings on the same fixed grid.
      // Retain the fit only if the width and the positioning mode still match.
      if (width && Number(text.getAttribute('textLength')) === width
          && (digits.tall ? (text.parentNode.__vwdBaseline || text.getAttribute('transform')) === digits.tall.transform
            : text.__vwdNumberX != null)) return;
      if (text.__vwdNumberX != null) {
        text.setAttribute('x', text.__vwdNumberX);
        text.__vwdNumberX = null;
      }
      text.removeAttribute('transform');
      // A shorter value in a reused cell must regain its natural width.
      if (text.hasAttribute('textLength')) {
        text.removeAttribute('textLength');
        text.removeAttribute('lengthAdjust');
      }
      if (!applyBusNumberWidth(text, width, digits)) labels.push(text);
    });
    return true;
  }

  // Learn the two half-cycle glyphs from WaveDrom itself. Only simple
  // bands with a fixed grid can be keyed by predecessor and current token.
  // Never retain the full source row, label values or a viewport history.
  function bandGlyphs(state, wave, rendered) {
    const pairs = state.bandPairs ||= new Map();
    const refs = rendered || [];
    let previous = '';
    for (let i = 0; i < wave.length; i++) {
      const token = wave[i], key = previous + token;
      // The clock pair can depend on the level before it (e.g. Hp.).
      // A continuation repeats that exact pair, not a generic p/n cycle.
      if (token === '.' && /[pPnN]/.test(previous)) {
        if (!rendered) refs.push(refs[i * 2 - 2], refs[i * 2 - 1]);
        continue;
      }
      if (rendered) {
        if (!pairs.has(key)) pairs.set(key, [rendered[i * 2], rendered[i * 2 + 1]]);
      } else {
        const pair = pairs.get(key);
        if (!pair) return null;
        refs.push(pair[0], pair[1]);
      }
      if (token !== '.') previous = token;
    }
    return refs;
  }

  const SIMPLE_BAND = /^(?:[01xzpnPNhlHL][01xzpnPNhlHL.]*|[=2-9][=2-9.]*)$/;

  function restorePannedBand(row, labels, state) {
    const { signal, previousSignal } = row;
    if (!previousSignal || !state.bandPairs || signal._vwdLeadingGap || previousSignal._vwdLeadingGap
        || previousSignal.wave?.includes('|') || !SIMPLE_BAND.test(signal.wave)) return false;
    const refs = bandGlyphs(state, signal.wave);
    if (!refs) return false;
    return drawSimpleBand(row, refs, 1, labels);
  }

  // Plain buses use one transition followed by flat half-cell glyphs.
  function busGlyphs(wave, scale) {
    const refs = [];
    let previous;
    for (const token of wave) {
      const color = token === '.' ? previous : token === '=' ? '2' : token;
      const flat = color === 'x' ? 'xxx' : 'vvv-' + color;
      if (!previous || token === '.' || (previous === 'x' && color === 'x')) refs.push(flat);
      else if (color === 'x') refs.push('vmx-' + previous);
      else if (previous === 'x') refs.push('xmv-' + color);
      else refs.push('vmv-' + previous + '-' + color);
      for (let i = 1; i < 2 * scale; i++) refs.push(flat);
      previous = color;
    }
    return refs;
  }

  function drawScreenshotBus(draw, signal, scale) {
    draw.__vwdPeriod = 1;
    if (!drawSimpleBand({ draw, signal }, busGlyphs(signal.wave, scale), scale)) return false;
    draw.setAttribute(ALIGNED_ATTRIBUTE, '1');
    return true;
  }

  function drawSimpleBand(row, refs, scale, labels) {
    const { draw, signal } = row;
    const bus = DATA_STABLE_RE.test(refs[0]);
    const restored = bus ? batchDataBand(draw, null, refs) : batchLogicBand(draw, null, refs);
    if (!restored) return false;
    draw.__vwdDataOffset = 0;
    draw.__vwdShapeWidth = refs.length * 20;
    row.texts = [];
    if (bus && signal.data?.length) {
      restoreShortLabels(draw, row.texts, signal.data.length, signal.data);
      let start = 0;
      for (const text of row.texts) {
        let end = start + 1;
        while (signal.wave[end] === '.') end++;
        const area = labelArea(start * 40 * scale, end * 40 * scale);
        text.setAttribute('x', String(area.x));
        text.__vwdDataWidth = area.width;
        if (labels) labels.push(text);
        start = end;
      }
    }
    return true;
  }

  function groupBusLabels(draw, band = draw.firstElementChild) {
    const strip = document.createElementNS(SVG_NS, 'g');
    // Selection rectangles follow the labels and must stay in grid coordinates.
    while (band.nextElementSibling?.localName === 'text') strip.appendChild(band.nextElementSibling);
    draw.insertBefore(strip, band.nextSibling);
    return strip;
  }

  // A tall font can give every cell the same vertical correction. Move it
  // once per strip on a pan, without combining the individual hit targets.
  function syncBusBaseline(strip, row, digits) {
    if (strip?.__vwdLabelOffset == null || strip.__vwdSampleCells) return;
    const current = strip.__vwdBaseline || null;
    const { draw, signal, previousSignal, pan } = row;
    const count = signal.data?.length;
    const share = digits?.tall && pan && (current || Math.abs(pan) < count / 2)
      && signal.scope?.importPreset && !signal.scope.arrayGroup && Array.isArray(signal.data) && count >= 16
      && count === signal.wave?.length && signal.wave === previousSignal?.wave
      && draw.__vwdShapeWidth === count * 40 && draw.__vwdRenderContext?.dataIndices?.length === count
      && signal.data.every(value => typeof value === 'string' && busNumberWidth(value, digits, 30) != null);
    const next = share && (!current || current === digits.tall.transform) ? digits.tall.transform : null;
    if (next === current) return;
    const cells = Array.from(strip.children);
    if (next && (cells.length !== count || cells.some(text => text.__vwdDataWidth !== 30
        || text.getAttribute('transform') !== next))) return;
    // Restore local transforms before an edit, a gap, or a label that
    // needs its own measurement. The horizontal offset belongs to the strip.
    for (const text of cells) {
      if (next) text.removeAttribute('transform');
      else text.setAttribute('transform', current);
    }
    strip.__vwdBaseline = next;
    positionBusStrip(strip, strip.__vwdLabelOffset);
  }

  function positionBusStrip(strip, offset) {
    strip.__vwdLabelOffset = offset;
    strip.setAttribute('transform', 'translate(' + -offset + ')' + (strip.__vwdBaseline ? ' ' + strip.__vwdBaseline : ''));
  }

  function panLabelMetrics(draw, signal, text) {
    if (!draw.isConnected) return null;
    const state = draw.ownerSVGElement.__vwdRowRenderState;
    const array = !!signal.scope?.arrayGroup;
    const key = array ? 'arrayLabelMetrics' : 'busDigits';
    if (state[key] === undefined) state[key] = measureBusLabel(draw, text, array);
    return state[key];
  }

  function positionBusLabel(text, x, metrics, labels) {
    text.__vwdNumberX = null;
    text.setAttribute('x', String(x));
    text.removeAttribute('transform');
    text.removeAttribute('textLength');
    text.removeAttribute('lengthAdjust');
    const value = text.textContent;
    if (text.firstElementChild && !plainLabelNode(text)) {
      labels.push(text);
    } else if (metrics?.arrayExtent && value === 'arr') {
      // Only the token is shared. A gap can narrow a single cell.
      const sx = text.__vwdDataWidth / metrics.arrayExtent;
      if (sx < 1) text.setAttribute('transform', 'matrix(' + sx + ' 0 0 1 ' + x * (1 - sx) + ' 0)');
    } else if (!fitBusNumber(text, value, metrics)) labels.push(text);
  }

  // A held value spans several columns, including any gap masks. Only
  // its visible part contributes to label placement at the window edges.
  function busRunLayout(signal, cell, bands) {
    const key = 'runs:' + cell + ':' + rowTemplateKey(signal);
    const shared = bands?.get(key);
    if (shared) return shared;
    const areas = [], gaps = [];
    const { wave } = signal;
    for (let start = 0; start < wave.length;) {
      const firstGap = gaps.length;
      if (!start && signal._vwdLeadingGap) gaps.push(cell / 2);
      let end = start + 1;
      while (wave[end] === '.' || wave[end] === '|') {
        if (wave[end] === '|') gaps.push((end + 0.5) * cell);
        end++;
      }
      if (wave[start] !== 'x') areas.push(labelArea(start * cell, end * cell, gaps.length > firstGap ? gaps.slice(firstGap) : null));
      start = end;
    }
    const layout = { areas, gaps };
    bands?.set(key, layout);
    return layout;
  }

  function moveBusGaps(group, positions) {
    while (group.childElementCount > positions.length) group.lastElementChild.remove();
    positions.forEach((x, i) => {
      let marker = group.children[i];
      if (!marker) {
        marker = document.createElementNS(SVG_NS, 'use');
        marker.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', '#gap');
        group.appendChild(marker);
      }
      marker.setAttribute('transform', 'translate(' + x + ')');
    });
  }

  // Count labels entirely outside the overlap. A run clipped on the
  // left is still visible when the new window starts on a continuation.
  function droppedBusLabels(wave, columns) {
    let count = 0, data = false;
    for (let i = 0; i <= columns; i++) {
      if (wave[i] === '.' || wave[i] === '|') continue;
      if (data) count++;
      data = wave[i] !== 'x';
    }
    return count;
  }

  function replaceBusBand(draw, wave, cell, period, bands, previous) {
    const key = cell + ':' + wave;
    const shared = bands?.get(key);
    draw.__vwdPeriod = period;
    if (shared) {
      if (previous) previous.replaceWith(shared.cloneNode(true));
      else draw.replaceChildren(shared.cloneNode(true));
    } else {
      if (!batchDataBand(draw, null, busGlyphs(wave.replace(/\|/g, '.'), cell / 40), previous)) return false;
      bands?.set(key, draw.firstElementChild);
    }
    return true;
  }

  // A single unknown in a dense array shifts every subsequent data index.
  // Preserve the labels already at the right x and recycle only the holes.
  function reuseArrayPositions(row, strip, areas, labels) {
    const offset = strip.__vwdLabelOffset;
    const metrics = panLabelMetrics(row.draw, row.signal, strip.firstElementChild);
    if (!metrics?.arrayExtent) return false;
    const available = new Map();
    for (const text of strip.children) {
      const x = Number(text.getAttribute('x'));
      if (!Number.isFinite(x) || available.has(x) || text.textContent !== 'arr') return false;
      available.set(x, text);
    }
    const texts = areas.map(area => {
      const x = area.x + offset;
      const match = available.get(x);
      if (match?.__vwdDataWidth !== area.width) return null;
      available.delete(x);
      return match;
    });
    // With little overlap a linear rewrite is cheaper than DOM reordering.
    if ((strip.childElementCount - available.size) * 4 < areas.length * 3) return false;
    const spare = Array.from(available.values());
    for (let i = texts.length - 1; i >= 0; i--) {
      if (texts[i]) continue;
      const text = spare.pop() || strip.firstElementChild.cloneNode(true);
      text.__vwdDataWidth = areas[i].width;
      positionBusLabel(text, areas[i].x + offset, metrics, labels);
      strip.insertBefore(text, texts[i + 1] || null);
      texts[i] = text;
    }
    for (const text of spare) text.remove();
    row.texts = texts;
    return true;
  }

  // After a page jump there may be no shared columns, or even no old
  // labels. Keep the strip but lay out every visible change point anew.
  function redrawSampledBus(row, labels, bands) {
    const { draw, signal, previousSignal } = row;
    const pattern = signal.scope?.arrayGroup ? ARRAY_BUS_RE : SAMPLED_BUS_RE;
    if (!row.pan || !signal.scope || !signal.data?.length || draw.__vwdClipX || draw.__vwdDataOffset
        || (!signal.scope.arrayGroup && draw.__vwdRenderContext?.dataIndices?.length !== 0)
        || previousSignal?.wave?.length !== signal.wave.length
        || !pattern.test(previousSignal.wave) || !pattern.test(signal.wave)) return false;
    const cell = draw.__vwdShapeWidth / signal.wave.length;
    if (!(cell >= 40 && Number.isSafeInteger(cell / 40))) return false;
    const { areas, gaps } = busRunLayout(signal, cell, bands);
    let gap;
    if (gaps.length || previousSignal._vwdLeadingGap || previousSignal.wave.includes('|')) {
      gap = draw.ownerSVGElement.getElementById(draw.id.replace('wavelane_draw_', 'wavegap_'));
      if (!gap) return false;
    }
    const band = draw.firstElementChild;
    const next = band?.nextElementSibling;
    const strip = next?.__vwdLabelOffset != null ? next : document.createElementNS(SVG_NS, 'g');
    if (!replaceBusBand(draw, signal.wave, cell, 1, bands, strip === next ? band : null)) return false;
    if (gap) moveBusGaps(gap, gaps);
    if (strip === next && strip.firstElementChild && signal.scope.arrayGroup && previousSignal.scope?.arrayGroup
        && areas.length * 4 >= signal.wave.length * 3 && reuseArrayPositions(row, strip, areas, labels)) return true;
    strip.__vwdLabelOffset = 0;
    strip.removeAttribute('transform');
    const texts = row.texts = Array.from(strip.children);
    restoreShortLabels(strip, texts, signal.data.length, signal.data, true);
    if (strip !== next) draw.appendChild(strip);
    const metrics = panLabelMetrics(draw, signal, texts[0]);
    texts.forEach((text, i) => {
      text.__vwdDataWidth = areas[i].width;
      positionBusLabel(text, areas[i].x, metrics, labels);
    });
    return true;
  }

  // The left edge of a window replaces a clipped continuation with the
  // value it carries. Compare the rest of the overlap including gap masks.
  function sameArraySpan(from, to, shift) {
    if (!from.startsWith(to.slice(1, to.length - shift), shift + 1)) return false;
    while (from[shift] === '.' || from[shift] === '|') shift--;
    return from[shift] === to[0];
  }

  // All array labels say "arr". Repeated layouts can move less than the
  // actual columns; the coloured band and edit slots still use the new row.
  function arrayLabelPan(previous, next, pan) {
    const from = previous.replace(/[2-9]/g, '=');
    const to = next.replace(/[2-9]/g, '=');
    if (from === to) return 0;
    const limit = Math.min(Math.abs(pan), to.length / 2);
    for (let shift = 1; shift < limit; shift++) {
      if (sameArraySpan(from, to, shift)) return shift;
      if (sameArraySpan(to, from, shift)) return -shift;
    }
    return pan;
  }

  // Move overlapping labels as a strip. The column delta determines its
  // translation, but source indices determine how many labels enter or leave.
  function panBusLabels(row, labels, bands, period) {
    const { draw, signal, previousSignal } = row;
    if (row.pan == null || !previousSignal) return false;
    const count = signal.wave.length;
    const previousCount = previousSignal.wave?.length;
    const resize = previousCount !== count;
    if (!row.pan && !resize) return false;
    // Use the rendered width: the same period can span different numbers
    // of half-cell glyphs under horizontal scaling.
    const cell = draw.__vwdShapeWidth / previousCount;
    if (!(cell >= 20 && Number.isSafeInteger(cell / 20))) return false;
    const indices = draw.__vwdRenderContext?.dataIndices;
    const before = previousSignal.data?.length, after = signal.data.length;
    // Logic cells in an array are also labelled, but never consume data indices.
    const localSlots = indices?.length === 0 || !!signal.scope?.arrayGroup;
    const pattern = signal.scope?.arrayGroup ? ARRAY_BUS_RE : localSlots ? SAMPLED_BUS_RE : /^[=2-9][=2-9.|]*$/;
    // Short pans already share most of their columns. Only search for a
    // matching array layout when the regular overlap would be too small.
    const widePan = Math.abs(row.pan) >= count / 2;
    const array = signal.scope?.arrayGroup && previousSignal.scope?.arrayGroup;
    if ((widePan && !array) || !before || draw.__vwdClipX || draw.__vwdDataOffset
        || !pattern.test(signal.wave) || !pattern.test(previousSignal.wave)
        || !canTemplateRow(previousSignal, EDITOR_TEMPLATE_COLUMNS, period)) return false;
    const variable = before !== previousCount || after !== count || previousSignal._vwdLeadingGap || signal._vwdLeadingGap;
    if (resize && (period !== 1 || localSlots || variable)) return false;
    let pan = row.pan;
    if (!variable && array) {
      // Identical labels filling every column can stay in screen coordinates.
      pan = 0;
    } else if (widePan) {
      if (period !== 1) return false;
      pan = arrayLabelPan(previousSignal.wave, signal.wave, pan);
      if (Math.abs(pan) >= count / 2) return false;
    }
    if (!localSlots && indices?.length !== after) return false;
    let band = draw.firstElementChild;
    if (period !== 1) {
      // A non-unit bus can use several SVG glyphs instead of a single band.
      if (draw.__vwdPeriod !== period) return false;
      while (band?.nextElementSibling && band.nextElementSibling.localName !== 'text'
          && band.nextElementSibling.__vwdLabelOffset == null) band = band.nextElementSibling;
    } else if (band?.localName !== 'g') return false;
    if (!band) return false;
    let strip = band.nextElementSibling;
    if (!strip) return false;
    const nextOffset = (strip.__vwdLabelOffset || 0) + pan * cell;
    const rebase = Math.abs(nextOffset) > 16384;
    const offset = rebase ? 0 : nextOffset;
    const fresh = strip.__vwdLabelOffset == null;
    if (fresh) {
      // A retained parameter label keeps its source slot, hint and colour.
      // Recycled slots are decorated again by bindWaveDataTexts.
      const firstIndex = Number(strip.getAttribute('data-vwd-data-index'));
      let text = strip;
      for (let i = 0; i < before; i++, text = text.nextElementSibling) {
        if (text?.localName !== 'text' || !text.__vwdDataWidth
            || (!variable && (text.__vwdDataWidth !== cell - 10 || Number(text.__vwdNumberX ?? text.getAttribute('x')) !== (i + 0.5) * cell))
            || text.textContent !== previousSignal.data[i]
            || (text.hasAttribute('data-parameter-hint') && text.dataset.vwdDataIndex !== String(firstIndex + i))) return false;
      }
      if (text && !text.classList.contains('wave-col-highlight')) return false;
    } else if (strip.childElementCount !== before) return false;
    // At the right end the buffered window can shrink or grow while
    // panning. Retain the intersection in the original column coordinates.
    let keep = pan === 0 ? Math.min(before, after) : pan > 0 ? before - pan : after + pan;
    let layout, gap;
    if (resize && (keep < 1 || keep > Math.min(before, after))) return false;
    let metrics = draw.ownerSVGElement.__vwdRowRenderState.busDigits;
    if (resize && after > keep && metrics === undefined) {
      metrics = panLabelMetrics(draw, signal, fresh ? strip : strip.firstElementChild);
    }
    if (variable || (localSlots && pan)) {
      const first = fresh ? strip : strip.firstElementChild;
      const sourceIndex = first.getAttribute('data-vwd-data-index');
      if (sourceIndex == null) return false;
      // Imported change points have no global data indices.
      let delta = pan;
      if (!localSlots) delta = indices[0] - Number(sourceIndex);
      else if (variable) delta = pan > 0 ? droppedBusLabels(previousSignal.wave, pan) : -droppedBusLabels(signal.wave, -pan);
      keep = pan > 0 ? before - delta : after + delta;
      if (!Number.isInteger(keep) || keep < 1 || keep > Math.min(before, after)) return false;
      for (let j = 0; j < keep; j++) {
        if (previousSignal.data[j + Math.max(0, delta)] !== signal.data[j + Math.max(0, -delta)]) return false;
      }
      if (variable) layout = busRunLayout(signal, cell, bands);
      if (layout?.gaps.length || previousSignal._vwdLeadingGap || previousSignal.wave.includes('|')) {
        gap = draw.ownerSVGElement.getElementById(draw.id.replace('wavelane_draw_', 'wavegap_'));
        if (!gap) return false;
      }
      metrics = panLabelMetrics(draw, signal, first);
    }
    if (signal.wave !== previousSignal.wave) {
      if (band !== draw.firstElementChild || band.localName !== 'g') return false;
      if (!replaceBusBand(draw, signal.wave, cell, period, bands, band)) return false;
      if (resize) draw.__vwdShapeWidth = count * cell;
      // Both paths replace the band. Its old sibling links are now empty.
      band = draw.firstElementChild;
    }
    if (gap) moveBusGaps(gap, layout.gaps);
    if (fresh) strip = groupBusLabels(draw, band);
    if (!pan && !variable && !resize) {
      if (fresh) strip.__vwdLabelOffset = 0;
      row.texts = strip.children;
      row.retainedLabels = true;
      return true;
    }
    // Clear the clipped slot before it can be moved or cloned to the right.
    if (previousSignal._vwdLeadingGap) strip.firstElementChild.removeAttribute('visibility');
    positionBusStrip(strip, offset);
    // With a fixed left edge, resize only the right end of the strip.
    const removeLeft = pan > 0;
    const appendRight = pan >= 0;
    row.firstSlot = appendRight ? keep : 0;
    row.texts = [];
    for (let i = 0; i < before - after; i++) {
      (removeLeft ? strip.firstElementChild : strip.lastElementChild).remove();
    }
    for (let i = 0; i < after - keep; i++) {
      let text = appendRight ? strip.firstElementChild : strip.lastElementChild;
      if (i >= before - keep) text = text.cloneNode(false);
      const slot = appendRight ? keep + i : after - keep - 1 - i;
      text.textContent = signal.data[slot];
      const area = layout?.areas[slot];
      text.__vwdDataWidth = area ? area.width : cell - 10;
      positionBusLabel(text, offset + (area ? area.x : (slot + 0.5) * cell), metrics, labels);
      strip.insertBefore(text, appendRight ? null : strip.firstChild);
      row.texts[slot - row.firstSlot] = text;
    }
    if (signal._vwdLeadingGap && layout?.areas[0]?.gapOnly) strip.firstElementChild.setAttribute('visibility', 'hidden');
    // For an ordinary array slice, overlapping labels keep the same
    // absolute data index (or -1 for a logic cell). Sparse indices are
    // window-relative, and a layout reused across a jump is not an overlap.
    if (localSlots && (!indices?.length || widePan)) {
      row.firstSlot = 0;
      row.texts = strip.children;
    }
    if (rebase || variable) {
      // Only the two clipped runs can change width. Occasionally reset
      // every retained coordinate to avoid precision loss on long pans.
      const start = pan > 0 ? 0 : after - keep;
      const step = rebase ? 1 : Math.max(1, keep - 1);
      for (let i = start; i < start + keep; i += step) {
        const text = strip.children[i], area = layout?.areas[i];
        const x = offset + (area ? area.x : (i + 0.5) * cell);
        if (area && area.width === text.__vwdDataWidth && x === Number(text.__vwdNumberX ?? text.getAttribute('x'))) continue;
        text.__vwdDataWidth = area ? area.width : cell - 10;
        positionBusLabel(text, x, metrics, labels);
      }
    }
    return true;
  }

  // Keep the untouched middle of each dense row out of SVG text layout on a short pan.
  const SAMPLE_GROUP_SIZE = 8;

  function sampleEndGroup(strip, forward) {
    let tail = forward ? strip.lastElementChild : strip.firstElementChild;
    if (tail.childElementCount >= SAMPLE_GROUP_SIZE) {
      tail = tail.cloneNode(false);
      strip.insertBefore(tail, forward ? null : strip.firstChild);
    }
    return tail;
  }

  function slideSampleStrip(strip, row, transform, offset) {
    const { pan, signal: { data } } = row;
    const forward = pan > 0;
    strip.__vwdLabelOffset = offset;
    strip.setAttribute('transform', 'translate(' + -offset + ') ' + transform);
    row.firstSlot = forward ? data.length - pan : 0;
    row.texts = [];
    for (let i = 0; i < Math.abs(pan); ++i) {
      const head = forward ? strip.firstElementChild : strip.lastElementChild;
      const span = forward ? head.firstElementChild : head.lastElementChild;
      const tail = sampleEndGroup(strip, forward);
      const index = forward ? row.firstSlot + i : -pan - i - 1;
      span.firstChild.data = data[index];
      span.setAttribute('x', String(offset + index * 40 + 20));
      tail.insertBefore(span, forward ? null : tail.firstChild);
      if (!head.childElementCount) head.remove();
      row.texts[index - row.firstSlot] = span;
    }
  }

  // A change in viewport width can precede the first template of that size.
  // The existing strip already has a measured 40-unit grid. Keep its prefix.
  function resizeSampleStrip(strip, row, bands) {
    const { draw, signal: { wave, data }, previousSignal } = row;
    const count = previousSignal.wave.length;
    if (draw.__vwdClipX || draw.__vwdDataOffset || draw.__vwdShapeWidth !== 40 * count
        || strip.__vwdSampleCells.length !== count || draw.__vwdRenderContext?.dataIndices?.length !== data.length
        || !/^[=2-9]+$/.test(wave) || !replaceBusBand(draw, wave, 40, 1, bands, draw.firstElementChild)) return false;
    draw.__vwdShapeWidth = data.length * 40;
    for (let i = count; i > data.length; --i) {
      const tail = strip.lastElementChild;
      tail.lastElementChild.remove();
      if (!tail.childElementCount) tail.remove();
    }
    row.firstSlot = count;
    row.texts = [];
    for (let i = count; i < data.length; ++i) {
      const span = document.createElementNS(SVG_NS, 'tspan');
      span.setAttribute('x', strip.__vwdLabelOffset + i * 40 + 20);
      span.setAttribute('y', '15');
      span.textContent = data[i];
      sampleEndGroup(strip, true).appendChild(span);
      row.texts.push(span);
    }
    return true;
  }

  // Short tabular numbers can share a single transform, even across text groups.
  // Keep one independently positioned, clickable span per cycle.
  function restoreSampleStrip(row, template, state, previous, bands) {
    const { draw, signal } = row;
    const data = signal.data;
    const previousWave = previous && row.previousSignal?.wave;
    const resize = previousWave && row.pan === 0 && previousWave.length !== signal.wave.length;
    // A live strip remains valid after a resize or template eviction.
    // Only a new strip needs a cached layout of this exact width.
    const reuse = previousWave === signal.wave;
    if ((!reuse && !resize && (!template?.grouped || template.fitted)) || !signal.scope?.importPreset
        || signal.scope.arrayGroup || !data || data.length < 24 || data.length !== signal.wave.length
        || signal._vwdLeadingGap || row.previousSignal?._vwdLeadingGap || row.previousSignal?.wave?.includes('|')
        || !data.every(value => /^\d+$/.test(value))) return false;
    if (state.sampleDigits === undefined) {
      if (reuse || resize) return false;
      const skin = draw.ownerSVGElement.__vwdPreviewSkin;
      if (!skin?.isConnected) return false;
      state.sampleDigits = measureBusLabel(skin, template.draw.lastElementChild.firstElementChild, false, true);
      if (!state.sampleDigits?.tall && !state.sampleDigits?.bounds) state.sampleStrips = false;
    }
    const digits = state.sampleDigits;
    const bounds = digits?.tall || digits?.bounds;
    if (!bounds) return false;
    const { left, right } = bounds;
    if (data.some(value => {
      const extent = value.length * digits.min + 2 * Math.max(left[value[0]], right[value[value.length - 1]]);
      return digits.tall ? extent >= 29.75 : extent > 30;
    })) return false;
    if (resize) return resizeSampleStrip(previous, row, bands);
    if (!reuse && !template.sampleStrip) {
      const cells = template.draw.lastElementChild.children;
      if (cells.length !== data.length || template.widths.some((width, i) => width !== 30
          || Number(cells[i].getAttribute('x')) !== i * 40 + 20 || cells[i].hasAttribute('transform')
          || cells[i].hasAttribute('textLength') || cells[i].getAttribute('y') !== '15')) return false;
      const strip = document.createElementNS(SVG_NS, 'g');
      let group;
      if (bounds.transform) strip.setAttribute('transform', bounds.transform);
      for (const cell of cells) {
        if (!group || group.childElementCount >= SAMPLE_GROUP_SIZE) {
          group = cells[0].cloneNode(false);
          strip.appendChild(group);
        }
        const span = document.createElementNS(SVG_NS, 'tspan');
        span.setAttribute('x', cell.getAttribute('x'));
        span.setAttribute('y', '15');
        span.textContent = '0';
        group.appendChild(span);
      }
      template.sampleStrip = strip;
    }
    let strip = previous;
    if (!reuse) {
      strip = template.sampleStrip.cloneNode(true);
      strip.__vwdLabelOffset = 0;
      strip.__vwdSampleCells = strip.getElementsByTagName('tspan');
      draw.replaceChildren(template.draw.firstElementChild.cloneNode(true), strip);
      draw.__vwdShapeWidth = template.shapeWidth;
    } else {
      // Beyond a third of the strip, rebinding all values is cheaper than
      // moving spans between groups. The existing grid is still aligned.
      const movable = row.pan && !draw.__vwdClipX && !draw.__vwdDataOffset
        && draw.__vwdRenderContext?.dataIndices?.length === data.length;
      const offset = strip.__vwdLabelOffset + row.pan * 40;
      if (movable && Math.abs(row.pan) < data.length / 3 && Math.abs(offset) <= 16384) {
        slideSampleStrip(strip, row, bounds.transform, offset);
        return true;
      }
      // Only rebase a clipped grid or coordinates approaching the precision limit.
      if (strip.__vwdLabelOffset && (!movable || Math.abs(offset) > 16384)) {
        strip.__vwdLabelOffset = 0;
        if (bounds.transform) strip.setAttribute('transform', bounds.transform);
        else strip.removeAttribute('transform');
        let x = 20;
        for (const span of strip.__vwdSampleCells) {
          span.setAttribute('x', String(x));
          x += 40;
        }
      }
    }
    row.texts = strip.__vwdSampleCells;
    let i = 0;
    for (const group of strip.children) {
      for (let cell = group.firstElementChild; cell; cell = cell.nextElementSibling) {
        const value = data[i++];
        if (cell.firstChild.data !== value) cell.firstChild.data = value;
      }
    }
    return true;
  }

  function restoreRowTemplate(row, labels, bands) {
    const { draw, signal } = row;
    const state = draw.ownerSVGElement.__vwdRowRenderState;
    const period = Number(signal.period ?? 1);
    if (!state || state.source.config?.hbounds || Number(draw.getAttribute('data-vwd-data-height')) > 20) return false;
    const sibling = draw.firstElementChild?.nextElementSibling;
    const fontsReady = document.fonts?.status === 'loaded';
    if (row.editedFrom) {
      if (sibling?.__vwdBaseline) syncBusBaseline(sibling, row, null);
      if (updatePlainLabels(row, labels, null, period)) return true;
    }
    if (period !== 1 && (!row.pan || !row.previousSignal || !(period > 0 && Number.isInteger(period * 2))
        || !signal.data?.length || !/^[=2-9][=2-9.|]*$/.test(signal.wave))) return false;
    if (!canTemplateRow(signal, state.labelLimit, period)) return false;
    const dense = fontsReady && state.bindLane && state.rowTilesLeft != null
      && signal.data?.length >= (signal.scope?.arrayGroup ? 1 : 16);
    const templates = state.rowTemplates ||= new Map();
    const template = templates.get(rowTemplateKey(signal));
    const sampled = sibling?.__vwdSampleCells ? sibling : null;
    // Undo and font changes can restore fully drawn rows without rebuilding
    // the template that normally measures the font. Prime it on the first pan.
    if (dense && row.pan && !sampled && state.busDigits === undefined && signal.scope?.importPreset
        && !signal.scope.arrayGroup && !draw.hasAttribute('data-vwd-culled')) {
      const sample = sibling?.__vwdLabelOffset != null ? sibling.firstElementChild : sibling;
      if (sample?.localName === 'text' && sample.__vwdDataWidth && plainLabelNode(sample)) {
        panLabelMetrics(draw, signal, sample);
      }
    }
    if (state.busDigits?.tall || sibling?.__vwdBaseline) syncBusBaseline(sibling, row, dense && state.busDigits);
    // A wider number (e.g. 999 -> 1000) can require individually fitted
    // labels. Reuse them on short reverse pans instead of rebuilding the
    // entire strip each time the number crosses the viewport boundary.
    const keepFitted = !sampled && sibling?.__vwdLabelOffset != null
      && row.previousSignal?.wave === signal.wave && row.pan && Math.abs(row.pan) < signal.wave.length / 2;
    if (!keepFitted && state.sampleStrips && fontsReady && !row.editedFrom
        && restoreSampleStrip(row, template, state, sampled, bands)) return true;
    // A gap, long number or edit can require independent labels again.
    if (!sampled && dense && panBusLabels(row, labels, bands, period)) return true;
    if (!sampled && row.previousSignal && updatePlainLabels(row, labels, dense && state.busDigits, period)) return true;
    if (!sampled && period === 1 && fontsReady && state.bindLane && state.rowTilesLeft != null
        && redrawSampledBus(row, labels, bands)) return true;
    const { wave, data = [] } = signal;
    // Learned glyph pairs describe unit-period cells only. Other periods
    // can still reuse their own bounded row templates, including gap masks.
    if (!template && period === 1 && !(row.pan === 0 && dense) && restorePannedBand(row, labels, state)) return true;
    const needsGap = signal._vwdLeadingGap || wave.includes('|');
    // Editing an already drawn row can reuse a gap-free template over a
    // previous "|". Its mask lives outside the drawing we replace below.
    const replaceGap = needsGap || (template && state.loaded.has(row.index));
    const gap = replaceGap && draw.ownerSVGElement.getElementById(draw.id.replace('wavelane_draw_', 'wavegap_'));
    if (needsGap && !gap) return false;
    if (!template) {
      if (templates.size < rowTemplateLimit(wave.length)) {
        row.templates = templates;
        row.gap = gap;
      }
      return false;
    }
    // A tile has its own backing surface. Amortize that cost only for
    // shapes that occur frequently in this window.
    if (state.rowTilesLeft && template.tileWidth && --template.usesUntilTile === 0) {
      tileRepeatedRow(draw.ownerSVGElement, template);
      template.tileWidth = 0;
      state.rowTilesLeft--;
    }
    const copy = template.draw.cloneNode(true);
    if (template.grouped) copy.lastElementChild.__vwdLabelOffset = 0;
    row.texts = copy.querySelectorAll('text');
    const defer = template.trailingLabels && fontsReady;
    if ((dense || defer) && state.busDigits === undefined) {
      const probe = draw.isConnected ? draw : defer && draw.ownerSVGElement.__vwdPreviewSkin;
      if (probe?.isConnected) state.busDigits = measureBusLabel(probe, row.texts[0]);
    }
    const digits = (dense || defer) && state.busDigits;
    let deferred = false;
    row.texts.forEach((text, i) => {
      text.__vwdDataWidth = template.widths[i];
      const value = text.firstChild;
      const origin = template.origins?.[i];
      if (template.fitted && fontsReady && value.data === data[i]) {
        if (origin != null) text.__vwdNumberX = origin;
        return;
      }
      if (origin != null) text.setAttribute('x', origin);
      value.data = data[i];
      text.removeAttribute('transform');
      if (text.hasAttribute('textLength')) {
        text.removeAttribute('textLength');
        text.removeAttribute('lengthAdjust');
      }
      // Fitting the edges and names forces SVG layout. Keep predictable
      // numbers offscreen for those passes; measure uncertain labels in place.
      if (!fitBusNumber(text, value.data, digits, !defer)) labels.push(text);
      else if (defer) {
        text.remove();
        deferred = true;
      }
    });
    if (deferred) state.deferRowLabels(draw, row.texts);
    draw.replaceChildren(copy);
    draw.__vwdShapeWidth = template.shapeWidth;
    if (needsGap) gap.replaceChildren(...Array.from(template.gap.cloneNode(true).childNodes));
    else if (gap?.firstChild) gap.replaceChildren();
    return true;
  }

  // Keep text and gap masks independent. Only share the static strokes when
  // an editor template is reused, never the original editable lane or its IDs.
  function tileRepeatedRow(svg, template) {
    const width = template.tileWidth;
    const fragment = template.draw;
    const tile = document.createElementNS(SVG_NS, 'pattern');
    tile.id = 'vwd-row-tile-' + (++clipSequence);
    tile.setAttribute('patternUnits', 'userSpaceOnUse');
    // Match WaveDrom's half-pixel origin and allow for the outer strokes.
    tile.setAttribute('x', '-1.5');
    tile.setAttribute('y', '-1.5');
    tile.setAttribute('width', String(width + 3));
    tile.setAttribute('height', '23');
    const content = document.createElementNS(SVG_NS, 'g');
    content.setAttribute('transform', 'translate(1.5 1.5)');
    for (const node of Array.from(fragment.children)) {
      if (node.localName !== 'text') content.appendChild(node);
    }
    tile.appendChild(content);
    waveDefs(svg).appendChild(tile);
    template.tile = tile;
    const shape = document.createElementNS(SVG_NS, 'rect');
    shape.setAttribute('x', '-0.5');
    shape.setAttribute('y', '-0.5');
    shape.setAttribute('width', String(width + 1));
    shape.setAttribute('height', '21');
    shape.setAttribute('fill', 'url(#' + tile.id + ')');
    shape.setAttribute('stroke', 'none');
    fragment.prepend(shape);
  }

  function rememberRowTemplate({ draw, signal, templates, gap }, fitted, copies = 0) {
    if (!templates || templates.size >= rowTemplateLimit(signal.wave.length)) return;
    const key = rowTemplateKey(signal);
    if (templates.has(key)) return;
    const texts = Array.from(draw.querySelectorAll('text'));
    if (texts.length !== (signal.data?.length || 0) || texts.some((text, i) =>
      !text.__vwdDataWidth || plainLabelNode(text)?.data !== signal.data[i])) return;
    // Plain labels need no nested tspan. Keep each text element
    // addressable for measurement, parameter decoration and inline edits.
    const fragment = document.createDocumentFragment();
    const groupedAtOrigin = draw.lastElementChild?.__vwdLabelOffset === 0;
    for (const child of groupedAtOrigin ? [draw.firstElementChild, ...texts] : draw.childNodes) {
      if (child.localName === 'text') {
        const label = child.cloneNode(false);
        label.textContent = child.textContent;
        fragment.appendChild(label);
      } else fragment.appendChild(child.cloneNode(true));
    }
    // Only an arrow on the leading glyph can overhang the left tile edge.
    const tileWidth = draw.__vwdShapeWidth <= 4096 && fragment.childElementCount - texts.length >= 20
      && !/^[PN]clk$/.test(getHref(draw.firstElementChild)) ? draw.__vwdShapeWidth : 0;
    // Initial projection already knows the number of copies. For scrolling
    // and edits wait for the same threshold before allocating a surface.
    const usesUntilTile = copies >= 3 ? 1 : 3;
    // Group once in the detached template. Moving thousands of live text
    // nodes on the first wheel event would invalidate their entire layout.
    const grouped = groupedAtOrigin || (!tileWidth && texts.length >= 16 && texts.length === signal.wave.length
      && draw.ownerSVGElement.__vwdRowRenderState?.rowTilesLeft != null
      && fragment.firstElementChild?.localName === 'g' && fragment.childElementCount === texts.length + 1
      && texts.every((text, i) => text.__vwdDataWidth === 30 && Number(text.__vwdNumberX ?? text.getAttribute('x')) === i * 40 + 20));
    if (grouped) groupBusLabels(fragment);
    // Only a trailing block of plain single-line labels can be reattached
    // as a whole. Test the template once, not every copy of the row.
    const firstLabel = draw.childElementCount - texts.length;
    const trailingLabels = !!draw.ownerSVGElement?.__vwdRowRenderState?.deferRowLabels && texts.length >= 16
      && texts.every((text, i) => text === draw.children[firstLabel + i]
        && text.getAttribute('text-anchor') === 'middle' && text.getAttribute('y') === '15');
    templates.set(key, { draw: fragment, gap: gap && gap.cloneNode(true), fitted, grouped, tileWidth, usesUntilTile, trailingLabels,
      origins: texts.some(text => text.__vwdNumberX != null) ? texts.map(text => text.__vwdNumberX) : null,
      shapeWidth: draw.__vwdShapeWidth, widths: texts.map(text => text.__vwdDataWidth) });
  }

  function cacheVisibleRow(draw, signal, copies) {
    if (draw.__vwdFitOnReveal) return;
    const svg = draw.ownerSVGElement;
    const needsGap = signal._vwdLeadingGap || signal.wave.includes('|');
    const gap = needsGap && svg.getElementById(draw.id.replace('wavelane_draw_', 'wavegap_'));
    if (needsGap && !gap) return;
    const templates = svg.__vwdRowRenderState.rowTemplates ||= new Map();
    rememberRowTemplate({ draw, signal, templates, gap }, false, copies);
  }

  function alignRows(rows, labels = [], initialLayout = false, edgeLabels) {
    // Measuring one row after each DOM insertion forces a layout of every
    // visible SVG use. Finish all geometry writes before the first getBBox.
    for (const row of rows) alignRow(row.draw, row.signal, labels, row.pendingDraw, row.pan);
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
    const bands = rows.map(({ top, offset, added, before = 20 }) => ({ top, offset, added, before }));
    return function (y) {
      let low = 0, high = bands.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (bands[middle].top <= y) low = middle + 1;
        else high = middle;
      }
      const row = bands[low - 1];
      if (!row) return y;
      return y + row.offset + Math.min(row.before, y - row.top) * row.added / row.before;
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

  function refreshWaveArcs(svg, source, rendered, slots, renderIndex) {
    const current = svg.querySelector('[id^="wavearcs_"]');
    const next = rendered.querySelector('[id^="wavearcs_"]');
    if (!current || !next) throw new Error('Missing WaveDrom edge group');
    // Keep the aligned parent above the gap masks; replace only its content.
    current.replaceChildren(...Array.from(next.childNodes));
    const labels = collectEdgeLabels(svg, source);
    // Only the two endpoints define the scale of an individual curve.
    // Map their centres from the compact fragment directly to the live
    // lanes, including any extra height from multiline labels.
    const centers = new Map();
    for (const [index, slot] of slots) {
      const node = svg.__vwdRowRenderState.rows[index].node;
      if (!node || !/[^.]/.test(node)) continue;
      const lane = rendered.getElementById('wavelane_' + slot + '_' + renderIndex);
      const { draw, height } = svg.__vwdCullingRows[index];
      const from = localTransform(lane).f + 10;
      const to = localTransform(draw.parentNode).f + height / 2;
      if (from !== to) centers.set(from, to);
    }
    if (centers.size) layoutMultilineArcs(svg, labels, y => centers.get(y) ?? y);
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
      const strip = draw?.lastElementChild;
      const texts = strip?.__vwdLabelOffset != null ? Array.from(strip.__vwdSampleCells || strip.children)
        : draw ? Array.from(draw.children).filter(function (child) { return child.localName === 'text'; }) : [];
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
    if (svg.closest('#wave-container, .wave-document-preview')) {
      svg.__vwdStretchedGlyphs = new Map();
    } else {
      svg.querySelectorAll('defs path, defs line, defs polyline, defs polygon, defs rect').forEach(lockStroke);
    }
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
      const name = row.lane.__vwdDeferredName?.name || row.lane.querySelector('text.info');
      if (name) {
        name.setAttribute('y', String(Number(name.getAttribute('y')) + row.added / 2));
        delete name.__vwdNameBounds;
      }
    });
    rows.forEach(function (row) {
      const gap = gapsByDrawId.get(row.draw?.id);
      if (!gap) return;
      // The gap glyph spans y=-2..22. Keep its two-unit overhang on both sides.
      const scale = (row.height + 4) / 24;
      const shift = row.offset + 2 * (scale - 1);
      appendTransform(gap, 'translate(0 ' + shift + ') scale(1 ' + scale + ')');
    });
    resizeWaveFrame(svg, rows, extra, edgeLabels);
    return rows;
  }

  // Changing the root viewport reshapes every SVG text node in Chromium.
  // On dense 1:1 editor views, let the dedicated display block reserve space
  // for overflow. The SVG and its display block are always parked together.
  function canExtendWaveDisplay(svg) {
    const state = svg.__vwdRowRenderState;
    const geometry = svg.__vwdCullingGeometry;
    if (!state || !geometry?.displayHeight || geometry.height !== geometry.viewHeight
        || !svg.parentElement?.matches('.vwd-big-wave-window > #wave-display-0')
        || svg.style.overflow !== 'visible'
        || svg.height.baseVal.value !== svg.viewBox.baseVal.height) return false;
    if (svg.__vwdExtraHeight) return true;
    let labels = 0;
    for (const index of state.loaded) {
      const data = state.rows[index]?.data;
      if (Array.isArray(data)) labels += data.length;
      if (labels >= 1024) return true;
    }
    return false;
  }

  function resizeWaveFrame(svg, rows, extra, edgeLabels, incremental = false) {
    const mapY = rowHeightMapper(rows);
    const lanes = rows[0].lane.parentNode;
    const laneY = localTransform(lanes).f;
    const mapRootY = function (y) { return laneY + mapY(y - laneY); };
    // Restrict ruler updates to their own groups, not every bus label.
    for (const marks of svg.querySelectorAll('[id^="gmarks_"]')) {
      const grid = marks.querySelector('[data-vwd-cycle-grid]');
      if (grid) grid.setAttribute('height', String(Number(grid.getAttribute('height')) + extra));
      marks.querySelectorAll('line').forEach(function (line) {
        ['y1', 'y2'].forEach(function (attr) { line.setAttribute(attr, String(mapY(Number(line.getAttribute(attr) || 0)))); });
      });
      if (incremental && extra) updateCycleGrid(marks, grid);
      marks.querySelectorAll('text').forEach(function (text) {
        text.setAttribute('y', String(mapY(Number(text.getAttribute('y') || 0))));
      });
      // A sparse sequence may have no text in this window. Keep its baseline
      // aligned for the first label that enters after a horizontal pan.
      marks.querySelectorAll('[data-cycle-y]').forEach(function (group) {
        group.setAttribute('data-cycle-y', String(mapY(Number(group.getAttribute('data-cycle-y')))));
      });
    }
    // Avoid laying out the whole SVG just to read the original paths.
    // Batch browser measurements for nonstandard shapes before path edits.
    const brackets = Array.from(svg.querySelectorAll('[id^="groups_"] path'), path => {
      const geometry = readPathGeometry(path);
      if (geometry?.monotone) return { path, geometry };
      const box = path.getBBox();
      return { path, geometry, center: box.y + box.height / 2 };
    });
    // An incremental redraw rebuilds the edges from their original endpoints.
    if (edgeLabels) layoutMultilineArcs(svg, edgeLabels, mapY);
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
    for (const { label, shift } of shifts) {
      if (!shift) continue;
      moveOrigin(label, y => y + shift);
      if (!edgeLabels) label.transform.baseVal.consolidate();
    }
    if (!extra) return;
    const background = svg.querySelector('[id^="waves_"] > rect');
    if (background) background.setAttribute('height', String(Number(background.getAttribute('height')) + extra));
    const extended = (svg.__vwdExtraHeight || 0) + extra;
    if (incremental && extended >= 0 && canExtendWaveDisplay(svg)) {
      // Padding invalidates the SVG layout in Firefox, while a margin would
      // leave the last rows outside the block when scrolling to its end.
      svg.parentElement.style.minHeight = extended ? svg.__vwdCullingGeometry.displayHeight + extra + 'px' : '';
      svg.__vwdExtraHeight = extended;
      return;
    }
    // Shrinking past the original viewport must also remove its scroll extent.
    if (svg.__vwdExtraHeight) {
      svg.parentElement.style.minHeight = '';
      svg.__vwdExtraHeight = 0;
      extra = extended;
    }
    svg.setAttribute('height', String(svg.height.baseVal.value + extra));
    const viewBox = svg.viewBox.baseVal;
    svg.setAttribute('viewBox', [viewBox.x, viewBox.y, viewBox.width, viewBox.height + extra].join(' '));
  }

  // Compose translate(0, dy) scale(1, sy) locally. Appending and then
  // consolidating would invalidate every following row's labels twice.
  function shiftWaveBand(element, dy, sy = 1) {
    const { a, b, c, d, e, f } = localTransform(element) || element.ownerSVGElement.createSVGMatrix();
    const matrix = [a, b, c * sy, d * sy, e + c * dy, f + d * dy];
    element.setAttribute('transform', 'matrix(' + matrix.join(' ') + ')');
  }

  // Keep the existing glyphs and interaction targets on unaffected rows.
  // Map from the previous bands, including rows which were already stretched.
  function resizeDataRows(svg, heights) {
    const changes = [];
    let offset = 0;
    svg.__vwdStretchedGlyphs ||= new Map();
    for (const band of svg.__vwdCullingRows) {
      const { index, draw, height: before } = band;
      const height = heights.get(index) ?? before;
      if (!offset && before === height) continue;
      const lane = draw.parentNode;
      const added = height - before;
      if (added) {
        changes.push({ lane, top: localTransform(lane).f, before, offset, added });
        if (height === 20) draw.removeAttribute('data-vwd-data-height');
        else draw.setAttribute('data-vwd-data-height', String(height));
        const name = lane.__vwdDeferredName?.name || lane.querySelector('text.info');
        if (name) {
          name.setAttribute('y', String(Number(name.getAttribute('y')) + added / 2));
          // A name without independently positioned spans translates as a unit.
          const measured = name.__vwdNameBounds;
          if (measured?.box.height > 0 && measured.text === name.textContent && !name.querySelector('[y]')) {
            const { x, y, width, height } = measured.box;
            measured.box = { x, y: y + added / 2, width, height };
          } else delete name.__vwdNameBounds;
        }
        band.height = height;
      }
      if (offset) {
        shiftWaveBand(lane, offset);
        band.top += offset;
      }
      const gap = svg.getElementById(draw.id.replace('wavelane_draw_', 'wavegap_'));
      if (gap) {
        // The old gap already includes its scale and two-unit overhang.
        const scale = (before + 4) / 24;
        const shift = (offset + added / 12) / scale;
        shiftWaveBand(gap, shift, (height + 4) / (before + 4));
      }
      offset += added;
    }
    if (changes.length) resizeWaveFrame(svg, changes, offset, null, true);
  }

  function updateCycleGrid(marks, grid = marks.querySelector('[data-vwd-cycle-grid]')) {
    // Use the same density threshold after editing and after reopening.
    // A half-cycle pan can change the line count without changing the span.
    const span = Number(marks.getAttribute('data-cycle-width'));
    // The 1,3 dash pattern costs one dash every four units. Even a 32-row
    // 4K view can already stall rasterization well below 25,000 dashes.
    const needsTile = (height, count) => height * (span > 0 ? Math.floor(span) + 1 : count) >= 4 * 16384;
    if (grid) {
      const first = grid.__vwdFirstLine;
      const step = Number(grid.previousElementSibling?.getAttribute('width'));
      if (!first || !(step > 0)) return;
      const height = Number(grid.getAttribute('height'));
      const count = Math.round((Number(grid.getAttribute('width')) - 1) / step) + 1;
      if (!Number.isSafeInteger(count) || count < 1 || needsTile(height, count)) return;
      const origin = Number(grid.getAttribute('x')) + 0.5;
      const lines = document.createDocumentFragment();
      for (let i = 0; i < count; i++) {
        const line = first.cloneNode(false);
        line.id = first.id.replace('gmark_0_', 'gmark_' + i + '_');
        line.setAttribute('x1', String(origin + i * step));
        line.setAttribute('x2', String(origin + i * step));
        line.setAttribute('y2', String(height));
        lines.appendChild(line);
      }
      grid.parentNode.replaceChildren(lines);
      return;
    }
    // Tall diagrams can have hundreds of thousands of individual dashes.
    // Only tile WaveDrom's uniform default grid; leave custom marks alone.
    const first = marks.querySelector(':scope > g > line');
    if (!first) return;
    const group = first.parentNode;
    const lines = group.children;
    const origin = Number(first.getAttribute('x1'));
    const step = Number(lines[1]?.getAttribute('x1')) - origin;
    const height = Number(first.getAttribute('y2'));
    if (!(step > 0 && needsTile(height, lines.length))
        || group.getAttribute('style') !== 'stroke:#888;stroke-width:0.5;stroke-dasharray:1,3') return;
    for (let i = 0; i < lines.length; ++i) {
      const line = lines[i];
      if (line.localName !== 'line' || Number(line.getAttribute('x1')) !== origin + i * step
          || Number(line.getAttribute('x2')) !== origin + i * step || Number(line.getAttribute('y1')) !== 0
          || Number(line.getAttribute('y2')) !== height) return;
    }
    const tile = document.createElementNS(SVG_NS, 'pattern');
    tile.id = 'vwd-cycle-tile-' + (++clipSequence);
    tile.setAttribute('patternUnits', 'userSpaceOnUse');
    // WaveDrom translates the lanes by half a pixel. Offset the tile, not
    // the grid, so the browser does not resample each dot across three pixels.
    const center = step / 2 + 0.5;
    tile.setAttribute('x', String(origin - center));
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
    // Keep one prototype, not the list of detached line elements.
    grid = document.createElementNS(SVG_NS, 'rect');
    grid.__vwdFirstLine = first;
    grid.setAttribute('data-vwd-cycle-grid', '');
    grid.setAttribute('x', String(origin - 0.5));
    grid.setAttribute('width', String((lines.length - 1) * step + 1));
    grid.setAttribute('height', String(height));
    grid.setAttribute('fill', 'url(#' + tile.id + ')');
    grid.setAttribute('stroke', 'none');
    group.replaceChildren(tile, grid);
  }

  function importLabelFitter(svg, rows, shortNumbers = false) {
    const skin = svg.__vwdPreviewSkin;
    if (svg.isConnected || !skin?.isConnected || svg.__vwdRowRenderState?.rowTilesLeft == null
        || document.fonts?.status !== 'loaded' || rows.some(row => row.added)
        || rows.reduce((count, row) => count + row.texts.length, 0) < 120) return null;

    // The detached import frame shares the editor's default skin. A tall
    // tabular font needs a transform even on short numbers. Fit those before
    // the swap so measuring the frozen names won't lay out the whole SVG twice.
    let digits = svg.__vwdRowRenderState.sampleDigits;
    let array;
    return (text, isArray) => {
      if (!text.__vwdDataWidth || text.hasAttribute('transform') || text.hasAttribute('style')
          || text.hasAttribute('class') || text.hasAttribute('textLength') || text.hasAttribute('font-size')
          || text.getAttribute('y') !== '15' || text.getAttribute('text-anchor') !== 'middle') return false;
      const value = plainLabelNode(text)?.data;
      if (isArray && value === 'arr') {
        // All members use the same token, but a gap can narrow just one cell.
        if (array === undefined) array = measureBusLabel(skin, text, true, true);
        if (!array || array.arrayExtent + 1 > text.__vwdDataWidth) return false;
        if (array.transform) text.setAttribute('transform', array.transform);
        return true;
      }
      if (!/^\d+$/.test(value)) return false;
      if (digits === undefined) digits = measureBusLabel(skin, text);
      if (!digits) return false;
      // For a normal baseline only postpone labels known to fit at their
      // natural width. Keep all borderline and scaled text in the live pass.
      if (!digits.tall) return shortNumbers && busNumberWidth(value, digits, text.__vwdDataWidth) === 0;
      return fitBusNumber(text, value, digits);
    };
  }

  function prepareDataLanes(svg, source) {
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
    return { totals, signals, gapsByDrawId };
  }

  function finishDataTransitions(svg, source, { totals, signals, gapsByDrawId }) {
    totals.arcGroups = alignWaveArcs(svg);
    const edgeLabels = collectEdgeLabels(svg, source);
    const rows = layoutMultilineData(svg, signals, edgeLabels, gapsByDrawId);
    if (svg.__vwdRowRenderState && rows) {
      for (const marks of svg.querySelectorAll('[id^="gmarks_"]')) updateCycleGrid(marks);
    }
    return { totals, edgeLabels, rows };
  }

  function prepareDataTransitions(svg, source, fillRepeated) {
    const lanes = prepareDataLanes(svg, source);
    // Insert repeated lanes before measuring any labels. Otherwise their SVG
    // glyphs invalidate the layout just measured for the first copy and edges.
    if (fillRepeated) fillRepeated();
    return finishDataTransitions(svg, source, lanes);
  }

  function alignDataTransitions(svg, source, fillRepeated, prepared) {
    if (!svg || typeof svg.querySelectorAll !== 'function') {
      return { lanes: 0, transitions: 0, labels: 0, arcGroups: 0 };
    }
    const { totals, edgeLabels, rows, pendingLabels } = prepared || prepareDataTransitions(svg, source, fillRepeated);
    // Measure the final labels in one layout after the glyphs are in place.
    fitEdgeLabelBackgrounds(edgeLabels);
    svg.querySelectorAll('text.info').forEach(function (name) {
      if (name.getAttribute('display') === 'none') return;
      try { name.__vwdNameBounds = { text: name.textContent, box: name.getBBox() }; }
      catch (_) { delete name.__vwdNameBounds; }
    });
    svg.querySelectorAll('[id^="groups_"] text').forEach(function (text) {
      try { text.__vwdGroupBounds = text.getBBox(); } catch (_) { /* No visible group text. */ }
    });
    if (rows) fitDataLabels(pendingLabels || rows.flatMap(row => row.texts));
    return totals;
  }

  return {
    prepareClockSource: prepareClockSource,
    prepareDataLanes,
    finishDataTransitions,
    importLabelFitter,
    prepareDataTransitions: prepareDataTransitions,
    alignRow: alignRow,
    rowTemplateKey: rowTemplateKey,
    trimRowTemplates: trimRowTemplates,
    canTemplateRow: canTemplateRow,
    cacheVisibleRow: cacheVisibleRow,
    restoreRowTemplate: restoreRowTemplate,
    drawScreenshotBus: drawScreenshotBus,
    alignRows: alignRows,
    resizeDataRows: resizeDataRows,
    updateCycleGrid,
    refreshWaveArcs: refreshWaveArcs,
    fitDataLabels: fitDataLabels,
    labelArea: labelArea,
    dataLabelContent: dataLabelContent,
    dataRowExtraHeight: dataRowExtraHeight,
    alignDataTransitions: alignDataTransitions,
    isDataTransition: function (href) {
      return DATA_TRANSITION_RE.test(String(href || '').replace(/^#/, ''));
    },
    version: '1.2.1'
  };
}));
