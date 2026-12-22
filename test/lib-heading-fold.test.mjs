// test/lib-heading-fold.test.mjs — 点助手回复里的 Markdown 标题，收起/展开
// 其下的内容（lib/sidepanel/heading-fold.js，2026-12-20）。
//
// jsdom 没有布局，所以这里只断言 DOM 形状与状态机：哪些元素被 hidden、
// aria-expanded、嵌套折叠、搜索命中自动展开。真实点击手感与高度变化由
// 真实扩展探针验证。

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body><main id="messages"></main></body></html>', {
  url: 'http://localhost/',
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, writable: true, configurable: true });
globalThis.Node = dom.window.Node;
globalThis.NodeFilter = dom.window.NodeFilter;
globalThis.location = dom.window.location;
globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
globalThis.chrome = {
  downloads: { download: async () => {} },
  storage: { local: { async get() { return {}; }, async set() {} } },
};
// jsdom 没有 scrollIntoView（highlightSearchMatch 无条件调用）。
dom.window.Element.prototype.scrollIntoView = () => {};

const { headingSectionEnd, applyHeadingFolds, setHeadingFolded, revealFolded, expandCollapsedReply } =
  await import('../lib/sidepanel/heading-fold.js');
const { renderSafe, finishBubble, makeStreamRenderer, fitWhenLaidOut } = await import('../lib/sidepanel/render.js');
const { initMsgSearch, openMsgSearch } = await import('../lib/sidepanel/msg-search.js');

const MD = [
  'intro paragraph',
  '## A',
  'text a',
  '### A1',
  'text a1 needle',
  '## B',
  'text b needle',
  '## C', // trailing heading: nothing under it
].join('\n\n');

/** A finished assistant bubble rendered from `md`, plus the panel chrome a
 *  real bubble carries (provider chip first, timestamp + action bar last). */
async function makeBubble(md = MD) {
  const el = document.createElement('div');
  el.className = 'msg assistant done';
  document.getElementById('messages').appendChild(el);
  el.innerHTML = await renderSafe(md);
  el.insertAdjacentHTML('afterbegin', '<span class="msg-provider">llm1</span>');
  el.insertAdjacentHTML('beforeend', '<span class="msg-time">12:00</span><div class="msg-actions"><button>copy</button></div>');
  finishBubble(el);
  return el;
}
const headings = (el) => [...el.children].filter((c) => /^H[1-6]$/.test(c.tagName));
// The selection guard reads the live selection — no test may inherit one.
beforeEach(() => document.getSelection()?.removeAllRanges());
// Readable label per hidden block: paragraphs by text, anything else by tag.
const label = (c) => (/^P$/.test(c.tagName) ? '' : `${c.tagName}:`) + c.textContent.trim();
const hiddenBlocks = (el) => [...el.children].filter((c) => c.hidden).map(label);
const click = (node) => node.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));

// ─── pure ──────────────────────────────────────────────────────────────────
test('headingSectionEnd：下一个同级或更高级标题结束本节，更深的标题不结束', () => {
  const H = (t) => ({ tagName: t });
  const kids = [H('H2'), H('P'), H('H3'), H('P'), H('H2'), H('P'), H('H1'), H('P')];
  assert.equal(headingSectionEnd(kids, 0), 4, '## A owns p, ### A1, p');
  assert.equal(headingSectionEnd(kids, 2), 4, '### A1 owns up to the next ##');
  assert.equal(headingSectionEnd(kids, 4), 6, '## B is ended by # (higher level)');
  assert.equal(headingSectionEnd(kids, 6), 8, 'last section runs to the end');
});

// ─── wiring: finishBubble is the single wrap-up ────────────────────────────
test('finishBubble 给每个下面有内容的顶层标题装一个标题内的折叠按钮', async () => {
  const el = await makeBubble();
  const [a, a1, b, c] = headings(el);
  for (const h of [a, a1, b]) {
    const btn = h.querySelector(':scope > button.heading-fold-btn');
    assert.ok(btn, `<${h.tagName}> gets a button`);
    assert.equal(h.firstChild, btn, 'button is the heading\'s first child');
    assert.equal(btn.getAttribute('aria-expanded'), 'true');
    assert.equal(btn.type, 'button');
    assert.equal(btn.getAttribute('aria-label'), 'Collapse/expand');
    assert.match(btn.innerHTML, /^<svg /, 'chevron icon only — no text that could leak into copies');
    assert.ok(h.classList.contains('heading-foldable'));
  }
  assert.equal(c.querySelector('.heading-fold-btn'), null, 'trailing heading with nothing under it: no button');
  assert.ok(!c.classList.contains('heading-foldable'));
  // No wrapper element: between the panel chrome the bubble's child list is
  // what marked produced (追问 cards address their anchor by child-index path
  // and by text). Chrome here: the source label first, the 目录 row right under
  // it (this reply has 4 headings), timestamp + action bar last.
  assert.deepEqual([...el.children].map((k) => k.tagName).join(), 'SPAN,DIV,P,H2,P,H3,P,H2,P,H2,SPAN,DIV');
  assert.ok(el.children[1].classList.contains('reply-toc-row'), '…the DIV after the label is the 目录 row, not a content wrapper');
  assert.equal(el.dataset.raw, undefined, 'nothing written to the raw-markdown mirror');
});

