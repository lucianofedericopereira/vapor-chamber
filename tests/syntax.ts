/**
 * TypeScript syntax read without TypeScript's compiler API, through rolldown's parser (oxc), for the tests that only need syntax.
 * Why: TypeScript 7 ships no stable compiler API (docs/typescript.md), and these checks never needed its type checker; on a syntax parser they run under any TypeScript version.
 * Shows: each function answers as the TypeScript 6 call it replaced: measured side by side over every .d.ts in dist, every .ts in src and the edge cases tests/syntax.test.ts pins.
 * See: docs/typescript.md, log 36.F60.5
 */
import { parseAst } from 'rolldown/parseAst';

/** An ESTree / TS-ESTree node as rolldown returns it. */
type Node = { type: string; start: number; end: number; [key: string]: unknown };

const isNode = (v: unknown): v is Node => typeof v === 'object' && v !== null && typeof (v as Node).type === 'string';

function program(text: string, fileName: string): Node {
  const lang = fileName.endsWith('.d.ts') ? 'dts' : fileName.endsWith('.ts') ? 'ts' : 'js';
  return parseAst(text, { lang }, fileName) as unknown as Node;
}

/** Visits every node in source order, with its ancestors, nearest last. */
function walk(node: Node, visit: (node: Node, ancestors: readonly Node[]) => void, ancestors: Node[] = []): void {
  visit(node, ancestors);
  ancestors.push(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) walk(item, visit, ancestors);
    } else if (isNode(value)) {
      walk(value, visit, ancestors);
    }
  }
  ancestors.pop();
}

const stringOf = (n: unknown): string | undefined => (isNode(n) && n.type === 'Literal' && typeof n.value === 'string' ? n.value : undefined);

/** Syntax that makes a file a module for `preProcessFile`, which then reads a top-level `declare module 'x'` as an augmentation. */
const MODULE_SYNTAX = new Set(['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration', 'ExportDefaultDeclaration', 'TSExportAssignment', 'TSImportEqualsDeclaration', 'ImportExpression', 'TSImportType']);
/** Nodes whose source opens a brace: TypeScript's scanner counts module syntax only at brace depth 0. */
const BRACED = new Set(['BlockStatement', 'StaticBlock', 'ClassBody', 'ObjectExpression', 'ObjectPattern', 'SwitchStatement', 'TSModuleBlock', 'TSInterfaceBody', 'TSTypeLiteral', 'TSEnumBody', 'TSMappedType']);

const isRequireCall = (node: Node): boolean =>
  node.type === 'CallExpression' && (node.callee as Node).type === 'Identifier' && (node.callee as Node).name === 'require' && (node.arguments as Node[]).length === 1;

/** As `preProcessFile` decides it: module syntax, an `import()` or a `require()` call, at brace depth 0. Measured, log 36.F60.5. */
function isModuleFile(root: Node): boolean {
  let module = false;
  walk(root, (node, ancestors) => {
    if (module || !(MODULE_SYNTAX.has(node.type) || isRequireCall(node))) return;
    if (!ancestors.some((a) => BRACED.has(a.type))) module = true;
  });
  return module;
}

/**
 * The module specifiers a file names, as `ts.preProcessFile(text, true, true).importedFiles` lists them:
 * imports (type-only included), `export ... from`, `import()` calls and types, `import x = require()` and
 * `require()` calls, in source order; then, in a file that is a module, each top-level `declare module 'x'`,
 * an augmentation. One difference, by intent: `export * as ns from 'x'` is listed, where TypeScript 6's scanner
 * skipped it (log 36.F60.5); no file of this repository writes one.
 */
