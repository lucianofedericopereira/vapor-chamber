/**
 * A test file written in Markdown: `*.test.md`, prose around its code. Its `js`
 * blocks are the code, in order, as one module; every other line, prose and
 * other fences alike, is blank in the module, so each code line keeps its
 * number and a failure points into the Markdown. The same rules as Crucible's
 * `.crucible.md` (its DESIGN.md D-208), for JavaScript.
 *
 * A `.crucible.md` is read the same way (Crucible's D-211): its `js` fences are
 * this frontend's and its `php` ones are Crucible's, so one document is one
 * module here and one test file (or several) there, neither seeing the other's
 * code. A `.crucible.md` with no `js` block is not a file for this runner at
 * all - {@see hasMarkdownCode}.
 */

/** The suffix that names a Markdown test file. */
export const MARKDOWN_SUFFIX = '.test.md';

/** The suffix that names a Crucible Markdown document, which may hold `js` too (D-211). */
export const CRUCIBLE_SUFFIX = '.crucible.md';

/** Whether a module id names a Markdown test file, its query aside. */
export const isMarkdownTest = (id) => {
  const file = id.split('?')[0];
  return file.endsWith(MARKDOWN_SUFFIX) || file.endsWith(CRUCIBLE_SUFFIX);
};

const CODE = new Map([
  ['js', 'js'],
  ['javascript', 'js'],
  ['mjs', 'js'],
  ['ts', 'ts'],
  ['typescript', 'ts'],
]);

/**
 * JSX fence words: not compiled. A document carrying one is refused by name rather than run as a
 * smaller suite, because a test that silently never ran reads green.
 */
const UNSUPPORTED = new Set(['tsx', 'jsx']);

/** The first JSX fence word a Markdown file carries, or null. */
export function unsupportedLanguage(markdown) {
  let fence = null;
  for (const raw of markdown.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (fence === null) {
      fence = opening(line);
      if (fence !== null && UNSUPPORTED.has(fence.word)) return fence.word;
      continue;
    }
    if (closes(line, fence)) fence = null;
  }
  return null;
}

/**
 * The transform a document's code needs: `ts` when a fence names TypeScript, else null for plain
 * JavaScript. A document may mix `js` fences with `ts`; the TypeScript transform reads both.
 */
export function markdownLanguage(markdown) {
  let fence = null;
  for (const raw of markdown.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (fence === null) {
      fence = opening(line);
      if (fence !== null && CODE.get(fence.word) === 'ts') return 'ts';
      continue;
    }
    if (closes(line, fence)) fence = null;
  }
  return null;
}

/**
 * Whether a Markdown file holds a code fence this runner would execute. A
 * `.crucible.md` that holds only `php` is Crucible's alone, and running it here
 * would be an empty suite, which Vitest reports as a failed file.
 */
export function hasMarkdownCode(markdown) {
  let fence = null;
  for (const raw of markdown.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (fence === null) {
      fence = opening(line);
      if (fence?.code === true) return true;
      continue;
    }
    if (closes(line, fence)) fence = null;
  }
  return false;
}

/**
 * A CommonMark fence opening: up to three spaces, then three or more backticks
 * or tildes, then the info string; a backtick fence's info string holds no
 * backtick. Its first word says whether the block is code.
 */
function opening(line) {
  const m = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return null;
  const char = m[2][0];
  if (char === '`' && m[3].includes('`')) return null;
  const word = m[3].trim().split(/\s+/)[0] ?? '';
  return { char, length: m[2].length, indent: m[1].length, word, code: CODE.has(word) };
}

/** A closing fence: up to three spaces, at least as many of the opening's character, nothing after but spaces. */
function closes(line, fence) {
  const indent = line.length - line.trimStart().length;
  if (indent > 3) return false;
  const rest = line.slice(indent);
  let run = 0;
  while (rest[run] === fence.char) run++;
  return run >= fence.length && rest.slice(run).trim() === '';
}

/** The module a Markdown test file compiles to: line N is line N of the Markdown when it is code, blank otherwise. */
export function compileMarkdown(markdown) {
  const out = [];
  let fence = null;
  for (const raw of markdown.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (fence === null) {
      out.push('');
      fence = opening(line);
      continue;
    }
    if (closes(line, fence)) {
      out.push('');
      fence = null;
      continue;
    }
    // As much of each line's indent removed as the opening fence had (CommonMark).
    const indent = Math.min(fence.indent, line.length - line.trimStart().length);
    out.push(fence.code ? line.slice(indent) : '');
  }
  return out.join('\n');
}
