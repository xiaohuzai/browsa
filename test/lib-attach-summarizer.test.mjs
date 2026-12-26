// test/lib-attach-summarizer.test.mjs — coverage for
// lib/handlers/attach-summarizer.js: chunk/summarize/merge very long
// page/video attachments before they enter history (ported from auditing
// BiliNote's chunk-summarize-merge pipeline). Uses the same in-memory
// chrome.storage.local mock pattern as test/storage.test.mjs, plus the
// buildSseStream fetch-mocking pattern from test/chat-stream-approval.test.mjs
// for exercising the real chatStream() calls end to end.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { makeStorageArea } from './helpers/chrome-mock.mjs';
import { sseChatContent } from './helpers/sse-fixtures.mjs';

const localArea = makeStorageArea();
const sessionArea = makeStorageArea();

Object.defineProperty(globalThis, 'chrome', {
  value: { storage: { local: localArea, session: sessionArea } },
  writable: true,
  configurable: true,
});

const storage = await import('../lib/storage.js');
const {
  capturePdfSummaries, shouldSummarize, splitIntoChunks, summarizeLongText, maybeSummarizeAttachment
} = await import('../lib/handlers/attach-summarizer.js');

function reset() { localArea._reset(); sessionArea._reset(); }


const sseFor = (text) => sseChatContent(text);

const PROVIDER = { baseUrl: 'http://localhost:9999', apiKey: '', model: 'test-model' };

test('summarizeLongText: prompt selection preserves all six templates and context precedence byte for byte', async () => {
  const expected = JSON.parse(await readFile(new URL('./fixtures/attachment-summary-prompts.json', import.meta.url), 'utf8'));
  const original = globalThis.fetch;
  const cases = [
    ['video', { mode: 'youtube' }],
    ['video', { mode: 'reader', ctx: { mode: 'bilibili', meta: { paper: true } } }],
    ['paper', { mode: 'youtube', ctx: { mode: 'reader', meta: { paper: true } } }],
    ['document', { mode: 'reader', ctx: { mode: 'reader', meta: { paper: false } } }],
    ['document', {}],
  ];
  try {
    for (const [kind, context] of cases) {
      const prompts = [];
      globalThis.fetch = async (_url, init) => {
        prompts.push(JSON.parse(init.body).messages[0].content);
        return { ok: true, status: 200, body: sseFor('summary'), text: async () => '' };
      };
      const text = Array.from({ length: 8 }, (_, i) => `line ${i}`).join('\n');
      await summarizeLongText({ ...context, text, provider: PROVIDER, chunkSizeChars: 20 });
      assert.ok(prompts.length > 1, 'a split attachment must run chunk and merge phases');
      assert.deepEqual(prompts.slice(0, -1), Array(prompts.length - 1).fill(expected.chunk[kind]));
      assert.equal(prompts.at(-1), expected.merge[kind]);
      prompts.length = 0;
      await summarizeLongText({ ...context, text: 'short', provider: PROVIDER });
      assert.deepEqual(prompts, [expected.chunk[kind]], 'single-chunk input must not invoke merge');
    }
  } finally {
    globalThis.fetch = original;
  }
});

// ─── shouldSummarize ─────────────────────────────────────────────────────────

test('shouldSummarize: below threshold is false, above is true', () => {
  assert.equal(shouldSummarize('a'.repeat(100), 200), false);
  assert.equal(shouldSummarize('a'.repeat(300), 200), true);
});

test('shouldSummarize: 0/undefined threshold falls back to the 100,000-char default', () => {
  assert.equal(shouldSummarize('a'.repeat(99_999), 0), false);
  assert.equal(shouldSummarize('a'.repeat(100_001), 0), true);
  assert.equal(shouldSummarize('a'.repeat(100_001), undefined), true);
});

