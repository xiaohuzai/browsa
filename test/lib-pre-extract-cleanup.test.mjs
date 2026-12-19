// test/lib-pre-extract-cleanup.test.mjs — coverage for
// lib/page-extractor.js's preExtractCleanup(): dismisses cookie/consent
// banners, expands folded "read more" content, and scrolls to trigger
// lazy-loaded items before the main extraction runs. Ported concept from
// firecrawl's in-page "actions" system (wait/click/scroll), reimplemented
// from scratch since firecrawl's own implementation lives entirely in a
// remote Playwright service with no reusable code (confirmed via research).
//
// The two safety gates (container-scoped cookie dismissal, danger-word veto)
// are the most important thing to test here — misclicking a destructive
// button would be a real, user-facing bug, not just a missed enhancement.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

async function loadSiblingFn(name, file = join(ROOT, 'lib/page-extractor.js')) {
  const src = await readFile(file, 'utf8');
  const m = src.match(new RegExp(`(?:async\\s+)?function ${name}\\s*\\([^)]*\\)`));
  if (!m) throw new Error(`${name} not found in ${file}`);
  const headerEnd = m.index + m[0].length;
  let i = headerEnd;
  while (i < src.length && /\s/.test(src[i])) i++;
  if (src[i] !== '{') throw new Error(`${name}: expected { at offset ${i}`);
  const start = m.index;
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) break; }
  }
  if (depth !== 0) throw new Error(`${name}: unbalanced braces`);
  return src.slice(start, i + 1);
}

async function runCleanup(html, setup) {
  const fnBody = await loadSiblingFn('preExtractCleanup');
  const dom = new JSDOM(html, { url: 'https://example.com/' });
  const scrollToCalls = [];
  const scrollBehaviors = [];
  const paintSuppressedAtScroll = [];
  const win = {
    scrollY: 0,
    scrollTo: (x, y) => {
      // Both forms: scrollTo({ left, top, behavior }) and scrollTo(x, y).
      const o = typeof x === 'object' && x !== null ? x : { left: x, top: y };
      scrollToCalls.push([o.left, o.top]);
      scrollBehaviors.push(o.behavior);
      paintSuppressedAtScroll.push(dom.window.document.documentElement.style.opacity);
    },
  };
  // setup receives the fake window: a test can add what a real page world has
  // (innerHeight, getComputedStyle, requestAnimationFrame) or wrap scrollTo.
  if (setup) setup(dom, win);
  const ctx = vm.createContext({
    document: dom.window.document,
    window: win,
    setTimeout,
  });
  const result = await vm.runInContext(`${fnBody}\npreExtractCleanup()`, ctx);
  return { result, scrollToCalls, scrollBehaviors, paintSuppressedAtScroll, dom };
}

test('preExtractCleanup: clicks an accept button inside a recognized cookie-banner container', async () => {
  const html = `<!doctype html><html><body>
    <div class="cookie-banner">
      <span>We use cookies.</span>
      <button id="accept-btn">Accept All</button>
    </div>
    <main>Article content here.</main>
  </body></html>`;
  const { result } = await runCleanup(html);
  assert.equal(result.cookieDismissed, true);
});

test('preExtractCleanup: does NOT click a dangerous button even inside a cookie-banner container (danger-word veto)', async () => {
  const html = `<!doctype html><html><body>
    <div class="cookie-banner">
      <button id="danger-btn">确认购买</button>
    </div>
  </body></html>`;
  const dom = new JSDOM(html, { url: 'https://example.com/' });
  let clicked = false;
  dom.window.document.getElementById('danger-btn').addEventListener('click', () => { clicked = true; });
  const fnBody = await loadSiblingFn('preExtractCleanup');
  const ctx = vm.createContext({
    document: dom.window.document,
    window: { scrollY: 0, scrollTo: () => {} },
    setTimeout,
  });
  const result = await vm.runInContext(`${fnBody}\npreExtractCleanup()`, ctx);
  assert.equal(clicked, false, 'a button with a purchase-confirmation label must never be clicked');
  assert.equal(result.cookieDismissed, false);
});

test('preExtractCleanup: does NOT click an accept-looking button OUTSIDE any cookie container (container gating)', async () => {
  const html = `<!doctype html><html><body>
    <main>
      <button id="unrelated-btn">同意</button>
    </main>
  </body></html>`;
  const dom = new JSDOM(html, { url: 'https://example.com/' });
  let clicked = false;
  dom.window.document.getElementById('unrelated-btn').addEventListener('click', () => { clicked = true; });
  const fnBody = await loadSiblingFn('preExtractCleanup');
  const ctx = vm.createContext({
    document: dom.window.document,
    window: { scrollY: 0, scrollTo: () => {} },
    setTimeout,
  });
  const result = await vm.runInContext(`${fnBody}\npreExtractCleanup()`, ctx);
  assert.equal(clicked, false, 'a button matching accept-text but outside any cookie container must never be clicked');
  assert.equal(result.cookieDismissed, false);
});

test('preExtractCleanup: clicks an aria-expanded=false element to expand collapsed content', async () => {
  const html = `<!doctype html><html><body>
    <main>
      <button aria-expanded="false" id="expand-btn">展开</button>
      <div hidden>Hidden content.</div>
    </main>
  </body></html>`;
  const { result } = await runCleanup(html);
  assert.equal(result.expandedCount, 1);
});

