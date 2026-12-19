/**
 * The API reference pages, assembled from the export graph (graph.mjs), the doc comments (jsdoc.mjs) and the
 * signatures (types.mjs): the page format is scripts/generate-api-docs.mjs's, unchanged.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyAugmentations, commentHosts, exportsOf, moduleOf, programFiles } from './graph.mjs';
import { documentation, jsDocBlocks, ownedBlocks, tags as jsDocTags } from './jsdoc.mjs';
import { packageSymbol, signatureLines } from './types.mjs';

const KINDS = [
  ['Function', 'Functions', 'Function'],
  ['Class', 'Classes', 'Class'],
  ['Interface', 'Interfaces', 'Interface'],
  ['Type alias', 'Type aliases', 'TypeAlias'],
  ['Enum', 'Enums', 'Enum'],
  ['Variable', 'Variables', 'Variable'],
  ['Namespace', 'Namespaces', 'Module'],
];
const VALUE = new Set(['Function', 'Class', 'Enum', 'Variable']);

const kindOf = (symbol) => {
  const meanings = new Set(symbol.declarations.map((d) => d.meaning));
  for (const [label, , meaning] of KINDS) if (meanings.has(meaning)) return label;
  return 'Value';
};
const pluralOf = (kind) => KINDS.find(([label]) => label === kind)?.[1] ?? kind;

/** TypeScript's `valueDeclaration ?? declarations[0]`. */
export const mainDeclaration = (symbol) => symbol.declarations.find((d) => VALUE.has(d.meaning)) ?? symbol.declarations[0];

/** Where TypeScript's `getStart()` puts a declaration: a variable at its name, anything else at its first keyword. */
export const declarationStart = (d) => (d.node.type === 'VariableDeclarator' ? d.node.start : d.statement.start);

const lineOf = (text, pos) => text.slice(0, pos).split('\n').length;

