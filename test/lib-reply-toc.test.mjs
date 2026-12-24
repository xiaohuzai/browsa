// test/lib-reply-toc.test.mjs — 回复目录：带 3 个及以上标题的回复有一个「目录」
// 入口，点开是本文标题列表，点一项跳过去（lib/sidepanel/reply-toc.js，2026-12-20）。
//
// jsdom 没有 Popover API 也没有布局。模块只走原生 Popover（清单下限 Chrome 116
// 自带，没有降级路径），所以这里用一段垫片替浏览器把它提供的三样东西补上：
// showPopover/hidePopover、:popover-open 状态、点 [popovertarget] 按钮时的开合
// （toggle 事件同样排成任务再发）——
// 单测跑的就是产品那一条路径。真实浮层的位置、键盘与外点关闭由真实扩展探针验证。

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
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
const scrollCalls = [];
dom.window.Element.prototype.scrollIntoView = function (opts) { scrollCalls.push([this, opts]); };
const tick = () => new Promise((r) => setTimeout(r, 0));
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

// ─── the browser's part of the Popover API ──────────────────────────────────
// toggle 事件和浏览器一样排成一个任务再发（所以「开着」是立刻可见的，而 didOpen /
// didClose 晚一步才到——模块里「关闭时同步摘监听」防的正是这一步）。
const shown = new WeakSet();
const fireToggle = (el, newState) => {
  setTimeout(() => {
    if ((newState === 'open') !== shown.has(el)) return; // superseded before the task ran
    const ev = new dom.window.Event('toggle');
    Object.defineProperty(ev, 'newState', { value: newState });
    el.dispatchEvent(ev);
  }, 0);
};
dom.window.HTMLElement.prototype.showPopover = function () {
  if (shown.has(this)) return;
  shown.add(this);
  this.querySelector('[autofocus]')?.focus(); // autofocus runs on show
  fireToggle(this, 'open');
};
dom.window.HTMLElement.prototype.hidePopover = function () {
  if (!shown.has(this)) return;
  shown.delete(this);
  fireToggle(this, 'closed');
};
const realMatches = dom.window.HTMLElement.prototype.matches;
dom.window.HTMLElement.prototype.matches = function (sel) {
  return sel === ':popover-open' ? shown.has(this) : realMatches.call(this, sel);
};
// A click on the invoker toggles its popover (the popovertarget attribute).
document.addEventListener('click', (e) => {
  const invoker = e.target.closest?.('[popovertarget]');
  const target = invoker && document.getElementById(invoker.getAttribute('popovertarget'));
  if (!target) return;
  if (shown.has(target)) target.hidePopover(); else target.showPopover();
});

const { renderSafe, finishBubble } = await import('../lib/sidepanel/render.js');
const { applyReplyToc, closeToc, tocPlacement, currentHeadingIndex, TOC_MIN_HEADINGS } = await import('../lib/sidepanel/reply-toc.js');
const { setHeadingFolded } = await import('../lib/sidepanel/heading-fold.js');

const MD = [
  '开场白。',
  '## 一、背景\n\n背景内容。\n\n### 1.1 细节\n\n细节内容。\n\n',
  '## 二、方法\n\n方法内容。\n\n',
  '## 三、结论\n\n结论内容。',
].join('\n');

/** A finished reply rendered from `md`; `provider` adds the source label. */
async function makeBubble(md = MD, { provider = 'Mock · mock-model' } = {}) {
  document.body.innerHTML = '<main id="messages" class="messages"></main>';
  const el = document.createElement('div');
  el.className = 'msg assistant done';
  document.getElementById('messages').appendChild(el);
  el.innerHTML = await renderSafe(md);
  if (provider) el.insertAdjacentHTML('afterbegin', `<span class="msg-provider">${provider}</span>`);
  finishBubble(el);
  return el;
}
const chipOf = (el) => el.querySelector('.reply-toc-btn');
const pop = () => document.getElementById('browsa-reply-toc');
const isOpen = () => pop()?.matches(':popover-open') === true;
const click = (node) => node.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
const headingsOf = (el) => [...el.children].filter((c) => /^H[1-6]$/.test(c.tagName));
const rect = (o) => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, ...o });

beforeEach(() => { scrollCalls.length = 0; });
/** The module times its scroll-close grace period with performance.now(). The
 * virtual clock starts at the next whole millisecond after the real reading —
 * never before it (a stamp taken from the real clock earlier in the test,
 * `openedAt` on click, must not land in the virtual future or the grace period
 * never ends) and whole (a fractional start makes `start + 300 - start` come
 * out at 299.99999999999994, a millisecond short of the grace period). */
const withClock = async (fn) => {
  const orig = performance.now;
  let now = Math.ceil(performance.now());
  performance.now = () => now;
  try { await fn((ms) => { now += ms; }); } finally { performance.now = orig; }
};

// ─── placement arithmetic ──────────────────────────────────────────────────
test('tocPlacement：贴着入口下方；左右夹进视口；下方没地方就往上翻', () => {
  const vw = { width: 460, height: 900 };
  const mid = rect({ left: 120, right: 190, top: 200, bottom: 216 });
  assert.deepEqual(tocPlacement(mid, vw), { left: 120, top: 220, bottom: null, maxHeight: 480 });
  // 8px 视口边距，宽度不超过 视口-16
  assert.equal(tocPlacement(rect({ left: 2, top: 50, bottom: 66 }), vw).left, 8);
  const narrow = tocPlacement(rect({ left: 150, top: 50, bottom: 66 }), { width: 340, height: 900 });
  assert.deepEqual([narrow.left, narrow.top, narrow.bottom], [12, 70, null], 'narrow panel: clamped to the right edge');
  // 上下一样宽（各 210px）：不算「上方更宽」，仍向下开
  const tie = tocPlacement(rect({ left: 20, top: 222, bottom: 238 }), { width: 460, height: 460 });
  assert.deepEqual([tie.top, tie.bottom, tie.maxHeight], [242, null, 210], 'equal room above and below → down');
  // 入口贴底：下方只剩 80px，上方很多 → 向上翻，底边贴入口上方
  const low = rect({ left: 20, top: 808, bottom: 824 });
  assert.deepEqual(tocPlacement(low, vw), { left: 20, top: null, bottom: 900 - 808 + 4, maxHeight: 480 });
  // 上下都挤：挑宽的那一边（上 88px > 下 72px → 向上），高度下限 96px
  const squeezed = tocPlacement(rect({ left: 20, top: 100, bottom: 116 }), { width: 460, height: 200 });
  assert.deepEqual([squeezed.top, squeezed.bottom, squeezed.maxHeight], [null, 104, 96]);
  // 入口靠顶、下方不到 480 但够用：仍向下，高度按实际可用空间
  const high = tocPlacement(rect({ left: 20, top: 20, bottom: 36 }), { width: 460, height: 200 });
  assert.deepEqual([high.top, high.bottom, high.maxHeight], [40, null, 152]);
});

