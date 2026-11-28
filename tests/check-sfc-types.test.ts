/**
 * examples/shared/check-sfc-types.mjs: the examples' SFCs type-checked on TypeScript 7, in place of vue-tsc.
 * Why: vue-tsc cannot run on TypeScript 7 (Volar rewrites TypeScript 6's JavaScript tsc); the checker that replaced it has to catch what vue-tsc caught, or the examples' types go unchecked without anyone seeing it.
 * Shows: both apps check clean; a mistake planted in a script, a template binding, a narrowed v-if branch, a v-for item, an event handler, an inline statement and a component prop is reported at the line and column vue-tsc reported it (measured side by side, log 36.F60.10); a v-for over a nullable source passes, as it does in Vue and vue-tsc; a construct the checker does not model stops it with the file named.
 * See: examples/shared/check-sfc-types.mjs, docs/typescript.md, log 36.F60.10
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { check } from '../examples/shared/check-sfc-types.mjs';

const SFC = resolve('examples/apps/vapor-sfc');
const ISLAND = resolve('examples/apps/vapor-island-cart');

/** The app checked with one SFC's text changed: `from` must be in the file, once. */
function seeded(app: string, rel: string, from: string, to: string) {
  const file = resolve(app, rel);
  const text = readFileSync(file, 'utf8');
  expect(text.split(from)).toHaveLength(2);
  return check(app, { seeds: { [file]: text.replace(from, to) } }).errors as string[];
}

describe('the examples type-check on TypeScript 7', () => {
  it('passes both apps as they are', () => {
    expect(check(SFC)).toMatchObject({ ok: true, errors: [], sfcs: 5 });
    expect(check(ISLAND)).toMatchObject({ ok: true, errors: [], sfcs: 2 });
  });
});

// Each expected position is where vue-tsc 3.3.14 reported the same planted mistake.
describe('a planted mistake is reported where vue-tsc reported it', () => {
  it('in a script', () => {
    const e = seeded(SFC, 'src/StatusBar.vue', 'useSharedCommandState({ maxSize: 5 })', 'useSharedCommandState({ maxSise: 5 })');
    expect(e).toEqual([expect.stringMatching(/^examples\/apps\/vapor-sfc\/src\/StatusBar\.vue\(13,63\): error TS2561: .*'maxSise'/)]);
  });

  it('in a template binding', () => {
    const e = seeded(SFC, 'src/StatusBar.vue', '{{ errors.length }}', '{{ errors.lenght }}');
    expect(e).toEqual([expect.stringMatching(/StatusBar\.vue\(30,40\): error TS2551: Property 'lenght'/)]);
  });

  it('in a branch whose v-else-if no longer narrows', () => {
    const e = seeded(SFC, 'src/SearchPanel.vue', '<template v-else-if="results">{{ results.length }}', '<template v-else-if="true">{{ results.length }}');
    expect(e).toHaveLength(2);
    expect(e[0]).toMatch(/SearchPanel\.vue\(50,37\): error TS18047: 'results' is possibly 'null'/);
  });

  it('on a v-for item', () => {
    const e = seeded(SFC, 'src/SearchPanel.vue', '{{ p.name }}', '{{ p.nmae }}');
    expect(e).toEqual([expect.stringMatching(/SearchPanel\.vue\(53,49\): error TS2339: Property 'nmae' does not exist on type 'Product'/)]);
  });

  it('on an event handler that does not exist', () => {
    expect(seeded(SFC, 'src/SearchPanel.vue', '@input="onInput"', '@input="onInputx"')).toEqual([expect.stringMatching(/SearchPanel\.vue\(42,15\): error TS2552: .*'onInputx'/)]);
  });

  it('in an inline statement and in a v-if', () => {
    expect(seeded(ISLAND, 'src/islands/Cart.vue', '@click="cart.$reset()"', '@click="cart.$resett()"')).toEqual([expect.stringMatching(/Cart\.vue\(30,60\): error TS2551: Property '\$resett'/)]);
    expect(seeded(ISLAND, 'src/islands/Cart.vue', 'v-if="cart.state.value.count === 0"', 'v-if="cart.state.value.cout === 0"')).toEqual([expect.stringMatching(/Cart\.vue\(15,31\): error TS2551: Property 'cout'/)]);
  });

  it('on a component prop of the wrong type (vue-tsc: line 88)', () => {
    expect(seeded(SFC, 'src/CartPanel.vue', ':show="addingOne"', ':show="\'yes\'"')).toEqual([expect.stringMatching(/CartPanel\.vue\(88,\d+\): error TS2322: Type 'string' is not assignable to type 'boolean \| undefined'/)]);
  });

  it('passes a v-for over a nullable source, which Vue renders as nothing', () => {
    expect(seeded(SFC, 'src/SearchPanel.vue', '<ul v-if="results && results.length">', '<ul v-if="true">')).toEqual([]);
  });
});

describe('a construct the checker does not model', () => {
  it('stops it, naming the file and position', () => {
    expect(() => seeded(SFC, 'src/App.vue', '<StatusBar />', '<StatusBar><template #default="{ x }">{{ x }}</template></StatusBar>')).toThrow(/App\.vue\(\d+,\d+\): a slot \(v-slot \/ #\) is not modelled/);
    expect(() => seeded(SFC, 'src/App.vue', "import './shop';", "import './shop';\ndefineProps<{ a: string }>();")).toThrow(/a compiler macro/);
  });
});
