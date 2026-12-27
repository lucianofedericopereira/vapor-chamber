# 9. Server rendering

This chapter renders a Vue app on the server with a bus, and hands the stores' states to the
client. The reasons behind each rule are in the [whitepaper](../whitepaper.md), section 12.

## Give each request its own bus and HTTP client

Create both per request. A component reads the bus and passes it to each composable:

```ts
import { createSSRApp, inject } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { createCommandBus, createHttpClient, useCommand, type CommandBus } from 'vapor-chamber/vue'

export async function handleRequest(req, res) {
  const bus = createCommandBus()
  const http = createHttpClient({ headers: { cookie: req.headers.cookie } })
  const app = createSSRApp(App)
  app.provide('bus', bus)
  // pass `http` explicitly - createRouter({ http }), whose loaders read through it, or fetchLoaders({ http })
  res.end(await renderToString(app))
}

// in a component's setup
const { dispatch } = useCommand({ bus: inject<CommandBus>('bus')! })
```

- Never share one bus across concurrent renders. Interleaved renders lose or swap each other's
  dispatches.
- Never share one HTTP client either. Its cache and in-flight dedupe would serve one user's data
  to another, when users differ by anything but a request header. Or leave `cache` off on the
  server.

## Hand the stores' states to the client

On the server, after rendering:

```ts
// server-entry.ts, per request
import { storeStates, serializeForScript } from 'vapor-chamber/ssr'

// ... render the app on this request's bus ...
const html = await renderToString(app)
const states = storeStates(bus)      // { cart: {...}, user: {...} }, by store id
// embed: <script>window.__VAPOR_STATES__ = ${serializeForScript(states)}</script>
```

On the client, before mounting:

```ts
// client-entry.ts
import { seedStores } from 'vapor-chamber/ssr'

seedStores(getCommandBus(), window.__VAPOR_STATES__)
createVaporChamberApp(App).mount('#app')
```

- `serializeForScript` escapes the JSON so user text cannot close the `<script>` element.
- Nothing replays: the client ends on the server's state, a reducer that minted an id included.
- A store created after `seedStores` starts from its seeded state. On a fresh page the server's
  state wins over a saved one.
- A store a component creates during the render is the request's: it is still there after
  `renderToString`, and goes with the request's bus.
- Route data stays the router's.

## Server bundles without Vapor

Vue 3.6.0-rc.21 ships `vue/dist/vue.runtime.server.esm-bundler.js`, the runtime
without Vapor for an SSR bundle. Alias bare `vue` to that file in the server build only; subpaths
such as `vue/server-renderer` stay as they are:

```ts
// vite.config.ts - apply only while building for SSR (`isSsrBuild`)
resolve: { alias: [{ find: /^vue$/, replacement: 'vue/dist/vue.runtime.server.esm-bundler.js' }] }
```

Components compiled in Vapor mode render through the standard runtime on the server, and the
client bundle keeps `vue.runtime.esm-bundler.js` with Vapor. Alias `vue` exactly, never a prefix.

That server build has no `createVaporApp` or `defineVaporComponent`. Keep `vapor-chamber/vapor`
for the client entry or client-only modules: modules that server-render import the composables
from `vapor-chamber/vue`, which builds against the Vapor-free server runtime
(`vapor-chamber/vapor` fails the server build on its static Vapor imports).

Next: [10. Testing](./10-testing.md).
