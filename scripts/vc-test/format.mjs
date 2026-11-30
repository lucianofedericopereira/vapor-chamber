/**
 * Value formatting, in the two shapes a test can read back:
 *
 * - `stringify` prints as Vitest's `utils.stringify` does (the pretty-format
 *   shape): `Object {` with quoted, sorted keys over several lines, or
 *   `{"qty": 3}` with `min`. src/vitest-pure.ts builds its matcher messages
 *   with it, and tests/vitest-entry.test.ts asserts those messages.
 * - `inspect` prints as `chai.util.inspect` does: `{ action: 'cartAdd' }`,
 *   one line, keys in insertion order. `_explainFailure` uses it.
 */

/** A value as Vitest's `utils.stringify` prints it. */
export function stringify(value, maxDepth = 10, options = {}) {
  const min = options.min === true;
  // A diff prints `{` and `[` without the `Object` and `Array` names.
  const basicPrototype = options.printBasicPrototype !== false;
  const indent = min ? '' : '  ';
  const outer = min ? '' : '\n';
  const inner = min ? ' ' : '\n';
  const seen = [];

  const basic = (v) => {
    if (v === true || v === false || v === null || v === undefined) return String(v);
    const t = typeof v;
    if (t === 'number') return Object.is(v, -0) ? '-0' : String(v);
    if (t === 'bigint') return `${v}n`;
    if (t === 'string') return `"${v}"`;
    if (t === 'function') {
      if (v._isMockFunction) return '[MockFunction spy]';
      return `[Function ${v.name || 'anonymous'}]`;
    }
    if (t === 'symbol') return String(v);
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? 'Date { NaN }' : v.toISOString();
    if (v instanceof Error) return `[${Error.prototype.toString.call(v)}]`;
    if (v instanceof RegExp) return String(v);
    return null;
  };

  const ctorName = (v) => (typeof v.constructor === 'function' && v.constructor.name) || 'Object';

  const list = (items, indentation, depth) => {
    if (items.length === 0) return '';
    const next = indentation + indent;
    let out = outer;
    items.forEach((item, i) => {
      out += next + item(next, depth);
      if (i < items.length - 1) out += `,${inner}`;
      else if (!min) out += ',';
    });
    return out + outer + indentation;
  };

  const print = (v, indentation, depth) => {
    const b = basic(v);
    if (b !== null) return b;
    if (typeof v.asymmetricMatch === 'function' && typeof v.toAsymmetricMatcher === 'function') return v.toAsymmetricMatcher();
    if (seen.includes(v)) return '[Circular]';
    if (typeof v.toJSON === 'function' && !(v instanceof Date)) return print(v.toJSON(), indentation, depth);
    const hit = depth >= maxDepth;
    seen.push(v);
    try {
      if (Array.isArray(v) || (ArrayBuffer.isView(v) && !(v instanceof DataView))) {
        const name = ctorName(v);
        if (hit) return `[${name}]`;
        const items = Array.from(v, (x) => (next, d) => print(x, next, d + 1));
        return `${min || (!basicPrototype && name === 'Array') ? '' : `${name} `}[${list(items, indentation, depth)}]`;
      }
      if (v instanceof Map) {
        if (hit) return '[Map]';
        const items = [...v].map(([k, x]) => (next, d) => `${print(k, next, d + 1)} => ${print(x, next, d + 1)}`);
        return `Map {${list(items, indentation, depth)}}`;
      }
      if (v instanceof Set) {
        if (hit) return '[Set]';
        const items = [...v].map((x) => (next, d) => print(x, next, d + 1));
        return `Set {${list(items, indentation, depth)}}`;
      }
      const name = ctorName(v);
      if (hit) return `[${name}]`;
      const keys = [...Object.keys(v).sort(), ...Object.getOwnPropertySymbols(v).filter((s) => Object.getOwnPropertyDescriptor(v, s)?.enumerable)];
      const items = keys.map((k) => (next, d) => `${print(k, next, d + 1)}: ${print(v[k], next, d + 1)}`);
      return `${min || (!basicPrototype && name === 'Object') ? '' : `${name} `}{${list(items, indentation, depth)}}`;
    } finally {
      seen.pop();
    }
  };

  return print(value, '', 0);
}