test('落位看列表要多少地方，不是死门槛：下方放不下且上方更宽才向上翻', () => {
  const vw = { width: 460, height: 900 };
  // 入口贴着消息区底边——面板下方还有约 150px 的输入区，所以下方「剩」184px
  const low = rect({ left: 129, top: 687, bottom: 704 });
  const six = 14 + 31 * 6; // what a 6-heading list asks for
  assert.deepEqual(tocPlacement(low, vw, six), { left: 129, top: null, bottom: 900 - 687 + 4, maxHeight: 480 }, 'a 6-heading list (≈200px) does not fit in 184px and there is far more room above → up');
  assert.equal(tocPlacement(low, vw, 14 + 31 * 3).top, 708, 'a 3-heading list fits below → down');
  assert.equal(tocPlacement(low, vw, 184).top, 708, 'fitting exactly counts as fitting');
  assert.deepEqual([tocPlacement(low, vw, six).bottom, tocPlacement(low, vw, six).maxHeight], [217, 480]);
  // 上下都放不下（矮窗口）：挑宽的那一边
  const short = { width: 460, height: 360 };
  const cramped = tocPlacement(rect({ left: 129, top: 150, bottom: 167 }), short, six);
  assert.deepEqual([cramped.top, cramped.bottom, cramped.maxHeight], [171, null, 181], 'below 181px vs above 138px → stay below, as tall as the room there');
  const flipped = tocPlacement(rect({ left: 129, top: 180, bottom: 197 }), short, six);
  assert.deepEqual([flipped.top, flipped.bottom, flipped.maxHeight], [null, 360 - 180 + 4, 168], 'below 151px vs above 168px → up, as tall as the room there');
});

// ─── wiring ────────────────────────────────────────────────────────────────
test('finishBubble：3 个及以上标题的回复有「目录」入口，不足 3 个没有', async () => {
  const el = await makeBubble();
  const chip = chipOf(el);
  assert.ok(chip, 'reply with 4 headings gets the chip');
  assert.equal(chip.tagName, 'BUTTON');
  assert.equal(chip.type, 'button');
  assert.equal(chip.getAttribute('popovertarget'), 'browsa-reply-toc', 'native Popover API invocation (light dismiss, Esc, aria-expanded)');
  assert.equal(chip.getAttribute('role'), null, 'no menu role is promised');
  assert.equal(chip.getAttribute('aria-haspopup'), null, '…so aria-haspopup must not be claimed');
  assert.equal(chip.textContent, 'Contents');
  assert.equal(chip.querySelector('svg')?.getAttribute('aria-hidden'), 'true', 'the icon is decorative: the control names itself');
  assert.match(chip.getAttribute('aria-label'), /\d+ headings/, '…with the heading count, which the visible label does not carry');
  assert.ok(chip.querySelector('span').textContent === 'Contents', 'the visible label is a text node, not CSS-generated content (WCAG F87)');
  assert.match(chip.getAttribute('aria-label'), /4 headings/);
  assert.equal(chip.title, chip.getAttribute('aria-label'));
  // Headings become addressable + focusable jump targets, with OUR ids.
  const ids = headingsOf(el).map((h) => h.id);
  assert.deepEqual(new Set(ids).size, 4);
  assert.ok(ids.every((id) => /^rtoc-\d+$/.test(id)));
  assert.ok(headingsOf(el).every((h) => h.tabIndex === -1));
  assert.equal(el.classList.contains('has-reply-toc'), true, 'state for CSS is a stamped class, never :has() on the bubble');
  assert.equal(el.classList.contains('has-open-card'), false);

  const few = await makeBubble('## 只有两个\n\n内容。\n\n## 标题\n\n内容。');
  assert.equal(chipOf(few), null);
  assert.equal(few.querySelector('.reply-toc-row'), null, 'no chip row without a chip');
  assert.equal(few.classList.contains('has-reply-toc'), false, '…and no stale state class either');
  assert.equal(TOC_MIN_HEADINGS, 3);
  assert.equal(pop(), null, 'the shared popover is only built on first use');
});

test('finishBubble 重复调用不重复装入口；标题变少后入口撤掉', async () => {
  const el = await makeBubble();
  finishBubble(el);
  finishBubble(el);
  assert.equal(el.querySelectorAll('.reply-toc-btn').length, 1);
  // A re-render wipes innerHTML; the site then re-adds the label (a fresh span)…
  el.innerHTML = await renderSafe('## 只有一个\n\n内容。');
  const label = document.createElement('span');
  label.className = 'msg-provider';
  el.prepend(label);
  finishBubble(el);
  assert.equal(chipOf(el), null, 're-rendered below the threshold → chip removed');
  assert.equal(el.querySelector('.reply-toc-row'), null, '…and its row with it: no empty sticky plate is left behind');
  assert.equal(el.classList.contains('has-reply-toc'), false);
});

test('标题就地变少（气泡没有被整体重画）：入口连同行容器一起撤掉，不留一条空的吸顶行', async () => {
  // 整体重画（innerHTML）会连行一起清掉，量不出「撤入口时漏撤行」；这里只动标题。
  const el = await makeBubble();
  for (const h of headingsOf(el).slice(2)) { h.nextElementSibling?.remove(); h.remove(); } // 4 个标题 → 2 个
  assert.equal(el.querySelectorAll('.reply-toc-btn').length, 1, 'precondition: the row is still in the bubble before the wrap-up');
  finishBubble(el);
  assert.equal(el.querySelector('.reply-toc-btn'), null, 'below the threshold → chip removed');
  assert.equal(el.querySelector('.reply-toc-row'), null, '…and its row with it: no empty sticky plate is left behind');
  assert.equal(el.classList.contains('has-reply-toc'), false);
});

test('入口独占一行（.reply-toc-row），紧跟在来源标签之下，不骑在铭牌那一行上；没有标签时这一行是气泡第一个子元素', async () => {
  // 2026-12-21 用户：「目录和对应的 AI 不在一行最好」。真实扩展实测（面板宽 360px）：
  // 入口骑在铭牌行上时，"Agent Bridge · codex" 之后它离操作栏的五个图标只剩 3px；
  // 铭牌再长一点（"Agent Bridge · gpt-5.2-codex-max"）它整个压在图标下面——悬停时
  // 点入口点到的是图标（入口正中心是「删除」：第一下进入确认删除，再点一下回复就没了），
  // 触屏上操作栏常显，入口再也点不到。
  const withLabel = await makeBubble();
  const chip = chipOf(withLabel);
  const row = chip.closest('.reply-toc-row');
  assert.ok(row, 'the chip has a row of its own');
  assert.equal(row.parentElement, withLabel, 'a direct child of the bubble — what the sticky rule and the heading fold keep target');
  assert.equal(chip.parentElement, row);
  assert.deepEqual([...withLabel.children].slice(0, 2).map((c) => c.className), ['msg-provider', 'reply-toc-row'], 'the label line first, the chip row right under it');
  const label = withLabel.querySelector('.msg-provider');
  assert.equal(label.contains(chip), false, 'the chip is no part of the label line');
  assert.equal(label.textContent, 'Mock · mock-model', 'the label is only the label');
  assert.equal(label.hasAttribute('data-toc'), false, 'the label is not made sticky — only the chip row is');
  assert.equal(row.childElementCount, 1, 'the row holds the chip and nothing else');
  const noLabel = await makeBubble(MD, { provider: '' });
  assert.equal(noLabel.querySelector('.msg-provider'), null);
  assert.equal(noLabel.firstElementChild, chipOf(noLabel).closest('.reply-toc-row'), 'no label → the row opens the bubble');
});

