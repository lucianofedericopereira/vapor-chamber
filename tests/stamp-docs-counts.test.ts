/**
 * stamp-docs: the test counts the docs state, rounded down (tests to the hundred, files to the ten).
 * Why: exact counts made every added test a stale marker and a separate restamp commit, four times in one day; a count in prose is a size, and the stamp check must stay unconditional.
 * Shows: 5016 tests in 494 files read "5000+" and "490+"; adding tests within a hundred leaves the marker as it was, and crossing one moves it; the Vapor project is rounded to the ten in the all-projects form.
 * See: scripts/stamp-docs.mjs countValues, log 36.F60.13
 */
import { describe, expect, it } from 'vitest';
import { countValues } from '../scripts/stamp-docs.mjs';

describe('stamp-docs: test counts', () => {
  it('rounds tests down to the hundred and files down to the ten', () => {
    expect(countValues({ passed: 5016, files: 494 }, null)).toEqual({ tests: '5000+', testFiles: '490+' });
    expect(countValues({ passed: 5000, files: 490 }, null)).toEqual({ tests: '5000+', testFiles: '490+' });
    expect(countValues({ passed: 4999, files: 489 }, null)).toEqual({ tests: '4900+', testFiles: '480+' });
  });

  it('leaves the marker alone for tests added within a hundred, and moves it across one', () => {
    // The day this was written: 4985, 4998, 5008, 5011, 5016 passing tests, one restamp commit each.
    const said = (passed: number) => countValues({ passed, files: 490 }, null).tests;
    expect([4985, 4998].map(said)).toEqual(['4900+', '4900+']);
    expect([5008, 5011, 5016].map(said)).toEqual(['5000+', '5000+', '5000+']);
  });

  it('states both projects, the Vapor one to the ten', () => {
    expect(countValues({ passed: 5016, files: 494 }, { passed: 56, files: 17 })).toEqual({
      tests: '5000+',
      testFiles: '490+',
      testsAll: '5000+ + 50+',
      testFilesAll: '510+',
    });
  });
});