test('preExtractCleanup: expand clicks are capped at MAX_EXPAND (8)', async () => {
  const buttons = Array.from({ length: 12 }, (_, i) => `<button aria-expanded="false" id="e${i}">展开${i}</button>`).join('\n');
  const html = `<!doctype html><html><body><main>${buttons}</main></body></html>`;
  // Real expanders: each click appends fresh text, so the zero-delta
  // bail-out must NOT fire and the pass runs to the MAX_EXPAND cap.
  const { result } = await runCleanup(html, (dom) => {
    for (let i = 0; i < 12; i++) {
      dom.window.document.getElementById(`e${i}`).onclick = () => {
        const p = dom.window.document.createElement('p');
        p.textContent = `appended section ${i} `.repeat(4);
        dom.window.document.querySelector('main').appendChild(p);
      };
    }
  });
  assert.equal(result.expandedCount, 8, 'must stop at the MAX_EXPAND cap even with more candidates available');
});

test('preExtractCleanup: zero-delta bail — sterile expanders stop the pass after two clicks', async () => {
  const buttons = Array.from({ length: 12 }, (_, i) => `<button aria-expanded="false" id="e${i}">展开${i}</button>`).join('\n');
  const html = `<!doctype html><html><body><main>${buttons}</main></body></html>`;
  // No-op buttons (clicks change nothing): decoration, not content gates —
  // the crawl4ai-style zero-delta rule must cut the pass at two sterile
  // clicks instead of burning the full budget on twelve.
  const { result } = await runCleanup(html);
  assert.equal(result.expandedCount, 2, 'two consecutive zero-delta clicks must stop the expansion pass');
});

test('preExtractCleanup: a static page with no lazy signals must NOT scroll at all (page stays still)', async () => {
  const html = `<!doctype html><html><body><main>Some content.</main></body></html>`;
  const { scrollToCalls } = await runCleanup(html);
  assert.equal(scrollToCalls.length, 0, 'a page with no lazy-loading/virtualization signals must not be scrolled — the visible scroll-jump on every attach was reported as unsettling');
});

test('preExtractCleanup: a lazy-loading page IS scrolled to bottom and the original position restored', async () => {
  const html = `<!doctype html><html><body>
    <main><img loading="lazy" src="https://example.com/pic.jpg"><p>Article.</p></main>
  </body></html>`;
  const { scrollToCalls } = await runCleanup(html);
  assert.ok(scrollToCalls.length >= 1, 'a page with lazy-load signals must still be scrolled');
  const lastCall = scrollToCalls[scrollToCalls.length - 1];
  assert.deepEqual(lastCall, [0, 0], 'final scrollTo call must restore the original scrollY (0 in this test)');
});

test('preExtractCleanup: the page is paint-suppressed only DURING the scroll phase, restored afterwards', async () => {
  const html = `<!doctype html><html><body>
    <main><img loading="lazy" src="https://example.com/pic.jpg"><p>Article.</p></main>
  </body></html>`;
  const { paintSuppressedAtScroll, dom } = await runCleanup(html);
  assert.ok(paintSuppressedAtScroll.length >= 1);
  assert.equal(paintSuppressedAtScroll[0], '0', 'the scroll phase must run while the document is paint-suppressed via opacity (the user sees a blink, not the page scrolling itself). opacity, not visibility: visibility is inherited and scroll-reveal sites choreograph against it');
  assert.equal(dom.window.document.documentElement.style.visibility, '', 'visibility must be restored once the scroll phase ends');
});

test('preExtractCleanup: a static page is never paint-suppressed at all', async () => {
  const html = `<!doctype html><html><body><main>Plain article.</main></body></html>`;
  const { paintSuppressedAtScroll, dom } = await runCleanup(html);
  assert.equal(paintSuppressedAtScroll.length, 0);
  assert.equal(dom.window.document.documentElement.style.visibility, '');
});

test('preExtractCleanup: resolves promptly even when scrollHeight never grows (jsdom always reports 0)', async () => {
  const html = `<!doctype html><html><body>
    <main><img loading="lazy" src="https://example.com/pic.jpg">Some content.</main>
  </body></html>`;
  const start = Date.now();
  await runCleanup(html);
  const elapsed = Date.now() - start;
  // jsdom's scrollHeight is always 0, so the "no growth" break should fire
  // after the first round -- this must not run anywhere near the full
  // 3.5s budget (which would indicate the loop isn't exiting early).
  assert.ok(elapsed < 2000, `expected an early exit on no-growth, took ${elapsed}ms`);
});

// --- Scroll-reveal sweep ----------------------------------------------------
// antmicro.com/platforms/renode (2026-12-18): 32 blocks / 15.9K chars sit at
// opacity:0 below the fold until an IntersectionObserver scrolls them in.
// extractInPageWorld rightly strips still-transparent text, so reader mode
// returned 797 of ~7.4K chars -- the lazy-load round jumps straight to the
// bottom and back, so nothing in between ever entered the viewport.

