// Workload for scripts/ab/ab.mjs (log 36.F60.3): the KeepAlive guard,
// tryKeepAliveHooks, where its answer is "yes": a composable created in a
// component's setup, where hasInjectionContext() is true and the guard reads
// on. The rows in component-setup.mjs, create.mjs and composable.mjs create
// composables in a bare effectScope(), where hasInjectionContext() is false
// and the guard returns first.
//   setup_cart          a real vDOM setup (Vue's public createRenderer, minimal
//                       node ops, no DOM): useCommand(), pending x2, on(), the
//                       shape of examples/apps/vapor-sfc/src/CartPanel.vue
//   setup_todo          a real setup: useCommand, useCommandHistory,
//                       useCommandError, the shape of
//                       examples/snippets/vue-vapor-component.vue (three guard calls)
//   context_useCommand  useCommand() in app.runWithContext(): the guard's
//                       second operand with little around it. A lead, never a
//                       verdict (V8-RULES rule 13): no example creates one there.
//   raw_dispatch        the control: a bus dispatch, a path the guard does not run.
import { createRenderer, defineComponent, h, hasInjectionContext } from 'vue';
import {
  createCommandBus,
  setCommandBus,
  useCommand,
  useCommandError,
  useCommandHistory,
} from '__DIST__/vapor.js';

const bus = createCommandBus();
setCommandBus(bus);
bus.register('cartAdd', (cmd) => cmd.target.id);
bus.register('inc', (cmd) => cmd.payload + 1);

let heard = 0;
const onCart = () => { heard++; };

// The node operations a renderer needs, on plain objects: enough to mount and
// unmount a component whose render is one element.
const nodeOps = {
  insert(child, parent) { child.parent = parent; },
  remove(child) { child.parent = null; },
  createElement(tag) { return { tag, parent: null, text: '' }; },
  createText(text) { return { text, parent: null }; },
  createComment(text) { return { text, parent: null }; },
  setText(node, text) { node.text = text; },
  setElementText(el, text) { el.text = text; },
  parentNode(node) { return node.parent; },
  nextSibling() { return null; },
  patchProp() {},
};
const { createApp } = createRenderer(nodeOps);

let last = 0;
let inContext = 0;
const Cart = defineComponent({
  setup() {
    if (hasInjectionContext()) inContext++;
    const { pending, on } = useCommand();
    const one = pending('cartAdd', { id: 1 });
    const invalid = pending('cartAdd', { id: -1 });
    on('cartAdd', onCart);
    last = (one.value ? 1 : 0) + (invalid.value ? 1 : 0) + 1;
    return () => h('div');
  },
});
const Todo = defineComponent({
  setup() {
    const cmd = useCommand();
    const hist = useCommandHistory({ actions: ['todo*'] });
    const errs = useCommandError({ actions: ['todoAdd'] });
    last = (typeof cmd.dispatch === 'function' ? 1 : 0) + (hist.canUndo.value ? 1 : 0) + errs.errors.value.length;
    return () => h('div');
  },
});

function mountOnce(Comp) {
  const app = createApp(Comp);
  app.mount({ tag: 'root', parent: null, text: '' });
  const r = last;
  app.unmount();
  return r;
}

const ctxApp = createApp(defineComponent({ render: () => null }));

// Self-check: a setup here is an injection context, so the guard reads past hasInjectionContext(),
// as it does in runWithContext; and the cart's listener hears while mounted and is gone once it unmounts.
if (!ctxApp.runWithContext(() => hasInjectionContext())) throw new Error('guard-setup: runWithContext is not an injection context');
{
  const app = createApp(Cart);
  app.mount({ tag: 'root', parent: null, text: '' });
  bus.dispatch('cartAdd', { id: 1 });
  if (heard !== 1) throw new Error(`guard-setup: the listener heard ${heard} dispatches, expected 1`);
  app.unmount();
  if (inContext !== 1) throw new Error('guard-setup: the setup is not an injection context');
  bus.dispatch('cartAdd', { id: 1 });
  if (heard !== 1) throw new Error('guard-setup: the listener outlived its component');
  heard = 0;
}

export const N = { setup_cart: 20_000, setup_todo: 10_000, context_useCommand: 50_000, raw_dispatch: 200_000 };
export function setup_cart(n) { let s = 0; for (let i = 0; i < n; i++) s += mountOnce(Cart); return s; }
export function setup_todo(n) { let s = 0; for (let i = 0; i < n; i++) s += mountOnce(Todo); return s; }
export function context_useCommand(n) {
  let s = 0;
  for (let i = 0; i < n; i++) {
    const c = ctxApp.runWithContext(() => useCommand());
    s += typeof c.dispatch === 'function' ? 1 : 0;
    c.dispose();
  }
  return s;
}
export function raw_dispatch(n) { let s = 0; for (let i = 0; i < n; i++) s += bus.dispatch('inc', null, i).value; return s; }
export const check = () => [setup_cart(10), setup_todo(10), context_useCommand(10), raw_dispatch(10), heard];
