/**
 * check-sfc-types - type-checks an example app's single-file components on TypeScript 7, in place of vue-tsc.
 *
 * Why: vue-tsc runs Volar, which rewrites TypeScript 6's JavaScript `tsc` and cannot run on TypeScript 7
 * (docs/typescript.md). The examples use a narrow slice of the template language, so this writes, for each
 * `.vue` file, a TypeScript file TypeScript 7 can check: the `<script setup>` code as written, then a function
 * in the same scope where the template's expressions sit as written, with the shapes Vue gives them:
 *
 * - the setup bindings unwrapped as the template sees them (`ShallowUnwrapRef`, what Vue's proxy does);
 * - `v-if` / `v-else-if` / `v-else` as `if` / `else`, so a condition narrows what its branch reads;
 * - `v-for` as `for ... of`, its aliases typed from the source;
 * - `@event` as a handler of that element's event type; `v-model` as an assignment;
 * - a custom directive called as Vapor calls it, `(el, () => value, () => arg, modifiers)`;
 * - a component's bound and static attributes checked against its props.
 *
 * Anything else in a template (slots, dynamic arguments, `defineProps`, ...) stops the check with the file and
 * position named: what this checker does not model it must not pass silently. Errors are reported at the
 * `.vue` file's line and column.
 *
 * Run from an app's directory: node ../../shared/check-sfc-types.mjs
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileScript, parse } from 'vue/compiler-sfc';

const camelize = (s) => s.replace(/-(\w)/g, (_, c) => c.toUpperCase());
const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);

class Unsupported extends Error {}

/** The TypeScript file that stands for one SFC, and the map from its lines back to the `.vue` file. */
export function generate(file, text) {
  const { descriptor, errors } = parse(text, { filename: file });
  if (errors.length) throw new Unsupported(`${file}: ${errors[0].message}`);
  const at = (loc) => `${file}(${loc.start.line},${loc.start.column})`;
  const unsupported = (loc, what) => {
    throw new Unsupported(`${at(loc)}: ${what} is not modelled by examples/shared/check-sfc-types.mjs`);
  };
  if (!descriptor.scriptSetup) unsupported({ start: { line: 1, column: 1 } }, 'a component without <script setup>');
  if (descriptor.scriptSetup.lang !== 'ts') unsupported(descriptor.scriptSetup.loc, '<script setup> without lang="ts"');
  if (/\bdefine(Props|Emits|Model|Slots|Expose|Options)\s*[<(]/.test(descriptor.scriptSetup.content)) {
    unsupported(descriptor.scriptSetup.loc, 'a compiler macro (defineProps, defineEmits, ...)');
  }
  const { bindings } = compileScript(descriptor, { id: file, inlineTemplate: false, isProd: false });
  const names = Object.keys(bindings ?? {}).filter((n) => !n.startsWith('__'));

  const lines = [];
  // A template position as { line, column } of the .vue file.
  // `text`, when given, is the source expression as it appears in `code`: an error inside it maps to its
  // exact column (v-for over null renders nothing in Vue, so a null source is allowed, as vue-tsc allows it).
  const emit = (code, loc, text) => {
    const at0 = loc && { line: loc.start.line, column: loc.start.column, from: text && !text.includes('\n') ? code.indexOf(text) : -1 };
    for (const [i, l] of code.split('\n').entries()) lines.push({ text: l, loc: at0 && i === 0 ? at0 : null });
  };
  for (const block of [descriptor.script, descriptor.scriptSetup].filter(Boolean)) {
    for (const [i, l] of block.content.split('\n').entries()) {
      lines.push({ text: l, loc: { line: block.loc.start.line + i, column: i === 0 ? block.loc.start.column : 1, script: true } });
    }
  }
  emit(`
import type { ShallowUnwrapRef as __VcUnwrap } from 'vue';
declare function __vc_el<K extends keyof HTMLElementTagNameMap>(tag: K): HTMLElementTagNameMap[K];
declare function __vc_el(tag: string): HTMLElement;
declare function __vc_on<K extends string>(event: K, handler: (event: K extends keyof HTMLElementEventMap ? HTMLElementEventMap[K] : Event) => unknown): void;
declare function __vc_list<T>(source: readonly T[] | null | undefined): [T, number, number][];
declare function __vc_list<T>(source: Iterable<T> | null | undefined): [T, number, number][];
declare function __vc_list(source: number | null | undefined): [number, number, number][];
declare function __vc_list<T extends object>(source: T | null | undefined): [T[keyof T], keyof T & string, number][];
type __VcPropsOf<C> = C extends new (...args: any[]) => { props: infer P } ? P : C extends (props: infer P, ...args: any[]) => unknown ? P : Record<string, unknown>;
declare function __vc_props<C>(component: C, props: __VcPropsOf<C> & Record<string, unknown>): void;
declare const __vc_any: any;
const __vc_bindings = { ${names.join(', ')} };
function __vc_template(__vc_b: __VcUnwrap<typeof __vc_bindings>) {
  let { ${names.join(', ')} } = __vc_b;`);

  const tpl = descriptor.template;
  if (!tpl) unsupported({ start: { line: 1, column: 1 } }, 'a component without <template>');
  if (tpl.lang && tpl.lang !== 'html') unsupported(tpl.loc, `a <template lang="${tpl.lang}">`);

  const BUILT_IN = new Set(['if', 'else-if', 'else', 'for', 'bind', 'on', 'model', 'show', 'html', 'text', 'cloak', 'once', 'memo']);
  const isFunctionRef = (e) => /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*|\[[^\]]+\])*$/.test(e.trim()) || /^(async\s+)?(\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.test(e.trim()) || /^(async\s+)?function\b/.test(e.trim());
  const expr = (d) => d.exp?.content ?? unsupported(d.loc, `v-${d.name} without a value`);
  const exprLoc = (d) => d.exp.loc;

  /** `v-for` value: `item in list`, `(item, index) in list`, `(value, key, index) in object`. */
  const forParts = (d) => {
    const m = /^\s*(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s+(?:in|of)\s+([\s\S]+?)\s*$/.exec(expr(d));
    if (!m) unsupported(d.loc, `the v-for "${expr(d)}"`);
    const aliases = (m[1] ?? m[2]).split(',').map((s) => s.trim());
    if (aliases.some((a) => !/^[A-Za-z_$][\w$]*$/.test(a))) unsupported(d.loc, 'a destructuring v-for alias');
    return { aliases, source: m[3] };
  };

  const visitChildren = (children, depth) => {
    for (let i = 0; i < children.length; i++) {
      const node = children[i];
      const ifDir = node.type === 1 && node.props.find((p) => p.type === 7 && p.name === 'if');
      if (!ifDir) {
        if (node.type === 1 && node.props.some((p) => p.type === 7 && (p.name === 'else' || p.name === 'else-if'))) unsupported(node.loc, 'a v-else without its v-if');
        visit(node, depth);
        continue;
      }
      // The chain: this element and the v-else-if / v-else siblings after it (whitespace and comments between).
      emit(`${'  '.repeat(depth)}if (${expr(ifDir)}) {`, exprLoc(ifDir), expr(ifDir));
      visit(node, depth + 1, ifDir);
      let j = i + 1;
      while (j < children.length) {
        const next = children[j];
        if (next.type === 3 || (next.type === 2 && !next.content.trim())) { j++; continue; }
        const elif = next.type === 1 && next.props.find((p) => p.type === 7 && (p.name === 'else-if' || p.name === 'else'));
        if (!elif) break;
        if (elif.name === 'else-if') emit(`${'  '.repeat(depth)}} else if (${expr(elif)}) {`, exprLoc(elif), expr(elif));
        else emit(`${'  '.repeat(depth)}} else {`);
        visit(next, depth + 1, elif);
        i = j;
        j++;
        if (elif.name === 'else') break;
      }
      emit(`${'  '.repeat(depth)}}`);
    }
  };

  const visit = (node, depth, handledIf) => {
    const pad = '  '.repeat(depth);
    if (node.type === 2 || node.type === 3) return; // text, comment
    if (node.type === 5) { emit(`${pad}(${node.content.content});`, node.content.loc, node.content.content); return; }
    if (node.type === 8 || node.type !== 1) unsupported(node.loc, `a template node of type ${node.type}`);
    const dirs = node.props.filter((p) => p.type === 7 && p !== handledIf);
    for (const d of dirs) {
      if (d.name === 'slot') unsupported(d.loc, 'a slot (v-slot / #)');
      if (d.name === 'pre') unsupported(d.loc, 'v-pre');
      if (d.arg && !d.arg.isStatic) unsupported(d.loc, `a dynamic argument on v-${d.name}`);
    }
    const forDir = dirs.find((d) => d.name === 'for');
    let inner = depth;
    if (forDir) {
      const { aliases, source } = forParts(forDir);
      emit(`${pad}for (const [${aliases.join(', ')}] of __vc_list(${source})) {`, forDir.exp.loc, expr(forDir));
      inner = depth + 1;
    }
    const ipad = '  '.repeat(inner);
    const isComponent = node.tagType === 1;
    if (node.tagType === 2) unsupported(node.loc, '<slot>');
    if (isComponent) {
      const candidates = [node.tag, camelize(node.tag), capitalize(camelize(node.tag))];
      const name = candidates.find((n) => names.includes(n)) ?? unsupported(node.loc, `the component <${node.tag}>, which the script does not import`);
      const props = [];
      for (const p of node.props) {
        if (p.type === 6) {
          if (['class', 'style', 'key', 'ref'].includes(p.name)) continue;
          props.push(`${JSON.stringify(camelize(p.name))}: ${p.value ? JSON.stringify(p.value.content) : 'true'}`);
        } else if (p.name === 'bind') {
          if (!p.arg) props.push(`...(${expr(p)})`);
          else if (!['class', 'style', 'key'].includes(p.arg.content)) props.push(`${JSON.stringify(camelize(p.arg.content))}: (${expr(p)})`);
          else emit(`${ipad}(${expr(p)});`, exprLoc(p), expr(p));
        } else if (p.name === 'on') unsupported(p.loc, `the component event @${p.arg?.content}`);
        else if (p.name === 'model') unsupported(p.loc, 'v-model on a component');
        else if (!['if', 'else-if', 'else', 'for', 'show', 'memo', 'once'].includes(p.name)) unsupported(p.loc, `the directive v-${p.name} on a component`);
        else if (p.name === 'show' || p.name === 'memo') emit(`${ipad}(${expr(p)});`, exprLoc(p), expr(p));
      }
      emit(`${ipad}__vc_props(${name}, { ${props.join(', ')} });`, node.loc);
    } else if (node.tagType === 0) {
      const el = `__vc_el(${JSON.stringify(node.tag)})`;
      for (const d of dirs) {
        switch (d.name) {
          case 'for': case 'if': case 'else-if': case 'else': case 'cloak': case 'once':
            break;
          case 'bind': case 'show': case 'html': case 'text': case 'memo':
            emit(`${ipad}(${expr(d)});`, exprLoc(d), expr(d));
            break;
          case 'on': {
            if (!d.arg) unsupported(d.loc, 'v-on with an object');
            const e = expr(d);
            const handler = isFunctionRef(e) ? e : `($event) => { ${e}; }`;
            emit(`${ipad}__vc_on(${JSON.stringify(d.arg.content)}, ${handler});`, exprLoc(d), e);
            break;
          }
          case 'model':
            emit(`${ipad}(${expr(d)}) = __vc_any;`, exprLoc(d), expr(d));
            break;
          default: {
            if (BUILT_IN.has(d.name)) unsupported(d.loc, `v-${d.name}`);
            const name = `v${capitalize(camelize(d.name))}`;
            if (!names.includes(name)) unsupported(d.loc, `the directive v-${d.name}, which the script does not import as ${name}`);
            // Vapor's call, (el, value, argument, modifiers), cut after the last one present: a directive may
            // declare fewer parameters, as a function assignable to VaporDirective does.
            const args = [el, d.exp ? `() => (${d.exp.content})` : 'undefined', d.arg ? `() => ${JSON.stringify(d.arg.content)}` : 'undefined',
              d.modifiers.length ? `{ ${d.modifiers.map((m) => `${JSON.stringify(m.content ?? m)}: true`).join(', ')} }` : 'undefined'];
            while (args.length > 1 && args[args.length - 1] === 'undefined') args.pop();
            emit(`${ipad}${name}(${args.join(', ')});`, d.exp ? exprLoc(d) : d.loc);
          }
        }
      }
    }
    if (node.tagType === 3) {
      for (const d of dirs) if (!['for', 'if', 'else-if', 'else'].includes(d.name)) unsupported(d.loc, `v-${d.name} on <template>`);
    }
    emit(`${ipad}{`);
    visitChildren(node.children, inner + 1);
    emit(`${ipad}}`);
    if (forDir) emit(`${pad}}`);
  };

  visitChildren(tpl.ast.children, 2);
  emit(`}
export default {} as ${descriptor.vapor ? "import('vue').VaporComponent" : "import('vue').Component"};`);
  return { code: lines.map((l) => l.text).join('\n'), lines };
}

const files = (dir) => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? files(join(dir, n)) : [join(dir, n)]));

