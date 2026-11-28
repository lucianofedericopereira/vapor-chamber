/**
 * Doc comments read as TypeScript reads them: which `/** ... *\/` blocks a declaration owns, how a block
 * splits into its comment and its tags, and what `getDocumentationComment` and `getJsDocTags` then print.
 *
 * A port, not a lookalike. The scanner (`scanJsDocToken`, `scanJSDocCommentTextToken`), the comment state
 * machine (`parseJSDocCommentWorker`, `parseTagComments`), the comment-range rule (`iterateCommentRanges`:
 * a comment on the line of the previous token is that token's, not the next node's) and the display rules
 * (`getCommentDisplayParts`, `buildLinkParts`) follow TypeScript 6.0.3's lib/typescript.js line for line,
 * because their quirks are the output: an `@` after a space in prose opens a tag, only the last block above
 * a declaration counts, and a `{@link X}` that resolves to nothing prints as `{@link X }`.
 *
 * The tags this repository's doc comments use are ported; a tag TypeScript parses with a type expression
 * or a structure of its own (`@type`, `@typedef`, `@template`, `@see`, ...) throws until it is ported.
 */

const fail = (where, what) => {
  throw new Error(`[generate-api-docs] ${where}: ${what} is not ported; extend scripts/api-docs/jsdoc.mjs`);
};

// Token kinds, by TypeScript's names.
const T = {
  EOF: 'EOF', NewLine: 'NewLine', Whitespace: 'Whitespace', At: '@', Asterisk: '*', OpenBrace: '{', CloseBrace: '}',
  OpenBracket: '[', CloseBracket: ']', OpenParen: '(', CloseParen: ')', LessThan: '<', GreaterThan: '>', Equals: '=',
  Comma: ',', Dot: '.', Backtick: '`', Hash: '#', Identifier: 'Identifier', Text: 'Text', Unknown: 'Unknown',
};

const isLineBreak = (ch) => ch === 10 || ch === 13 || ch === 0x2028 || ch === 0x2029;
const isWhiteSpaceSingleLine = (ch) =>
  ch === 32 || ch === 9 || ch === 11 || ch === 12 || ch === 160 || ch === 133 || ch === 5760 ||
  (ch >= 8192 && ch <= 8203) || ch === 8239 || ch === 8287 || ch === 12288 || ch === 65279;