test('shouldSummarize: the real overflow report (18-page arXiv PDF, 67.8K chars) stays BELOW the default on purpose', () => {
  // 2026-09-16: this exact attachment overflowed a 64K-class window via Hermes.
  // The fix chosen is NOT a lower summarize threshold (that would silently
  // condense big-window users' verbatim attachments) but chat-handler's
  // context-overflow self-rescue: the send fails once, the oversized attach is
  // stubbed, and the turn is retried. This test pins that the threshold keeps
  // staying out of the way.
  assert.equal(shouldSummarize('a'.repeat(67_801), 0), false);
});

test('shouldSummarize: empty/falsy text is always false', () => {
  assert.equal(shouldSummarize('', 10), false);
  assert.equal(shouldSummarize(null, 10), false);
});

// ─── splitIntoChunks ─────────────────────────────────────────────────────────

test('splitIntoChunks: empty text returns no chunks', () => {
  assert.deepEqual(splitIntoChunks(''), []);
});

test('splitIntoChunks: never splits a line in half — packs whole lines greedily', () => {
  const lines = ['[00:00] one', '[00:05] two', '[00:10] three'];
  const text = lines.join('\n');
  // Chunk size small enough to force a split, but every resulting chunk's
  // lines must still be complete, unmangled originals.
  const chunks = splitIntoChunks(text, 15);
  const rejoined = chunks.join('\n').split('\n');
  assert.deepEqual(rejoined, lines, 'every original line must appear intact across the chunk boundaries');
  assert.ok(chunks.length > 1, 'a small chunk size should force more than one chunk');
});

test('splitIntoChunks: a single line longer than the budget still terminates (own oversized chunk, no infinite loop)', () => {
  const hugeLine = 'x'.repeat(1000);
  const chunks = splitIntoChunks(hugeLine, 10);
  assert.deepEqual(chunks, [hugeLine]);
});

test('splitIntoChunks: exact multiples of the chunk size pack cleanly', () => {
  const text = 'aaaa\nbbbb\ncccc';
  const chunks = splitIntoChunks(text, 5); // "aaaa\n" = 5 chars exactly
  assert.ok(chunks.length >= 2);
  assert.equal(chunks.join('\n').split('\n').join('\n'), text);
});

// ─── summarizeLongText now uses splitIntoMarkdownChunks ──────────────────────
// summarizeLongText was updated to use the structure-aware splitIntoMarkdownChunks
// instead of the plain splitIntoChunks. The regression test below confirms that
// a markdown table is kept intact across the split (header row survives into
// the segment that contains data rows, avoiding orphaned headerless table rows).

test('summarizeLongText: markdown table is not split across chunk boundaries', async () => {
  // Build text where the table would land right at a chunk boundary with
  // dumb line-by-line greedy packing but must not be split.
  const pre = Array.from({ length: 8 }, (_, i) => `[00:0${i}] line ${i}`).join('\n'); // ~110 chars
  const table = '| Name | Value |\n|------|-------|\n| foo  | 123   |\n| bar  | 456   |';
  const text = pre + '\n' + table;

  // Capture every chatStream call's messages to inspect what was sent
  const sentSegments = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    sentSegments.push(body.messages.map((m) => m.content).join('\n'));
    const enc = new TextEncoder();
    const resp = `data: ${JSON.stringify({ choices: [{ delta: { content: 'summary' } }] })}\n\n`;
    return { ok: true, status: 200, body: new ReadableStream({ start(c) { c.enqueue(enc.encode(resp)); c.close(); } }), text: async () => '' };
  };

  const provider = { baseUrl: 'http://localhost:9999', apiKey: '', model: 'm', temperature: 0.5, maxTokens: 100 };
  await summarizeLongText({ text, mode: 'other', provider, chunkSizeChars: 60 });

  // If the table was split, some segment would contain table rows WITHOUT the
  // header row (i.e. a line starting with '| foo' but no prior '| Name' line).
  // We assert that every segment containing '| foo' also contains '| Name'.
  for (const seg of sentSegments) {
    if (seg.includes('| foo')) {
      assert.ok(seg.includes('| Name'), 'segment with data rows must also contain the table header row');
    }
  }
});

