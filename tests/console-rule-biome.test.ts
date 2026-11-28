/**
 * Console rule 1 as Biome configuration: in src, `console.warn` and `console.error` only in the reporter and the logger plugin.
 * Why: the rule moved from scripts/check-console-shape.mjs (which needs TypeScript 6's compiler API) to biome.json's `noConsole` override, and a guard that has never been watched to fail is a guard nobody has tested.
 * Shows: Biome fails a `console.warn` seeded into a module and into plugins-core.ts outside the `logger` function; it passes the real plugins-core.ts, a `console.warn` in src/report.ts, a `console.log` in a module, and a `console.warn` outside src.
 * See: biome.json, scripts/check-console-shape.mjs, log 36.F60.5
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const BIOME = resolve(process.cwd(), 'node_modules/.bin/biome');

/**
 * Biome's lint of `text` as the file at `path`, in a directory holding the repository's biome.json, so its
 * overrides apply as they do here. Counted from Biome's JSON report: in stdin mode Biome echoes the source
 * instead of reporting, so a count of the rule's name there would count a `biome-ignore` comment.
 */
function lint(path: string, text: string): { exit: number | null; noConsole: number } {
  const dir = mkdtempSync(join(tmpdir(), 'vc-biome-'));
  try {
    copyFileSync(resolve(process.cwd(), 'biome.json'), join(dir, 'biome.json'));
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
    const r = spawnSync(BIOME, ['lint', '--reporter=json', path], { cwd: dir, encoding: 'utf8' });
    const report = JSON.parse(r.stdout) as { diagnostics: { category: string }[] };
    return { exit: r.status, noConsole: report.diagnostics.filter((d) => d.category === 'lint/suspicious/noConsole').length };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const source = (file: string) => readFileSync(resolve(process.cwd(), file), 'utf8');

describe('noConsole in src (console rule 1)', () => {
  it('fails a console.warn seeded into a module', () => {
    const r = lint('src/buffer.ts', `${source('src/buffer.ts')}\nconsole.warn('stray');\n`);
    expect(r.noConsole).toBeGreaterThan(0);
    expect(r.exit).not.toBe(0);
  });

  it('fails a console.warn in plugins-core.ts outside the logger function', () => {
    const r = lint('src/plugins-core.ts', `${source('src/plugins-core.ts')}\nexport function stray(): void { console.warn('stray'); }\n`);
    expect(r.noConsole).toBeGreaterThan(0);
  });

  it("passes the real plugins-core.ts: the logger's console.error is marked by place", () => {
    expect(lint('src/plugins-core.ts', source('src/plugins-core.ts')).noConsole).toBe(0);
  });

  it('passes the reporter, console.log in a module, and a console.warn outside src', () => {
    expect(lint('src/report.ts', `${source('src/report.ts')}\nconsole.warn('reporter');\n`).noConsole).toBe(0);
    expect(lint('src/buffer.ts', `${source('src/buffer.ts')}\nconsole.log('fine');\n`).noConsole).toBe(0);
    expect(lint('scripts/x.mjs', "console.warn('a script prints');\n").noConsole).toBe(0);
  });
});
