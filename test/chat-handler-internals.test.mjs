// test/chat-handler-internals.test.mjs
// Coverage for chat-handler.js support logic that wasn't exercised by any
// existing test file: llms.txt fetch/cache/TTL, the CHOICE_REQUEST
// trailing-JSON parse/strip contract, and the SW_PING -> resetIdleTimer
// wiring in background.js's browsa-chat
// port handler (documented in AGENTS.md as a real bug class: without it,
// long tool calls with minutes of SSE silence hit the 5-minute idle
// timeout and get falsely cancelled).
//
// handleChat() itself needs a fuller chrome.storage.local mock than most
// files want to set up (see subchat.test.mjs's header comment for the same
// tradeoff) -- so fetchLlmsTxt is tested directly (exported for this reason)
// and the CHOICE_REQUEST pieces are tested by replicating the exact literal
// regex/logic from the source, same convention as
// test/page-extractor.test.mjs's zero-width-char test.
//
// 2026-09-23 (C2, behavior over source pins): the source-regex pins that
// guarded the three REBUILD passes (overflow rebuild / output-cap
// continuation / timestamp rewrite — assert.match(block/cont/rewrite/contFn/
// rwFn, …)) were retired: test/chat-rebuild-channels.test.mjs now drives the
// real handleChat end-to-end and pins those behaviors at the wire request
// shapes. Source-text pins remain only where the behavior is NOT observable
// at the wire (the CHOICE_REQUEST + rewrite-gate literal locksteps below, and
// the _stCont stream-state accumulator semantics — a STREAM_PEEK surface).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const CHAT_HANDLER_PATH = fileURLToPath(new URL('../lib/handlers/chat-handler.js', import.meta.url));

// --------------- llms.txt fetch/cache/TTL -----------------------------------

test('fetchLlmsTxt fetches and caches /llms.txt for the tab origin', async () => {
  const { fetchLlmsTxt, llmsTxtCache } = await import('../lib/handlers/chat-handler.js');
  llmsTxtCache.clear();
  let fetchCalls = 0;
  globalThis.fetch = async (url) => {
    fetchCalls++;
    assert.equal(url, 'https://example.com/llms.txt');
    return new Response('Be concise.');
  };
  const text = await fetchLlmsTxt('https://example.com/some/page?x=1');
  assert.equal(text, 'Be concise.');

  // Second call within the TTL window must hit the cache, not fetch again.
  const text2 = await fetchLlmsTxt('https://example.com/other/page');
  assert.equal(text2, 'Be concise.');
  assert.equal(fetchCalls, 1, 'second call within TTL must be served from cache');
});

test('fetchLlmsTxt caches null on a non-ok response (e.g. 404) without retrying within TTL', async () => {
  const { fetchLlmsTxt, llmsTxtCache } = await import('../lib/handlers/chat-handler.js');
  llmsTxtCache.clear();
  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls++; return { ok: false, status: 404, text: async () => '' }; };

  const text = await fetchLlmsTxt('https://noindex.example.com/');
  assert.equal(text, null);
  const text2 = await fetchLlmsTxt('https://noindex.example.com/other');
  assert.equal(text2, null);
  assert.equal(fetchCalls, 1, 'a cached 404 must not be retried within the TTL window');
});

test('fetchLlmsTxt caches null and does not throw when fetch rejects (network error/timeout)', async () => {
  const { fetchLlmsTxt, llmsTxtCache } = await import('../lib/handlers/chat-handler.js');
  llmsTxtCache.clear();
  globalThis.fetch = async () => { throw new Error('network down'); };

  const text = await fetchLlmsTxt('https://unreachable.example.com/');
  assert.equal(text, null, 'network errors must resolve to null, not throw');
});

test('fetchLlmsTxt caps content at 8000 characters', async () => {
  const { fetchLlmsTxt, llmsTxtCache } = await import('../lib/handlers/chat-handler.js');
  llmsTxtCache.clear();
  let cancelled = false;
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode('  ' + '字'.repeat(12000)));
      // Keep the stream open so a full-body read cannot pass this test.
    },
    cancel() { cancelled = true; },
  }));

  const text = await fetchLlmsTxt('https://bigfile.example.com/');
  assert.equal(text, '字'.repeat(8000));
  assert.ok(cancelled);
});

test('fetchLlmsTxt returns null for an unparsable tab URL without throwing', async () => {
  const { fetchLlmsTxt } = await import('../lib/handlers/chat-handler.js');
  globalThis.fetch = async () => { throw new Error('must not be called'); };
  const text = await fetchLlmsTxt('not-a-valid-url');
  assert.equal(text, null);
});

test('fetchLlmsTxt returns null immediately for an empty/falsy tabUrl (no network call)', async () => {
  const { fetchLlmsTxt } = await import('../lib/handlers/chat-handler.js');
  let called = false;
  globalThis.fetch = async () => { called = true; return { ok: true, text: async () => 'x' }; };
  const text = await fetchLlmsTxt('');
  assert.equal(text, null);
  assert.equal(called, false, 'must not call fetch for an empty tabUrl');
});

// --------------- CHOICE_REQUEST trailing-JSON parse/strip -------------------
// Mirrors the exact regex/flow from chat-handler.js's post-stream parse
// step (search CHOICE_REQUEST_HINT in AGENTS.md / background.js for the
// full contract): the agent may end its reply with a literal
// `CHOICE_REQUEST:{"question":"...","choices":[...]}` block, which must be
// parsed out, stripped from the text stored to history, and forwarded
// separately so the side panel can render clickable buttons.

