/**
 * vapor-chamber - prototype-free dictionaries.
 *
 * ONE rule, stated once, because this bug class shipped at every site listed
 * below, and each site had been written as if it were the first:
 *
 *   **A string that came from outside must never be used as a key on, or looked
 *   up in, an object that inherits from `Object.prototype`.**
 *
 * `{}` inherits `constructor`, `toString`, `valueOf`, `hasOwnProperty`,
 * `isPrototypeOf`, `__proto__` and friends. Two distinct failures follow, and
 * both have shipped here:
 *
 * 1. **Reads answer for keys that were never set.** `obj[key] !== undefined`,
 *    `key in obj` and `obj[key]` all walk the prototype chain.
 *    - `mcp.ts`: `tools/call` admitted `constructor`,
 *      `__proto__`, `toString`, `hasOwnProperty` and `valueOf` as tool names
 *      that `tools/list` never advertised.
 *    - `router/url.ts` `parseQuery`: the repeated-key check saw inherited
 *      members as "already set", so `?constructor=1` produced `[Object, '1']`
 *      instead of `'1'` - an array where callers expect a scalar.
 *    - `router/loaders.ts` `defaultAffects`: `key in record.queryDefs` reported
 *      `?toString=` / `?valueOf=` as DECLARED query params, refetching a
 *      record's loader for a key it never declared.
 *    - `router/index.ts` `loadComponent`: `options.components?.[key]` with `key`
 *      taken from the ROUTES PAYLOAD (fetched or server-inlined). A row naming
 *      `constructor` resolved to `Object`, passed the `router:missing:component`
 *      check, was called as a lazy import and rendered as a BLANK component -
 *      a coded error degraded into a silently empty outlet.
 *    - `plugins-core.ts` `validator()` and
 *      `plugins-schema.ts` `validateSchemas()`: maps keyed by action name ran
 *      an inherited member as a rule or a schema.
 *    - `form.ts`: a rule for a field named after an inherited member ran on a
 *      form with no such field; `firstInvalid`/`aria` read inherited touched,
 *      error and field keys, and rule maps swallowed an own `__proto__` error.
 *    - `schema.ts` `runChecks` and `tool-schema.ts` read/wrote inherited or
 *      `__proto__` fields; `router/table.ts` route params, query defs and
 *      `router/composables.ts`/`router/index.ts` query lookups did the same;
 *      `store-base.ts` field events and `http.ts` header maps read/wrote them.
 *    - `router/table.ts` `renderSegments` and `router/loaders.ts`
 *      `interpolateLoad`: a param or placeholder name from the ROUTES PAYLOAD
 *      read on `params` / `queryDefs`, so an absent `constructor` built
 *      `/function%20Object()...` into a link or a loader URL
 *      (tests/router/payload-name-prototype.test.ts).
 *    Pinned outside the router by tests/prototype-keys.test.ts.
 *
 * 2. **Writes to `__proto__` are swallowed by the inherited setter.** The key
 *    never becomes an own property.
 *    - `command-bus.ts` `commandKey`: an own `__proto__` key - exactly what
 *      `JSON.parse` of a server response produces - was dropped from the
 *      canonical serialization, so two different targets produced the SAME key.
 *      That key backs `idempotent`, `cache` and `supersede`, so
 *      distinct commands collapsed into one.
 *    - `router/url.ts` `parseQuery`: `?__proto__=a` assigned an array through
 *      that setter, replacing the parsed object's prototype outright.
 *    - `router/engine.ts` `setQuery`: built the merged query with a SPREAD of
 *      the current one. A spread of a null-prototype object produces a plain
 *      one, so the fix above survived only until the first typed query write -
 *      `location.query` was prototype-free after navigate() and plain after
 *      setQuery(), and a `__proto__` write vanished through the setter again.
 *      Spreading is not prototype-preserving; `Object.assign(dict(), x)` is.
 *    - `ssr.ts` `storeStates`: a store whose id is `__proto__` wrote its state
 *      through that setter, so the page's states lost it. Its result is public,
 *      so it is built with `Object.fromEntries`, which defines every key as
 *      its own, on a plain object (as http.ts builds its headers).
 *    - `store-base.ts` `carry` (DEV, a hot update): the carried state was
 *      built key by key on a `{}`, so an entry under `__proto__` was lost or
 *      became the carried object's prototype. A state, so plain: built with
 *      `Object.fromEntries` too (tests/store-hot-update.test.ts).
 *
 * Use `dict()` to build any map keyed by strings you did not author, and
 * `Object.hasOwn()` (never `in`, never `!== undefined`) to test membership on
 * one you did.
 *
 * Deliberately not a public export: this is an internal invariant, not API.
 */

/**
 * A `Record` with **no prototype** - safe to key with untrusted strings.
 *
 * `JSON.stringify`, `Object.keys`, spread and `Object.freeze` all behave
 * identically to a plain object; only the inherited members are gone, which is
 * the entire point.
 */
export function dict<T = unknown>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}
