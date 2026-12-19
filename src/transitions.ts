/**
 * vapor-chamber - Transition integration
 *
 * `VaporTransition` merges its declared `on*` props across sources, so
 * `<Transition v-bind="t" @enter="mine">` runs both hooks
 * (tests/transition-bind-merge-fixture.test.ts). The hooks are idempotent by
 * construction (see `buildHooks`); onMove's behaviour notes are on its JSDoc.
 * The history is in CHANGELOG.md and the whitepaper's appendix B.
 *
 * Two entry points:
 *   createTransitionBridge - framework-agnostic factory (accepts BaseBus)
 *   useTransitionCommand   - Vue composable (uses shared bus + auto-cleanup)
 *
 * @example
 * // Factory (any JS context):
 * const t = createTransitionBridge({ bus, namespace: 'modal' });
 * // t.onEnter dispatches 'modalEnter', t.onLeave dispatches 'modalLeave', etc.
 *
 * @example
 * // Vue composable:
 * const t = useTransitionCommand({ namespace: 'drawer' });
 * // <Transition v-bind="t"> - the eight enter and leave hooks wired automatically
 */

import type { BaseBus } from './command-bus.js';
import { _report } from './report.js';
import { type Delay, delayOption } from './bounds.js';
import { signal as chamberSignal, tryAutoCleanup } from './chamber.js';
import { resolveBus } from './shared-bus.js';
import type { Signal } from './chamber.js';
import { DEV } from './dev.js';

/**
 * A missing or NaN timeout takes the 30 s default, below 1 lifts to 1, and
 * Infinity or more than MAX_TIMEOUT_MS clamps to it (`delayOption`,
 * ./bounds, tests/bounds.test.ts). A bad option keeps the default rather than
 * skipping the animation or stranding the element
 * (tests/transitions.test.ts:297).
 */
