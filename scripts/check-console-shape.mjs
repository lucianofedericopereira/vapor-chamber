#!/usr/bin/env node
/**
 * check-console-shape - one reporter, and a value a developer would INSPECT is
 * an argument, not a substring.
 *
 * Two rules. The first lives in biome.json since 2026-11-27 (log 36.F60.5):
 * every warning and error in `src/` goes through
 * `_report(level, code, message, error?, context?)` (src/report.ts), so Biome's
 * `noConsole` fails a `console.warn` or `console.error` anywhere else, except
 * in report.ts itself and at the `logger` plugin's line, marked by place
 * (tests/console-rule-biome.test.ts watches it fail). It needs no types, so it
 * no longer needs TypeScript's compiler API.
 *
 * The second, checked here: the shape, at every `_report` code and message and every console
 * call left:
 *
 *     _report('warn', 'core:invalid:name', `... "${cmd.action}" ...`, error, { action })
 *
 * Identifying text - an action name, a storage key, a count, a limit, a code,
 * a pattern - is interpolated into the message, because that is what the
 * sentence is about. Anything with structure - a caught error, a DOM element,
 * a command, a result, an options bag, an array of schema issues - is passed as
 * a SEPARATE argument, where devtools renders it live and expandable. Put the
 * same value in the template and it flattens to "[object Object]", or to a
 * truncated form, and the one thing the reader needed is the thing that was
 * thrown away.
 *
 * WHY A CHECK, WHEN NOTHING IS BROKEN. Censused 2026-09-22 over every
 * `console.*` call in `src/`: every interpolated value was identifying text,
 * 35 sites already passed the inspectable value as a second argument, and
 * `JSON.stringify`, `String(...)` and `.toString()` appeared zero times inside a
 * console argument. The convention held at every site and was held by nothing
 * but memory - the position `src/dict.ts` was in before its sweep, and
 * `onSettled` before `tests/settled-sweep.test.ts`. The next site is what this
 * is for. (Totals are not quoted here on purpose: a run computes them, and the
 * OK line prints them.)
 *
 * TYPES, NOT AN ALPHABET. The obvious implementation is a list of names that
 * look inspectable (`el`, `cmd`, `plugin`, `result`, `opts`). A guard is worth
 * exactly its alphabet (check-ascii.mjs reported a clean sweep over 48 arrows
 * because its alphabet held one). So the rule inverts, the way check-ascii
 * inverted for `src/`: a value may be interpolated only if the TYPE CHECKER
 * says it is a string, number, boolean or bigint (or a union of those, which is
 * what a string enum and `typeof x` are). The checker is TypeScript 7's `tsc`,
 * asked through scripts/type-rules.mjs, which wraps each value where it stands in
 * a copy of src and reads the answer as an assignability (TypeScript 7 has no
 * stable checker API; log 36.F60.11). Everything else fails, including
 * `any` and `unknown` - not because they are certainly objects, but because
 * nothing shows they are not, and there is no such site in `src/` today to
 * grandfather. There is nothing here to enumerate and nothing to forget.
 *
 * THE `any` ESCAPE, stated because this codebase has a lot of `any` and the
 * first person to hit this will otherwise think the guard is broken. A value
 * that is genuinely a string but typed `any` fails here, and `String(...)` is
 * rejected by the same check - so the way out is a cast at the call site
 * (`${action as string}`), which is a claim someone made on purpose and can be
 * reviewed, rather than a flattening that hides whatever the value really was.
 * The failure message says so.
 *
 * NO ALLOWLIST FOR THE SHAPE. `validateNaming` builds one string and either
 * throws it or reports it: `_report('warn', 'core:invalid:name', msg, ...)`
 * passes because a bare identifier is neither a template nor a concatenation,
 * so there is nothing to examine. `--self-test` mutates it into the violating
 * shape, and seeds a stray `console.warn` both in a module and in
 * plugins-core.ts outside the logger, because an exemption that quietly matches
 * too much is indistinguishable from a working check.
 *
 * SCOPE, stated so it is not over-trusted. This reads the code and message of
 * each `_report` call and the arguments of each console call (any method),
 * nothing else. A message assembled into a local first, then logged
 * (`validateNaming`'s `msg` is the one such site), passes unexamined -
 * following an initializer would mean deciding which declaration a name refers
 * to, and being wrong about that is worse than a stated blind spot. It also
 * says nothing about whether the sentence is worth printing, or whether the
 * right value was chosen. `src/` only: that is what ships in `dist/`, and it is
 * where the census was taken.
 *
 * USAGE
 *   node scripts/check-console-shape.mjs              # the gate (in lint:check)
 *   node scripts/check-console-shape.mjs --self-test  # prove the gate can fail
 *
 * `--self-test` injects each violation this guard exists to catch into a REAL
 * module's text and confirms the scan fails on it. The mutated text goes only to
 * the scan's own copy of src, so nothing under `src/` is written and nothing can
 * be left behind by an interrupted run. tests/console-shape-rule.test.ts runs the
 * same mutations in the suite. A guard that has never been watched to fail is a
 * guard nobody has tested.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTypeRules } from './type-rules.mjs';

// `fileURLToPath`, not `.pathname`, which yields `/C:/...` on Windows.
const ROOT = fileURLToPath(new URL('..', import.meta.url));

/**
 * One pass over `src/`, with `overrides` (absolute path -> text) standing in for files as written: what
 * the self-test injects. An error in the checked copy that the rule did not raise is a failure too, never
 * a pass: a type error in src, or a wrapping that changed a type.
 */
export function scan(overrides = {}) {
  const r = runTypeRules({ root: ROOT, extra: overrides });
  const problems = [...r.text, ...r.foreign.map((e) => `the checked copy of src has an error no rule raised: ${e}`)];
  return { problems, sites: r.counts.sites, values: r.counts.values, operands: r.counts.operands, files: r.counts.files };
}