function parseChoiceRequest(fullReply) {
  let choiceRequest = null;
  const choiceMatch = fullReply.match(/CHOICE_REQUEST:(\{[\s\S]*?\})\s*$/);
  if (choiceMatch) {
    try {
      choiceRequest = JSON.parse(choiceMatch[1]);
      fullReply = fullReply.slice(0, choiceMatch.index).trimEnd();
    } catch (_) { /* malformed JSON -- leave as-is */ }
  }
  return { fullReply, choiceRequest };
}

test('chat-handler.js source defines the CHOICE_REQUEST regex used by this test (stay in lockstep)', async () => {
  const src = await readFile(CHAT_HANDLER_PATH, 'utf8');
  assert.ok(src.includes('CHOICE_REQUEST:(\\{[\\s\\S]*?\\})\\s*$'),
    'production regex literal must match the one this test replicates -- if it changes, update parseChoiceRequest() above too');
});

test('parseChoiceRequest strips a well-formed trailing CHOICE_REQUEST and parses it', () => {
  const raw = 'Here is my answer.\n\nCHOICE_REQUEST:{"question":"Which one?","choices":["A","B"]}';
  const { fullReply, choiceRequest } = parseChoiceRequest(raw);
  assert.equal(fullReply, 'Here is my answer.');
  assert.deepEqual(choiceRequest, { question: 'Which one?', choices: ['A', 'B'] });
});

test('parseChoiceRequest leaves the reply untouched when there is no trailing CHOICE_REQUEST', () => {
  const raw = 'Just a normal reply, no choices needed.';
  const { fullReply, choiceRequest } = parseChoiceRequest(raw);
  assert.equal(fullReply, raw);
  assert.equal(choiceRequest, null);
});

test('parseChoiceRequest leaves the reply untouched when the trailing JSON is malformed', () => {
  const raw = 'My answer.\n\nCHOICE_REQUEST:{not valid json}';
  const { fullReply, choiceRequest } = parseChoiceRequest(raw);
  assert.equal(fullReply, raw, 'malformed JSON must leave the text as-is (not silently truncate the reply)');
  assert.equal(choiceRequest, null);
});

test('parseChoiceRequest only matches CHOICE_REQUEST at the very end of the reply, not mid-text', () => {
  // A CHOICE_REQUEST-looking string embedded mid-reply (e.g. the model
  // discussing the feature itself) must not be treated as a real request --
  // the regex is anchored with \s*$.
  const raw = 'CHOICE_REQUEST:{"a":1} is a feature I added earlier. The actual answer is 42.';
  const { fullReply, choiceRequest } = parseChoiceRequest(raw);
  assert.equal(fullReply, raw);
  assert.equal(choiceRequest, null);
});

// --------------- SW_PING -> resetIdleTimer wiring ----------------------------
// Regression coverage for the documented bug class: sidepanel sends
// SW_PING every 20s while a stream is in flight to keep the SW alive AND
// reset the 5-minute idle-abort timer. Without background.js's browsa-chat
// port handler explicitly wiring SW_PING to idleTimerResetters, the ping
// only keeps the SW process alive -- resetIdleTimer never fires, so a long
// tool call with minutes of SSE silence gets falsely cancelled.

const chromeMock = {
  runtime: {
    onMessage: { addListener: () => {} },
    onConnect: { addListener: (fn) => { chromeMock.runtime._onConnect = fn; } },
    onInstalled: { addListener: () => {} },
    sendMessage: () => {},
    connect: () => ({
      name: 'browsa-chat',
      postMessage: () => {},
      disconnect: () => {},
      onMessage: { addListener: () => {} },
      onDisconnect: { addListener: () => {} }
    }),
    getURL: (p) => p,
    lastError: undefined
  },
  tabs: {
    onActivated: { addListener: () => {} },
    onRemoved: { addListener: () => {} },
    query: async () => [{ id: 1, url: 'https://example.com', title: 'Test' }],
    get: async () => ({ id: 1, url: 'https://example.com', title: 'Test' }),
  },
  sidePanel: {
    setOptions: () => {},
    setPanelBehavior: async () => {},
  },
  webNavigation: {
    onHistoryStateUpdated: { addListener: () => {} },
    onCommitted: { addListener: () => {} },
    onBeforeNavigate: { addListener: () => {} },
  },
  scripting: {
    executeScript: async () => [{ result: { text: '# Mock page\n\nMock.', articleTitle: 'Mock', wasCapped: false, rawTextLength: 20 } }],
  },
  storage: {
    onChanged: { addListener: () => {} },
  },
  alarms: {
    create: () => {},
    onAlarm: { addListener: () => {} },
  },
  contextMenus: {
    create: () => {},
    onClicked: { addListener: () => {} },
  },
};

Object.defineProperty(globalThis, 'chrome', {
  value: chromeMock,
  writable: true,
  configurable: true,
});

await import('../background.js'); // registers the onConnect listener captured above
const { idleTimerResetters } = await import('../lib/state.js');

function makeFakePort(name) {
  const port = {
    name,
    _messageListener: null,
    onMessage: { addListener: (fn) => { port._messageListener = fn; } },
    onDisconnect: { addListener: () => {} },
    postMessage: () => {},
    disconnect: () => {},
  };
  return port;
}

