// TESTING_PROCEDURE step 9: consumer bundles per arm, each arm a package root (package.json beside dist,
// so `sideEffects` applies). Vite production, `vue` external, as scripts/measure-size.mjs bundles.
// Usage: npm run ab:dists -- <dir> <base> <head>; node scripts/ab/consumer-bytes.mjs <dir> <base> <head>
// The first row checks the harness against tests/esm-treeshake.test.ts's ceiling. Log 36.F61.12.
import { build } from 'vite';
import { cpSync, mkdirSync, existsSync, copyFileSync } from 'node:fs';
import { brotliCompressSync, constants } from 'node:zlib';
const REPO = new URL('../..', import.meta.url).pathname.replace(/\/$/, '');
const [armsDir, ...arms] = process.argv.slice(2);
const brot = (b) => brotliCompressSync(b, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
const EXTERNAL = ['vue', '@vue/devtools-api', '@vue/runtime-vapor', '@vue/reactivity'];
async function bundle(root, code) {
  const id = '\0entry';
  const res = await build({ configFile: false, root, logLevel: 'silent', mode: 'production', define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{ name: 'e', resolveId: (s) => (s === 'vc:entry' ? id : null), load: (s) => (s === id ? code : null) }],
    build: { write: false, minify: true, target: 'es2022', modulePreload: false, rollupOptions: { input: 'vc:entry', external: EXTERNAL, output: { format: 'es' } } } });
  const all = Buffer.from((Array.isArray(res) ? res : [res]).flatMap((r) => r.output).filter((o) => o.type === 'chunk').map((c) => c.code).join('\n'));
  return [all.length, brot(all)];
}
const ROWS = {
  'harness: the tree-shake test\'s Blade consumer (known: brotli < 13,788)': (d) => `import { createAsyncCommandBus, logger } from '${d}/index.js'; import { httpTransport } from '${d}/transports.js'; const bus = createAsyncCommandBus({ transport: httpTransport({ endpoint: '/api' }) }); bus.use(logger()); globalThis.__vc_test = bus;`,
  'core: createCommandBus alone': (d) => `import { createCommandBus } from '${d}/index.js'; globalThis.x = createCommandBus();`,
  'pattern-5-filament imports (bindDisplay)': (d) => `import { bindCommands, bindDisplay, createAsyncCommandBus, createHttpClient, saveTo } from '${d}/index.js'; import { defineChamberStore } from '${d}/store.js'; globalThis.x = [bindCommands, bindDisplay, createAsyncCommandBus, createHttpClient, saveTo, defineChamberStore];`,
  'router-demo imports (bindDisplay)': (d) => `import { createAsyncCommandBus, createHttpClient, httpTransport, setCommandBus, bindDisplay } from '${d}/index.js'; globalThis.x = [createAsyncCommandBus, createHttpClient, httpTransport, setCommandBus, bindDisplay];`,
  'createFormBus alone': (d) => `import { createFormBus } from '${d}/index.js'; globalThis.x = createFormBus;`,
  'createFormBus in a Vue app (vapor-chamber/vue)': (d) => `import { createFormBus } from '${d}/index.js'; import { useCommand } from '${d}/vue.js'; globalThis.x = [createFormBus, useCommand];`,
  'createFormBus in a Vapor app (vapor-chamber/vapor)': (d) => `import { createFormBus } from '${d}/index.js'; import { createVaporChamberApp } from '${d}/vapor.js'; globalThis.x = [createFormBus, createVaporChamberApp];`,
};
const out = {};
for (const a of arms) {
  const root = `${armsDir}/pkg-${a}`;
  if (!existsSync(root)) { mkdirSync(root, { recursive: true }); copyFileSync(`${REPO}/package.json`, `${root}/package.json`); cpSync(`${armsDir}/${a}`, `${root}/dist`, { recursive: true }); }
  for (const [name, f] of Object.entries(ROWS)) { try { (out[name] ??= {})[a] = await bundle(root, f(`${root}/dist`)); } catch (e) { (out[name] ??= {})[a] = 'ERR ' + e.message.slice(0, 80); } }
}
for (const [name, r] of Object.entries(out)) {
  const vals = arms.map((a) => r[a]);
  const base = vals[0];
  console.log(name.padEnd(62), arms.map((a, i) => typeof vals[i] === 'string' ? vals[i] : `${a} ${vals[i][0]}/${vals[i][1]}` + (i ? ` (${vals[i][0] - base[0] >= 0 ? '+' : ''}${vals[i][0] - base[0]}/${vals[i][1] - base[1] >= 0 ? '+' : ''}${vals[i][1] - base[1]})` : '')).join('  '));
}