test('来源标签晚于 finishBubble 才到（主聊天 DONE 的顺序）：标签加在最前面，自然落在入口那一行上方', async () => {
  const el = await makeBubble(MD, { provider: '' });
  const row = chipOf(el).closest('.reply-toc-row');
  assert.equal(el.firstElementChild, row, 'the row stands alone before the label exists');
  // …and addProviderChip — the one function every label goes through — prepends the label.
  const { addProviderChip } = await import('../lib/sidepanel/turn-chrome.js');
  addProviderChip(el, 'Mock');
  assert.deepEqual([...el.children].slice(0, 2).map((c) => c.className), ['msg-provider', 'reply-toc-row'], 'label first, row under it — no re-homing step needed');
  assert.equal(chipOf(el).parentElement, row, '…the chip was neither rebuilt nor moved');
  assert.equal(row.childElementCount, 1);
  // The order is a rule of applyReplyToc, not an accident of who prepends where:
  // a label that somehow lands BELOW the row goes back above it.
  const stray = el.querySelector('.msg-provider');
  row.after(stray);
  assert.equal(stray.previousElementSibling, row, 'precondition: the label ended up under the row');
  applyReplyToc(el);
  assert.equal(row.previousElementSibling, stray, 'the row is put back right under the label');
  assert.equal(el.querySelectorAll('.reply-toc-row').length, 1);
  assert.match(read('../lib/sidepanel/render.js'), /applyHeadingFolds\(el\);\n\s*\/\/[^\n]*\n\s*applyReplyToc\(el\);\n\}/, 'finishBubble tail: after the fold, on the final heading list');
});

test('行容器还在、入口却不在了（被别的路径清空）：重新装一个入口进这一行，不抛错、不重复', async () => {
  // 幂等：applyReplyToc 只认「这一行」。行在而入口不在时不能对着空行取子元素。
  const el = await makeBubble();
  const row = chipOf(el).closest('.reply-toc-row');
  chipOf(el).remove();
  finishBubble(el); // → applyReplyToc
  assert.equal(row.parentElement, el, 'the row is kept');
  assert.equal(row.querySelectorAll('.reply-toc-btn').length, 1, 'one chip, back in its row');
  assert.equal(el.querySelectorAll('.reply-toc-btn').length, 1);
  assert.equal(chipOf(el).getAttribute('popovertarget'), 'browsa-reply-toc');
  assert.match(chipOf(el).getAttribute('aria-label'), /4 headings/, '…with its label set again');
});

test('宿主回复里有一张展开的追问卡 → 目录行不吸顶（.has-open-card）；卡片折叠或移除后恢复', async () => {
  const el = await makeBubble();
  const messages = document.getElementById('messages');
  const pinned = () => el.classList.contains('has-open-card');
  const settle = () => new Promise((r) => setTimeout(r, 20)); // the sync is queued per animation frame
  assert.equal(pinned(), false, 'no card → the row may pin');
  // The card opens on a click: the sync follows any click (capture, so it never depends on the card's own handlers).
  const card = document.createElement('div');
  card.className = 'detail-thread-card';
  el.appendChild(card);
  await settle();
  assert.equal(pinned(), false, 'nothing has synced yet');
  document.body.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  await settle();
  assert.equal(pinned(), true, 'open card in the bubble → row un-pinned');
  // Folding toggles a class on the card — the scroll hook is the safety net for paths that are not clicks.
  card.classList.add('collapsed');
  messages.dispatchEvent(new dom.window.Event('scroll'));
  await settle();
  assert.equal(pinned(), false, 'a FOLDED card is short: the row may pin again');
  card.classList.remove('collapsed');
  messages.dispatchEvent(new dom.window.Event('scroll'));
  await settle();
  assert.equal(pinned(), true);
  card.remove();
  document.body.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  await settle();
  assert.equal(pinned(), false, 'card closed (removed) → row pins again');
  // A card that is already there when the chip is mounted counts at once: history restore / re-render.
  const open = document.createElement('div');
  open.className = 'detail-thread-card';
  el.appendChild(open);
  applyReplyToc(el);
  assert.equal(pinned(), true);
  open.classList.add('collapsed');
  applyReplyToc(el);
  assert.equal(pinned(), false, 'restored collapsed card → pinned');
});

// ─── open + list ───────────────────────────────────────────────────────────
test('点入口：建出共享浮层，列表按文档顺序、按层级缩进，标出当前位置', async () => {
  const el = await makeBubble();
  // The shim focuses the [autofocus] element on show, as the browser does; the
  // call is recorded here, the real-extension probe asserts activeElement itself.
  const focused = [];
  const origFocus = dom.window.HTMLElement.prototype.focus;
  dom.window.HTMLElement.prototype.focus = function (...args) { focused.push(this); return origFocus.apply(this, args); };
  click(chipOf(el));
  dom.window.HTMLElement.prototype.focus = origFocus;
  const p = pop();
  assert.ok(p, 'shared popover created on first use');
  assert.equal(p.tagName, 'NAV');
  assert.equal(p.getAttribute('popover'), 'auto');
  assert.equal(p.parentElement, document.body, 'body child: nothing clips or scrolls it');
  assert.ok(isOpen(), 'a click on the invoker opens it (the popovertarget attribute)');
  const items = [...p.querySelectorAll('a.reply-toc-item')];
  assert.deepEqual(items.map((a) => a.textContent), ['一、背景', '1.1 细节', '二、方法', '三、结论']);
  assert.deepEqual(items.map((a) => a.style.getPropertyValue('--lvl')), ['0', '1', '0', '0'], 'indent is relative to the highest level present');
  assert.deepEqual(items.map((a) => a.getAttribute('href')), headingsOf(el).map((h) => `#${h.id}`), 'real fragment links');
  assert.equal(p.querySelectorAll('.is-current').length, 1);
  assert.equal(p.querySelector('.is-current'), items[0], 'no layout → first heading is current');
  assert.equal(items[0].getAttribute('aria-current'), 'true', 'visual state mirrored for assistive tech');
  assert.equal(items[1].getAttribute('aria-current'), null);
  assert.equal(p.getAttribute('aria-label'), 'Contents');
  // Focus moves to the current entry: the popover is body's LAST element, so
  // leaving focus on the chip would send Tab into the bubble's own buttons.
  assert.equal(items[0].hasAttribute('autofocus'), true, 'native path: focused when shown');
  assert.equal(items[1].hasAttribute('autofocus'), false);
  assert.deepEqual(focused, [items[0]], 'the current entry is the one focused on show');
});