test('SW_PING on a claimed browsa-chat port calls the tab\'s resetIdleTimer', async () => {
  idleTimerResetters.clear();
  assert.equal(typeof chromeMock.runtime._onConnect, 'function', 'background.js must have registered an onConnect listener');

  const port = makeFakePort('browsa-chat');
  chromeMock.runtime._onConnect(port);
  assert.ok(port._messageListener, 'browsa-chat connect handler must register an onMessage listener');

  // Claim the port for tab 55 (mirrors onSend()'s STREAM_HELLO handshake).
  port._messageListener({ type: 'STREAM_HELLO', tabId: 55 });

  let resetCalled = false;
  idleTimerResetters.set(55, () => { resetCalled = true; });

  port._messageListener({ type: 'SW_PING' });
  assert.equal(resetCalled, true, 'SW_PING must invoke the resetIdleTimer stored for the claimed tab');
});

test('SW_PING before STREAM_HELLO (no claimed tabId yet) is a safe no-op', async () => {
  idleTimerResetters.clear();
  const port = makeFakePort('browsa-chat');
  chromeMock.runtime._onConnect(port);

  // No STREAM_HELLO sent yet, so claimedTabId is still null.
  assert.doesNotThrow(() => port._messageListener({ type: 'SW_PING' }));
});

test('SW_PING for a tab with no registered resetIdleTimer is a safe no-op', async () => {
  idleTimerResetters.clear();
  const port = makeFakePort('browsa-chat');
  chromeMock.runtime._onConnect(port);
  port._messageListener({ type: 'STREAM_HELLO', tabId: 77 });

  assert.doesNotThrow(() => port._messageListener({ type: 'SW_PING' }));
});

// --------------- auto timestamp-rewrite (video notes) ----------------------
// When the user asks for video notes/summary but the model's first reply
// has no [mm:ss] timestamps, the background silently asks it ONCE to
// reformat with them (deltas swallowed; v2 delivered as the DONE chunk's
// `full`, which the side panel re-renders the bubble from). The gate must
// be conservative: a specific question on a video page ("作者是谁") must
// NOT trigger a rewrite, and a reply that already has [mm:ss] must not be
// rewritten. Replicated here in lockstep with chat-handler.js's source.

// 与 render.js 的 linkifyTimestamps 同步（2026-09-26）：lookbehind 排除贴名切片
// name[0:23]；秒位 [0-5]\d 排除秒位>59 的独立切片（[0:80]）——都不算「已有时间戳」，
// 否则编程类视频页的总结回复被误判而跳过补写。
const TS_PRESENT_RE = /(?<![A-Za-z0-9_$\]\)])\[(?:\d+:)?\d{1,2}:[0-5]\d\]/;
const NOTES_REQUEST_RE = /总结|笔记|纪要|要点|大纲|概要|梳理|summary|summarize|notes?|outline|takeaways?|key points/i;
function shouldRewriteTimestamps({ videoSrc, fullReply, userText }) {
  return !!videoSrc
    && !TS_PRESENT_RE.test(fullReply)
    && NOTES_REQUEST_RE.test(userText || '')
    && fullReply.length > 50;
}

test('chat-handler.js source defines the timestamp-rewrite gate (stay in lockstep)', async () => {
  const src = await readFile(CHAT_HANDLER_PATH, 'utf8');
  // _NOTES_REQUEST_RE has no backslashes - pin it exactly.
  assert.ok(src.includes('_NOTES_REQUEST_RE = /总结|笔记|纪要|要点|大纲|概要|梳理|summary|summarize|notes?|outline|takeaways?|key points/i'),
    '_NOTES_REQUEST_RE literal must match the replicated one');
  assert.ok(src.includes('_TS_PRESENT_RE = /'), 'defines _TS_PRESENT_RE as a regex');
  // Gate-condition components (backslash-free substrings of the source).
  assert.ok(src.includes('videoSrc && !_TS_PRESENT_RE.test(fullReply)'),
    'gate requires videoSrc AND absence of bracketed timestamps');
  assert.ok(src.includes('_NOTES_REQUEST_RE.test(msg.userText'),
    'gate requires the user message to look like a notes/summary request');
  assert.ok(src.includes('fullReply.length > 50'), 'gate requires a non-trivial reply');
});

test('shouldRewriteTimestamps: triggers on a notes request whose reply lacks timestamps', () => {
  assert.equal(shouldRewriteTimestamps({ videoSrc: { platform: 'youtube' }, fullReply: '# 概述\n'.repeat(12), userText: '总结一下这个视频' }), true);
  assert.equal(shouldRewriteTimestamps({ videoSrc: { platform: 'bilibili' }, fullReply: 'a'.repeat(80), userText: 'please summarize' }), true);
  assert.equal(shouldRewriteTimestamps({ videoSrc: { platform: 'bilibili' }, fullReply: 'a'.repeat(80), userText: '帮我做个笔记' }), true);
});

test('shouldRewriteTimestamps: skips when the reply already has bracketed [mm:ss]', () => {
  assert.equal(shouldRewriteTimestamps({ videoSrc: { platform: 'youtube' }, fullReply: '章节一 [12:34]\n内容'.repeat(12), userText: '总结' }), false);
  assert.equal(shouldRewriteTimestamps({ videoSrc: { platform: 'youtube' }, fullReply: 'see [1:23:45] here ' + 'x'.repeat(60), userText: 'summary' }), false);
});

