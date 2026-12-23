// test/helpers/stylesheet.mjs — the one way a test reads a stylesheet as text
// (jsdom has no style engine, so CSS contracts are pinned on the source).
// The scan keeps braces balanced: a nested @media / @supports block comes back
// as one rule whose body holds the inner rules — descend with rules(body).
import assert from 'node:assert/strict';

/** Comments become spaces; their line breaks stay, so line-based pins hold. */
export const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));

/** Top-level rules of a fragment: [{ prelude, body }]. Comments never count. */
export function rules(text) {
  const src = stripComments(text);
  const out = [];
  let depth = 0, start = 0, open = -1;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '{') { if (depth === 0) open = i; depth++; }
    else if (c === '}') {
      depth--;
      if (depth === 0) { out.push({ prelude: src.slice(start, open).trim(), body: src.slice(open + 1, i) }); start = i + 1; }
    }
  }
  return out;
}

/**
 * A rule body's declarations as Map<property, value>. Splits on `;`: fine for
 * these sheets, none of which puts one inside a value.
 */
export function declarations(body) {
  const map = new Map();
  for (const part of body.split(';')) {
    const i = part.indexOf(':');
    if (i > 0) map.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  return map;
}

/** Style rules only (at-rules are skipped), one entry per comma-separated selector. */
export const styleRules = (text) => rules(text)
  .filter((r) => !r.prelude.startsWith('@'))
  .flatMap((r) => r.prelude.split(',').map((selector) => ({ selector: selector.trim(), decls: declarations(r.body) })));

/** The declarations of one exact selector; a missing selector fails the test. */
export function rule(list, selector) {
  const hit = list.find((r) => r.selector === selector);
  assert.ok(hit, `rule "${selector}" not found`);
  return hit.decls;
}
