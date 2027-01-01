/**
 * Blanks out fenced blocks, inline code spans and HTML comments.
 *
 * This repository is documentation about writing Markdown skills, so an example
 * link inside a fence is content, not a link to resolve. Replacing with spaces
 * rather than deleting keeps every offset — and therefore every line number — intact.
 */
export function stripNonProse(source) {
  const blank = (match) => match.replace(/[^\n]/g, ' ');
  return source
    .replace(/^[ \t]*(`{3,}|~{3,})[\s\S]*?^[ \t]*\1[^\n]*$/gm, blank)
    .replace(/<!--[\s\S]*?-->/g, blank)
    .replace(/(`+)(?:(?!\1)[\s\S])*?\1/g, blank);
}

const MAX_PAREN_DEPTH = 32;
const INLINE_CLOSE = /(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)/y;

/**
 * Inline link destinations anchored on `](` rather than `[text](dest)`, so a
 * nested form like `[![thumb](a.png)](b.md)` yields both paths. Destinations
 * are either `<bracketed>` (may contain spaces, not newlines) or bare runs with
 * balanced parentheses up to `MAX_PAREN_DEPTH`; titles accept all three
 * CommonMark spellings.
 */
function inlineDestinations(source) {
  const destinations = [];
  let from = 0;
  let badAngleEnd = -1;
  let nextClose = source.indexOf(')');

  while (from < source.length) {
    const open = source.indexOf('](', from);
    if (open === -1) break;
    from = open + 2;

    let cursor = from;
    while (cursor < source.length && /\s/.test(source[cursor])) cursor++;

    if (nextClose !== -1 && nextClose < cursor) {
      nextClose = source.indexOf(')', cursor);
    }
    if (nextClose === -1) break;

    let target = null;
    if (source[cursor] === '<') {
      if (cursor < badAngleEnd) continue;
      let close = -1;
      let i = cursor + 1;
      for (; i < source.length; i++) {
        const ch = source[i];
        if (ch === '>') {
          close = i;
          break;
        }
        if (ch === '\n' || ch === '\r' || ch === '<') break;
      }
      if (close === -1) {
        badAngleEnd = i;
        continue;
      }
      target = source.slice(cursor + 1, close);
      cursor = close + 1;
    } else {
      const start = cursor;
      let depth = 0;
      let sawParen = false;
      let tooDeep = false;
      while (cursor < source.length) {
        const ch = source[cursor];
        if (ch === '(') {
          sawParen = true;
          depth++;
          if (depth > MAX_PAREN_DEPTH) {
            tooDeep = true;
            break;
          }
        } else if (ch === ')') {
          sawParen = true;
          if (depth === 0) break;
          depth--;
        } else if (/\s/.test(ch)) {
          break;
        }
        cursor++;
      }
      if (tooDeep || depth !== 0 || cursor === start) continue;
      target = source.slice(start, cursor);

      INLINE_CLOSE.lastIndex = cursor;
      if (INLINE_CLOSE.test(source)) {
        destinations.push(target);
      } else if (!sawParen) {
        from = cursor;
      }
      continue;
    }

    INLINE_CLOSE.lastIndex = cursor;
    if (INLINE_CLOSE.test(source)) destinations.push(target);
  }

  return destinations;
}

// `[^\]]` would also swallow a `[^1]:` footnote definition and treat the first
// word of the footnote text as a path, so reference ids may not start with `^`.
const REFERENCE_LINK = /^\s*\[(?!\^)[^\]]+\]:\s*(\S+)/gm;
// HTML is valid Markdown, and it is what an author reaches for when they need
// `width=` or `align=` on an image. Without this the file it points at looks
// unreachable.
const HTML_ATTRIBUTE =
  /<[a-zA-Z][^<>]*?\s(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i;

/**
 * Every local link destination in `source`, anchors stripped, in document order.
 * External schemes, protocol-relative URLs and bare `#anchor` links are dropped;
 * an absolute path is returned as-is so the caller can reject it with its own message.
 */
export function linkTargets(source) {
  const raw = [
    ...inlineDestinations(source),
    ...[...source.matchAll(REFERENCE_LINK)].map((m) => m[1]),
    ...[...source.matchAll(HTML_ATTRIBUTE)].map((m) => m[1] ?? m[2] ?? m[3]),
  ];
  return raw.filter((target) => target && !EXTERNAL.test(target));
}

/** The path part of a link destination, without its `#fragment`. */
function linkPath(target) {
  return target.split('#')[0];
}

/**
 * The paths a destination may denote, most literal first. Editors percent-encode
 * a space as `%20`, so `references/my%20file.md` and `references/my file.md` are
 * the same link; a filename containing a literal `%20` is the rarer case, so the
 * undecoded form is tried first and both are offered rather than either guessed.
 */
export function linkPathVariants(target) {
  const literal = linkPath(target);
  try {
    const decoded = decodeURIComponent(literal);
    if (decoded !== literal) return [literal, decoded];
  } catch {
    // A malformed escape is not an encoding; the literal form is all there is.
  }
  return [literal];
}
