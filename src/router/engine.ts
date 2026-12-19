/**
 * vapor-chamber-router - the navigation engine. Vue 3.6-native: router state
 * IS a shallowRef (alien-signals-backed in 3.6) - no bridge layer.
 *
 * The two-layer URL model:
 *   PATH change   -> resolve -> guards -> components + loaders (parallel, with
 *                   an AbortController created per navigation; starting a new
 *                   navigation aborts the previous one's fetches immediately)
 *                   -> ONE atomic frozen snapshot commit (two-phase: data
 *                   loads during, commits with - a page never renders with
 *                   the previous page's data).
 *   QUERY/HASH-only change -> fast path: location commits immediately (no
 *                   matching, no guards, no remount); loaders whose template
 *                   depends on a changed key refetch in the background and
 *                   patch `snapshot.data` when done (isLoading tracks it).
 *
 * A guard's verdict is awaited only when it is a thenable: a synchronous
 * guard costs no microtask turn (V8-RULES rule 20; log 36.F59).
 *
 * `navigate()` resolves to `RouterError | null` - null means committed.
 * Guard refusals (`refused:guard`) and superseded navigations
 * (`aborted:navigation`) are returned but NOT dispatched to onError.
 */

import { DEV } from '../dev.js';
import { _report } from '../report.js';
import { dict } from '../dict.js';
import { shallowRef } from 'vue';
import { isRouterError, routerError } from './errors.js';
import type { RouterError } from './errors.js';
import type { RouterHistory } from './history.js';
import type { RouteTable } from './table.js';
import type {
  AfterEachHook,
  NavigationGuard,
  QueryPatch,
  QueryValues,
  RenderEntry,
  RouteLocation,
  RouteLocationRaw,
  RouteSnapshot,
  TableRecord,
} from './types.js';
import { parseQuery, stringifyQuery } from './url.js';

/**
 * The location before the first commit, and a MODULE-LEVEL SINGLETON - one
 * object shared by every router in the process and exported publicly as a
 * sentinel. Both of its details are load-bearing:
 *
 * `Object.freeze` reaches one level, so the nested `params` / `query` / `meta`
 * are frozen too: otherwise `useRoute().value.params.id = 1` before the router
 * is ready would edit a global every other router hands out. Frozen
 * unconditionally rather than under DEV like ../freeze: this is four
 * empty objects frozen once at module load, so there is no per-commit cost to
 * weigh, and a shared constant is exactly where a silent write does the most
 * damage.
 *
 * `query` is a `dict()` because every OTHER query in this engine is - both arms
 * of resolveLocation, cleanQueryPatch, and setQuery stay prototype-free so a
 * consumer never has to know which branch built the query (a literal `{}` here
 * would make `route.query.constructor` answer before the first navigation and
 * not after it).
 */
export const START_LOCATION: RouteLocation = Object.freeze({
  name: null,
  path: '/',
  fullPath: '/',
  params: Object.freeze({}),
  query: Object.freeze(dict<string | string[]>()),
  hash: '',
  matched: Object.freeze([]),
  meta: Object.freeze({}),
});

const EMPTY_DATA: ReadonlyMap<string, unknown> = new Map();

/** A guard chain that keeps redirecting is a bug in the guards, not a slow
 *  navigation - bound it rather than looping forever. Ten is far above any
 *  legitimate chain (auth -> locale -> onboarding is three). */
const MAX_REDIRECTS = 10;

/** A navigation a newer one replaced, at any of its checks. */
function superseded(to: RouteLocation): RouterError {
  return routerError('aborted:navigation', `navigation to "${to.fullPath}" superseded`, { to });
}

/** Absent, '' and [] are the same query value; ['a'] and 'a' are the same
 *  query value; ['a','b'] and 'a,b' are NOT. */
function sameQueryValue(a: string | string[] | undefined, b: string | string[] | undefined): boolean {
  const norm = (value: string | string[] | undefined): readonly string[] =>
    value === undefined ? [''] : Array.isArray(value) ? (value.length ? value.map(String) : ['']) : [String(value)];
  const left = norm(a);
  const right = norm(b);
  return left.length === right.length && left.every((value, i) => value === right[i]);
}