export function importedFiles(text: string, fileName: string): string[] {
  const found: { at: number; name: string }[] = [];
  const root = program(text, fileName);
  walk(root, (node) => {
    let name: string | undefined;
    if (node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration' || node.type === 'ExportNamedDeclaration') name = stringOf(node.source);
    else if (node.type === 'ImportExpression' || node.type === 'TSImportType') name = stringOf(node.source);
    else if (node.type === 'TSExternalModuleReference') name = stringOf(node.expression);
    else if (isRequireCall(node)) name = stringOf((node.arguments as Node[])[0]);
    if (name !== undefined) found.push({ at: node.start, name });
  });
  const body = root.body as Node[];
  const augmentations = isModuleFile(root)
    ? body.filter((s) => s.type === 'TSModuleDeclaration' && (s.id as Node).type === 'Literal').map((s) => String((s.id as Node).value))
    : [];
  return [...found.sort((a, b) => a.at - b.at).map((f) => f.name), ...augmentations];
}

/**
 * The `/// <reference types="..." />` directives at the head of a file, as `preProcessFile`'s
 * `typeReferenceDirectives` names them. TypeScript honours a triple-slash directive only in the comments
 * before the first statement; rolldown's AST keeps no comments, so the head is read as text.
 */
export function typeReferences(text: string): string[] {
  const names: string[] = [];
  let i = 0;
  for (;;) {
    while (i < text.length && /\s/.test(text[i] as string)) i++;
    if (text.startsWith('//', i)) {
      const end = text.indexOf('\n', i);
      const line = text.slice(i, end === -1 ? text.length : end);
      const m = /^\/\/\/\s*<reference\s+types\s*=\s*(["'])(.*?)\1/.exec(line);
      if (m) names.push(m[2] as string);
      i = end === -1 ? text.length : end + 1;
    } else if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      return names;
    }
  }
}

/**
 * The names of the modules and namespaces a file's top-level statements declare (`declare module 'x'`,
 * `namespace N`, `declare global`), as `source.statements.filter(ts.isModuleDeclaration)` gives them,
 * exported ones included.
 */
export function declaredModules(text: string, fileName = 'x.d.ts'): string[] {
  const names: string[] = [];
  for (const statement of program(text, fileName).body as Node[]) {
    const decl = statement.type === 'ExportNamedDeclaration' && isNode(statement.declaration) ? statement.declaration : statement;
    if (decl.type !== 'TSModuleDeclaration') continue;
    // `namespace A.B` is a qualified name here and nested declarations in TypeScript's tree, named by its first segment.
    let id = decl.id as Node;
    while (id.type === 'TSQualifiedName') id = id.left as Node;
    names.push(id.type === 'Literal' ? String(id.value) : String(id.name));
  }
  return names;
}

/** In TypeScript's tree a method, getter or setter is not a function expression; in ESTree its body is one. */
function isFunctionBoundary(node: Node, parent: Node | undefined): boolean {
  if (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionDeclaration') return true;
  if (node.type !== 'FunctionExpression') return false;
  if (parent?.type === 'MethodDefinition') return false;
  if (parent?.type === 'Property' && (parent.method === true || parent.kind === 'get' || parent.kind === 'set')) return false;
  return true;
}

/**
 * A source file's runtime static imports (not `import type`) and each `import()` with where it runs: 'beforeEach',
 * "extend('name')" for a fixture, 'module load' outside any function, or 'a function not passed to a hook or a fixture'.
 */
export function importsOf(text: string, fileName: string): { statics: string[]; dynamics: { specifier: string; runsIn: string }[] } {
  const statics: string[] = [];
  const dynamics: { specifier: string; runsIn: string }[] = [];
  walk(program(text, fileName), (node, ancestors) => {
    if (node.type === 'ImportDeclaration' && node.importKind !== 'type') statics.push(stringOf(node.source) as string);
    if (node.type !== 'ImportExpression') return;
    let at = ancestors.length - 1;
    while (at >= 0 && !isFunctionBoundary(ancestors[at] as Node, ancestors[at - 1])) at--;
    let runsIn = at < 0 ? 'module load' : 'a function not passed to a hook or a fixture';
    const fn = ancestors[at];
    const call = at > 0 ? ancestors[at - 1] : undefined;
    if (fn && call?.type === 'CallExpression' && (call.arguments as Node[]).includes(fn)) {
      const callee = call.callee as Node;
      const first = (call.arguments as Node[])[0];
      if (callee.type === 'Identifier' && callee.name === 'beforeEach') runsIn = 'beforeEach';
      const property = callee.property as Node | undefined;
      if (callee.type === 'MemberExpression' && callee.computed === false && property?.type === 'Identifier' && property.name === 'extend' && stringOf(first) !== undefined) {
        runsIn = `extend('${stringOf(first)}')`;
      }
    }
    // As `(arg as ts.StringLiteral).text` read it: a string's value, or an identifier's name (`import(VUE_PKG)`).
    const source = node.source as Node;
    dynamics.push({ specifier: (stringOf(source) ?? (source.type === 'Identifier' ? source.name : undefined)) as string, runsIn });
  });
  return { statics, dynamics };
}
