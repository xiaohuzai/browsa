// test/lib-sidepanel-ui-prefs.test.mjs — real execution tests for two small
// UI-preference affordances added to sidepanel.js: the quickbar collapse
// toggle and the always-visible "copy" action on assistant replies.
//
// Same harness pattern as test/lib-sidepanel-streaming.test.mjs (sidepanel.js
// has zero exports, so it's driven via real DOM events against the real
// sidepanel.html + sidepanel.js), kept in its own file so this file's
// persisted quickbar preference doesn't collide with the streaming test file's
// shared module-level state.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { readFile } from 'node:fs/promises';
import { makeSidepanelChromeMock, wireSendMessage } from './helpers/chrome-mock.mjs';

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

let lastChatPort = null;
const storageSetCalls = [];
const runtimeCalls = [];

globalThis.chrome = makeSidepanelChromeMock({
  onConnect: (name, port) => { if (name === 'browsa-chat') lastChatPort = port; },
  storageLocalSet: async (obj) => { storageSetCalls.push(obj); },
  sendMessage: wireSendMessage((msg) => {
    runtimeCalls.push(msg);
    if (msg.type === 'GET_CONFIG') return { data: {} };
    if (msg.type === 'STREAM_PEEK') return { inFlight: false };
    return { ok: true };
  }),
});

// The panel reads this targeted key directly (GET_CONFIG's light-key contract
// deliberately omits it); the old test only fed GET_CONFIG, which production
// never sees — the false-green that hid the preference never being read.
const baseLocalGet = chrome.storage.local.get.bind(chrome.storage.local);
chrome.storage.local.get = async (keys) => {
  const list = keys == null ? [] : typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
  const out = {};
  if (list.includes('quickbarCollapsed')) out.quickbarCollapsed = true;
  if (list.includes('quickbarCollapsed')) return out;
  return baseLocalGet(keys);
};

await import('../sidepanel.js');
await new Promise((r) => setTimeout(r, 100));

const inputEl = document.getElementById('input');
const sendBtn = document.getElementById('send');
const messagesEl = document.getElementById('messages');
const quickbarEl = document.getElementById('quickbar');
const quickbarToggleBtn = document.getElementById('quickbar-toggle');

test('quickbar starts collapsed when the persisted preference is true', () => {
  assert.ok(quickbarEl.classList.contains('collapsed'),
    'init() must apply the persisted quickbarCollapsed preference to #quickbar');
});

test('clicking quickbar-toggle un-collapses the quickbar and persists the new state', async () => {
  storageSetCalls.length = 0;
  quickbarToggleBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  assert.ok(!quickbarEl.classList.contains('collapsed'), 'first click must expand the quickbar');
  await new Promise((r) => setTimeout(r, 0)); // storage.set is fire-and-forget; let the mock's write settle
  assert.ok(storageSetCalls.some((c) => c.quickbarCollapsed === false),
    'must persist the new (expanded) state via chrome.storage.local.set');
});

test('clicking quickbar-toggle again re-collapses it and persists that too', async () => {
  storageSetCalls.length = 0;
  quickbarToggleBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  assert.ok(quickbarEl.classList.contains('collapsed'), 'second click must re-collapse the quickbar');
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(storageSetCalls.some((c) => c.quickbarCollapsed === true),
    'must persist the re-collapsed state');
});

test('assistant reply\'s copy action is a plain msg-action-icon (no always-visible special case)', async () => {
  inputEl.value = 'hello';
  sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(lastChatPort, 'onSend() must open a browsa-chat port');

  lastChatPort.emit({ type: 'DONE', full: 'a short reply' });
  await new Promise((r) => setTimeout(r, 50));

  const assistantEl = messagesEl.querySelector('.msg.assistant:last-of-type');
  const copyBtn = assistantEl.querySelector('.msg-actions .msg-action-icon');
  assert.ok(copyBtn, 'the copy button must exist in the hover actions row');
  // The action bar floats over the bubble's top-right text, so NO action may
  // carry an extra visibility class that CSS could pin permanently visible —
  // every icon shares the hover fade-in. Regression guard for the retired
  // copy-icon special case (it used to occlude message text).
  const allowed = new Set(['msg-action-icon', 'msg-action-icon delete-icon', 'msg-action-icon fold-btn']);
  const special = [...assistantEl.querySelectorAll('.msg-actions .msg-action-icon')]
    .filter((b) => !allowed.has(b.className));
  assert.equal(special.length, 0, `no action icon may opt out of the uniform hover gate, got: ${special.map((b) => b.className).join(', ')}`);
});