test('finishBubble 重复调用不重复装按钮（幂等）', async () => {
  const el = await makeBubble();
  finishBubble(el);
  finishBubble(el);
  assert.equal(el.querySelectorAll('.heading-fold-btn').length, 3);
});

test('流式过程中不可折叠，DONE 之后才有按钮（流式每帧重建 DOM，状态留不住）', async () => {
  document.getElementById('messages').innerHTML = '';
  const el = document.createElement('div');
  el.className = 'msg assistant';
  document.getElementById('messages').appendChild(el);
  const render = makeStreamRenderer(el, {});
  render('## A\n\ntext a', false);
  await new Promise((r) => setTimeout(r, 350));
  assert.ok(el.querySelector('h2'), 'heading is on screen while streaming');
  assert.equal(el.querySelector('.heading-fold-btn'), null, 'but not foldable yet');
  await render('## A\n\ntext a', true);
  assert.equal(el.querySelectorAll('.heading-fold-btn').length, 1, 'DONE → finishBubble → foldable');
  el.remove();
});

// ─── fold / unfold ─────────────────────────────────────────────────────────
test('点标题：到下一个同级标题为止的内容被收起，再点恢复', async () => {
  const el = await makeBubble();
  const [a, , b] = headings(el);
  click(a);
  assert.deepEqual(hiddenBlocks(el), ['text a', 'H3:A1', 'text a1 needle'], 'section A incl. its ### A1 heading');
  assert.equal(a.querySelector('.heading-fold-btn').getAttribute('aria-expanded'), 'false');
  assert.ok(a.classList.contains('is-folded'));
  assert.equal(b.hidden, false);
  assert.equal(el.children[1].hidden, false, 'content BEFORE the heading stays');

  click(a);
  assert.deepEqual(hiddenBlocks(el), [], 'everything back');
  assert.equal(a.querySelector('.heading-fold-btn').getAttribute('aria-expanded'), 'true');
  assert.equal(el.querySelectorAll('[data-fold-hidden]').length, 0, 'ownership markers cleared');
});

test('面板附件永不被折叠藏起来：操作栏、时间戳、provider 标签、追问卡', async () => {
  const el = await makeBubble();
  const [a] = headings(el);
  // A 追问 card anchored to a paragraph inside section A.
  const card = document.createElement('div');
  card.className = 'detail-thread-card';
  card.textContent = 'thread';
  a.nextElementSibling.after(card);
  click(a);
  const hidden = [...el.children].filter((c) => c.hidden);
  assert.equal(hidden.includes(card), false, '追问卡 stays visible');
  assert.equal(hidden.includes(el.querySelector('.msg-actions')), false);
  assert.equal(hidden.includes(el.querySelector('.msg-time')), false);
  assert.equal(hidden.includes(el.querySelector('.msg-provider')), false);
  // …and the fold runs PAST the card instead of stopping at it.
  assert.deepEqual(hidden.map(label), ['text a', 'H3:A1', 'text a1 needle']);
});

test('嵌套：先收起内层再收起外层，展开外层后内层仍然收着', async () => {
  const el = await makeBubble();
  const [a, a1] = headings(el);
  click(a1);
  click(a);
  assert.deepEqual(hiddenBlocks(el), ['text a', 'H3:A1', 'text a1 needle']);
  click(a);
  assert.deepEqual(hiddenBlocks(el), ['text a1 needle'], 'inner fold survives the outer unfold');
  assert.equal(a1.querySelector('.heading-fold-btn').getAttribute('aria-expanded'), 'false');
  assert.equal(a.querySelector('.heading-fold-btn').getAttribute('aria-expanded'), 'true');
});

