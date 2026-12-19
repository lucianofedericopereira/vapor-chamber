/**
 * vapor-chamber - Vue DevTools integration
 *
 * Optional. Call setupDevtools(bus, app) once at app setup.
 * Requires @vue/devtools-api to be installed - silently no-ops if not present.
 */

import type { ActionScope, Command, CommandResult, Hook, Listener } from './command-bus.js';
import { GLYPH_FAIL, GLYPH_OK } from './glyphs.js';

const INSPECTOR_ID = 'vapor-chamber';
const LAYER_ID = 'vapor-chamber';
const FACTS_LAYER_ID = 'vapor-chamber-facts';

// Minimal interface - only what setupDevtools actually uses.
// Accepts both CommandBus and AsyncCommandBus without requiring the full type.
// `on` is read only for `facts`.
interface Observable {
  onAfter: (hook: Hook) => () => void;
  on?: (pattern: string, listener: Listener) => () => void;
}

/** Options of {@link setupDevtools}. */
export type DevtoolsOptions = {
  /**
   * Emitted facts to show on a "Facts" timeline layer: an {@link ActionScope}
   * of event names, such as `['router*']` for `routerFacts`. Default: none.
   * `emit` runs no hooks, so the Commands layer never shows a fact.
   */
  facts?: ActionScope;
};

interface CommandEntry {
  id: number;
  cmd: Command;
  result: CommandResult;
  time: number;
}

/**
 * Connect a command bus to Vue DevTools.
 *
 * - Adds a **Commands** timeline layer: every dispatch appears as an event,
 *   green for success, red for error.
 * - Adds a **Vapor Chamber** inspector panel: browse recent commands,
 *   inspect target/payload/result of each one.
 *
 * - With `facts`, adds a **Facts** timeline layer: every emitted fact whose
 *   name matches appears as an event.
 *
 * @param bus      A CommandBus or AsyncCommandBus instance to observe.
 * @param app      The Vue app instance (passed to setupDevtoolsPlugin).
 * @param options  {@link DevtoolsOptions}.
 * @returns        Unsubscribe function - call it to detach from the bus.
 *
 * @example
 * import { createApp } from 'vue';
 * import { getCommandBus } from 'vapor-chamber';
 * import { setupDevtools } from 'vapor-chamber/devtools';
 *
 * const app = createApp(App);
 * setupDevtools(getCommandBus(), app, { facts: ['router*'] });
 * app.mount('#app');
 */