test('打开时把「当前位置」那一条滚到列表中间（长列表不用自己找）', async () => {
  const el = await makeBubble();
  click(chipOf(el)); // builds the shared popover
  const p = pop();
  closeToc();
  // jsdom has no layout: give the current entry and the list a position and a
  // height. The list is rebuilt on every open, so the position is a rule, not a
  // property on one element.
  const proto = dom.window.HTMLElement.prototype;
  const own = Object.getOwnPropertyDescriptor(proto, 'offsetTop');
  Object.defineProperty(proto, 'offsetTop', { configurable: true, get() { return this.classList.contains('is-current') ? 300 : 0; } });
  Object.defineProperty(p, 'clientHeight', { value: 100, configurable: true });
  try {
    click(chipOf(el)); // reopens → the list is positioned again
    await tick(); // didOpen arrives with the toggle task, as in the browser
    assert.equal(p.scrollTop, 250, 'the current entry, 300px down, lands in the middle of a 100px list');
    Object.defineProperty(proto, 'offsetTop', { configurable: true, get() { return 0; } });
    closeToc();
    click(chipOf(el)); // reopens → positioned again
    await tick();
    assert.equal(p.scrollTop, 0, 'an entry already at the top leaves the list at 0 — never negative, never nudged');
  } finally {
    if (own) Object.defineProperty(proto, 'offsetTop', own); else delete proto.offsetTop;
  }
});

test('追问卡里的回复：按卡片自己的滚动容器判断位置与「滚动即关闭」', async () => {
  document.body.innerHTML = '<main id="messages" class="messages"></main>';
  const card = document.createElement('div');
  card.className = 'detail-thread-card';
  card.innerHTML = '<div class="detail-thread-messages"></div>';
  document.getElementById('messages').appendChild(card);
  const el = document.createElement('div');
  el.className = 'msg assistant done';
  card.querySelector('.detail-thread-messages').appendChild(el);
  el.innerHTML = await renderSafe(MD);
  finishBubble(el);
  click(chipOf(el));
  await tick(); // didOpen (the scroll hook) arrives with the toggle task
  const inner = card.querySelector('.detail-thread-messages');
  const seen = [];
  inner.addEventListener('scroll', () => seen.push('inner'));
  await withClock(async (advance) => {
    advance(300);
    inner.dispatchEvent(new dom.window.Event('scroll'));
  });
  assert.deepEqual(seen, ['inner']);
  assert.equal(isOpen(), false, 'scrolling the CARD closed it');
  document.getElementById('messages').dispatchEvent(new dom.window.Event('scroll'));
});

test('currentHeadingIndex：读到哪里就标到哪（滚动容器上沿 1/4 处之上的最后一个标题）；被折叠藏起的没有位置，跳过', () => {
  const mk = (top, height = 18) => ({ getBoundingClientRect: () => rect({ top, height }) });
  const scroller = { getBoundingClientRect: () => rect({ top: 0, height: 400 }) };
  assert.equal(currentHeadingIndex([mk(-300), mk(50), mk(390), mk(900)], scroller), 1, 'edge = 100 → last heading above it');
  assert.equal(currentHeadingIndex([mk(120), mk(500)], scroller), 0, 'nothing passed yet → first');
  assert.equal(currentHeadingIndex([mk(40), mk(0, 0), mk(80)], scroller), 2, 'a hidden heading (height 0) is never current');
  assert.equal(currentHeadingIndex([mk(-300), mk(100), mk(150)], scroller), 1, 'a heading exactly ON the edge (100) has passed it: the boundary is inclusive');
});

test('点入口时的落位真的按列表高度算：同一个贴底入口，6 项的列表向上翻、3 项的向下开', async () => {
  const SIX = ['一', '二', '三', '四', '五', '六'].map((n) => `## ${n}\n\n内容${n}。`).join('\n\n');
  const el = await makeBubble(SIX);
  const chip = chipOf(el);
  // No layout in jsdom: put the chip 40px above a 900px viewport's transcript bottom.
  chip.getBoundingClientRect = () => rect({ left: 129, right: 180, top: 687, bottom: 704 });
  dom.window.innerWidth = 460; dom.window.innerHeight = 900;
  try {
    click(chip);
    assert.deepEqual([pop().style.top, pop().style.bottom, pop().style.maxHeight], ['auto', '217px', '480px'], '6 headings want 200px and only 184px are below → up, 4px above the chip');
    closeToc();
    const three = await makeBubble('## 甲\n\n一。\n\n## 乙\n\n二。\n\n## 丙\n\n三。');
    chipOf(three).getBoundingClientRect = () => rect({ left: 129, right: 180, top: 687, bottom: 704 });
    click(chipOf(three));
    assert.deepEqual([pop().style.top, pop().style.bottom, pop().style.maxHeight], ['708px', 'auto', '184px'], '3 headings want 107px → they fit below, as tall as the room there');
  } finally { dom.window.innerWidth = 1024; dom.window.innerHeight = 768; }
});

test('触屏的列表行更高（44px）：同一个贴底入口，鼠标下放得下的列表在触屏下向上翻', async () => {
  const el = await makeBubble('## 甲\n\n一。\n\n## 乙\n\n二。\n\n## 丙\n\n三。');
  // 109px of viewport below the chip: 3 rows ask for 14 + 3×31 = 107 (a mouse: fits), 14 + 3×45 = 149 (touch: does not).
  chipOf(el).getBoundingClientRect = () => rect({ left: 129, right: 180, top: 762, bottom: 779 });
  dom.window.innerWidth = 460; dom.window.innerHeight = 900;
  const hadMatchMedia = dom.window.matchMedia;
  dom.window.matchMedia = (q) => ({ matches: q === '(pointer: coarse)', media: q });
  try {
    click(chipOf(el));
    assert.deepEqual([pop().style.top, pop().style.bottom, pop().style.maxHeight], ['auto', '142px', '480px'], 'touch rows are estimated at their real height → up, 4px above the chip');
  } finally {
    if (hadMatchMedia) dom.window.matchMedia = hadMatchMedia; else delete dom.window.matchMedia;
    dom.window.innerWidth = 1024; dom.window.innerHeight = 768;
  }
});

