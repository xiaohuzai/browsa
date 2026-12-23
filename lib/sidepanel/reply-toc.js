// lib/sidepanel/reply-toc.js — a small "目录" (contents) chip on replies that
// have several headings. It opens a popover listing the reply's headings by
// level, and clicking one jumps to it (Feishu-doc outline, 2026-12-20).
//
// The chip has a ROW OF ITS OWN (`.reply-toc-row`) right under the reply's
// provider label — never on the label's line: the label names the sender, the
// chip is a control, and on one line they read as one string. On one line it
// also collided (measured 2026-12-21, Chrome 159, a 360px panel): after
// "Agent Bridge · codex" the chip stopped 3px short of the five action icons,
// and after a longer label it sat under them: its centre under Delete — the
// first click armed it, a retry a second later deleted the reply (real clicks
// on the previous package) — and on a touch screen, where the bar is always
// shown, nothing reached the chip at all.
//
// The ROW is STICKY (CSS in sidepanel.css): a long reply's top scrolls away,
// and a 目录 entry that is only reachable by scrolling back to the top would
// throw away the very reading position it is supposed to report. The label
// stays what it is in every other reply and scrolls away. Pinned, reply text
// scrolls under the chip, so the row is a PLATE around the chip painted with
// the page background — hugging the chip, never a strip across the reply: a
// strip showed as a darker band over every reply with a chip, standing still
// (user report 2026-12-22; the numbers are in the stylesheet). The row is
// (re)mounted from the tail of finishBubble like the heading fold. A label
// that lands after it (the main-chat DONE path adds the label after
// finishBubble) is PREPENDED by addProviderChip, so the order holds with no
// second mount.
//
// The row is panel chrome that carries a text node, so it is registered in
// panel-chrome.js (copied: no; searched: no; a fold keeps it; a 追问 card
// never anchors under it — 「目录」 is a heading a reply may well have) — the
// readers of a bubble's rendered text all derive from that table. The 追问 quote offsets
// count it like the provider label — the card re-highlights only after the
// label and the row are back, and falls back to locating the quote text when
// the two renders' chrome differs.
//
// The popover is ONE shared top-layer element (`popover="auto"`: the browser
// provides light dismiss, Esc, the toggle events and — through the chip's
// popovertarget — the chip's aria-expanded). No `role="menu"`: these are
// in-page links, not a menu, so no arrow-key contract is promised. Popover API
// only, no fallback: the manifest floor (Chrome 116) has it. jsdom has not —
// lib-reply-toc.test.mjs stands in for the browser, so the unit tests run this
// same path. Positioning is JS, clamped to the viewport: CSS anchor positioning
// is outside the Chrome 116 floor, and even where it exists it cannot keep a
// 320px panel inside a 360px viewport when the trigger sits mid-line.

import { t, tSub } from '../i18n.js';
import { ICONS } from './icons.js';
import { smoothOrAuto } from './ui-utils.js';
import { isHeading, levelOf, revealFolded, expandCollapsedReply } from './heading-fold.js';

export const TOC_MIN_HEADINGS = 3;
const CHIP_CLASS = 'reply-toc-btn';
const ROW_CLASS = 'reply-toc-row';
const POPOVER_ID = 'browsa-reply-toc';
const POPOVER_WIDTH = 320;
const MAX_HEIGHT = 480;
// What the list asks for, estimated before the popover is on screen (a closed
// [popover] has no box to measure): one row at .reply-toc-item's font-size,
// line-height and padding in sidepanel.css (≈30px; ≈44px on touch screens, where
// the same rule pads the rows), rounded up, plus the popover's own 6px padding
// and 1px border.
const ITEM_HEIGHT = 31;
const ITEM_HEIGHT_TOUCH = 45;
const POPOVER_CHROME = 14;
// Scrolling the reply closes the popover — but a trackpad fling that is still
// decaying under the click must not close it on its very next frame.
const OPEN_GRACE_MS = 300;

