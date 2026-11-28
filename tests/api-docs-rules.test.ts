/**
 * The API reference's doc-comment reader and type printer (scripts/api-docs/) on the TypeScript 6 behaviours they port.
 * Why: the generator stopped using TypeScript 6's compiler API (log 36.F60.9); its JSDoc parser and printer reproduce TypeScript's quirks, and a quirk nobody pins drifts back to what looks reasonable.
 * Shows: only the last doc block above a declaration counts; a comment on the previous token's line is not the next declaration's; an `@` after a space in prose opens a tag; a `{@link}` to nothing prints with a trailing space; `@param` and `@returns` text; string literals print double-quoted; the parenthesizer's rules for unions, intersections, arrays and type operators. Each expected value is TypeScript 6.0.3's answer for the same snippet.
 * See: scripts/api-docs/jsdoc.mjs, scripts/api-docs/print.mjs, log 36.F60.9
 */
import { parseAst } from 'rolldown/parseAst';
import { describe, expect, it } from 'vitest';
import { documentation, jsDocBlocks, ownedBlocks, tags } from '../scripts/api-docs/jsdoc.mjs';
import { printer } from '../scripts/api-docs/print.mjs';

type Statement = { start: number; end: number; type: string; declaration?: { id?: { name: string } } };

/** The doc text and tags of the last statement in `text`, as the generator reads them. */
function read(text: string, declared: string[] = []) {
  const body = (parseAst(text, { lang: 'ts' }, 'x.ts') as unknown as { body: Statement[] }).body;
  const last = body[body.length - 1]!;
  const prevEnd = body.length > 1 ? body[body.length - 2]!.end : 0;
  const blocks = [ownedBlocks([jsDocBlocks(text, prevEnd, last.start, 'x.ts')])];
  const resolves = (name: string) => declared.includes(name.split('.')[0]!);
  return { doc: documentation(blocks, resolves), tags: tags(blocks, resolves) };
}

/** The type in `type T = ...;`, printed. */
function print(type: string): string {
  const body = (parseAst(`type T = ${type};`, { lang: 'ts' }, 'x.ts') as unknown as { body: { typeAnnotation: unknown }[] }).body;
  return printer()(body[0]!.typeAnnotation);
}

describe('doc comments as TypeScript reads them', () => {
  it('takes only the last block above a declaration', () => {
    expect(read('/** First block. */\n/** Second block. */\nexport function f(): void {}').doc).toBe('Second block.');
  });

  it('leaves a comment on the previous statement line to that statement', () => {
    expect(read("export const a = 1; /** Trailing, not f's. */\nexport function f(): void {}").doc).toBe('');
  });

  it('opens a tag at an @ that follows a space in prose', () => {
    const r = read('/**\n * Build with @vitejs/plugin-vue first.\n */\nexport function f(): void {}');
    expect(r.doc).toBe('Build with');
    expect(r.tags).toEqual([{ name: 'vitejs', text: '/plugin-vue first.' }]);
  });

  it('prints a link to nothing with a trailing space, a link to a declaration without', () => {
    const text = 'interface Known {}\n/** See {@link Known} and {@link Unknown}. */\nexport function f(): void {}';
    expect(read(text, ['Known']).doc).toBe('See {@link Known} and {@link Unknown }.');
  });

  it('reads @param as name and text, and @returns as text', () => {
    const r = read('/**\n * Does it.\n * @param name what to call it\n * @returns nothing\n */\nexport function f(name: string): void {}');
    expect(r.doc).toBe('Does it.');
    expect(r.tags).toEqual([
      { name: 'param', text: 'name what to call it' },
      { name: 'returns', text: 'nothing' },
    ]);
  });

  it('throws on a tag it has not ported', () => {
    expect(() => read('/** @type {string} */\nexport const x = 1;')).toThrow(/the @type tag is not ported/);
  });
});

describe('type syntax as TypeScript prints it', () => {
  it('prints string literals double-quoted, whatever the source used', () => {
    expect(print(`'a' | "b"`)).toBe('"a" | "b"');
  });

  it('puts back the parentheses the parser dropped', () => {
    expect(print('(A | B)[]')).toBe('(A | B)[]');
    expect(print('(() => void) | null')).toBe('(() => void) | null');
    expect(print('(A & B) | C')).toBe('(A & B) | C');
    expect(print('keyof (A | B)')).toBe('keyof (A | B)');
    expect(print('A | B')).toBe('A | B');
  });

  it('prints an object type on one line, members ending in a semicolon', () => {
    expect(print('{\n  readonly a?: string;\n  m(x: number): void\n}')).toBe('{ readonly a?: string; m(x: number): void; }');
  });
});
