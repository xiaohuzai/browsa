// test/lib-sidepanel-streaming.test.mjs — a real execution test of
// sidepanel.js itself (not one of its extracted lib/sidepanel/*.js modules).
//
// sidepanel.js has ZERO exports — it calls init() unconditionally at module
// load and only exposes behavior through DOM events (button clicks, keydown,
// chrome.runtime ports). That's also its only "API" for testing: load the
// real sidepanel.html markup into jsdom, mock the chrome.* surface it needs,
// import the real module, then drive it exactly like a browser would.
//
// This specifically targets what no other test covers: the await/.destroy()
// wiring added across Phase 6 (reveal-pacer) and Phase 9 (KaTeX worker
// offload) inside onSend()'s CHUNK/DONE port listener, since renderStream()
// (and therefore renderSafe()) became async. If a future edit drops an
// `await` there, addCodeCopyButtons()/renderMermaid() would run against a
// bubble whose innerHTML hasn't been updated to the final render yet — this
// test would catch that by including a code block in the final text and
// asserting the copy button (added by addCodeCopyButtons, which only finds
// something to act on once the real <pre> exists) is actually there.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { readFile } from 'node:fs/promises';
import { makeSidepanelChromeMock, makeStorageArea, wireSendMessage } from './helpers/chrome-mock.mjs';

// The preflight reads storage for the send-time history mirror and the
// DONE-time reconcile; model a real CHAT/DONE writing the user/assistant
// pair so hidx accounting matches the background's storage, not an empty {}.
const localStore = makeStorageArea({ history: [] }, { clone: true });
const liveHistory = [];

const html = await readFile(new URL('../sidepanel.html', import.meta.url), 'utf8');
const dom = new JSDOM(html, { url: 'http://localhost/sidepanel.html', runScripts: undefined });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, writable: true, configurable: true });
globalThis.Node = dom.window.Node;
globalThis.NodeFilter = dom.window.NodeFilter;
globalThis.XMLSerializer = dom.window.XMLSerializer;
globalThis.DOMParser = dom.window.DOMParser;
globalThis.location = dom.window.location;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

// ─── chrome.* mock ───────────────────────────────────────────────────────────
let lastChatPort = null;
let sendMessageHandler = async (msg) => ({ ok: true });

globalThis.chrome = makeSidepanelChromeMock({
  sendMessage: wireSendMessage((msg) => sendMessageHandler(msg)),
  onConnect: (name, port) => { if (name === 'browsa-chat') lastChatPort = port; },
});
globalThis.chrome.storage.local = {
  ...globalThis.chrome.storage.local,
  get: async (key) => {
    if (key === 'history') return { history: [...liveHistory] };
    return localStore.get(key);
  },
  set: async (obj) => {
    await localStore.set(obj);
    if (obj && Object.prototype.hasOwnProperty.call(obj, 'history')) {
      liveHistory.length = 0;
      liveHistory.push(...obj.history);
    }
  },
  remove: (keys) => localStore.remove(keys),
};

// GET_CONFIG / STREAM_PEEK / CHAT default responses — individual tests
// override sendMessageHandler for the behavior they need.
sendMessageHandler = async (msg) => {
  if (msg.type === 'GET_CONFIG') return { data: {} };
  if (msg.type === 'STREAM_PEEK') return { inFlight: false };
  if (msg.type === 'PREPARE_CHAT') return { ok: true, data: {} };
  if (msg.type === 'STREAM_ABORT') {
    // A salvaged cancel stores the streamed partial as an interrupted
    // assistant entry (chat-handler's AbortError catch); an explicit drop
    // stores nothing.
    if (msg.salvage !== false && lastChatPort?.__salvageText) {
      liveHistory.push({ role: 'assistant', content: lastChatPort.__salvageText, interrupted: true });
      lastChatPort.__salvageText = '';
    }
    return { ok: true, data: { aborted: true, durableDiscarded: msg.salvage === false } };
  }
  if (msg.type === 'CHAT') {
    liveHistory.push({ role: 'user', content: msg.userText });
    const turnPort = lastChatPort;
    // Track the streamed text so a salvaged cancel knows the partial.
    turnPort.__salvageText = '';
    const baseEmit = turnPort.emit.bind(turnPort);
    turnPort.emit = (m) => {
      if (m.type === 'CHUNK' && typeof m.delta === 'string') turnPort.__salvageText += m.delta;
      if (m.type === 'DONE' && typeof m.full === 'string') {
        liveHistory.push({ role: 'assistant', content: m.full });
        turnPort.__salvageText = '';
      }
      baseEmit(m);
    };
    return { ok: true };
  }
  return { ok: true };
};

