// test/lib-panel-chrome.test.mjs — 面板附件登记表（lib/sidepanel/panel-chrome.js）。
//
// 表里每一行，读气泡的几条路径都按它说的做。测试直接读表搭 DOM：登记一个新
// 附件，表驱动的几条自动覆盖它——不用再往哪份正则清单里补一个类名。真实排版下
// 复制出来的文字长什么样（换行、追问卡在气泡里的落点）由真实扩展探针量；这里
// 钉的是「哪条路径认得哪些类」。

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body><main id="messages" class="messages"></main></body></html>', {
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

const { PANEL_CHROME, isPanelChrome, SEARCH_SKIP, ANCHOR_SKIP } = await import('../lib/sidepanel/panel-chrome.js');
const { setHeadingFolded } = await import('../lib/sidepanel/heading-fold.js');
const { bubbleCopyText } = await import('../lib/sidepanel/render.js');
const { stripCopyChrome } = await import('../lib/sidepanel/math-copy.js');
const { initMsgSearch } = await import('../lib/sidepanel/msg-search.js');

const MARK = 'zqchrome';
const BODY = 'the reply body';

/** A structure that `sel` matches, with `text` in its innermost element:
 *  '.a' → <div class=a>; '.a > b' / '.a b' → the parent, then the child. */
function piece(sel, text) {
  let root = null, node = null;
  for (const part of sel.split(/\s*>\s*|\s+/)) {
    const [, tag, classes] = part.match(/^([a-z]+)?((?:\.[\w-]+)*)$/);
    const el = document.createElement(tag || 'div');
    el.className = classes.replace(/\./g, ' ').trim();
    if (root) node.appendChild(el); else root = el;
    node = el;
  }
  node.textContent = text;
  return root;
}
const of = (role) => PANEL_CHROME.filter((row) => row[role]);
/** The element a row's selector names inside what `piece` built: the root itself, or its innermost child. */
const named = (sel, root) => (root.matches(sel) ? root : root.querySelector(sel));

/** A finished reply: a heading, its body, whatever `add` appends, a tail. */
function bubbleWith(add) {
  const el = document.createElement('div');
  el.className = 'msg assistant';
  el.innerHTML = `<h2>Section</h2><p>${BODY}</p><p>tail</p>`;
  add(el, el.lastElementChild);
  document.getElementById('messages').appendChild(el);
  return el;
}

beforeEach(() => { document.getElementById('messages').innerHTML = ''; });

// The search bar (sidepanel.html), opened for one query: initMsgSearch runs
// once per bar, the 120ms debounce is flushed by waiting it out.
function mountSearchBar() {
  document.body.insertAdjacentHTML('beforeend', `
    <div id="msg-search-bar" hidden>
      <input id="msg-search-input" />
      <span id="msg-search-count"></span>
      <button id="msg-search-prev"></button>
      <button id="msg-search-next"></button>
      <button id="msg-search-close"></button>
    </div>`);
  initMsgSearch();
  return document.getElementById('msg-search-bar');
}
async function typeQuery(q) {
  const input = document.getElementById('msg-search-input');
  input.value = q;
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 130));
}

// ─── the table itself ───────────────────────────────────────────────────────
test('表本身：一个附件一行、选择器没有拼错（搭出来的元素确实匹配它），isPanelChrome 认得每一行', () => {
  const sels = PANEL_CHROME.map((row) => row.sel);
  assert.equal(new Set(sels).size, sels.length, 'one row per piece');
  for (const row of PANEL_CHROME) {
    const inner = named(row.sel, piece(row.sel, 'x'));
    assert.ok(inner, `${row.sel}: the structure it names exists`);
    assert.ok(isPanelChrome(inner), `${row.sel}: is panel chrome — the sibling walks skip it`);
  }
  for (const tag of ['div', 'p', 'details', 'summary']) {
    const el = document.createElement(tag);
    el.className = 'msg assistant';
    assert.equal(isPanelChrome(el), false, `a message is never chrome (<${tag} class="msg assistant">)`);
  }
  assert.equal(isPanelChrome(null), false);
});