const GUIDANCE =
  '\nIdentifying text (an action name, a key, a count, a limit, a code) is interpolated;\n' +
  'a value with structure (an error, an element, a command, a result, an options bag)\n' +
  'is passed as its own argument:\n\n' +
  // Escaped `\${...}` in a template literal rather than a plain string: the
  // example has to show a real placeholder, and in a plain string biome's
  // noTemplateCurlyInString reads that as one written by mistake.
  `    _report('warn', 'core:invalid:name', \`... "\${cmd.action}" ...\`, undefined, { el })\n` +
  '  not\n' +
  `    _report('warn', 'core:invalid:name', \`... \${JSON.stringify(el)} ...\`)\n\n` +
  'The first is expandable in devtools; the second is "[object Object]".\n\n' +
  'A value typed `any` or `unknown` fails here too - nothing shows it is identifying\n' +
  'text. If you know it is, say so at the call site with a cast, which is a claim a\n' +
  `reviewer can see (\`\${action as string}\`). Reaching for String(...) instead only\n` +
  'hides what the value was, and this check rejects that as well.\n';

/**
 * The violations this guard exists to catch, each injected into a real module.
 *
 * Three are the shape rule itself, at the buffer-overflow report in src/buffer.ts
 * (the command object is in scope there, which is exactly the inspectable value
 * the convention is about). The fourth rewrites `validateNaming`'s report.
 * Mutating these proves the scan REACHES them, which a passing run alone never
 * shows. The first rule's seeds moved with it (tests/console-rule-biome.test.ts).
 */
// Every literal below is a TEMPLATE literal with escaped `\${`, for the reason
// GUIDANCE gives: this script has to quote source that contains real
// placeholders, and in a plain string biome reads each one as a mistake.
const BUFFER_WARNING =
  `_report('warn', 'buffer:exceeded:queue', \`more than \${limit} "\${cmd.action}" commands waited for their handler; dropped the oldest. Register its handler, or raise maxSize.\`);`;
const ACTION_SLOT = `\${cmd.action}`;
const mutate = (from, to) => ({ from, to });

const MUTATIONS = [
  {
    file: 'src/buffer.ts',
    what: 'an object interpolated into a template literal',
    expect: /interpolates `cmd` \(type Command/,
    ...mutate(BUFFER_WARNING, BUFFER_WARNING.replace(ACTION_SLOT, `\${cmd}`)),
  },
  {
    file: 'src/buffer.ts',
    what: 'JSON.stringify inside the message',
    expect: /calls JSON\.stringify\(\) on an argument/,
    ...mutate(BUFFER_WARNING, BUFFER_WARNING.replace(ACTION_SLOT, `\${JSON.stringify(cmd)}`)),
  },
  {
    file: 'src/buffer.ts',
    what: 'String() around the value',
    expect: /calls String\(\) on an argument/,
    ...mutate(BUFFER_WARNING, BUFFER_WARNING.replace(ACTION_SLOT, `\${String(cmd.target)}`)),
  },
  {
    file: 'src/command-bus.ts',
    what: "validateNaming's report, made to interpolate the pattern",
    expect: /interpolates `naming\.pattern` \(type RegExp\)/,
    ...mutate(
      "  if (mode === 'warn') _report('warn', 'core:invalid:name', msg, undefined, { action });",
      `  if (mode === 'warn') _report('warn', 'core:invalid:name', \`\${naming.pattern}\`, undefined, { action });`,
    ),
  },
];

/** The mutations, applied in memory: each `{ ...mutation, problems }`, or `moved` when its site is gone. */
export function injected() {
  return MUTATIONS.map((mutation) => {
    const target = join(ROOT, mutation.file);
    const original = readFileSync(target, 'utf8');
    if (!original.includes(mutation.from)) return { ...mutation, moved: true, problems: [] };
    return { ...mutation, moved: false, problems: scan({ [target]: original.replace(mutation.from, mutation.to) }).problems };
  });
}

function selfTest() {
  let failures = 0;
  const report = (ok, line) => {
    if (!ok) failures++;
    console.log(`${ok ? 'pass' : 'FAIL'}  ${line}`);
  };
  const before = scan();
  if (before.problems.length) {
    console.error('console-shape --self-test: the tree already fails the check, so an injected');
    console.error('failure would prove nothing. Fix these first:\n');
    for (const problem of before.problems) console.error(`  ${problem}`);
    process.exit(1);
  }
  report(true, `clean tree: 0 problems (${before.sites} sites, ${before.values} interpolated values)`);
  for (const m of injected()) {
    if (m.moved) report(false, `${m.file}: the site this injects into has moved - update MUTATIONS`);
    else report(m.problems.length > 0 && m.expect.test(m.problems.join('\n')), `${m.what} -> ${m.problems[0] ?? 'NOT CAUGHT'}`);
  }
  if (failures) {
    console.error(`\nconsole-shape --self-test: ${failures} assertion(s) failed - this guard cannot be trusted as it stands.`);
    process.exit(1);
  }
  console.log('\nconsole-shape --self-test: OK (every injected violation was caught; src was not written)');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes('--self-test')) {
    selfTest();
  } else {
    const { problems, sites, values, operands, files } = scan();
    if (problems.length) {
      console.error(`console-shape: ${problems.length} problem(s): a value in a message that belongs beside it.\n`);
      for (const problem of problems) console.error(`  ${problem}`);
      console.error(GUIDANCE);
      process.exit(1);
    }
    console.log(
      `console-shape: OK (${sites} _report and console sites in ${files} files, ` +
        `${values} interpolated values and ${operands} concatenated operands, all identifying text)`,
    );
  }
}