await import('../sidepanel.js');
// sidepanel.js's init() runs fire-and-forget (not awaited by the module
// itself) — give its promise chain (chrome.tabs.query -> GET_CONFIG ->
// renderHistory -> STREAM_PEEK -> ...) time to settle before driving any UI.
await new Promise((r) => setTimeout(r, 100));

const inputEl = document.getElementById('input');
const sendBtn = document.getElementById('send');
const messagesEl = document.getElementById('messages');

test('sidepanel.js: init() completed without throwing (input is usable)', () => {
  assert.ok(inputEl, 'the composer textarea must exist');
  assert.equal(inputEl.disabled, false);
});

test('onSend(): CHUNK deltas render progressively, and DONE only runs addCodeCopyButtons/renderMermaid AFTER the final render has actually landed', async () => {
  inputEl.value = 'hello';
  sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  // Let onSend() run up through its STREAM_HELLO/ACK handshake and attach
  // the real chunk listener.
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(lastChatPort, 'onSend() must open a browsa-chat port');
  assert.ok(lastChatPort.sent.some((m) => m.type === 'STREAM_HELLO'));

  const assistantEl = messagesEl.querySelector('.msg.assistant:last-of-type');
  assert.ok(assistantEl, 'a placeholder assistant bubble must be appended immediately');

  lastChatPort.emit({ type: 'CHUNK', delta: 'partial' });
  // Deltas are paced (markstream-core) — no assertion on intermediate state
  // needed here, just enough time for it not to interfere with what follows.
  await new Promise((r) => setTimeout(r, 30));

  // Final text includes a fenced code block — addCodeCopyButtons() only
  // finds something to act on once the real <pre><code> exists in the DOM,
  // which only happens after the awaited renderSafe() call resolves. If a
  // future edit drops that `await`, this assertion is what would catch it:
  // addCodeCopyButtons() would run one tick too early, against whatever
  // (possibly still-placeholder) content was in the bubble at that moment.
  const finalText = 'Done.\n\n```js\nconst x = 1;\n```\n';
  lastChatPort.emit({ type: 'DONE', full: finalText });
  // The listener callback is async (awaits renderStream -> renderSafe) —
  // give it a tick to fully resolve before asserting on its result.
  await new Promise((r) => setTimeout(r, 50));

  assert.ok(assistantEl.classList.contains('done'), 'bubble must be marked done once DONE is fully processed');
  assert.match(assistantEl.innerHTML, /<pre[ >]/, 'the final markdown must have been rendered into real HTML');
  assert.ok(assistantEl.querySelector('.code-copy-btn'),
    'addCodeCopyButtons() must have run AFTER the final render — proves the await was not skipped');
});

test('onSend(): a RETRY message destroys the abandoned pacer before building a fresh renderer', async () => {
  inputEl.value = 'hello again';
  sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(lastChatPort);

  lastChatPort.emit({ type: 'CHUNK', delta: 'first attempt text' });
  await new Promise((r) => setTimeout(r, 30));

  // RETRY must not throw (this is exactly where render.js's makeStreamRenderer's
  // .destroy() gets invoked on the previous attempt's renderer — Phase 6).
  assert.doesNotThrow(() => lastChatPort.emit({ type: 'RETRY', attempt: 2, maxAttempts: 3 }));
  await new Promise((r) => setTimeout(r, 30));

  lastChatPort.emit({ type: 'DONE', full: 'second attempt final text' });
  await new Promise((r) => setTimeout(r, 50));

  const assistantEl = messagesEl.querySelector('.msg.assistant:last-of-type');
  assert.match(assistantEl.textContent, /second attempt final text/);
  assert.doesNotMatch(assistantEl.textContent, /first attempt text/, 'RETRY must have cleared the failed attempt\'s content');
});