test('message copy fallback (no raw Markdown) must not carry panel chrome like the code-copy button label', async () => {
  inputEl.value = 'give me code';
  sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(lastChatPort, 'onSend() must open a browsa-chat port');

  // 无语言标注的围栏块 → code[class*=language-] 为 null → code-copy-btn 走
  // pre.textContent 兜底路径的历史温床；DONE 渲染后 addCodeCopyButtons 已把
  // 带标签的按钮塞进 pre。
  lastChatPort.emit({ type: 'DONE', full: 'before\n\n```\nconst x = 1;\n```\n\nafter' });
  await new Promise((r) => setTimeout(r, 350));

  const assistantEl = messagesEl.querySelector('.msg.assistant:last-of-type');
  assert.ok(assistantEl.querySelector('pre .code-copy-btn'), 'code copy button exists inside the pre');
  const { bubbleCopyText } = await import('../lib/sidepanel/render.js');
  const renderSrc = await readFile(new URL('../lib/sidepanel/render.js', import.meta.url), 'utf8');

  // 兜底本身，跑在真实渲染出的气泡上。按钮没法从外部被赶进兜底：它的
  // getRaw() 是最终 markdown 的闭包（streamRendererOpts.onDone），删掉
  // dataset.raw 什么也强制不了——2026-12-20 之前这条测试正是这么写的，一直
  // 走的主路径：把兜底函数体换成哨兵，它照样绿。
  const text = bubbleCopyText(assistantEl);
  assert.match(text, /const x = 1;/, 'code body is present');
  assert.ok(!text.includes('Copy') && !text.includes('复制'), 'code-copy button label must not leak');
  assert.ok(!/\d{1,2}:\d{2}/.test(text.replace(/const x = 1;/, '')), 'no timestamp chip text');
  assert.ok(!text.includes('t/s'), 'no token-usage chip text');
  // jsdom 没有 innerText，serializeNode 退回 textContent；真实排版下的换行由
  // 真实扩展探针量。这里钉住读法：克隆件是游离的、没有排版，直接读它的
  // innerText 会退化成 textContent（列表项、表格单元格粘成一行）。
  assert.match(renderSrc, /export function bubbleCopyText\(el\) \{[\s\S]*?serializeNode\(clone, el\.ownerDocument\)\.text;/, 'the clone is read through the offscreen host');
  const sidepanelSrc = await readFile(new URL('../sidepanel.js', import.meta.url), 'utf8');
  assert.match(sidepanelSrc, /if \(!text\) text = bubbleCopyText\(el\);/, 'addMsgActions: blank raw Markdown → the rendered text without chrome');

  // 主路径（真实按钮，剪贴板打桩）：读的是原始 markdown，本来就没有这些附件。
  // stub 剪贴板，捕获 writeText 的实参。jsdom 的 isSecureContext=false 会走
  // execCommand 兜底（jsdom 没有 execCommand → reject），强制 secure 让
  // _copyText 走 Clipboard API 路径打到 stub 上。
  let clipboardText = null;
  Object.defineProperty(dom.window, 'isSecureContext', { value: true, configurable: true });
  Object.defineProperty(dom.window.navigator, 'clipboard', {
    value: { writeText: async (t) => { clipboardText = t; } },
    configurable: true,
  });
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, writable: true, configurable: true });
  const copyBtn = [...assistantEl.querySelectorAll('.msg-actions .msg-action-icon')].find((b) => b.title === 'Copy response');
  assert.ok(copyBtn, 'copy action exists');
  copyBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(clipboardText, 'before\n\n```\nconst x = 1;\n```\n\nafter', 'the main path copies the raw Markdown');
});