test('内容自带的 hidden 不归折叠管：展开后它还是 hidden', async () => {
  const el = await makeBubble('## A\n\ntext a\n\n## B\n\ntext b');
  const [a] = headings(el);
  a.nextElementSibling.hidden = true; // e.g. a renderer's own hidden block
  const bText = headings(el)[1].nextElementSibling;
  click(a);
  assert.equal(bText.hidden, false, 'section B untouched');
  click(a);
  assert.equal(a.nextElementSibling.hidden, true, 'still hidden — not ours to reveal');
  assert.equal(a.nextElementSibling.hasAttribute('data-fold-hidden'), false);
});

test('标题里的链接各走各的：点链接不折叠', async () => {
  const el = await makeBubble('## See <a href="https://example.com">docs</a>\n\ntext a');
  const [a] = headings(el);
  click(a.querySelector('a'));
  assert.deepEqual(hiddenBlocks(el), []);
  click(a); // the heading text itself toggles
  assert.deepEqual(hiddenBlocks(el), ['text a']);
});

test('在标题上拖选文字（抬起时落在标题上）不算点击，不折叠', async () => {
  const el = await makeBubble('## A heading\n\ntext a');
  const [a] = headings(el);
  const sel = document.getSelection();
  const range = document.createRange();
  range.setStart(a.lastChild, 0);
  range.setEnd(a.lastChild, 4);
  sel.removeAllRanges();
  sel.addRange(range);
  click(a.lastChild);
  assert.deepEqual(hiddenBlocks(el), [], 'selection drag is not a toggle');
  sel.removeAllRanges(); // a plain click collapsed the selection on mousedown
  click(a.lastChild);
  assert.deepEqual(hiddenBlocks(el), ['text a']);
});

test('普通点击留下的是折叠光标（选区还在、rangeCount 为 1）：照样切换', async () => {
  const el = await makeBubble('## A heading\n\ntext a');
  const [a] = headings(el);
  // A real browser's plain click leaves a COLLAPSED range at the press point.
  // jsdom's default selection has no range at all, so the test above only
  // ever proves the `rangeCount === 0` clause, never `isCollapsed`.
  const sel = document.getSelection();
  const range = document.createRange();
  range.setStart(a.lastChild, 2);
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
  assert.equal(sel.rangeCount, 1, 'precondition: a selection exists');
  assert.equal(sel.isCollapsed, true, 'precondition: it is a caret');
  click(a.lastChild);
  assert.deepEqual(hiddenBlocks(el), ['text a'], 'a caret is not a drag');
});

test('键盘路径：按钮上的 click（Enter/Space）只切换一次', async () => {
  const el = await makeBubble();
  const [a] = headings(el);
  const btn = a.querySelector('.heading-fold-btn');
  btn.click(); // bubbles from the button to the heading — one handler
  assert.equal(btn.getAttribute('aria-expanded'), 'false', 'toggled exactly once (not back)');
  assert.deepEqual(hiddenBlocks(el), ['text a', 'H3:A1', 'text a1 needle']);
});

test('只有附件跟着的末尾标题不可折叠（没有可收起的内容）', async () => {
  const el = await makeBubble('## A\n\ntext a\n\n## C');
  const [a, c] = headings(el);
  assert.equal(c.querySelector('.heading-fold-btn'), null);
  click(c);
  assert.deepEqual(hiddenBlocks(el), []);
  assert.equal(a.querySelector('.heading-fold-btn').getAttribute('aria-expanded'), 'true');
});

// ─── reveal (in-panel search) ──────────────────────────────────────────────
test('revealFolded：展开所有盖住该节点的折叠，别的折叠原样保留', async () => {
  const el = await makeBubble();
  const [a, a1, b] = headings(el);
  click(a1);
  click(a);
  click(b);
  assert.deepEqual(hiddenBlocks(el), ['text a', 'H3:A1', 'text a1 needle', 'text b needle']);
  const inA1 = a1.nextElementSibling.querySelector('p') || a1.nextElementSibling;
  revealFolded(inA1);
  assert.deepEqual(hiddenBlocks(el), ['text b needle'], 'A and A1 unfolded, B stays folded');
});

test('拖选从标题开始、伸到标题外面结束：抬起点落在标题上也不折叠', async () => {
  const el = await makeBubble('## A heading\n\ntext a');
  const [a] = headings(el);
  const sel = document.getSelection();
  const range = document.createRange();
  range.setStart(a.lastChild, 0);
  range.setEnd(el.querySelector('p').firstChild, 2); // the drag runs on into the paragraph
  sel.removeAllRanges();
  sel.addRange(range);
  click(a.lastChild);
  assert.deepEqual(hiddenBlocks(el), [], 'only ONE end of the selection is in the heading — still a drag, not a click');
  sel.removeAllRanges();
  click(a.lastChild);
  assert.deepEqual(hiddenBlocks(el), ['text a'], 'a plain click toggles');
});