// A reveal-on-scroll page world for jsdom. The fake scrollTo stands in for
// the page's observer: it reveals every .reveal block the viewport then
// fully contains. getBoundingClientRect answers viewport-relative, as the
// real API does (document position minus scrollY). With `smooth` the viewport
// eases toward each target instead of jumping, as under scroll-behavior:
// smooth -- only a scrollTo that asks for behavior:'instant' jumps.
function revealPageWorld(dom, win, { scrollY = 0, withRaf = true, smooth = false } = {}) {
  win.scrollY = scrollY;
  win.innerHeight = 800;
  win.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  // Frame-based ticks: counted so a test can tell the sweep waited for frames
  // (fast enough to fit the budget) rather than a fixed sleep per step.
  win.rafCalls = 0;
  if (withRaf) win.requestAnimationFrame = (cb) => { win.rafCalls++; setTimeout(() => cb(performance.now()), 0); };
  const docTop = (el) => Number(el.dataset.top);
  const height = (el) => Number(el.dataset.h || 200);
  for (const el of dom.window.document.querySelectorAll('.reveal')) {
    el.getBoundingClientRect = () => ({ top: docTop(el) - scrollY, bottom: docTop(el) - scrollY + height(el) });
  }
  const orig = win.scrollTo;
  let pos = scrollY; // where the viewport really is
  win.scrollTo = (a, b) => {
    const o = typeof a === 'object' && a !== null ? a : { left: a, top: b };
    orig(o.left, o.top);
    const forcedInstant = o.behavior === 'instant';
    win.scrolledInstantly = [...(win.scrolledInstantly || []), forcedInstant];
    pos = smooth && !forcedInstant ? pos + (o.top - pos) * 0.3 : o.top;
    for (const el of dom.window.document.querySelectorAll('.reveal')) {
      // A permanently transparent overlay (data-static) never reveals --
      // not even when the position restore puts it back inside the viewport.
      if (el.dataset.static) continue;
      if (docTop(el) >= pos && docTop(el) + height(el) <= pos + 800) el.style.opacity = '1';
    }
  };
}

const revealBlock = (i, top, { h = 200, isStatic = false } = {}) =>
  `<section class="reveal" data-top="${top}" data-h="${h}"${isStatic ? ' data-static="1"' : ''} style="opacity:0"><p>Block ${i}: ${'scroll-reveal body text that a reader must see. '.repeat(8)}</p></section>`;
const revealOpacity = (dom) => Array.from(dom.window.document.querySelectorAll('.reveal')).map((el) => el.style.opacity);

// The actions object is created inside the vm context, so its objects carry
// that realm's Object.prototype and strict deepEqual rejects them as
// "same structure but not reference-equal" -- compare field by field.
function assertSweep(result, candidates, steps) {
  assert.ok(result.revealSweep, 'the reveal gate must fire');
  assert.equal(result.revealSweep.candidates, candidates);
  assert.equal(result.revealSweep.steps, steps);
}

test('preExtractCleanup: reveal-on-scroll page — each transparent below-the-fold block is swept through the viewport and revealed', async () => {
  // Attached from scrollY=1000: the block at 1500 is already inside the
  // viewport, where it stays transparent for good (an inactive carousel
  // slide) -- not a candidate; 2200/2900/3600/4300 are. Spots must be read as
  // document coordinates -- viewport-relative ones would be wrong the moment
  // the sweep scrolls.
  const html = `<!doctype html><html><body><h1>Hero</h1>
    ${revealBlock(0, 1500, { isStatic: true })}${revealBlock(1, 2200)}${revealBlock(2, 2900)}${revealBlock(3, 3600)}${revealBlock(4, 4300)}
  </body></html>`;
  let win;
  const { result, scrollToCalls, paintSuppressedAtScroll, dom } = await runCleanup(html, (dom, w) => { win = w; revealPageWorld(dom, w, { scrollY: 1000 }); });
  assertSweep(result, 4, 4);
  assert.deepEqual(revealOpacity(dom), ['0', '1', '1', '1', '1'],
    'every swept block must be revealed; the transparent block already inside the viewport is not the sweep\'s business');
  // One anchored jump per block: its top minus 30% of the viewport height.
  assert.deepEqual(scrollToCalls.slice(0, 4).map((c) => c[1]), [1960, 2660, 3360, 4060]);
  // Three frames per step. A 90ms sleep per step also "works" but needs
  // ~5 frames each and ran out of budget on the reported page.
  assert.ok(win.rafCalls >= 12, `the sweep must wait on animation frames, saw ${win.rafCalls} rAF calls`);
  // Every positioning scroll runs while the page is paint-suppressed; only
  // the position restore comes after the suppression is lifted.
  assert.ok(paintSuppressedAtScroll.slice(0, -1).every((o) => o === '0'), 'every scroll happens while the page is paint-suppressed');
  assert.deepEqual(scrollToCalls[scrollToCalls.length - 1], [0, 1000], 'the user\'s scroll position is restored');
  assert.equal(dom.window.document.documentElement.style.opacity, '', 'paint suppression is lifted afterwards');
});

test('preExtractCleanup: a reveal candidate taller than 70% of the viewport is bottom-aligned so it is fully visible', async () => {
  // An observer waiting for 100% visibility never fires on a partly clipped
  // element. Parked at the usual 30% mark, the 650px block would run 50px past
  // the viewport's bottom edge (240 + 650 > 800); bottom-aligned it fits.
  const html = `<!doctype html><html><body><h1>Hero</h1>${revealBlock(0, 2000, { h: 650 })}${revealBlock(1, 4000)}</body></html>`;
  const { result, scrollToCalls, dom } = await runCleanup(html, (dom, win) => revealPageWorld(dom, win));
  assertSweep(result, 2, 2);
  assert.deepEqual(scrollToCalls.slice(0, 2).map((c) => c[1]), [1850, 3760]);
  assert.deepEqual(revealOpacity(dom), ['1', '1']);
});

test('preExtractCleanup: a block whose top is inside the viewport but whose bottom is clipped gets a step of its own', async () => {
  // The first sweep version treated every candidate with its top inside the
  // current viewport as covered. On antmicro.com the last two blog cards sat
  // 8px past the viewport's bottom edge that way, their observer never fired,
  // and the section was lost on every attach.
  const html = `<!doctype html><html><body><h1>Hero</h1>${revealBlock(0, 2200)}${revealBlock(1, 2700)}</body></html>`;
  const { result, scrollToCalls, dom } = await runCleanup(html, (dom, win) => revealPageWorld(dom, win));
  assertSweep(result, 2, 2);
  // 1960 covers the first block only; the second needs 2460 to be fully inside.
  assert.deepEqual(scrollToCalls.slice(0, 2).map((c) => c[1]), [1960, 2460]);
  assert.deepEqual(revealOpacity(dom), ['1', '1']);
});

