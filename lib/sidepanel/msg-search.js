// lib/sidepanel/msg-search.js — in-conversation text search (Ctrl+F), extracted
// verbatim from sidepanel.js (Phase 3 of the modularization refactor).
// Self-contained but for revealFolded (heading-fold.js) and the panel-chrome
// table: only touches its own module state and the #messages DOM.

import { $, isImeComposing, smoothOrAuto } from './ui-utils.js';
import { revealFolded, expandCollapsedReply } from './heading-fold.js';
import { SEARCH_SKIP } from './panel-chrome.js';
import { t } from '../i18n.js';

const messagesEl = () => document.getElementById('messages');

let _searchMatches = [];
let _searchIdx = -1;
let _searchDebounce = null;
// The host uses this to drop its stay-at-bottom intent before we jump to a
// match: the new MutationObserver would otherwise re-anchor to the bottom on
// the search's own <mark> mutations.
let _onNavigate = null;

export function initMsgSearch(opts = {}) {
  if (typeof opts.onNavigate === 'function') _onNavigate = opts.onNavigate;
  const bar = $('msg-search-bar');
  const input = $('msg-search-input');
  if (!bar || !input) return;

  // Debounced: doMsgSearch is two full-tree passes (clearHighlights+normalize,
  // then TreeWalker) over every bubble — running it per keystroke on a long
  // conversation wastes whole-tree DOM work on intermediate queries nobody
  // sees. 120ms trailing keeps it feeling instant; Enter still cycles the
  // matches of the last committed query.
  input.addEventListener('input', () => {
    clearTimeout(_searchDebounce);
    _searchDebounce = setTimeout(() => doMsgSearch(input.value), 120);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !isImeComposing(e)) {
      e.preventDefault();
      if (e.shiftKey) prevSearchMatch(); else nextSearchMatch();
    }
    // stopPropagation：搜索框是最顶层——关掉即可，不让 Esc 再穿透到 document
    // 链上把抽屉/流一起关掉（此前搜索+抽屉同开，一次 Esc 两层全关）。
    if (e.key === 'Escape') { e.stopPropagation(); closeMsgSearch(); }
  });
  $('msg-search-prev')?.addEventListener('click', prevSearchMatch);
  $('msg-search-next')?.addEventListener('click', nextSearchMatch);
  $('msg-search-close')?.addEventListener('click', closeMsgSearch);
}

export function openMsgSearch() {
  const bar = $('msg-search-bar');
  if (!bar) return;
  bar.hidden = false;
  $('msg-search-input')?.focus();
}

export function closeMsgSearch() {
  const bar = $('msg-search-bar');
  if (!bar) return;
  bar.hidden = true;
  clearTimeout(_searchDebounce); // a queued keystroke search must not re-mark after close
  clearSearchHighlights();
  _searchMatches = [];
  _searchIdx = -1;
  const input = $('msg-search-input');
  if (input) input.value = '';
  if ($('msg-search-count')) $('msg-search-count').textContent = '';
}

function doMsgSearch(query) {
  clearSearchHighlights();
  _searchMatches = [];
  _searchIdx = -1;
  const countEl = $('msg-search-count');
  if (!query.trim()) { if (countEl) countEl.textContent = ''; return; }

  const q = query.toLowerCase();
  // Walk text nodes in messages, wrap matches in <mark>
  const walk = document.createTreeWalker(messagesEl(), NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => {
      const p = node.parentElement;
      if (!p) return NodeFilter.FILTER_REJECT;
      // Panel chrome (panel-chrome.js SEARCH_SKIP) is never searched. Neither
      // are SVG/KaTeX text nodes — not because they are chrome, but because
      // they must never be split: a <mark> inside <svg> is HTML-namespace and
      // renders NOTHING (the matched diagram label vanishes for the whole
      // search session); KaTeX's split MathML/HTML twins break the same way
      // (2026-11-05).
      if (p.closest(`${SEARCH_SKIP}, svg, .katex`))
        return NodeFilter.FILTER_REJECT;
      return node.textContent.toLowerCase().includes(q)
        ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    }
  });

  // Collect first, mutate after. Replacing a node while the TreeWalker stands
  // on it detaches the walker's current node and nextNode() returns null, so
  // every match after the FIRST text node with a hit was silently dropped
  // (two paragraphs each containing the query → "1 / 1").
  const hits = [];
  let node;
  while ((node = walk.nextNode())) hits.push(node);

  const marks = [];
  for (const node of hits) {
    const text = node.textContent;
    const lower = text.toLowerCase();
    let pos = 0;
    const frag = document.createDocumentFragment();
    let idx;
    while ((idx = lower.indexOf(q, pos)) !== -1) {
      if (idx > pos) frag.appendChild(document.createTextNode(text.slice(pos, idx)));
      const mark = document.createElement('mark');
      mark.className = 'search-highlight';
      mark.textContent = text.slice(idx, idx + q.length);
      frag.appendChild(mark);
      marks.push(mark);
      pos = idx + q.length;
    }
    if (pos < text.length) frag.appendChild(document.createTextNode(text.slice(pos)));
    node.parentNode.replaceChild(frag, node);
  }
  _searchMatches = marks;
  if (countEl) countEl.textContent = marks.length ? `1 / ${marks.length}` : t('noResults', 'No results');
  if (marks.length) { _searchIdx = 0; highlightSearchMatch(0); }
}