test('揭示后面一节里的命中：前面折叠着的节原样保留', async () => {
  const el = await makeBubble();
  const [a, , b] = headings(el);
  click(a);
  click(b);
  revealFolded(b.nextElementSibling);
  assert.deepEqual(hiddenBlocks(el), ['text a', 'H3:A1', 'text a1 needle'], 'B is opened; A is a different section and stays folded');
});

test('揭示的目标是内层标题自己：外层展开，内层保持折叠', async () => {
  const el = await makeBubble();
  const [a, a1] = headings(el);
  click(a1);
  click(a);
  revealFolded(a1); // e.g. a 目录 jump, or a search hit in the heading text
  assert.equal(a1.hidden, false, 'the outer fold opened');
  assert.deepEqual(hiddenBlocks(el), ['text a1 needle'], 'the inner fold is the user\'s own — restored, not cleared');
});

test('揭示平级一节的标题：前面折叠着的平级节不含它，保持折叠', async () => {
  const el = await makeBubble(['# Top', '## A', 'text a', '## B needle', 'text b', '## C'].join('\n\n'));
  const [top, a, b] = headings(el);
  click(a);
  click(top);
  assert.deepEqual(hiddenBlocks(el), ['H2:A', 'text a', 'H2:B needle', 'text b', 'H2:C']);
  revealFolded(b); // a search hit on the heading text of the NEXT sibling section
  assert.equal(b.hidden, false, 'Top opened');
  assert.deepEqual(hiddenBlocks(el), ['text a'], "A's section ends where B starts — B is not inside it, A stays folded");
});

test('标题是气泡的第一个子元素（没有来源标签）：揭示照样生效', async () => {
  const el = await makeBubble('## A\n\ntext a');
  el.querySelector('.msg-provider').remove();
  assert.equal(el.firstElementChild.tagName, 'H2');
  const [a] = headings(el);
  click(a);
  revealFolded(a.nextElementSibling);
  assert.deepEqual(hiddenBlocks(el), []);
});

test('面板搜索：命中落在收起的段落里 → 照样搜得到，跳转时自动展开', async () => {
  document.getElementById('messages').innerHTML = `
    <div class="msg assistant" id="host"></div>
    <div id="msg-search-bar" hidden>
      <input id="msg-search-input" />
      <span id="msg-search-count"></span>
      <button id="msg-search-prev"></button>
      <button id="msg-search-next"></button>
      <button id="msg-search-close"></button>
    </div>`;
  const el = document.getElementById('host');
  el.className = 'msg assistant done';
  el.innerHTML = await renderSafe(MD);
  finishBubble(el);
  const [a, a1, b] = headings(el);
  click(a); // hides "text a1 needle"
  click(b); // hides "text b needle"
  initMsgSearch();
  openMsgSearch();
  const input = document.getElementById('msg-search-input');
  input.value = 'needle';
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 130));
  // Hidden text is still searched (TreeWalker does not skip display:none).
  assert.equal(document.getElementById('msg-search-count').textContent, '1 / 2');
  // The first match lives in section A → A is unfolded to show it; B stays folded.
  assert.equal(a.querySelector('.heading-fold-btn').getAttribute('aria-expanded'), 'true');
  assert.equal(a1.querySelector('.heading-fold-btn').getAttribute('aria-expanded'), 'true');
  assert.ok(document.querySelector('mark.search-highlight-active').textContent === 'needle');
  assert.equal(b.querySelector('.heading-fold-btn').getAttribute('aria-expanded'), 'false', 'not this one yet');
  input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.equal(document.getElementById('msg-search-count').textContent, '2 / 2');
  assert.equal(b.querySelector('.heading-fold-btn').getAttribute('aria-expanded'), 'true', 'next match reveals B');
});