test('preExtractCleanup: candidates that fit in one viewport share a single step', async () => {
  // Each step costs three frames out of a fixed budget; skipping what the
  // current viewport already covers is what keeps a long page inside it.
  const html = `<!doctype html><html><body><h1>Hero</h1>${revealBlock(0, 2200)}${revealBlock(1, 2500)}${revealBlock(2, 4300)}</body></html>`;
  const { result, scrollToCalls, dom } = await runCleanup(html, (dom, win) => revealPageWorld(dom, win));
  assertSweep(result, 3, 2);
  // Parked at 1960 the viewport spans 1960-2760: both the 2200 and the 2500 block are inside.
  assert.deepEqual(scrollToCalls.slice(0, 2).map((c) => c[1]), [1960, 4060]);
  assert.deepEqual(revealOpacity(dom), ['1', '1', '1']);
});

test('preExtractCleanup: transparent panels that are also display:none or visibility:hidden are not reveal candidates', async () => {
  // opacity:0 alone makes a candidate; a panel that is display:none or
  // visibility:hidden on top of it can never reveal, so a sweep would only
  // burn the budget. The viewport-relative rects here place them below the
  // fold on purpose.
  const html = `<!doctype html><html><body><h1>Hero</h1>
    <section class="reveal" data-top="2000" style="display:none;opacity:0"><p>${'Collapsed menu entry. '.repeat(30)}</p></section>
    <section class="reveal" data-top="2600" style="visibility:hidden;opacity:0"><p>${'Hidden panel content. '.repeat(30)}</p></section>
  </body></html>`;
  const { result, scrollToCalls } = await runCleanup(html, (dom, win) => revealPageWorld(dom, win));
  assert.equal(scrollToCalls.length, 0, 'hidden panels must not move the page');
  assert.equal(result.revealSweep, undefined);
});

test('preExtractCleanup: on a scroll-behavior:smooth page every block is still revealed, the position restored at once, and the page\'s own styles left alone', async () => {
  // A smooth page animates each scrollTo; steps that wait only three frames
  // then find the viewport short of the candidate and nothing reveals
  // (measured on antmicro.com/platforms/renode: 4978 of 7448 chars, and the
  // page left 8374px down). Every scroll must ask for instant scrolling:
  // forcing it with an inline scroll-behavior override works for the sweep,
  // but the restore then erases a declaration the page put on <html> itself
  // (seen live: the page's own smooth fell back to auto after the cleanup).
  const html = `<!doctype html><html style="scroll-behavior:smooth"><body><h1>Hero</h1>${revealBlock(0, 2200)}${revealBlock(1, 2900)}${revealBlock(2, 3600)}${revealBlock(3, 4300)}</body></html>`;
  let win;
  const { result, scrollToCalls, dom } = await runCleanup(html, (dom, w) => { win = w; revealPageWorld(dom, w, { smooth: true }); });
  assertSweep(result, 4, 4);
  assert.deepEqual(revealOpacity(dom), ['1', '1', '1', '1']);
  assert.deepEqual(scrollToCalls.slice(0, 4).map((c) => c[1]), [1960, 2660, 3360, 4060], 'the viewport must be exactly where each step parks it');
  const instant = win.scrolledInstantly;
  assert.ok(instant.every(Boolean), 'every scroll of the phase, the position restore included, must be issued under instant scrolling');
  assert.deepEqual(scrollToCalls[scrollToCalls.length - 1], [0, 0], "the user's scroll position is restored");
  const pageRoot = dom.window.document.documentElement;
  assert.equal(pageRoot.style.getPropertyValue('scroll-behavior'), 'smooth', "the page's own inline scroll-behavior is the page's to keep");
  assert.equal(pageRoot.style.opacity, '', 'paint suppression is lifted afterwards');
});

test('preExtractCleanup: a page scrolled sideways is swept from the left edge and restored on both axes', async () => {
  // Seen live on antmicro.com/platforms/renode, started 300px across: swept
  // at that offset two extra blocks never revealed (a shifted viewport clips
  // them, and an observer waiting for full visibility does not fire); swept
  // from the left edge they did. Either way the old restore dropped the
  // horizontal position to 0.
  const html = `<!doctype html><html><body>
    <main><img loading="lazy" src="https://example.com/pic.jpg"><p>Article.</p></main>
  </body></html>`;
  const { scrollToCalls } = await runCleanup(html, (dom, win) => { win.scrollX = 240; });
  assert.ok(scrollToCalls.length >= 1, 'a page with lazy-load signals must still be scrolled');
  assert.deepEqual(scrollToCalls[scrollToCalls.length - 1], [240, 0], 'the restore must put both axes back where the user had them');
  assert.ok(scrollToCalls.slice(0, -1).every(([left]) => left === 0),
    `the sweep must run from the left edge: ${JSON.stringify(scrollToCalls)}`);
});

