/**
 * The export graph of the published entry points, read from source syntax: which names each entry exports
 * and the declarations each name resolves to, as TypeScript's `getExportsOfModule` and `getAliasedSymbol`
 * answer them for this repository's constructs.
 *
 * A symbol here is the merge TypeScript makes: every top-level declaration of one name in one file (a
 * `const X` and a `type X` are one symbol), plus the declarations a `declare module './file'` augmentation
 * adds, appended after the file's own as TypeScript's `mergeSymbol` appends them. A name that resolves into
 * a package outside src is an external symbol, `{ external, name }`: the printer decides what it can say
 * about one, and refuses the rest.
 *
 * Anything this file does not model throws, naming the file and the construct: a reference that cannot
 * drift silently has to fail loudly when the source grows a shape it was not built for.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative } from 'node:path';
import { parseAst } from 'rolldown/parseAst';

const fail = (file, what) => {
  throw new Error(`[generate-api-docs] ${file}: ${what} is not modelled; extend scripts/api-docs/graph.mjs`);
};

/** Declaration node types and the symbol meaning each carries. */
const DECLARATIONS = {
  FunctionDeclaration: 'Function',
  TSDeclareFunction: 'Function',
  ClassDeclaration: 'Class',
  TSInterfaceDeclaration: 'Interface',
  TSTypeAliasDeclaration: 'TypeAlias',
  TSEnumDeclaration: 'Enum',
  VariableDeclaration: 'Variable',
};

/** `./x` from `src/a.ts` to the file the bundler resolution finds, or null for a package. */
function resolveSpecifier(from, specifier) {
  if (!specifier.startsWith('.')) return null;
  const raw = normalize(join(dirname(from), specifier));
  const base = raw.replace(/\.[mc]?js$/, '');
  const dts = raw.endsWith('.mjs') ? '.d.mts' : raw.endsWith('.cjs') ? '.d.cts' : '.d.ts';
  for (const candidate of [`${base}.ts`, `${base}${dts}`, join(base, 'index.ts'), join(base, 'index.d.ts')]) if (existsSync(candidate)) return candidate;
  fail(from, `the import '${specifier}' (no file found for it)`);
}

/**
 * The declaration file a package specifier names, read from the package's "exports" (the `import` types
 * first, as the bundler resolution reads them) or its "types". Looked up from `from`'s directory and then
 * from the working directory, since the emitted declarations sit in a temporary directory.
 */
export function resolvePackage(from, specifier) {
  const parts = specifier.split('/');
  const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  const sub = specifier.slice(name.length);
  for (let dir = dirname(from); ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name, 'package.json');
    if (existsSync(candidate)) return typesOf(dirname(candidate), sub);
    if (dirname(dir) === dir) break;
  }
  const candidate = join('node_modules', name, 'package.json');
  if (existsSync(candidate)) return typesOf(dirname(candidate), sub);
  fail(from, `the package '${specifier}' (not installed)`);
}

function typesOf(dir, sub) {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const pick = (c) => (typeof c === 'string' ? (/\.d\.[mc]?ts$/.test(c) ? c : undefined) : c && (pick(c.import) ?? pick(c.types) ?? pick(c.default)));
  const entry = pkg.exports?.[sub ? `.${sub}` : '.'];
  const found = (entry && (typeof entry === 'object' ? entry.types ?? pick(entry) : undefined)) ?? (!sub ? pkg.types ?? pkg.typings : undefined);
  if (!found) fail(dir, `the types of '${sub || '.'}'`);
  // One spelling per file, relative to the working directory, so a symbol has one identity however it was reached.
  const path = join(dir, found);
  const rel = relative(process.cwd(), path);
  return rel.startsWith('..') || isAbsolute(rel) ? path : rel;
}

/** A specifier from `from` to a file: a relative one for a file, a package's own declarations for a package. */
export function resolveModule(from, specifier) {
  // A Node built-in is an ambient module (@types/node's `declare module 'node:x'`): it stays external.
  if (specifier.startsWith('node:')) return null;
  return resolveSpecifier(from, specifier) ?? resolvePackage(from, specifier);
}

const modules = new Map();

/**
 * One file's top level: `decls` name -> declarations (exported or not, in source order), `imports` local ->
 * where it comes from, `named` exported name -> its target, `stars` the `export *` targets, `augments` the
 * `declare module` blocks.
 */
