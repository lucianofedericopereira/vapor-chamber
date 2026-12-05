// What a DOM file's modules import as `/@vite/client`: the client transform of
// a stylesheet calls updateStyle, and of a module createHotContext. A test has
// no dev server, so the style goes into the document's head and the hot
// context does nothing, as Vitest's stub does.

export const injectQuery = (id) => id;

export function createHotContext() {
  return {
    data: {},
    accept: () => {},
    acceptExports: () => {},
    prune: () => {},
    dispose: () => {},
    decline: () => {},
    invalidate: () => {},
    on: () => {},
    off: () => {},
    send: () => {},
  };
}

export function updateStyle(id, css) {
  if (typeof document === 'undefined') return;
  const element = document.querySelector(`[data-vite-dev-id="${id}"]`);
  if (element) {
    element.textContent = css;
    return;
  }
  const style = document.createElement('style');
  style.setAttribute('type', 'text/css');
  style.setAttribute('data-vite-dev-id', id);
  style.textContent = css;
  document.head?.appendChild(style);
}

export function removeStyle(id) {
  if (typeof document === 'undefined') return;
  const sheet = document.querySelector(`[data-vite-dev-id="${id}"]`);
  if (sheet) document.head.removeChild(sheet);
}