// ─── diagrams inside a folded section ──────────────────────────────────────
test('被折叠藏起来的图（0×0）不重排：markmap 的 ResizeObserver 回调只在有布局尺寸时 fit', () => {
  // 真实扩展实测（2026-12-20）：折叠 → 容器 display:none → RO 报 0×0 →
  // mm.fit() 往每个 <g> 写 translate(NaN,NaN)，一次「折叠/拉宽/展开」探针
  // 刷出 240 条控制台报错（最终状态会被展开后的那次 fit 修正，但噪声是真的）。
  const el = document.createElement('div');
  document.getElementById('messages').appendChild(el);
  let fits = 0;
  const onResize = fitWhenLaidOut(el, () => { fits++; });
  onResize(); // jsdom 没有布局：clientWidth/clientHeight 恒为 0，等价于 hidden
  assert.equal(fits, 0, 'no layout box → nothing to fit');
  Object.defineProperty(el, 'clientWidth', { value: 414, configurable: true });
  onResize();
  assert.equal(fits, 1, 'a visible wrapper still re-fits');
  Object.defineProperty(el, 'clientWidth', { value: 0, configurable: true });
  Object.defineProperty(el, 'clientHeight', { value: 380, configurable: true });
  onResize();
  assert.equal(fits, 2, 'either dimension is enough');
  // 接线：markmap 的观察器必须经过这个包装（ECharts/Mol* 在 0×0 下本身安静，实测无报错）。
  const renderSrc = readFileSync(new URL('../lib/sidepanel/render.js', import.meta.url), 'utf8');
  assert.match(renderSrc, /_observeResize\(wrapper, fitWhenLaidOut\(wrapper, \(\) => mm\.fit\(\)\)\)/);
});

// ─── CSS ──────────────────────────────────────────────────────────────────
test('lockstep：CSS 真的把 hidden 藏起来，并让折叠按钮在悬停/触屏/收起时可见', () => {
  const css = readFileSync(new URL('../sidepanel.css', import.meta.url), 'utf8');
  assert.match(css, /^\[hidden\]\s*\{\s*display:\s*none\s*!important;/m, 'the GLOBAL rule: author display rules must not defeat the hidden attribute');
  // Only the heading-fold block, so a failing diff stays readable.
  const start = css.indexOf('Fold the blocks under a heading');
  // The block ends where the next section (reply TOC, reply-toc.js) begins.
  const fold = css.slice(start, css.indexOf('/* ── Reply table of contents', start));
  assert.ok(start > 0 && fold.length > 300 && fold.length < 2000, 'heading-fold CSS block found');
  assert.match(fold, /\.msg\.assistant > \.heading-foldable\s*\{\s*cursor:\s*pointer;/);
  assert.match(fold, /\.heading-foldable:hover > \.heading-fold-btn,\s*\n\.msg\.assistant \.heading-foldable > \.heading-fold-btn:focus-visible,\s*\n\.msg\.assistant \.is-folded > \.heading-fold-btn\s*\{\s*opacity:\s*1;/);
  assert.match(fold, /@media \(hover: none\)\s*\{\s*\.msg\.assistant \.heading-fold-btn\s*\{\s*opacity:\s*1;/, 'no hover on touch: marker always visible');
  assert.match(fold, /\.heading-fold-btn svg\s*\{[^}]*transform:\s*rotate\(180deg\);/, '▾ open');
  assert.match(fold, /\.is-folded > \.heading-fold-btn svg\s*\{\s*transform:\s*rotate\(90deg\);/, '▸ folded');
});

// ─── a reply the user collapsed ────────────────────────────────────────────
test('expandCollapsedReply：展开节点所在的收起回复，嵌得再深也算；别的收起回复不动；没什么可展开时不声不响', () => {
  const host = document.createElement('div');
  host.className = 'msg assistant done collapsed';
  host.innerHTML = '<details class="think-block"><div class="think-body"><p>deep</p></div></details>';
  const other = document.createElement('div');
  other.className = 'msg assistant done collapsed';
  document.body.append(host, other);
  expandCollapsedReply(host.querySelector('p')); // deep inside the reply
  assert.equal(host.classList.contains('collapsed'), false, 'the reply around the node is expanded');
  assert.equal(other.classList.contains('collapsed'), true, 'another collapsed reply is not touched');
  host.classList.add('collapsed');
  expandCollapsedReply(host); // the reply itself
  assert.equal(host.classList.contains('collapsed'), false);
  expandCollapsedReply(null); // nothing to expand
  const loose = document.createElement('p');
  expandCollapsedReply(loose);
  assert.equal(loose.isConnected, false);
  // Only a REPLY: a folded 追问 card has its own fold button and a saved state —
  // a bare class write here would leave both behind.
  const card = document.createElement('div');
  card.className = 'detail-thread-card collapsed';
  card.innerHTML = '<div class="detail-thread-messages"><p>in a folded card</p></div>';
  document.body.append(card);
  expandCollapsedReply(card.querySelector('p'));
  assert.equal(card.classList.contains('collapsed'), true, 'a folded card is not a collapsed reply');
  card.remove();
  host.remove();
  other.remove();
});