// ─── summarizeLongText ───────────────────────────────────────────────────────

test('summarizeLongText: makes one fetch call per chunk plus one merge call, returns the merge result', async () => {
  const chunkText = Array.from({ length: 20 }, (_, i) => `[00:${String(i).padStart(2, '0')}] line ${i}`).join('\n');
  let calls = 0;
  const requestBodies = [];
  globalThis.fetch = async (_url, init) => {
    calls++;
    requestBodies.push(JSON.parse(init.body));
    // Every call gets a distinguishable canned reply: chunk calls echo a
    // marker, the merge call (last) gets its own marker.
    const isMerge = requestBodies.length > 1 && requestBodies[requestBodies.length - 1].messages[0].content.includes('Merge them');
    return { ok: true, status: 200, body: sseFor(isMerge ? 'MERGED_RESULT' : 'chunk summary'), text: async () => '' };
  };

  const result = await summarizeLongText({ text: chunkText, mode: 'youtube', provider: PROVIDER, chunkSizeChars: 40 });
  assert.equal(result, 'MERGED_RESULT');
  assert.ok(calls > 2, 'expected multiple chunk calls plus a merge call');
  // Last call must be the merge call, given all preceding ones the chunk summaries.
  const lastBody = requestBodies[requestBodies.length - 1];
  assert.match(lastBody.messages[0].content, /Merge them/);
});

test('summarizeLongText: video mode system prompt requires preserving [mm:ss] markers; generic mode does not mention them', async () => {
  let videoPrompt = '';
  let genericPrompt = '';
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (!videoPrompt) videoPrompt = body.messages[0].content;
    return { ok: true, status: 200, body: sseFor('summary'), text: async () => '' };
  };
  await summarizeLongText({ text: 'short text, one chunk', mode: 'bilibili', provider: PROVIDER });
  assert.match(videoPrompt, /\[mm:ss\]/, 'video-mode prompt must mention preserving [mm:ss] markers');

  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (!genericPrompt) genericPrompt = body.messages[0].content;
    return { ok: true, status: 200, body: sseFor('summary'), text: async () => '' };
  };
  await summarizeLongText({ text: 'short text, one chunk', mode: 'reader', provider: PROVIDER });
  assert.doesNotMatch(genericPrompt, /\[mm:ss\]/, 'generic-mode prompt must not mention timestamp markers');
});

test('summarizeLongText: a single-chunk input (no newlines) summarizes directly with no merge call', async () => {
  let calls = 0;
  globalThis.fetch = async (_url, init) => {
    calls++;
    return { ok: true, status: 200, body: sseFor('one summary'), text: async () => '' };
  };
  const result = await summarizeLongText({ text: 'one long line with no breaks', mode: 'reader', provider: PROVIDER });
  assert.equal(result, 'one summary');
  assert.equal(calls, 1, 'a single chunk needs no separate merge call');
});

// ─── maybeSummarizeAttachment ────────────────────────────────────────────────

test('maybeSummarizeAttachment: replaces the matching history entry\'s content on success', async () => {
  reset();
  const attachId = 'attach-1';
  await storage.appendToHistory({ role: 'user', content: 'ORIGINAL LONG TEXT', attachId });
  globalThis.fetch = async () => ({ ok: true, status: 200, body: sseFor('condensed summary'), text: async () => '' });

  await maybeSummarizeAttachment({
    attachId,
    ctx: { text: 'a'.repeat(50_000), mode: 'reader', meta: { url: 'https://x.test', title: 'X' } },
    provider: PROVIDER
  });

  const history = await storage.getHistory();
  assert.equal(history.length, 1);
  assert.match(history[0].content, /condensed summary/);
  assert.match(history[0].content, /auto-condensed from 50,000 chars/);
  assert.equal(history[0].summarized, true);
});

