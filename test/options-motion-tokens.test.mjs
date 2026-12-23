// test/options-motion-tokens.test.mjs — motion on the settings page
// (2026-12-24). The panel moved to the theme's motion tokens on 2026-10-17;
// options.css kept 29 literal durations in 16 transition declarations, faded
// its focus rings in over 150ms, and never honoured prefers-reduced-motion.
//
// No style engine in jsdom: the two stylesheets are pinned as text.
import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { stripComments, rules } from './helpers/stylesheet.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const css = read('../options.css');
const theme = read('../lib/theme.css');
const code = stripComments(css);

// `transition: a var(--t), b var(--t);` / `animation: x var(--dur-base) …;`
const TIMED = /(?:^|[;{}])\s*((?:transition|animation)(?:-duration|-delay)?)\s*:\s*([^;{}]+);/g;
const timedDeclarations = (src) => [...src.matchAll(TIMED)].map((m) => ({ prop: m[1], value: m[2].trim() }));
const LITERAL_TIME = /(^|[\s,(])\d*\.?\d+m?s\b/;
const tokensOf = (value) => [...value.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]);
// The reduced-motion blanket's `.001ms !important` is the one literal that
// must stay; it is pinned by its own test against sidepanel.css.
const authored = (src) => timedDeclarations(src).filter((d) => !/!important/.test(d.value));

// Every style rule at any depth — the inside of the page's @media blocks too.
const allRules = (fragment) => rules(fragment)
  .flatMap((r) => (r.prelude.startsWith('@') ? allRules(r.body) : [{ selectors: r.prelude.split(',').map((s) => s.trim()).filter(Boolean), body: r.body }]));

test('options.css: no transition or animation declaration carries a literal time', () => {
  const timed = authored(code);
  assert.ok(timed.length >= 16, `expected the page's motion declarations, found ${timed.length}`);
  const literal = timed.filter((d) => LITERAL_TIME.test(d.value));
  assert.deepEqual(literal.map((d) => `${d.prop}: ${d.value}`), [], 'durations belong to the theme tokens (lib/theme.css), not to this file');
});

test('options.css: every duration is a token lib/theme.css defines', () => {
  const defined = new Set([...theme.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
  for (const d of authored(code)) {
    const used = tokensOf(d.value);
    assert.ok(used.length > 0, `${d.prop}: ${d.value} — a duration-less transition would drop the move silently`);
    for (const t of used) assert.ok(defined.has(t), `${d.prop}: ${d.value} — ${t} is not defined in lib/theme.css`);
  }
});

// The 3px ring a focused field paints, and the rules that paint it.
const RING = 'box-shadow: 0 0 0 3px var(--accent-bg)';
const ringRules = () => allRules(code).filter((r) => r.selectors.some((s) => /:focus(-with)?\b/.test(s)) && r.body.includes(RING));
const SNAP = /transition-duration\s*:\s*var\(--dur-fast\)/;

test('every rule that paints the focus ring snaps it in with --dur-fast', () => {
  const ring = ringRules();
  assert.equal(ring.length, 6, 'the five field rules and .model-chips:focus-within — a new ring rule belongs on this list');
  const lazy = ring.filter((r) => !SNAP.test(r.body)).map((r) => r.selectors.join(', '));
  assert.deepEqual(lazy, [], 'focus rings must not fade in: tabbing never waits for a ring');
});

test('the ring still eases out on blur: each ring rule has a base rule transitioning box-shadow with --t', () => {
  // The transition in effect when the style changes is the one that plays:
  // the :focus rule's --dur-fast on the way in, the base rule's --t on the way out.
  const bases = allRules(code)
    .filter((r) => r.selectors.every((s) => !/:focus/.test(s)) && /transition\s*:[^;]*\bbox-shadow var\(--t\)/.test(r.body))
    .flatMap((r) => r.selectors);
  for (const r of ringRules()) {
    for (const s of r.selectors) {
      const base = s.replace(/:focus(?:-within)?\b/, '').trim();
      assert.ok(bases.some((b) => b === base || b.startsWith(base + '[')), `${s}: no base rule eases its ring out with box-shadow var(--t)`);
    }
  }
});

test('options.css carries the panel\'s reduced-motion blanket, declaration for declaration', () => {
  const blanket = (src) => {
    const m = src.match(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\*,\s*\*::before,\s*\*::after\s*\{([^}]*)\}/);
    return m ? m[1].split('\n').map((l) => l.trim()).filter(Boolean) : null;
  };
  const panel = blanket(stripComments(read('../sidepanel.css')));
  assert.ok(panel, 'sidepanel.css: the blanket this test mirrors has moved');
  assert.deepEqual(blanket(code), panel, 'reduced motion must zero every transition here as it does in the panel');
  // Nothing else may raise a motion declaration to !important: a more specific
  // selector would then out-rank the blanket's `*` and keep its move running.
  const loud = timedDeclarations(code).filter((d) => /!important/.test(d.value)).map((d) => `${d.prop}: ${d.value}`);
  assert.deepEqual(loud, ['animation-duration: .001ms !important', 'transition-duration: .001ms !important']);
});