test('message copy fallback must not carry the 目录 chip of a reply with headings — under a label and without one', async () => {
  // The chip (lib/sidepanel/reply-toc.js) carries a text node, so the fallback's
  // chrome list has to know its row on its own.
  const md = 'intro\n\n## One\n\ntext one\n\n## Two\n\ntext two\n\n## Three\n\ntext three';
  const { bubbleCopyText } = await import('../lib/sidepanel/render.js');
  for (const providerLabel of ['Mock', undefined]) {
    inputEl.value = 'toc copy';
    sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 50));
    const done = { type: 'DONE', full: md };
    if (providerLabel) done.providerLabel = providerLabel;
    lastChatPort.emit(done);
    await new Promise((r) => setTimeout(r, 350));

    const assistantEl = [...messagesEl.querySelectorAll('.msg.assistant')].pop();
    const chip = assistantEl.querySelector('.reply-toc-btn');
    assert.ok(chip, 'precondition: 3 headings → the reply has a 目录 chip');
    assert.equal(chip.parentElement.classList.contains('reply-toc-row'), true, 'precondition: the chip sits in its own row');
    const row = chip.parentElement;
    assert.equal(row.previousElementSibling?.classList.contains('msg-provider') || null, providerLabel ? true : null, 'precondition: with a label the row is right under it; without one the row opens the bubble');
    assert.equal(row.parentElement, assistantEl);
    assert.ok(chip.textContent, 'precondition: the chip has a text label');

    const text = bubbleCopyText(assistantEl);
    assert.match(text, /text three/, 'the reply body is copied');
    assert.ok(!text.includes(chip.textContent), `the chip label must not leak into the copy (provider label: ${providerLabel}): ${JSON.stringify(text)}`);
    if (providerLabel) assert.ok(!text.includes(providerLabel), 'the provider label is chrome too');
  }
});

test('message copy fallback must not append the 追问 conversation hosted inside the reply', async () => {
  // A 追问 card opened on a paragraph is inserted right after that paragraph —
  // INSIDE the host bubble (detail-thread.js _insertCard). It is its own
  // conversation: "copy reply" copies the reply.
  const { bubbleCopyText } = await import('../lib/sidepanel/render.js');
  inputEl.value = 'card copy';
  sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 50));
  lastChatPort.emit({ type: 'DONE', full: 'first paragraph\n\nsecond paragraph' });
  await new Promise((r) => setTimeout(r, 350));
  const assistantEl = [...messagesEl.querySelectorAll('.msg.assistant')].pop();
  assistantEl.querySelector('p').insertAdjacentHTML('afterend', `
    <div class="detail-thread-card">
      <div class="detail-thread-quote">first paragraph</div>
      <div class="detail-thread-messages"><div class="msg user">why is that?</div><div class="msg assistant">a side answer</div></div>
    </div>`);
  const text = bubbleCopyText(assistantEl);
  assert.match(text, /first paragraph/, 'the reply is copied');
  assert.match(text, /second paragraph/);
  assert.ok(!text.includes('a side answer') && !text.includes('why is that?'),
    `the 追问 conversation is not part of the reply: ${JSON.stringify(text)}`);
});

test('message copy fallback must not carry a failed diagram card\'s buttons and "view source" header', async () => {
  const { bubbleCopyText } = await import('../lib/sidepanel/render.js');
  inputEl.value = 'broken chart';
  sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 50));
  lastChatPort.emit({ type: 'DONE', full: '```echarts\nnot json at all\n```\n\nafter' });
  // The fenced renderers run after finishBubble; a parse failure swaps the
  // block for the real error card (render.js _diagramErrorCard).
  const assistantEl = [...messagesEl.querySelectorAll('.msg.assistant')].pop();
  for (let i = 0; i < 60 && !assistantEl.querySelector('.mermaid-error .mermaid-err-copy'); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(assistantEl.querySelector('.mermaid-error .mermaid-err-copy'), 'precondition: the broken block became an error card with its buttons');
  const text = bubbleCopyText(assistantEl);
  assert.match(text, /not valid JSON/, 'the failure message is copied');
  assert.match(text, /not json at all/, 'the source the model wrote is copied');
  assert.match(text, /after/);
  assert.ok(!text.includes('复制代码') && !text.includes('查看源码'),
    `the card's buttons and its details header are chrome: ${JSON.stringify(text)}`);
});