test('浮层记下自己开在入口的哪一侧：向上翻是 top、向下开是 bottom（进场方向跟着触发点，见 sidepanel.css）', async () => {
  const SIX = ['一', '二', '三', '四', '五', '六'].map((n) => `## ${n}\n\n内容${n}。`).join('\n\n');
  const el = await makeBubble(SIX);
  const chip = chipOf(el);
  chip.getBoundingClientRect = () => rect({ left: 129, right: 180, top: 687, bottom: 704 });
  dom.window.innerWidth = 460; dom.window.innerHeight = 900;
  try {
    click(chip);
    assert.equal(pop().dataset.side, 'top', '6 headings near the bottom → up: the list sits above the chip');
    closeToc();
    const three = await makeBubble('## 甲\n\n一。\n\n## 乙\n\n二。\n\n## 丙\n\n三。');
    chipOf(three).getBoundingClientRect = () => rect({ left: 129, right: 180, top: 687, bottom: 704 });
    click(chipOf(three));
    assert.equal(pop().dataset.side, 'bottom', '3 headings → below the chip');
  } finally { dom.window.innerWidth = 1024; dom.window.innerHeight = 768; }
});

// ─── jump ──────────────────────────────────────────────────────────────────
test('点列表项：浮层关闭、滚到该标题、焦点移过去、闪一下', async () => {
  const el = await makeBubble();
  click(chipOf(el));
  const target = headingsOf(el)[2];
  const item = pop().querySelectorAll('a.reply-toc-item')[2];
  const focusCalls = [];
  const realFocus = target.focus.bind(target);
  target.focus = (opts) => { focusCalls.push(opts); realFocus(opts); };
  click(item);
  await tick();
  assert.equal(isOpen(), false, 'popover closed');
  assert.equal(location.hash, '', 'default anchor navigation suppressed (the jump is ours)');
  assert.deepEqual(scrollCalls.map(([n, o]) => [n.tagName, o.block, o.behavior]), [['H2', 'start', 'smooth']], 'scrolled to the heading itself, top-aligned, smooth');
  assert.equal(document.activeElement, target, 'focus follows the jump (keyboard users continue from there)');
  assert.deepEqual(focusCalls, [{ preventScroll: true }], '…without starting a second scroll that would fight the one that just landed');
  assert.ok(target.classList.contains('toc-target'), 'flash class applied');
  assert.equal(scrollCalls[0][0], target);
});

test('目标在折叠着的节里：先展开再跳', async () => {
  const el = await makeBubble();
  const [h2, h3] = headingsOf(el);
  setHeadingFolded(h2, true);
  assert.equal(h3.hidden, true, 'precondition: 1.1 is inside the folded section');
  click(chipOf(el));
  click(pop().querySelectorAll('a.reply-toc-item')[1]);
  await tick();
  assert.equal(h2.querySelector('.heading-fold-btn').getAttribute('aria-expanded'), 'true', 'outer heading unfolded');
  assert.equal(h3.hidden, false);
  assert.equal(scrollCalls[0][0], h3);
  assert.equal(document.activeElement, h3);
});

// ─── closing ───────────────────────────────────────────────────────────────
test('回复被用户收起时点目录条目：先把回复展开，再滚到标题', async () => {
  // A collapsed reply is a 150px window and a scroll container of its own
  // (measured 2026-12-21 on the real extension): the jump scrolled that window
  // by 539px and carried the action bar — the expand control included — 511px
  // above it, so the reply could never be expanded again by pointer.
  const el = await makeBubble();
  el.classList.add('collapsed'); // what sidepanel.js's fold button does
  const other = document.createElement('div');
  other.className = 'msg assistant done collapsed';
  el.after(other);
  click(chipOf(el));
  const collapsedWhenScrolled = [];
  const realScroll = dom.window.Element.prototype.scrollIntoView;
  dom.window.Element.prototype.scrollIntoView = function (opts) {
    collapsedWhenScrolled.push(this.closest('.msg')?.classList.contains('collapsed'));
    realScroll.call(this, opts);
  };
  try {
    click(pop().querySelectorAll('a.reply-toc-item')[2]);
    await tick();
  } finally { dom.window.Element.prototype.scrollIntoView = realScroll; }
  assert.equal(collapsedWhenScrolled.length, 1, 'one jump');
  assert.equal(collapsedWhenScrolled[0], false, 'the reply was already expanded when the scroll to the heading started');
  assert.equal(el.classList.contains('collapsed'), false);
  assert.equal(other.classList.contains('collapsed'), true, 'another collapsed reply is not touched');
});

test('刚打开的 300ms 内滚动不关闭（触控板惯性余势）；之后滚动才关闭', async () => {
  const el = await makeBubble();
  const messages = document.getElementById('messages');
  await withClock(async (advance) => {
    click(chipOf(el));
    await tick(); // didOpen stamps `openedAt` when the toggle task runs
    messages.dispatchEvent(new dom.window.Event('scroll'));
    assert.ok(isOpen(), 'a fling still decaying under the click is not the user scrolling away');
    advance(299);
    messages.dispatchEvent(new dom.window.Event('scroll'));
    assert.ok(isOpen());
    advance(1);
    messages.dispatchEvent(new dom.window.Event('scroll'));
    assert.equal(isOpen(), false, 'after the grace period a scroll closes it');
  });
});

test('开着的时候滚动消息区 → 关闭；再点一次入口 → 关闭；closeToc 幂等', async () => {
  const el = await makeBubble();
  await withClock(async (advance) => {
    click(chipOf(el));
    await tick(); // the scroll hook arrives with the toggle task
    assert.ok(isOpen());
    advance(300);
    document.getElementById('messages').dispatchEvent(new dom.window.Event('scroll'));
    assert.equal(isOpen(), false, 'scrolling the transcript closes it');
  });

  click(chipOf(el));
  assert.ok(isOpen(), "open state is the browser's: visible at once, before the toggle task");
  click(chipOf(el));
  assert.equal(isOpen(), false, 'the invoker toggles: a second click closes it');
  await tick(); // let the queued toggle tasks drain

  click(chipOf(el));
  assert.ok(isOpen());
  closeToc();
  closeToc(); // idempotent
  assert.equal(isOpen(), false);
});

test('滚动监听随浮层成对挂/摘：关闭时同步摘掉，我们自己触发的跳转滚动不会被当成「用户滚走」', async () => {
  const el = await makeBubble();
  const messages = document.getElementById('messages');
  const hooks = [];
  const origAdd = messages.addEventListener.bind(messages), origRemove = messages.removeEventListener.bind(messages);
  messages.addEventListener = (type, fn, o) => { hooks.push(['add', type, fn]); return origAdd(type, fn, o); };
  messages.removeEventListener = (type, fn, o) => { hooks.push(['remove', type, fn]); return origRemove(type, fn, o); };
  click(chipOf(el));
  await tick(); // didOpen hooks the scroller when the toggle task runs
  assert.deepEqual(hooks.map((h) => h[0]), ['add'], 'opened → one scroll hook');
  click(pop().querySelectorAll('a.reply-toc-item')[0]);
  // Synchronously after the click, before any task can run: the browser only
  // fires `toggle` later, and our own jump scroll comes right now.
  assert.deepEqual(hooks.map((h) => h[0]), ['add', 'remove'], 'closed → the same hook removed at once, before our own scroll');
  assert.equal(hooks[0][2], hooks[1][2]);
  await tick();
  assert.equal(hooks.length, 2, 'the late toggle(closed) detaches nothing twice');
});

