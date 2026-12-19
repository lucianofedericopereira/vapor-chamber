/**
 * `validateSchemasAsync` with a schema that answers synchronously costs no microtask turn over the sync rule.
 * Why: the rule was an `async` arrow, so every validated dispatch on an async bus paid an async frame, an `await` of a plain value, and the bus's awaits of the promise it returned, although most Standard Schema validators (Zod, Valibot on a sync schema) answer at once (V8-RULES rule 20; Vue 3.6.0-rc.20 hands an input over directly when nothing needs evaluating, #34).
 * Shows: a valid and an invalid command under the async rule with a sync schema settle in the same turns as under `validateSchemas`, with the same result; the control, one more `await` in the handler, reads as one more turn, so the counter sees one; a schema answering through a promise is still awaited.
 * See: docs/V8-RULES.md rule 20, docs/TESTING_PROCEDURE.md step 11, log 36.F63
 */
import { describe, expect, it } from 'vitest';
import { createAsyncCommandBus } from '../src/command-bus';
import { type StandardSchemaV1, validateSchemas, validateSchemasAsync } from '../src/plugins-schema';

/** Microtask turns between the call and its promise settling. */
async function turns(p: Promise<unknown>): Promise<number> {
  let done = false;
  p.then(() => { done = true; }, () => { done = true; });
  let n = 0;
  while (!done && n < 1_000) {
    await null;
    n++;
  }
  return n;
}

/** A Standard Schema for `{ id: number }`, answering at once or through a promise. */
function idSchema(viaPromise: boolean): StandardSchemaV1 {
  const check = (v: unknown) => (typeof (v as { id?: unknown })?.id === 'number' ? { value: v } : { issues: [{ message: 'id: expected number' }] });
  return { '~standard': { version: 1, vendor: 'test', validate: (v: unknown) => (viaPromise ? Promise.resolve(check(v)) : check(v)) } } as StandardSchemaV1;
}

/** A result as compared: its error by code, so two runs' errors compare equal. */
type Outcome = { ok: boolean; value: unknown; error: string | undefined };

async function settle(plugin: ReturnType<typeof validateSchemas>, target: unknown): Promise<{ turns: number; result: Outcome }> {
  const bus = createAsyncCommandBus({ retry: false });
  bus.use(plugin);
  bus.register('save', () => 1);
  const p = Promise.resolve(bus.dispatch('save', target));
  const n = await turns(p);
  const result = await p;
  return { turns: n, result: { ok: result.ok, value: result.value, error: (result.error as { code?: string } | undefined)?.code } };
}

describe('validateSchemasAsync, a schema that answers at once', () => {
  it.each([['valid', { id: 1 }], ['invalid', { id: 'x' }]])('a %s command settles in the sync rule\'s turns, with its result', async (_label, target) => {
    const viaSync = await settle(validateSchemas({ save: idSchema(false) }), target);
    const viaAsync = await settle(validateSchemasAsync({ save: idSchema(false) }), target);
    expect(viaAsync).toEqual(viaSync);
  });

  it('control: one more await in the handler costs one more turn', async () => {
    const count = async (handler: () => Promise<number>) => {
      const bus = createAsyncCommandBus({ retry: false });
      bus.use(validateSchemas({ save: idSchema(false) }));
      bus.register('save', handler);
      return turns(Promise.resolve(bus.dispatch('save', { id: 1 })));
    };
    const once = await count(async () => 1);
    expect(await count(async () => { await null; return 1; })).toBe(once + 1);
  });

  it('a schema answering through a promise is still awaited, with its result', async () => {
    const later = await settle(validateSchemasAsync({ save: idSchema(true) }), { id: 'x' });
    expect(later.result).toEqual({ ok: false, value: undefined, error: 'validateSchemas:invalid:payload' });
  });
});