/** Runs TypeScript 7 over the project into a temporary directory: the declarations every signature is read from. */
function emitDeclarations(cwd) {
  const tsc = join(dirname(fileURLToPath(import.meta.resolve('typescript7/package.json'))), 'bin', 'tsc');
  const out = mkdtempSync(join(tmpdir(), 'vc-api-dts-'));
  try {
    execFileSync(process.execPath, [tsc, '-p', 'tsconfig.json', '--outDir', out, '--rootDir', '.', '--declaration', '--emitDeclarationOnly', '--noEmit', 'false', '--declarationMap', 'false'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    rmSync(out, { recursive: true, force: true });
    throw new Error(`[generate-api-docs] TypeScript 7 could not emit declarations:\n${e.stdout ?? ''}${e.stderr ?? ''}`);
  }
  return out;
}

export function generate({ cwd = process.cwd(), outDir }) {
  process.chdir(cwd);
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const REPO = String(pkg.repository?.url ?? pkg.repository ?? '').replace(/^git\+/, '').replace(/\.git$/, '');
  const BLOB = REPO ? `${REPO}/blob/main` : '';
  const sourceLink = (file, label = `\`${file}\``) => (BLOB ? `[${label}](${BLOB}/${file})` : label);

  const entryPoints = Object.entries(pkg.exports)
    .filter(([subpath]) => subpath !== './package.json' && !subpath.includes('iife'))
    .map(([subpath, conditions]) => ({
      subpath,
      specifier: subpath === '.' ? pkg.name : `${pkg.name}/${subpath.slice(2)}`,
      file: conditions.import.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts'),
    }));
  if (!outDir) return { entryPoints };

  applyAugmentations(programFiles(entryPoints.map((e) => e.file)));
  const dtsDir = emitDeclarations(cwd);

  try {
    const blocksCache = new Map();
    const blocksOf = (symbol) => {
      if (!blocksCache.has(symbol)) {
        blocksCache.set(symbol, symbol.declarations.map((d) => ownedBlocks(commentHosts(d).map((h) => jsDocBlocks(h.text, h.prevEnd, h.start, `${d.file} ${symbol.name}`)))));
      }
      return blocksCache.get(symbol);
    };
    const resolvesIn = (file) => (name) => {
      const m = moduleOf(file);
      const head = name.split('.')[0];
      return m.decls.has(head) || m.imports.has(head);
    };
    const docOf = (symbol) => documentation(blocksOf(symbol), resolvesIn(symbol.declarations[0].file));
    const tagsOf = (symbol) => jsDocTags(blocksOf(symbol), resolvesIn(symbol.declarations[0].file));

    const anchor = (name) => name.toLowerCase().replace(/[^a-z0-9_]+/g, '-').replace(/^-|-$/g, '');
    const escapeCell = (text) => text.replace(/\|/g, '\\|').replace(/\n+/g, ' ');

    const printsSource = (symbol) => ['Interface', 'TypeAlias'].includes(mainDeclaration(symbol).meaning);

    function signatureOf(symbol, publicName) {
      if (printsSource(symbol)) {
        const d = mainDeclaration(symbol);
        const text = moduleOf(d.file).text;
        const end = d.statement.type === 'ExportNamedDeclaration' ? d.statement.end : d.node.end;
        return text.slice(declarationStart(d), end).split('\n');
      }
      return signatureLines(symbol, publicName, { dtsDir });
    }

    function renderSymbol(symbol, publicName) {
      const out = [];
      const tags = tagsOf(symbol);
      out.push(`### ${publicName}`, '');
      const meta = [`**${kindOf(symbol)}**`];
      // A package's declaration has no source link, as TypeScript 6's generator left node_modules unlinked.
      if (!/(^|\/)node_modules\//.test(symbol.declarations[0].file)) {
        const d = symbol.declarations[0];
        const file = relative(cwd, resolve(d.file));
        const line = lineOf(moduleOf(d.file).text, declarationStart(d));
        meta.push(BLOB ? `[${file}:${line}](${BLOB}/${file}#L${line})` : `${file}:${line}`);
      }
      out.push(meta.join(' - '), '');
      const deprecated = tags.find((tag) => tag.name === 'deprecated');
      if (deprecated) out.push(`> **Deprecated.** ${deprecated.text || 'See below.'}`, '');
      out.push('```ts', ...signatureOf(symbol, publicName), '```', '');
      const doc = docOf(symbol);
      if (doc) out.push(doc, '');
      const params = tags.filter((tag) => tag.name === 'param');
      if (params.length) {
        out.push('| parameter | description |', '|---|---|');
        for (const tag of params) {
          const space = tag.text.indexOf(' ');
          const name = space === -1 ? tag.text : tag.text.slice(0, space);
          out.push(`| \`${name}\` | ${escapeCell(space === -1 ? '' : tag.text.slice(space + 1))} |`);
        }
        out.push('');
      }
      const returns = tags.find((tag) => tag.name === 'returns');
      if (returns) out.push(`**Returns:** ${returns.text}`, '');
      for (const tag of tags.filter((tag) => tag.name === 'example')) {
        out.push(tag.text.includes('```') ? tag.text : ['```ts', tag.text, '```'].join('\n'), '');
      }
      const see = tags.filter((tag) => tag.name === 'see');
      if (see.length) out.push(`**See also:** ${see.map((t) => t.text).join(', ')}`, '');
      return out.join('\n');
    }

    /** As the TypeScript 6 generator: stars to other entries, and the names this file exports itself. */
    function starredEntries(entry) {
      const m = moduleOf(entry.file);
      const stars = [];
      const own = new Set([...m.named.keys(), ...m.exported]);
      for (const spec of m.stars) {
        // `./index.js` names `./index.ts`, as graph.mjs's resolveSpecifier reads it.
        const target = join(dirname(entry.file), `${spec.replace(/\.[mc]?js$/, '')}.ts`);
        const other = entryPoints.find((e) => e.file === target);
        if (other) stars.push(other);
      }
      const starred = new Set();
      for (const other of stars) for (const name of exportsOf(other.file).keys()) if (!own.has(name)) starred.add(name);
      return { stars, starred };
    }

    const pageOf = (entry) => `${entry.subpath === '.' ? 'index' : entry.subpath.slice(2).replace(/\//g, '-')}.md`;

    function renderEntry(entry) {
      const { stars, starred } = starredEntries(entry);
      const symbols = [...exportsOf(entry.file)]
        .filter(([name, symbol]) => symbol && !starred.has(name))
        .map(([name, symbol]) => ({ name, symbol: symbol.external ? packageSymbol(symbol, entry.file) : symbol }))
        .filter(({ symbol }) => !tagsOf(symbol).some((tag) => tag.name === 'internal'))
        .sort((a, b) => a.name.localeCompare(b.name));
      const grouped = new Map();
      for (const s of symbols) {
        const kind = kindOf(s.symbol);
        if (!grouped.has(kind)) grouped.set(kind, []);
        grouped.get(kind).push(s);
      }
      const order = KINDS.map(([label]) => label).filter((label) => grouped.has(label));
      const body = [
        '<!-- GENERATED by `npm run docs` (scripts/generate-api-docs.mjs) - do not edit by hand. -->',
        `# \`${entry.specifier}\``,
        '',
        `Source: ${sourceLink(entry.file)}. ${symbols.length} public export${symbols.length === 1 ? '' : 's'}${stars.length ? ' on this page' : ''}.`,
        '',
        '```ts',
        `import { ... } from '${entry.specifier}';`,
        '```',
        '',
      ];
      for (const other of stars) body.push(`Also exports everything from [\`${other.specifier}\`](${pageOf(other)}), documented there.`, '');
      body.push('## Contents', '');
      for (const kind of order) body.push(`**${pluralOf(kind)}:** ${grouped.get(kind).map((s) => `[\`${s.name}\`](#${anchor(s.name)})`).join(' ')}`, '');
      for (const kind of order) {
        body.push(`## ${pluralOf(kind)}`, '');
        for (const s of grouped.get(kind)) body.push(renderSymbol(s.symbol, s.name));
      }
      return { markdown: `${body.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`, count: symbols.length };
    }

    // Every page is rendered before anything is written: a run that throws leaves docs/api as it was.
    const pages = new Map();
    const index = [];
    let total = 0;
    for (const entry of entryPoints) {
      const { markdown, count } = renderEntry(entry);
      const name = pageOf(entry);
      pages.set(name, markdown);
      index.push({ name, entry, count });
      total += count;
    }
    pages.set(
      'README.md',
      `<!-- GENERATED by \`npm run docs\` (scripts/generate-api-docs.mjs) - do not edit by hand. -->
# ${pkg.name} v${pkg.version} API reference

Generated from the TypeScript compiler, so it cannot drift from the source. The
entry points below are derived from \`package.json\` "exports": every published
subpath is here, and nothing that is not published is.

The \`iife\` builds are deliberately absent. They install a \`VaporChamber\`
global instead of exporting a module, and their surface is a variant contract -
see [\`docs/BUNDLE-SIZES.md\`](../BUNDLE-SIZES.md).

**${total} public exports across ${index.length} entry points**, each on the page of the entry
that declares or names it.

| entry point | source | exports on the page |
|---|---|--:|
${index.map(({ name, entry, count }) => `| [\`${entry.specifier}\`](${name}) | ${sourceLink(entry.file)} | ${count} |`).join('\n')}
`,
    );
    rmSync(outDir, { recursive: true, force: true });
    mkdirSync(outDir, { recursive: true });
    for (const [name, markdown] of pages) writeFileSync(join(outDir, name), markdown);
    return { entryPoints, total, outDir };
  } finally {
    rmSync(dtsDir, { recursive: true, force: true });
  }
}