const state = { bubble: null, idSeq: 0, jumpSeq: 0, onScroll: null, openedAt: 0 };
/** The scroll container that moves this reply: a 追问 card's own for a card
 *  reply, the transcript for a main-chat one. */
const scrollerOf = (bubble) => bubble?.closest('.detail-thread-messages') || bubble?.closest('.messages') || null;

/** The reply's headings: direct children of the bubble (what marked produced). */
function replyHeadings(bubble) {
  return [...(bubble?.children || [])].filter(isHeading);
}
const popoverEl = () => document.getElementById(POPOVER_ID);

function ensurePopover() {
  let pop = popoverEl();
  if (pop) return pop;
  pop = document.createElement('nav');
  pop.id = POPOVER_ID;
  pop.className = 'reply-toc';
  pop.setAttribute('popover', 'auto');
  pop.setAttribute('aria-label', t('replyToc', 'Contents'));
  pop.innerHTML = '<ol class="reply-toc-list"></ol>';
  // The browser fires `toggle` after every show and hide — ours, and the ones
  // that are not (light dismiss, Esc).
  pop.addEventListener('toggle', (e) => { if (e.newState === 'open') didOpen(); else didClose(); });
  pop.addEventListener('click', (e) => {
    const link = e.target.closest?.('a.reply-toc-item');
    if (!link) return;
    e.preventDefault(); // the jump is ours: reveal folds first, then scroll
    const heading = state.bubble?.querySelector(`[id="${(link.getAttribute('href') || '').slice(1)}"]`);
    if (heading) jumpTo(heading);
  });
  document.body.appendChild(pop);
  return pop;
}

function makeChip() {
  const chip = document.createElement('button');
  chip.type = 'button';
  chip.className = CHIP_CLASS;
  chip.setAttribute('popovertarget', POPOVER_ID);
  chip.innerHTML = `${ICONS.list}<span></span>`;
  chip.addEventListener('click', (e) => onChipClick(e, chip));
  return chip;
}

/** The chip's row — a direct child of the bubble. */
const rowOf = (bubble) => bubble.querySelector(`:scope > .${ROW_CLASS}`);

function makeRow() {
  const row = document.createElement('div');
  row.className = ROW_CLASS;
  row.appendChild(makeChip());
  return row;
}

/** Take the row (and what it stamped) off a reply that no longer deserves one. */
function removeReplyToc(bubble) {
  rowOf(bubble)?.remove();
  bubble.classList.remove('has-reply-toc', 'has-open-card');
}

/**
 * Mount, move or remove the reply's 目录 chip row. Idempotent; call it after
 * every content re-render (finishBubble's tail).
 * A reply with fewer than TOC_MIN_HEADINGS headings gets none (and loses one
 * it no longer deserves). State for sidepanel.css is CLASS STAMPING, never
 * `:has()` on the bubble (the `.has-live-diagram` rule): streaming re-matches
 * an ancestor `:has()` every frame. `.has-reply-toc` scopes the jump's
 * scroll-margin and the touch room above the row; `.has-open-card` un-pins the
 * row under an open 追问 card (syncPin).
 */
export function applyReplyToc(bubble) {
  if (!bubble?.children) return;
  const headings = replyHeadings(bubble);
  if (headings.length < TOC_MIN_HEADINGS) {
    removeReplyToc(bubble);
    return;
  }
  // Our own ids, always overwritten: a model-supplied id in raw HTML could be
  // duplicated across replies, and the jump resolves the id in the document.
  for (const h of headings) {
    h.id = `rtoc-${++state.idSeq}`;
    h.tabIndex = -1; // focus target after a jump (focus({preventScroll:true}))
  }
  const row = rowOf(bubble) || makeRow();
  const next = row.firstElementChild || row.appendChild(makeChip()); // a row left without its chip
  next.lastElementChild.textContent = t('replyToc', 'Contents');
  const label = tSub('replyTocTitle', 'Table of contents ($1 headings) — click one to jump', headings.length);
  next.title = label;
  next.setAttribute('aria-label', label);
  // Right under the source label when there is one, else first in the bubble.
  const provider = bubble.querySelector(':scope > .msg-provider');
  if (provider ? row.previousElementSibling !== provider : row.parentElement !== bubble) {
    if (provider) provider.after(row);
    else bubble.insertBefore(row, bubble.firstChild);
  }
  bubble.classList.add('has-reply-toc');
  syncPin(bubble);
  listenForCardChanges();
}

