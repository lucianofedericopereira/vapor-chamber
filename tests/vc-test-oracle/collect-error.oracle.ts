/**
 * A file that throws while it is collected: both runners must fail the file.
 */
import { it } from 'vitest';

it('never runs: the file fails before any test', () => {});

throw new Error('collect broke');