test('clicking Stop mid-stream marks the abandoned bubble .done so its blinking cursor stops', async () => {
  // Regression test: cancelStream() used to disconnect the port without
  // ever touching the in-progress bubble. The background's ERROR/ABORTED
  // message (which normally finalizes a bubble via renderStream(..., true))
  // never arrives once the port is gone client-side, so nothing else was
  // ever going to add .done — the cancelled bubble's ::after blinking
  // cursor kept animating forever, even after a brand new message was sent.
  inputEl.value = 'first message, will be cancelled';
  sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(lastChatPort, 'onSend() must open a browsa-chat port');

  lastChatPort.emit({ type: 'CHUNK', delta: 'partial before cancel' });
  await new Promise((r) => setTimeout(r, 30));

  const cancelledEl = messagesEl.querySelector('.msg.assistant:last-of-type');
  assert.ok(!cancelledEl.classList.contains('done'), 'sanity check: not done yet while streaming');

  // sendBtn doubles as Stop while a stream is active (is-stopping state).
  sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 20));

  assert.ok(cancelledEl.classList.contains('done'),
    'the cancelled bubble must be marked .done so its blinking cursor (.msg.assistant::after) stops');

  // Send a second message — its own bubble must be the ONLY one still
  // blinking (i.e. the only .msg.assistant without .done).
  inputEl.value = 'second message';
  sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 50));
  lastChatPort.emit({ type: 'DONE', full: 'second message reply' });
  await new Promise((r) => setTimeout(r, 50));

  const stillBlinking = [...messagesEl.querySelectorAll('.msg.assistant')].filter((el) => !el.classList.contains('done'));
  assert.equal(stillBlinking.length, 0, 'after the second message completes, no assistant bubble should still be missing .done');
});

