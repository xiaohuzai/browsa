import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('CI verifies panel styles and offscreen changes while skipping docs alone', async () => {
  const workflow = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const paths = new RegExp(workflow.match(/skip_paths: '([^']+)'/)[1]);
  for (const file of ['sidepanel.css', 'options.css', 'offscreen.js', 'offscreen.html']) {
    assert.ok(paths.test(file), file);
  }
  assert.equal(paths.test('docs/index.html'), false);
});
