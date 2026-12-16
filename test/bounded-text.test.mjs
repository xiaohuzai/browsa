import test from 'node:test';
import assert from 'node:assert/strict';
import { readTextPrefix } from '../lib/bounded-text.js';

test('bounded UTF-8 reads join split characters, cancel at budget and release the reader', async () => {
  const bytes = new TextEncoder().encode('中文abcd');
  let cancelled = false;
  const body = new ReadableStream({
    start(c) { c.enqueue(bytes.slice(0, 2)); c.enqueue(bytes.slice(2)); },
    cancel() { cancelled = true; },
  });
  assert.equal(await readTextPrefix({ body }, 7), '中文a');
  assert.ok(cancelled);
  assert.equal(body.locked, false);
});

test('a cut UTF-8 sequence is omitted; short responses retain whitespace and decode fully', async () => {
  assert.equal(await readTextPrefix(new Response('A中文'), 5), 'A中');
  assert.equal(await readTextPrefix(new Response(' 你好 '), 20), ' 你好 ');
  assert.equal(await readTextPrefix(new Response(null), 20), '');
});