test('TOOL_PROGRESS renders before the bubble (grouped with thinking), not after', async () => {
  inputEl.value = 'use a tool please';
  sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(lastChatPort);

  const assistantEl = messagesEl.querySelector('.msg.assistant:last-of-type');
  lastChatPort.emit({ type: 'TOOL_PROGRESS', text: 'Reading file foo.js' });
  await new Promise((r) => setTimeout(r, 10));

  const tp = assistantEl.previousElementSibling;
  assert.ok(tp?.classList.contains('tool-progress'), 'tool-progress must be the bubble\'s PREVIOUS sibling, not its next one');
  assert.match(tp.textContent, /Reading file foo\.js/);

  // A second TOOL_PROGRESS event must update the same element in place,
  // not create a duplicate — same "overwrite" contract as before the move.
  lastChatPort.emit({ type: 'TOOL_PROGRESS', text: 'Running tests' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(assistantEl.previousElementSibling, tp, 'must reuse the same element, not insert a second one');
  assert.match(tp.textContent, /Running tests/);
  assert.doesNotMatch(tp.textContent, /Reading file/, 'old tool-progress text must be replaced, not appended');

  lastChatPort.emit({ type: 'DONE', full: 'done with tools' });
  await new Promise((r) => setTimeout(r, 50));
});

test('TS_STATUS (auto timestamp-rewrite) shows a transient status before the bubble and is cleared on DONE', async () => {
  inputEl.value = '总结一下这个视频';
  sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(lastChatPort);

  const assistantEl = messagesEl.querySelector('.msg.assistant:last-of-type');
  // The background emits TS_STATUS after v1 finishes streaming, asking the
  // model to reformat with [mm:ss]. It must surface as a tool-progress-style
  // indicator above the bubble - but, unlike TOOL_PROGRESS, it must NOT be
  // recorded into toolEvents (or DONE would render it as a tool-history row).
  lastChatPort.emit({ type: 'TS_STATUS', text: '⏱ 正在补充时间戳…' });
  await new Promise((r) => setTimeout(r, 10));

  const tp = assistantEl.previousElementSibling;
  assert.ok(tp?.classList.contains('tool-progress'), 'TS_STATUS must render a tool-progress indicator before the bubble');
  assert.match(tp.textContent, /正在补充时间戳/);

  // DONE swaps the bubble to the rewritten text (v2) and must clear the
  // transient status indicator - it should not linger as a tool-history row.
  lastChatPort.emit({ type: 'DONE', full: '## 概述 [00:00]\n内容…' });
  await new Promise((r) => setTimeout(r, 50));

  const tpAfter = assistantEl.previousElementSibling;
  assert.ok(!tpAfter || !tpAfter.classList.contains('tool-progress'),
    'TS_STATUS indicator must be cleared on DONE');
  // And no tool-history block should have been rendered for it.
  assert.doesNotMatch(assistantEl.innerHTML, /正在补充时间戳/,
    'TS_STATUS must not leak into the bubble as rendered tool history');
});

// ─── 收尸记账（P0 wrong-delete fix, 2026-09-30 批A）─────────────────────────────
// Stop/中止时后台把已流出的部分文本以 interrupted 条目落库（chat-handler 的
// AbortError catch）。那个条目在 UI 上的化身就是被取消的气泡——气泡必须盖
// data-hidx，否则存储比镜像长 1（负漂移，reconcile 旧行为判 none 永不修复），
// 之后每个气泡的戳都低一位，删除/编辑重发全部打中隔壁条目。

test('Stop-with-salvage stamps the cancelled bubble so the hidx mirror stays in sync', async () => {
  inputEl.value = 'will be stopped mid-reply';
  sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 50));
  const userEl = [...messagesEl.querySelectorAll('.msg.user')].pop();
  const userH = parseInt(userEl.dataset.hidx, 10);
  assert.ok(Number.isInteger(userH), 'sanity: the user bubble is stamped');

  lastChatPort.emit({ type: 'CHUNK', delta: 'partial text worth salvaging' });
  await new Promise((r) => setTimeout(r, 30));
  sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true })); // Stop
  await new Promise((r) => setTimeout(r, 20));

  const cancelledEl = [...messagesEl.querySelectorAll('.msg.assistant')].pop();
  assert.equal(cancelledEl.dataset.hidx, String(userH + 1),
    'the salvaged partial reply is a real storage entry — its visible twin must carry the matching hidx');

  // The NEXT send must continue from there — the actual regression: before
  // the fix this bubble stamped userH+1 (one too low) and deleting it hit
  // the invisible salvage entry instead of its own.
  inputEl.value = 'next message after the stop';
  sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 50));
  const nextUserEl = [...messagesEl.querySelectorAll('.msg.user')].pop();
  assert.equal(nextUserEl.dataset.hidx, String(userH + 2),
    'subsequent sends stamp sequentially — no off-by-one after a salvaged cancel');
  lastChatPort.emit({ type: 'DONE', full: 'reply after stop' });
  await new Promise((r) => setTimeout(r, 50));
});

test('Stop before any chunk leaves the empty bubble UNSTAMPED (mirrors the background\'s `partial` salvage gate)', async () => {
  inputEl.value = 'stopped before anything streamed';
  sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 50));
  const userEl = [...messagesEl.querySelectorAll('.msg.user')].pop();
  const userH = Number(userEl.dataset.hidx);
  lastChatPort.emit({ type: 'TOOL_PROGRESS', text: 'Reading src/app.ts' });
  await new Promise((r) => setTimeout(r, 10));
  sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true })); // Stop, zero chunks
  await new Promise((r) => setTimeout(r, 20));
  const cancelledEl = [...messagesEl.querySelectorAll('.msg.assistant')].pop();
  assert.equal(cancelledEl.dataset.hidx, undefined,
    'tool-only user cancel retains the old no-text salvage gate → no storage twin → no stamp');
  inputEl.value = 'next message after tool-only stop';
  sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal([...messagesEl.querySelectorAll('.msg.user')].pop().dataset.hidx, String(userH + 1));
  lastChatPort.emit({ type: 'DONE', full: 'next reply' });
  await new Promise((r) => setTimeout(r, 50));
});