test('不是我们关的（Esc、点外面 → 浏览器 hidePopover）也摘掉滚动监听', async () => {
  const el = await makeBubble();
  const messages = document.getElementById('messages');
  const hooks = [];
  const origAdd = messages.addEventListener.bind(messages), origRemove = messages.removeEventListener.bind(messages);
  messages.addEventListener = (type, fn, o) => { hooks.push(['add', type, fn]); return origAdd(type, fn, o); };
  messages.removeEventListener = (type, fn, o) => { hooks.push(['remove', type, fn]); return origRemove(type, fn, o); };
  click(chipOf(el));
  await tick(); // didOpen hooks the scroller when the toggle task runs
  assert.deepEqual(hooks.map((h) => h[0]), ['add'], 'toggle(open) hooked the scroller');
  pop().hidePopover(); // the browser's own close: no closeToc() of ours in between
  await tick(); // nothing of ours runs for it — only the toggle task does
  assert.deepEqual(hooks.map((h) => h[0]), ['add', 'remove'], 'toggle(closed) → the same hook is gone');
  assert.equal(hooks[0][2], hooks[1][2]);
});

// ─── lockstep ──────────────────────────────────────────────────────────────
test('lockstep：入口的文字节点不会被选进引文或复制（CSS）；七语 key 与占位符齐全', () => {
  // 入口在「复制/选区复制/搜索/折叠」四条路径上的登记，由 lib-panel-chrome 的
  // 表驱动用例逐行钉住（panel-chrome.js 里 `.reply-toc-btn` 那一行）。
  assert.match(read('../sidepanel.css'), /\.reply-toc-btn \{[^}]*user-select: none;/s, 'a selection never carries the chip label into a quote or a copy');
  for (const lang of ['en', 'zh_CN', 'ja', 'ko', 'es', 'pt_BR', 'ru']) {
    const dict = JSON.parse(read(`../_locales/${lang}/messages.json`));
    assert.ok(dict.replyToc?.message, `${lang}: replyToc`);
    assert.match(dict.replyTocTitle?.message || '', /\$1/, `${lang}: replyTocTitle carries the $1 count`);
  }
});