test('preExtractCleanup: every scroll of the phase asks for instant scrolling, on a plain lazy page too', async () => {
  // The reveal test above covers the sweep steps; this one the lazy-load
  // rounds and the restore, which a positional scrollTo would let the page's
  // scroll-behavior animate.
  const html = `<!doctype html><html><body>
    <main><img loading="lazy" src="https://example.com/pic.jpg"><p>Article.</p></main>
  </body></html>`;
  const { scrollToCalls, scrollBehaviors } = await runCleanup(html);
  assert.ok(scrollToCalls.length >= 1, 'a page with lazy-load signals must still be scrolled');
  assert.ok(scrollBehaviors.every((b) => b === 'instant'),
    `no scroll may fall back to the page's scroll-behavior: ${JSON.stringify(scrollBehaviors)}`);
});

test('preExtractCleanup: a collapsed zero-size panel at opacity:0 is not a reveal candidate (it opens on a click, never on scroll)', async () => {
  // Accordion and tab content collapsed to max-height:0 often sits at opacity:0
  // too and still carries its full text, below the fold. Scrolling to it
  // reveals nothing; before the sweep existed such a page did not scroll at
  // all, so sweeping would be pure cost.
  const html = `<!doctype html><html><body><h1>Hero</h1>
    <section class="reveal" data-top="2000" style="opacity:0"><p>${'Collapsed answer body. '.repeat(30)}</p></section>
  </body></html>`;
  const { result, scrollToCalls } = await runCleanup(html, (dom, win) => {
    revealPageWorld(dom, win);
    for (const el of dom.window.document.querySelectorAll('.reveal')) {
      el.getBoundingClientRect = () => ({ top: Number(el.dataset.top), bottom: Number(el.dataset.top), width: 0, height: 0 });
    }
  });
  assert.equal(scrollToCalls.length, 0, 'a collapsed panel must not move the page');
  assert.equal(result.revealSweep, undefined);
});

test('preExtractCleanup: no reveal sweep while the document is hidden (a background tab gets no frames and no observer callbacks)', async () => {
  // The pagination walker and the interaction copy run the cleanup in a tab
  // they opened with active:false. There a sweep reveals nothing — seen live
  // with the real extension: every candidate still transparent afterwards —
  // and, timers being throttled in the background, only spends the budget
  // the lazy-load round still needs. jsdom reports "pristine" unless told
  // otherwise; the other reveal tests run under that, i.e. as a visible page.
  const html = `<!doctype html><html><body><h1>Hero</h1><main><img loading="lazy" src="https://example.com/pic.jpg">${revealBlock(0, 2200)}${revealBlock(1, 2900)}</main></body></html>`;
  let win;
  const { result, scrollToCalls, dom } = await runCleanup(html, (dom, w) => {
    win = w;
    Object.defineProperty(dom.window.document, 'visibilityState', { value: 'hidden', configurable: true });
    revealPageWorld(dom, w);
  });
  assert.equal(result.revealSweep, undefined, 'a hidden document must not be swept');
  assert.equal(win.rafCalls, 0, 'no animation frame may be waited for');
  // The lazy-load signal still scrolls, exactly as before the sweep existed:
  // one round (jsdom's scrollHeight never grows) and the restore.
  assert.ok(scrollToCalls.length >= 1 && scrollToCalls.length <= 4,
    `only the lazy-load round may scroll: ${JSON.stringify(scrollToCalls)}`);
  assert.deepEqual(revealOpacity(dom), ['0', '0']);
});

test('preExtractCleanup: a throwing reveal detection never blocks the cleanup (fail-open)', async () => {
  const html = `<!doctype html><html><body><h1>Hero</h1>${revealBlock(0, 2200)}</body></html>`;
  const { result, scrollToCalls } = await runCleanup(html, (dom, win) => {
    win.getComputedStyle = () => { throw new Error('hostile DOM'); };
  });
  assert.deepEqual(Object.keys(result).sort(), ['cookieDismissed', 'expandedCount', 'scrolledRounds']);
  assert.equal(scrollToCalls.length, 0);
});

test('preExtractCleanup: the reveal sweep still completes without requestAnimationFrame (fixed-step fallback)', async () => {
  const html = `<!doctype html><html><body><h1>Hero</h1>${revealBlock(0, 1000)}${revealBlock(1, 2200)}</body></html>`;
  const { result, dom } = await runCleanup(html, (dom, win) => revealPageWorld(dom, win, { withRaf: false }));
  assertSweep(result, 2, 2);
  assert.deepEqual(revealOpacity(dom), ['1', '1']);
});

test('preExtractCleanup: transparent text does not trigger a sweep when it is too little, or already inside the viewport', async () => {
  const tiny = `<!doctype html><html><body><h1>Hero</h1><section class="reveal" data-top="2000" style="opacity:0"><p>Back to top</p></section></body></html>`;
  const a = await runCleanup(tiny, (dom, win) => revealPageWorld(dom, win));
  assert.equal(a.scrollToCalls.length, 0, 'a tiny transparent control below the fold (a back-to-top button) must not move the page');
  assert.equal(a.result.revealSweep, undefined, 'and must not be reported as a sweep');

  const overlay = `<!doctype html><html><body><h1>Hero</h1>${revealBlock(0, 300)}</body></html>`;
  const b = await runCleanup(overlay, (dom, win) => revealPageWorld(dom, win));
  assert.equal(b.scrollToCalls.length, 0, 'transparent text intersecting the viewport is a permanently hidden overlay (an inactive carousel slide), not a reveal candidate');
  assert.deepEqual(Object.keys(b.result).sort(), ['cookieDismissed', 'expandedCount', 'scrolledRounds'],
    'the base result shape must not grow keys on a page the sweep skipped');
});

