/**
 * vapor-chamber-router - composables. Vue 3.6-native: cleanup via
 * onScopeDispose directly, reads through the router's shallowRefs.
 *
 * `onBeforeLeave` hands its guard to the engine as it is (the engine awaits a
 * thenable and treats `true` as continue), and `useMenu` reuses the
 * table-derived projection between path commits (log 36.F59).
 */

import { type Ref, computed, customRef, getCurrentScope, inject, onScopeDispose } from 'vue';
import { routerError } from './errors.js';
import { ROUTER_KEY } from './keys.js';
import { type Breadcrumb, type MenuItem, _buildMenuCached, buildBreadcrumbs } from './menu.js';
import type { Router } from './router-type.js';
import type { QueryParamDef, RouteLocation } from './types.js';
import { decodeQueryParam, encodeQueryParam, resolveQueryHistory } from './url.js';

export function useRouter(): Router {
  const router = inject<Router>(ROUTER_KEY);
  // Coded, like every other failure here, so a handler can switch on it.
  if (!router) throw routerError('missing:router', 'no router provided - did you app.use(router)?');
  return router;
}

/** Reactive current location (URL state - outlets read snapshot.render). */
export function useRoute(): { readonly value: RouteLocation } {
  const router = useRouter();
  return computed(() => router.currentRoute.value.location);
}

/**
 * A real Vue `Ref` whose backing store is the URL, plus explicit history
 * controls.
 *
 * Being an actual ref matters: refs returned from `setup()` are AUTO-UNWRAPPED
 * in templates, so `{{ page }}` works and `.value` is script-only - exactly
 * like `useRoute()`, `useRouteData()` and every sibling composable (a
 * lookalike object with a `value` accessor would not unwrap).
 */
export type QueryParamHandle<T> = Ref<T> & {
  /** Write with an explicit pushState (back returns to the old value). */
  push: (next: T) => void;
  /** Write with an explicit replaceState (no history entry). */
  replace: (next: T) => void;
  /** Remove the key from the URL (reads fall back to the declared default). */
  clear: () => void;
};

/**
 * Typed, writable access to one query param through the query fast path -
 * never triggers matching, guards or remounts. Loaders whose template
 * depends on the key refetch automatically.
 */
export function useQueryParam<T = unknown>(key: string, def?: QueryParamDef): QueryParamHandle<T> {
  return bindQueryParam<T>(useRouter(), key, def, undefined);
}

/**
 * The handle behind useQueryParam and usePagination: `def` overrides the
 * route's declaration outright; `fallback` applies only when the route
 * declares nothing for the key.
 */
function bindQueryParam<T>(router: Router, key: string, def: QueryParamDef | undefined, fallback: QueryParamDef | undefined): QueryParamHandle<T> {
  const declared = (): QueryParamDef | undefined => {
    const matched = router.currentRoute.value.location.matched;
    const defs = matched[matched.length - 1]?.queryDefs;
    return defs && Object.hasOwn(defs, key) ? defs[key] : undefined;
  };
  const definition = (): QueryParamDef => {
    if (def) return def;
    return declared() ?? fallback ?? {};
  };
  const write = (next: T | null, override?: 'push' | 'replace') => {
    const d = definition();
    router.setQuery(
      { [key]: next === null ? null : encodeQueryParam(next, d) },
      { history: resolveQueryHistory(key, d, override) },
    );
  };
  // customRef, not a hand-rolled { get value() } object: this produces a
  // genuine ref (isRef() true), so templates unwrap it like every other
  // composable here. Dependency tracking still flows through
  // `router.currentRoute` - read inside get(), so any effect reading this ref
  // re-runs when a navigation commits; track()/trigger() are not the source of
  // truth, the URL is.
  const handle = customRef<T>((track, trigger) => ({
    get() {
      track();
      return decodeQueryParam(router.currentRoute.value.location.query[key], definition()) as T;
    },
    set(next: T) {
      write(next);
      trigger();
    },
  })) as QueryParamHandle<T>;

  // biome-ignore-start lint/correctness/noVueRefAsOperand: QueryParamHandle is the ref plus these three methods; they are set on it, its value is never read without `.value`
  handle.push = (next) => write(next, 'push');
  handle.replace = (next) => write(next, 'replace');
  handle.clear = () => write(null, 'replace');
  // biome-ignore-end lint/correctness/noVueRefAsOperand: end of the handle's methods
  return handle;
}

/**
 * Loader data of the current route (two-phase committed - never the previous
 * page's data). By default the LEAF record's data; pass a record name when a
 * layout ancestor also loads.
 */
