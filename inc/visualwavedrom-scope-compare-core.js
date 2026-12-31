(function (global) {
  'use strict';

  function namesFor(rows, reserved = new Set(rows.map(row => String(row.name || '')))) {
    const nextSuffix = new Map();
    return rows.map((row) => {
      const base = String(row.name || '');
      let suffix = nextSuffix.get(base) || 0;
      while (suffix && reserved.has(base + '_' + suffix)) suffix++;
      nextSuffix.set(base, suffix + 1);
      return suffix ? base + '_' + suffix : base;
    });
  }

  // Compare decimal text without rounding through Number or expanding a huge exponent.
  function decimalParts(negative, digits, exponent) {
    let start = 0, end = digits.length;
    while (start < end && digits[start] === '0') start++;
    if (start === end) return { sign: 0, digits: '0', position: 0n };
    while (digits[end - 1] === '0') end--;
    return { sign: negative ? -1 : 1, digits: digits.slice(start, end),
      position: exponent + BigInt(digits.length - start) };
  }

  function numericParts(text) {
    // Match the bus formatter's integer separators, not arbitrary text labels.
    const token = text.includes('_') && /^[+-]?\d/.test(text) ? text.replace(/_/g, '') : text;
    if (/^[+-]?(?:\d+|0x[\da-f]+|0b[01]+|0o[0-7]+)$/i.test(token)) {
      const magnitude = BigInt(token.replace(/^[+-]/, ''));
      return decimalParts(token[0] === '-', magnitude.toString(), 0n);
    }
    const decimal = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
    if (decimal && (decimal[2] || decimal[3])) {
      const fraction = decimal[3] || '';
      return decimalParts(decimal[1] === '-', decimal[2] + fraction,
        BigInt(decimal[4] || '0') - BigInt(fraction.length));
    }
    return null;
  }

  function compareNumbers(a, b) {
    if (a.sign !== b.sign) return a.sign - b.sign;
    if (a.position !== b.position) return a.sign * (a.position < b.position ? -1 : 1);
    return a.digits === b.digits ? 0 : a.sign * (a.digits < b.digits ? -1 : 1);
  }

  function valueKey(value) {
    if (value == null || (typeof value === 'number' && !Number.isFinite(value))) return 'x';
    if (typeof value === 'object') {
      if (value.unknown === true) return 'x';
      if (Array.isArray(value)) return JSON.stringify(value.map(valueKey));
      if ('re' in value || 'im' in value) return 'complex:' + valueKey(value.re || 0) + ':' + valueKey(value.im || 0);
      return JSON.stringify(value);
    }
    const text = String(value).trim();
    if (/^x$/i.test(text)) return 'x';
    const number = numericParts(text);
    if (!number) return 's:' + text;
    if (!number.sign) return 'n:0';
    const exponent = number.position - BigInt(number.digits.length);
    return 'n:' + (number.sign < 0 ? '-' : '') + number.digits + (exponent ? 'e' + exponent : '');
  }

  // Return undefined when the exact decimal rules in valueKey are needed.
  // A Number outside the safe integer range uses its displayed decimal
  // spelling, whereas wide integer strings can be compared as BigInts.
  function simpleScalar(value) {
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return 'x';
      return Number.isInteger(value) && !Number.isSafeInteger(value) ? undefined : value;
    }
    if (typeof value !== 'string') return;
    const text = value.trim();
    if (!/^[+\d.-]/.test(text)) return text === 'X' ? 'x' : text;
    const number = Number(text);
    if (/^(?:[+-]?\d+|0x[\da-f]+|0b[01]+|0o[0-7]+)$/i.test(text)) {
      return Number.isSafeInteger(number) ? number : BigInt(text);
    }
    if (Number.isSafeInteger(number) && /^[+-]?\d+\.0*$/.test(text)) return number;
    if (!Number.isInteger(number) && Number.isFinite(number) && String(number) === text) return number;
  }

  // Some integer aliases and scientific notation need exact conversion. Bound
  // this cache to one scan, never holding sample arrays or long labels.
  function comparisonKey(value, keys) {
    if (typeof value !== 'number' && !(typeof value === 'string' && value.length <= 64)) return valueKey(value);
    const known = keys.get(value);
    if (known !== undefined) return known;
    const key = valueKey(value);
    if (keys.size < 2048) keys.set(value, key);
    return key;
  }

  function equalValues(a, b, keys) {
    if (a === b) return true;
    if (typeof a === 'number' && typeof b === 'number') {
      return !Number.isFinite(a) && !Number.isFinite(b);
    }
    // Compare overlaid traces as tuples, without serializing every member
    // at each transition. Scalar aliases still use the exact numeric rules.
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) if (!equalValues(a[i], b[i], keys)) return false;
      return true;
    }
    const x = simpleScalar(a);
    if (x !== undefined) {
      const y = simpleScalar(b);
      if (y !== undefined) return x === y;
    }
    // A nonzero significand never equals zero, even below the smallest
    // representable float. No need to encode or cache the exponent here.
    if (a === 0 && typeof b === 'string') return numericParts(b.trim())?.sign === 0;
    if (b === 0 && typeof a === 'string') return numericParts(a.trim())?.sign === 0;
    return comparisonKey(a, keys) === comparisonKey(b, keys);
  }

  // Signal tables are replaced on edits. Index aliases once per table, without
  // rounding a decimal to a different key (e.g. 1e-400 to 0).
  const numericTableKeys = new WeakMap();
  function valueTableKey(table, text) {
    if (Object.prototype.hasOwnProperty.call(table, text)) return text;
    let keys = numericTableKeys.get(table);
    if (!keys) {
      keys = new Map();
      for (const key of Object.keys(table)) {
        const normalized = valueKey(key);
        if (normalized.startsWith('n:') && !keys.has(normalized)) keys.set(normalized, key);
      }
      numericTableKeys.set(table, keys);
    }
    if (keys.size) return keys.get(valueKey(text));
  }

  // A dense comparison can have millions of short runs. Keep just their
  // half-cycle boundaries per row, not copies of the two source values.
  class DifferenceIntervals {
    constructor(bounds, lastReason) {
      this.length = bounds.length / 2;
      const end = bounds[bounds.length - 1] || 0;
      this.bounds = end <= 0xffffffff ? new Uint32Array(bounds) : new Float64Array(bounds);
      // Only the tail can differ in length. Missing signals and invalid
      // formulas produce one interval covering the whole signal.
      this.lastReason = lastReason;
    }

    startAt(i) { return this.bounds[2 * i] / 2; }
    endAt(i) { return this.bounds[2 * i + 1] / 2; }
    reasonAt(i) { return i === this.length - 1 ? this.lastReason : '值不同'; }

    firstEndingAfter(column) {
      let low = 0, high = this.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (this.endAt(mid) <= column) low = mid + 1;
        else high = mid;
      }
      return low;
    }

    startCount(column, inclusive) {
      let low = 0, high = this.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        const start = this.startAt(mid);
        if (start < column || (inclusive && start === column)) low = mid + 1;
        else high = mid;
      }
      return low;
    }
  }

  const emptyIntervals = new DifferenceIntervals([]);

  // Rows are already ordered. Count their prefixes to recover the global
  // (cycle, row) order on demand, avoiding a second, blocking global sort.
  class DifferenceIndex {
    constructor(pairs) {
      this.rows = pairs.map(pair => pair.intervals);
      this.length = this.rows.reduce((sum, row) => sum + row.length, 0);
    }

    rank(start, pair) {
      let count = 0;
      for (let i = 0; i < this.rows.length; i++) count += this.rows[i].startCount(start, i < pair);
      return count;
    }

    locate(index) {
      if (!Number.isInteger(index) || index < 0 || index >= this.length) return null;
      // Keep the selected start in (low, high]. For very large sparse
      // offsets, adding one to a half-cycle tick may round back to itself.
      let low = -1, high = 0;
      for (const row of this.rows) {
        if (row.length) high = Math.max(high, row.startAt(row.length - 1) * 2);
      }
      while (high - low > 1) {
        const mid = low + Math.floor((high - low) / 2);
        if (mid === low || mid === high) break;
        if (this.rank(mid / 2, this.rows.length) <= index) low = mid;
        else high = mid;
      }
      const start = high / 2;
      let remaining = index - this.rank(start, 0);
      for (let pair = 0; pair < this.rows.length; pair++) {
        const row = this.rows[pair], at = row.startCount(start, false);
        if (at >= row.length || row.startAt(at) !== start) continue;
        if (remaining === 0) return { pair, at };
        remaining--;
      }
      return null;
    }
  }

  async function compare(left, right, api) {
    const rows = (session) => session.rows.map((row, index) => ({ row, index }))
      .filter(({ row }) => !(row.arrayGroup?.index < 0));
    const leftRows = rows(left);
    const rightRows = rows(right);
    // A suffix generated on one side must never match an explicit name on the other.
    const reserved = new Set(leftRows.concat(rightRows).map(({ row }) => String(row.name || '')));
    const leftNames = namesFor(leftRows.map(({ row }) => row), reserved);
    const rightNames = namesFor(rightRows.map(({ row }) => row), reserved);
    const rightMap = new Map(rightNames.map((name, index) => [name, rightRows[index].index]));
    const pairs = leftNames.map((name, index) => ({ name, left: leftRows[index].index, right: rightMap.get(name) ?? -1 }));
    const leftSet = new Set(leftNames);
    rightNames.forEach((name, index) => { if (!leftSet.has(name)) pairs.push({ name, left: -1, right: rightRows[index].index }); });
    const total = Math.max(left.totalColumns, right.totalColumns, 1);
    if (api.single) {
      pairs.forEach((pair) => Object.assign(pair, { diagnostics: ['', ''], intervals: emptyIntervals, errorCount: 0 }));
      return { pairs, errors: new DifferenceIndex(pairs), total };
    }
    const keys = new Map();
    let sliceStarted = performance.now();
    const yieldIfNeeded = () => {
      if (performance.now() - sliceStarted < 8) return null;
      return new Promise((resolve) => setTimeout(resolve, 0)).then(() => {
        sliceStarted = performance.now();
        api.check();
      });
    };
    for (let p = 0; p < pairs.length; p += 1) {
      const pair = pairs[p];
      const a = left.rows[pair.left];
      const b = right.rows[pair.right];
      const aLength = api.length(a, left);
      const bLength = api.length(b, right);
      const end = Math.max(aLength, bLength, !a || !b ? 1 : 0);
      const step = Math.min(a ? api.step(a, left) : 1, b ? api.step(b, right) : 1, 1);
      const padded = api.padded?.(a, b);
      const bounds = [];
      let lastReason = '';
      let checked = 0;
      const diagnostics = [a, b].map((row) => row && row.formula && row.formula.valid === false
        ? row.formula.error || (row.formula.errors || []).join('; ') || '公式无法计算' : '');
      pair.diagnostics = diagnostics;
      const fullReason = diagnostics.some(Boolean) ? '公式错误' : !a || !b ? '缺少信号' : '';
      const nextBoundary = !fullReason && api.next && (!api.useBoundaries || api.useBoundaries(a, b)) ? api.next : null;
      const aReader = nextBoundary && api.reader?.(a, left);
      const bReader = nextBoundary && api.reader?.(b, right);
      const aStart = !fullReason && api.start ? api.start(a, left) : 0;
      const bStart = !fullReason && api.start ? api.start(b, right) : 0;
      const first = Math.max(0, Math.min(aStart, bStart));
      const limit = Math.ceil(end / step);
      // Two dense signals can be separated by millions of empty cycles after a delay.
      // Visit the empty interval once, so it still separates the two error runs.
      const gapStart = padded ? Math.ceil(Math.min(aLength, bLength) / step) : limit;
      const gapEnd = Math.ceil(Math.max(aStart, bStart) / step);
      for (let index = Math.floor(first / step); index < limit;) {
        const start = index * step;
        const av = aReader ? aReader.read(start) : api.value(a, start, left);
        const bv = bReader ? bReader.read(start) : api.value(b, start, right);
        let next = fullReason ? limit : index + 1;
        if (index === gapStart && gapEnd > index && av == null && bv == null) {
          next = Math.min(limit, gapEnd);
        } else if (nextBoundary) {
          const boundary = Math.min(aReader ? aReader.next : nextBoundary(a, start, left),
            bReader ? bReader.next : nextBoundary(b, start, right));
          next = Math.min(limit, Math.max(next, Math.ceil(boundary / step - 1e-9)));
        }
        const stop = Math.min(end, next * step);
        const reason = fullReason || (!padded && (start >= aLength || start >= bLength) ? '数据长度不同'
          : equalValues(av, bv, keys) ? '' : '值不同');
        if (reason) {
          if (lastReason === reason && bounds[bounds.length - 1] === start * 2) bounds[bounds.length - 1] = stop * 2;
          else {
            bounds.push(start * 2, stop * 2);
            lastReason = reason;
          }
        }
        index = next;
        if (++checked % 2048 === 0) {
          api.progress({ row: p + 1, rows: pairs.length, name: pair.name, fraction: (p + start / Math.max(1, end)) / Math.max(1, pairs.length) });
          const wait = yieldIfNeeded();
          if (wait) await wait;
        }
      }
      pair.intervals = bounds.length ? new DifferenceIntervals(bounds, lastReason) : emptyIntervals;
      pair.errorCount = pair.intervals.length;
      api.progress({ row: p + 1, rows: pairs.length, name: pair.name, fraction: (p + 1) / Math.max(1, pairs.length) });
      const wait = yieldIfNeeded();
      if (wait) await wait;
    }
    return { pairs, errors: new DifferenceIndex(pairs), total };
  }

  global.VisualWaveDromScopeCompareCore = { compare, namesFor, valueKey, numericParts, compareNumbers, valueTableKey };
})(typeof self !== 'undefined' ? self : globalThis);