test('preExtractCleanup: does NOT expand controls inside chrome regions (nav/header/footer)', async () => {
  const html = `<!doctype html><html><body>
    <nav><button aria-expanded="false" id="nav-btn">展开菜单</button></nav>
    <header><button aria-expanded="false" id="hdr-btn">展开</button></header>
    <main><button aria-expanded="false" id="art-btn">展开</button></main>
  </body></html>`;
  const dom = new JSDOM(html, { url: 'https://example.com/' });
  const clicked = [];
  for (const id of ['nav-btn', 'hdr-btn', 'art-btn']) {
    dom.window.document.getElementById(id).addEventListener('click', () => clicked.push(id));
  }
  const fnBody = await loadSiblingFn('preExtractCleanup');
  const ctx = vm.createContext({
    document: dom.window.document,
    window: { scrollY: 0, scrollTo: () => {} },
    setTimeout,
  });
  const result = await vm.runInContext(`${fnBody}\npreExtractCleanup()`, ctx);
  assert.deepEqual(clicked, ['art-btn'], 'only the in-article expander may be clicked; nav/header disclosure widgets are site chrome (the reported GitHub mega-menu incident)');
  assert.equal(result.expandedCount, 1);
});

test('preExtractCleanup: returns a well-shaped result object even on a page with no banners/expand targets', async () => {
  const html = `<!doctype html><html><body><main>Plain article, nothing special.</main></body></html>`;
  const { result } = await runCleanup(html);
  assert.deepEqual(Object.keys(result).sort(), ['cookieDismissed', 'expandedCount', 'scrolledRounds']);
  assert.equal(result.cookieDismissed, false);
  assert.equal(result.expandedCount, 0);
});

// --- Virtualized/windowed-feed scroll-and-restore ---------------------------
// Ported from auditing crawl4ai's _handle_virtual_scroll -- a virtualized
// feed REPLACES off-screen items in the DOM as the user scrolls (unlike
// ordinary lazy-load, which only appends), so items snapshotted before a
// scroll round that are no longer present afterward must be restored as
// invisible clones for the later extraction pass to still see them.

test('preExtractCleanup: restores items that a simulated virtualized feed removed during scroll', async () => {
  const html = `<!doctype html><html><body>
    <div id="feed">
      <div class="post">Post Alpha content here</div>
      <div class="post">Post Beta content here</div>
      <div class="post">Post Gamma content here</div>
    </div>
  </body></html>`;
  const dom = new JSDOM(html, { url: 'https://example.com/' });
  const doc = dom.window.document;
  const feed = doc.getElementById('feed');

  // jsdom has no layout engine (scrollHeight/clientHeight always report 0);
  // stub them so the feed container passes the "meaningfully scrollable"
  // gate in findFeedCandidate, same technique already used elsewhere in this
  // suite for offsetWidth/offsetHeight.
  Object.defineProperty(dom.window.HTMLElement.prototype, 'scrollHeight', { configurable: true, get() { return this === feed ? 5000 : 0; } });
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', { configurable: true, get() { return this === feed ? 500 : 0; } });

  const fnBody = await loadSiblingFn('preExtractCleanup');

  // Simulate windowing: the first scrollTo call removes "Post Alpha" (as a
  // real virtualized list would when it scrolls out of the render window)
  // and appends a new "Post Delta" item -- child count stays roughly flat,
  // so the ordinary lazy-load "did it grow?" check alone wouldn't catch this.
  let scrollCalls = 0;
  const ctx = vm.createContext({
    document: doc,
    window: {
      scrollY: 0,
      innerHeight: 800,
      scrollTo: () => {
        scrollCalls++;
        if (scrollCalls === 1) {
          const alpha = [...feed.children].find((c) => c.textContent.includes('Alpha'));
          if (alpha) feed.removeChild(alpha);
          const delta = doc.createElement('div');
          delta.className = 'post';
          delta.textContent = 'Post Delta content here';
          feed.appendChild(delta);
        }
      },
    },
    setTimeout,
  });

  const result = await vm.runInContext(`${fnBody}\npreExtractCleanup()`, ctx);

  const restored = feed.querySelectorAll('[data-browsa-restored="1"]');
  assert.ok(restored.length >= 1, 'at least one removed item must be restored as a clone');
  const restoredText = [...restored].map((el) => el.textContent).join(' ');
  assert.match(restoredText, /Alpha/, 'the specific item removed mid-scroll (Alpha) must be among the restored clones');
  // Restored clones must be invisible (off-screen), not affecting layout
  assert.match(restored[0].style.cssText, /position:\s*absolute/, 'restored clone must be positioned off-screen, not display:none/hidden');
  assert.ok(result.feedItemsRestored >= 1);
});

test('preExtractCleanup: restores image-only (no visible text) feed items too (regression for falsy-empty-string hash key bug)', async () => {
  const html = `<!doctype html><html><body>
    <div id="feed">
      <div class="post"><img src="https://example.com/photo-alpha.jpg"></div>
      <div class="post"><img src="https://example.com/photo-beta.jpg"></div>
      <div class="post"><img src="https://example.com/photo-gamma.jpg"></div>
    </div>
  </body></html>`;
  const dom = new JSDOM(html, { url: 'https://example.com/' });
  const doc = dom.window.document;
  const feed = doc.getElementById('feed');

  Object.defineProperty(dom.window.HTMLElement.prototype, 'scrollHeight', { configurable: true, get() { return this === feed ? 5000 : 0; } });
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', { configurable: true, get() { return this === feed ? 500 : 0; } });

  const fnBody = await loadSiblingFn('preExtractCleanup');

  let scrollCalls = 0;
  const ctx = vm.createContext({
    document: doc,
    window: {
      scrollY: 0,
      innerHeight: 800,
      scrollTo: () => {
        scrollCalls++;
        if (scrollCalls === 1) {
          const alpha = [...feed.children].find((c) => c.querySelector('img').src.includes('alpha'));
          if (alpha) feed.removeChild(alpha);
          const delta = doc.createElement('div');
          delta.className = 'post';
          const img = doc.createElement('img');
          img.src = 'https://example.com/photo-delta.jpg';
          delta.appendChild(img);
          feed.appendChild(delta);
        }
      },
    },
    setTimeout,
  });

  const result = await vm.runInContext(`${fnBody}\npreExtractCleanup()`, ctx);

  const restored = feed.querySelectorAll('[data-browsa-restored="1"]');
  assert.ok(restored.length >= 1, 'at least one removed image-only item must be restored -- an empty textContent must not be silently skipped');
  const restoredSrcs = [...restored].map((el) => el.querySelector('img')?.src || '').join(' ');
  assert.match(restoredSrcs, /alpha/, 'the specific image-only item removed mid-scroll must be among the restored clones');
});

