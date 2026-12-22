// test/lib-msg-search.test.mjs — execution tests for lib/msg-search.js,
// extracted from sidepanel.js in the Phase 3 modularization refactor.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Node = dom.window.Node;
globalThis.NodeFilter = dom.window.NodeFilter;
// jsdom doesn't implement scrollIntoView — highlightSearchMatch() calls it
// unconditionally, and an uncaught throw there would stop the rest of the
// function (including the match-count text update) from running.
dom.window.Element.prototype.scrollIntoView = () => {};

const { initMsgSearch, openMsgSearch, closeMsgSearch } = await import('../lib/sidepanel/msg-search.js');

function setupDom() {
  document.body.innerHTML = `
    <div id="messages">
      <div class="msg assistant">The quick brown fox jumps over the lazy fox.</div>
    </div>
    <div id="msg-search-bar" hidden>
      <input id="msg-search-input" />
      <span id="msg-search-count"></span>
      <button id="msg-search-prev"></button>
      <button id="msg-search-next"></button>
      <button id="msg-search-close"></button>
    </div>`;
  initMsgSearch();
}

beforeEach(() => setupDom());

// doMsgSearch is debounced 120ms in production (it is two full-tree DOM
// passes per keystroke) — tests flush past the debounce.
async function fireInput(value) {
  const input = document.getElementById('msg-search-input');
  input.value = value;
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 130));
}

test('openMsgSearch un-hides the bar and focuses the input', () => {
  openMsgSearch();
  assert.equal(document.getElementById('msg-search-bar').hidden, false);
});

test('search never wraps matches inside SVG or KaTeX (diagram labels must not vanish)', async () => {
  document.querySelector('.msg').innerHTML = `
    <p>fox in prose</p>
    <svg><text>fox in diagram</text></svg>
    <span class="katex"><span class="katex-html">fox in math</span></span>`;
  await fireInput('fox');
  assert.equal(document.querySelectorAll('p mark').length, 1, 'prose matches still highlighted');
  assert.equal(document.querySelectorAll('svg mark, svg .search-highlight').length, 0,
    'an HTML <mark> inside SVG renders nothing — the label would disappear');
  assert.equal(document.querySelector('svg text').textContent, 'fox in diagram', 'SVG text untouched');
  assert.equal(document.querySelectorAll('.katex mark').length, 0, 'KaTeX structure must not be split');
  assert.equal(document.getElementById('msg-search-count').textContent, '1 / 1');
});

test('typing a query wraps every match in <mark class="search-highlight"> and updates the count', async () => {
  openMsgSearch();
  await fireInput('fox');
  const marks = document.querySelectorAll('mark.search-highlight');
  assert.equal(marks.length, 2, 'both occurrences of "fox" must be wrapped');
  assert.equal(document.getElementById('msg-search-count').textContent, '1 / 2');
  assert.ok(marks[0].classList.contains('search-highlight-active'), 'first match starts active');
});

test('typing a query with no matches shows "No results" and wraps nothing', async () => {
  openMsgSearch();
  await fireInput('giraffe');
  assert.equal(document.querySelectorAll('mark.search-highlight').length, 0);
  assert.equal(document.getElementById('msg-search-count').textContent, 'No results');
});

test('Enter cycles to the next match, Shift+Enter cycles to the previous', async () => {
  openMsgSearch();
  await fireInput('fox');
  const input = document.getElementById('msg-search-input');
  input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.equal(document.getElementById('msg-search-count').textContent, '2 / 2');
  input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }));
  assert.equal(document.getElementById('msg-search-count').textContent, '1 / 2');
});

test('closeMsgSearch hides the bar, clears the input, and unwraps all highlight marks', async () => {
  openMsgSearch();
  await fireInput('fox');
  closeMsgSearch();
  assert.equal(document.getElementById('msg-search-bar').hidden, true);
  assert.equal(document.getElementById('msg-search-input').value, '');
  assert.equal(document.querySelectorAll('mark.search-highlight').length, 0);
  // Text content must be preserved (not lost) after unwrapping.
  assert.match(document.getElementById('messages').textContent, /quick brown fox/);
});