const isWhiteSpaceLike = (ch) => isWhiteSpaceSingleLine(ch) || isLineBreak(ch);
const isIdentifierStart = (ch) =>
  (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 36 || ch === 95 || (ch > 127 && /\p{ID_Start}/u.test(String.fromCodePoint(ch)));
const isIdentifierPart = (ch) =>
  isIdentifierStart(ch) || (ch >= 48 && ch <= 57) || (ch > 127 && /[\p{ID_Continue}‌‍]/u.test(String.fromCodePoint(ch)));

/** TypeScript's scanner in its JSDoc modes, over `text` from `start` to `end`. */
function scanner(text, start, end) {
  const s = { pos: start, token: undefined, tokenStart: start, tokenValue: '', lineBreak: false };
  const cp = (p) => text.codePointAt(p);
  s.text = () => text.slice(s.tokenStart, s.pos);
  s.save = () => ({ ...s });
  s.restore = (saved) => Object.assign(s, { pos: saved.pos, token: saved.token, tokenStart: saved.tokenStart, tokenValue: saved.tokenValue, lineBreak: saved.lineBreak });
  s.scanJsDocToken = () => {
    s.tokenStart = s.pos;
    s.lineBreak = false;
    if (s.pos >= end) return (s.token = T.EOF);
    const ch = cp(s.pos);
    s.pos += ch > 0xffff ? 2 : 1;
    switch (ch) {
      case 9: case 11: case 12: case 32:
        while (s.pos < end && isWhiteSpaceSingleLine(text.charCodeAt(s.pos))) s.pos++;
        return (s.token = T.Whitespace);
      case 64: return (s.token = T.At);
      case 13:
      case 10:
        if (ch === 13 && text.charCodeAt(s.pos) === 10) s.pos++;
        s.lineBreak = true;
        return (s.token = T.NewLine);
      case 42: return (s.token = T.Asterisk);
      case 123: return (s.token = T.OpenBrace);
      case 125: return (s.token = T.CloseBrace);
      case 91: return (s.token = T.OpenBracket);
      case 93: return (s.token = T.CloseBracket);
      case 40: return (s.token = T.OpenParen);
      case 41: return (s.token = T.CloseParen);
      case 60: return (s.token = T.LessThan);
      case 62: return (s.token = T.GreaterThan);
      case 61: return (s.token = T.Equals);
      case 44: return (s.token = T.Comma);
      case 46: return (s.token = T.Dot);
      case 96: return (s.token = T.Backtick);
      case 35: return (s.token = T.Hash);
      case 92: fail('a doc comment', 'a backslash escape in a JSDoc token');
    }
    if (isIdentifierStart(ch)) {
      let c;
      while (s.pos < end && (isIdentifierPart((c = cp(s.pos))) || c === 45)) s.pos += c > 0xffff ? 2 : 1;
      s.tokenValue = text.slice(s.tokenStart, s.pos);
      return (s.token = T.Identifier);
    }
    return (s.token = T.Unknown);
  };
  s.scanJSDocCommentTextToken = (inBackticks) => {
    s.tokenStart = s.pos;
    s.lineBreak = false;
    if (s.pos >= end) return (s.token = T.EOF);
    for (let ch = text.charCodeAt(s.pos); s.pos < end && !isLineBreak(ch) && ch !== 96; ch = cp(++s.pos)) {
      if (!inBackticks) {
        if (ch === 123) break;
        if (ch === 64 && s.pos - 1 >= 0 && isWhiteSpaceSingleLine(text.charCodeAt(s.pos - 1)) && !(s.pos + 1 < end && isWhiteSpaceLike(text.charCodeAt(s.pos + 1)))) break;
      }
    }
    if (s.pos === s.tokenStart) return s.scanJsDocToken();
    s.tokenValue = text.slice(s.tokenStart, s.pos);
    return (s.token = T.Text);
  };
  /** The regular scanner's next token, for the one place the JSDoc parser uses it: a link's name. */
  s.scanRegular = () => {
    while (s.pos < end && isWhiteSpaceLike(text.charCodeAt(s.pos))) s.pos++;
    return s.scanJsDocToken();
  };
  return s;
}

/**
 * `parseJSDocCommentWorker` for the block at [start, end): `{ comment, tags }`, where a comment is undefined,
 * a string, or a list of parts (`{ kind: 'text', text }` and `{ kind: 'link', name, text }`).
 */
export function parseJSDoc(source, start, end, where) {
  const s = scanner(source, start + 3, end - 2);
  const token = () => s.token;
  const next = () => s.scanJsDocToken();
  const nextText = (inBackticks) => s.scanJSDocCommentTextToken(inBackticks);
  const lookAhead = (fn) => { const saved = s.save(); const r = fn(); s.restore(saved); return r; };
  const tryParse = (fn) => { const saved = s.save(); const r = fn(); if (!r) s.restore(saved); return r; };
  const optional = (t) => {
    if (token() !== t) return false;
    next();
    return true;
  };

  const isNextNonwhitespaceTokenEndOfFile = () => {
    while (true) {
      next();
      if (token() === T.EOF) return true;
      if (!(token() === T.Whitespace || token() === T.NewLine)) return false;
    }
  };
  const skipWhitespace = () => {
    if ((token() === T.Whitespace || token() === T.NewLine) && lookAhead(isNextNonwhitespaceTokenEndOfFile)) return;
    while (token() === T.Whitespace || token() === T.NewLine) next();
  };
  const skipWhitespaceOrAsterisk = () => {
    if ((token() === T.Whitespace || token() === T.NewLine) && lookAhead(isNextNonwhitespaceTokenEndOfFile)) return '';
    let precedingLineBreak = s.lineBreak;
    let seenLineBreak = false;
    let indentText = '';
    while ((precedingLineBreak && token() === T.Asterisk) || token() === T.Whitespace || token() === T.NewLine) {
      indentText += s.text();
      if (token() === T.NewLine) {
        precedingLineBreak = true;
        seenLineBreak = true;
        indentText = '';
      } else if (token() === T.Asterisk) {
        precedingLineBreak = false;
      }
      next();
    }
    return seenLineBreak ? indentText : '';
  };

  const isLinkTag = (kind) => kind === 'link' || kind === 'linkcode' || kind === 'linkplain';
  const parseLinkPrefix = () => {
    skipWhitespaceOrAsterisk();
    if (token() === T.OpenBrace && next() === T.At && next() === T.Identifier && isLinkTag(s.tokenValue)) return s.tokenValue;
    return undefined;
  };
  const parseLink = () => {
    const kind = tryParse(parseLinkPrefix);
    if (!kind) return undefined;
    next();
    skipWhitespace();
    // parseJSDocLinkName: identifiers joined by dots, read by the regular scanner (which skips whitespace).
    if (token() !== T.Identifier) fail(where, 'a {@link} without a name');
    let name = s.tokenValue;
    s.scanRegular();
    while (token() === T.Dot) {
      s.scanRegular();
      if (token() !== T.Identifier) fail(where, 'a {@link} name with a dot and no member');
      name += `.${s.tokenValue}`;
      s.scanRegular();
    }
    if (token() === T.Hash) fail(where, 'a {@link} to a #member');
    const linkText = [];
    while (token() !== T.CloseBrace && token() !== T.NewLine && token() !== T.EOF) {
      linkText.push(s.text());
      next();
    }
    if (linkText.length) fail(where, `a {@${kind}} with text after its name`);
    return { kind, name, text: '' };
  };

  const parseTagComments = (indentIn, initialMargin) => {
    let indent = indentIn;
    let comments = [];
    const parts = [];
    let state = 0; // BeginningOfLine
    let margin;
    const push = (text) => { if (!margin) margin = indent; comments.push(text); indent += text.length; };
    if (initialMargin !== undefined) {
      if (initialMargin !== '') push(initialMargin);
      state = 1; // SawAsterisk
    }
    let tok = token();
    loop: while (true) {
      switch (tok) {
        case T.NewLine:
          state = 0;
          comments.push(s.text());
          indent = 0;
          break;
        case T.At:
          s.pos = s.pos - 1; // resetTokenState(getTokenEnd() - 1): the main loop reads this `@` again
          break loop;
        case T.EOF:
          break loop;
        case T.Whitespace: {
          const ws = s.text();
          if (margin !== undefined && indent + ws.length > margin) {
            comments.push(ws.slice(margin - indent));
            state = 2;
          }
          indent += ws.length;
          break;
        }
        case T.OpenBrace: {
          state = 2;
          const link = parseLink();
          if (link) {
            parts.push({ kind: 'text', text: comments.join('') });
            parts.push(link);
            comments = [];
          } else {
            push(s.text());
          }
          break;
        }
        case T.Backtick:
          state = state === 3 ? 2 : 3;
          push(s.text());
          break;
        case T.Text:
          if (state !== 3) state = 2;
          push(s.tokenValue);
          break;
        case T.Asterisk:
          if (state === 0) {
            state = 1;
            indent += 1;
          } else {
            // a * that is not the line's margin is comment text
            if (state !== 3) state = 2;
            push(s.text());
          }
          break;
        default:
          if (state !== 3) state = 2;
          push(s.text());
          break;
      }
      tok = state === 2 || state === 3 ? nextText(state === 3) : next();
    }
    while (comments.length && (comments[0] === '\n' || comments[0] === '\r')) comments.shift();
    const trimmed = comments.join('').trimEnd();
    if (parts.length) {
      if (trimmed.length) parts.push({ kind: 'text', text: trimmed });
      return parts;
    }
    return trimmed.length ? trimmed : undefined;
  };
  const parseTrailingTagComments = (pos, end2, margin, indentText) => {
    const m = indentText ? margin : margin + (end2 - pos);
    return parseTagComments(m, indentText.slice(m));
  };

  const parseEntityName = () => {
    if (token() !== T.Identifier) fail(where, 'a @param without a name');
    let name = s.tokenValue;
    next();
    if (token() === T.OpenBracket) fail(where, 'a @param name with []');
    while (token() === T.Dot) {
      next();
      if (token() !== T.Identifier) fail(where, 'a @param name ending in a dot');
      name += `.${s.tokenValue}`;
      next();
      if (token() === T.OpenBracket) fail(where, 'a @param name with []');
    }
    return name;
  };
  const noTypeExpression = (tag) => {
    skipWhitespaceOrAsterisk();
    if (token() === T.OpenBrace && !lookAhead(parseLinkPrefix)) fail(where, `a {type} on @${tag}`);
  };

  const parseTag = (margin) => {
    const tagStart = s.tokenStart;
    next();
    if (token() !== T.Identifier) fail(where, 'an @ with no tag name after it');
    const tagName = s.tokenValue;
    next();
    const indentText = skipWhitespaceOrAsterisk();
    switch (tagName) {
      case 'arg': case 'argument': case 'param': {
        noTypeExpression(tagName);
        skipWhitespaceOrAsterisk();
        if (token() === T.OpenBracket) fail(where, 'a [bracketed] @param name');
        const backquoted = optional(T.Backtick);
        const name = parseEntityName();
        if (backquoted) { if (token() !== T.Backtick) fail(where, 'an unclosed `@param` name'); next(); }
        const indentText2 = skipWhitespaceOrAsterisk();
        if (!lookAhead(parseLinkPrefix)) noTypeExpression(tagName);
        const comment = parseTrailingTagComments(tagStart, s.tokenStart, margin, indentText2);
        return { name: tagName, kind: 'param', paramName: name, comment };
      }
      case 'return': case 'returns': {
        noTypeExpression(tagName);
        return { name: tagName, kind: 'returns', comment: parseTrailingTagComments(tagStart, s.tokenStart, margin, indentText) };
      }
      case 'class': case 'constructor': case 'public': case 'private': case 'protected': case 'readonly': case 'override': case 'deprecated':
        return { name: tagName, kind: 'simple', comment: parseTrailingTagComments(tagStart, s.tokenStart, margin, indentText) };
      case 'author': case 'implements': case 'augments': case 'extends': case 'this': case 'enum': case 'template': case 'type':
      case 'typedef': case 'callback': case 'overload': case 'satisfies': case 'see': case 'exception': case 'throws': case 'import':
        return fail(where, `the @${tagName} tag`);
      default:
        return { name: tagName, kind: 'unknown', comment: parseTrailingTagComments(tagStart, s.tokenStart, margin, indentText) };
    }
  };

  // doJSDocScan
  const tags = [];
  const parts = [];
  let comments = [];
  let linkSeen = false;
  let state = 1; // SawAsterisk
  let margin;
  let indent = start - (source.lastIndexOf('\n', start) + 1) + 4;
  const push = (text) => { if (!margin) margin = indent; comments.push(text); indent += text.length; };
  next();
  while (optional(T.Whitespace));
  if (optional(T.NewLine)) { state = 0; indent = 0; }
  loop: while (true) {
    switch (token()) {
      case T.At:
        while (comments.length) {
          const last = comments[comments.length - 1];
          const trimmed = last.trimEnd();
          if (trimmed === '') comments.pop();
          else { if (trimmed.length < last.length) comments[comments.length - 1] = trimmed; break; }
        }
        tags.push(parseTag(indent));
        state = 0;
        margin = undefined;
        break;
      case T.NewLine:
        comments.push(s.text());
        state = 0;
        indent = 0;
        break;
      case T.Asterisk:
        if (state === 1) { state = 2; push(s.text()); } else { state = 1; indent += 1; }
        break;
      case T.Whitespace: {
        const ws = s.text();
        if (margin !== undefined && indent + ws.length > margin) comments.push(ws.slice(margin - indent));
        indent += ws.length;
        break;
      }
      case T.EOF:
        break loop;
      case T.Text:
        state = 2;
        push(s.tokenValue);
        break;
      case T.OpenBrace: {
        state = 2;
        const link = parseLink();
        if (link) {
          if (!linkSeen) while (comments.length && (comments[0] === '\n' || comments[0] === '\r')) comments.shift();
          parts.push({ kind: 'text', text: comments.join('') });
          parts.push(link);
          comments = [];
          linkSeen = true;
          break;
        }
        push(s.text());
        break;
      }
      default:
        state = 2;
        push(s.text());
        break;
    }
    if (state === 2) nextText(false);
    else next();
  }
  const trimmed = comments.join('').trimEnd();
  if (parts.length && trimmed.length) parts.push({ kind: 'text', text: trimmed });
  return { comment: parts.length ? parts : trimmed.length ? trimmed : undefined, tags };
}

/** `getLeadingCommentRanges(text, pos)` limited to `[pos, end)`: the comment ranges a node starting at `end` owns. */
export function leadingComments(text, pos, end) {
  const ranges = [];
  let collecting = pos === 0;
  let p = pos;
  while (p < end) {
    const ch = text.charCodeAt(p);
    if (ch === 13 || ch === 10) {
      if (ch === 13 && text.charCodeAt(p + 1) === 10) p++;
      p++;
      collecting = true;
      continue;
    }
    if (ch === 9 || ch === 11 || ch === 12 || ch === 32) { p++; continue; }
    if (ch === 47 && (text.charCodeAt(p + 1) === 47 || text.charCodeAt(p + 1) === 42)) {
      const startPos = p;
      if (text.charCodeAt(p + 1) === 47) {
        p += 2;
        while (p < text.length && !isLineBreak(text.charCodeAt(p))) p++;
      } else {
        p += 2;
        while (p < text.length && !(text.charCodeAt(p) === 42 && text.charCodeAt(p + 1) === 47)) p++;
        p += 2;
      }
      if (collecting) ranges.push({ pos: startPos, end: p });
      continue;
    }
    if (ch > 127 && isWhiteSpaceLike(ch)) { p++; continue; }
    fail(`offset ${p}`, `a token inside what should be trivia (${JSON.stringify(text.slice(p, p + 20))})`);
  }
  return ranges;
}

const isJSDocLike = (text, r) => text.charCodeAt(r.pos + 1) === 42 && text.charCodeAt(r.pos + 2) === 42 && text.charCodeAt(r.pos + 3) !== 47;

/**
 * The parsed JSDoc blocks TypeScript attaches to the node spanning [nodeStart, ...) whose previous token
 * ended at `prevEnd`, in source order (`node.jsDoc`).
 */
export function jsDocBlocks(text, prevEnd, nodeStart, where) {
  return leadingComments(text, prevEnd, nodeStart)
    .filter((r) => isJSDocLike(text, r))
    .map((r) => parseJSDoc(text, r.pos, r.end, where));
}

/**
 * `getJSDocCommentsAndTags` for one declaration: the last block of each JSDoc-carrying node on the way up
 * (earlier blocks give only `@overload` tags, which throw above). `hosts` lists those nodes' blocks, nearest
 * first, as the caller found them.
 */
export function ownedBlocks(hosts) {
  const out = [];
  for (const blocks of hosts) if (blocks.length) out.push(blocks[blocks.length - 1]);
  return out;
}

/** Display parts of a comment (`getDisplayPartsFromComment`), with `resolves(name)` deciding a link's form. */
function displayParts(comment, resolves) {
  if (comment === undefined) return [];
  if (typeof comment === 'string') return [{ kind: 'text', text: comment }];
  const out = [];
  for (const part of comment) {
    if (part.kind === 'text') { out.push({ kind: 'text', text: part.text }); continue; }
    out.push({ kind: 'link', text: `{@${part.kind} ` });
    // buildLinkParts: a resolved name prints alone; an unresolved one with no text gets the separator space.
    if (resolves(part.name)) out.push({ kind: 'linkName', text: part.name });
    else out.push({ kind: 'linkText', text: `${part.name} ` });
    out.push({ kind: 'link', text: '}' });
  }
  return out;
}

const toText = (parts) => parts.map((p) => p.text).join('');
const sameParts = (a, b) => a.length === b.length && a.every((p, i) => p.kind === b[i].kind && p.text === b[i].text);

/** `symbol.getDocumentationComment` printed and trimmed, over each declaration's owned blocks. */
export function documentation(blocksPerDeclaration, resolves) {
  const parts = [];
  for (const blocks of blocksPerDeclaration) {
    for (const block of blocks) {
      if (block.comment === undefined) continue;
      const next = displayParts(block.comment, resolves);
      if (!parts.some((p) => sameParts(p, next))) parts.push(next);
    }
  }
  return parts.map(toText).join('\n').trim();
}

/** `symbol.getJsDocTags` as `{ name, text }`, the text printed and trimmed. */
export function tags(blocksPerDeclaration, resolves) {
  const out = [];
  for (const blocks of blocksPerDeclaration) {
    for (const block of blocks) {
      for (const tag of block.tags) {
        let text;
        if (tag.kind === 'param') {
          text = tag.comment !== undefined ? `${tag.paramName} ${toText(displayParts(tag.comment, resolves))}` : tag.paramName;
        } else {
          text = toText(displayParts(tag.comment, resolves));
        }
        out.push({ name: tag.name, text: text.trim() });
      }
    }
  }
  return out;
}