test('lockstep：CSS——顶层浮层由 JS 定位、只走原生 Popover（没有降级样式）、当前项不只靠颜色、跳转留白与闪烁', () => {
  const css = read('../sidepanel.css');
  const block = css.slice(css.indexOf('Reply table of contents'), css.indexOf('.msg.assistant p  {'));
  assert.match(block, /\.reply-toc\[popover\] \{[^}]*position: fixed;[^}]*inset: auto;/s, 'JS pins it: the UA centering must be overridden');
  assert.doesNotMatch(block, /is-open|@supports not selector\(:popover-open\)/, 'Popover API only (manifest floor Chrome 116): no fallback styling to keep in step with a fallback in the module');
  assert.match(block, /\.reply-toc-item\.is-current \{[^}]*font-weight: 600;[^}]*border-left-color:/s, 'weight + marker, not colour alone');
  assert.match(block, /\.reply-toc-row \{[^}]*position: sticky;[^}]*background: var\(--bg\);/s, 'the chip row stays reachable while the reply is on screen, with an opaque plate behind it');
  assert.doesNotMatch(css, /\.msg-provider\[data-toc\]|\.msg-provider \{[^}]*position: sticky/, 'the provider label is never what sticks (its rule sits outside this block): the chip does not ride on its line');
  assert.match(block, /\.detail-thread-messages \.reply-toc-row \{\s*top: 0;\s*background: var\(--bg-2\);/s, 'the 追问 card scroller: no padding, no feather, another background');
  assert.match(block, /\.msg\.assistant\.has-open-card > \.reply-toc-row \{ position: static; \}/, 'a host reply with an OPEN 追问 card inside it must not pin its row across the card (the card is a child of the bubble, so sticky would otherwise outlast the text)');
  assert.doesNotMatch(block, /\.msg\.assistant:has\(|:has\(\.(?:reply-toc|detail-thread)/, 'state is stamped as classes by reply-toc.js — an ancestor :has() is re-matched on every streaming frame (render-contract-lockstep)');
  assert.match(block, /\.msg\.assistant \.toc-target \{ animation: reply-toc-flash/);
  // Touch targets (WCAG 2.5.8: ≥24×24 CSS px; 2.5.5: ≥44 on touch screens). The
  // chip paints 17px tall and a list row ≈31px, so both are widened — the chip by
  // a pseudo-element, the rows by padding. The sizes are recomputed from the CSS
  // (first real measurement, Chrome 159: a 4px inset gave 24px, not the 25 I had
  // added up — the pseudo-element is placed against the padding box).
  assert.match(block, /\.reply-toc-btn \{[^}]*position: relative;/s, 'the hit area is positioned inside the chip');
  const chipRule = block.match(/\.reply-toc-btn \{([^}]*)\}/)[1];
  assert.doesNotMatch(chipRule, /margin-left|vertical-align/, 'the chip opens its own row: its left edge lines up with the label above it');
  assert.doesNotMatch(chipRule, /position: sticky/, 'the ROW sticks, never the chip alone (a pill alone would let text show past it)');
  const line = Number(chipRule.match(/line-height: (\d+)px/)[1]);
  const border = Number(chipRule.match(/border: (\d+)px solid/)[1]);
  const innerH = line; // the chip's padding box: no vertical padding. An absolutely positioned child is placed against THIS box, borders excluded.
  const chipH = innerH + 2 * border;
  const chipW = 2 * border + 2 * Number(chipRule.match(/padding: 0 (\d+)px/)[1]) + 4 + 11; // border, padding, gap, icon — before the label
  const hit = block.match(/\.reply-toc-btn::after \{ content: ''; position: absolute; inset: (-\d+)px (-\d+)px; \}/);
  assert.ok(hit, 'the chip has a hit-area pseudo-element');
  const hitH = innerH + 2 * Math.abs(Number(hit[1]));
  const hitW = chipW + 2 * Math.abs(Number(hit[2]));
  assert.ok(hitH >= 24 && hitW >= 24, `hit area is at least 24×24, got ${hitW}×${hitH}`);
  const touchBlock = block.slice(block.indexOf('@media (pointer: coarse)'));
  const touch = touchBlock.match(/\.reply-toc-btn::after \{ inset: (-\d+)px (-\d+)px (-\d+)px; \}/);
  assert.ok(touch, 'touch screens get their own hit area');
  const [above, side, below] = [1, 2, 3].map((i) => Math.abs(Number(touch[i])));
  const touchW = chipW + 2 * side;
  assert.ok(innerH + above + below >= 44 && touchW >= 44, `touch hit area is at least 44×44, got ${touchW}×${innerH + above + below}`);
  // …but the hit area is only as good as what is not clipped around it.
  // (1) The BUBBLE clips its contents to its padding box (content-visibility):
  // at the top of a reply, what is above the painted chip is the bubble's top
  // padding (+ what the touch block adds) and the row's own padding. The tight
  // case is a reply WITHOUT a source label (the row opens the bubble); with a
  // label, its line and margin sit above the row and only add room.
  const bubblePad = Number(css.match(/\.msg\.assistant \{[^}]*?padding: (\d+)px 2px 4px 13px;/s)[1]);
  const extra = touchBlock.match(/\.msg\.assistant\.has-reply-toc \{ padding-top: (\d+)px; margin-top: (-\d+)px; \}/);
  assert.ok(extra, 'on touch the bubble makes room above the label row');
  const extraPad = Number(extra[1]) - bubblePad;
  assert.equal(Number(extra[2]), -extraPad, '…and hands every px of it back with the margin: nothing moves');
  const rowPad = Number(block.match(/\.reply-toc-row \{[^}]*padding: (\d+)px \d+px;/s)[1]); // vertical: the plate is 2px taller than the chip on each side
  const abovePainted = bubblePad + extraPad + rowPad - border;
  const atTopOfReply = abovePainted + chipH + (below - border);
  assert.ok(atTopOfReply >= 44, `touch hit area at the top of a reply (above the chip is clipped by the bubble), got ${atTopOfReply}`);
  assert.ok(above - border >= abovePainted - 1, '…the inset asks for at least that much above');
  // (2) Stuck at the top of the transcript, the SCROLL CONTAINER clips instead:
  // the row sits (messages padding + sticky top) below the scrollport's border edge.
  const rowRule = block.match(/\.reply-toc-row \{([^}]*)\}/)[1];
  const roomAboveRow = Number(css.match(/\.messages \{[^}]*?padding: (\d+)px 14px 16px;/s)[1]) + Number(rowRule.match(/top: (\d+)px/)[1]);
  const stuckH = Math.min(above - border, roomAboveRow - rowPad) + rowPad + chipH + (below - border);
  assert.ok(stuckH >= 44, `touch hit area while the chip row is stuck, got ${stuckH}`);
  assert.ok(below - border <= 15, `…but it reaches no more than 15px below the painted chip (got ${below - border}px): reply text starts 5px under the row and must stay tappable`);
  const touchItem = block.match(/@media \(pointer: coarse\) \{[\s\S]*?\.reply-toc-item \{ padding-block: (\d+)px; \}/);
  assert.ok(touchItem, 'list rows are padded on touch');
  const itemRule = block.match(/\.reply-toc-item \{([^}]*display: block;[^}]*)\}/)[1]; // the base rule, not the touch override
  const rowH = Math.round(Number(itemRule.match(/font-size: ([\d.]+)px/)[1]) * Number(itemRule.match(/line-height: ([\d.]+);/)[1])) + 2 * Number(touchItem[1]);
  assert.ok(rowH >= 44, `list rows are at least 44px tall on touch, got ${rowH}`);
  // …and the touch block must come AFTER the base rules it overrides: jsdom has
  // no cascade, and the first version sat before them — same specificity, so the
  // base padding won and the real extension measured 30px rows on a touch screen.
  const touchBlockAt = block.indexOf('@media (pointer: coarse)');
  for (const base of ['.reply-toc-btn::after { content', '.reply-toc-item {\n  display: block;']) {
    assert.ok(block.indexOf(base) < touchBlockAt, `${JSON.stringify(base)} must precede the (pointer: coarse) block`);
  }
  assert.equal(block.indexOf('@media (pointer: coarse)'), block.lastIndexOf('@media (pointer: coarse)'), 'one touch block, so nobody re-introduces an early one');
  assert.doesNotMatch(block, /role:? ?"menu"|aria-haspopup/, 'a list of links, not a menu');
});

test('lockstep：目录行是贴着入口的底板，不是横贯回复的条带——静止时看得到的只有那个椭圆', () => {
  // 2026-12-22 用户报告「目录为什么会有一行黑色」（夜间模式）。真实扩展取色（Chrome
  // 159，360px 面板）：那一行涂的是 --bg，而 .messages 的底是「右上角 4% 强调色晕染 +
  // --bg」——行内 #0d0f14，行外 #111014～#131114，夜间差 4～6 级、日间差 5～7 级，
  // 越靠右越明显，回复静止时就是一条比周围暗的横条。同一轮量过的另外两种去法都不行：
  // 磨砂条把滚过的文字糊成一道灰影，全透明时文字紧贴着入口穿过。
  // 底板只包住入口：入口在回复的左上，晕染从右上角起、到不了那里——底板内外取色差
  // 0～1 级，原来条带所在的回复右端也是 0～1 级；吸顶时入口左右 6px 内的文字照样被挡住。
  // jsdom 画不出这些，这里钉的是形状；数字由真实扩展探针复量。
  // 声明按「名字」读，不做子串匹配：第一版的 /width: fit-content;/ 在
  // `min-width: fit-content`（整宽条带原样回来）里也匹配得上，那个变异体活了下来。
  const rowRule = read('../sidepanel.css').match(/\.reply-toc-row \{([^}]*)\}/)[1];
  const decl = Object.fromEntries(rowRule.split(';').map((d) => d.trim().split(/:\s+/)).filter((d) => d[0]));
  assert.equal(decl.width, 'fit-content', 'the row is as wide as the chip plus its margins, never as wide as the reply');
  assert.equal(decl['border-radius'], '999px', '…and rounded like the chip: a capsule, not a box around it');
  const [, padY, padX] = (decl.padding || '').match(/^(\d+)px (\d+)px$/) || [];
  assert.ok(padY && padX, `the plate has a vertical and a horizontal padding, got ${decl.padding}`);
  assert.equal(decl['margin-left'], `-${padX}px`, 'the left margin hands the side padding back: the chip’s left edge stays on the label’s above it');
});

