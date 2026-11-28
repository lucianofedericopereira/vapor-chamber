/**
 * Every setTimeout and setInterval delay in src is a Delay or a number literal, and only bounds.ts casts to Delay.
 * Why: a timer fires at once on a delay it cannot hold (NaN, a negative, Infinity, past 2^31-1), so an unchecked number at a call site would make it misfire.
 * Shows: TypeScript 7's checker, asked through scripts/type-rules.mjs, finds no violation in src; a control file added in memory has each bad case caught (a number, a cast, setInterval, globalThis.setTimeout, `any`, a generic) and a Delay, a literal and a missing delay pass.
 * See: log s36.11, log 36.F60.11
 */
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runTypeRules } from '../scripts/type-rules.mjs';

const root = process.cwd();

describe('timer delays', () => {
  it('every setTimeout and setInterval in src takes a Delay or a number literal', () => {
    const r = runTypeRules({ root });
    expect(r.delay).toEqual([]);
    expect(r.foreign).toEqual([]);
  });

  it('control: a number delay, a cast, setInterval, any and a generic are each caught; a Delay and a literal pass', () => {
    // Virtual: added to the checked copy of src only, never written to src.
    const control = join(root, 'src', '__timer_delays_control__.ts');
    const source = [
      "import { delayOption, type Delay } from './bounds';",
      'declare const n: number;',
      'setTimeout(() => {}, n);',
      'setTimeout(() => {}, 5 as Delay);',
      'setInterval(() => {}, n);',
      'globalThis.setTimeout(() => {}, n);',
      'setTimeout(() => {}, delayOption(n, 10));',
      'setTimeout(() => {}, 0);',
      'setTimeout(() => {});',
      'declare const a: any;',
      'setTimeout(() => {}, a);',
      'export function later<D extends number>(d: D) { setTimeout(() => {}, d); }',
    ].join('\n');
    const r = runTypeRules({ root, extra: { [control]: source } });
    expect(r.foreign).toEqual([]);
    expect(r.delay.filter((v: string) => v.startsWith('src/__timer_delays_control__.ts'))).toEqual([
      'src/__timer_delays_control__.ts:3: setTimeout delay is number',
      'src/__timer_delays_control__.ts:4: cast to Delay',
      'src/__timer_delays_control__.ts:5: setInterval delay is number',
      'src/__timer_delays_control__.ts:6: setTimeout delay is number',
      'src/__timer_delays_control__.ts:11: setTimeout delay is any',
      'src/__timer_delays_control__.ts:12: setTimeout delay is D',
    ]);
  });
});