export function setupDevtools(bus: Observable, app: unknown, options?: DevtoolsOptions): () => void {
  // Guard: no-op in production. Bundlers (Vite, webpack, Rollup) replace the
  // bare process.env.NODE_ENV literal in prod builds, making this entire
  // function body dead code that tree-shakers eliminate for a true 0KB footprint.
  // Must stay a bare literal - wrapping it (globalThis., typeof guards) breaks
  // the replacement. IIFE builds pre-define it (scripts/build.mjs); Node reads it natively.
  if (process.env.NODE_ENV === 'production') {
    return () => {};
  }

  const entries: CommandEntry[] = [];
  let counter = 0;
  let devApi: any = null;

  // Hook into the bus - this runs even before devtools loads
  const unsubscribe = bus.onAfter((cmd, result) => {
    const entry: CommandEntry = {
      id: counter++,
      cmd,
      result,
      time: Date.now(),
    };

    entries.unshift(entry);
    if (entries.length > 100) entries.pop(); // keep last 100 commands

    if (devApi) {
      devApi.addTimelineEvent({
        layerId: LAYER_ID,
        event: {
          time: Date.now(),
          title: cmd.action,
          subtitle: result.ok ? GLYPH_OK : `${GLYPH_FAIL} error`,
          data: {
            action: cmd.action,
            target: cmd.target,
            ...(cmd.payload !== undefined ? { payload: cmd.payload } : {}),
            ok: result.ok,
            ...(result.ok
              ? { value: result.value }
              : { error: result.error?.message }),
          },
          logType: result.ok ? 'default' : 'error',
        },
      });
      devApi.sendInspectorTree(INSPECTOR_ID);
    }
  });

  // A listener hears a matching dispatch too. Its command carries `meta`
  // (stampMeta), an emit's never does (syncEmit, asyncEmit), and the
  // Commands layer already shows the dispatch.
  const offs = [unsubscribe];
  const facts = options?.facts;
  if (facts && bus.on) {
    for (const pattern of facts) {
      offs.push(bus.on(pattern, (cmd) => {
        if (cmd.meta || !devApi) return;
        devApi.addTimelineEvent({ layerId: FACTS_LAYER_ID, event: { time: Date.now(), title: cmd.action, data: cmd.target } });
      }));
    }
  }

  // Dynamic import - zero cost if @vue/devtools-api is not installed.
  // Using a variable prevents TypeScript from attempting module resolution
  // on an optional peer dependency that may not be installed.
  //
  // A bundler folding the variable back into a literal is correct BECAUSE this
  // module is only reachable through the `vapor-chamber/devtools` subpath. A bundler must be able to
  // resolve the specifier for devtools to work at all (a browser cannot
  // resolve a bare "@vue/devtools-api" at runtime), and the only way to reach
  // this file is to import the subpath - which means you opted in and
  // installed the peer.
  //
  // It must NEVER be re-exported from `src/index.ts`. From the barrel this
  // specifier lands in every consumer's pre-bundle, including apps that never
  // wanted devtools and do not have the optional peer, and their dev server
  // dies with "Failed to resolve import" before any of this code runs.
  // `tests/dist-optional-peers.test.ts` enforces exactly that boundary.
  const devtoolsModule = '@vue/devtools-api';
  import(/* @vite-ignore */ devtoolsModule)
    .then(({ setupDevtoolsPlugin }: any) => {
      setupDevtoolsPlugin(
        {
          id: 'vapor-chamber',
          label: 'Vapor Chamber',
          packageName: 'vapor-chamber',
          homepage: 'https://github.com/lucianofedericopereira/vapor-chamber',
          app,
        },
        (api: any) => {
          devApi = api;

          // Timeline layer: one event per dispatched command
          api.addTimelineLayer({
            id: LAYER_ID,
            color: 0x41b883, // Vue green
            label: 'Commands',
          });
          if (facts) api.addTimelineLayer({ id: FACTS_LAYER_ID, color: 0x35495e, label: 'Facts' });

          // Inspector panel: browse and inspect recent commands
          api.addInspector({
            id: INSPECTOR_ID,
            label: 'Vapor Chamber',
            icon: 'mediation',
            treeFilterPlaceholder: 'Filter by action',
          });

          // Build the inspector tree from buffered entries
          api.on.getInspectorTree((payload: any) => {
            if (payload.inspectorId !== INSPECTOR_ID) return;

            const filter = (payload.filter ?? '').toLowerCase();

            payload.rootNodes = entries
              .filter(e => !filter || e.cmd.action.toLowerCase().includes(filter))
              .map(e => ({
                id: String(e.id),
                label: e.cmd.action,
                tags: [
                  {
                    label: e.result.ok ? 'ok' : 'error',
                    textColor: 0xffffff,
                    backgroundColor: e.result.ok ? 0x41b883 : 0xff4444,
                  },
                ],
              }));
          });

          // Show full detail when a node is selected in the inspector
          api.on.getInspectorState((payload: any) => {
            if (payload.inspectorId !== INSPECTOR_ID) return;

            const entry = entries.find(e => String(e.id) === payload.nodeId);
            if (!entry) return;

            payload.state = {
              command: [
                { key: 'action', value: entry.cmd.action },
                { key: 'target', value: entry.cmd.target },
                ...(entry.cmd.payload !== undefined
                  ? [{ key: 'payload', value: entry.cmd.payload }]
                  : []),
              ],
              result: [
                { key: 'ok', value: entry.result.ok },
                ...(entry.result.ok
                  ? [{ key: 'value', value: entry.result.value }]
                  : [{ key: 'error', value: entry.result.error?.message }]),
              ],
              meta: [
                { key: 'time', value: new Date(entry.time).toISOString() },
                { key: 'index', value: entry.id },
              ],
            };
          });
        }
      );
    })
    .catch(() => {
      // @vue/devtools-api not installed - silently no-op
    });

  return () => { for (const off of offs) off(); };
}