test('Escape key inside the input closes the search bar', () => {
  openMsgSearch();
  const input = document.getElementById('msg-search-input');
  input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(document.getElementById('msg-search-bar').hidden, true);
});

test('search skips text inside .msg-actions / .token-usage / think-block summary', async () => {
  document.getElementById('messages').innerHTML +=
    '<div class="msg-actions">fox actions</div>' +
    '<div class="token-usage">fox tokens</div>' +
    '<details class="think-block"><summary>fox summary</summary></details>';
  openMsgSearch();
  await fireInput('fox');
  // Only the original 2 matches in the assistant bubble should be found.
  assert.equal(document.querySelectorAll('mark.search-highlight').length, 2);
});

test('search does not treat the 目录 chip as message text (the chip carries a text label)', async () => {
  // lib/sidepanel/reply-toc.js mounts <div class="reply-toc-row"><button class="reply-toc-btn">
  // <svg/><span>目录</span></button></div> under the provider label of replies with 3+
  // headings. It is panel chrome: a search for its label finds nothing, and a word
  // of the reply body is found once.
  document.getElementById('messages').innerHTML =
    '<div class="msg assistant done has-reply-toc">' +
      '<span class="msg-provider">Mock</span>' +
      '<div class="reply-toc-row"><button type="button" class="reply-toc-btn"><span>目录 fox</span></button></div>' +
      '<h2>fox heading</h2><p>fox body</p>' +
    '</div>';
  openMsgSearch();
  await fireInput('目录');
  assert.equal(document.querySelectorAll('mark.search-highlight').length, 0, 'the chip label must not be a hit');
  assert.equal(document.getElementById('msg-search-count').textContent, 'No results');
  assert.equal(document.querySelector('.reply-toc-btn mark'), null, '…and the chip must never be split by a <mark>');
  await fireInput('fox');
  assert.equal(document.querySelectorAll('mark.search-highlight').length, 2, 'heading + body; the chip is not a third hit');
  assert.equal(document.querySelector('.reply-toc-btn mark'), null);
});

test('search navigation notifies the host before scrolling to a match', async () => {
  // The host's stick-to-bottom MutationObserver would otherwise re-anchor on
  // the search's own <mark> mutations and undo the Ctrl+F jump.
  let navigated = 0;
  initMsgSearch({ onNavigate: () => { navigated++; } });
  openMsgSearch();
  await fireInput('fox');
  assert.ok(navigated >= 1, 'the host must be told to drop the stay-at-bottom intent');
});

test('matches in DIFFERENT text nodes are all marked (walker was detached by the first replacement)', async () => {
  // Regression (2026-12-20): doMsgSearch replaced each hit while the
  // TreeWalker stood on it, so nextNode() returned null after the first text
  // node — four hits across four nodes counted as "1 / 1".
  document.getElementById('messages').innerHTML = `
    <div class="msg assistant"><p>fox in first paragraph</p><p>fox in second paragraph</p><ul><li>fox in list</li></ul></div>
    <div class="msg user">fox asked</div>`;
  openMsgSearch();
  await fireInput('fox');
  assert.equal(document.querySelectorAll('mark.search-highlight').length, 4);
  assert.equal(document.getElementById('msg-search-count').textContent, '1 / 4');
  const input = document.getElementById('msg-search-input');
  input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.equal(document.getElementById('msg-search-count').textContent, '3 / 4', 'cycles through every node');
  // The surrounding text is intact after the in-place wraps.
  assert.match(document.getElementById('messages').textContent, /fox in first paragraphfox in second paragraph/);
});

// ─── a hit in content the PANEL hid (2026-12-21) ────────────────────────────
// Measured in the real extension before the fix: a hit inside a shut <details>
// counted as "1 / 1", the <details> stayed shut and what was painted at the
// hit's box was the heading under it — scrollIntoView() on a child of a closed
// <details> moves nothing (a folded 追问 card the same: no box at all); a
// collapsed reply showed the hit but lost its expand control. revealFolded
// already keeps that promise for heading folds; these pin it for the panel's
// other three ways to hide content, and what must be left alone.