test('maybeSummarizeAttachment: no-op when the attachId is no longer present (undone/deleted/truncated race)', async () => {
  reset();
  await storage.appendToHistory({ role: 'user', content: 'UNRELATED ENTRY', attachId: 'other-id' });
  let fetchCalled = false;
  globalThis.fetch = async () => { fetchCalled = true; return { ok: true, status: 200, body: sseFor('x'), text: async () => '' }; };

  await maybeSummarizeAttachment({
    attachId: 'gone-id',
    ctx: { text: 'a'.repeat(50_000), mode: 'reader', meta: { url: 'https://x.test', title: 'X' } },
    provider: PROVIDER
  });

  assert.ok(fetchCalled, 'the summarization pipeline still runs (the race is discovered only when writing back)');
  const history = await storage.getHistory();
  assert.equal(history.length, 1);
  assert.equal(history[0].content, 'UNRELATED ENTRY', 'the unrelated entry must be completely untouched');
});

test('maybeSummarizeAttachment: no-op (and no fetch at all) when no provider baseUrl is configured', async () => {
  reset();
  const attachId = 'attach-2';
  await storage.appendToHistory({ role: 'user', content: 'ORIGINAL', attachId });
  let fetchCalled = false;
  globalThis.fetch = async () => { fetchCalled = true; return { ok: true, status: 200, body: sseFor('x'), text: async () => '' }; };

  await maybeSummarizeAttachment({
    attachId,
    ctx: { text: 'a'.repeat(50_000), mode: 'reader', meta: { url: 'https://x.test', title: 'X' } },
    provider: { baseUrl: '' }
  });

  assert.equal(fetchCalled, false);
  const history = await storage.getHistory();
  assert.equal(history[0].content, 'ORIGINAL');
});

test('maybeSummarizeAttachment: leaves the original entry untouched when the LLM call fails', async () => {
  reset();
  const attachId = 'attach-3';
  await storage.appendToHistory({ role: 'user', content: 'ORIGINAL', attachId });
  globalThis.fetch = async () => { throw new Error('network down'); };

  await maybeSummarizeAttachment({
    attachId,
    ctx: { text: 'a'.repeat(50_000), mode: 'reader', meta: { url: 'https://x.test', title: 'X' } },
    provider: PROVIDER
  });

  const history = await storage.getHistory();
  assert.equal(history[0].content, 'ORIGINAL', 'original content must survive a failed summarization attempt');
  assert.equal(history[0].summarized, undefined);
});

test('maybeSummarizeAttachment: no-op when attachId or ctx.text is missing', async () => {
  reset();
  let fetchCalled = false;
  globalThis.fetch = async () => { fetchCalled = true; return { ok: true, status: 200, body: sseFor('x'), text: async () => '' }; };
  await maybeSummarizeAttachment({ attachId: null, ctx: { text: 'x' }, provider: PROVIDER });
  await maybeSummarizeAttachment({ attachId: 'id', ctx: { text: '' }, provider: PROVIDER });
  assert.equal(fetchCalled, false);
});

test('timed out chunk cancels sibling requests before fallback and skips the merge',async t=>{
  const real=globalThis.fetch;
  t.after(()=>{globalThis.fetch=real;});
  let started=0,stopped=0;
  globalThis.fetch=async(url,{signal})=>{
    if (++started===1) throw new DOMException('timeout','TimeoutError');
    return new Promise((_,reject)=>signal.addEventListener('abort',()=>{
      stopped++;
      reject(signal.reason);
    },{once:true}));
  };
  const text=Array.from({length:8},(_,i)=>'attachment line '+i).join('\n');
  await assert.rejects(summarizeLongText({text,mode:'pdf',provider:PROVIDER,chunkSizeChars:40}));
  assert.ok(started>1);
  assert.equal(stopped,started-1);
});

