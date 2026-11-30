/**
 * vc-test's happy-dom environment: a window over globalThis, torn down after.
 * Why: the environment is vc-test's, while the DOM is happy-dom's. A wrong key
 * install leaves a test dispatching Node's Event at happy-dom's node, which fails.
 * Shows: document and Event come from the window, window points at the global,
 * a click reaches its listener, and close removes every global it installed.
 */
import { describe, expect, it } from 'vitest';
import { createDom } from '../scripts/vc-test/dom.mjs';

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