/** An OPEN 追问 card is a child of the bubble, so a sticky chip row would
 *  pin itself across the card (over the card reply's own row and over
 *  whatever a jump landed there). Cards open, fold and close through clicks,
 *  and a re-render re-runs applyReplyToc — a click is followed by this; the
 *  scroll hook is the safety net for any other path, since the overlap only
 *  ever shows while scrolling. */
function syncPin(bubble) {
  bubble.classList.toggle('has-open-card', !!bubble.querySelector('.detail-thread-card:not(.collapsed)'));
}

// jsdom harnesses do not all inject requestAnimationFrame (same fallback as
// outline-rail.js); the real sidepanel always has it.
const raf = (cb) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(cb) : setTimeout(cb, 0));
let listening = false;
let syncQueued = false;
function listenForCardChanges() {
  if (listening) return;
  listening = true;
  const queue = () => {
    if (syncQueued) return;
    syncQueued = true;
    raf(() => {
      syncQueued = false;
      document.querySelectorAll('.msg.assistant.has-reply-toc').forEach(syncPin);
    });
  };
  document.addEventListener('click', queue, true);
  document.addEventListener('scroll', queue, { capture: true, passive: true });
}

function onChipClick(e, chip) {
  const bubble = chip.closest('.msg.assistant');
  if (!bubble) return;
  // List + position BEFORE the native toggle paints the popover.
  state.bubble = bubble;
  const pop = ensurePopover();
  buildList(bubble);
  positionPopover(pop, chip);
}

/** The heading whose section is on screen: the last one above the scroller's
 *  first quarter. Hidden headings (inside a folded section) have no box. */
export function currentHeadingIndex(headings, scroller) {
  const box = scroller?.getBoundingClientRect?.();
  const edge = box && box.height > 0 ? box.top + box.height * 0.25 : 0;
  let idx = 0;
  headings.forEach((h, i) => {
    const r = h.getBoundingClientRect();
    if (r.height > 0 && r.top <= edge) idx = i;
  });
  return idx;
}

function buildList(bubble) {
  const headings = replyHeadings(bubble);
  const minLevel = Math.min(...headings.map(levelOf));
  const current = currentHeadingIndex(headings, scrollerOf(bubble) || bubble.parentElement);
  const list = ensurePopover().firstElementChild;
  list.innerHTML = '';
  headings.forEach((h, i) => {
    const li = document.createElement('li');
    const link = document.createElement('a');
    link.className = 'reply-toc-item';
    link.href = `#${h.id}`;
    link.style.setProperty('--lvl', Math.min(levelOf(h) - minLevel, 4));
    link.textContent = h.textContent.replace(/\s+/g, ' ').trim();
    if (i === current) {
      link.classList.add('is-current');
      link.setAttribute('aria-current', 'true');
      // Focus lands here when the popover is shown (the popover is the LAST
      // element of body, so plain Tab order would walk the bubble's buttons first).
      link.setAttribute('autofocus', '');
    }
    li.appendChild(link);
    list.appendChild(li);
  });
}

/** Pin the popover next to the chip, inside the viewport: below the chip
 *  unless the list would not fit there and there is more room above; never
 *  wider than the viewport minus a margin. Pure geometry over two rects and
 *  the height the list wants — exported for tests. */