export function useRouteData<T = unknown>(recordName?: string): { readonly value: T | undefined } {
  const router = useRouter();
  return computed(() => {
    const { location, data } = router.currentRoute.value;
    const name = recordName ?? location.matched[location.matched.length - 1]?.name;
    return (name ? data.get(name) : undefined) as T | undefined;
  });
}

/**
 * Route-level error boundary: the latest navigation error (RouterError with
 * a machine-readable `code`) plus clear().
 */
export function useRouteError(): { latestError: { readonly value: unknown }; clear: () => void } {
  const router = useRouter();
  return {
    latestError: router.lastError,
    clear: () => {
      router.lastError.value = null;
    },
  };
}

/**
 * The navigation menu, projected from the route table (see menu.ts for the
 * contract: `meta.menu` position + `meta.title` i18n key, nested by nearest
 * menued ancestor, server-side permission filtering, data-active semantics).
 * Reactive to navigation AND table swaps (setRoutes / reload).
 */
export function useMenu(): { readonly value: readonly MenuItem[] } {
  const router = useRouter();
  // The path alone: a query commit (`setQuery` per keystroke) leaves the menu's array as it is.
  const path = computed(() => router.currentRoute.value.location.path);
  return computed(() => _buildMenuCached(router.routes.value, path.value, router.base));
}

/**
 * Parent-chain breadcrumbs of the current route: matched records carrying a
 * `meta.title`, root-first, the page itself last (`current: true`). Group
 * rows and ancestors whose params the location can't supply come href-less.
 */
export function useBreadcrumbs(): { readonly value: readonly Breadcrumb[] } {
  const router = useRouter();
  return computed(() => buildBreadcrumbs(router.currentRoute.value.location, router.base));
}

/**
 * Leave guard scoped to the calling component's lifetime: fires on every
 * PATH navigation (query changes never trigger it) while mounted; return
 * false to refuse. Pairs with dirty-state trackers for unsaved-changes
 * protection. Auto-disposes with the component scope.
 */
export function onBeforeLeave(
  guard: (to: RouteLocation, from: RouteLocation) => boolean | void | Promise<boolean | void>,
): () => void {
  const router = useRouter();
  // The engine awaits a thenable and treats `true` as continue, so the guard
  // is handed over as it is: wrapping it in an async function added a frame
  // and a promise to every navigation while this guard is mounted.
  const off = router.beforeEach(guard);
  if (getCurrentScope()) onScopeDispose(off);
  return off;
}

/** What a paginated loader response is read as. Every field has a default
 *  extractor covering the common envelope shapes; override any of them when
 *  your backend disagrees. */
export type PaginationOptions<T> = {
  /** Read another record's loader data (default: the leaf record). */
  recordName?: string;
  /** Query key carrying the page number. Default: 'page'. */
  key?: string;
  items?: (data: any) => readonly T[];
  total?: (data: any) => number;
  perPage?: (data: any) => number;
  lastPage?: (data: any) => number;
  /** How many numbered links `pageRange` produces. Default: 7. */
  window?: number;
};

export type Pagination<T> = {
  /** Rows of the current page - the loader's, committed with the snapshot. */
  items: Readonly<Ref<readonly T[]>>;
  /** The page number, backed by the URL. Writable: `page.value = 3`. */
  page: QueryParamHandle<number>;
  perPage: Readonly<Ref<number>>;
  total: Readonly<Ref<number>>;
  lastPage: Readonly<Ref<number>>;
  hasNext: Readonly<Ref<boolean>>;
  hasPrev: Readonly<Ref<boolean>>;
  /** Windowed page numbers for a pager UI; 0 marks an elision ("..."). */
  pageRange: Readonly<Ref<readonly number[]>>;
  /** True while a loader for the current navigation is in flight. */
  loading: Readonly<Ref<boolean>>;
  next: () => void;
  prev: () => void;
  go: (page: number) => void;
};

/**
 * Pagination over a loader-backed list, driven entirely by the URL.
 *
 * `page` is a query param, so a page change is STATE, not navigation: no
 * matching, no guards, no remount - only the loaders whose template depends
 * on the key refetch, with the previous request aborted. `page` pushes by
 * convention, so Back steps through pages, and the URL is shareable.
 *
 *   const { items, page, hasNext, next, pageRange, loading } = usePagination<Product>();
 *
 * Reading the response is the only part that varies between backends, so each
 * extractor is overridable; the defaults accept `{ items | data }` with
 * `{ total, per_page | perPage, last_page | lastPage }` (or their `meta`
 * nesting), which covers Laravel's paginator and most plain-JSON APIs.
 */
