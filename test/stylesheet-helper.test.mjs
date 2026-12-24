// test/stylesheet-helper.test.mjs — test/helpers/stylesheet.mjs, the one way a
// test reads a stylesheet as text (jsdom has no style engine). Two CSS contract
// tests consume it; these cases pin what they can rely on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stripComments, rules, declarations, styleRules, rule } from './helpers/stylesheet.mjs';

const sheet = `
/* a comment with a { brace and a } one — must not count */
.card { opacity: 0; transform: translateY(var(--from)) scale(0.98); }
@media (prefers-reduced-motion: reduce) {
  .card { opacity: 1; }
  .card,
  .panel { transition: none; }
}
@keyframes enter { from { opacity: 0; } to { opacity: 1; } }
`;

test('stripComments: a comment becomes spaces, its line breaks stay', () => {
  const out = stripComments('a { x: 1; } /* one\ntwo */ b { y: 2; }');
  assert.equal(out, `a { x: 1; } ${' '.repeat(6)}\n${' '.repeat(6)} b { y: 2; }`);
});

test('rules: braces stay balanced — a nested at-rule is one rule whose body holds the inner ones', () => {
  const top = rules(sheet);
  assert.deepEqual(top.map((r) => r.prelude), ['.card', '@media (prefers-reduced-motion: reduce)', '@keyframes enter']);
  assert.deepEqual(rules(top[1].body).map((r) => r.prelude), ['.card', '.card,\n  .panel'], 'descend with rules(body)');
  assert.deepEqual(rules(top[2].body).map((f) => f.prelude), ['from', 'to']);
});

test('styleRules: at-rules are skipped, comma-separated selectors are split', () => {
  assert.deepEqual(styleRules(sheet).map((r) => r.selector), ['.card']);
  assert.deepEqual(styleRules(rules(sheet)[1].body).map((r) => r.selector), ['.card', '.card', '.panel'], 'one entry per selector, per rule');
});

test('declarations and rule: values keep their colons; a missing selector fails the test', () => {
  assert.equal(styleRules(sheet)[0].decls.get('transform'), 'translateY(var(--from)) scale(0.98)');
  assert.deepEqual([...declarations('a: 1; b: x:y').keys()], ['a', 'b']);
  assert.equal(rule(styleRules(sheet), '.card').get('opacity'), '0');
  assert.throws(() => rule(styleRules(sheet), '.missing'), /rule "\.missing" not found/);
});