export type EngineContext = {
  getTable: () => RouteTable | null;
  history: RouterHistory;
  /** Resolve the renderable chain into render entries (components loaded,
   *  blade rows wrapped). Throws coded RouterErrors. */
  resolveRender: (records: readonly TableRecord[], to: RouteLocation) => Promise<RenderEntry[]>;
  /** Run the load chain through the configured preset. Throws coded RouterErrors. */
  runLoaders: (records: readonly TableRecord[], to: RouteLocation, signal: AbortSignal) => Promise<Map<string, unknown>>;
  /** Which loaders in the chain does a set of changed query keys affect? */
  loadAffectedBy: (records: readonly TableRecord[], keys: readonly string[]) => readonly TableRecord[];
  /** Real failures only - refusals never arrive here. */
  onError: (error: unknown, to: RouteLocation) => void;
  /** After a committed PATH navigation (not query-only). */
  onCommit?: (snapshot: RouteSnapshot, from: RouteLocation, info: { popstate: boolean }) => void;
};

export type NavigateOptions = { replace?: boolean; popstate?: boolean; delta?: number };

export type Engine = ReturnType<typeof createEngine>;

export function createEngine(ctx: EngineContext) {
  const snapshot = shallowRef<RouteSnapshot>(Object.freeze({ location: START_LOCATION, render: [], data: EMPTY_DATA }));
  /** True while loaders run (full navigations and query refetches). */
  const isLoading = shallowRef(false);
  /** True while at least one stale-while-revalidate refresh is in flight. */
  const isRevalidating = shallowRef(false);

  // Removal marks an entry `off` and splices nothing while a navigation walks
  // the list, so no index moves under a walk; a hook added during one is
  // appended and runs in it. The list is compacted when no navigation is in
  // flight, else at the next walk's start: the walk it would shift belongs to
  // a superseded navigation, which returns at its `cancelled()` check first.
  // tests/hook-removal-parity.test.ts.
  type Entry<F> = { fn: F; off: boolean };
  let beforeGuards: Entry<NavigationGuard>[] = [];
  let afterHooks: Entry<AfterEachHook>[] = [];
  let stale = false;
  const on = (e: { off: boolean }): boolean => !e.off;
  function compact(): void {
    beforeGuards = beforeGuards.filter(on);
    afterHooks = afterHooks.filter(on);
    stale = false;
  }
  function add<F>(list: Entry<F>[], fn: F): () => void {
    const entry = { fn, off: false };
    list.push(entry);
    return () => {
      if (entry.off) return;
      entry.off = true;
      stale = true;
      if (!inFlight) compact();
    };
  }
  let pendingId = 0;
  /** The id of the path navigation in flight; 0 when none. */
  let inFlight = 0;

  // Two lanes, two controllers. They MUST NOT share one: a query REFETCH
  // aborting the controller would kill an in-flight PATH navigation's loaders,
  // and because runLoaders maps an aborted signal to an `aborted:navigation` RouterError,
  // the engine reads that as supersession - the navigation is dropped without
  // ever reaching onError. A query COMMIT does supersede it, on purpose and
  // through `supersede()` (commitQueryLocation).
  let navController: AbortController | null = null;
  let refetchController: AbortController | null = null;
  /** The records the refetch in flight runs; a later refetch runs them too. */
  let refetching: readonly TableRecord[] = [];

  // `isLoading` is DERIVED, never assigned from a lane directly: with two lanes
  // writing one flag, a finishing navigation would clear it while a query
  // refetch is still in flight.
  let navLoading = false;
  let refetchLoading = false;
  function syncLoading(): void {
    isLoading.value = navLoading || refetchLoading;
  }

  // Revalidation is a THIRD lane, and deliberately not folded into
  // `isLoading`: a stale-while-revalidate hit commits real data immediately,
  // so the page is not loading - it is showing something while a refresh runs
  // behind it. That is the distinction swrv's `isValidating` names. A counter
  // rather than a boolean, since several records in one chain can revalidate
  // at once.
  let revalidateCount = 0;
  function syncRevalidating(): void {
    isRevalidating.value = revalidateCount > 0;
  }
  /** Set by cancel() (router.dispose): a refresh still pending, or reported
   *  later, lands nowhere (tests/router/dispose-ends-late-work.test.ts). */
  let refreshesEnded = false;
  /** The location whose loaders run now, and the refreshes of it that settled
   *  before it commits: they land with the commit (router.md, "patches into
   *  `snapshot.data` when it lands"). tests/router/revalidate-before-commit.test.ts. */
  let loadingTo: RouteLocation | null = null;
  let early: Map<string, unknown> | null = null;

  /**
   * A loader preset serving stale data reports its background refresh here
   * (`LoaderHandlers.onRevalidate`). The fresh value patches into the snapshot
   * exactly like a query refetch: only if this location is still the committed
   * one, and always as a new frozen snapshot.
   */
  function trackRevalidation(recordName: string, revalidation: Promise<unknown>, to: RouteLocation): void {
    if (refreshesEnded) {
      // Reported after dispose(): dropped, and its rejection handled.
      void revalidation.catch(() => {});
      return;
    }
    revalidateCount++;
    // The chain that lowers the count is built in the `finally`: a sync
    // subscriber throwing on the write cannot leave `isRevalidating` stuck
    // (pinned by tests/router/engine-throwing-subscriber.test.ts).
    try {
      syncRevalidating();
    } finally {
      void revalidation
        .then((fresh) => {
          if (refreshesEnded) return; // disposed while it ran - drop it
          if (loadingTo === to) {
            (early ??= new Map()).set(recordName, fresh); // lands with the commit
            return;
          }
          const current = snapshot.value;
          if (current.location.fullPath !== to.fullPath) return; // navigated away - drop it
          // The same object: a 304 kept the copy. No new
          // snapshot, so nothing re-renders. tests/router/cache-groups.test.ts.
          if (current.data.get(recordName) === fresh) return;
          setRouteData(recordName, fresh);
        })
        .catch(() => {
          // A failed background refresh leaves the stale data in place. It is
          // not a navigation failure and must not reach ctx.onError: the commit
          // already succeeded, and `cache.serveStaleOnError` exists precisely so
          // this degrades quietly.
        })
        .finally(() => {
          // cancel() already cleared the count; a late one must not take it below 0.
          if (refreshesEnded) return;
          revalidateCount--;
          syncRevalidating();
        });
    }
  }

  // ---- location resolution ---------------------------------------------------

  function buildLocation(
    path: string,
    query: QueryValues,
    hash: string,
    hit: { record: TableRecord; params: RouteLocation['params'] } | null,
  ): RouteLocation {
    const search = stringifyQuery(query);
    return {
      name: hit?.record.name ?? null,
      path,
      fullPath: path + (search ? `?${search}` : '') + hash,
      params: hit?.params ?? {},
      query,
      hash,
      matched: hit?.record.chain ?? [],
      meta: hit?.record.meta ?? {},
    };
  }

  function resolveLocation(raw: RouteLocationRaw): RouteLocation {
    const table = ctx.getTable();
    if (!table) throw routerError('missing:routes', 'routes not loaded yet - await router.isReady()');

    if (typeof raw === 'string') {
      const hashIndex = raw.indexOf('#');
      const hash = hashIndex >= 0 ? raw.slice(hashIndex) : '';
      const beforeHash = hashIndex >= 0 ? raw.slice(0, hashIndex) : raw;
      const queryIndex = beforeHash.indexOf('?');
      const path = (queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash) || '/';
      // Prototype-free on BOTH arms - a consumer must not have to know which
      // branch built the query to know whether `query.constructor` is theirs.
      const query = queryIndex >= 0 ? parseQuery(beforeHash.slice(queryIndex)) : dict<string | string[]>();
      return buildLocation(path, query, hash, table.resolve(path));
    }

    const hash = raw.hash ?? '';
    const query = cleanQueryPatch(raw.query);
    if (raw.name) {
      const record = table.getRecord(raw.name);
      if (!record) throw routerError('missing:record', `unknown route name "${raw.name}"`);
      // Param inheritance: missing params default from the current location -
      // push({ name }) keeps e.g. the :locale segment of /admin/:locale/...
      // without every call site carrying it (vue-router semantics).
      const path = table.buildPath(record, { ...snapshot.value.location.params, ...raw.params });
      return buildLocation(path, query, hash, table.resolve(path));
    }
    const path = raw.path ?? snapshot.value.location.path;
    return buildLocation(path, query, hash, table.resolve(path));
  }

  function cleanQueryPatch(patch: QueryPatch | undefined): QueryValues {
    // This path reads only own keys off `patch`, so it has no lookup problem,
    // but the object it RETURNS becomes `location.query`, which must be
    // uniform with parseQuery's. See `../dict`.
    const query: QueryValues = dict<string | string[]>();
    if (!patch) return query;
    for (const key of Object.keys(patch)) {
      const value = patch[key];
      if (value === null || value === undefined) continue;
      query[key] = Array.isArray(value) ? value.map(String) : String(value);
    }
    return query;
  }

  // ---- navigation ---------------------------------------------------------------

  function leafOf(location: RouteLocation): TableRecord | undefined {
    return location.matched[location.matched.length - 1];
  }

  /** Same leaf record (identity) + same path string => only query/hash moved. */
  function isQueryOnlyChange(to: RouteLocation): boolean {
    const currentLeaf = leafOf(snapshot.value.location);
    const toLeaf = leafOf(to);
    return toLeaf !== undefined && toLeaf === currentLeaf && to.path === snapshot.value.location.path;
  }

  async function navigate(
    raw: RouteLocationRaw,
    opts: NavigateOptions = {},
    /** Guard-redirect depth. Internal - the public push/replace never pass it. */
    redirects = 0,
  ): Promise<RouterError | null> {
    const from = snapshot.value.location;
    const popstate = opts.popstate === true;

    let to: RouteLocation;
    try {
      to = resolveLocation(raw);
    } catch (error) {
      ctx.onError(error, from);
      return error as RouterError;
    }
    // A location's own `replace: true` (RouteLocationRaw) replaces as
    // router.replace() does: a push to it, and a guard's redirect to it
    // (tests/router/location-replace.test.ts). Read once `raw` resolved, so a
    // location that cannot be read still fails as router:failed:navigation.
    const replace = opts.replace === true || (typeof raw === 'object' && raw.replace === true);

    // Duplicate - but never short-circuit before the first commit
    // (START_LOCATION shares '/' with a common initial URL). The page on
    // screen, asked for again, supersedes a navigation still in flight like
    // any newer one: answering null and letting that one commit afterwards
    // left the user on the page they had navigated away from. With nothing in
    // flight it changes nothing (the committed navigation's controller is not
    // aborted). tests/router/navigation-to-current-page.test.ts.
    if (to.fullPath === from.fullPath && to.matched.length && from.matched.length) {
      if (inFlight) supersede();
      return null;
    }

    if (to.matched.length && isQueryOnlyChange(to)) {
      commitQueryLocation(to, replace ? 'replace' : 'push', popstate);
      refetchAffected(to, from.query);
      return null;
    }

    if (!to.matched.length) {
      const error = routerError('missing:route', `no route matches "${to.fullPath}"`, { to });
      ctx.onError(error, to);
      return revert(error, opts);
    }

    const id = ++pendingId;
    inFlight = id;
    const cancelled = () => pendingId !== id;
    // Abort the PREVIOUS navigation's in-flight loads the moment this one
    // starts (vue-router data-loaders timing - verified against source). A
    // query refetch is aborted only when this one commits: a refused or failed
    // navigation changes nothing, the refetch's page stays, and so does its
    // result (owner, 2026-11-27). tests/router/refetch-outlives-other-changes.test.ts.
    navController?.abort();
    const own = (navController = new AbortController());
    let committed = false;

    try {
      // Indexed, and the length read each time: a guard added during this
      // navigation runs in it. A removed one is marked, never spliced here
      // (see `add`), so nothing a guard does moves the cursor.
      if (stale) compact();
      const guards = beforeGuards;
      for (let i = 0; i < guards.length; i++) {
        const entry = guards[i];
        if (entry.off) continue;
        let verdict;
        try {
          const result = entry.fn(to, from);
          // Await only a thenable: a synchronous guard's verdict costs no
          // microtask job (V8-RULES rule 20). A redirect object is not one.
          verdict =
            result && typeof (result as { then?: unknown }).then === 'function'
              ? await (result as Promise<unknown>)
              : result;
        } catch (cause) {
          // A guard's throw is a bug in app code: its own code, not a hard
          // navigation (the server cannot fix it), the throw as its cause.
          throw routerError('failed:guard', `guard threw navigating to "${to.fullPath}"`, { to, cause });
        }
        if (cancelled()) return superseded(to);
        if (verdict === false) return revert(routerError('refused:guard', `navigation to "${to.fullPath}" refused by guard`, { to }), opts);
        if (verdict && verdict !== true) {
          // Bounded: two guards that redirect at each other would otherwise
          // recurse forever - async, so no stack overflow to point at, just a
          // navigation that never resolves.
          if (redirects >= MAX_REDIRECTS) {
            // Code unconditional, explanatory tail DEV-only - the same shape
            // the Vapor outlet uses for invalid:component. Handlers switch on
            // `code`, so the tail is for the person reading the console, and a
            // production bundle drops the string in one step. This module is
            // on the shared side of the outlet size guard, so prose that only
            // helps in dev is not worth shipping to every consumer.
            const error = routerError(
              'exceeded:redirects',
              `redirect loop navigating to "${to.fullPath}"${
                DEV ? ` - exceeded ${MAX_REDIRECTS} hops; a guard is redirecting to a location another guard redirects back from` : ''
              }`,
              { to },
            );
            ctx.onError(error, to);
            return revert(error, opts);
          }
          // `replace` on a popstate redirect. The browser has ALREADY moved to
          // the entry being redirected away from, so pushing would leave that
          // entry behind and Back would land on it again - the redirect fires
          // once more and the user is stuck. Replacing consumes it.
          const result = await navigate(verdict, { replace: replace || popstate }, redirects + 1);
          // Only this frame holds a popstate's delta: inner frames carry none,
          // so their revert() is a no-op. A chain that committed no page
          // (refused, failed, or back to the page on screen) and was not
          // superseded walks the history back here.
          // tests/router/popstate-redirect-revert.test.ts.
          return snapshot.value.location === from && !isRouterError(result, 'router:aborted:navigation') ? revert(result, opts) : result;
        }
      }

      const leaf = leafOf(to) as TableRecord;
      navLoading = leaf.loadChain.length > 0;
      loadingTo = to;
      early = null;
      syncLoading();
      const [render, data] = await Promise.all([
        ctx.resolveRender(leaf.renderChain, to),
        leaf.loadChain.length ? ctx.runLoaders(leaf.loadChain, to, own.signal) : Promise.resolve(EMPTY_DATA as Map<string, unknown>),
      ]);
      if (cancelled()) return superseded(to);
      // Set by trackRevalidation during the await; TS narrows it to the null set above.
      const landed = early as Map<string, unknown> | null;
      if (landed) for (const [name, fresh] of landed) data.set(name, fresh);
      refetchController?.abort();

      const next: RouteSnapshot = Object.freeze({ location: to, render: Object.freeze(render), data });
      if (!opts.popstate) {
        try {
          ctx.history[replace ? 'replace' : 'push'](to.fullPath);
        } catch (cause) {
          // A history the app supplied threw writing the URL: its own code,
          // not a component failure, and not a hard navigation (log s35.118).
          throw routerError('failed:history', `writing the URL "${to.fullPath}" failed`, { to, cause });
        }
      }
      // `committed` is set BEFORE the write and the hooks run in its
      // `finally`: a sync subscriber of the snapshot that throws is a
      // post-commit observer like any other (pinned by
      // tests/router/engine-throwing-subscriber.test.ts).
      committed = true;
      try {
        snapshot.value = next;
      } finally {
        ctx.onCommit?.(next, from, { popstate });
        runAfterHooks(to, from);
      }
      return null;
    } catch (error) {
      // A post-commit observer must never re-enter the pre-commit failure
      // path. `committed` is the boundary: past it the navigation succeeded,
      // the URL moved, and the snapshot is live - reporting `onError` and
      // running `revert()` (which on a popstate walks the URL back while the
      // snapshot still shows the new page) would manufacture a phantom
      // failure. runAfterHooks contains its own throws, so in practice only
      // ctx.onCommit and a throwing subscriber of the snapshot land here
      // after the commit.
      if (committed) {
        _report('error', 'router:failed:commit', 'a post-commit hook or a snapshot subscriber threw; the navigation stands', error);
        return null;
      }
      if (cancelled() || isRouterError(error, 'router:aborted:navigation')) {
        return superseded(to);
      }
      const wrapped = isRouterError(error)
        ? error
        : routerError('failed:component', `navigation to "${to.fullPath}" failed`, { to, cause: error });
      ctx.onError(wrapped, to);
      return revert(wrapped, opts);
    } finally {
      if (pendingId === id) {
        inFlight = 0;
        loadingTo = early = null;
        navLoading = false;
        syncLoading();
      }
    }
  }

  /** Supersede the path navigation in flight, as a newer one would: it
   *  answers `cancelled` at its next check, its loaders are aborted, and its
   *  loading state is cleared here because no successor will clear it. */
  function supersede(): void {
    pendingId++;
    inFlight = 0;
    loadingTo = early = null;
    navController?.abort();
    navLoading = false;
    syncLoading();
  }

  /**
   * After-hooks are post-commit observers - user surface (`router.afterEach`)
   * *and* internal (the active-link stamp registers here). Two rules:
   *
   * - **Each hook is contained.** One throwing analytics hook must not wrap a
   *   committed navigation as `failed:component`, fire `ctx.onError`, and
   *   `revert()` the URL out from under a live snapshot. The bus's
   *   `fanOutListeners` does it the same way (reports core:failed:listener, not fatal).
   * - **A removal during the run skips the removed hook, never a neighbour.**
   *   The one-shot pattern (`const off = router.afterEach(() => { off(); ...
   *   })`, "scroll to top on this next navigation") marks its entry; nothing
   *   is spliced while the run walks (see `add`). A hook added during the run
   *   runs in it, as a guard does.
   */
  function runAfterHooks(to: RouteLocation, from: RouteLocation): void {
    // Its own reference: a hook that navigates starts a walk that may compact
    // the list, and this run keeps walking the one it started on.
    const hooks = afterHooks;
    for (let i = 0; i < hooks.length; i++) {
      const entry = hooks[i];
      if (entry.off) continue;
      try {
        entry.fn(to, from);
      } catch (error) {
        _report('error', 'router:failed:hook', `an afterEach hook threw on "${to.fullPath}"; the navigation stands`, error, { path: to.fullPath });
      }
    }
  }

  /**
   * A REFUSED or failed popstate navigation walks the history back, so the
   * address bar returns to the page still on screen. A CANCELLED one never
   * comes here: the user replaced it with a newer navigation, and the browser
   * is already where that one put it. Walking back from there stepped into a
   * third navigation (two quick Backs during a slow page ended a page off,
   * with the address bar on another), and after `cancel()` it would move the
   * page under whatever replaces the router.
   * tests/router/superseded-navigation-history.test.ts.
   */
  function revert<E>(error: E, opts: NavigateOptions): E {
    if (opts.popstate && opts.delta) ctx.history.go(-opts.delta);
    return error;
  }

  /** Every pop navigates. One that lands on the page on screen is a
   *  duplicate: our own compensating go() after a refusal (nothing in flight,
   *  answered null), or a Forward back to the page during a pending Back,
   *  which supersedes that Back. */
  function handlePop(fullPath: string, info: { delta: number }): void {
    void navigate(fullPath, { popstate: true, delta: info.delta });
  }

  // ---- query fast path -------------------------------------------------------------

  /** Location commits immediately; render/data carried over. */
  function commitQueryLocation(to: RouteLocation, mode: 'push' | 'replace', popstate: boolean): void {
    // The latest request wins: a page navigation still in flight is superseded
    // (it answers `aborted:navigation`), or it would commit over this query
    // and lose it. The refetch lane is untouched. Log s35.120.
    if (inFlight) supersede();
    if (!popstate) ctx.history[mode](to.fullPath);
    snapshot.value = Object.freeze({ location: to, render: snapshot.value.render, data: snapshot.value.data });
  }

  /**
   * Which query keys actually differ.
   *
   * Compared element-wise, not through `String()`, which would fold an ARRAY
   * into a comma-joined scalar: `?tag=a&tag=b` and `?tag=a,b` are different
   * queries, and the loader that depends on `tag` must refetch. `'a'` equals
   * `['a']`, and `''`, `[]` and an absent key collapse together.
   */
  function changedKeys(a: QueryValues, b: QueryValues): string[] {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].filter((key) => !sameQueryValue(a[key], b[key]));
  }

  /** Background refetch of loaders affected by a query-only change. The URL
   *  and location are already committed (optimistic); data patches in when
   *  ready. Only what replaces a refetch ends it: a newer refetch, which runs
   *  its records too on the latest query, or a navigation that commits. A
   *  hash or a key none of its loaders reads leaves it to land
   *  (tests/router/refetch-outlives-other-changes.test.ts).
   *  The changed keys are worked out here, after the leaf is known to load:
   *  a page with no loader (a search box's setQuery per keystroke) builds no
   *  diff at all (log 36.F63). */
  function refetchAffected(to: RouteLocation, fromQuery: QueryValues): void {
    const leaf = leafOf(to);
    if (!leaf?.loadChain.length) return;
    const keys = changedKeys(fromQuery, to.query);
    if (!keys.length) return;
    const changed = ctx.loadAffectedBy(leaf.loadChain, keys);
    if (!changed.length) return;
    const held = refetching;
    const affected = held.length ? leaf.loadChain.filter((r) => held.includes(r) || changed.includes(r)) : changed;

    refetchController?.abort();
    refetching = affected;
    const own = (refetchController = new AbortController());
    refetchLoading = true;
    // The loaders start in the `finally`, as in trackRevalidation: a sync
    // subscriber throwing on the write cannot leave `isLoading` stuck.
    try {
      syncLoading();
    } finally {
      void ctx
        .runLoaders(affected, to, own.signal)
        .then((fresh) => {
          if (own.signal.aborted) return;
          const current = snapshot.value;
          const data = new Map(current.data);
          for (const [key, value] of fresh) data.set(key, value);
          snapshot.value = Object.freeze({ location: current.location, render: current.render, data });
        })
        .catch((error) => {
          if (own.signal.aborted || isRouterError(error, 'router:aborted:navigation')) return;
          ctx.onError(error, to); // page keeps stale data; useRouteError surfaces it
        })
        .finally(() => {
          if (refetchController === own) {
            refetching = [];
            refetchLoading = false;
            syncLoading();
          }
        });
    }
  }

  /** Merge a typed patch into the current query and commit via the fast path. */
  function setQuery(
    patch: QueryPatch,
    opts: { history?: 'push' | 'replace' },
    resolveMode: (key: string) => 'push' | 'replace',
  ): void {
    const current = snapshot.value.location;
    // `Object.assign(dict(), ...)`, never `{ ...current.query }`: a SPREAD of a
    // null-prototype object produces a plain one, so `location.query` would be
    // prototype-free after navigate() and plain after setQuery(), and a
    // `__proto__` write here would vanish through the inherited setter. See
    // `../dict`.
    const merged: Record<string, unknown> = Object.assign(dict<string | string[]>(), current.query);
    let mode: 'push' | 'replace' = 'replace';
    for (const key of Object.keys(patch)) {
      const value = patch[key];
      if (value === null || value === undefined) {
        delete merged[key];
        continue;
      }
      merged[key] = Array.isArray(value) ? value.map(String) : String(value);
      if (resolveMode(key) === 'push') mode = 'push';
    }
    const search = stringifyQuery(merged);
    const to: RouteLocation = {
      ...current,
      query: merged as QueryValues,
      fullPath: current.path + (search ? `?${search}` : '') + current.hash,
    };
    if (to.fullPath === current.fullPath) return;
    commitQueryLocation(to, opts.history ?? mode, false);
    refetchAffected(to, current.query);
  }

  /** HOT PATH - patch loader data directly, skipping loaders entirely (the
   *  fast-lane counterpart for route data). For when fresh state is already
   *  in hand: a bus command's response, a websocket push, an optimistic
   *  update. Snapshot rules preserved: one new frozen snapshot, reactive. */
  function setRouteData(recordName: string, value: unknown): void {
    // A typo'd recordName creates an orphan entry no outlet ever reads, so it
    // is loud in dev and lenient in prod, checked against the compiled table.
    if (DEV) {
      const table = ctx.getTable();
      if (table && !table.getRecord(recordName)) {
        _report('warn', 'router:missing:record',
          `setRouteData("${recordName}"): no route record by that name. ` +
            'The value lands in the snapshot but no outlet reads it (useRouteData resolves by record name). ' +
            'Check the spelling against your route table.',
          undefined, { record: recordName },
        );
      }
    }
    const current = snapshot.value;
    const data = new Map(current.data);
    data.set(recordName, value);
    snapshot.value = Object.freeze({ location: current.location, render: current.render, data });
  }

  return {
    snapshot,
    isLoading,
    isRevalidating,
    trackRevalidation,
    navigate,
    resolveLocation,
    handlePop,
    setQuery,
    setRouteData,
    /** Cancel the navigation in flight, as a newer one would (router.dispose).
     *  No successor will clear the loading flag, so this does; a cancelled
     *  navigation walks no history back (see revert). The background
     *  refreshes end too: none lands after it, and `isRevalidating` reads
     *  false from here. */
    cancel: () => {
      supersede();
      refetchController?.abort();
      refreshesEnded = true;
      revalidateCount = 0;
      syncRevalidating();
    },
    beforeEach: (guard: NavigationGuard) => add(beforeGuards, guard),
    afterEach: (hook: AfterEachHook) => add(afterHooks, hook),
  };
}