/** Open what the panel keeps shut around `node` before the search scrolls to
 *  it: a closed <details> (a finished think block, one the model wrote) and a
 *  追问 card folded down give the hit no box — scrollIntoView moves nothing,
 *  and what was painted at the hit's box was the heading under it (measured
 *  2026-12-21). The promise revealFolded keeps for heading folds: a hit is
 *  never scrolled to while it cannot be seen; like an unfolded heading they
 *  stay open. A reply the user collapsed is expanded by
 *  expandCollapsedReply (the window would scroll its own expand control
 *  away). NOT the live think block: its `open` belongs to the streaming auto
 *  policy (render.js). A card is expanded through its own fold button, so the
 *  saved thread state follows (a bare class write would not). */
function revealClosed(node) {
  expandCollapsedReply(node);
  for (let el = node; el && el.parentElement; el = el.parentElement) {
    if (el.tagName === 'DETAILS') {
      if (!el.open && !el.classList.contains('live-think')) el.open = true;
    } else if (el.classList.contains('detail-thread-card') && el.classList.contains('collapsed')) {
      el.querySelector('.detail-thread-fold')?.click();
    }
  }
}

function highlightSearchMatch(i) {
  _searchMatches.forEach((m, idx) => m.classList.toggle('search-highlight-active', idx === i));
  if (_searchMatches[i]) {
    // Let the host clear stickToBottom BEFORE the jump; otherwise the
    // MutationObserver sees our <mark> insertions while the intent is still
    // true and re-anchors to the bottom, undoing the search navigation.
    _onNavigate?.();
    // 命中落在看不见的内容里：先展开再滚，否则滚到一个不可见的位置
    // （关着的 <details> 里的元素、display:none 的卡片里，scrollIntoView 不动）。
    revealFolded(_searchMatches[i]);
    revealClosed(_searchMatches[i]);
    // behavior 走 smoothOrAuto：系统「减少动态效果」时平滑滚动降级为 auto
    // （CSS 的 media query 管不到 JS 的 behavior 参数）。
    _searchMatches[i].scrollIntoView({ block: 'center', behavior: smoothOrAuto() });
    const countEl = $('msg-search-count');
    if (countEl) countEl.textContent = `${i + 1} / ${_searchMatches.length}`;
  }
}

function nextSearchMatch() {
  if (!_searchMatches.length) return;
  _searchIdx = (_searchIdx + 1) % _searchMatches.length;
  highlightSearchMatch(_searchIdx);
}

function prevSearchMatch() {
  if (!_searchMatches.length) return;
  _searchIdx = (_searchIdx - 1 + _searchMatches.length) % _searchMatches.length;
  highlightSearchMatch(_searchIdx);
}

function clearSearchHighlights() {
  // Unwrap all <mark class="search-highlight"> back to plain text
  for (const mark of messagesEl().querySelectorAll('mark.search-highlight')) {
    mark.replaceWith(document.createTextNode(mark.textContent));
  }
  // Merge adjacent text nodes left by replaceWith
  messagesEl().normalize();
}