/** `el`'s state at the moment the search scrolled to the active hit. */
async function stateWhenScrolled(el, value) {
  const proto = dom.window.Element.prototype;
  const orig = proto.scrollIntoView;
  const seen = [];
  proto.scrollIntoView = function (...a) {
    if (this.matches?.('mark.search-highlight-active')) seen.push({ open: el.open, collapsed: el.classList.contains('collapsed') });
    orig.apply(this, a);
  };
  try { await fireInput(value); } finally { proto.scrollIntoView = orig; }
  return seen;
}

test('跳到关着的思考块里的命中：先展开 <details> 再滚', async () => {
  document.querySelector('.msg').innerHTML =
    '<details class="think-block"><summary>Thought process</summary><div class="think-body"><p>fox in the reasoning</p></div></details>';
  const details = document.querySelector('.think-block');
  assert.equal(details.open, false, 'precondition: finished think blocks are shut by default');
  const seen = await stateWhenScrolled(details, 'fox');
  assert.equal(seen.length, 1, 'the hit was scrolled to');
  assert.equal(seen[0].open, true, '…and the think block was already open at that moment');
  assert.equal(details.open, true);
});

test('跳到模型自产的关着的 <details> 里的命中：先展开再滚', async () => {
  document.querySelector('.msg').innerHTML = '<details><summary>补充说明</summary><p>fox in a detail</p></details>';
  const details = document.querySelector('#messages details');
  const seen = await stateWhenScrolled(details, 'fox');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].open, true);
  assert.equal(details.open, true);
});

test('跳到用户收起的回复里的命中：先把这条回复展开，别的收起的回复不动', async () => {
  // Not because the hit would be invisible — the 150px window is overflow-y:
  // hidden, a scroll container all the same, so the jump lands the hit in the
  // window — but that scroll carries the action bar, expand control included,
  // 478px above the window (measured 2026-12-21): no way back for a pointer.
  document.getElementById('messages').insertAdjacentHTML('beforeend', '<div class="msg assistant collapsed"><p>nothing here</p></div>');
  document.querySelector('.msg').classList.add('collapsed'); // what sidepanel.js's fold button does
  const seen = await stateWhenScrolled(document.querySelector('.msg'), 'fox');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].collapsed, false, 'unfolded before the scroll');
  assert.equal(document.querySelector('.msg').classList.contains('collapsed'), false);
  assert.equal(document.querySelectorAll('#messages .collapsed').length, 1, 'the other collapsed reply stays collapsed');
});

test('跳到折叠着的追问卡里的命中：经卡片自己的折叠按钮展开（保存的线程状态才会跟着变）', async () => {
  document.getElementById('messages').insertAdjacentHTML('beforeend', `
    <div class="msg assistant">
      <div class="detail-thread-card collapsed">
        <button class="detail-thread-fold" aria-expanded="false"></button>
        <div class="detail-thread-messages"><div class="msg assistant"><p>fox in the card reply</p></div></div>
      </div>
    </div>`);
  // detail-thread.js's own wiring: the button is the one way the card folds.
  let clicks = 0;
  document.querySelector('.detail-thread-fold').addEventListener('click', function () {
    clicks += 1;
    this.closest('.detail-thread-card').classList.remove('collapsed');
    this.setAttribute('aria-expanded', 'true');
  });
  const card = document.querySelector('.detail-thread-card');
  const seen = await stateWhenScrolled(card, 'fox in the card');
  assert.equal(clicks, 1, 'the card was expanded through its fold button');
  assert.equal(seen[0].collapsed, false);
});

