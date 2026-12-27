// @vitest-environment happy-dom
/**
 * installDomIntegration, stampActiveLinks and preheatIdle in src/router/dom.ts.
 * Why: a link the router should not take (modifier key, download, cross-origin, outside the base) would be
 * hijacked, active stamps and aria-current would be wrong for users and screen readers, hover preheat would
 * outlive teardown, and a bfcache restore would not re-arm the router.
 * Shows: click interception and its bail-outs, hover preheat and its cancel, onRestore on a persisted pageshow,
 * data-active, data-exact-active and aria-current stamping (one anchor read under two bases included), and preheatIdle
 * scheduling, abort and skip rules.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installDomIntegration, preheatIdle, stampActiveLinks } from '@router/dom';

function clickAnchor(anchor: HTMLAnchorElement, init: MouseEventInit = {}): MouseEvent {
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init });
  anchor.dispatchEvent(event);
  return event;
}

function pageshow(persisted: boolean): void {
  const event = new Event('pageshow');
  Object.defineProperty(event, 'persisted', { value: persisted });
  window.dispatchEvent(event);
}

afterEach(() => {
  document.body.innerHTML = '';
  // A click dom.ts leaves alone makes happy-dom follow the link and move window.location; reset it for later tests.
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL('http://localhost:3000/');
});

describe('installDomIntegration - click interception', () => {
  it('intercepts an in-base link and calls navigate', () => {
    const anchor = document.createElement('a');
    anchor.href = '/admin/products';
    document.body.appendChild(anchor);

    const navigate = vi.fn();
    const teardown = installDomIntegration({
      base: '/admin',
      canHandle: () => true,
      navigate,
    });

    const event = clickAnchor(anchor);

    expect(navigate).toHaveBeenCalledWith('/products', false);
    expect(event.defaultPrevented).toBe(true);
    teardown();
  });

  it('passes data-replace through as the replace flag', () => {
    const anchor = document.createElement('a');
    anchor.href = '/admin/products';
    anchor.setAttribute('data-replace', '');
    document.body.appendChild(anchor);

    const navigate = vi.fn();
    const teardown = installDomIntegration({ base: '/admin', canHandle: () => true, navigate });

    clickAnchor(anchor);

    expect(navigate).toHaveBeenCalledWith('/products', true);
    teardown();
  });

  it('ignores canHandle()-rejected paths (falls through to a real navigation)', () => {
    const anchor = document.createElement('a');
    anchor.href = '/admin/unmatched';
    document.body.appendChild(anchor);

    const navigate = vi.fn();
    const teardown = installDomIntegration({ base: '/admin', canHandle: () => false, navigate });

    const event = clickAnchor(anchor);

    expect(navigate).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
    teardown();
  });

  it.each([
    ['download', (a: HTMLAnchorElement) => a.setAttribute('download', '')],
    ['data-native', (a: HTMLAnchorElement) => a.setAttribute('data-native', '')],
    ['rel=external', (a: HTMLAnchorElement) => a.setAttribute('rel', 'external')],
    ['target=_blank', (a: HTMLAnchorElement) => a.setAttribute('target', '_blank')],
  ])('bails out on %s', (_label, apply) => {
    const anchor = document.createElement('a');
    anchor.href = '/admin/products';
    apply(anchor);
    document.body.appendChild(anchor);

    const navigate = vi.fn();
    const teardown = installDomIntegration({ base: '/admin', canHandle: () => true, navigate });

    clickAnchor(anchor);

    expect(navigate).not.toHaveBeenCalled();
    teardown();
  });

  it('bails out on a modifier-key click', () => {
    const anchor = document.createElement('a');
    anchor.href = '/admin/products';
    document.body.appendChild(anchor);

    const navigate = vi.fn();
    const teardown = installDomIntegration({ base: '/admin', canHandle: () => true, navigate });

    clickAnchor(anchor, { ctrlKey: true });

    expect(navigate).not.toHaveBeenCalled();
    teardown();
  });

  it('ignores a cross-origin link', () => {
    const anchor = document.createElement('a');
    anchor.href = 'https://example.com/admin/products';
    document.body.appendChild(anchor);

    const navigate = vi.fn();
    const teardown = installDomIntegration({ base: '/admin', canHandle: () => true, navigate });

    clickAnchor(anchor);

    expect(navigate).not.toHaveBeenCalled();
    teardown();
  });

  it('follows composedPath when a click is retargeted to a shadow host', () => {
    const anchor = document.createElement('a');
    anchor.href = '/admin/shadow';
    const host = document.createElement('div');
    const root = host.attachShadow({ mode: 'open' });
    const inner = document.createElement('span');
    root.appendChild(inner);
    anchor.appendChild(host);
    document.body.appendChild(anchor);
    const navigate = vi.fn();
    const teardown = installDomIntegration({ base: '/admin', canHandle: () => true, navigate });
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    Object.defineProperty(event, 'target', { value: host });
    Object.defineProperty(event, 'composedPath', { value: () => [inner, root, host, anchor, document] });
    document.dispatchEvent(event);

    expect(navigate).toHaveBeenCalledWith('/shadow', false);
    teardown();
  });

  it('does nothing after teardown', () => {
    const anchor = document.createElement('a');
    anchor.href = '/admin/products';
    document.body.appendChild(anchor);

    const navigate = vi.fn();
    const teardown = installDomIntegration({ base: '/admin', canHandle: () => true, navigate });
    teardown();

    clickAnchor(anchor);

    expect(navigate).not.toHaveBeenCalled();
  });
});

describe('installDomIntegration - hover preheat', () => {
  it('preheats the hovered link after the intent delay, cancels on mouseout', () => {
    vi.useFakeTimers();
    const anchor = document.createElement('a');
    anchor.href = '/admin/products';
    document.body.appendChild(anchor);

    const preheat = vi.fn();
    const teardown = installDomIntegration({ base: '/admin', canHandle: () => true, navigate: vi.fn(), preheat });

    anchor.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    vi.advanceTimersByTime(50);
    anchor.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    vi.advanceTimersByTime(100);

    expect(preheat).not.toHaveBeenCalled();

    anchor.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    vi.advanceTimersByTime(100);

    expect(preheat).toHaveBeenCalledWith('/products');
    teardown();
    vi.useRealTimers();
  });

  // The added types are read: every listener carries a third argument (the teardown signal), which a two-argument match never meets.
  it('registers no hover or focus listener at all when preheat is not provided', () => {
    using addSpy = vi.spyOn(document, 'addEventListener');
    const teardown = installDomIntegration({ base: '/admin', canHandle: () => true, navigate: vi.fn() });

    expect(addSpy.mock.calls.map((call) => call[0])).toEqual(['click']);
    teardown();
  });

  it('stops preheating after teardown', () => {
    vi.useFakeTimers();
    const anchor = document.createElement('a');
    anchor.href = '/admin/products';
    document.body.appendChild(anchor);
    const preheat = vi.fn();
    const teardown = installDomIntegration({ base: '/admin', canHandle: () => true, navigate: vi.fn(), preheat });
    teardown();

    anchor.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    vi.advanceTimersByTime(100);

    expect(preheat).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});

describe('installDomIntegration - bfcache restore (onRestore)', () => {
  it('calls onRestore when the page is restored from bfcache (pageshow, persisted)', () => {
    const onRestore = vi.fn();
    const teardown = installDomIntegration({ base: '/admin', canHandle: () => true, navigate: vi.fn(), onRestore });

    pageshow(true);

    expect(onRestore).toHaveBeenCalledTimes(1);
    teardown();
  });

  it('does NOT call onRestore on a normal pageshow (not persisted)', () => {
    const onRestore = vi.fn();
    const teardown = installDomIntegration({ base: '/admin', canHandle: () => true, navigate: vi.fn(), onRestore });

    pageshow(false);

    expect(onRestore).not.toHaveBeenCalled();
    teardown();
  });

  it('stops listening for pageshow after teardown', () => {
    const onRestore = vi.fn();
    const teardown = installDomIntegration({ base: '/admin', canHandle: () => true, navigate: vi.fn(), onRestore });
    teardown();

    pageshow(true);

    expect(onRestore).not.toHaveBeenCalled();
  });
});

describe('stampActiveLinks', () => {
  it('stamps data-active on a prefix match and data-exact-active on an exact match', () => {
    document.body.innerHTML = `
      <a id="a1" href="/admin/products">Products</a>
      <a id="a2" href="/admin/products/7">Edit</a>
      <a id="a3" href="/admin/orders">Orders</a>
      <a id="a4" href="https://example.com/admin/products/7">External-ish</a>
    `;

    stampActiveLinks('/admin', '/products/7');

    const a1 = document.getElementById('a1')!;
    const a2 = document.getElementById('a2')!;
    const a3 = document.getElementById('a3')!;
    const a4 = document.getElementById('a4')!;

    expect(a1.hasAttribute('data-active')).toBe(true);
    expect(a1.hasAttribute('data-exact-active')).toBe(false);
    expect(a2.hasAttribute('data-active')).toBe(true);
    expect(a2.hasAttribute('data-exact-active')).toBe(true);
    expect(a3.hasAttribute('data-active')).toBe(false);
    expect(a4.hasAttribute('data-active')).toBe(false);
  });

  // WAI-ARIA: only the exact match is the current page; an ancestor section link is data-active but not aria-current.
  it('marks the exact match aria-current="page", and nothing else', () => {
    document.body.innerHTML = `
      <a id="a1" href="/admin/products">Products</a>
      <a id="a2" href="/admin/products/7">Edit</a>
      <a id="a3" href="/admin/orders">Orders</a>
    `;
    stampActiveLinks('/admin', '/products/7');
    expect(document.getElementById('a1')!.getAttribute('aria-current')).toBeNull();
    expect(document.getElementById('a2')!.getAttribute('aria-current')).toBe('page');
    expect(document.getElementById('a3')!.getAttribute('aria-current')).toBeNull();
  });

  it('moves aria-current="page" when the route changes, and clears it off a non-routable link', () => {
    document.body.innerHTML = `
      <a id="a1" href="/admin/products">Products</a>
      <a id="a2" href="/admin/orders">Orders</a>
    `;
    stampActiveLinks('/admin', '/products');
    stampActiveLinks('/admin', '/orders');
    expect(document.getElementById('a1')!.getAttribute('aria-current')).toBeNull();
    expect(document.getElementById('a2')!.getAttribute('aria-current')).toBe('page');

    document.body.innerHTML = `<a id="x" href="https://example.com/admin/orders" aria-current="page">Out</a>`;
    stampActiveLinks('/admin', '/orders');
    expect(document.getElementById('x')!.getAttribute('aria-current')).toBeNull();
  });

  it('leaves an aria-current the page set for another purpose alone', () => {
    document.body.innerHTML = `<a id="s" href="/admin/checkout/2" aria-current="step">Step 2</a>`;
    stampActiveLinks('/admin', '/orders');
    expect(document.getElementById('s')!.getAttribute('aria-current')).toBe('step');
  });

  // The anchor's parse is cached per anchor, and two routers (or a page's own
  // stampActiveLinks call) can read one anchor under different bases.
  it('reads one anchor afresh under another base', () => {
    document.body.innerHTML = `<a id="b" href="/b/x">X</a>`;
    stampActiveLinks('/a', '/x');
    expect(document.getElementById('b')!.hasAttribute('data-exact-active')).toBe(false);
    stampActiveLinks('/b', '/x');
    expect(document.getElementById('b')!.hasAttribute('data-exact-active')).toBe(true);
  });

  it('clears stale stamps on a link that is no longer routable', () => {
    document.body.innerHTML = `<a id="a1" href="/admin/products" data-active data-exact-active>Products</a>`;
    stampActiveLinks('/admin', '/orders');
    const a1 = document.getElementById('a1')!;
    expect(a1.hasAttribute('data-active')).toBe(false);
    expect(a1.hasAttribute('data-exact-active')).toBe(false);
  });
});

describe('preheatIdle', () => {
  it('runs every factory, spaced by `gap`, once the page has settled', async () => {
    Object.defineProperty(document, 'readyState', { value: 'complete', configurable: true });
    vi.useFakeTimers();

    const order: number[] = [];
    const factories = [
      async () => { order.push(1); },
      async () => { order.push(2); },
    ];

    preheatIdle(factories, { gap: 50 });

    // happy-dom has no requestIdleCallback, so the setTimeout(2500) fallback runs.
    await vi.advanceTimersByTimeAsync(2500);
    await vi.advanceTimersByTimeAsync(100);

    expect(order).toEqual([1, 2]);
    vi.useRealTimers();
  });

  it('aborts remaining factories on the first user interaction', async () => {
    Object.defineProperty(document, 'readyState', { value: 'complete', configurable: true });
    vi.useFakeTimers();

    const order: number[] = [];
    const factories = [
      async () => { order.push(1); },
      async () => { order.push(2); },
    ];

    preheatIdle(factories, { gap: 50 });
    await vi.advanceTimersByTimeAsync(2500);
    window.dispatchEvent(new Event('click'));
    await vi.advanceTimersByTimeAsync(1000); // past the gap - factory 2 would have run by now

    expect(order).toEqual([1]);
    vi.useRealTimers();
  });

  it('the returned cancel function aborts immediately', async () => {
    Object.defineProperty(document, 'readyState', { value: 'complete', configurable: true });
    vi.useFakeTimers();

    const order: number[] = [];
    const cancel = preheatIdle([async () => { order.push(1); }], { gap: 50 });
    cancel();
    await vi.advanceTimersByTimeAsync(3000);

    expect(order).toEqual([]);
    vi.useRealTimers();
  });

  // The router keeps the canceller for its life (armIdlePreheat). Closures of
  // one function share one V8 context, so a canceller next to the run held
  // the factories, and through them the table's records, after the run had
  // ended and after setRoutes() replaced the table (log 36.F63, router
  // reading F5; Vue 3.6.0-rc.20 releases its temporaries after use, #48).
  for (const keep of [false, true]) {
    it(keep ? 'control: factories the caller holds are not collected' : 'the kept canceller does not hold the factories once the run ended', async () => {
      const { setFlagsFromString } = await import('node:v8');
      const { runInNewContext } = await import('node:vm');
      setFlagsFromString('--expose-gc');
      const gc = runInNewContext('gc') as () => void;
      Object.defineProperty(document, 'readyState', { value: 'complete', configurable: true });
      vi.stubGlobal('requestIdleCallback', (cb: () => void) => setTimeout(cb, 0));
      let ran = 0;
      // Built in a sync helper, as the router does (a fresh array from
      // flagged.map that only preheatIdle holds): this async test's own frame
      // never holds the record or the factory.
      const arm = () => {
        const record = { name: 'shop.cart' };
        const factory = async () => { ran++; return record.name; };
        return { ref: new WeakRef(record), held: keep ? factory : null, cancel: preheatIdle([factory], { gap: 1 }) };
      };
      const { ref, held, cancel } = arm();
      for (let i = 0; i < 20 && (ran === 0 || ref.deref() !== undefined); i++) {
        await new Promise((r) => setTimeout(r, 5));
        gc();
      }
      vi.unstubAllGlobals();
      expect([ran, ref.deref() === undefined, typeof cancel, held === null]).toEqual([1, !keep, 'function', !keep]);
    });
  }
});

describe('installDomIntegration - click guard branches', () => {
  it('ignores an already-defaultPrevented click', () => {
    const anchor = document.createElement('a');
    anchor.href = '/admin/products';
    document.body.appendChild(anchor);
    const navigate = vi.fn();
    const teardown = installDomIntegration({ base: '/admin', canHandle: () => true, navigate });

    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    event.preventDefault();
    anchor.dispatchEvent(event);

    expect(navigate).not.toHaveBeenCalled();
    teardown();
  });

  it('ignores a non-left (right/middle) button click', () => {
    const anchor = document.createElement('a');
    anchor.href = '/admin/products';
    document.body.appendChild(anchor);
    const navigate = vi.fn();
    const teardown = installDomIntegration({ base: '/admin', canHandle: () => true, navigate });

    clickAnchor(anchor, { button: 2 });

    expect(navigate).not.toHaveBeenCalled();
    teardown();
  });

  it('ignores a click that resolves to no anchor', () => {
    const div = document.createElement('div');
    document.body.appendChild(div);
    const navigate = vi.fn();
    const teardown = installDomIntegration({ base: '/admin', canHandle: () => true, navigate });

    div.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));

    expect(navigate).not.toHaveBeenCalled();
    teardown();
  });

  it('ignores an in-origin link outside the base', () => {
    const anchor = document.createElement('a');
    anchor.href = '/other/page';
    document.body.appendChild(anchor);
    const navigate = vi.fn();
    const teardown = installDomIntegration({ base: '/admin', canHandle: () => true, navigate });

    const event = clickAnchor(anchor);

    expect(navigate).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
    teardown();
  });

  it('lets an in-page hash link on the same path use the browser default', () => {
    (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(
      'http://localhost:3000/admin/products',
    );
    const anchor = document.createElement('a');
    anchor.href = '/admin/products#section';
    document.body.appendChild(anchor);
    const navigate = vi.fn();
    const teardown = installDomIntegration({ base: '/admin', canHandle: () => true, navigate });

    const event = clickAnchor(anchor);

    expect(navigate).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
    teardown();
  });
});

describe('installDomIntegration - hover guard branches', () => {
  it('ignores a data-native anchor and an out-of-base anchor, and re-arms on rapid re-hover', () => {
    vi.useFakeTimers();
    const native = document.createElement('a');
    native.href = '/admin/products';
    native.setAttribute('data-native', '');
    const out = document.createElement('a');
    out.href = '/other/x';
    const inBase = document.createElement('a');
    inBase.href = '/admin/products';
    document.body.append(native, out, inBase);

    const preheat = vi.fn();
    const teardown = installDomIntegration({ base: '/admin', canHandle: () => true, navigate: vi.fn(), preheat });

    native.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); // data-native -> ignored
    out.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); // out-of-base -> not routable
    inBase.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); // arms timer
    inBase.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); // clears + re-arms
    vi.advanceTimersByTime(100);

    expect(preheat).toHaveBeenCalledTimes(1);
    expect(preheat).toHaveBeenCalledWith('/products');
    teardown();
    vi.useRealTimers();
  });
});

describe('preheatIdle - environment branches', () => {
  it('skips entirely on a 2g connection', () => {
    Object.defineProperty(navigator, 'connection', { value: { effectiveType: '2g' }, configurable: true });
    const factory = vi.fn(async () => {});
    preheatIdle([factory]);
    expect(factory).not.toHaveBeenCalled();
    delete (navigator as unknown as { connection?: unknown }).connection;
  });

  it('uses requestIdleCallback when available', async () => {
    Object.defineProperty(document, 'readyState', { value: 'complete', configurable: true });
    (window as unknown as { requestIdleCallback: (cb: () => void) => void }).requestIdleCallback = (cb) => cb();
    const order: number[] = [];

    preheatIdle([async () => { order.push(1); }], { gap: 0 });
    await new Promise((r) => setTimeout(r, 10));

    expect(order).toEqual([1]);
    delete (window as unknown as { requestIdleCallback?: unknown }).requestIdleCallback;
  });

  it('waits for the load event when the page is not yet complete', async () => {
    Object.defineProperty(document, 'readyState', { value: 'loading', configurable: true });
    (window as unknown as { requestIdleCallback: (cb: () => void) => void }).requestIdleCallback = (cb) => cb();
    const order: number[] = [];

    preheatIdle([async () => { order.push(1); }], { gap: 0 });
    expect(order).toEqual([]); // not started until load

    window.dispatchEvent(new Event('load'));
    await new Promise((r) => setTimeout(r, 10));

    expect(order).toEqual([1]);
    delete (window as unknown as { requestIdleCallback?: unknown }).requestIdleCallback;
    Object.defineProperty(document, 'readyState', { value: 'complete', configurable: true });
  });

  it('cancelled before load, the load listener comes off and nothing is scheduled', async () => {
    Object.defineProperty(document, 'readyState', { value: 'loading', configurable: true });
    const idle = vi.fn((cb: () => void) => cb());
    (window as unknown as { requestIdleCallback: (cb: () => void) => void }).requestIdleCallback = idle;
    const factory = vi.fn(async () => {});
    const cancel = preheatIdle([factory]);
    cancel();
    window.dispatchEvent(new Event('load'));
    await new Promise((r) => setTimeout(r, 10));

    expect(idle).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
    delete (window as unknown as { requestIdleCallback?: unknown }).requestIdleCallback;
    Object.defineProperty(document, 'readyState', { value: 'complete', configurable: true });
  });

  it('aborts between the factory and the gap wait when cancelled mid-run', async () => {
    Object.defineProperty(document, 'readyState', { value: 'complete', configurable: true });
    // Deferred so `cancel` is assigned before run() starts; otherwise factory 1 would call the initial no-op.
    (window as unknown as { requestIdleCallback: (cb: () => void) => void }).requestIdleCallback = (cb) => {
      setTimeout(cb, 0);
    };
    const order: number[] = [];
    let cancel: () => void = () => {};
    const factories = [
      async () => { order.push(1); cancel(); }, // abort mid-run
      async () => { order.push(2); },
    ];

    cancel = preheatIdle(factories, { gap: 0 });
    await new Promise((r) => setTimeout(r, 20));

    expect(order).toEqual([1]);
    delete (window as unknown as { requestIdleCallback?: unknown }).requestIdleCallback;
  });
});
