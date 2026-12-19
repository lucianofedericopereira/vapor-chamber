/**
 * Every entry point's types, as a TypeScript project on `moduleResolution: nodenext` (or node16) reads them from the built package.
 * Why: under nodenext a relative import in a `.d.ts` needs its `.js`; without it the import resolves to nothing, and with skipLibCheck (most projects) every export becomes `any` with no message. A bundler project sees nothing wrong, so only a nodenext consumer shows it (the vael-ui harvest, 25c443b's shape).
 * Shows: no export of any entry is `any` under nodenext, the same check under bundler (control), the check catching an `any` export (control), and no TS2834/TS2835 in dist with skipLibCheck off.
 * See: docs/typescript.md, tests/vitest-consumer.test.ts
 */
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { requireDist } from './require-dist';

const REPO = process.cwd();
requireDist(existsSync(resolve(REPO, 'dist', 'index.d.ts')));

// Every subpath the package exports types for, read from package.json, so a new entry is checked with no edit here.
const entries = Object.entries(JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).exports as Record<string, unknown>)
  .filter(([, v]) => typeof v === 'object' && v !== null && 'types' in v)
  .map(([k]) => (k === '.' ? 'vapor-chamber' : `vapor-chamber/${k.slice(2)}`));

// The keys of a module whose type is `any`; never when there is none.
const CHECK_HEAD = 'type AnyKeys<M> = { [K in keyof M]: 0 extends 1 & M[K] ? K : never }[keyof M];\n';
const checkOf = (specifiers: string[]) =>
  CHECK_HEAD +
  specifiers
    .map((s, i) => `import * as m${i} from '${s}';\nexport const c${i}: [AnyKeys<typeof m${i}>] extends [never] ? true : { anyIn: '${s}'; keys: AnyKeys<typeof m${i}> } = true;\n`)
    .join('');

let root = '';

beforeAll(() => {
  // In the OS temp dir, never under this repository, so nothing resolves through the workspace self-link.
  root = realpathSync(mkdtempSync(join(tmpdir(), 'vc-nodenext-')));
  writeFileSync(join(root, 'package.json'), '{"name":"vc-nodenext","private":true,"type":"module"}\n');
  const modules = join(root, 'node_modules');
  mkdirSync(join(modules, 'vapor-chamber'), { recursive: true });
  cpSync(join(REPO, 'package.json'), join(modules, 'vapor-chamber', 'package.json'));
  cpSync(join(REPO, 'dist'), join(modules, 'vapor-chamber', 'dist'), { recursive: true, filter: (src) => !src.endsWith('.map') });
  // The peers and their types (vue, @vue/*, vite, vitest, ...), linked: their real paths are inside node_modules.
  for (const name of readdirSync(join(REPO, 'node_modules'))) {
    if (name === 'vapor-chamber' || name.startsWith('.')) continue;
    symlinkSync(join(REPO, 'node_modules', name), join(modules, name));
  }
  writeFileSync(join(root, 'loose.d.mts'), 'export declare const typed: number;\nexport declare const loose: any;\n');
});

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function tsc(file: string, text: string, resolution: 'nodenext' | 'bundler', skipLibCheck = true): Promise<{ status: number; output: string }> {
  writeFileSync(join(root, file), text);
  const config = `tsconfig.${file}.json`;
  writeFileSync(
    join(root, config),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        target: 'es2022',
        module: resolution === 'nodenext' ? 'nodenext' : 'esnext',
        moduleResolution: resolution,
        skipLibCheck,
        types: ['node'],
      },
      files: [file],
    }),
  );
  return new Promise((done) => {
    execFile(process.execPath, [join(REPO, 'node_modules/typescript7/bin/tsc'), '-p', join(root, config)], { cwd: root, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      done({ status: typeof error?.code === 'number' ? error.code : 0, output: `${stdout}\n${stderr}` });
    });
  });
}

describe('types under moduleResolution nodenext', () => {
  it('reads at least the root, a nested and an index entry', () => {
    expect(entries).toEqual(expect.arrayContaining(['vapor-chamber', 'vapor-chamber/transitions/vapor', 'vapor-chamber/router']));
  });

  it('no export of any entry is any', async () => {
    const { status, output } = await tsc('nodenext.mts', checkOf(entries), 'nodenext');
    expect(output.trim()).toBe('');
    expect(status).toBe(0);
  }, 120_000);

  it('control: the same check under bundler', async () => {
    const { status, output } = await tsc('bundler.mts', checkOf(entries), 'bundler');
    expect(output.trim()).toBe('');
    expect(status).toBe(0);
  }, 120_000);

  it('control: the check names an export that is any', async () => {
    const { status, output } = await tsc('control.mts', checkOf(['./loose.mjs']), 'nodenext');
    expect(status).not.toBe(0);
    expect(output).toContain('"loose"');
    expect(output).not.toContain('"typed"');
  }, 120_000);

  it('dist has no relative import without its extension (skipLibCheck off)', async () => {
    const { output } = await tsc('libcheck.mts', checkOf(entries), 'nodenext', false);
    expect(output.match(/^.*error TS283[45].*$/gm) ?? []).toEqual([]);
  }, 120_000);
});