/** A value as `chai.util.inspect` prints it. `truncate` 0 prints in full. */
export function inspect(value, options = {}) {
  const depthLimit = options.depth ?? 2;
  const seen = [];
  const quote = (s) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`;
  const key = (k) => (typeof k === 'symbol' ? `[${String(k)}]` : /^[A-Za-z_$][\w$]*$/.test(k) ? k : quote(k));
  const walk = (v, depth) => {
    if (v === null) return 'null';
    if (v === undefined) return 'undefined';
    const t = typeof v;
    if (t === 'string') return quote(v);
    if (t === 'number') return Object.is(v, -0) ? '-0' : String(v);
    if (t === 'bigint') return `${v}n`;
    if (t === 'boolean') return String(v);
    if (t === 'symbol') return String(v);
    if (t === 'function') return v.name ? `[Function ${v.name}]` : '[Function]';
    if (seen.includes(v)) return '[Circular]';
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? 'Invalid Date' : v.toISOString();
    if (v instanceof RegExp) return String(v);
    if (v instanceof Error) return `${v.name}: ${v.message}`;
    if (depth > depthLimit) return Array.isArray(v) ? '[Array]' : '[Object]';
    seen.push(v);
    try {
      if (Array.isArray(v)) return v.length === 0 ? '[]' : `[ ${v.map((x) => walk(x, depth + 1)).join(', ')} ]`;
      if (v instanceof Map) return v.size === 0 ? 'Map{}' : `Map{ ${[...v].map(([k, x]) => `${walk(k, depth + 1)} => ${walk(x, depth + 1)}`).join(', ')} }`;
      if (v instanceof Set) return v.size === 0 ? 'Set{}' : `Set{ ${[...v].map((x) => walk(x, depth + 1)).join(', ')} }`;
      const proto = Object.getPrototypeOf(v);
      const name = proto === null || proto === Object.prototype ? '' : (proto.constructor?.name ?? '');
      const keys = [...Object.keys(v), ...Object.getOwnPropertySymbols(v).filter((s) => Object.getOwnPropertyDescriptor(v, s)?.enumerable)];
      const body = keys.length === 0 ? '{}' : `{ ${keys.map((k) => `${key(k)}: ${walk(v[k], depth + 1)}`).join(', ')} }`;
      return `${name}${body}`;
    } finally {
      seen.pop();
    }
  };
  const out = walk(value, 0);
  const truncate = options.truncate ?? 0;
  // chai marks a cut with an ellipsis (U+2026), written by code point to keep this file ASCII.
  return truncate > 0 && out.length > truncate ? `${out.slice(0, truncate - 1)}${String.fromCodePoint(0x2026)}` : out;
}

/** Expected against received, line by line, `-` for expected and `+` for received. */
export function diff(expected, received, options = {}) {
  const a = stringify(expected, 10, { printBasicPrototype: false }).split('\n');
  const b = stringify(received, 10, { printBasicPrototype: false }).split('\n');
  const head = options.omitAnnotationLines ? '' : '- Expected\n+ Received\n\n';
  const out = [];
  // Longest common subsequence: the suites' values are small, and a reader
  // wants the changed lines marked, not the whole value twice.
  const m = a.length;
  const n = b.length;
  const lcs = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  }
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push(`  ${a[i]}`);
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) out.push(`- ${a[i++]}`);
    else out.push(`+ ${b[j++]}`);
  }
  while (i < m) out.push(`- ${a[i++]}`);
  while (j < n) out.push(`+ ${b[j++]}`);
  return head + out.join('\n');
}

/**
 * A test name from an `.each` row: printf placeholders, then `$name` for an
 * object row, the shape Vitest documents for `test.each`.
 */
export function formatTitle(template, args, index) {
  let used = 0;
  let title = template.replace(/%[sdifjo#%$]/g, (spec) => {
    if (spec === '%%') return '%';
    if (spec === '%#') return String(index);
    if (spec === '%$') return String(index + 1);
    if (used >= args.length) return spec;
    const v = args[used++];
    switch (spec) {
      case '%s':
        return typeof v === 'string' ? v : typeof v === 'object' && v !== null ? inspect(v) : String(v);
      case '%d':
      case '%i':
        return typeof v === 'bigint' ? `${v}n` : String(spec === '%i' ? Math.trunc(Number(v)) : Number(v));
      case '%f':
        return String(Number(v));
      case '%j':
        return JSON.stringify(v);
      default:
        return inspect(v);
    }
  });
  const row = args.length === 1 ? args[0] : undefined;
  if (row !== null && typeof row === 'object' && !Array.isArray(row)) {
    title = title.replace(/\$([\w$]+(?:\.[\w$]+)*)/g, (whole, path) => {
      let v = row;
      for (const part of path.split('.')) {
        if (v === null || v === undefined || !(part in Object(v))) return whole;
        v = v[part];
      }
      return typeof v === 'string' ? v : inspect(v);
    });
  }
  return title;
}