test('preExtractCleanup: does nothing feed-related on a page with no repeated-group container', async () => {
  const html = `<!doctype html><html><body><main>Just one plain article, no list.</main></body></html>`;
  const { result } = await runCleanup(html);
  assert.equal(result.feedItemsRestored, undefined, 'feedItemsRestored must not be set when no feed candidate was found');
});

// Regression: real user report — attaching
// https://hfviewer.com/blog/architecture-trends-over-5-years failed with
// "⚠ Failed to read page DOM: Frame with ID 0 was removed." The site's brand
// link is `<a id="brand" aria-expanded="false" href="/">`: it sits outside any
// nav/header (so the chrome exclusion misses it) and carries no danger word,
// so Step 2 clicked it, the tab navigated to the home page, and the frame the
// extraction was about to read was destroyed. Anchors are only safe when they
// cannot navigate — same rule interactiveSnapshot already applies.
test('preExtractCleanup: does NOT click an anchor with a real href (regression: navigating click destroyed the frame mid-attach)', async () => {
  const html = `<!doctype html><html><body>
    <main>
      <a id="brand" href="/" aria-expanded="false">hfviewer by embedl</a>
      <button aria-expanded="false" id="expand-btn">展开</button>
    </main>
  </body></html>`;
  const dom = new JSDOM(html, { url: 'https://example.com/blog/post' });
  let navClicked = false;
  dom.window.document.getElementById('brand').addEventListener('click', () => { navClicked = true; });
  const fnBody = await loadSiblingFn('preExtractCleanup');
  const ctx = vm.createContext({
    document: dom.window.document,
    window: { scrollY: 0, scrollTo: () => {} },
    setTimeout,
  });
  const result = await vm.runInContext(`${fnBody}\npreExtractCleanup()`, ctx);
  assert.equal(navClicked, false, 'an <a href="/"> must never be clicked: it navigates the tab and the extraction dies on a destroyed frame');
  assert.equal(result.expandedCount, 1, 'the genuine href-less expander next to it must still be clicked');
});

test('preExtractCleanup: still clicks href-less / hash / javascript: anchors (they are pure JS toggles)', async () => {
  const html = `<!doctype html><html><body>
    <main>
      <a id="a1" aria-expanded="false">展开一</a>
      <a id="a2" href="#" aria-expanded="false">展开二</a>
      <a id="a3" href="javascript:void(0)" aria-expanded="false">展开三</a>
    </main>
  </body></html>`;
  const dom = new JSDOM(html, { url: 'https://example.com/blog/post' });
  for (const id of ['a1', 'a2', 'a3']) {
    // Each click appends text so the zero-delta bail-out does not cut the pass.
    dom.window.document.getElementById(id).addEventListener('click', () => {
      const p = dom.window.document.createElement('p');
      p.textContent = `revealed by ${id} `.repeat(6);
      dom.window.document.querySelector('main').appendChild(p);
    });
  }
  const fnBody = await loadSiblingFn('preExtractCleanup');
  const ctx = vm.createContext({
    document: dom.window.document,
    window: { scrollY: 0, scrollTo: () => {} },
    setTimeout,
  });
  const result = await vm.runInContext(`${fnBody}\npreExtractCleanup()`, ctx);
  assert.equal(result.expandedCount, 3, 'href-less/#/javascript: anchors cannot navigate and must stay eligible');
});

// Regression: real user report — attaching
// https://labuladong.online/zh/ai-coding/llm/lora-fine-tuning/ degraded to the
// 124K-char full-text wall (autoMode=full) because Step 2 clicked the site's
// 「清除阅读历史」 button, which popped a destructive-confirmation dialog that
// Readability then scored as the article. Three guards pin the fix.

test('preExtractCleanup: expand candidates inside <aside> are site chrome and must not be clicked (aligned with isChromeNoise)', async () => {
  const html = `<!doctype html><html><body>
    <aside><button aria-expanded="false" id="sidebar-btn">清除阅读历史</button></aside>
    <main><button aria-expanded="false" id="content-btn">展开正文</button></main>
  </body></html>`;
  const dom = new JSDOM(html, { url: 'https://example.com/blog/post' });
  let sidebarClicked = false;
  dom.window.document.getElementById('sidebar-btn').addEventListener('click', () => { sidebarClicked = true; });
  const fnBody = await loadSiblingFn('preExtractCleanup');
  const ctx = vm.createContext({
    document: dom.window.document,
    window: { scrollY: 0, scrollTo: () => {} },
    setTimeout,
  });
  const result = await vm.runInContext(`${fnBody}\npreExtractCleanup()`, ctx);
  assert.equal(sidebarClicked, false, 'a sidebar utility button is chrome, not a content gate — clicking it armed a destructive action on the reported site');
  assert.equal(result.expandedCount, 1, 'the genuine expander in <main> must still be clicked');
});