test('shouldRewriteTimestamps: skips a specific question on a video page (no notes keyword)', () => {
  assert.equal(shouldRewriteTimestamps({ videoSrc: { platform: 'bilibili' }, fullReply: '作者是张三，视频讲的是基础知识。'.repeat(3), userText: '这个视频作者是谁？' }), false);
  assert.equal(shouldRewriteTimestamps({ videoSrc: { platform: 'bilibili' }, fullReply: 'a'.repeat(80), userText: '视频里提到的工具叫什么' }), false);
});

test('shouldRewriteTimestamps: skips when there is no videoSrc (non-video page)', () => {
  assert.equal(shouldRewriteTimestamps({ videoSrc: null, fullReply: 'a'.repeat(80), userText: '总结一下' }), false);
});

test('shouldRewriteTimestamps: skips a trivially short reply', () => {
  assert.equal(shouldRewriteTimestamps({ videoSrc: { platform: 'youtube' }, fullReply: '简短回答', userText: '总结' }), false);
});

test('shouldRewriteTimestamps: bare mm:ss without brackets does NOT count as present', () => {
  // linkifyTimestamps only matches bracketed [mm:ss]; a bare 1:23 wouldn't
  // be linkified, so the rewrite should still fire to fix it.
  assert.equal(shouldRewriteTimestamps({ videoSrc: { platform: 'youtube' }, fullReply: 'see 1:23 for the demo ' + 'x'.repeat(60), userText: '总结' }), true);
});

test('shouldRewriteTimestamps: slice notation name[0:23] does NOT count as present', () => {
  // 编程类视频页的总结回复常含切片区间（与 [mm:ss] 同形）——不能让它误判为
  // 「已有时间戳」而跳过补写；真实时间戳（空格/行首前缀）仍然算 present。
  assert.equal(shouldRewriteTimestamps({ videoSrc: { platform: 'youtube' }, fullReply: '取 msa_feat[0:23] 的行，再看 arr[26:49]。\n'.repeat(6) + 'x'.repeat(60), userText: '总结' }), true);
  // 秒位>59 的独立切片同理（真实时间戳秒位 ≤59）：
  assert.equal(shouldRewriteTimestamps({ videoSrc: { platform: 'youtube' }, fullReply: '行区间 [0:80] 到 [26:99] 如上。\n'.repeat(6) + 'x'.repeat(60), userText: '总结' }), true);
  assert.equal(shouldRewriteTimestamps({ videoSrc: { platform: 'youtube' }, fullReply: '章节一 [12:34]\n内容'.repeat(12), userText: '总结' }), false);
});

// --------------- buildRunsConversationHistory (Hermes /v1/runs) ------------
// /v1/runs 契约（2026-09-24 按服务器源码订正）：history content 一律字符串——
// 多模态 entry 扁平化为文本 + [image] 标记（服务端 str() 数组会把 base64 灌进
// 提示词，部件也到不了严格层）；partStyle:'responses' 保留 input_* 多模态部件。
// handleChat 本体需要更重的 chrome.storage mock，纯函数直测。

let _buildRunsConversationHistory;
async function buildRunsConversationHistory(history, opts) {
  if (!_buildRunsConversationHistory) {
    ({ buildRunsConversationHistory: _buildRunsConversationHistory } = await import('../lib/handlers/chat-handler.js'));
  }
  return _buildRunsConversationHistory(history, opts);
}

test('buildRunsConversationHistory: plain text turns pass through as strings', async () => {
  const out = await buildRunsConversationHistory([
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi there' },
    { role: 'user', content: 'another question' },
  ]);
  assert.deepEqual(out, [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi there' },
    { role: 'user', content: 'another question' },
  ]);
});

test('buildRunsConversationHistory: multimodal turn flattens to text + [image] markers (no base64 leak)', async () => {
  // The exact shape stored by ATTACH_PAGE/ATTACH_PDF_CONFIRM/screenshot: a text
  // block plus one or more {type:'image_url', image_url:{url}} blocks.
  const out = await buildRunsConversationHistory([
    {
      role: 'user',
      content: [
        { type: 'text', text: '[Page context]\nURL: https://example.com\n...\n## Figures\n1. Figure 1.1: ...' },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,FIG1' } },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,FIG2' } },
      ],
    },
    { role: 'assistant', content: 'What would you like to know?' },
    { role: 'user', content: 'Describe the figures' },
  ]);
  assert.equal(out.length, 3);
  // 文本按行拼接、每图降级 [image]；base64 绝不进历史（烧 token 且服务端会 repr）。
  assert.deepEqual(out[0], {
    role: 'user',
    content: '[Page context]\nURL: https://example.com\n...\n## Figures\n1. Figure 1.1: ...\n[image]\n[image]',
  });
  assert.ok(!JSON.stringify(out).includes('base64'), 'base64 must never leak into the runs history');
  assert.deepEqual(out[1], { role: 'assistant', content: 'What would you like to know?' });
  assert.deepEqual(out[2], { role: 'user', content: 'Describe the figures' });
});