test('表自身的约束：能当气泡直接子元素的附件，折叠必须保留它', () => {
  // 注册一个新附件时若忘了写 fold，这条会红：要么补上 fold，要么确认它永远不会
  // 出现在气泡的顶层，把它登记进下面两张表之一并写明原因。
  const neverTopLevel = new Set([
    '.think-block > summary', '.code-copy-btn', '.think-copy-btn', '.mermaid-toolbar',
    '.mermaid-err-copy', '.mermaid-err-fix', '.mermaid-error summary', '.err-more summary', // inside a block of content
  ]);
  const foldedWithItsSection = new Set(['.think-block']); // the reply's own flow
  const notInABubble = new Set(['.outline-rail']); // a child of #messages, never of a bubble
  for (const row of PANEL_CHROME) {
    if (row.fold) continue;
    assert.ok(neverTopLevel.has(row.sel) || foldedWithItsSection.has(row.sel) || notInABubble.has(row.sel),
      `${row.sel}: a fold may hide it — register it in one of the three sets here, with the reason`);
  }
});

// ─── each reader, for every row ─────────────────────────────────────────────
test('追问卡锚点：表里标了 notAnchor 的每一行都不当锚点（ANCHOR_SKIP 由表导出）；正文块照常是候选', () => {
  // 带文字、又排在回复顶部的附件：回复里恰好有个标题叫「目录」时，按文字找锚点会先碰到
  // 目录那一行，卡片被提到回复顶部（lib-detail-thread-persist 有行为用例）。
  const rows = of('notAnchor');
  assert.deepEqual(rows.map((row) => row.sel), ['.msg-provider', '.reply-toc-row'],
    'the two text-carrying rows at the top of a reply — nothing else: a think block is content and stays a candidate');
  for (const row of rows) {
    assert.ok(named(row.sel, piece(row.sel, 'x')).matches(ANCHOR_SKIP), `${row.sel}: never an anchor`);
  }
  assert.equal(ANCHOR_SKIP.split(', ').length, rows.length, 'ANCHOR_SKIP is read off the table, nowhere else');
  for (const tag of ['p', 'h2', 'ul', 'li', 'details', 'pre']) {
    const el = document.createElement(tag);
    el.className = 'think-block';
    assert.equal(el.matches(ANCHOR_SKIP), false, `<${tag}> is content: an anchor candidate`);
  }
});

test('折叠：表里标了 fold 的每一行，收起标题时都留在原处；周围的内容照常收起', () => {
  const kept = of('fold');
  assert.ok(kept.length >= 15, 'precondition: the table has fold rows');
  const el = bubbleWith((b, tail) => kept.forEach((row) => tail.before(piece(row.sel, MARK))));
  setHeadingFolded(el.querySelector('h2'), true);
  for (const row of kept) {
    assert.equal(el.querySelector(row.sel).hidden, false, `${row.sel}: a fold never hides panel chrome`);
  }
  assert.deepEqual([...el.querySelectorAll('p')].map((p) => p.hidden), [true, true], 'the content around them is folded');
});

test('折叠：回复自带的思考块跟着它所在的节一起收起（它是行文，不是附件）', () => {
  const el = bubbleWith((b, tail) => tail.before(piece('.think-block', MARK)));
  setHeadingFolded(el.querySelector('h2'), true);
  assert.equal(el.querySelector('.think-block').hidden, true);
});

test('复制兜底：表里标了 copy 的每一行都不进「复制」的文字，正文照常进', () => {
  const el = bubbleWith((b, tail) => PANEL_CHROME.forEach((row) => tail.after(piece(row.sel, `${MARK}:${row.sel}`))));
  const text = bubbleCopyText(el);
  assert.ok(text.includes(BODY) && text.includes('tail'), 'the reply itself is copied');
  for (const row of of('copy')) {
    assert.ok(!text.includes(`${MARK}:${row.sel}`), `${row.sel}: the copy button's fallback must not carry it`);
  }
});