test('preExtractCleanup: destructive labels (清除/clear/reset family) are vetoed even outside chrome regions', async () => {
  const html = `<!doctype html><html><body>
    <main>
      <button aria-expanded="false" id="clear-history">清除阅读历史</button>
      <button aria-expanded="false" id="clear-en">Clear reading history</button>
      <button aria-expanded="false" id="reset-en">Reset all</button>
    </main>
  </body></html>`;
  const dom = new JSDOM(html, { url: 'https://example.com/blog/post' });
  let clicked = 0;
  for (const id of ['clear-history', 'clear-en', 'reset-en']) {
    dom.window.document.getElementById(id).addEventListener('click', () => { clicked++; });
  }
  const fnBody = await loadSiblingFn('preExtractCleanup');
  const ctx = vm.createContext({
    document: dom.window.document,
    window: { scrollY: 0, scrollTo: () => {} },
    setTimeout,
  });
  const result = await vm.runInContext(`${fnBody}\npreExtractCleanup()`, ctx);
  assert.equal(clicked, 0, 'none of the destructive-label buttons may be clicked');
  assert.equal(result.expandedCount, 0);
});

// 2026-11-03 第二批审计（content-1）：Step 2 按 aria-expanded 属性选控件，
// 但 safeClick 曾只按 textContent 否决——aria-label-only 的「清除阅读历史」
// 空文字按钮被真实点击（expandedCount:1、onclick 触发，vm+jsdom 复现）。
// 否决标签面 = [textContent, aria-label, title, value] 空格连接并集。
test('preExtractCleanup: aria-label/title/value-only destructive controls are vetoed (label union)', async () => {
  const html = `<!doctype html><html><body>
    <main>
      <button aria-expanded="false" aria-label="清除阅读历史" id="aria-only"><svg></svg></button>
      <button aria-expanded="false" title="Clear reading history" id="title-only"><svg></svg></button>
      <input type="button" aria-expanded="false" value="重置设置" id="value-only">
    </main>
  </body></html>`;
  const dom = new JSDOM(html, { url: 'https://example.com/blog/post' });
  let clicked = 0;
  for (const id of ['aria-only', 'title-only', 'value-only']) {
    dom.window.document.getElementById(id).addEventListener('click', () => { clicked++; });
  }
  const fnBody = await loadSiblingFn('preExtractCleanup');
  const ctx = vm.createContext({
    document: dom.window.document,
    window: { scrollY: 0, scrollTo: () => {} },
    setTimeout,
  });
  const result = await vm.runInContext(`${fnBody}\npreExtractCleanup()`, ctx);
  assert.equal(clicked, 0, 'icon-only destructive controls must never be clicked, whichever field carries the label');
  assert.equal(result.expandedCount, 0);
});

test('preExtractCleanup: a benign aria-label-only expander is still clicked (no over-kill)', async () => {
  const html = `<!doctype html><html><body>
    <main><button aria-expanded="false" aria-label="展开剩余段落" id="benign"><svg></svg></button></main>
  </body></html>`;
  const dom = new JSDOM(html, { url: 'https://example.com/blog/post' });
  let clicked = false;
  dom.window.document.getElementById('benign').addEventListener('click', () => { clicked = true; });
  const fnBody = await loadSiblingFn('preExtractCleanup');
  const ctx = vm.createContext({
    document: dom.window.document,
    window: { scrollY: 0, scrollTo: () => {} },
    setTimeout,
  });
  const result = await vm.runInContext(`${fnBody}\npreExtractCleanup()`, ctx);
  assert.equal(clicked, true, 'a safe icon-only expander must stay eligible');
  assert.equal(result.expandedCount, 1);
});

test('preExtractCleanup: a click that pops a dialog is rolled back, the dialog dismissed, and the pass stops', async () => {
  const html = `<!doctype html><html><body>
    <main>
      <button aria-expanded="false" id="arm">Show more</button>
      <button aria-expanded="false" id="second">Show even more</button>
      <dialog id="dlg"><p>Confirm destructive action?</p><button id="cancel">取消</button></dialog>
    </main>
  </body></html>`;
  const dom = new JSDOM(html, { url: 'https://example.com/blog/post' });
  const doc = dom.window.document;
  let secondClicked = false;
  doc.getElementById('second').addEventListener('click', () => { secondClicked = true; });
  // The site's own handler: arming click opens the dialog, 取消 closes it.
  // (jsdom has no HTMLDialogElement.close(), so the handler mirrors what a
  // real browser's close() does via the reflected `open` attribute.)
  doc.getElementById('arm').addEventListener('click', () => { doc.getElementById('dlg').open = true; });
  doc.getElementById('cancel').addEventListener('click', () => { doc.getElementById('dlg').open = false; });
  const fnBody = await loadSiblingFn('preExtractCleanup');
  const ctx = vm.createContext({
    document: doc,
    window: { scrollY: 0, scrollTo: () => {} },
    setTimeout,
  });
  const result = await vm.runInContext(`${fnBody}\npreExtractCleanup()`, ctx);
  assert.equal(doc.getElementById('dlg').open, false, 'a dialog the pass opened must be dismissed, not left for Readability to score as the article');
  assert.equal(result.expandedCount, 0, 'a dialog-opening click expanded no content — must not count as an expansion');
  assert.equal(result.dialogsDismissed, 1);
  assert.equal(secondClicked, false, 'the pass must stop once a click has popped a dialog');
});