test('a failed durable discard warns the user that a stopped turn might reappear', async () => {
  const previous = sendMessageHandler;
  sendMessageHandler = async (msg) => msg.type === 'STREAM_ABORT'
    ? { ok: true, data: { aborted: true, durableDiscarded: false } }
    : previous(msg);
  try {
    inputEl.value = 'stop with storage failure';
    sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    await new Promise(r => setTimeout(r, 50));
    lastChatPort.emit({ type: 'TOOL_PROGRESS', text: 'Reading file' });
    sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    await new Promise(r => setTimeout(r, 30));
    assert.match(document.querySelector('.toast-container')?.textContent || '', /may reappear/i);
  } finally {
    sendMessageHandler = previous;
  }
});

test('a background-initiated abort (ERROR ABORTED, salvaged:true) stamps the finalized bubble', async () => {
  inputEl.value = 'idle-timeout victim';
  sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 50));
  const userEl = [...messagesEl.querySelectorAll('.msg.user')].pop();
  const userH = parseInt(userEl.dataset.hidx, 10);
  lastChatPort.emit({ type: 'CHUNK', delta: 'some text before the timeout' });
  await new Promise((r) => setTimeout(r, 30));
  // 后台发起的中止（空闲超时/网络断）：端口还连着，ERROR ABORTED 真的会送达。
  lastChatPort.emit({ type: 'ERROR', error: 'cancelled', code: 'ABORTED', salvaged: true });
  await new Promise((r) => setTimeout(r, 60));
  const el = [...messagesEl.querySelectorAll('.msg.assistant')].pop();
  assert.match(el.textContent, /cancelled/, 'the bubble finalizes with the cancelled marker');
  assert.equal(el.dataset.hidx, String(userH + 1), 'the salvage entry has a visible twin — stamp it');
});

test('ERROR ABORTED without salvaged leaves the bubble unstamped (nothing was stored)', async () => {
  inputEl.value = 'aborted with nothing to salvage';
  sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 50));
  lastChatPort.emit({ type: 'ERROR', error: 'cancelled', code: 'ABORTED' });
  await new Promise((r) => setTimeout(r, 60));
  const el = [...messagesEl.querySelectorAll('.msg.assistant')].pop();
  assert.equal(el.dataset.hidx, undefined, 'no salvage → no storage entry → no stamp');
});

// ─── 流的 tabId 归属（cancel/REASSIGN 打错键修复）──────────────────────────────

test('cancel aborts the stream\'s OWN tab: STREAM_ABORT carries the same tabId as CHAT', async () => {
  const sent = [];
  const prev = sendMessageHandler;
  sendMessageHandler = async (msg) => { sent.push(msg); return prev(msg); };
  try {
    inputEl.value = 'abort tab consistency';
    sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 50));
    lastChatPort.emit({ type: 'CHUNK', delta: 'x' });
    await new Promise((r) => setTimeout(r, 20));
    sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true })); // Stop
    await new Promise((r) => setTimeout(r, 20));
    const chat = sent.find((m) => m.type === 'CHAT');
    const abort = sent.find((m) => m.type === 'STREAM_ABORT');
    assert.ok(chat, 'sanity: CHAT was sent');
    assert.ok(abort, 'sanity: STREAM_ABORT was sent');
    assert.equal(abort.tabId, chat.tabId,
      'the abort must target the tab the stream is keyed by — aborting the LIVE currentTabId no-ops after a tab switch (server keeps burning tokens)');
    assert.equal(abort.salvage, true, 'default cancel salvages the partial');
    assert.match(chat.turnId || '', /^[0-9a-f-]{36}$/i);
    assert.equal(abort.turnId, chat.turnId, 'the cancel must identify the exact original turn');
  } finally {
    sendMessageHandler = prev;
  }
});