export function tocPlacement(chipRect, viewport, wanted = MAX_HEIGHT) {
  const width = Math.min(POPOVER_WIDTH, viewport.width - 16);
  const left = Math.max(8, Math.min(chipRect.left, viewport.width - width - 8));
  const below = viewport.height - chipRect.bottom - 12;
  const above = chipRect.top - 12;
  const openUp = below < wanted && above > below;
  const room = openUp ? above : below;
  return {
    left,
    top: openUp ? null : chipRect.bottom + 4,
    bottom: openUp ? viewport.height - chipRect.top + 4 : null,
    maxHeight: Math.max(96, Math.min(MAX_HEIGHT, room)),
  };
}

// jsdom has no matchMedia (same guard as ui-utils smoothOrAuto).
const touchRows = () => typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;

function positionPopover(pop, chip) {
  const items = pop.querySelectorAll('.reply-toc-item').length;
  const p = tocPlacement(
    chip.getBoundingClientRect(),
    { width: window.innerWidth, height: window.innerHeight },
    POPOVER_CHROME + (touchRows() ? ITEM_HEIGHT_TOUCH : ITEM_HEIGHT) * items,
  );
  pop.style.left = `${p.left}px`;
  pop.style.top = p.top == null ? 'auto' : `${p.top}px`;
  pop.style.bottom = p.bottom == null ? 'auto' : `${p.bottom}px`;
  pop.style.maxHeight = `${p.maxHeight}px`;
  // Which side of the chip the list sits on, for the open/close motion in
  // sidepanel.css: it arrives from its trigger.
  pop.dataset.side = p.top == null ? 'top' : 'bottom';
}

const isOpen = () => popoverEl()?.matches(':popover-open') === true;

function didOpen() {
  const pop = popoverEl();
  const current = pop?.querySelector('.is-current');
  // Scroll the LIST (never an ancestor): the popover is a body child, but a
  // scrollIntoView here would still walk up to #messages and close us.
  if (current) pop.scrollTop = Math.max(0, current.offsetTop - pop.clientHeight / 2);
  const scroller = scrollerOf(state.bubble);
  if (scroller) {
    state.openedAt = performance.now();
    state.onScroll = () => { if (performance.now() - state.openedAt >= OPEN_GRACE_MS) closeToc(); };
    scroller.addEventListener('scroll', state.onScroll, { passive: true });
  }
}

function detachScrollHook() {
  if (!state.onScroll) return;
  scrollerOf(state.bubble)?.removeEventListener('scroll', state.onScroll);
  state.onScroll = null;
}
function didClose() { detachScrollHook(); }

export function closeToc() {
  if (!isOpen()) return;
  // Synchronously: hidePopover() only fires `toggle` (and so didClose) as a
  // later task, and our own jump scrolls right after calling this.
  detachScrollHook();
  popoverEl().hidePopover();
}

let flashTimer = null;
/** Jump to a heading: close first (our own scroll must not be read as the
 *  user scrolling away), reveal any fold that hides it, scroll, then move
 *  focus and flash. The scroll is awaited — Chrome resolves its Promise when
 *  the smooth scroll lands (at once when nothing needs to scroll; older
 *  engines return undefined and the flash simply starts with the scroll); a
 *  token drops the flash of a superseded jump. Whether the heading shows a
 *  focus ring is left to `:focus-visible`: off after a mouse click or a tap,
 *  on after Enter — measured, both ways. */
export async function jumpTo(heading) {
  const seq = ++state.jumpSeq;
  closeToc();
  expandCollapsedReply(heading); // a collapsed reply would scroll its 150px window, not the transcript
  revealFolded(heading);
  await heading.scrollIntoView({ block: 'start', behavior: smoothOrAuto() });
  if (seq !== state.jumpSeq) return;
  heading.focus({ preventScroll: true });
  heading.classList.remove('toc-target');
  void heading.offsetWidth; // restart the flash animation
  heading.classList.add('toc-target');
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => heading.classList.remove('toc-target'), 1600);
}
