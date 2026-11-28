/**
 * tests/syntax.ts, the TypeScript syntax helpers the suite reads source and declarations with, held to the answers TypeScript 6 gave.
 * Why: three tests moved off `ts.preProcessFile` and `ts.createSourceFile` (TypeScript 7 ships no stable compiler API); a helper that drifted from what they replaced would let a packaging or lazy-import regression through silently.
 * Shows: each construct answers as TypeScript 6 did, measured side by side on 2026-11-27 over every .d.ts in dist, every .ts in src and these cases (log 36.F60.5): imports and type-only imports, `export ... from`, `import()` calls and types, `import x = require()`, `require()`, augmentations after the imports in a module file and not in a script, triple-slash type references at the head only, declared module and namespace names, and where an `import()` runs. One difference is intended: `export * as ns from` is listed, which TypeScript 6's scanner missed.
 * See: tests/syntax.ts, tests/vitest-consumer.test.ts, tests/vitest-entry.test.ts, tests/vitest-plugin.test.ts, docs/typescript.md
 */
import { describe, expect, it } from 'vitest';
import { declaredModules, importedFiles, importsOf, typeReferences } from './syntax';

describe('importedFiles, as preProcessFile(text, true, true).importedFiles', () => {
  it('imports, type-only ones included, and export ... from, in source order', () => {
    const text = 'import type { A } from "./a";\nimport { type B } from "./b";\nimport "./side";\nexport { c } from "./c";\nexport * from "./d";';
    expect(importedFiles(text, 'x.ts')).toEqual(['./a', './b', './side', './c', './d']);
  });

  it('import() in types, import x = require() and require()', () => {
    expect(importedFiles('type T = import("./t").T;\nexport declare function f(): import("./u").U;', 'x.d.ts')).toEqual(['./t', './u']);
    expect(importedFiles('import x = require("./x");\nconst y = require("./y");', 'x.ts')).toEqual(['./x', './y']);
  });

  it('a top-level declare module is an augmentation, listed last, only in a file that is a module', () => {
    expect(importedFiles('export {};\ndeclare module "./sig" { interface S {} }\nimport "./z";', 'x.ts')).toEqual(['./z', './sig']);
    expect(importedFiles('declare module "amb" { }\ninterface Q {}', 'x.ts')).toEqual([]);
    expect(importedFiles('export default 1;\ndeclare module "aug3" { }', 'x.ts')).toEqual(['aug3']);
  });

  it('module syntax counts at brace depth 0 only, as TypeScript scans it', () => {
    expect(importedFiles('import("dyn");\ndeclare module "a1" { }', 'x.ts')).toEqual(['dyn', 'a1']);
    expect(importedFiles('const r = require("q");\ndeclare module "a3" { }', 'x.ts')).toEqual(['q', 'a3']);
    expect(importedFiles('type T = import("t").T;\ndeclare module "a4" { }', 'x.ts')).toEqual(['t', 'a4']);
    expect(importedFiles('declare const x: 1;\nexport = x;\ndeclare module "a5" { }', 'x.ts')).toEqual(['a5']);
    expect(importedFiles('function f() { return import("n"); }\ndeclare module "a2" { }', 'x.ts')).toEqual(['n']);
    expect(importedFiles('const o = { k: require("r") };\ndeclare module "a8" { }', 'x.ts')).toEqual(['r']);
    expect(importedFiles('class C { m = import("m"); }\ndeclare module "a9" { }', 'x.ts')).toEqual(['m']);
  });

  it('the intended difference: export * as ns from is listed', () => {
    expect(importedFiles('export * as e from "./e";', 'x.ts')).toEqual(['./e']);
  });
});

describe('typeReferences, as typeReferenceDirectives', () => {
  it('reads triple-slash types at the head only, past other comments', () => {
    const text = '/// <reference types="vitest" />\n/// <reference path="./p.d.ts" />\n/* block */\n// plain\n/// <reference types=\'node\' />\nexport {};\n/// <reference types="late" />';
    expect(typeReferences(text)).toEqual(['vitest', 'node']);
  });
});

describe('declaredModules, as statements.filter(ts.isModuleDeclaration)', () => {
  it('module, exported namespace, global, and a dotted namespace by its first segment', () => {
    const text = 'declare module "vitest" { interface X {} }\nexport declare namespace N { const a: 1 }\ndeclare global { interface W {} }\ndeclare namespace A.B { }\ninterface I {}';
    expect(declaredModules(text)).toEqual(['vitest', 'N', 'global', 'A']);
  });
});

describe("importsOf, the A6 walk over TypeScript's tree", () => {
  it('static imports leave out import type; each import() says where it runs', () => {
    const text = 'import type { A } from "./a";\nimport { type B } from "./b";\nimport "./side";';
    expect(importsOf(text, 'x.ts').statics).toEqual(['./b', './side']);
  });

  it('a hook, a fixture, a function, and module load, with TypeScript 6 quirks kept', () => {
    const text = [
      'beforeEach(async () => { await import("a"); });',
      'const t = test.extend("bus", async () => { await import("b"); });',
      'const o = { m() { return import("c"); }, f: function () { return import("d"); }, get g() { return import("e"); } };',
      'class K { m() { return import("f"); } }',
      'function g() { return import("h"); }',
      'import("i");',
      'wrap(() => import("j"));',
      'x.extend(`tpl`, () => import("k"));',
      '(() => import("l"))();',
      'import(PKG);',
    ].join('\n');
    const fn = 'a function not passed to a hook or a fixture';
    expect(importsOf(text, 'x.ts').dynamics).toEqual([
      { specifier: 'a', runsIn: 'beforeEach' },
      { specifier: 'b', runsIn: "extend('bus')" },
      // A method, a getter and a class method are not functions in TypeScript's tree: the walk goes past them.
      { specifier: 'c', runsIn: 'module load' },
      { specifier: 'd', runsIn: fn },
      { specifier: 'e', runsIn: 'module load' },
      { specifier: 'f', runsIn: 'module load' },
      { specifier: 'h', runsIn: fn },
      { specifier: 'i', runsIn: 'module load' },
      { specifier: 'j', runsIn: fn },
      // A template literal is not a string literal, and an arrow that is called is not passed to the call.
      { specifier: 'k', runsIn: fn },
      { specifier: 'l', runsIn: fn },
      // An identifier, by its name, as `.text` read it.
      { specifier: 'PKG', runsIn: 'module load' },
    ]);
  });
});
