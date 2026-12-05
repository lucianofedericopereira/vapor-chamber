/**
 * vc-test's happy-dom environment: a window over globalThis, torn down after.
 * Why: the environment is vc-test's, while the DOM is happy-dom's. A wrong key
 * install leaves a test dispatching Node's Event at happy-dom's node, which fails.
 * Shows: document and Event come from the window, window points at the global,
 * a click reaches its listener, and close removes every global it installed.
 */
import { describe, expect, it } from 'vitest';
import { createDom, createJsdom } from '../scripts/vc-test/dom.mjs';

describe('vc-test happy-dom environment', () => {
  it('installs a window whose document and Event dispatch, then removes it', async () => {
    const beforeDocument = globalThis.document;
    const beforeWindow = globalThis.window;
    const dom = await createDom();
    try {
      expect(globalThis.window).toBe(globalThis);
      expect(globalThis.self).toBe(globalThis);
      expect(location.href).toBe('http://localhost:3000/');
      const button = document.createElement('button');
      let clicks = 0;
      button.addEventListener('click', () => clicks++);
      button.click();
      expect(clicks).toBe(1);
      expect(button).toBeInstanceOf(HTMLElement);
      expect(new Event('click')).toBeInstanceOf(Event);
      expect(button.dispatchEvent(new Event('click'))).toBe(true);
      expect(clicks).toBe(2);
    } finally {
      await dom.close();
    }
    expect(globalThis.document).toBe(beforeDocument);
    expect(globalThis.window).toBe(beforeWindow);
  });

  it('honors environmentOptions.happyDOM.settings', async () => {
    const dom = await createDom({ url: 'https://example.test/page', settings: { disableJavaScriptEvaluation: true } });
    try {
      expect(location.href).toBe('https://example.test/page');
    } finally {
      await dom.close();
    }
  });
});

/*
 * The jsdom environment, for a file whose docblock names jsdom as its environment: the same install over globalThis,
 * with jsdom's window. A project picks jsdom where its parser follows the HTML spec and happy-dom's does not.
 */
describe('vc-test jsdom environment', () => {
  it('installs a jsdom window whose document and Event dispatch, then removes it', async () => {
    const beforeDocument = globalThis.document;
    const beforeWindow = globalThis.window;
    const dom = await createJsdom();
    try {
      expect(globalThis.window).toBe(globalThis);
      expect(document.defaultView).toBe(globalThis);
      expect(location.href).toBe('http://localhost:3000/');
      expect(navigator.userAgent).toContain('jsdom');
      document.body.innerHTML = '<table><tr><td>cell</td></tr></table>';
      // The parser follows the spec: a row outside a section gets its tbody.
      expect(document.querySelector('table > tbody > tr > td')?.textContent).toBe('cell');
      const button = document.createElement('button');
      let clicks = 0;
      button.addEventListener('click', () => clicks++);
      button.click();
      expect(button).toBeInstanceOf(HTMLElement);
      expect(button.dispatchEvent(new Event('click'))).toBe(true);
      expect(clicks).toBe(2);
    } finally {
      await dom.close();
    }
    expect(globalThis.document).toBe(beforeDocument);
    expect(globalThis.window).toBe(beforeWindow);
  });

  /*
   * jsdom's window is another realm with its own RegExp, Date and the rest. Installed over Node's, a regex Node
   * made stopped being `instanceof RegExp`, and Vite's alias matcher failed on every import a jsdom file made.
   */
  it('keeps the language built-ins Node made', async () => {
    const regex = /x/;
    const date = new Date(0);
    const dom = await createJsdom();
    try {
      expect(regex instanceof RegExp).toBe(true);
      expect(date instanceof Date).toBe(true);
      expect(new Error('e') instanceof Error).toBe(true);
    } finally {
      await dom.close();
    }
  });

  /*
   * jsdom keeps `addEventListener` and the window's other members on `Window.prototype`, not on the window, so the
   * window's own names alone left them out: `window.addEventListener` read undefined.
   */
  it('installs the members jsdom keeps on the window prototype', async () => {
    const dom = await createJsdom();
    try {
      expect(typeof window.addEventListener).toBe('function');
      let heard = 0;
      window.addEventListener('ping', () => heard++);
      window.dispatchEvent(new Event('ping'));
      expect(heard).toBe(1);
      expect(typeof getComputedStyle).toBe('function');
    } finally {
      await dom.close();
    }
  });

  it('honors environmentOptions.jsdom', async () => {
    const dom = await createJsdom({ url: 'https://example.test/page' });
    try {
      expect(location.href).toBe('https://example.test/page');
    } finally {
      await dom.close();
    }
  });
});