test('流式输出中的活思考块不归搜索管：它的 open 属于 render.js 的自动开合策略', async () => {
  document.getElementById('messages').insertAdjacentHTML('afterbegin',
    '<details class="think-block live-think"><summary>Thinking…</summary><div class="think-body">fox live</div></details>');
  const live = document.querySelector('.live-think');
  await fireInput('fox live');
  assert.equal(document.querySelector('mark.search-highlight-active'), live.querySelector('mark'), 'precondition: the hit is in the live block');
  assert.equal(live.open, false, 'search leaves the live block to the auto policy');
});

// ─── pinned after a mutation run (2026-12-21) showed them unpinned ──────────
test('Shift+Enter 往前绕：第一处 → 最后一处 → 中间一处（两处命中时分不清往前和往后）', async () => {
  document.querySelector('.msg').innerHTML = '<p>fox one</p><p>fox two</p><p>fox three</p>';
  openMsgSearch();
  await fireInput('fox');
  const count = () => document.getElementById('msg-search-count').textContent;
  assert.equal(count(), '1 / 3');
  const input = document.getElementById('msg-search-input');
  const shiftEnter = () => input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }));
  shiftEnter();
  assert.equal(count(), '3 / 3', 'before the first match: round the back to the last');
  shiftEnter();
  assert.equal(count(), '2 / 3', '…then on to the middle one');
});

test('搜索框里输入法合成中的 Enter 不跳命中（isImeComposing 是这道门）；别的键不拦截', async () => {
  await fireInput('fox'); // the default message: two matches
  const input = document.getElementById('msg-search-input');
  const count = () => document.getElementById('msg-search-count').textContent;
  const press = (init) => {
    const ev = new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init });
    input.dispatchEvent(ev);
    return ev.defaultPrevented;
  };
  assert.equal(count(), '1 / 2');
  assert.equal(press({ isComposing: true }), false, 'a composing Enter confirms the IME candidate — not ours');
  assert.equal(press({ keyCode: 229 }), false, 'older engines report the composition as keyCode 229');
  assert.equal(count(), '1 / 2');
  const other = new dom.window.KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true });
  input.dispatchEvent(other);
  assert.equal(other.defaultPrevented, false, 'typing a character is the input\'s own business');
  assert.equal(count(), '1 / 2');
  assert.equal(press({}), true, 'a real Enter is ours');
  assert.equal(count(), '2 / 2');
});

test('悬停过右侧对话大纲的刻度之后，预览里留下的回合文字不算搜索命中', async () => {
  // outline-rail.js keeps the hovered turn's text in .outline-rail-preview
  // after the pointer leaves (hidden, but still inside #messages). Measured
  // 2026-12-21 in the real extension: the one real hit was counted "1 / 2",
  // the second mark sitting in the invisible preview.
  document.getElementById('messages').insertAdjacentHTML('afterbegin',
    '<div class="outline-rail visible"><nav class="outline-rail-strip"><button class="tick"></button></nav><div class="outline-rail-preview">fox preview</div></div>');
  openMsgSearch();
  await fireInput('fox');
  assert.equal(document.querySelectorAll('mark.search-highlight').length, 2, 'only the two in the reply');
  assert.equal(document.querySelector('.outline-rail mark'), null, 'never split the preview');
  assert.equal(document.getElementById('msg-search-count').textContent, '1 / 2');
});

test('追问卡本来就开着：搜索跳到里面的命中时不去动它（不会把它折起来）', async () => {
  document.getElementById('messages').insertAdjacentHTML('beforeend', `
    <div class="msg assistant">
      <div class="detail-thread-card">
        <button class="detail-thread-fold" aria-expanded="true"></button>
        <div class="detail-thread-messages"><div class="msg assistant"><p>fox in an open card</p></div></div>
      </div>
    </div>`);
  let clicks = 0;
  document.querySelector('.detail-thread-fold').addEventListener('click', () => { clicks += 1; });
  await fireInput('fox in an open');
  assert.equal(document.getElementById('msg-search-count').textContent, '1 / 1');
  assert.equal(clicks, 0, 'an open card is not folded by a search hit inside it');
  assert.equal(document.querySelector('.detail-thread-card').classList.contains('collapsed'), false);
});
