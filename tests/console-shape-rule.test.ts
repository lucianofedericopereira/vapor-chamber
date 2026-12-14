/**
 * Console rule 2 (scripts/check-console-shape.mjs) on TypeScript 7: a value in a message is identifying text, and nothing flattens one by hand.
 * Why: the rule moved off TypeScript 6's compiler API to scripts/type-rules.mjs, which asks TypeScript 7's tsc; a guard that has never been watched to fail is a guard nobody has tested.
 * Shows: src passes; each of the script's own injected violations is caught with its message (an object in a template, JSON.stringify, String(), a RegExp); an `any`, an `unknown`, a nullable value and an object operand of a string `+` fail, while an arithmetic `+`, a string enum and a branded number pass.
 * See: scripts/check-console-shape.mjs, scripts/type-rules.mjs, log 36.F60.11
 */
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { injected, scan } from '../scripts/check-console-shape.mjs';

const control = join(process.cwd(), 'src', '__console_shape_control__.ts');

describe('console rule 2', () => {
  it('passes src as it is', () => {
    expect(scan().problems).toEqual([]);
  });

  it("catches each of the script's injected violations", () => {
    for (const m of injected()) {
      expect(m.moved, `${m.file}: the site moved`).toBeFalsy();
      expect(m.problems.join('\n'), m.what).toMatch(m.expect);
    }
  });

  it('fails any, unknown, a nullable value and an object in a string +; passes arithmetic, an enum and a brand', () => {
    const source = [
      "import { _report } from './report';",
      "import type { Delay } from './bounds';",
      'declare const a: any, u: unknown, s: string | undefined, o: object, n: number, d: Delay;',
      "const enum Kind { A = 'a', B = 'b' }",
      'declare const k: Kind;',
      `_report('warn', 'core:invalid:name', \`\${a}\`);`,
      `_report('warn', 'core:invalid:name', \`\${u}\`);`,
      `_report('warn', 'core:invalid:name', \`\${s}\`);`,
      "_report('warn', 'core:invalid:name', 'x' + o);",
      `_report('warn', 'core:invalid:name', \`\${n + n} \${k} \${d}\`);`,
    ].join('\n');
    const problems = scan({ [control]: source }).problems.filter((p) => p.startsWith('src/__console_shape_control__.ts'));
    expect(problems).toEqual([
      'src/__console_shape_control__.ts:6  _report interpolates `a` (type any) into its message',
      'src/__console_shape_control__.ts:7  _report interpolates `u` (type unknown) into its message',
      'src/__console_shape_control__.ts:8  _report interpolates `s` (type string | undefined) into its message',
      'src/__console_shape_control__.ts:9  _report interpolates `o` (type object) into its message',
    ]);
  });
});
