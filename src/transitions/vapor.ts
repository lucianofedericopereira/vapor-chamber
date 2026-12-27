/**
 * vapor-chamber/transitions/vapor - `VcTransition`, a transition for Vapor
 * that is driven by the command bus and imports nothing of Vue's transition.
 *
 * Sibling to `vapor-chamber/transitions`, whose bridge drives Vue's own
 * `<Transition>`. Like `vapor-chamber/router/vapor`, this module imports Vapor
 * helpers statically from bare `vue` and so needs Vue >= 3.6.
 * `tests/vapor/vc-transition-helpers.test.ts` enumerates what it takes from
 * Vue; `tests/vapor/vc-transition.test.ts` runs every behaviour described on
 * the export below, on the dev build and on an executed production bundle.
 * It follows `show` with a bare `effect`, not `watch`: a Vapor app with
 * VaporSimpleKeepAlive or no KeepAlive at all pays no `watch`, and this was
 * the import that brought it into vapor-sfc (-1,002 B brotli, log 36.F62).
 * A full VaporKeepAlive (a root, include/exclude, or under Transition) does
 * import `watch` again since Vue 3.6.0-rc.21 (log 36.F64), so the saving
 * applies to the simple and no-KeepAlive shapes.
 */

import { createIf, defineVaporComponent, effect, nextTick, onScopeDispose, shallowRef } from 'vue';
import { _report } from '../report.js';
import type { PropType } from 'vue';
import { delayOption } from '../bounds.js';
import { resolveBus } from '../shared-bus.js';
import type { BaseBus } from '../command-bus.js';
import { DEV } from '../dev.js';

/**
 * The first element of a Vapor block, or null.
 *
 * A block is what a slot function returns: a node, an array of blocks, a
 * fragment (its blocks are on `nodes`) or a component instance (its block is
 * on `block`). Those two property reads are not public API;
 * `tests/vapor/vc-transition-helpers.test.ts` pins them on the installed Vue.
 * Content with no element yields null, and the commands then carry no target.
 */
function elementOf(block: any): Element | null {
  if (!block) return null;
  if (block.nodeType) return block.nodeType === 1 ? block : null;
  if (Array.isArray(block)) {
    for (const inner of block) {
      const el = elementOf(inner);
      if (el) return el;
    }
    return null;
  }
  return elementOf(block.nodes ?? block.block);
}

/**
 * The pending step's latch. Kept as a plain record and answered by module-level
 * functions: a handler promise that never settles holds its bound callback,
 * and that callback must not close over setup (whose slots instance holds the
 * transitioned element). `tests/vapor/vc-transition-retention.test.ts`.
 */
type StepLatch = {
  id: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  waiting: (() => void) | undefined;
  next: (() => void) | undefined;
};

function stopStep(s: StepLatch): void {
  clearTimeout(s.timer);
  s.timer = undefined;
  s.waiting = undefined;
  s.next = undefined;
}

function answerStep(s: StepLatch, id: number): void {
  if (id !== s.id || s.next === undefined) return;
  const next = s.next;
  stopStep(s);
  next();
}

/**
 * VcTransition - show and hide content, with the enter and the leave run as
 * bus commands. Vapor only.
 *
 * The component owns the condition. The content is rendered while `show` is
 * true, and when `show` turns false it STAYS in the DOM until the
 * `<namespace>Leave` command has answered. The look comes from the command
 * handlers; there are no CSS classes.
 *
 * It dispatches the six actions `createTransitionBridge` dispatches, under
 * the same names: `<namespace>BeforeEnter`, `Enter`, `AfterEnter`,
 * `BeforeLeave`, `Leave`, `AfterLeave` (`beforeEnter` and so on with no
 * namespace). The target of each is the first element of the content, or
 * nothing when the content has no element. `AfterLeave` is dispatched once
 * the element is out of the document. Mounting dispatches nothing, unless
 * `appear` is set: then content that is there at mount gets the enter
 * commands.
 *
 * What is awaited is the DISPATCH, as in the bridge. An async bus returns a
 * promise, and the transition waits for it for at most `timeout`
 * milliseconds: after that it goes on, so a handler that never settles cannot
 * strand the element. A handler that rejects, or a missing one, does not stop
 * it either. A sync bus answers at once, whatever its handler returned, so
 * there the element leaves at once. The shared bus is a sync bus: for a leave
 * that must be waited for, pass an async bus as `:bus`.
 *
 * Turning `show` back on while a leave is still waiting cancels that leave:
 * `<namespace>LeaveCancelled` is dispatched, the same element enters again,
 * and the older answer is ignored. Turning it off while an enter is still
 * waiting dispatches `<namespace>EnterCancelled` and then the leave commands.
 * Those are the bridge's two cancelled actions, in the order Vue calls them
 * for a `v-show`.
 *
 * @example
 * <script setup vapor>
 * import { createAsyncCommandBus } from 'vapor-chamber';
 * import { VcTransition } from 'vapor-chamber/transitions/vapor';
 *
 * const bus = createAsyncCommandBus();
 * bus.register('modalEnter', (cmd) =>
 *   cmd.target.animate([{ opacity: 0 }, { opacity: 1 }], 200).finished);
 * bus.register('modalLeave', (cmd) =>
 *   cmd.target.animate([{ opacity: 1 }, { opacity: 0 }], 200).finished);
 * </script>
 *
 * <template>
 *   <VcTransition :show="open" namespace="modal" :bus="bus">
 *     <Panel />
 *   </VcTransition>
 * </template>
 */