test('regenerate finds the user bubble past every piece of panel chrome the panel left between them — and past nothing else', async () => {
  inputEl.value = 'regen me';
  sendBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 50));
  lastChatPort.emit({ type: 'DONE', full: 'a reply' });
  await new Promise((r) => setTimeout(r, 50));
  const assistantEl = [...messagesEl.querySelectorAll('.msg.assistant')].pop();
  // What may sit in front of a reply: the wait indicator, the steps fold, a tool line.
  assistantEl.insertAdjacentHTML('beforebegin',
    '<div class="wait-indicator"></div><details class="tool-history"><summary>3 steps</summary></details><div class="tool-progress"></div>');
  const regenBtn = [...assistantEl.querySelectorAll('.msg-actions .msg-action-icon')].find((b) => b.title === 'Regenerate response');
  assert.ok(regenBtn, 'precondition: the regenerate action exists');
  let sent = runtimeCalls.length;
  regenBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(runtimeCalls.slice(sent).some((m) => m.type === 'TRUNCATE_HISTORY_FROM_INDEX'),
    'the user bubble was found through the chrome, so regenerate went on to truncate the history');

  // Anything that is not registered panel chrome ends the walk: never reach into another turn.
  assistantEl.insertAdjacentHTML('beforebegin', '<div class="something-unregistered">not chrome</div>');
  sent = runtimeCalls.length;
  regenBtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(runtimeCalls.slice(sent).some((m) => m.type === 'TRUNCATE_HISTORY_FROM_INDEX'), false,
    'an unregistered sibling between the bubbles → no user bubble found → nothing is regenerated');
});

// A small reviewed artwork baseline is intentional here: behavioral tests
// cannot tell that a chat-plus silhouette falsely promises a new conversation.
// Ignore size so legitimate scaling doesn't require replacing the baseline.
test('clear messages keeps the approved trash artwork, not a new-conversation icon', async () => {
  const expected = await readFile(new URL('./fixtures/clear-messages.svg', import.meta.url), 'utf8');
  const template = document.createElement('template');
  template.innerHTML = expected;
  const signature = (svg) => {
    const copy = svg.cloneNode(true);
    copy.removeAttribute('width');
    copy.removeAttribute('height');
    return copy.outerHTML;
  };
  const svg = document.querySelector('#clear svg');
  assert.ok(svg, 'clear messages has a visible icon');
  assert.equal(svg.getAttribute('aria-hidden'), 'true');
  assert.equal(signature(svg), signature(template.content.querySelector('svg')),
    'changing this reviewed destructive-action artwork requires a semantic design review');
});

test('clear messages exposes a clear-action name in every supported language', async () => {
  const { applyI18n } = await import('../lib/i18n.js');
  const expected = {
    en: 'Clear messages (Ctrl+K)', zh_CN: '清空消息 (Ctrl+K)',
    ja: 'メッセージを消去 (Ctrl+K)', ko: '메시지 지우기 (Ctrl+K)',
    es: 'Borrar mensajes (Ctrl+K)', pt_BR: 'Limpar mensagens (Ctrl+K)',
    ru: 'Очистить сообщения (Ctrl+K)',
  };
  const button = document.getElementById('clear');
  const previous = chrome.i18n;
  try {
    for (const [dir, label] of Object.entries(expected)) {
      const dict = JSON.parse(await readFile(new URL(`../_locales/${dir}/messages.json`, import.meta.url), 'utf8'));
      chrome.i18n = { getMessage: (key) => dict[key]?.message || '' };
      button.removeAttribute('title');
      button.removeAttribute('aria-label');
      applyI18n(document);
      assert.equal(button.title, label, `${dir}: tooltip must describe clearing`);
      assert.equal(button.getAttribute('aria-label'), label, `${dir}: accessible name must describe clearing`);
    }
  } finally {
    chrome.i18n = previous;
  }
});

test('clear messages preserves the conversation until explicit confirmation', async () => {
  const button = document.getElementById('clear');
  const before = messagesEl.innerHTML;
  assert.ok(messagesEl.querySelector('.msg'), 'use a real rendered conversation');
  runtimeCalls.length = 0;
  button.click();
  const first = document.querySelector('.confirm-modal');
  assert.ok(first, 'click opens a destructive-action confirmation');
  assert.equal(first.querySelector('.confirm-title').textContent, 'Clear conversation');
  assert.equal(first.querySelector('.confirm-msg').textContent, 'Delete all messages? This cannot be undone.');
  assert.equal(runtimeCalls.filter((m) => m.type === 'CLEAR_HISTORY').length, 0);
  assert.equal(messagesEl.innerHTML, before);
  first.querySelector('.confirm-cancel').click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runtimeCalls.filter((m) => m.type === 'CLEAR_HISTORY').length, 0);
  assert.equal(messagesEl.innerHTML, before, 'cancelling leaves all messages intact');

  button.click();
  document.querySelector('.confirm-ok').click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(runtimeCalls.filter((m) => m.type === 'CLEAR_HISTORY'), [{ type: 'CLEAR_HISTORY' }]);
  assert.equal(messagesEl.childElementCount, 0, 'confirming clears the rendered conversation');
});
