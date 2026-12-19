// @vitest-environment happy-dom
/**
 * Every command binding's state leaves its literal with one hidden class, whatever element it is on.
 * Why: the click handler reads the binding's state on every press; a state that gained a field after its literal (a `role="button"` element's keyboard listeners, its added tabindex) is another map, and the reads that see both turn polymorphic. src/command-binding.ts states the rule for its other late slots.
 * Shows: a `<button>`, a `role="button"` div with and without its own tabindex, and an input share one map; the control tells a state with a late field apart.
 * See: docs/V8-RULES.md rule 1, log 36.F63 (the bindings reading)
 */
import { describe, expect, it } from 'vitest';
import { createCommandBus } from '../src/command-bus';
import { _stateMap, bindCommands } from '../src/command-binding';
import { sameMap } from './v8';

function stateOf(html: string): object {
  const root = document.createElement('div');
  root.innerHTML = html;
  bindCommands(root, { bus: createCommandBus({ onMissing: 'ignore' }) });
  return _stateMap.get(root.firstElementChild as Element) as object;
}

describe('DirectiveState hidden class', () => {
  it('a button, a role="button" div (with and without tabindex) and an input share one map', () => {
    const button = stateOf('<button data-vc-command="a">x</button>');
    const roleButton = stateOf('<div role="button" data-vc-command="a">x</div>');
    const focusable = stateOf('<div role="button" tabindex="0" data-vc-command="a">x</div>');
    const input = stateOf('<input data-vc-command="a">');
    expect([sameMap(button, roleButton), sameMap(button, focusable), sameMap(button, input)]).toEqual([true, true, true]);
  });

  it('control: a state with a field added after its literal is another map', () => {
    const button = stateOf('<button data-vc-command="a">x</button>');
    const late = stateOf('<button data-vc-command="a">x</button>') as Record<string, unknown>;
    late.lateField = 1;
    expect(sameMap(button, late)).toBe(false);
  });
});
