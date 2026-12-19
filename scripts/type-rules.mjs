/**
 * type-rules - the two source rules that ask what TYPE an expression has, answered by TypeScript 7's own
 * `tsc` instead of TypeScript 6's compiler API.
 *
 * The rules (their reasons live with their users, scripts/check-console-shape.mjs and
 * tests/timer-delays.test.ts):
 *
 * - TEXT: a value interpolated into a `_report` code or message, or into any argument of a console call, is
 *   a string, number, boolean or bigint, or a union of them (not `any`, not `unknown`); so is each operand of
 *   a `+` there whose result is a string. `JSON.stringify(...)`, `String(...)` and `.toString()` are not used
 *   in those arguments (that part needs no types and is read from the syntax).
 * - DELAY: the delay of every `setTimeout` / `setInterval` call is a `Delay` or a number literal, and only
 *   src/bounds.ts casts to `Delay` (the cast is read from the syntax).
 *
 * HOW, WITHOUT A CHECKER API. TypeScript 7.0 shipped its checker only under `unstable/*`; 7.1 exports an API
 * (`./sync`, `./async`, `./ast`) that this script does not use (docs/typescript.md, "When to revisit"). The type question is
 * asked the way TypeScript answers it best, as an assignability: src is copied into `.type-rules-<pid>-<n>` and each
 * examined expression is wrapped where it stands, so it keeps its scope and its type -
 *
 *     `... ${cmd.action} ...`        ->  `... ${__vc_text(cmd.action, 17)} ...`
 *     'x' + n                        ->  __vc_plus_b(__vc_plus('x', n, 18), 19)
 *     setTimeout(fn, ms)             ->  setTimeout(fn, __vc_delay(ms, 20))
 *
 * - and `tsc` checks the copy. Each helper's last parameter is `number` when the value passes and
 * `['text' | 'delay', T, site]` when it does not, so a failure arrives as "... is not assignable to parameter of
 * type '["text", Command, 1017]'": the tuple prints the type and, last, the number that names the site. The
 * predicates (`__VcText`, `__VcPlus`, `__VcDelayOk` below) restate TypeScript 6's flag tests as types; any
 * other error in the copy is reported as such, never read as a pass.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAst } from 'rolldown/parseAst';

const HELPERS = `// Written by scripts/type-rules.mjs into its copy of src; removed when it ends.
type __VcAny<T> = 0 extends 1 & T ? true : false;
/** TypeScript 6's StringLike | NumberLike | BooleanLike | BigIntLike, for a union every member, for a branded primitive the primitive. */
type __VcText<T> = __VcAny<T> extends true ? false : [T] extends [never] ? false : [T] extends [string | number | boolean | bigint] ? true : false;
/** A type with a string-like member: what makes a \`+\` a concatenation. */
type __VcStr<T> = __VcAny<T> extends true ? false : [Extract<T, string>] extends [never] ? false : true;
/** The type of \`a + b\`, as the checker gives it: a string operand makes a string, then any, bigint, number. */
type __VcPlus<A, B> = __VcStr<A> extends true ? string : __VcStr<B> extends true ? string : __VcAny<A> extends true ? any : __VcAny<B> extends true ? any : [A] extends [bigint] ? bigint : number;
type __VcSide<A, B, X, I> = __VcStr<__VcPlus<A, B>> extends true ? (__VcText<X> extends true ? I : ['text', X, I]) : I;
declare function __vc_text<T, const I extends number>(value: T, site: __VcText<T> extends true ? I : ['text', T, I]): T;
// Two calls, one per operand: the checker reports only the first failing argument of a call.
declare function __vc_plus<A, B, const IA extends number>(a: A, b: B, siteA: __VcSide<A, B, A, IA>): { a: A; b: B };
declare function __vc_plus_b<A, B, const IB extends number>(pair: { a: A; b: B }, siteB: __VcSide<A, B, B, IB>): __VcPlus<A, B>;
type __VcDelay = import('./bounds').Delay;
/** A number literal: a number type that is not \`number\` and carries nothing but number's own keys. */
type __VcDelayMember<M> = M extends __VcDelay ? true : M extends number ? (number extends M ? false : {} extends Omit<M, keyof number> ? true : false) : false;
type __VcDelayOk<T> = __VcAny<T> extends true ? false : [T] extends [never] ? false : [T extends unknown ? __VcDelayMember<T> : never] extends [true] ? true : false;
declare function __vc_delay<T, const I extends number>(value: T, site: __VcDelayOk<T> extends true ? I : ['delay', T, I]): T;
`;

const isNode = (v) => v !== null && typeof v === 'object' && typeof v.type === 'string';
function walk(node, visit, depth = 0) {
  visit(node, depth);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) for (const item of value) isNode(item) && walk(item, visit, depth + 1);
    else if (isNode(value)) walk(value, visit, depth + 1);
  }
}

/** The position of the `+` between two operands, past parentheses, whitespace and comments. */
function operatorAt(text, from, to) {
  for (let i = from; i < to; i++) {
    if (text.startsWith('//', i)) i = text.indexOf('\n', i);
    else if (text.startsWith('/*', i)) i = text.indexOf('*/', i) + 1;
    else if (text[i] === '+') return i;
  }
  throw new Error(`[type-rules] no + between ${from} and ${to}`);
}

const filesUnder = (dir) => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? filesUnder(join(dir, n)) : [join(dir, n)]));
const lineOf = (text, pos) => text.slice(0, pos).split('\n').length;

/**
 * Instruments one file. Returns its new text, the sites it registered (by number) and the problems the
 * syntax alone shows.
 */
function instrument(rel, text, registry, counts, probe) {
  const ast = parseAst(text, { lang: 'ts' }, rel);
  const edits = [];
  const problems = [];
  const at = (node) => `${rel}:${lineOf(text, node.start)}`;
  const register = (entry) => {
    registry.push({ file: rel, ...entry });
    return registry.length - 1 + 1000;
  };
  const wrapped = new Set();

  /** Wrap `node` in `open ... close`; deeper nodes nest inside. */
  const wrap = (node, depth, open, close) => {
    edits.push({ at: node.start, depth, kind: 'open', text: open });
    edits.push({ at: node.end, depth, kind: 'close', text: close });
  };

  const examineText = (argument, depth0, method) => {
    walk(argument, (n, d) => {
      const depth = depth0 + d;
      if (n.type === 'CallExpression') {
        const c = n.callee;
        let name = null;
        if (c.type === 'MemberExpression' && !c.computed && c.property.name === 'toString') name = `${text.slice(c.object.start, c.object.end)}.toString()`;
        else if (c.type === 'MemberExpression' && !c.computed && c.property.name === 'stringify' && c.object.type === 'Identifier' && c.object.name === 'JSON') name = 'JSON.stringify()';
        else if (c.type === 'Identifier' && c.name === 'String') name = 'String()';
        if (name) problems.push(`${at(n)}  ${method} calls ${name} on an argument - pass the value itself as a separate argument and let devtools render it`);
      }
      if (n.type === 'TemplateLiteral') {
        for (const e of n.expressions) {
          if (wrapped.has(e)) continue;
          wrapped.add(e);
          counts.values++;
          const id = register({ rule: 'text', kind: 'span', end: e.end, line: lineOf(text, e.start), start: e.start, method, expr: text.slice(e.start, e.end).replace(/\s+/g, ' ') });
          wrap(e, depth + 0.5, '__vc_text(', `, ${id})`);
        }
      }
      if (n.type === 'BinaryExpression' && n.operator === '+' && !wrapped.has(n)) {
        wrapped.add(n);
        const sides = [n.left, n.right].map((s) => register({ rule: 'text', kind: 'side', end: s.end, line: lineOf(text, s.start), start: s.start, method, expr: text.slice(s.start, s.end).replace(/\s+/g, ' ') }));
        counts.operands += 2;
        edits.push({ at: n.start, depth, kind: 'open', text: '__vc_plus_b(__vc_plus(' });
        // Only the `+` itself becomes a comma: the parser drops parentheses, so the text between the
        // operands may hold a `)` or `(` that must stay.
        const plus = operatorAt(text, n.left.end, n.right.start);
        edits.push({ at: plus, end: plus + 1, depth, kind: 'replace', text: ',' });
        edits.push({ at: n.end, depth, kind: 'close', text: `, ${sides[0]}), ${sides[1]})` });
      }
    }, 0);
  };

  walk(ast, (n, depth) => {
    if (n.type === 'CallExpression') {
      const c = n.callee;
      const isConsole = c.type === 'MemberExpression' && !c.computed && c.object.type === 'Identifier' && c.object.name === 'console';
      const isReport = c.type === 'Identifier' && c.name === '_report';
      if (isConsole || isReport) {
        counts.sites++;
        const method = isReport ? '_report' : `console.${c.property.name}`;
        for (const argument of isReport ? n.arguments.slice(1, 3) : n.arguments) examineText(argument, depth + 1, method);
      }
      const timer = c.type === 'Identifier' ? c.name : c.type === 'MemberExpression' && !c.computed ? c.property.name : '';
      if ((timer === 'setTimeout' || timer === 'setInterval') && n.arguments.length > 1) {
        const delay = n.arguments[1];
        if (delay.type === 'SpreadElement' || n.arguments[0].type === 'SpreadElement') {
          problems.push(`${at(n)}: ${timer} with a spread argument (the delay cannot be read; scripts/type-rules.mjs)`);
        } else {
          const id = register({ rule: 'delay', end: delay.end, line: lineOf(text, delay.start), start: delay.start, method: timer });
          wrapped.add(delay);
          wrap(delay, depth + 0.5, '__vc_delay(', `, ${id})`);
        }
      }
    }
    if ((n.type === 'TSAsExpression' || n.type === 'TSTypeAssertion') && !rel.endsWith(`src${sep}bounds.ts`) && !rel.endsWith('src/bounds.ts')) {
      if (/\bDelay\b/.test(text.slice(n.typeAnnotation.start, n.typeAnnotation.end))) problems.push(`${at(n)}: cast to Delay`);
    }
  });

  // PROBE (the parity measurement, never the rules): every template value and `+` in the file, and every
  // call argument that is a name, a member or a call, examined as if it were at a site.
  if (probe) {
    examineText(ast, 0, 'probe');
    walk(ast, (n, depth) => {
      if (n.type !== 'CallExpression') return;
      for (const a of n.arguments) {
        if (wrapped.has(a) || !['Identifier', 'MemberExpression', 'CallExpression'].includes(a.type)) continue;
        wrapped.add(a);
        const id = register({ rule: 'delay', end: a.end, line: lineOf(text, a.start), start: a.start, method: 'probe' });
        wrap(a, depth + 0.5, '__vc_delay(', `, ${id})`);
      }
    });
  }

  // Apply: at one position, closings (deepest first), then replacements, then openings (outermost first).
  const rank = { close: 0, replace: 1, open: 2 };
  edits.sort((a, b) => a.at - b.at || rank[a.kind] - rank[b.kind] || (a.kind === 'close' ? b.depth - a.depth : a.depth - b.depth));
  let out = '';
  let pos = 0;
  for (const e of edits) {
    out += text.slice(pos, e.at) + e.text;
    pos = e.kind === 'replace' ? e.end : e.at;
  }
  return { text: out + text.slice(pos), problems };
}

/**
 * Runs both rules over `<root>/src` plus `extra` (absolute path -> text, files that exist only in memory).
 * Returns the problems per rule, the site counts, and `foreign`: errors in the instrumented copy that no
 * rule raised (a type error in src, or an instrumentation that changed a type - either way not a pass).
 */
let runs = 0;

export function runTypeRules({ root, extra = {}, probe = false }) {
  const src = join(root, 'src');
  // One folder per run (git-ignored as `.type-rules*/`): two runs at once, as in a parallel test run, must not
  // read each other's sites.
  const out = join(root, `.type-rules-${process.pid}-${++runs}`);
  rmSync(out, { recursive: true, force: true });
  const registry = [];
  const counts = { sites: 0, values: 0, operands: 0, files: 0 };
  const syntax = [];
  try {
    const files = [...filesUnder(src), ...Object.keys(extra)];
    for (const file of files) {
      const rel = relative(root, file);
      const target = join(out, rel);
      mkdirSync(dirname(target), { recursive: true });
      const text = extra[file] ?? readFileSync(file, 'utf8');
      if (!file.endsWith('.ts') || file.endsWith('.d.ts')) {
        if (file in extra) writeFileSync(target, text);
        else cpSync(file, target);
        continue;
      }
      counts.files++;
      const r = instrument(rel, text, registry, counts, probe);
      syntax.push(...r.problems);
      writeFileSync(target, r.text);
    }
    writeFileSync(join(out, 'src', '__vc_type_rules.d.ts'), HELPERS);
    writeFileSync(join(out, 'tsconfig.json'), JSON.stringify({
      extends: '../tsconfig.json',
      compilerOptions: { noEmit: true, declaration: false, declarationMap: false, emitDeclarationOnly: false, rootDir: '.' },
      include: ['src/**/*'],
    }));
    const tsc = join(dirname(fileURLToPath(import.meta.resolve('typescript7/package.json'))), 'bin', 'tsc');
    let output = '';
    try {
      execFileSync(process.execPath, [tsc, '-p', join(out, 'tsconfig.json'), '--pretty', 'false', '--noErrorTruncation'], { cwd: root, encoding: 'utf8' });
    } catch (e) {
      output = `${e.stdout ?? ''}${e.stderr ?? ''}`;
    }
    // One diagnostic per `path(l,c): error ...` line, with its indented continuation lines.
    const diagnostics = [];
    for (const line of output.split('\n')) {
      if (/^\S.*\(\d+,\d+\): error TS\d+:/.test(line)) diagnostics.push(line);
      else if (line.trim() && diagnostics.length) diagnostics[diagnostics.length - 1] += `\n${line}`;
    }
    const text = [];
    const delay = [];
    const foreign = [];
    const seen = new Set();
    for (const d of diagnostics) {
      // The site's number is the tuple's last element: TypeScript 7 prints the argument widened, the parameter exact.
      // A value whose type is a generic parameter leaves the conditional unresolved; it fails, as it did under
      // TypeScript 6 (a type parameter is not a primitive), and the conditional still ends in the tuple.
      const m = /is not assignable to parameter of type '(?:[\s\S]*? \? \d+ : )?\["(text|delay)", ([\s\S]*?), (\d+)\]'\.\s*$/.exec(d);
      const entry = m && registry[Number(m[3]) - 1000];
      if (!entry || entry.rule !== m[1]) {
        foreign.push(d.replace(`${out}${sep}`, ''));
        continue;
      }
      if (seen.has(m[3])) continue;
      seen.add(m[3]);
      entry.failed = true;
      const type = m[2].replace(/\s+/g, ' ');
      if (entry.rule === 'text') text.push(`${entry.file}:${entry.line}  ${entry.method} interpolates \`${entry.expr}\` (type ${type}) into its message`);
      else delay.push(`${entry.file}:${entry.line}: ${entry.method} delay is ${type}`);
    }
    // In source order, file by file and line by line, as the checks read top to bottom.
    const key = (p) => { const m = /^(.*?):(\d+)/.exec(p); return [m[1], Number(m[2])]; };
    const order = (list) => list.sort((x, y) => { const [fx, lx] = key(x); const [fy, ly] = key(y); return fx < fy ? -1 : fx > fy ? 1 : lx - ly; });
    return {
      text: order([...syntax.filter((p) => p.includes(' calls ')), ...text]),
      delay: order([...syntax.filter((p) => !p.includes(' calls ')), ...delay]),
      foreign,
      counts,
      ...(probe ? { registry } : {}),
    };
  } finally {
    // VC_TYPE_RULES_KEEP=1 leaves the instrumented copy in .type-rules-<pid>-<n>/ to read (it is git-ignored).
    if (!process.env.VC_TYPE_RULES_KEEP) rmSync(out, { recursive: true, force: true });
  }
}