export function moduleOf(file) {
  if (modules.has(file)) return modules.get(file);
  const text = readFileSync(file, 'utf8');
  const ast = parseAst(text, { lang: /\.d\.[mc]?ts$/.test(file) ? 'dts' : 'ts' }, file);
  const m = { file, text, ast, decls: new Map(), exported: new Set(), imports: new Map(), named: new Map(), stars: [], augments: [], namespaces: new Map() };
  modules.set(file, m);
  // A package's declarations are read, not checked: what this graph does not model there is skipped, and a
  // lookup that needed it fails where the lookup is made.
  const pkgFile = /(^|\/)node_modules\//.test(file);
  const fail = (f, what) => {
    if (!pkgFile) {
      throw new Error(`[generate-api-docs] ${f}: ${what} is not modelled; extend scripts/api-docs/graph.mjs`);
    }
  };

  const declare = (node, statement, isExported) => {
    const meaning = DECLARATIONS[node.type];
    if (node.type === 'TSModuleDeclaration' && node.id?.type === 'Identifier') {
      m.namespaces.set(node.id.name, node);
      if (isExported) m.exported.add(node.id.name);
      return;
    }
    if (!meaning) return fail(file, `a top-level ${node.type}`);
    const names = node.type === 'VariableDeclaration' ? node.declarations.map((d) => d) : [node];
    for (const holder of names) {
      if (holder.id?.type !== 'Identifier') {
        fail(file, `a ${node.type} without a plain name`);
        continue;
      }
      const name = holder.id.name;
      if (!m.decls.has(name)) m.decls.set(name, []);
      m.decls.get(name).push({ file, meaning, node: holder, statement, list: node });
      if (isExported) m.exported.add(name);
    }
  };

  for (const statement of ast.body) {
    switch (statement.type) {
      case 'ImportDeclaration': {
        const from = statement.source.value;
        for (const s of statement.specifiers) {
          if (s.type === 'ImportSpecifier') m.imports.set(s.local.name, { from, imported: s.imported.name ?? s.imported.value });
          else if (s.type === 'ImportDefaultSpecifier') m.imports.set(s.local.name, { from, imported: 'default' });
          else m.imports.set(s.local.name, { from, namespace: true });
        }
        break;
      }
      case 'ExportNamedDeclaration': {
        if (statement.declaration) {
          if (statement.declaration.type === 'TSModuleDeclaration' && !pkgFile) fail(file, 'an exported namespace');
          declare(statement.declaration, statement, true);
        }
        for (const s of statement.specifiers ?? []) {
          const local = s.local.name ?? s.local.value;
          const exported = s.exported.name ?? s.exported.value;
          m.named.set(exported, statement.source ? { from: statement.source.value, imported: local } : { local });
        }
        break;
      }
      case 'ExportAllDeclaration':
        if (statement.exported) {
          fail(file, '`export * as name`');
          break;
        }
        m.stars.push(statement.source.value);
        break;
      case 'ExportDefaultDeclaration':
      case 'TSExportAssignment':
      case 'TSImportEqualsDeclaration':
        fail(file, statement.type);
        break;
      case 'TSModuleDeclaration':
        // `declare global` adds to the global scope, which no entry exports; `declare module 'pkg'` augments a
        // package, which no entry re-exports through this graph; `declare module './file'` merges into a symbol here.
        if (statement.global || statement.kind === 'global') break;
        if (statement.id?.type === 'Literal') {
          if (statement.id.value.startsWith('.')) m.augments.push(statement);
          break;
        }
        if (pkgFile) declare(statement, statement, false);
        else fail(file, 'a namespace');
        break;
      default:
        if (DECLARATIONS[statement.type]) declare(statement, statement, false);
    }
  }
  return m;
}

const symbols = new Map();

/** The merged symbol of `name` declared at the top level of `file`. */
export function symbolOf(file, name) {
  const key = `${file}#${name}`;
  if (!symbols.has(key)) {
    const declarations = moduleOf(file).decls.get(name);
    if (!declarations) fail(file, `the name ${name} (declared nowhere at the top level)`);
    symbols.set(key, { key, file, name, declarations: [...declarations] });
  }
  return symbols.get(key);
}

/** What `name` exported from `file` is, through every alias: a symbol, an external, or undefined. */
export function resolveExport(file, name, seen = new Set(), follow = false) {
  const visit = `${file}#${name}`;
  if (seen.has(visit)) fail(file, `a circular re-export of ${name}`);
  seen.add(visit);
  const m = moduleOf(file);
  const named = m.named.get(name);
  if (named) {
    if ('local' in named) return resolveLocal(file, named.local, seen, follow);
    const target = follow ? resolveModule(file, named.from) : resolveSpecifier(file, named.from);
    return target ? resolveExport(target, named.imported, seen, follow) : { external: named.from, name: named.imported };
  }
  if (m.exported.has(name)) return m.namespaces.has(name) ? { namespace: m.namespaces.get(name), file, name } : symbolOf(file, name);
  if (name === 'default') return undefined;
  const found = new Set();
  for (const star of m.stars) {
    const target = follow ? resolveModule(file, star) : resolveSpecifier(file, star);
    if (!target) fail(file, `\`export * from '${star}'\``);
    const r = resolveExport(target, name, new Set(seen), follow);
    if (r) found.add(r);
  }
  // Two stars naming different symbols make the name ambiguous, and TypeScript leaves it out.
  return found.size === 1 ? [...found][0] : undefined;
}