test('lockstep：吸顶的目录行盖不住操作栏——.msg-actions 的层级高于这一行（带目录入口的回复，五个图标要点得动）', () => {
  // 2026-12-21 真实扩展实测：条带 position:sticky; z-index:1，操作栏 z-index:auto，
  // 整行宽的条带画在五个图标之上——每个图标中心 elementsFromPoint 的最上层都是
  // 条带，真实点击「折叠」没有反应。v0.45.4 的铭牌是 static，操作栏一直在它上面：
  // 回复里有吸顶元素之后这个次序必须原样保住（条带后来改成了目录独占的一行、
  // 再缩成贴着入口的底板，它与操作栏已不同行，但「操作栏永远在最上」是不随
  // 布局变的规矩）。
  const css = read('../sidepanel.css');
  const m = css.match(/\.msg-actions \{[^}]*?z-index: (auto|\d+);/s);
  assert.ok(m, '.msg-actions declares its z-index (a reply may pin a row under it)');
  const bar = m[1] === 'auto' ? 0 : Number(m[1]);
  const plate = css.match(/\.reply-toc-row \{[^}]*?z-index: (\d+);/s);
  assert.ok(plate, 'the sticky chip row declares its z-index');
  assert.ok(bar > Number(plate[1]), `the sticky chip row (z ${plate[1]}) must not paint over the action bar (z ${bar})`);
});

test('lockstep：吸顶行（底板）与跳转落点的算术——底板整个在羽化带之下，跳转落点在底板之下且不出标题自己的上边距', () => {
  const css = read('../sidepanel.css');
  const px = (re, what) => { const m = css.match(re); assert.ok(m, what); return Number(m[1]); };
  const block = css.slice(css.indexOf('Reply table of contents'), css.indexOf('.msg.assistant p  {'));
  const pxIn = (re, what) => { const m = block.match(re); assert.ok(m, what); return Number(m[1]); };
  const padTop = px(/\.messages \{[^}]*?padding: (\d+)px 14px 16px/, '.messages top padding');
  // Both declarations of the feather (-webkit- and standard) — they must agree.
  const fade = css.match(/\.messages\.fade-t \{[^}]*\}/)[0];
  const feathers = [...fade.matchAll(/#000 (\d+)px/g)].map((m) => Number(m[1]));
  assert.equal(feathers.length, 2, '.fade-t declares the feather twice');
  assert.equal(new Set(feathers).size, 1, '-webkit-mask-image and mask-image must feather equally');
  const feather = feathers[0];
  const stickyTop = pxIn(/\.reply-toc-row \{[^}]*?top: (\d+)px/, 'sticky top');
  const rowPad = pxIn(/\.reply-toc-row \{[^}]*?padding: (\d+)px \d+px/, 'plate padding (vertical)');
  const chipLine = pxIn(/\.reply-toc-btn \{[^}]*?line-height: (\d+)px/, 'chip line-height');
  const chipBorder = pxIn(/\.reply-toc-btn \{[^}]*?border: (\d+)px solid/, 'chip border');
  // The row is as tall as the chip it carries — only because it is a flex
  // container. In a block line box the chip sits on the baseline of a 1.72-line
  // and the row measured 28px (real extension, 2026-12-21): 2px under the jump.
  const rowRuleFlex = block.match(/\.reply-toc-row \{([^}]*)\}/)[1];
  assert.match(rowRuleFlex, /display: flex;/, 'the chip row is a flex container: no line box of its own');
  assert.match(rowRuleFlex, /align-items: flex-start;/, '…and does not stretch the chip');
  const row = chipLine + 2 * chipBorder + 2 * rowPad;
  const plateTop = padTop + stickyTop; // sticky offsets count from the scroller's padding edge
  assert.ok(plateTop >= feather, `the row's top ${plateTop}px must sit at or below the ${feather}px feather (inside it the row dissolves)`);
  assert.ok(plateTop - feather <= 4, `…but not float away from it (${plateTop - feather}px)`);
  assert.equal(row, 21, 'row height the jump arithmetic and the CSS comments are written against');
  const jump = pxIn(/\.messages \.msg\.assistant\.has-reply-toc > :is\(h1, h2, h3, h4, h5, h6\) \{ scroll-margin-top: (\d+)px; \}/, 'transcript scroll-margin');
  const cardJump = pxIn(/\.detail-thread-messages \.msg\.assistant\.has-reply-toc > :is\(h1, h2, h3, h4, h5, h6\) \{ scroll-margin-top: (\d+)px; \}/, 'card scroll-margin');
  for (const [where, margin, rowBottom] of [['transcript', jump, plateTop + row], ['追问 card', cardJump, row]]) {
    assert.ok(margin >= rowBottom, `${where}: a jump must not land the heading under the stuck row (${rowBottom}px)`);
    assert.ok(margin - rowBottom <= 8, `${where}: …and the gap must stay inside the heading's own top margin (0.8em ≈ 11px), or a line of the preceding block peeks out`);
  }
  // …and the height the list is estimated to ask for (a closed [popover] has
  // no box to measure) must cover what the CSS really gives a row.
  const src = read('../lib/sidepanel/reply-toc.js');
  const num = (re, what) => { const m = src.match(re); assert.ok(m, what); return Number(m[1]); };
  const itemHeight = num(/const ITEM_HEIGHT = (\d+);/, 'ITEM_HEIGHT');
  const popChrome = num(/const POPOVER_CHROME = (\d+);/, 'POPOVER_CHROME');
  const itemPad = pxIn(/\.reply-toc-item \{[^}]*?padding: (\d+)px 8px/, 'item padding');
  const itemFont = pxIn(/\.reply-toc-item \{[^}]*?font-size: ([\d.]+)px/, 'item font-size');
  const itemLh = pxIn(/\.reply-toc-item \{[^}]*?line-height: ([\d.]+);/, 'item line-height');
  const rowCss = 2 * itemPad + itemFont * itemLh;
  assert.ok(itemHeight >= rowCss && itemHeight <= rowCss + 1, `ITEM_HEIGHT ${itemHeight} must round UP the real row height ${rowCss.toFixed(2)}px`);
  const itemHeightTouch = num(/const ITEM_HEIGHT_TOUCH = (\d+);/, 'ITEM_HEIGHT_TOUCH');
  const itemPadTouch = Number(block.slice(block.indexOf('@media (pointer: coarse)')).match(/\.reply-toc-item \{ padding-block: (\d+)px; \}/)[1]);
  const rowCssTouch = 2 * itemPadTouch + itemFont * itemLh;
  assert.ok(itemHeightTouch >= rowCssTouch && itemHeightTouch <= rowCssTouch + 1, `ITEM_HEIGHT_TOUCH ${itemHeightTouch} must round UP the real touch row height ${rowCssTouch.toFixed(2)}px`);
  const popPad = pxIn(/\.reply-toc\[popover\] \{[^}]*?padding: (\d+)px;/, 'popover padding');
  const popBorder = pxIn(/\.reply-toc\[popover\] \{[^}]*?border: (\d+)px solid/, 'popover border');
  assert.equal(popChrome, 2 * (popPad + popBorder), 'POPOVER_CHROME = padding + border, top and bottom');
});
