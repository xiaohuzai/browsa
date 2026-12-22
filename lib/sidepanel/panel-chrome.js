// lib/sidepanel/panel-chrome.js — the panel's own pieces in and around a
// message bubble (everything that is not the model's content; plus the outline
// rail, which is the transcript's own), and what each reader of a bubble does
// with them. One row per piece; the readers derive
// their selectors from the rows, so a new piece is registered here and nowhere
// else. A piece without a row is treated as content: folded, copied and
// searched like the reply.
//
//   fold    a heading fold never hides it (heading-fold.js; it only matters
//           where the piece is a direct child of a bubble)
//   copy    left out of the copy button's fallback text (render.js
//           bubbleCopyText reads a clone of the whole bubble)
//   select  left out of the selected fragment when a selection that contains
//           formulas is copied (math-copy.js stripCopyChrome)
//   search  its text nodes are never touched by the in-conversation search
//           (msg-search.js)
//   notAnchor  a 追问 card never anchors under it (detail-thread.js): a piece
//           that carries text and sits at the TOP of a reply, where a match on
//           that text would lift a card off its block — 「目录」 is a heading a
//           reply may well have
//
// 1 = the row's own selector; a string = that selector instead, for a reader
// that deals with one part of the piece; no key = its text is content.
//
// The two sibling walks — detail-thread.js finding the cards after a bubble,
// sidepanel.js finding the user bubble before one — skip anything registered
// here (isPanelChrome): a bubble's chrome siblings are the pieces the panel
// inserts next to it, and no registered piece can be a message.
//
// Deliberately content: a 追问 card is searched (it is conversation) and
// follows a selection that covers it, but the copy button must not append the
// side conversation to its host reply; an error bubble's parts (`.err-*`) are
// what the user wants to copy and search; a think block is folded with its
// section and searched like the reply. Provider labels, timestamps and tool
// lines stay searchable on purpose: a hit on them is a way back to the turn.

export const PANEL_CHROME = [
  // Direct children of an assistant bubble.
  { sel: '.msg-provider', fold: 1, copy: 1, select: 1, notAnchor: 1 },
  { sel: '.reply-toc-row', fold: 1, copy: 1, select: 1, search: 1, notAnchor: 1 },
  { sel: '.msg-time', fold: 1, copy: 1, select: 1 },
  { sel: '.msg-actions', fold: 1, copy: 1, select: 1, search: 1 },
  { sel: '.recovered-interruption', fold: 1, copy: 1, select: 1 },
  { sel: '.detail-thread-card', fold: 1, copy: 1 },
  // "N steps" fold: a sibling while the turn runs, moved into the bubble of an
  // entry that was interrupted before any text.
  { sel: '.tool-history', fold: 1, copy: 1, select: 1 },
  // A think block the reply itself contains.
  { sel: '.think-block', fold: 0, copy: 1, search: '.think-block summary' },
  { sel: '.think-block > summary', select: 1 },
  // An error bubble's parts — chrome by class, content by nature.
  { sel: '.err-head', fold: 1 },
  { sel: '.err-actions', fold: 1 },
  { sel: '.err-detail', fold: 1 },
  { sel: '.err-more', fold: 1 },
  // Siblings the panel inserts next to a bubble.
  { sel: '.wait-indicator', fold: 1 },
  { sel: '.tool-progress', fold: 1 },
  { sel: '.token-usage', fold: 1, copy: 1, select: 1, search: 1 },
  { sel: '.msg-action-row', fold: 1 },
  { sel: '.choice-request', fold: 1 },
  { sel: '.approval-card', fold: 1 },
  { sel: '.clarify-card', fold: 1 },
  // Inside content blocks.
  { sel: '.code-copy-btn', copy: 1, select: 1 },
  { sel: '.think-copy-btn', copy: 1, select: 1 },
  { sel: '.mermaid-toolbar', copy: 1, select: 1 },
  // A diagram that failed to render: the card's buttons and its "view source"
  // header are chrome; the message and the fenced source stay.
  { sel: '.mermaid-err-copy', copy: 1, select: 1 },
  { sel: '.mermaid-err-fix', copy: 1, select: 1 },
  { sel: '.mermaid-error summary', copy: 1, select: 1 },
  { sel: '.err-more summary', select: 1 },
  // The one piece outside every bubble: the outline rail lives in #messages
  // itself, and its hover preview keeps the hovered turn's text after the
  // pointer leaves (outline-rail.js) — a phantom hit unless it is skipped.
  { sel: '.outline-rail', search: 1 },
];

const pick = (role) => PANEL_CHROME.filter((row) => row[role]).map((row) => (row[role] === 1 ? row.sel : row[role]));

/** CSS selector lists, one per reader. */
export const FOLD_KEEP = pick('fold').join(', ');
export const COPY_STRIP = pick('copy').join(', ');
export const SELECTION_STRIP = pick('select').join(', ');
export const SEARCH_SKIP = pick('search').join(', ');
export const ANCHOR_SKIP = pick('notAnchor').join(', ');

const ANY = PANEL_CHROME.map((row) => row.sel).join(', ');
/** Is `el` a piece of panel chrome? */
export const isPanelChrome = (el) => !!el?.matches?.(ANY);