export function resolveLocal(file, local, seen = new Set(), follow = false) {
  const m = moduleOf(file);
  const imported = m.imports.get(local);
  if (imported) {
    if (imported.namespace) return { namespaceImport: imported.from, file, name: local };
    const target = follow ? resolveModule(file, imported.from) : resolveSpecifier(file, imported.from);
    return target ? resolveExport(target, imported.imported, seen, follow) : { external: imported.from, name: imported.imported };
  }
  if (m.namespaces.has(local)) return { namespace: m.namespaces.get(local), file, name: local };
  return symbolOf(file, local);
}

/** Every name `file` exports, in no particular order (the page sorts them), with what each resolves to. */
export function exportsOf(file, seen = new Set()) {
  const out = new Map();
  if (seen.has(file)) return out;
  seen.add(file);
  const m = moduleOf(file);
  for (const name of m.named.keys()) out.set(name, resolveExport(file, name));
  for (const name of m.exported) out.set(name, resolveExport(file, name));
  const fromStars = new Map();
  for (const star of m.stars) {
    const target = resolveSpecifier(file, star);
    for (const [name, symbol] of exportsOf(target, new Set(seen))) {
      if (name === 'default' || out.has(name)) continue;
      if (!fromStars.has(name)) fromStars.set(name, new Set());
      fromStars.get(name).add(symbol);
    }
  }
  for (const [name, found] of fromStars) if (found.size === 1) out.set(name, [...found][0]);
  return out;
}

/**
 * Applies every `declare module './file'` block in `files` (the program's source files, in program order):
 * each declaration in one joins the target file's symbol of that name, after the declarations already there.
 */
export function applyAugmentations(files) {
  for (const file of files) {
    for (const block of moduleOf(file).augments) {
      const target = resolveSpecifier(file, block.id.value);
      for (const statement of block.body?.body ?? []) {
        const node = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
        const meaning = DECLARATIONS[node?.type];
        if (!meaning || node.type === 'VariableDeclaration') fail(file, `a ${node?.type} inside declare module`);
        const symbol = symbolOf(target, node.id.name);
        symbol.declarations.push({ file, meaning, node, statement, list: node, augmentation: true });
      }
    }
  }
}

/** Every src file the entries reach through imports and re-exports, in the order TypeScript's program lists them. */
export function programFiles(entries) {
  const order = [];
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const m = moduleOf(file);
    for (const statement of m.ast.body) {
      const spec = statement.source?.value;
      if (spec && (statement.type === 'ImportDeclaration' || statement.type.startsWith('Export'))) {
        const target = resolveSpecifier(file, spec);
        if (target) visit(target);
      }
    }
    order.push(file);
  };
  for (const entry of entries) visit(entry);
  return order;
}

/** The end of the token before `statement`: the previous statement's end, the `{` of its block, or 0. */
function previousEnd(file, statement) {
  const m = moduleOf(file);
  const scan = (body, openEnd) => {
    const i = body.indexOf(statement);
    return i < 0 ? undefined : i === 0 ? openEnd : body[i - 1].end;
  };
  const top = scan(m.ast.body, 0);
  if (top !== undefined) return top;
  for (const block of m.augments) {
    const r = scan(block.body.body, block.body.start + 1);
    if (r !== undefined) return r;
  }
  fail(file, 'a statement outside the top level and the augmentation blocks');
}

/**
 * The comment-carrying places TypeScript visits for one declaration (`getJSDocCommentsAndTags`), each as
 * `{ text, prevEnd, start }`: a variable's own position and, for the first in its list, its statement; any
 * other declaration's statement (whose `export` keyword TypeScript counts as part of the declaration).
 */
export function commentHosts(declaration) {
  const { file, node, statement, list } = declaration;
  const text = moduleOf(file).text;
  const hosts = [];
  if (node.type === 'VariableDeclarator') {
    if (node.init) {
      const between = text.slice(node.id.end, node.init.start);
      if (between.includes('/**')) fail(file, `a doc comment on the initializer of ${node.id.name}`);
    }
    const before = text.slice(list.start, node.start);
    if (before.includes('/**')) fail(file, `a doc comment between the keyword and ${node.id.name}`);
    if (list.declarations[0] !== node) return hosts;
  }
  hosts.push({ text, prevEnd: previousEnd(file, statement), start: statement.start });
  return hosts;
}