test('one in-flight PDF job per attachId, with no stale locks after completion',async t=>{
  reset();
  const real=globalThis.fetch;
  t.after(()=>{globalThis.fetch=real;});
  const opts={attachId:'same',ctx:{mode:'pdf',text:'body'},provider:PROVIDER};
  let calls=0;
  globalThis.fetch=async()=>{
    calls++;
    return {ok:true,status:200,body:sseFor('condensed'),text:async()=>''};
  };
  await Promise.all([maybeSummarizeAttachment(opts),maybeSummarizeAttachment(opts)]);
  assert.equal(calls,1);
  await maybeSummarizeAttachment(opts);
  assert.equal(calls,2);
});

test('PDF recovery guard uses strict byte and character limits, leaving explicit budgets alone',()=>{
  const pdf={mode:'pdf',recoveryCharsSaved:60000};
  const boundary='中'.repeat(43690)+'aa';
  assert.equal(new TextEncoder().encode(boundary).length,128*1024);
  assert.equal(shouldSummarize(boundary,0,pdf),false);
  const dense=boundary+'b';
  assert.equal(shouldSummarize(dense,0,pdf),true);
  assert.equal(shouldSummarize(dense,0,{...pdf,recoveryCharsSaved:100000-dense.length}),false);
  assert.equal(shouldSummarize(dense,0,{...pdf,mode:'office'}),false);
  assert.equal(shouldSummarize(dense,100000,pdf),false);
  assert.equal(shouldSummarize(dense,30000,pdf),true);
});

test('summary thresholds are exclusive, including an explicit one-character budget',()=>{
  assert.equal(shouldSummarize('ab',1),true);
  assert.equal(shouldSummarize('ab',2),false);
  assert.equal(shouldSummarize('a'.repeat(100000),0),false);
  assert.equal(shouldSummarize('中'.repeat(100000),0,{mode:'pdf',recoveryCharsSaved:1}),true);
});

test('refresh a raw snapshot when the PDF summary commits during the history read',async t=>{
  reset();
  const real=globalThis.fetch;
  t.after(()=>{globalThis.fetch=real;});
  globalThis.fetch=async()=>({ok:true,status:200,body:sseFor('short result'),text:async()=>''});
  const attachId='readrace';
  const entry={role:'user',content:'long original',attachId};
  await storage.appendToHistory(entry);
  const job=maybeSummarizeAttachment({attachId,ctx:{mode:'pdf',meta:{url:'',title:'test'},text:entry.content},provider:PROVIDER});
  const wait=capturePdfSummaries();
  const snapshot=[{...entry}];
  await job;
  await wait(snapshot,new AbortController().signal);
  assert.equal(snapshot[0].summarized,true);
  assert.match(snapshot[0].content,/short result/);
});

test('a late-starting summary serves two readers even if one chat cancels',async t=>{
  reset();
  const real=globalThis.fetch;
  const gate=Promise.withResolvers();
  t.after(()=>{gate.resolve();globalThis.fetch=real;});
  let calls=0;
  globalThis.fetch=async()=>{
    calls++;
    await gate.promise;
    return {ok:true,status:200,body:sseFor('shared result'),text:async()=>''};
  };
  const entry={role:'user',content:'raw text',attachId:'shared'};
  await storage.appendToHistory(entry);
  const wait=capturePdfSummaries();
  const job=maybeSummarizeAttachment({attachId:entry.attachId,ctx:{mode:'pdf',meta:{url:'',title:'test'},text:entry.content},provider:PROVIDER});
  const controller=new AbortController();
  const one=[{...entry}],two=[{...entry}];
  const cancelled=wait(one,controller.signal);
  const remaining=wait(two,new AbortController().signal);
  controller.abort();
  await assert.rejects(cancelled,{name:'AbortError'});
  gate.resolve();
  await Promise.all([job,remaining]);
  assert.equal(calls,1);
  assert.equal(one[0].content,'raw text');
  assert.match(two[0].content,/shared result/);
});