test('clear does not discard history when the worker cannot confirm the old turn drop', async () => {
  const sent = [];
  const prev = sendMessageHandler;
  sendMessageHandler = async msg => {
    sent.push(msg);
    if (msg.type === 'STREAM_ABORT') return { ok: false, code: 'NoReceiver', error: 'worker unavailable' };
    return prev(msg);
  };
  try {
    inputEl.value = 'drop cannot be confirmed';
    sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    await new Promise(r => setTimeout(r, 50));
    document.getElementById('clear').click();
    document.querySelector('.confirm-ok').click();
    await new Promise(r => setTimeout(r, 80));
    assert.ok(sent.some(m => m.type === 'STREAM_ABORT' && m.salvage === false));
    assert.equal(sent.some(m => m.type === 'CLEAR_HISTORY'), false, 'unconfirmed discard cannot be presented as cleared');
    assert.match(document.querySelector('.toast-container')?.textContent || '', /may reappear/i);
  } finally {
    sendMessageHandler = prev;
    // The refused clear leaves the turn LIVE — settle it so the next test
    // does not inherit a streaming composer (its send would cancel instead).
    lastChatPort.emit({ type: 'DONE', full: 'settled after refused clear' });
    await new Promise(r => setTimeout(r, 50));
  }
});

// ─── Esc 取消后的引文高亮（2026-11-03 审计 panel-1 最小修）─────────────────────
// cancelStream 的定稿渲染换了 innerHTML，旧 Range 脱挂；8 处气泡替换事务里
// 唯独这里漏了 refreshDetailHighlights——取消后追问卡引文高亮静默消失。

test('cancelStream: the finalize render rebuilds the detail-card quote highlight (Esc path)', async () => {
  // jsdom 没有 CSS Custom Highlight API——桩掉注册面，观察重建后的 Range。
  const registry = new Map();
  globalThis.CSS = { highlights: { set: (n, h) => registry.set(n, h), get: (n) => registry.get(n) } };
  globalThis.Highlight = class {
    constructor() { this.ranges = new Set(); }
    add(r) { this.ranges.add(r); }
    delete(r) { this.ranges.delete(r); }
  };
  let card = null;
  try {
    const { openDetailThread } = await import('../lib/sidepanel/detail-thread.js');
    inputEl.value = 'cancel while a quote card is open';
    sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 50));
    lastChatPort.emit({ type: 'CHUNK', delta: 'highlighted passage inside the reply' });
    const el = [...messagesEl.querySelectorAll('.msg.assistant')].pop();
    // paced reveal 逐字画——轮询等全文落 DOM（jsdom 的 rAF 桩节奏不保证时延）。
    for (let i = 0; i < 100 && !el.textContent.includes('highlighted passage'); i++) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.match(el.textContent, /highlighted passage/, 'sanity: streamed text is painted');
    openDetailThread(el, 'highlighted passage', el, { start: 0, end: 11, text: 'highlighted' });
    card = el.nextElementSibling;
    assert.ok(card?.classList.contains('detail-thread-card'), 'sanity: card opened on the streaming bubble');
    const h = registry.get('detail-thread-quote');
    assert.ok(h && h.ranges.size === 1, 'sanity: creation painted one highlight range');

    sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true })); // Stop / Esc
    await new Promise((r) => setTimeout(r, 50)); // cancelStream 的定稿渲染是 fire-and-forget

    assert.ok(el.classList.contains('done'));
    const ranges = [...registry.get('detail-thread-quote').ranges];
    assert.equal(ranges.length, 1, '取消定稿后必须仍有一条引文高亮');
    assert.ok(ranges[0].startContainer.isConnected && ranges[0].endContainer.isConnected,
      'innerHTML 替换后高亮 Range 必须重建在新文本节点上（旧 Range 已脱挂）');
    assert.equal(ranges[0].toString(), 'highlighted');
  } finally {
    // 拆回合 + 拆卡：泄漏的 SW_PING interval 会挂死 node --test（test/AGENTS.md）。
    if (card?.isConnected) {
      card.querySelector('.detail-thread-close')?.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    }
    if (sendBtn.classList.contains('is-stopping')) {
      sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 30));
    }
    delete globalThis.CSS;
    delete globalThis.Highlight;
  }
});

test('source pin: stream-addressing sites use the stream\'s tabId, never bare currentTabId', async () => {
  const src = await readFile(new URL('../sidepanel.js', import.meta.url), 'utf8');
  assert.match(src, /const streamTabId = activeController\.tabId \?\? currentTabId;/,
    'cancelStream resolves the stream tab off the controller');
  assert.match(src, /sendMessage\(\{ type: 'STREAM_ABORT', tabId: streamTabId, salvage, \.\.\.\(streamTurnId \? \{ turnId: streamTurnId \} : \{\}\) \}\)/);
  assert.match(src, /function streamTabIdOf\(\) \{ return activeController\?\.tabId \?\? currentTabId; \}/,
    'REASSIGN callers share one resolver');
  assert.match(src, /type: 'REASSIGN_STREAM_SESSION', tabId: streamTabIdOf\(\)/);
  assert.doesNotMatch(src, /type: 'STREAM_ABORT', tabId: currentTabId/,
    'the bare-currentTabId abort shape must never come back');
});

