// lib/sidepanel/heading-fold.js — click a Markdown heading in a finished
// assistant reply to fold the blocks under it, Feishu-doc style (2026-12-20).
//
// A fold is the `hidden` attribute on each following sibling of the heading,
// up to the next heading of equal or higher level. Deliberately NO wrapper
// element around a section: 追问 cards address their anchor block by
// child-index path inside the bubble (detail-thread.js anchorPath), so the
// bubble's child list must keep exactly the shape marked produced. For the
// same reason a fold never hides the panel chrome living in that list (action
// bar, timestamp, provider chip, 追问 cards — panel-chrome.js FOLD_KEEP): those
// are skipped and the fold runs past them.
//
// State is DOM-only (aria-expanded on the button) and dies with the DOM: an
// innerHTML re-render (continuation, retry, history rebuild) comes back fully
// expanded — the same contract as the per-message .collapsed fold.

import { ICONS } from './icons.js';
import { FOLD_KEEP } from './panel-chrome.js';
import { t } from '../i18n.js';

const BTN_CLASS = 'heading-fold-btn';
const FOLDED_CLASS = 'is-folded';
// "this element is hidden BY the fold". The `hidden` attribute can also be
// the content's own (a renderer's hidden block); that one must stay hidden
// when the section is expanded again, so only elements carrying this marker
// are ever un-hidden.
const OWNED_ATTR = 'data-fold-hidden';

// The same walk over a bubble's headings — reply-toc.js imports these too.
export const isHeading = (el) => /^H[1-6]$/.test(el?.tagName || '');
export const levelOf = (el) => Number(el.tagName[1]);

/** Index one past the last block the heading at children[i] owns: the next
 *  heading of equal or higher level ends the section, a deeper one doesn't. */
export function headingSectionEnd(children, i) {
  const level = levelOf(children[i]);
  let j = i + 1;
  while (j < children.length && !(isHeading(children[j]) && levelOf(children[j]) <= level)) j++;
  return j;
}

/** Blocks a fold of children[i] hides (everything in its section but chrome). */
function foldableBlocks(children, i, end) {
  const out = [];
  for (let j = i + 1; j < end; j++) if (!children[j].matches(FOLD_KEEP)) out.push(children[j]);
  return out;
}

function setHidden(el, on) {
  if (on) {
    // Already hidden by its owner: leave it alone, and claim nothing — a
    // block we did not hide must not be revealed by a later unfold.
    if (el.hidden) return;
    el.setAttribute(OWNED_ATTR, '');
    el.hidden = true;
  } else if (el.hasAttribute(OWNED_ATTR)) {
    el.removeAttribute(OWNED_ATTR);
    el.hidden = false;
  }
}

const foldButton = (heading) => heading.querySelector(`.${BTN_CLASS}`);
const isFolded = (heading) => foldButton(heading)?.getAttribute('aria-expanded') === 'false';

/** Fold or unfold `heading`'s section. Unfolding an outer heading restores
 *  the inner folds it swallowed (their buttons still say collapsed). */
export function setHeadingFolded(heading, folded) {
  if (!isHeading(heading) || !heading.parentElement) return;
  const kids = [...heading.parentElement.children];
  const i = kids.indexOf(heading);
  const end = headingSectionEnd(kids, i);
  for (const block of foldableBlocks(kids, i, end)) setHidden(block, folded);
  foldButton(heading)?.setAttribute('aria-expanded', String(!folded));
  heading.classList.toggle(FOLDED_CLASS, folded);
  if (!folded) {
    for (let j = i + 1; j < end; j++) {
      if (isHeading(kids[j]) && isFolded(kids[j])) setHeadingFolded(kids[j], true);
    }
  }
}

/** A non-collapsed selection that starts or ends inside `node` — i.e. the
 *  click ended a drag-selection, not a plain click. Range containers, not
 *  Selection.containsNode(): the latter is unreliable across engines. */
function selectionTouches(node) {
  const sel = document.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
  const range = sel.getRangeAt(0);
  return node.contains(range.startContainer) || node.contains(range.endContainer);
}

function onHeadingClick(e) {
  const heading = e.currentTarget;
  // A link inside the heading keeps its own action.
  if (e.target.closest?.('a')) return;
  // A drag that selected heading text ends as a click on the heading — that
  // is a selection, not a toggle. A plain click collapsed the selection on
  // mousedown already, so a non-collapsed selection here can only be a drag.
  if (!e.target.closest?.(`.${BTN_CLASS}`) && selectionTouches(heading)) return;
  setHeadingFolded(heading, !isFolded(heading));
}

/**
 * Give every foldable top-level heading of `el` its chevron button. Runs last
 * in finishBubble, so the fenced renderers have already swapped their blocks
 * and the child list is final. Idempotent (a heading keeps its one button).
 * A heading with nothing foldable under it (trailing heading, or only chrome)
 * gets no button and no pointer.
 */
export function applyHeadingFolds(el) {
  if (!el?.children) return;
  const kids = [...el.children];
  for (let i = 0; i < kids.length; i++) {
    const heading = kids[i];
    if (!isHeading(heading) || foldButton(heading)) continue;
    if (foldableBlocks(kids, i, headingSectionEnd(kids, i)).length === 0) continue;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = BTN_CLASS;
    btn.setAttribute('aria-expanded', 'true');
    const label = t('collapseExpandTitle', 'Collapse/expand');
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.innerHTML = ICONS.chevron;
    heading.insertBefore(btn, heading.firstChild);
    heading.classList.add('heading-foldable');
    heading.addEventListener('click', onHeadingClick);
  }
}

/**
 * Unfold every heading whose folded section contains `node` — the in-panel
 * search uses it before scrolling to a match, so a hit inside a folded (and
 * nested-folded) section is never scrolled to while invisible. Folds that do
 * not contain `node` are left as they are.
 */
export function revealFolded(node) {
  for (let block = node; block; block = block.parentElement) {
    if (!block.hasAttribute?.(OWNED_ATTR)) continue;
    const kids = [...block.parentElement.children];
    const at = kids.indexOf(block);
    for (let k = 0; k < at; k++) {
      if (isFolded(kids[k]) && headingSectionEnd(kids, k) > at) setHeadingFolded(kids[k], false);
    }
  }
}

/**
 * Expand the reply `node` sits in if the user collapsed it. Call it before
 * anything of the panel's scrolls or focuses to a place INSIDE a reply: the
 * search, a 目录 jump, a 追问 card opening on it. A collapsed reply is a 150px
 * window that is itself a scroll container (`.msg.assistant.collapsed`:
 * max-height + overflow-y hidden), so such a scroll lands the place inside the
 * window and carries the action bar — the expand control the stylesheet
 * promises stays visible — out of it (511px above on a 目录 jump, measured
 * 2026-12-21), with no way back for a pointer. Removing the class is exactly
 * what the fold button does (sidepanel.js addMsgActions); the reply's own
 * scroll position goes with it, since an expanded reply is no scroll container.
 */
export function expandCollapsedReply(node) {
  for (let el = node; el && el.parentElement; el = el.parentElement) {
    if (el.classList.contains('msg') && el.classList.contains('collapsed')) el.classList.remove('collapsed');
  }
}