export const VcTransition = defineVaporComponent({
  name: 'VcTransition',
  props: {
    /** The content is rendered while this is true. */
    show: Boolean,
    /** Run the enter commands for content that is there at mount. */
    appear: Boolean,
    /** Prefix of the dispatched actions: 'modal' gives 'modalEnter'. */
    namespace: String,
    /** Bus to dispatch on. Default: the shared bus. */
    bus: Object as PropType<BaseBus>,
    /** Milliseconds to wait for an async Enter / Leave handler. Default: 30_000. */
    timeout: Number,
  },
  setup(props, { slots }) {
    const bus = resolveBus(props.bus);
    const ns = props.namespace;
    const timeout = delayOption(props.timeout, 30_000, 1);
    const name = (hook: string) => (ns ? ns + hook : hook[0].toLowerCase() + hook.slice(1));
    const aBeforeEnter = name('BeforeEnter');
    const aEnter = name('Enter');
    const aAfterEnter = name('AfterEnter');
    const aBeforeLeave = name('BeforeLeave');
    const aLeave = name('Leave');
    const aAfterLeave = name('AfterLeave');

    const present = shallowRef(props.show);
    let content: unknown;
    let token = 0;
    let disposed = false;
    // While a step waits, its latch holds what cancels it; `stop` clears it, so
    // a finished or unmounted step does not keep the element it closed over.
    const stepState: StepLatch = { id: 0, timer: undefined, waiting: undefined, next: undefined };

    const send = (action: string, el: Element | null): any => {
      try {
        return bus.dispatch(action, el);
      } catch {
        return undefined;
      }
    };

    // Dispatch, then go on: at once for a plain result; for a promise, when it
    // settles or when the timeout fires, whichever is first. The latch's id is
    // the guard: a newer toggle or the unmount clears it, and an answer that
    // arrives afterwards finds a different id or no next step and does nothing.
    const step = (action: string, cancelled: string, el: Element | null, then: () => void): void => {
      const result = send(action, el);
      if (!result || typeof result.then !== 'function') {
        then();
        return;
      }
      const id = ++stepState.id;
      stepState.next = then;
      stepState.waiting = () => send(name(cancelled), el);
      const onAnswer = answerStep.bind(undefined, stepState, id);
      stepState.timer = setTimeout(() => {
        if (DEV) {
          _report('warn', 'transition:timeout:settle',
            `transition "${action}" did not settle within ${timeout}ms; ` +
              'going on so the element is not stuck mid-transition. Raise `timeout` ' +
              'if the handler is legitimately slow.',
          );
        }
        onAnswer();
      }, timeout);
      result.then(onAnswer, onAnswer);
    };

    const stop = (): void => stopStep(stepState);

    // After the flush that inserts the content, so the handlers get the element.
    const enter = (mine: number) =>
      nextTick().then(() => {
        if (mine !== token) return;
        const el = elementOf(content);
        send(aBeforeEnter, el);
        step(aEnter, 'EnterCancelled', el, () => send(aAfterEnter, el));
      });

    if (props.appear && props.show) enter(token);

    // `show` is followed by a bare effect, not `watch`: Vue's `watch` is about
    // 3.7 KB brotli in a Vapor bundle with no other use for it, `effect` about
    // 0.1 KB (both measured in a Vite production build; a full VaporKeepAlive
    // already carries `watch` on rc.21, a simple one does not). The effect only
    // reads `show`; on a change its scheduler defers the toggle to after the
    // current flush, once however often `show` flipped, and the toggle runs
    // outside the effect, so what the handlers read is not tracked. Created in
    // setup, the effect belongs to the component's scope: it pauses with it
    // and stops at unmount. A toggle already queued by nextTick checks
    // `disposed`: a stopped effect still runs its getter when run() is called
    // directly, and a toggle after unmount would dispatch on a detached node.
    let shown = props.show;
    let queued = false;
    const toggle = (): void => {
      queued = false;
      if (disposed) return;
      const on = watcher.effect.run();
      if (on === shown) return;
      shown = on;
      if (stepState.timer) stepState.waiting!();
      stop();
      const mine = ++token;
      if (on) {
        present.value = true;
        enter(mine);
      } else {
        const el = elementOf(content);
        send(aBeforeLeave, el);
        step(aLeave, 'LeaveCancelled', el, () => {
          present.value = false;
          // The next show renders new content; until then the left block is
          // nothing to keep.
          content = undefined;
          // After the flush that removes it.
          nextTick().then(() => {
            if (mine === token) send(aAfterLeave, el);
          });
        });
      }
    };
    const watcher = effect(() => props.show, {
      scheduler: () => {
        if (disposed || queued) return;
        queued = true;
        nextTick(toggle);
      },
    });

    onScopeDispose(() => {
      disposed = true;
      queued = false;
      content = undefined;
      stop();
      token++;
    });

    return createIf(
      () => present.value,
      () => (content = slots.default?.()) as never,
    );
  },
});