/**
 * Checks the app at `app`: every `.vue` under src, and every `.vue` its tsconfig lists, generated into
 * `<app>/.sfc-check` (merged with the app by `rootDirs`, so `./shop` and `./App.vue` resolve either way) and
 * type-checked with the app's own tsconfig by TypeScript 7. `seeds` replaces a file's text before generating
 * (the tests' way of planting a mistake). Returns `{ ok, errors }`, the errors mapped back to the sources.
 */
export function check(app, { seeds = {} } = {}) {
  const root = resolve(app);
  const out = join(root, '.sfc-check');
  const tsconfig = JSON.parse(readFileSync(join(root, 'tsconfig.json'), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
  const include = tsconfig.include ?? ['src'];
  const listed = include.filter((p) => p.endsWith('.vue')).map((p) => resolve(root, p));
  const sfcs = [...files(join(root, 'src')).filter((f) => f.endsWith('.vue')), ...listed];
  rmSync(out, { recursive: true, force: true });
  const maps = new Map();
  try {
    for (const file of sfcs) {
      const inside = file.startsWith(`${root}/`);
      const target = join(out, inside ? `${relative(root, file)}.ts` : join('__outside', `${relative(resolve(root, '../..'), file)}.ts`));
      const rel = relative(process.cwd(), file);
      const text = seeds[file] ?? readFileSync(file, 'utf8');
      const { code, lines } = generate(rel, text);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, code);
      maps.set(resolve(target), { rel, lines });
    }
    for (const f of Object.keys(seeds)) if (!sfcs.includes(f)) throw new Error(`a seed for ${f}, which is not one of the app's SFCs`);
    writeFileSync(join(out, 'tsconfig.json'), JSON.stringify({
      extends: '../tsconfig.json',
      compilerOptions: { noEmit: true, allowImportingTsExtensions: true, rootDirs: ['..', '.'] },
      include: [...include.filter((p) => !p.endsWith('.vue')).map((p) => `../${p}`), './**/*.ts'],
    }));
    const tsc = join(dirname(fileURLToPath(import.meta.resolve('typescript7/package.json'))), 'bin', 'tsc');
    let output = '';
    try {
      execFileSync(process.execPath, [tsc, '-p', join(out, 'tsconfig.json'), '--pretty', 'false'], { cwd: root, encoding: 'utf8' });
    } catch (e) {
      output = `${e.stdout ?? ''}${e.stderr ?? ''}`;
    }
    const errors = [];
    for (const line of output.split('\n')) {
      const m = /^(.+?)\((\d+),(\d+)\): (error TS\d+: .*)$/.exec(line);
      if (!m) { if (line.trim() && !errors.length) errors.push(line); else if (line.trim()) errors[errors.length - 1] += `\n${line}`; continue; }
      const map = maps.get(resolve(root, m[1]));
      if (!map) { errors.push(`${relative(process.cwd(), resolve(root, m[1]))}(${m[2]},${m[3]}): ${m[4]}`); continue; }
      // The nearest mapped line at or above the error: the template expression (or script line) it sits in.
      let k = Number(m[2]) - 1;
      while (k > 0 && !map.lines[k]?.loc) k--;
      const loc = map.lines[k]?.loc;
      // A script line keeps its column (offset by the tag on the block's first line); a template error is
      // reported at its expression's start.
      const genCol = Number(m[3]) - 1;
      const sameLine = Number(m[2]) - 1 === k;
      const col = loc?.script ? Number(m[3]) + (sameLine && k > 0 && map.lines[k - 1]?.loc?.script ? 0 : loc.column - 1)
        : sameLine && loc && loc.from >= 0 && genCol >= loc.from ? loc.column + genCol - loc.from : loc?.column;
      errors.push(`${map.rel}(${loc?.line ?? '?'},${col ?? '?'}): ${m[4]}`);
    }
    return { ok: errors.length === 0, errors, sfcs: sfcs.length };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { ok, errors, sfcs } = check(process.cwd());
    for (const e of errors) console.error(e);
    console.log(`check-sfc-types: ${sfcs} SFCs, ${ok ? 'no errors' : `${errors.length} error(s)`} (TypeScript 7)`);
    process.exit(ok ? 0 : 1);
  } catch (e) {
    if (!(e instanceof Unsupported)) throw e;
    console.error(e.message);
    process.exit(2);
  }
}

export { Unsupported };