test('buildRunsConversationHistory: image-only turn is kept (not dropped, not "[multimodal message]")', async () => {
  // Regression guard for the old text-only flatten, which turned an image-only
  // turn into the literal '[multimodal message]' placeholder. The turn must
  // survive as a '[image]' marker string, and must NOT be filtered out.
  const out = await buildRunsConversationHistory([
    { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,ONLY' } }] },
  ]);
  assert.equal(out.length, 1, 'image-only turn must not be dropped');
  assert.deepEqual(out[0], { role: 'user', content: '[image]' });
  assert.notEqual(out[0].content, '[multimodal message]');
});

test('buildRunsConversationHistory: accepts bare-string image_url shape; responses branch keeps parts', async () => {
  // /v1/responses 使用 {image_url:'data:...'} 裸串形——flatten 路径同样识别为图。
  const out = await buildRunsConversationHistory([
    { role: 'user', content: [
      { type: 'text', text: 'look' },
      { type: 'image_url', image_url: 'data:image/png;base64,BARE' },
    ] },
  ]);
  assert.deepEqual(out[0].content, 'look\n[image]');
  // /v1/responses 分支（partStyle:'responses'）保留多模态部件——该 API 的原生
  // 拼写就是 input_text/input_image，历史图片可达模型。
  const resp = await buildRunsConversationHistory([
    { role: 'user', content: [
      { type: 'text', text: 'look' },
      { type: 'image_url', image_url: 'data:image/png;base64,BARE' },
    ] },
  ], { partStyle: 'responses' });
  assert.deepEqual(resp[0].content, [
    { type: 'input_text', text: 'look' },
    { type: 'input_image', image_url: 'data:image/png;base64,BARE' },
  ]);
});

test('buildHermesTurn: image turn uses canonical text/image_url parts (agent pipeline strict enum)', async () => {
  // 2026-09-24 真机 422 回归钉：agent 管线严格层只认 text/image_url/file，
  // input_text/input_image 只是入口白名单的别名、/v1/runs 不过归一化。
  const { buildHermesTurn } = await import('../lib/handlers/chat-handler.js');
  const turn = buildHermesTurn({ userText: '解释下', images: ['data:image/png;base64,AAA'] }, []);
  assert.deepEqual(turn.input, [{
    role: 'user',
    content: [
      { type: 'text', text: '解释下' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
    ],
  }]);
});

test('buildRunsConversationHistory: drops empty turns but keeps image-only ones', async () => {
  const out = await buildRunsConversationHistory([
    { role: 'user', content: '' },                       // empty string -> drop
    { role: 'user', content: '   ' },                    // whitespace -> drop
    { role: 'assistant', content: 'real answer' },       // keep
    { role: 'user', content: [] },                       // empty array -> drop
    { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,X' } }] }, // image-only -> keep
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].role, 'assistant');
  assert.equal(out[1].content, '[image]');
});

test('buildRunsConversationHistory: filters to user/assistant roles only', async () => {
  const out = await buildRunsConversationHistory([
    { role: 'system', content: 'system prompt' },
    { role: 'user', content: 'hi' },
    { role: 'tool', content: 'tool result' },
    { role: 'assistant', content: 'hey' },
  ]);
  assert.deepEqual(out, [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hey' },
  ]);
});

test('buildRunsConversationHistory: null/undefined history -> []', async () => {
  assert.deepEqual(await buildRunsConversationHistory(null), []);
  assert.deepEqual(await buildRunsConversationHistory(undefined), []);
});

// --------------- buildHermesTurn (current-turn image routing) ---------------
// Verifies pasted images go directly into `input` as input_image parts (read
// natively by a vision-capable Hermes model), alongside the text -- NOT into a
// synthetic conversation_history turn. conversation_history is just the built
// prior history.

let _buildHermesTurn;
async function buildHermesTurn(msg, history) {
  if (!_buildHermesTurn) {
    ({ buildHermesTurn: _buildHermesTurn } = await import('../lib/handlers/chat-handler.js'));
  }
  return _buildHermesTurn(msg, history);
}

test('buildHermesTurn: no images -> input is the text, history is built normally', async () => {
  const out = await buildHermesTurn(
    { userText: 'hello', images: [] },
    [{ role: 'user', content: 'prior' }, { role: 'assistant', content: 'reply' }],
  );
  assert.equal(out.input, 'hello');
  assert.deepEqual(out.conversationHistory, [
    { role: 'user', content: 'prior' },
    { role: 'assistant', content: 'reply' },
  ]);
});

test('buildHermesTurn: pasted images go into input as canonical image_url parts, NOT into conversation_history', async () => {
  const out = await buildHermesTurn(
    { userText: 'what color is this?', images: ['data:image/png;base64,A', 'data:image/png;base64,B'] },
    [{ role: 'assistant', content: 'earlier reply' }],
  );
  // input is a structured user message: text + both images as canonical
  // image_url parts ({url} object form — the agent pipeline's strict enum),
  // order preserved. NOT a plain string.
  assert.deepEqual(out.input, [{
    role: 'user',
    content: [
      { type: 'text', text: 'what color is this?' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,A' } },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,B' } },
    ],
  }]);
  // conversation_history is just the built prior history -- NO synthetic
  // trailing image turn appended.
  assert.deepEqual(out.conversationHistory, [{ role: 'assistant', content: 'earlier reply' }]);
});

test('buildHermesTurn: empty userText with images -> text part is empty string, image still in input', async () => {
  const out = await buildHermesTurn({ userText: '', images: ['data:image/png;base64,X'] }, []);
  assert.deepEqual(out.input, [{
    role: 'user',
    content: [
      { type: 'text', text: '' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,X' } },
    ],
  }]);
  assert.deepEqual(out.conversationHistory, []);
});

test('buildHermesTurn: prior history images degrade to [image] markers, new pasted image rides input', async () => {
  // A prior page-context turn (text + image) is in history; the user now
  // pastes another image. /v1/runs 历史只吃字符串（2026-09-24 服务器源码实锤）：
  // prior 图降级 [image] 标记、不泄 base64；新贴的图走当前 input 的规范部件。
  const out = await buildHermesTurn(
    { userText: 'and this one?', images: ['data:image/png;base64,NEW'] },
    [{
      role: 'user',
      content: [
        { type: 'text', text: '[Page context]' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,PRIOR' } },
      ],
    }],
  );
  assert.deepEqual(out.input, [{
    role: 'user',
    content: [
      { type: 'text', text: 'and this one?' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,NEW' } },
    ],
  }]);
  assert.equal(out.conversationHistory.length, 1);
  assert.equal(out.conversationHistory[0].content, '[Page context]\n[image]');
  assert.ok(!JSON.stringify(out.conversationHistory).includes('base64'), 'base64 must not leak into history');
});

test('buildHermesTurn: null/undefined msg -> empty input, built history', async () => {
  const out = await buildHermesTurn(undefined, [{ role: 'user', content: 'hi' }]);
  assert.equal(out.input, '');
  assert.deepEqual(out.conversationHistory, [{ role: 'user', content: 'hi' }]);
});

// --------------- buildResponsesInput (OpenAI /v1/responses) ---------------

let _buildResponsesInput;
async function buildResponsesInput(msg, history) {
  if (!_buildResponsesInput) {
    ({ buildResponsesInput: _buildResponsesInput } = await import('../lib/handlers/chat-handler.js'));
  }
  return _buildResponsesInput(msg, history);
}

test('buildResponsesInput: prior history in input_text/input_image parts + current turn appended', async () => {
  const out = await buildResponsesInput(
    { userText: 'now', images: ['data:image/png;base64,CUR'] },
    [
      { role: 'user', content: 'prior text' },
      { role: 'assistant', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,PRIOR' } }] },
    ],
  );
  // Prior turns: plain text stays a string, image-only turn becomes input_image.
  assert.deepEqual(out[0], { role: 'user', content: 'prior text' });
  assert.equal(out[1].content[0].type, 'input_image');
  assert.equal(out[1].content[0].image_url, 'data:image/png;base64,PRIOR');
  // Current turn: text + pasted images in one user input.
  assert.equal(out[2].role, 'user');
  assert.equal(out[2].content[0].type, 'input_text');
  assert.equal(out[2].content[0].text, 'now');
  assert.equal(out[2].content[1].type, 'input_image');
  assert.equal(out[2].content[1].image_url, 'data:image/png;base64,CUR');
});

test('buildResponsesInput: no images -> current turn is a plain string', async () => {
  const out = await buildResponsesInput({ userText: 'hi' }, []);
  assert.deepEqual(out, [{ role: 'user', content: 'hi' }]);
});

// --------------- buildAnthropicMessages (Anthropic /v1/messages) -----------

let _buildAnthropicMessages;
async function buildAnthropicMessages(msg, history) {
  if (!_buildAnthropicMessages) {
    ({ buildAnthropicMessages: _buildAnthropicMessages } = await import('../lib/handlers/chat-handler.js'));
  }
  return _buildAnthropicMessages(msg, history);
}

test('buildAnthropicMessages: text turns pass through as strings; system-only content dropped', async () => {
  const out = await buildAnthropicMessages(
    { userText: 'hello', images: [] },
    [
      { role: 'system', content: 'not a real message for Anthropic' },
      { role: 'user', content: 'prior' },
      { role: 'assistant', content: 'reply' },
    ],
  );
  // System messages must NOT appear in the Anthropic messages array (system is
  // a top-level field, not a message).
  assert.equal(out.length, 3, 'system dropped, user + assistant + current user');
  assert.deepEqual(out[0], { role: 'user', content: 'prior' });
  assert.deepEqual(out[1], { role: 'assistant', content: 'reply' });
  assert.deepEqual(out[2], { role: 'user', content: 'hello' });
});

test('buildAnthropicMessages: data: URL images become base64 image blocks; non-data URLs skipped', async () => {
  const out = await buildAnthropicMessages(
    { userText: 'look', images: ['data:image/png;base64,QUJD', 'https://not-a-data-url.example/x.png'] },
    [],
  );
  const content = out[0].content;
  assert.equal(content[0].type, 'text');
  assert.equal(content[0].text, 'look');
  assert.deepEqual(content[1], {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: 'QUJD' },
  });
  assert.equal(content.length, 2, 'non-data-URL image must be skipped (Anthropic needs base64)');
});

test('buildAnthropicMessages: history image_url data URLs convert to base64 image blocks too', async () => {
  const out = await buildAnthropicMessages(
    { userText: 'q', images: [] },
    [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,WFla' } }, { type: 'text', text: 'note' }] }],
  );
  const content = out[0].content;
  assert.equal(content[0].type, 'image', 'parts keep the original array order (image came first)');
  assert.equal(content[0].source.media_type, 'image/jpeg');
  assert.equal(content[0].source.data, 'WFla');
  assert.equal(content[1].type, 'text');
  assert.equal(content[1].text, 'note');
});



// --------------- auto-continuation on output-cap truncation ------------------
// 2026-09-23 (C2): the continuation block's structural pins (gated on
// replyTruncated, silent second pass, merged-not-replaced, still-truncated
// re-derived, runs before the timestamp rewrite, per-kind rebuild via
// turn.continueWith, anti-repetition instruction) were retired — all covered
// end-to-end by test/chat-rebuild-channels.test.mjs's continuation cases.
// What stays here is the one thing NOT observable at the wire: the
// _stCont stream-state accumulator semantics (a STREAM_PEEK surface —
// mid-turn tab-switch recovery reads `acc`, which no request body exposes).

test('chat-handler: continuation reuses the silent-second-pass contract (acc reset+merged)', async () => {
  const src = await readFile(CHAT_HANDLER_PATH, 'utf8');
  const block = src.slice(src.indexOf('Auto-continuation on output-cap truncation'), src.indexOf('Auto timestamp rewrite (video notes)'));
  // 2026-10-24: both accumulator writes are identity-gated against turnState —
  // a superseded turn's continuation leg must never reset/clobber the NEWER
  // turn's accumulator (the same ownership class as onDelta's gate).
  // 2026-11-03: the gate was extracted into resetAccIfOwned() after four copies
  // of it had accumulated (retry / overflow rescue / continuation / rewrite);
  // a missed copy is what produced the 2026-10-24 regression, so the pin moved
  // to the helper definition plus the call sites.
  // Later the same day both silent legs collapsed into runSilentLeg(), which owns
  // the reset — so the pin now (a) requires the continuation block to go through
  // that helper and (b) keeps the strict identity gate inside it.
  assert.match(block, /await runSilentLeg\(/,
    'the continuation leg must use the shared silent-second-pass helper (no second hand-rolled doStream({silent}) copy)');
  const helper = src.slice(src.indexOf('const runSilentLeg'), src.indexOf('// ---- Auto-continuation'));
  const accGate = src.slice(src.indexOf('const resetAccIfOwned'), src.indexOf('const runSilentLeg'));
  assert.match(accGate, /if \(st === turnState\) st\.acc = ''/,
    'resetAccIfOwned must stay STRICTLY identity-gated (ownsStream is reap-tolerant and would resurrect a superseded turn)');
  assert.match(helper, /resetAccIfOwned\(\)/,
    'runSilentLeg must reset the accumulator before the silent pass (no v1+v2 double in PEEK)');
  assert.equal((src.match(/doStream\(\{ silent: true \}\)/g) || []).length, 1,
    'runSilentLeg is the ONLY silent-pass call site (a second copy is exactly what this contract exists to prevent)');
  assert.match(block, /streamState\.get\(tabId\) === turnState\) turnState\.acc = fullReply/,
    'acc holds the MERGED text after the continuation (tab-switch PEEK correctness), ownership re-checked at write time');
});

// --------------- buildTimestampRewriteHistory (rewrite pass trimming) -------

let _buildTimestampRewriteHistory;
async function buildTimestampRewriteHistory(history, videoSrc, userText, assistantReply) {
  if (!_buildTimestampRewriteHistory) {
    ({ buildTimestampRewriteHistory: _buildTimestampRewriteHistory } =
      await import('../lib/handlers/chat-handler.js'));
  }
  return _buildTimestampRewriteHistory(history, videoSrc, userText, assistantReply);
}

test('buildTimestampRewriteHistory: trims to video attach entry + user turn + v1 reply', async () => {
  const videoAttach = { role: 'user', content: '[Page context attached by browsa]\n[00:12] line\n[01:40] line', videoSrc: { tabId: 7, url: 'https://youtu.be/x' } };
  const older = { role: 'user', content: '[Page context attached by browsa]\nURL: https://a.com\n\nhuge old page text' };
  const history = [
    older,
    { role: 'assistant', content: 'old answer' },
    videoAttach,
    { role: 'assistant', content: 'v1 notes without timestamps' },
  ];
  const out = await buildTimestampRewriteHistory(history, videoAttach.videoSrc, '总结视频', 'v1 notes without timestamps');
  assert.deepEqual(out, [
    videoAttach,
    { role: 'user', content: '总结视频' },
    { role: 'assistant', content: 'v1 notes without timestamps' },
  ], 'rewrite pass must NOT resend the whole session — only the video transcript + this turn + v1');
});

test('buildTimestampRewriteHistory: falls back to full history when no videoSrc entry exists', async () => {
  const history = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }];
  const out = await buildTimestampRewriteHistory(history, null, 'q', 'a');
  assert.equal(out.length, 4);
  assert.deepEqual(out[0], history[0]);
  assert.deepEqual(out[3], { role: 'assistant', content: 'a' });
});

test('buildTimestampRewriteHistory: matches the video ATTACH entry by value, not object identity (2026-11-05)', async () => {
  // Real second-turn shape: history round-trips through storage, so the
  // scanned videoSrc (newest-first hit = the PREVIOUS assistant's stamp) is
  // a DIFFERENT object from the attach entry's. `===` matched the assistant
  // entry → the rewrite prompt carried the old reply instead of the
  // transcript, and the model could only invent timestamps.
  const attachSrc = { platform: 'youtube', url: 'https://www.youtube.com/watch?v=abc', tabId: 7 };
  const videoAttach = { role: 'user', content: '[transcript]\n[00:12] hello\n[01:40] world', videoSrc: attachSrc };
  const stampedAssistant = {
    role: 'assistant', content: 'v0 notes',
    videoSrc: { platform: 'youtube', url: 'https://www.youtube.com/watch?v=abc', tabId: 99 }, // same video, different object/tab
  };
  const history = [videoAttach, stampedAssistant];
  // chat-handler scans newest-first → hands us the ASSISTANT's stamp object.
  const scanned = stampedAssistant.videoSrc;
  const out = await buildTimestampRewriteHistory(history, scanned, '总结视频', 'v1 notes');
  assert.deepEqual(out, [
    videoAttach,
    { role: 'user', content: '总结视频' },
    { role: 'assistant', content: 'v1 notes' },
  ], 'the rewrite must carry the transcript (user attach entry), never the old assistant reply');
});

// 2026-09-23 (C2): the "every apiStyle rebuilt" source pins (cont/rewrite in
// chat-handler + contFn/rwFn per-kind branches in turn-request.js) were
// retired — the exact regression they guarded (continuation rebuilding ONLY
// chat messages, so responses/anthropic resent the original request) is now
// pinned at the wire by test/chat-rebuild-channels.test.mjs, per apiStyle.

// --------------- isContextOverflowError (overflow self-rescue) ---------------
// The matcher that arms handleChat's one-shot overflow rescue (stub oversized
// attachments, rebuild the request, retry once). Must recognize the real
// wordings of every provider class; must NOT match unrelated failures — a
// false positive costs a pointless extra request, a miss leaves the user in
// the dead-end retry loop (every turn re-sends the huge history).

test('isContextOverflowError: recognizes the real overflow wordings', async () => {
  const { isContextOverflowError } = await import('../lib/handlers/chat-handler.js');
  const yes = [
    // Hermes, 2026-09-16 real report
    "This conversation has grown too long for deepseek-flash to read, and Hermes couldn't shrink it enough automatically.",
    // OpenAI
    "This model's maximum context length is 16385 tokens. However, your messages resulted in 24500 tokens.",
    // Anthropic
    'prompt is too long: 357005 tokens > 200000 maximum',
    // generic gateway / HTTP-layer
    'context_length_exceeded', 'Request too large: 413',
    // Chinese gateway
    '输入过长，请缩短输入或更换模型', '对话上下文超过限制',
  ];
  for (const msg of yes) assert.equal(isContextOverflowError(msg), true, JSON.stringify(msg));
  const no = [
    'HTTP 500 Internal Server Error',
    '429 Too Many Requests — rate limit exceeded, retry later',
    'Model not found: deepseek-flash',
    'Connection reset by peer',
    '',
    undefined,
  ];
  for (const msg of no) assert.equal(isContextOverflowError(msg), false, JSON.stringify(msg));
});

// ─── 跨入口接力（2026-10-01）：hermes 成功路径的会话命名接线 ────────────────────
test('chat-handler.js wires the agent-session naming into the hermes success path (stay in lockstep)', async () => {
  const src = await readFile(CHAT_HANDLER_PATH, 'utf8');
  assert.ok(src.includes("import { titleAgentSessionOnce } from './agent-session-title.js'"),
    'chat-handler must import the title helper');
  assert.ok(src.includes('import { runsApiStream, patchHermesSession }'),
    'patchHermesSession rides the llm-client import');
  assert.ok(/kind === 'hermes' && turn\.hermesSessionId\) \|\| \(kind === 'bridge' && turn\.bridgeSessionId\) \|\| \(kind === 'squilla' && turn\.squillaSessionKey\)/.test(src),
    'the naming call must cover hermes AND bridge/codex AND squilla, gated on a session id');
  assert.ok(src.includes('renameBridgeSession'),
    'bridge naming must ride bridge-client renameBridgeSession (daemon /threads/:id/title)');
  assert.ok(src.includes('renameSquillaSession'),
    'squilla naming must ride squilla-client renameSquillaSession (v4 WS sessions.rename)');
  assert.ok(/kind === 'squilla'\s*\n?\s*\?\s*renameSquillaSession\(\{ baseUrl: provider\.baseUrl, apiKey: provider\.apiKey, sessionKey: sessionId, title \}\)/.test(src),
    'the squilla rename must pass the session key as sessionKey (the gateway-side key IS the session id)');
  assert.ok(src.includes('resolveBridgeApiKey(provider, endpoint)'),
    'bridge naming must authenticate with the PER-ENDPOINT key (never another bridge\'s token)');
  assert.ok(src.includes('userText: msg.userText'),
    'the title derives from the CURRENT turn user text (first text turn names the session)');
  assert.ok(src.includes('storage.getAgentSessionTitleStamp(name, turn.agentContextId)') && src.includes('storage.setAgentSessionTitleStamp(name, sid, turn.agentContextId)'),
    'stamping must use the originating conversation context (late writes are covered by chat-rebuild-channels)');
  assert.ok(src.includes('Promise.race'), 'the PATCH await must be raced with a cap so DONE is never hung on a slow endpoint');
});
