// @vitest-environment happy-dom
/**
 * Blade rows and `bladeFetcher` on a page that enforces Trusted Types, with the app's policy passed as `htmlPolicy`.
 * Why: under `require-trusted-types-for 'script'` a plain string assigned to `innerHTML` (the blade row's mount AND its unmount's clear) or parsed by `DOMParser` throws, measured in Chromium; a Blade app on such a page could not render a blade row. happy-dom has no Trusted Types, so the enforcement is reproduced here as Chromium measured it: a string throws at those sinks, the policy's value passes.
 * Shows: without a policy the row's mount throws and the fetcher rejects (the enforcement is live); with `htmlPolicy` the router passes the policy to the row, its HTML is inserted and hydrated, the unmount empties the row with no string, and the fetcher parses the policy's value; with no enforcement and no policy both work as before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, defineComponent, h } from 'vue';
import { bladeFetcher } from '@router/remote';
import type { HttpClient } from '../../src/http';
import type { RouteRecord } from '@router/types';
import { makeRouter } from './fixture';

/** What a policy's createHTML returns: not a string. */
class FakeTrustedHTML {
  constructor(readonly html: string) {}
  toString() {
    return this.html;
  }
}
const policy = { createHTML: vi.fn((html: string) => new FakeTrustedHTML(html)) };

const innerHTML = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML')!;
const parseFromString = DOMParser.prototype.parseFromString;
const sinkError = () => new TypeError("This document requires 'TrustedHTML' assignment.");

/** Chromium's rule at the two sinks, while enforced. */
function enforceTrustedTypes() {
  Object.defineProperty(Element.prototype, 'innerHTML', {
    configurable: true,
    get: innerHTML.get,
    set(value: unknown) {
      if (!(value instanceof FakeTrustedHTML)) throw sinkError();
      innerHTML.set!.call(this, value.html);
    },
  });
  DOMParser.prototype.parseFromString = function (this: DOMParser, value: unknown, type: DOMParserSupportedType) {
    if (!(value instanceof FakeTrustedHTML)) throw sinkError();
    return parseFromString.call(this, value.html, type);
  } as typeof parseFromString;
}

function restore() {
  Object.defineProperty(Element.prototype, 'innerHTML', innerHTML);
  DOMParser.prototype.parseFromString = parseFromString;
}

const ROWS: RouteRecord[] = [
  { name: 'shell', path: '/', parent: null },
  { name: 'home', path: '/', parent: 'shell', component: 'Home' },
  { name: 'report', path: '/report', parent: 'shell', blade: true },
];
const HOME = { Home: defineComponent({ render: () => h('span', 'home') }) };

/** Resolves /report through a router and mounts its blade component; returns the row and its unmount. */
async function mountReport(options: Record<string, unknown>) {
  const hydrate = vi.fn();
  const dehydrate = vi.fn();
  const router = makeRouter({ routes: ROWS, components: HOME, fetchBlade: async () => '<p class="srv">server html</p>', hydrate, dehydrate, ...options });
  await router.isReady();
  expect(await router.push('/report')).toBeNull();
  const render = router.currentRoute.value.render;
  const Blade = render[render.length - 1]!.component as never;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const app = createApp({ render: () => h(Blade) });
  app.config.errorHandler = (e) => {
    throw e;
  };
  return { host, hydrate, dehydrate, mount: () => app.mount(host), unmount: () => app.unmount() };
}

const fakeHttp = (data: string) => ({ get: async () => ({ data }), onInvalidateGroup: () => () => {} }) as unknown as HttpClient;

describe('blade rows under Trusted Types', () => {
  beforeEach(() => policy.createHTML.mockClear());
  afterEach(() => {
    restore();
    document.body.innerHTML = '';
  });

  it('control: enforced and no policy, the row cannot mount and the fetcher rejects', async () => {
    const row = await mountReport({});
    enforceTrustedTypes();
    expect(() => row.mount()).toThrow(TypeError);
    await expect(bladeFetcher({ http: fakeHttp('<main><p>x</p></main>') })('/report')).rejects.toThrow(TypeError);
  });

  it('enforced with htmlPolicy: the row mounts, hydrates and empties; the fetcher parses', async () => {
    const row = await mountReport({ htmlPolicy: policy });
    enforceTrustedTypes();
    row.mount();
    const node = row.host.querySelector('[data-vcr-blade]')!;
    expect(node.querySelector('p.srv')?.textContent).toBe('server html');
    expect(policy.createHTML).toHaveBeenCalledWith('<p class="srv">server html</p>');
    expect(row.hydrate).toHaveBeenCalledWith(node);
    row.unmount();
    expect(row.dehydrate).toHaveBeenCalledWith(node);
    expect(node.childNodes).toHaveLength(0);

    const html = await bladeFetcher({ http: fakeHttp('<main><p>x</p></main>'), htmlPolicy: policy })('/report');
    expect(html).toBe('<p>x</p>');
    expect(policy.createHTML.mock.calls.at(-1)).toEqual(['<main><p>x</p></main>']);
  });

  it('no enforcement and no policy: as before', async () => {
    const row = await mountReport({});
    row.mount();
    const node = row.host.querySelector('[data-vcr-blade]')!;
    expect(node.querySelector('p.srv')?.textContent).toBe('server html');
    row.unmount();
    expect(node.childNodes).toHaveLength(0);
    expect(await bladeFetcher({ http: fakeHttp('<main><p>x</p></main>') })('/report')).toBe('<p>x</p>');
  });
});