function resolveTimeout(value: number | undefined): Delay {
  return delayOption(value, 30_000, 1);
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type TransitionPhase = 'idle' | 'entering' | 'leaving';

export type TransitionBridgeOptions = {
  /** Namespace prefix for dispatched actions (e.g. 'modal' -> 'modalEnter'). */
  namespace?: string;
  /** Bus to dispatch on. Required for createTransitionBridge. */
  bus?: BaseBus;
  /**
   * Milliseconds to wait for an async `*Enter` / `*Leave` handler before
   * calling `done()` anyway. Default: 30_000, the same cap `directives.ts`
   * applies to its own dispatches.
   *
   * Vue waits for `done()` indefinitely, so a handler that never settles
   * leaves the element stuck mid-transition for the life of the page - see the
   * note in `dispatchWithDone`. Clamped to between 1ms and `MAX_TIMEOUT_MS`.
   */
  timeout?: number;
};

export type TransitionHooks = {
  onBeforeEnter: (el: Element) => void;
  onEnter: (el: Element, done: () => void) => void;
  onAfterEnter: (el: Element) => void;
  onEnterCancelled: (el: Element) => void;
  onBeforeLeave: (el: Element) => void;
  /**
   * Dispatches `<namespace>Leave` and awaits an async handler before `done()`.
   *
   * Fires when a **non-v-show root is structurally removed after a v-show
   * branch was shown** too. Since Vue 3.6.0-rc.20 (5a39f6b43) a Vapor
   * `<Transition>` takes `persisted` only from the compile-time prop, which a
   * v-show under `v-if` does not set; from beta.16 to rc.19 a runtime
   * carry-forward was gated on an actual v-show marker.
   */
  onLeave: (el: Element, done: () => void) => void;
  onAfterLeave: (el: Element) => void;
  onLeaveCancelled: (el: Element) => void;
  /**
   * Dispatches `<namespace>Move` with `el` as the target. Vue never calls it:
   * no Vue component has a move hook, on either renderer
   * (tests/vue-no-move-hook.test.ts). Call it yourself, for example from your
   * own FLIP code after a reorder. No `done()` callback.
   *
   * It is kept out of a spread (see `assembleBridge`): Vue declares no
   * `onMove` prop, so `v-bind="t"` would pass it on to the child as a `move`
   * DOM listener that nothing fires, and Vue warns on a fragment child.
   */
  onMove: (el: Element) => void;
};

export type TransitionBridge = TransitionHooks & {
  /** Reactive signal: current transition phase. */
  phase: Signal<TransitionPhase>;
  /** Cleanup function (no-op for bridge, meaningful for composable). */
  dispose: () => void;
};

// ---------------------------------------------------------------------------
// Internal: action name prefixing (same convention as useCommandGroup)
// ---------------------------------------------------------------------------

// camelCase namespace join ('modal' + 'enter' -> 'modalEnter'). Off the
// dispatch path: `buildHooks` resolves all nine names once at construction
// (see there). createChamber (setup-only) and useCommandGroup keep their own
// joins: useCommandGroup's short names arrive at dispatch, so it caches them
// per group instead (chamber.ts, `_nameCache`).
function prefixed(namespace: string | undefined, hook: string): string {
  if (!namespace) return hook;
  return namespace + hook.charAt(0).toUpperCase() + hook.slice(1);
}

// ---------------------------------------------------------------------------
// Internal: shared hook builder
// ---------------------------------------------------------------------------

function buildHooks(
  bus: BaseBus,
  namespace: string | undefined,
  phase: Signal<TransitionPhase>,
  timeout: Delay,
): TransitionHooks {
  // Action names are built ONCE per bridge, not once per hook dispatch. Both
  // inputs are fixed here: `namespace` is captured at construction and every
  // `hook` below is a string literal, so the concatenation could never produce a
  // different answer on a later call - it was pure repeated work on the hot
  // path. Isolating that segment (120k hook calls, interleaved A/B): building
  // per dispatch 3.668ms vs precomputed 0.237ms, i.e. the string work is gone
  // (~15x on the segment; far less end-to-end, where bus.dispatch dominates -
  // see the transition-bridge rows in tests/perf.bench.ts).
  //
  // This is also what makes `prefixed` safe to share: it is now a setup-time
  // call, so the indirection that measured ~1% on a per-dispatch path cannot
  // appear here at all.
  const aBeforeEnter = prefixed(namespace, 'beforeEnter');
  const aEnter = prefixed(namespace, 'enter');
  const aAfterEnter = prefixed(namespace, 'afterEnter');
  const aEnterCancelled = prefixed(namespace, 'enterCancelled');
  const aBeforeLeave = prefixed(namespace, 'beforeLeave');
  const aLeave = prefixed(namespace, 'leave');
  const aAfterLeave = prefixed(namespace, 'afterLeave');
  const aLeaveCancelled = prefixed(namespace, 'leaveCancelled');
  const aMove = prefixed(namespace, 'move');

  /** Dispatch and ignore missing handlers - transitions should never break the app. */
  function dispatchSafe(action: string, el: Element): any {
    try {
      return bus.dispatch(action, el);
    } catch {
      // No handler registered - safe to ignore for transition hooks.
      return undefined;
    }
  }

  /**
   * Dispatch with done() callback - awaits async results before calling done().
   *
   * Raced against a timeout, because Vue waits for `done()` INDEFINITELY. A
   * handler that never settles - an await on a request that never returns, a
   * promise nobody resolves - would leave the element stuck in its
   * transitioning state for the life of the page, with no error anywhere.
   * `directives.ts` caps its own dispatches for the same reason and with the
   * same default.
   *
   * The timer is cleared when the dispatch wins, and `settled` makes `done()`
   * exactly-once: calling it twice would let Vue finish a transition it had
   * already finished.
   */
  function dispatchWithDone(action: string, el: Element, done: () => void): void {
    const result = dispatchSafe(action, el); // dispatchSafe never throws (own try/catch)
    if (!result || typeof result.then !== 'function') {
      done();
      return;
    }
    let settled = false;
    const finish = (timedOut: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (timedOut && DEV) {
        _report('warn', 'transition:timeout:settle',
          `transition "${action}" did not settle within ${timeout}ms; ` +
            'calling done() so the element is not stuck mid-transition. Raise `timeout` ' +
            'if the handler is legitimately slow.',
        );
      }
      done();
    };
    const timer = setTimeout(() => finish(true), timeout);
    (result as Promise<any>).then(() => finish(false), () => finish(false));
  }

  return {
    onBeforeEnter(el: Element) {
      phase.value = 'entering';
      dispatchSafe(aBeforeEnter, el);
    },

    onEnter(el: Element, done: () => void) {
      dispatchWithDone(aEnter, el, done);
    },

    onAfterEnter(el: Element) {
      phase.value = 'idle';
      dispatchSafe(aAfterEnter, el);
    },

    onEnterCancelled(el: Element) {
      phase.value = 'idle';
      dispatchSafe(aEnterCancelled, el);
    },

    onBeforeLeave(el: Element) {
      phase.value = 'leaving';
      dispatchSafe(aBeforeLeave, el);
    },

    onLeave(el: Element, done: () => void) {
      dispatchWithDone(aLeave, el, done);
    },

    onAfterLeave(el: Element) {
      phase.value = 'idle';
      dispatchSafe(aAfterLeave, el);
    },

    onLeaveCancelled(el: Element) {
      phase.value = 'idle';
      dispatchSafe(aLeaveCancelled, el);
    },

    onMove(el: Element) {
      dispatchSafe(aMove, el);
    },
  };
}

// ---------------------------------------------------------------------------
// Internal: assemble the returned bridge
// ---------------------------------------------------------------------------

/**
 * Return eight hooks as ENUMERABLE own keys, and `onMove`, `phase` and
 * `dispose` as NON-ENUMERABLE ones.
 *
 * This exists because of the usage this module documents and the Manual chapter 5
 * shows: `<Transition v-bind="hooks">`. `v-bind="obj"` spreads an object's own
 * ENUMERABLE keys into the component's props. Vue matches the eight enter and
 * leave hooks to `<Transition>`'s declared props and passes the rest through
 * as fallthrough ATTRIBUTES, which are stringified onto the transitioned
 * element. `onMove` matches no prop either (see its docblock), so it is
 * hidden the same way (tests/transition-bind-fixture.test.ts).
 * `phase` (a signal object) and `dispose` (a function) match no declared prop,
 * so enumerable, both would land in the DOM (on a real mounted
 * `<Transition v-bind="bridge">`):
 *
 *     <div class="panel" phase="[object Object]" dispose="() => {}">hi</div>
 *
 * The regression test is a REAL mount: a direct call on a mock element never
 * renders the bridge.
 *
 * Non-enumerability is the minimal fix: it changes what SPREADING the bridge
 * yields, and nothing else. `t.phase.value`, `t.dispose()` and
 * `const { phase } = t` all read the property directly and are unaffected -
 * destructuring does not require enumerability. The one intentional casualty is
 * `{ ...bridge }`, which does not carry `phase`/`dispose`; that is precisely
 * the operation that would put them in the DOM.
 *
 * Not solved by renaming or by a `hooks` sub-object: both would break the
 * documented `v-bind="t"` call site, and the point is to make the documented
 * call site correct rather than to document around it.
 */
function assembleBridge(
  hooks: TransitionHooks,
  phase: Signal<TransitionPhase>,
  dispose: () => void,
): TransitionBridge {
  const bridge = { ...hooks } as TransitionBridge;
  // writable/configurable stay true: this hides them from spreads, it does not
  // freeze the object. Callers that reassign or re-define keep working.
  Object.defineProperty(bridge, 'phase', {
    value: phase, enumerable: false, writable: true, configurable: true,
  });
  Object.defineProperty(bridge, 'dispose', {
    value: dispose, enumerable: false, writable: true, configurable: true,
  });
  Object.defineProperty(bridge, 'onMove', {
    value: hooks.onMove, enumerable: false, writable: true, configurable: true,
  });
  return bridge;
}

// ---------------------------------------------------------------------------
// createTransitionBridge - framework-agnostic factory
// ---------------------------------------------------------------------------

/**
 * createTransitionBridge - wire Vue transition hooks to bus commands.
 *
 * Framework-agnostic: accepts any BaseBus (sync or async). Use this in
 * non-Vue contexts or when you need explicit lifecycle control.
 *
 * @example
 * const bus = createCommandBus();
 * bus.register('modalEnter', (cmd) => {
 *   cmd.target.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 300 });
 * });
 *
 * const t = createTransitionBridge({ bus, namespace: 'modal' });
 * // Pass t.onEnter, t.onLeave, etc. to <Transition> or call them manually
 *
 * On a sync bus the bridge calls `done()` at once, so the leave finishes
 * synchronously. A vDOM `<Transition mode="out-in">` then queues its swap and
 * settles as the default mode does (vuejs/core#11824, 70599b52f, which fixed
 * vuejs/core#15727 in 3.5.45 and 3.6.0-rc.15, at or below the peer range's
 * floors).
 * Vapor's `<Transition>` and the default mode never threw
 * (tests/transition-done-timing-fixture.test.ts).
 */
export function createTransitionBridge(
  options: TransitionBridgeOptions & { bus: BaseBus },
): TransitionBridge {
  const { bus, namespace } = options;

  // Plain signal - no Vue dependency in the factory path. Typed as the
  // backing's cell, the one TransitionBridge type both factories return.
  let _phase: TransitionPhase = 'idle';
  const phase = {
    get value() { return _phase; },
    set value(v: TransitionPhase) { _phase = v; },
  } as Signal<TransitionPhase>;

  const hooks = buildHooks(bus, namespace, phase, resolveTimeout(options.timeout));

  return assembleBridge(hooks, phase, () => {});
}

// ---------------------------------------------------------------------------
// useTransitionCommand - Vue composable
// ---------------------------------------------------------------------------

/**
 * useTransitionCommand - Vue composable that wires transition hooks to the
 * shared command bus with reactive phase signal and auto-cleanup.
 *
 * Bind directly to `<Transition>` via `v-bind`:
 *
 * @example
 * <script setup>
 * import { useTransitionCommand } from 'vapor-chamber';
 * const modal = useTransitionCommand({ namespace: 'modal' });
 * </script>
 *
 * <template>
 *   <Transition v-bind="modal">
 *     <div v-if="showModal" class="modal">...</div>
 *   </Transition>
 *   <p v-if="modal.phase.value === 'entering'">Opening...</p>
 * </template>
 *
 * Your own hooks compose with the spread: `<Transition v-bind="modal"
 * @enter="mine">` runs both, in Vapor from Vue 3.6.0-rc.8 and in vDOM always.
 * Vue still waits for `done` when any merged handler takes two arguments, and
 * the bridge's `onEnter` / `onLeave` do.
 */
export function useTransitionCommand(
  options: TransitionBridgeOptions = {},
): TransitionBridge {
  const bus = resolveBus(options.bus);
  const phase = chamberSignal<TransitionPhase>('idle');
  const hooks = buildHooks(bus, options.namespace, phase, resolveTimeout(options.timeout));

  function dispose() {
    phase.value = 'idle';
  }

  tryAutoCleanup(dispose);

  return assembleBridge(hooks, phase, dispose);
}