test('复制兜底：出错回复的正文、模型自产的 <details> 是内容，照常进', () => {
  const el = bubbleWith((b, tail) => {
    tail.after('<div class="err-detail">HTTP 429: rate limited</div>', '<details><summary>model summary</summary><p>model detail</p></details>');
  });
  const text = bubbleCopyText(el);
  assert.match(text, /HTTP 429: rate limited/);
  assert.match(text, /model summary/);
  assert.match(text, /model detail/);
});

test('选区复制：表里标了 select 的每一行都不进片段；思考块只去标题、正文留下', () => {
  const frag = document.createElement('div');
  frag.innerHTML = `<p>${BODY}</p>`;
  PANEL_CHROME.forEach((row) => frag.appendChild(piece(row.sel, `${MARK}:${row.sel}`)));
  stripCopyChrome(frag);
  assert.ok(frag.textContent.includes(BODY), 'the selection itself is kept');
  for (const row of of('select')) {
    assert.ok(!frag.textContent.includes(`${MARK}:${row.sel}`), `${row.sel}: the selected fragment must not carry it`);
  }
  const think = piece('.think-block', '');
  think.innerHTML = '<summary>Thought process</summary><div>reasoning the user selected</div>';
  frag.appendChild(think);
  stripCopyChrome(frag);
  assert.ok(!frag.textContent.includes('Thought process'), 'the think header is chrome');
  assert.ok(frag.textContent.includes('reasoning the user selected'), 'the reasoning is what the user selected');
});

test('搜索：表里标了 search 的每一行，面板搜索都不碰它的文字；别的照常搜得到', async () => {
  const bar = mountSearchBar();
  // One reply per row, each with the query in its body and in the piece. The
  // walker skips what SEARCH_SKIP (plus the two non-chrome safety exclusions)
  // covers — read off the same structure the walker meets.
  const skipped = PANEL_CHROME.map((row, i) => {
    // A row whose search cell names one part (the think header) is built as that part.
    const target = row.search === 1 ? row.sel : row.search || row.sel;
    const el = document.createElement('div');
    el.className = 'msg assistant';
    el.innerHTML = `<p>${MARK} body ${i}</p>`;
    const p = piece(target, `${MARK} piece ${i}`);
    el.appendChild(p);
    document.getElementById('messages').appendChild(el);
    return !!named(target, p).closest(`${SEARCH_SKIP}, svg, .katex`);
  });
  await typeQuery(MARK);
  assert.equal(document.querySelectorAll('p mark').length, PANEL_CHROME.length, 'every body is searched');
  PANEL_CHROME.forEach((row, i) => {
    const marked = document.getElementById('messages').children[i].querySelector(':scope > :not(p) mark') !== null;
    assert.equal(marked, !skipped[i], `${row.sel}: ${skipped[i] ? 'never searched' : 'searched like the reply'}`);
    if (row.search) assert.equal(marked, false, `${row.sel}: the table's search column decides`);
  });
  bar.remove();
});

test('搜索：思考块只有标题是附件，正文是模型写的内容，照常搜得到', async () => {
  // The row's search cell names ONE part (the summary) on purpose: the body is
  // the reply. A row that skips the whole block makes the reasoning unfindable.
  const bar = mountSearchBar();
  document.getElementById('messages').innerHTML =
    `<div class="msg assistant"><details class="think-block"><summary>${MARK} header</summary><div class="think-body">${MARK} reasoning</div></details></div>`;
  await typeQuery(MARK);
  const think = document.querySelector('.think-block');
  assert.equal(think.querySelector('summary mark'), null, 'the header is panel chrome');
  assert.ok(think.querySelector('.think-body mark'), 'the reasoning is searched like the reply');
  bar.remove();
});