export function usePagination<T = unknown>(options: PaginationOptions<T> = {}): Pagination<T> {
  const router = useRouter();
  const data = useRouteData<any>(options.recordName);
  const key = options.key ?? 'page';
  // A number whatever the route declares: the route's own declaration wins,
  // and a route that declares nothing still reads `?page=2` as 2.
  const page = bindQueryParam<number>(router, key, undefined, { type: 'int', default: 1 });

  const pick = <R>(read: ((data: any) => R) | undefined, fallback: (data: any) => R): R =>
    (read ?? fallback)(data.value ?? {});

  /**
   * Every number here comes from a BACKEND RESPONSE, and the extractors are
   * overridable, so neither the value nor the reader is this library's to trust.
   * `Math.max` and `||` do not contain a NaN: `Math.max(1, NaN)` is NaN, which
   * would reach the UI as a literal "NaN" page link and a `hasNext` stuck at
   * false (a response with `total: "many"` is enough).
   *
   * `positive` is separate because zero means different things per field: an
   * empty result set legitimately has `total: 0`, while `perPage: 0` and
   * `lastPage: 0` are nonsense.
   */
  const finite = (value: unknown, fallback: number): number => {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  };
  const positive = (value: unknown, fallback: number): number => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };

  const items: Ref<readonly T[]> = computed(() => pick<readonly T[]>(options.items, (d) => d.items ?? d.data ?? []));
  const total = computed(() =>
    finite(pick<number>(options.total, (d) => d.total ?? d.meta?.total ?? items.value.length), items.value.length),
  );
  const perPage = computed(() =>
    positive(
      pick<number>(options.perPage, (d) => d.per_page ?? d.perPage ?? d.meta?.per_page ?? d.meta?.perPage),
      items.value.length || 1,
    ),
  );
  const lastPage = computed(() =>
    positive(
      pick<number>(options.lastPage, (d) => d.last_page ?? d.lastPage ?? d.meta?.last_page ?? d.meta?.lastPage),
      Math.max(1, Math.ceil(finite(total.value, 0) / perPage.value)),
    ),
  );

  const current = computed(() => Math.max(1, positive(page.value, 1)));
  const go = (next: number) => {
    const target = Math.min(Math.max(1, Math.trunc(positive(next, 1))), lastPage.value);
    // "`page` pushes by convention, so Back steps through pages" is a promise
    // of THIS COMPOSABLE, for any key: `resolveQueryHistory`'s convention is
    // keyed on the literal 'page', so `usePagination({ key: 'p' })` (two lists
    // on one page) would otherwise replaceState and Back would skip the trail.
    //
    // A route's own `history` declaration still wins: it is more specific than
    // a composable default, so when the record declares one we write through
    // the normal ladder (override -> def.history -> key convention) instead of
    // overriding it.
    const matched = router.currentRoute.value.location.matched;
    const defs = matched[matched.length - 1]?.queryDefs;
    const history = defs && Object.hasOwn(defs, key) ? defs[key].history : undefined;
    if (history) page.value = target;
    else page.push(target);
  };

  return {
    items,
    page,
    perPage,
    total,
    lastPage,
    loading: router.isLoading,
    hasPrev: computed(() => current.value > 1),
    hasNext: computed(() => current.value < lastPage.value),
    pageRange: computed(() => buildPageRange(current.value, lastPage.value, options.window ?? 7)),
    next: () => go(current.value + 1),
    prev: () => go(current.value - 1),
    go,
  };
}

/**
 * Page numbers for a pager: every page when they fit in `window`, else the
 * first and last page, a run around the current one, and a `0` on each side
 * where numbers were elided (render it as "..."). Mid-range a window of 7
 * gives seven numbers and two `0`s; a window below 5 still gives five
 * numbers. 0 is used rather than null so the array stays `number[]` for
 * `v-for` keys.
 */
function buildPageRange(current: number, last: number, rawWindow: number): readonly number[] {
  // `window` is a caller option and reaches arithmetic that Math.max cannot
  // rescue: `Math.max(1, Math.floor(NaN))` is NaN, which would collapse the
  // range to `[1, last]`.
  const window = Number.isFinite(rawWindow) && rawWindow >= 1 ? Math.trunc(rawWindow) : 7;
  if (last <= window) return Array.from({ length: Math.max(0, Math.trunc(last)) }, (_, i) => i + 1);

  const side = Math.max(1, Math.floor((window - 3) / 2));
  const start = Math.max(2, current - side);
  const end = Math.min(last - 1, current + side);
  const pages: number[] = [1];
  if (start > 2) pages.push(0);
  for (let p = start; p <= end; p++) pages.push(p);
  if (end < last - 1) pages.push(0);
  pages.push(last);
  return pages;
}