test('回归：发送键的 <svg> 只在状态切换时重建——DONE 之后的两次冗余收尾都不换新图标', async () => {
  // The new <svg> carries a one-shot enter (sidepanel.css `.sendbtn > svg`).
  // A finished turn is torn down twice: the port's onDisconnect, then onSend's
  // finally (when the CHAT sendMessage resolves — the end of the turn in the
  // real worker); a stream that ended in an error adds the stream's own
  // cleanup. A re-written icon would replay the enter on each of those.
  //
  // This file's CHAT mock resolves at once, which runs onSend's finally within
  // a few ms of the send — hold it, as the worker does, until the turn is over.
  const base = sendMessageHandler;
  let releaseChat = null;
  sendMessageHandler = async (msg) => {
    const res = await base(msg);
    if (msg.type === 'CHAT') await new Promise((r) => { releaseChat = r; });
    return res;
  };
  try {
    inputEl.value = 'icon identity';
    sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(sendBtn.classList.contains('is-stopping'), 'streaming: the button is Stop');
    const stopSvg = sendBtn.querySelector('svg');
    assert.ok(stopSvg, 'the stop icon is an <svg>');
    lastChatPort.emit({ type: 'CHUNK', delta: 'hi' });
    lastChatPort.emit({ type: 'DONE', full: 'hi' });
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(!sendBtn.classList.contains('is-stopping'), 'done: the button is Send again');
    const sendSvg = sendBtn.querySelector('svg');
    assert.notEqual(sendSvg, stopSvg, 'the swap really replaced the node');

    releaseChat(); // onSend's finally: the CHAT round trip is over
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sendBtn.querySelector('svg'), sendSvg, 'onSend\'s own teardown must not rebuild the icon');
    lastChatPort.disconnect(); // the worker closes the port after DONE
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sendBtn.querySelector('svg'), sendSvg, 'nor must the port\'s onDisconnect');
    assert.ok(!sendBtn.classList.contains('is-stopping'), 'and the catch-all teardown still ran');
  } finally {
    releaseChat?.();
    sendMessageHandler = base;
  }
});

test('回归：灯箱的两条关闭路（关闭按钮、对话框自己的 close 事件）都等退场放完才移除节点', async () => {
  // An exit transition only plays while the node is still in the document, so a
  // close must not take the node out until the exit has played. Stub one running
  // transition, as Chrome reports it right after the dialog closes.
  const stubExit = (el) => {
    let finish;
    el.getAnimations = ({ subtree } = {}) => (subtree ? [{ transitionProperty: 'opacity', finished: new Promise((r) => { finish = r; }) }] : []);
    return () => finish();
  };
  const img = document.createElement('img');
  img.src = 'data:image/png;base64,fake';
  messagesEl.appendChild(img);
  try {
    img.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    let dlg = document.querySelector('dialog.lightbox-overlay');
    assert.ok(dlg, 'a click on an image inside the replies opens the lightbox');
    let finish = stubExit(dlg);
    dlg.querySelector('.lightbox-close').dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    assert.ok(dlg.isConnected, 'the close button: still in the document while the exit plays');
    finish();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(dlg.isConnected, false, 'gone once the exit has played');

    img.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    dlg = document.querySelector('dialog.lightbox-overlay');
    assert.ok(dlg, 'the lightbox opens again');
    finish = stubExit(dlg);
    dlg.dispatchEvent(new dom.window.Event('close')); // Esc: cancel → close() → `close`
    assert.ok(dlg.isConnected, 'the close event: still in the document while the exit plays');
    finish();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(dlg.isConnected, false, 'gone once the exit has played');
  } finally {
    img.remove();
  }
});
