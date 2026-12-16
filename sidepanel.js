// sidepanel.js — UI logic
// Talks to background.js via chrome.runtime messages. Streaming responses come back
// via a long-lived Port (chrome.runtime.connect) for low-latency chunk delivery.

import { buildSelectionActionPrompt } from './lib/selection-language.js';
import { msgFontStackOf } from './lib/font-choices.js';
import { PAGE_CONTEXT_PREFIX } from './lib/constants.js';
import * as storage from './lib/storage.js';
import { ICONS } from './lib/sidepanel/icons.js';
import { createTurnChrome, addProviderChip } from './lib/sidepanel/turn-chrome.js';
import { hidxAssign, hidxBump, hidxDecrement, hidxResetTo, hidxCurrent, hidxShiftAfter } from './lib/sidepanel/history-index.js';
import { $, escM, _copyText, showToast, showConfirmDialog, openPanelDialog, sendMessage, isImeComposing, scheduleIdle, buildModeButton } from './lib/sidepanel/ui-utils.js';
import {
  renderSafe, renderStreamingSafe, preloadChartVendors, chartVendorLangs, finishBubble,
  addCodeCopyButtons, linkifyTimestamps, disposeChartObservers, disposeMolstarViewers, disposeRenderInstancesIn,
  makeStreamRenderer, setThoughtAutoCollapse, stripThinkSegments, decorateFigureRefs, figuresBeforeEntry,
  renderUserContent, refreshMermaidDiagrams
} from './lib/sidepanel/render.js';
import { initMsgSearch, openMsgSearch, closeMsgSearch } from './lib/sidepanel/msg-search.js';
import { initMathCopy } from './lib/sidepanel/math-copy.js';
import { classifyErrorText } from './lib/sidepanel/error-classifier.js';
import {
  initFollowups, enqueueFollowup, takeFirstFollowup, hasQueuedFollowups, promoteFollowup, clearFollowups
} from './lib/sidepanel/followups.js';
import {
  attachDraftPersistence, restoreComposerState, pushInputHistory,
  handleHistoryNav, resetHistoryNav, clearPersistedDraft
} from './lib/sidepanel/composer-state.js';
import {
  initSessionsUI, getSessionsDrawer, openSessionsDrawer, onSessionSearch,
  closeSessionsDrawer, clearAllSessions, renderSessionsList
} from './lib/sidepanel/sessions-ui.js';
import {
  initTranscriptDrawer, refreshTranscriptSource, openTranscriptDrawer,
  closeTranscriptDrawer, isOpenTranscriptDrawer, formatTs
} from './lib/sidepanel/transcript-drawer.js';
import { initOutlineRail } from './lib/sidepanel/outline-rail.js';
import { planHistoryReconcile } from './lib/sidepanel/history-reconcile.js';
import {
  initMultiselect, isInMultiSelectMode, enterMultiSelect, exitMultiSelect,
  deleteSelectedMessages
} from './lib/sidepanel/multiselect.js';
import {
  restoreDetailThreads, clearDetailThreads, closeDetailThreadsIn, refreshDetailHighlights,
  swapBubbleContent
} from './lib/sidepanel/detail-thread.js'; // also wires its own mouseup/scroll listeners on import
import { providerModelList } from './lib/handlers/provider-resolver.js';
import { initAttachOrchestrator, onAttachPage } from './lib/sidepanel/attach-orchestrator.js';
import { warmupPdfInspector } from './lib/sidepanel/pdf-inspector-worker-client.js';
import { hasPdfTrace } from './lib/sidepanel/pdf-extractor.js';
import { videoUrlMatches, resolveMatchingTabId } from './lib/video-url.js';
import { applyI18n, initI18n, watchUiLang, uiLocale, t, tSub } from './lib/i18n.js';
import { CAPABILITY_HINTS, CHOICE_REQUEST_HINT, effectiveSystemPromptSections } from './lib/prompt-assembly.js';
import { ingestImageFiles, pastedImageFiles, renderImageStrip } from './lib/sidepanel/image-drop.js';
import { shouldFollowStream, isUserScrolledUp as calcIsUserScrolledUp, edgeFadeClasses, stickIntent, SCROLL_FOLLOW_COOLDOWN_MS } from './lib/sidepanel/scroll-follow.js';
import { attachLightboxZoom } from './lib/sidepanel/lightbox-zoom.js';
import { initImageResize } from './lib/sidepanel/image-resize.js';
import { providerDisplayName as displayProviderName, providerEntrySuffix } from './lib/provider-display.js';
import { aggregateBridgePing } from './lib/provider-ping.js';
import { agentSwitchNeedsPrompt } from './lib/agent-turn.js';
import { formatStepsForTurn } from './lib/message-builder.js';
import { recoveredStepMetadata } from './lib/tool-call-id.js';
// smd removed: <thinking> tags from Claude confused its HTML parser, breaking markdown rendering.

// i18n convenience — existing call sites keep the short alias. t() resolves
// explicit-language dict → chrome.i18n (browser language) → inline fallback,
// so jsdom tests without chrome.i18n keep seeing the source strings.
const _t = t;

// Shared makeStreamRenderer() callbacks: addMsgActions/scrollToBottom are
// sidepanel.js-owned UI concerns that lib/render.js deliberately doesn't
// import (would create a cross-module cycle) — passed in per call instead.
const streamRendererOpts = {
  onTick: () => {
    if (isUserScrolledUp && scrollToBottomBtn) scrollToBottomBtn.classList.add('has-new');
    scrollToBottom();
  },
  // isDone 的 innerHTML 替换经气泡替换事务（capture→swap→reinsert 单点，
  // detail-thread.js 拥有顺序）。高亮重建留给调用方：DONE/ERROR 在 finally
  // 里、provider 铭牌等装饰之后 refresh（与各错误/取消路径同一不变量）。
  swapContent: (el, html) => swapBubbleContent(el, () => { el.innerHTML = html; }, { refresh: false }),
  onDone: (el, delta) => {
    // 回复里的 [图N] 引用还原为内联缩略图（图片来自其上方最近的带图附加条目）。
    // 异步读 history，fire-and-forget：失败只影响缩略图，不影响正文渲染。
    // 门控（2026-09-30 批C）：回复里没有「[图」就根本不用读——此前每次 DONE
    // 都无条件反序列化整个 history blob（含驻留图片，≤8MB），绝大多数回复
    // 一个图注引用都没有。
    if (typeof delta === 'string' && delta.includes('[图')) {
      (async () => {
        try {
          const history = await storage.getHistory();
          decorateFigureRefs(el, figuresBeforeEntry(Array.isArray(history) ? history : [], (history || []).length));
        } catch (_) {}
      })();
    }
    addMsgActions(el, () => delta);
    scrollToBottom(true);
  }
};

const messagesEl = $('messages');
const inputEl = $('input');
const sendBtn = $('send');
const providerSel = $('provider');

// Chart-vendor warming (2026-09-30 批C + 2026-10-17 scoping): warm ONLY the
// vendors whose fence language actually appeared, and only once per language
// for the panel session — every getXxx() holds its own module-level cache.
// Previously any fence warmed all six bundles (mermaid+viz+echarts+markmap
// ≈7MB) plus RDKit's 7MB wasm compile and Mol*'s 5MB script.
const _chartVendorsWarmed = new Set();
function warmChartVendors(langs) {
  const missing = new Set();
  for (const l of langs || []) if (!_chartVendorsWarmed.has(l)) missing.add(l);
  if (!missing.size) return;
  for (const l of missing) _chartVendorsWarmed.add(l);
  preloadChartVendors(missing);
}
// Rolling scan cursor for the per-delta sniff: a fence opener can be split
// across deltas ("``" then "`mermaid"), so each backtick-bearing delta scans
// from 8 chars before the previous cursor instead of rescanning the whole
// accumulated reply (was O(n²) on long inline-code-heavy answers).
let _chartFenceScanPos = 0;
function sniffStreamingChartFence(state, delta) {
  if (!delta.includes('`')) return;
  const from = Math.max(0, _chartFenceScanPos - 8);
  const langs = chartVendorLangs(state.acc.slice(from));
  _chartFenceScanPos = state.acc.length;
  if (langs.size) warmChartVendors(langs);
}
const composerInfoEl = $('composerinfo');
const attachBtn = $('attach');
if (composerInfoEl) composerInfoEl.style.display = 'none'; // hidden until user types
const settingsBtn = $('settings');
const ctxRadios = document.querySelectorAll('input[name="ctx"]');
const pagemetaEl = $('pagemeta');

/**
 * Paint the "which page will 📎 attach" bar. The same three-field write used to
 * be repeated at the initial render and in both tab listeners — and had already
 * drifted once (an edit read `tab.url` where only the resolved `t` was in
 * scope). One writer means the field set (text / href / hover title) cannot
 * differ between the call sites.
 */
function setPageMeta(title, url) {
  pagemetaEl.textContent = title || url || '';
  pagemetaEl.href = url || '#';
  pagemetaEl.title = url || '';
}

const diagnosticsEl = $('diagnostics');
const imagePreviewsEl = $('imagepreviews');
const imageInfoEl = $('imageinfo');
const imagePicker = $('imagepicker');

let currentTabId = null;
let activeController = null; // for cancelling in-flight stream
let slashSuggestIdx = -1;  // keyboard-nav index in slash autocomplete
// The hidx mirror lives in lib/sidepanel/history-index.js (single owner of the
// counter + the shift-after-delete protocol); mutate it only through those fns.
let deleteLock = false; // serialises message-delete operations to prevent index races
let isUserScrolledUp = false; // true when user has manually scrolled up during streaming
// 150ms follower cooldown (scroll-follow.js): timestamped by REAL scroll input
// (wheel/touch/key), not by the scroll event — programmatic scrolls fire that
// event too. -Infinity = no input yet, so the first follow after open is never
// blocked by the document's own clock.
let lastUserScrollInputAt = -Infinity;
// Stay-at-bottom INTENT, separate from the 80px geometry test: late-rendered
// diagrams/formulas grow the content after the initial scroll, which used to
// read as "the user scrolled up" and parked the panel ~900px above the newest
// message. See stickIntent() in scroll-follow.js.
let stickToBottom = true;
let lastScrollTop = 0;
let scrollToBottomBtn = null; // lazy-created scroll-to-bottom button
let navPort = null;             // long-lived port for SPA navigation pushes
let lastXhsNote = null;         // most-recent XHR-intercepted 小红书 note
const images = [];             // { dataUrl, name } — attached for this turn

// ─── Feature state ────────────────────────────────────────────────────────────
let sendShortcut = 'enter';       // 'enter' | 'ctrl-enter'
// (the first-chunk timestamp for the usage chip's t/s lives on the per-turn
// `state.startedAt`, not a module global — see wireChatStreamPort)
// Per-tab conversation DOM snapshot. When the user switches tabs, we save
// the current messagesEl.innerHTML here and restore it when they switch back.
// This preserves in-flight streaming replies that haven't been persisted to
// storage yet — the v0.20.1 "switch tab → reply vanishes" bug.
// tabStates removed — single global session, no per-tab DOM snapshots needed.
const clearBtn = $('clear');
const slashSuggestEl = $('slash-suggest');

// ─── Turn chrome ──────────────────────────────────────────────────────────────
// The turn-process shell (思考中… Ns wait indicator, .tool-progress line,
// .tool-history fold, token-usage chip, approval / clarify cards) is shared
// with detail-thread cards via lib/sidepanel/turn-chrome.js — it used to be
// ~250 lines of private near-copy in each file, held in lockstep by comments
// and already drifted (2026-09-23 C8). Only the real per-surface differences
// are parameterized: the APPROVAL_RESPOND / CLARIFY_RESPOND relay names and the
// tabId key, PINNED on each card at render time (reading currentTabId at click
// time mis-targets after a tab switch and orphans the pending entry).
const turnChrome = createTurnChrome({
  key: { field: 'tabId', get: () => currentTabId, parse: Number },
  relay: { approval: 'APPROVAL_RESPOND', clarify: 'CLARIFY_RESPOND' },
  scope: messagesEl,
});

init();

// 空状态提示在 CSS ::after content 里——CSS 无法走 chrome.i18n，按当前 UI 语言
// 把文案写进 --empty-hint（语言切换时重跑）。引号转义防注入样式值。
function applyEmptyHint() {
  // 空态背景中央这一行是「先附加再提问」循环的唯一教学位——有消息即消失
  // （.messages:not(:has(.msg))::after），无需任何显隐维护。
  const text = _t('emptyHint', 'Click 📎 to attach the current page').replaceAll("'", "\\'");
  document.documentElement.style.setProperty('--empty-hint', `'${text}'`);
}

// The toolbar "tools" <details> menu: Esc closes it (returning focus to the
// summary), choosing a button closes it, and any outside pointer/focus closes
// it. Extracted from init() (2026-10-17) — pure wiring, no init-local state.
function wireToolbarToolsMenu() {
  const tools = $('toolbar-tools');
  const closeTools = (restoreFocus = false) => {
    if (!tools?.open) return;
    tools.open = false;
    if (restoreFocus) tools.querySelector('summary')?.focus();
  };
  tools?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && tools.open) {
      e.preventDefault(); e.stopPropagation(); closeTools(true);
    }
  });
  tools?.addEventListener('click', (e) => {
    if (e.target.closest('button')) closeTools(tools.contains(document.activeElement));
  });
  document.addEventListener('pointerdown', (e) => {
    if (!tools?.contains(e.target)) closeTools();
  });
  document.addEventListener('focusin', (e) => {
    if (!tools?.contains(e.target)) closeTools();
  });
}

// Composer image intake wiring (paste / drag-drop / file picker) — extracted
// from init() (2026-10-17), same wiring as before, no init-local state.
function wireImageInputs() {
  inputEl.addEventListener('paste', onPaste);
  const composer = document.querySelector('.composer');
  composer.addEventListener('dragover', (e) => { e.preventDefault(); composer.classList.add('dragover'); });
  composer.addEventListener('dragleave', () => composer.classList.remove('dragover'));
  composer.addEventListener('drop', (e) => {
    e.preventDefault();
    composer.classList.remove('dragover');
    handleDroppedFiles(e.dataTransfer.files);
  });
  imagePicker.addEventListener('change', () => {
    if (imagePicker.files) handleDroppedFiles(imagePicker.files);
    imagePicker.value = ''; // reset so re-pick works
  });
}

// Long-lived nav port. The background pushes NAVIGATED events for ANY
// tab (it's a firehose). We filter to our current tab so SPAs like
// 小红书 update the side panel's page-meta UI in real time when the
// user clicks from one note to another. Without this, chrome.tabs.onUpdated
// never fires (SPA pushState is invisible to it), and the side panel
// would keep showing the title of the first note the user opened.
// Extract navPort message handler as a named function so we can
// re-attach it every time the port reconnects (after SW restart, a new
// port object is created — the old listener is lost and must be re-bound).
function onNavPortMessage(msg) {
  if (!msg) return;
  if (msg.type === 'SELECTION_ACTION') {
    handleSelectionAction(msg.action, msg.text);
    return;
  }

  if (msg.type === 'DEEP_EXTRACT_PROGRESS') {
    // Live progress from background's deep-extraction pass, which runs
    // inside the still-pending ATTACH_PAGE round trip; surface it on the
    // same fixed pill the attach flow uses (cleared when attach lands).
    if (msg.tabId === currentTabId && msg.text) showAttachProgress(msg.text);
    return;
  }

  if (msg.type === 'XHS_XHR_NOTE') {
    // Real XHR data from the content script. The most authoritative
    // source — the browser's own signed fetch, with cookies. We
    // always accept it (overwriting any prior note for this tab).
    if (msg.tabId !== currentTabId) return;
    lastXhsNote = msg.note;
    // Re-probe the diagnostics banner so the user sees the
    // "extraction is healthy" state if desc is now populated.
    if (/^https?:\/\/(www\.)?xiaohongshu\.com\/explore\//.test(pagemetaEl.href)) {
      renderDiagnosticsFromXhr(lastXhsNote);
    }
    return;
  }
  if (msg.type !== 'NAVIGATED') return;
  if (msg.tabId !== currentTabId) return; // firehose filter
  if (msg.closed) {
    setPageMeta(_t('tabClosed', '(tab closed)'), '');
    diagnosticsEl.hidden = true;
    diagnosticsEl.innerHTML = '';
    lastXhsNote = null;
    return;
  }
  if (msg.url) {
    pagemetaEl.href = msg.url;
    pagemetaEl.title = msg.url;
  }
  if (msg.title) {
    pagemetaEl.textContent = msg.title;
  } else if (msg.url) {
    // Title comes from webNavigation as empty; show the URL path so the
    // user at least sees something change.
    try {
      const u = new URL(msg.url);
      pagemetaEl.textContent = u.pathname + u.search;
    } catch (_) {
      pagemetaEl.textContent = msg.url;
    }
  }
  // Re-probe the new URL. If it's a 小红书 explore page, the
  // diagnostics banner needs to update. We don't await — the new
  // banner will appear when the probe finishes (a few hundred ms).
  if (msg.url && /^https?:\/\/(www\.)?xiaohongshu\.com\/explore\//.test(msg.url)) {
    // New note — clear the prior XHR cache so we don't send
    // stale data. The content script will deliver the new note's
    // XHR within a few hundred ms.
    lastXhsNote = null;
    sendMessage({ type: 'GET_PAGE_CONTEXT', mode: 'reader', tabId: currentTabId })
      .then((res) => renderDiagnostics(res?.data))
      .catch(() => {});
  } else {
    // Not a 小红书 note — clear the banner and cache.
    diagnosticsEl.hidden = true;
    diagnosticsEl.innerHTML = '';
    lastXhsNote = null;
  }
}

function connectNavPort() {
  navPort = chrome.runtime.connect({ name: 'browsa-nav' });
  navPort.postMessage({ type: 'NAV_HELLO', tabId: currentTabId });
  // Re-attach message listener on every new port object.
  navPort.onMessage.addListener(onNavPortMessage);
  navPort.onDisconnect.addListener(() => {
    navPort = null;
    // Read session storage DIRECTLY — no SW roundtrip needed, no 1-second
    // wait. If a selection action was stored while the SW was restarting,
    // the sidepanel can read and deliver it immediately by itself.
    chrome.storage.session.get(['pendingSelectionAction']).then((sess) => {
      if (sess.pendingSelectionAction) {
        chrome.storage.session.remove('pendingSelectionAction').catch(() => {});
        const { action, text } = sess.pendingSelectionAction;
        handleSelectionAction(action, text);
      }
    }).catch(() => {});
    // Also reconnect the nav port after a short delay so future events work.
    setTimeout(() => {
      if (!navPort) {
        try { connectNavPort(); } catch (_) {}
      }
    }, 1000);
  });
}

/**
 * Scroll following: the jump-to-bottom affordance plus the three signals that keep
 * the view pinned — scroll geometry, DOM growth (MutationObserver) and REAL user
 * input (the cooldown counts wheel/touch/keyboard only, never our own scrollTop
 * writes). One policy spread over ~70 lines, so it lives in its own function
 * instead of mid-init (2026-11-03). Returns the updater the scroll listener uses.
 */
function wireScrollFollowing() {
  // Scroll-to-bottom button: show when user scrolls up, hide at bottom
  scrollToBottomBtn = document.createElement('button');
  scrollToBottomBtn.className = 'scroll-to-bottom-btn';
  scrollToBottomBtn.hidden = true;
  scrollToBottomBtn.title = _t('jumpToBottom', '跳到最新');
  scrollToBottomBtn.textContent = '↓';
  scrollToBottomBtn.addEventListener('click', () => {
    isUserScrolledUp = false;
    messagesEl.scrollTop = messagesEl.scrollHeight;
    scrollToBottomBtn.hidden = true;
    scrollToBottomBtn.classList.remove('has-new');
  });
  document.querySelector('.composer').insertAdjacentElement('beforebegin', scrollToBottomBtn);

  // Anchor the fixed-position button to the composer stack's REAL height —
  // the CSS bottom:134px is only the no-JS fallback, calibrated for a one-line
  // composer. A grown textarea (multi-line draft, image previews) pushes the
  // quickbar up past a static offset and the button lands on top of it.
  const repositionScrollBtn = () => {
    const stackH = (document.querySelector('.quickbar')?.offsetHeight || 0)
      + (document.querySelector('.composer')?.offsetHeight || 0);
    scrollToBottomBtn.style.bottom = `${stackH + 10}px`;
  };
  repositionScrollBtn();
  if (typeof ResizeObserver !== 'undefined') {
    const stbObserver = new ResizeObserver(repositionScrollBtn);
    for (const el of [document.querySelector('.quickbar'), document.querySelector('.composer')]) {
      if (el) stbObserver.observe(el);
    }
  }

  const updateScrollState = () => {
    const geom = {
      scrollHeight: messagesEl.scrollHeight,
      scrollTop: messagesEl.scrollTop,
      clientHeight: messagesEl.clientHeight,
    };
    isUserScrolledUp = calcIsUserScrolledUp(geom);
    // Intent vs geometry: an upward scroll means the user let go (wheel,
    // touch, scrollbar drag, keyboard); being at the bottom means they came
    // back. Programmatic re-anchors only move downward, so they never clear
    // the intent by accident.
    stickToBottom = stickIntent({
      scrollTop: messagesEl.scrollTop,
      lastScrollTop,
      isUserScrolledUp,
      stickToBottom,
    });
    lastScrollTop = messagesEl.scrollTop;
    scrollToBottomBtn.hidden = !isUserScrolledUp;
    // Scroll-edge feather (sidepanel.css .fade-t/.fade-b): recompute per scroll.
    const { fadeT, fadeB } = edgeFadeClasses(geom);
    messagesEl.classList.toggle('fade-t', fadeT);
    messagesEl.classList.toggle('fade-b', fadeB);
  };
  messagesEl.addEventListener('scroll', updateScrollState, { passive: true });
  updateScrollState();
  // Re-anchor when content grows under us. Mermaid/KaTeX/RDKit/Mol* resolve
  // AFTER the initial scroll, pushing the newest message out of view. A
  // MutationObserver (not ResizeObserver) is the right signal: the scroll
  // container's own box never changes — only its scrollHeight does — so
  // observing the container never fires. Gated on the intent, so a user who
  // scrolled up to read is never yanked back.
  if (typeof MutationObserver !== 'undefined') {
    const stickObserver = new MutationObserver(() => {
      // `_suppressAutoScroll` covers renderHistory's batched paint (it scrolls
      // once at the end); the cooldown covers an active wheel/touch gesture,
      // so a mutation mid-flick cannot yank the viewport back.
      if (_suppressAutoScroll || !stickToBottom) return;
      if (performance.now() - lastUserScrollInputAt < SCROLL_FOLLOW_COOLDOWN_MS) return;
      const away = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
      if (away > 0) messagesEl.scrollTop = messagesEl.scrollHeight;
    });
    stickObserver.observe(messagesEl, { childList: true, subtree: true, characterData: true });
  }
  // The follower cooldown timestamps REAL input, not the (also programmatic)
  // scroll event — see lastUserScrollInputAt above.
  const markScrollInput = () => { lastUserScrollInputAt = performance.now(); };
  messagesEl.addEventListener('wheel', markScrollInput, { passive: true });
  messagesEl.addEventListener('touchstart', markScrollInput, { passive: true });
  messagesEl.addEventListener('keydown', markScrollInput);
  return updateScrollState;
}

/**
 * Delegated interactions on the message stream: timestamp links (click AND keyboard
 * — a <span role="button"> gets no synthesized click from Enter/Space), the image
 * lightbox and in-place image resizing. One delegation surface, so the capture-order
 * contract with lib/sidepanel/image-resize.js (it swallows the trailing click of a
 * drag before it reaches this handler) is documented where it is enforced.
 * Extracted from init() 2026-11-03.
 */
function wireMessageAreaInteractions() {
  // Image lightbox — delegate click on all img inside messages. 用户贴图
  // （.msg-images 缩略条）同样可放大（2026-10-01 拍板）：b37fea0 起的显式
  // 排除无注释无测试，20MB 截图只配 180×140 缩略还点不动，属漏配不属设计。
  // 拖拽缩放（2026-10-23）走 lib/sidepanel/image-resize.js：拖过手柄之后的尾随
  // click 由那个模块在捕获阶段吞掉（suppressClickUntil），到达这里时已不是图片。
  messagesEl.addEventListener('click', (e) => {
    const ts = e.target.closest('.browsa-ts');
    if (ts) { onTimestampClick(ts); return; }
    const img = e.target.closest('img');
    if (img && img.src) {
      showImageLightbox(img.src, img.alt);
    }
  });

  // 回复里的图片可就地拖拽缩放（2026-10-23 用户要求）。悬停出小手柄、拖拽改
  // 宽度；尺寸按 src 指纹存进 local，重渲/重开后由 finishBubble 重放。
  initImageResize({ root: messagesEl });

  // Keyboard activation for focusable timestamp links. .browsa-ts carries
  // role="button" tabindex="0" but Enter/Space don't synthesize a click on a
  // <span> — so it was focusable yet unusable by keyboard (worse than not
  // being in the tab order).
  messagesEl.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
    const ts = e.target.closest?.('.browsa-ts');
    if (!ts) return;
    e.preventDefault();
    onTimestampClick(ts);
  });
}

/**
 * Panel-wide keyboard shortcuts. Extracted from init() (2026-11-03): the Esc chain
 * encodes a real ordering decision (overlays and native dialogs own Esc first, then
 * search, multiselect, drawers — only then does Esc cancel the stream) and it used
 * to sit 500 lines into a function, invisible next to unrelated wiring.
 */
function wireGlobalShortcuts() {
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      // 顶层浮层占用短路（2026-10-01 审计）：确认框/上下文/提示词检查器与
      // 灯箱、截图裁剪现在都是 native <dialog>（2026-11-11 收拢），Esc 由
      // top-layer 自己消费——此前一次 Esc 既关浮层又穿透到链上（流式中弹
      // 「清空」确认框，按 Esc 想反悔却把回复一起 cancel）。有浮层时链不接管。
      if (document.querySelector('dialog[open]')) return;
      if (!$('msg-search-bar')?.hidden) { closeMsgSearch(); return; }
      if (isInMultiSelectMode()) { exitMultiSelect(); return; }
      if (!getSessionsDrawer()?.hidden) { closeSessionsDrawer(); return; }
      if (isOpenTranscriptDrawer()) { closeTranscriptDrawer(); return; }
      if (activeController && !activeController.cancelled) { e.preventDefault(); cancelStream(); }
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 'f' && document.activeElement !== inputEl) {
      e.preventDefault();
      openMsgSearch();
    }
  });
}

/**
 * Tab-switch plumbing for the panel. Extracted from init() (2026-11-03) because
 * these two listeners are "register only" wiring: they repaint the page-meta bar,
 * retarget currentTabId and follow the new tab with the nav port. The comments
 * below record why NOTHING else may happen here — the panel document survives tab
 * switches, so touching the chat DOM would wipe in-flight bubbles (pinned by
 * test/scroll-snap.test.mjs).
 */
function wirePageMetaListeners() {
  chrome.tabs.onActivated.addListener(async ({ tabId }) => {
    // The side panel document stays alive across tab switches (Chrome does NOT
    // tear it down). So we never touch the DOM here — no renderHistory(), no
    // stream resume. The chat UI, in-flight bubbles, and system messages all
    // remain exactly as the user left them. We only update:
    //   1. currentTabId  — so the next ATTACH_PAGE / CHAT targets the right tab
    //   2. page-meta bar — cosmetic, shows which page 📎 will attach
    //   3. nav port      — so SPA nav events route to the new tab
    currentTabId = tabId;

    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (t) setPageMeta(t.title, t.url);
    if (navPort) {
      try { navPort.postMessage({ type: 'NAV_FOLLOW', tabId }); } catch (_) {}
    }
  });
  chrome.tabs.onUpdated.addListener(async (tabId, _info, t) => {
    if (tabId === currentTabId) setPageMeta(t.title, t.url);
  });
}

async function init() {
  // 静态文案填充前先就绪语言偏好（显式选择过语言时要先加载覆盖字典）。
  await initI18n();
  applyI18n();
  applyEmptyHint();
  // <html lang> 跟随界面语言（U11）：写死 zh 会让英文界面被读屏按中文朗读。
  document.documentElement.lang = uiLocale();
  // 设置里切换语言：静态文案重填 + provider 下拉按新语言重建（状态随 GET_CONFIG 刷新）。
  watchUiLang(async () => {
    applyI18n();
    applyEmptyHint();
    if (!getSessionsDrawer()?.hidden) renderSessionsList();
    document.documentElement.lang = uiLocale();
    try {
      const res = await sendMessage({ type: 'GET_CONFIG' });
      const cfg = res?.data || res;
      if (cfg?.providers) populateProviderSelect(cfg);
    } catch { /* 重建下拉失败不打扰用户 */ }
  });
  // Get current tab id (used for per-tab history)
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  currentTabId = tab?.id;

  initSessionsUI({
    // 切会话不再取消在途回复（2026-09-24）：转后台 + 停止观看，回复完成后
    // 写回来源会话快照。isStreaming/stopWatchingStream/getTabId 支撑这条流；
    // resumeInFlight 供切回时续接渲染。getTabId 必须给「流所属的 tab」而非
    // live currentTabId（面板跨 tab 存活）；来源会话保存失败时 REASSIGN 会被
    // 后台拒绝（空 origin），loadSession 改用 cancelStreamDrop 显式弃置——
    // 转后台会把回复漏进刚切入的会话。
    isStreaming: () => !!(activeController && !activeController.cancelled),
    stopWatchingStream: () => stopWatchingStream(),
    cancelStreamDrop: () => cancelStream({ salvage: false }),
    getTabId: () => streamTabIdOf(),
    resumeInFlight: () => { resumeInFlightStream(streamTabIdOf()); },
    renderHistory,
    scrollToBottom,
    clearPendingImages: () => { images.length = 0; refreshImageStrip(); },
    // 追问卡属于当前对话：切到另一个保存的会话时整批丢弃（含在途 subchat）。
    clearDetailThreads: () => { void clearDetailThreads(); },
    // 排队中的追问同样属于当前对话：不清会让 A 的队列在 B 的 DONE 后发出去。
    clearFollowups: () => { clearFollowups(); },
    // 跨入口接力（2026-10-01）：会话抽屉的「Agent 会话」行数据源——当前
    // provider 在 agent 侧的服务端会话 ID（storage.session，键形状由
    // storage.getAgentSessionInfo 单点持有）。
    getAgentSessionInfo: async () => {
      const cfg = await storage.getAll();
      const name = cfg.activeProvider;
      const info = await storage.getAgentSessionInfo(name, cfg.providers?.[name]);
      if (!info) return null;
      const alias = cfg.providers?.[name]?.alias || name;
      return { ...info, label: alias };
    }
  });
  initMultiselect({
    // 批量删除与单条删除共用同一把锁，避免两边的 hidx 平移互相踩。
    tryLock: () => { if (deleteLock) return false; deleteLock = true; return true; },
    releaseLock: () => { deleteLock = false; },
    reconcile: () => { reconcileHistoryIdx(); },
    // 被删气泡上的追问卡随宿主一起收掉（记录也删，避免下次 renderHistory 复活）。
    closeDetailThreadsIn: (el) => closeDetailThreadsIn(el),
  });

  // Load config
  const cfgRes = await sendMessage({ type: 'GET_CONFIG' });
  const cfg = cfgRes.data || cfgRes; // unwrap { ok, data } envelope
  populateProviderSelect(cfg);
  applyContextMode(cfg.contextMode || 'auto');
  // Quickbar collapse: purely a user preference, no auto-hide heuristic —
  // same "user decides, we don't guess" principle as the message fold button.
  // GET_CONFIG deliberately omits this targeted UI key (storage.getAll's
  // light-key contract), so read it directly; the old cfg lookup always saw
  // undefined and the panel reopened expanded after every teardown.
  const qbPref = await storage.get(['quickbarCollapsed']);
  $('quickbar')?.classList.toggle('collapsed', !!qbPref.quickbarCollapsed);

  // Load chat preferences
  sendShortcut = cfg.sendShortcut || 'enter';
  // 默认折叠（undefined = 从未设置过 → 折叠）；只有显式存过 false（设置页取消
  // 勾选）的用户保持展开。
  setThoughtAutoCollapse(cfg.thoughtAutoCollapse !== false);
  if (cfg.fontSize) applyFontSize(cfg.fontSize);
  if (cfg.fontFamily) applyFontFamily(cfg.fontFamily);

  // Load history
  const renderStats = await renderHistory();

  // Wire UI
  providerSel.addEventListener('change', onProviderChange);
  wireToolbarToolsMenu();

  $('sessions-btn')?.addEventListener('click', () => { closeTranscriptDrawer(); openSessionsDrawer(); });
  document.getElementById('sessions-close')?.addEventListener('click', closeSessionsDrawer);
  $('sessions-new')?.addEventListener('click', newSession);
  // Sessions drawer: search and clear-all wired once here to avoid stacking listeners
  document.querySelector('.sessions-search')?.addEventListener('input', onSessionSearch);
  $('sessions-clear-all')?.addEventListener('click', clearAllSessions);
  // Transcript drawer — same right-side slot as the sessions drawer, so the
  // two are mutually exclusive. No backdrop by design (usable while watching).
  $('transcript-btn')?.addEventListener('click', () => {
    if (isOpenTranscriptDrawer()) { closeTranscriptDrawer(); return; }
    closeSessionsDrawer();
    openTranscriptDrawer();
  });
  initOutlineRail({ messagesEl });
  initTranscriptDrawer({
    sendMessage,
    onSeek: (seconds, vs) => seekVideo(vs, seconds),
    onNote: noteFromTranscript,
    getSource: getVideoTranscriptSource,
  });
  // renderHistory() ran before the drawer's deps existed, so its own
  // refresh was a no-op — rescan now that getSource is wired.
  refreshTranscriptSource();
  settingsBtn.addEventListener('click', openSettingsPage);
  clearBtn.addEventListener('click', clearChatHistory);
  ctxRadios.forEach((r) => r.addEventListener('change', onContextModeChange));
  sendBtn.addEventListener('click', () => {
    if (activeController && !activeController.cancelled) cancelStream();
    else onSend();
  });
  // Wire the extracted 📎 attach pipelines (lib/sidepanel/attach-orchestrator.js).
  // Inject sidepanel-owned state/helpers — the getters stay live (currentTabId,
  // ctxRadios change over the panel's lifetime) and bumpHistoryIdx keeps this
  // file's history-index counter in sync with the module's increments.
  initAttachOrchestrator({
    getTabId: () => currentTabId,
    getCtxRadios: () => ctxRadios,
    bumpHistoryIdx: (n = 1) => hidxBump(n),
    inputEl, messagesEl, attachBtn,
    appendAttachSystem, appendError, appendScreenshot,
    clearAttachProgress, compactArkErrorText, refreshAsrStreams,
    refreshTranscriptSource, showAttachProgress, showScreenshotCropUI,
  });
  attachBtn?.addEventListener('click', onAttachPage);
  document.querySelectorAll('.qa-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      inputEl.value = btn.dataset.cmd || '';
      inputEl.focus();
      onSend();
    });
  });
  $('quickbar-toggle')?.addEventListener('click', () => {
    const collapsed = $('quickbar').classList.toggle('collapsed');
    storage.set({ quickbarCollapsed: collapsed });
  });
  inputEl.addEventListener('input', () => { updateSlashSuggest(); });
  inputEl.addEventListener('blur', () => setTimeout(() => hideSlashSuggest(), 150));
  inputEl.addEventListener('keydown', (e) => {
    // Slash autocomplete navigation
    if (slashSuggestEl && !slashSuggestEl.hidden) {
      const items = slashSuggestEl.querySelectorAll('.slash-item');
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        slashSuggestIdx = Math.min(slashSuggestIdx + 1, items.length - 1);
        _syncSlashAria(items);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        slashSuggestIdx = Math.max(slashSuggestIdx - 1, 0);
        _syncSlashAria(items);
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && slashSuggestIdx >= 0 && !isImeComposing(e))) {
        e.preventDefault();
        const active = slashSuggestIdx >= 0 ? items[slashSuggestIdx] : items[0];
        if (active) inputEl.value = active.dataset.cmd;
        hideSlashSuggest();
        if (e.key === 'Enter') onSend();
        return;
      }
      if (e.key === 'Escape') { hideSlashSuggest(); return; }
    }
    // ↑/↓ input-history recall (blocked while the slash panel is open)
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') &&
        handleHistoryNav(e, () => slashSuggestEl && !slashSuggestEl.hidden)) {
      e.preventDefault();
      return;
    }
    // Send shortcut: Enter (default) or Shift+Enter. `!e.repeat` guards
    // against held-key double-fire — repeats would now stack queued
    // follow-ups instead of just re-sending. isImeComposing: the Enter that
    // confirms an IME candidate is NOT a send (229 covers drivers that
    // report the process-key code instead of isComposing).
    if (sendShortcut === 'shift-enter') {
      if (e.key === 'Enter' && e.shiftKey && !isImeComposing(e) && !e.repeat) {
        e.preventDefault(); onSend();
      }
    } else {
      if (e.key === 'Enter' && !e.shiftKey && !isImeComposing(e) && !e.repeat) {
        e.preventDefault(); onSend();
      }
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
      e.preventDefault();
      cancelStream(); // 流没停就清空，回复结束后会写进新会话开头（孤儿回复）
      clearChatHistory();
    }
    if ((e.ctrlKey || e.metaKey) && e.key === '/') {
      e.preventDefault();
      cycleContextMode();
    }
    // Ctrl+F / Cmd+F — open in-conversation search
    if ((e.ctrlKey || e.metaKey) && e.key === 'f') {
      e.preventDefault();
      openMsgSearch();
    }
  });

  wireGlobalShortcuts();

  // Show current page meta
  if (tab) setPageMeta(tab.title, tab.url);

  wirePageMetaListeners();

  connectNavPort();

  // Diagnostics: on init, do a one-shot XHS page-context probe so we
  // can render a warning banner if extraction looks suspect (e.g. the
  // user isn't logged in to 小红书, or x-s signing was rejected, etc.).
  // We don't need to do this for every page — only when the user is on
  // a 小红书 explore page. The result is purely informational.
  try {
    const live = await chrome.tabs.get(currentTabId);
    if (live && /^https?:\/\/(www\.)?xiaohongshu\.com\/explore\//.test(live.url || '')) {
      const ctxRes = await sendMessage({ type: 'GET_PAGE_CONTEXT', mode: 'reader', tabId: currentTabId });
      renderDiagnostics(ctxRes.data || ctxRes);
    }
  } catch (_) { /* tab closed or not yet ready */ }

  // Listen for config changes (from options page)
  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area === 'local') {
      if (changes.providers || changes.activeProvider || changes.pingStates) {
        const cfg2Res = await sendMessage({ type: 'GET_CONFIG' });
        populateProviderSelect(cfg2Res.data || cfg2Res);
      }
      if (changes.fontSize?.newValue != null) applyFontSize(changes.fontSize.newValue);
      if (changes.fontFamily) applyFontFamily(changes.fontFamily.newValue);
      if (changes.sendShortcut?.newValue != null) sendShortcut = changes.sendShortcut.newValue;
      if (changes.thoughtAutoCollapse) setThoughtAutoCollapse(changes.thoughtAutoCollapse.newValue !== false);
      return;
    }
    // Session storage: pick up pending selection actions written by the
    // background when the navPort relay failed (SW just woke up, navPorts
    // empty). This fires even when the SW restarts because storage.onChanged
    // is delivered to the side panel directly, not through the SW.
    if (area === 'session' && changes.pendingSelectionAction?.newValue) {
      const { action, text } = changes.pendingSelectionAction.newValue;
      chrome.storage.session.remove('pendingSelectionAction').catch(() => {});
      handleSelectionAction(action, text);
    }
  });

  // Image paste / drop / picker
  wireImageInputs();
  refreshImageStrip();

  // After history is rendered, peek the background for any in-flight
  // stream on this tab. If the user switched tabs mid-reply and then
  // came back, this is what re-attaches the live chunk feed to the
  // freshly-rendered (history-only) DOM — without it the panel would
  // sit on a "▍" placeholder forever even though the LLM had already
  // produced the reply.
  if (currentTabId != null) {
    await resumeInFlightStream(currentTabId).catch((e) =>
      console.warn('browsa: init resumeInFlightStream failed', e)
    );
  }
  // Gated vendor warm-ups (2026-09-23 efficiency pass): instead of paying
  // ~7MB of diagram-vendor parse + the 4.84MB pdf-inspector WASM compile on
  // EVERY panel open, warm each one on idle ONLY when this history shows the
  // user actually uses them (diagram fences / PDF attach traces — sniffed
  // during renderHistory above). A fresh or plain-text session warms nothing:
  // chart vendors get warm the moment a fence streams by (see the CHUNK
  // handler), and a first-ever PDF attach compiles on demand at click time
  // (the attach flow already runs behind a progress spinner).
  scheduleIdle(() => {
    if (renderStats?.historyHasCharts) warmChartVendors(renderStats.historyChartLangs);
    if (renderStats?.historyHasPdf) warmupPdfInspector();
  });
  // Snap to the bottom of the rendered history. renderHistory() does
  // call scrollToBottom, but Chrome may not have finished the first
  // layout pass by the time we read scrollHeight (the side panel
  // iframe was just constructed, fonts are still loading, etc.). A
  // rAF ensures the layout is done and the snap sticks.
  requestAnimationFrame(() => scrollToBottom());

  // Deliver any pending selection action (toolbar/right-click that opened
  // the panel). Read session storage directly — no SW roundtrip needed.
  try {
    const sess = await chrome.storage.session.get(['pendingSelectionAction']);
    if (sess.pendingSelectionAction) {
      chrome.storage.session.remove('pendingSelectionAction').catch(() => {});
      const { action, text } = sess.pendingSelectionAction;
      setTimeout(() => handleSelectionAction(action, text), 150);
    }
  } catch (_) {}

  // Show a one-time notice when the extension was just updated.
  // Clears the badge and storage flag so it only appears once.
  try {
    const { pendingUpdateNotice } = await storage.get(['pendingUpdateNotice']);
    if (pendingUpdateNotice) {
      appendSystem(tSub('updatedNotice', `🔄 browsa updated to v${pendingUpdateNotice} — if the floating toolbar doesn't respond on a page, refresh it once.`, pendingUpdateNotice));
      await storage.remove('pendingUpdateNotice');
      chrome.action.setBadgeText({ text: '' });
    }
  } catch (_) {}

  const updateScrollState = wireScrollFollowing();

  wireMessageAreaInteractions();

  // Wire search bar
  initMsgSearch({
    // A search jump is deliberate navigation, not "stay at the bottom": drop
    // the intent so the growth observer cannot re-anchor over the match.
    onNavigate: () => {
      stickToBottom = false;
      lastScrollTop = messagesEl.scrollTop;
    },
  });
  // 复制含公式的选区 → LaTeX 源码（否则 MathML 被序列化成逐符号换行的碎片）
  initMathCopy({ messagesEl });
  $('search-btn')?.addEventListener('click', openMsgSearch);

  // Wire multi-select toggle
  $('multiselect-toggle')?.addEventListener('click', () => {
    if (isInMultiSelectMode()) exitMultiSelect(); else enterMultiSelect();
  });
  $('multiselect-delete')?.addEventListener('click', async () => {
    const r = await deleteSelectedMessages();
    // 门控（批C）：只有真删掉了带 videoSrc 的气泡才值得重扫整个 history——
    // 删纯文本气泡不可能改变抽屉的字幕来源。
    if (r?.removedVideoSrc) refreshTranscriptSource(); // 删的可能正是字幕附件条目
  });
  $('multiselect-cancel')?.addEventListener('click', exitMultiSelect);

  // Queued follow-ups dock (mounted just above the composer) + draft
  // persistence so unsent text survives the panel being torn down.
  initFollowups({
    mountEl: document.querySelector('.composer'),
    sendNow: (text, id) => {
      if (activeController) {
        // Mid-stream a parallel send corrupts the shared per-tab port; put
        // the clicked chip back at the FRONT so it is the next auto-send.
        promoteFollowup(id, text);
        return;
      }
      resetHistoryNav(inputEl); inputEl.value = text; onSend();
    },
  });
  attachDraftPersistence(inputEl);
  restoreComposerState(inputEl).catch(() => {});

  // Scroll anchoring across disclosure toggles (think blocks, folded
  // replies): remember the toggling element's viewport position at
  // pointerdown, compare after the toggle lands, compensate scrollTop —
  // content the user was reading doesn't jump (Cherry Studio's
  // useScrollAnchor pattern).
  let disclosureAnchor = null;
  const _disclosureTarget = (e) => {
    const t = e.target.closest('.think-block > summary, .fold-btn');
    if (!t) return null;
    const el = t.closest('.think-block') || t.closest('.msg') || t;
    return { t, el };
  };
  messagesEl.addEventListener('pointerdown', (e) => {
    const hit = _disclosureTarget(e);
    disclosureAnchor = hit ? { ...hit, top: hit.el.getBoundingClientRect().top } : null;
  }, true);
  messagesEl.addEventListener('click', (e) => {
    if (!disclosureAnchor) return;
    const hit = _disclosureTarget(e);
    const anchor = disclosureAnchor;
    disclosureAnchor = null;
    if (!hit || hit.t !== anchor.t) return;
    const rect = hit.el.getBoundingClientRect();
    if (!rect.height) return; // fully collapsed away — nothing sensible to anchor to
    const delta = rect.top - anchor.top;
    if (Math.abs(delta) >= 2) messagesEl.scrollTop += delta;
  });

  inputEl.focus();
}

/**
 * Handle a selection action triggered by the floating toolbar.
 * 'chat'      → pre-fills the textarea for the user to add a question.
 * 'explain'   → auto-sends an explain prompt.
 * 'translate' → auto-sends a translate prompt.
 * 'summarize' → auto-sends a summarize prompt.
 */
async function handleSelectionAction(action, text) {
  if (!text) return;

  if (action === 'chat') {
    // Attach the selected text as context (selection mode), then focus input.
    // Pass text explicitly as fallback — the selectionchange cache in the
    // background may be empty if the SW was sleeping when the user selected.
    const res = await sendMessage({ type: 'ATTACH_PAGE', tabId: currentTabId, mode: 'selected', text }).catch(() => null);
    if (res?.data?.ok) {
      hidxBump(); // selected-text context stored to history
      const preview = text.length > 80
        ? text.slice(0, 50) + ' … ' + text.slice(-25)
        : text;
      appendAttachSystem(tSub('chipAttachedQuote', '📎 已附加：「$1」', preview), null, text, undefined, undefined, res.data?.attachId);
    } else {
      appendError(res?.data?.error || _t('noSelectionText', '没有获取到选中文字，请重新选择'));
    }
    inputEl.focus();
    return;
  }

  const replyLanguage = await storage.get('replyLanguage');
  const prompt = buildSelectionActionPrompt(action, text, replyLanguage, uiLocale());
  if (!prompt) return;

  inputEl.value = prompt;
  onSend();
}



let cachedProviders = {};
// 一次性自愈标记：activeProvider 未配置时的自动切换只发一次（见 populateProviderSelect）。
let _activeProviderRepairSent = false;

function populateProviderSelect(cfg) {
  cachedProviders = cfg.providers || {};
  const pingStates = cfg.pingStates || {};
  // 只列「已配置」的 provider（2026-09-09 用户要求）：Hermes / OpenCode / Agent
  // Bridge 出厂就带着空 baseUrl 的卡，未配置时留在下拉里只是噪音——选中它只会
  // 以「Base URL is not set」失败。bridge 卡的 baseUrl = 首个端点，同一判据。
  const isConfigured = (name) => !!String(cfg.providers?.[name]?.baseUrl || '').trim();
  // Reachable providers first (stable sort — ties keep their original
  // relative order), so a provider you've actually verified works doesn't
  // get buried below ones that are merely configured-but-unverified.
  const providers = Object.keys(cfg.providers || {})
    .filter(isConfigured)
    .map((name, i) => ({ name, i }))
    .sort((a, b) => {
      const ar = pingStates[a.name] === 'reachable' ? 0 : 1;
      const br = pingStates[b.name] === 'reachable' ? 0 : 1;
      return ar - br || a.i - b.i;
    })
    .map(({ name }) => name);
  providerSel.innerHTML = '';
  if (!providers.length) {
    // 一个都没配置：留一个禁用的占位项。空 <select> 看起来像坏了，而且不告诉
    // 用户下一步该做什么。
    const opt = document.createElement('option');
    opt.disabled = true;
    opt.selected = true;
    opt.textContent = _t('providerNoneConfigured', '未设置');
    providerSel.appendChild(opt);
    syncProviderCaption();
    return;
  }
  // LLM 卡（卡上 Model ID 逗号分隔多个）：每个模型一个选项，按「Alias · model」
  // 展示——一张网关卡（方舟 Coding / 兼容网关动辄几十个模型）不用为每个模型建卡；
  // 单模型卡同样带 Model ID 后缀，一眼看到当前用的模型。bridge 卡同构地按端点
  // 展开（models 槽存 URL，后缀是 /health 发现的 agent 名）。其余 Agent 卡没有
  // Model ID，保持纯 Alias 展示。
  let activeFallback = null;
  let anySelected = false;
  for (const name of providers) {
    const pcfg = cfg.providers[name];
    const display = displayProviderName(name, pcfg);
    const isBridgeCard = !!pcfg?.isBridge;
    const models = providerModelList(pcfg);
    // bridge 卡：models 槽存的是端点 URL（一地址一 agent），同样逐个展开；
    // 展示名用 Ping 时 /health 发现的 agent 名（alias），未 Ping 过用 host:port 兜底。
    const modelList = ((pcfg.type || 'llm') === 'llm' || isBridgeCard) && models.length ? models : [''];
    // bridge 卡：每端点各自维护 Ping 状态（2026-09-26 用户拍板）——按 agent
    // 逐条显示；endpointPing 缺席（旧数据 / 从未 Ping 过）回落卡级聚合。
    const epPing = isBridgeCard ? pcfg.endpointPing : null;
    const hasEpPing = !!(epPing && Object.keys(epPing).length);
    // 卡级回落：持久化 pingStates 优先；缺席时 bridge 卡经共享单点
    // aggregateBridgePing 从 endpointPing 推导（与 options 同一聚合规则）。
    const cardPing = pingStates[name] ?? (isBridgeCard ? aggregateBridgePing(epPing) : null);
    for (const model of modelList) {
      let status;
      if (hasEpPing && model) {
        const es = epPing[model];
        status = es === 'reachable' ? _t('statusReachable', '● reachable')
          : es === 'unreachable' ? _t('statusUnreachable', '○ unreachable')
          : _t('statusNotPinged', 'not pinged');
      } else if (cardPing === 'reachable')   status = _t('statusReachable', '● reachable');
      else if (cardPing === 'unreachable') status = _t('statusUnreachable', '○ unreachable');
      else                           status = _t('statusNotPinged', 'not pinged');
      const suffix = providerEntrySuffix(pcfg, model);
      const opt = document.createElement('option');
      opt.value = name;
      opt.dataset.model = model;
      opt.dataset.display = suffix ? `${display} · ${suffix}` : display;
      opt.dataset.primary = suffix || display;
      opt.dataset.secondary = suffix ? display : '';
      opt.textContent = suffix ? `${display} · ${suffix} — ${status}` : `${display} — ${status}`;
      // 窄侧栏里原生 select 会把长标签截断，title 让悬停能看到全名。
      opt.title = opt.textContent;
      if (name === cfg.activeProvider) {
        if ((model || '') === String(cfg.activeModel || '')) { opt.selected = true; anySelected = true; }
        else if (!activeFallback) activeFallback = opt;
      }
      providerSel.appendChild(opt);
    }
  }
  if (!anySelected && activeFallback) activeFallback.selected = true;
  // 存储里的 activeProvider 未配置（出厂默认 hermes，或它的 baseUrl 刚被清空）：
  // 它本来就用不了，落到第一个已配置项并写回存储——否则下拉显示 A 而实际请求走
  // B，每轮都以「Base URL is not set」失败。这是修复无效状态（ping 通首项时
  // pingCard 也会做同样的自动切换），不是替用户改偏好。
  if (providers.includes(cfg.activeProvider)) {
    _activeProviderRepairSent = false; // 状态恢复合法：下次再失配仍可自愈
  } else {
    const first = providerSel.options[0];
    if (first) {
      first.selected = true;
      if (!_activeProviderRepairSent) {
        _activeProviderRepairSent = true;
        const oldLabel = displayProviderName(cfg.activeProvider, cfg.providers?.[cfg.activeProvider]);
        sendMessage({ type: 'SET_ACTIVE_PROVIDER', name: first.value, model: first.dataset.model || '' })
          .then((res) => { if (!res?.ok) _activeProviderRepairSent = false; });
        showToast(tSub('providerSwitchedUnconfigured', '「$1」未配置，已切换到「$2」', oldLabel, first.dataset.display), 'info');
      }
    }
  }
  syncProviderCaption();
}

// Keep the full provider/model/status label in the native chooser while
// giving the active model the first line of the compact header.
function syncProviderCaption() {
  const opt = providerSel.selectedOptions[0];
  const primary = $('provider-primary');
  const secondary = $('provider-secondary');
  if (primary) primary.textContent = opt?.dataset.primary || opt?.textContent || '';
  if (secondary) {
    secondary.textContent = opt?.dataset.secondary || '';
    secondary.hidden = !secondary.textContent;
  }
  providerSel.title = opt?.textContent || '';
}

// ─── Timestamps ──────────────────────────────────────────────────────────────
function nowTimeStr() {
  return new Date().toLocaleTimeString(uiLocale(), { hour: '2-digit', minute: '2-digit' });
}
function nowDateStr() { return new Date().toLocaleString(uiLocale()); }
function addTimestamp(el) {
  const span = document.createElement('span');
  span.className = 'msg-time';
  span.textContent = nowTimeStr();
  span.title = nowDateStr();
  el.appendChild(span);
}

// ─── Slash autocomplete ───────────────────────────────────────────────────────
// ARIA listbox wiring: the panel is role=listbox (sidepanel.html), each row is
// role=option, and the textarea points at the active row via
// aria-activedescendant — so a screen reader can follow ↑/↓ selection
// (previously keyboard nav worked but was invisible to assistive tech).
function _syncSlashAria(items) {
  items.forEach((it, i) => {
    const active = i === slashSuggestIdx;
    it.classList.toggle('active', active);
    it.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  const activeEl = slashSuggestIdx >= 0 ? items[slashSuggestIdx] : null;
  if (activeEl && activeEl.id) inputEl.setAttribute('aria-activedescendant', activeEl.id);
  else inputEl.removeAttribute('aria-activedescendant');
}

function updateSlashSuggest() {
  if (!slashSuggestEl) return;
  const val = inputEl.value;
  if (!val.startsWith('/') || val.includes(' ')) { hideSlashSuggest(); return; }
  const q = val.toLowerCase();
  const matches = Object.keys(SLASH_COMMANDS).filter(k => k.toLowerCase().startsWith(q));
  if (!matches.length) { hideSlashSuggest(); return; }
  slashSuggestEl.innerHTML = '';
  slashSuggestIdx = -1;
  matches.forEach((cmd, i) => {
    const item = document.createElement('div');
    item.className = 'slash-item';
    item.dataset.cmd = cmd;
    item.id = `slash-opt-${i}`;
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', 'false');
    const desc = cmd === '/prompt'
      ? t('slashPromptDesc', 'Show the effective system prompt')
      : SLASH_COMMANDS[cmd];
    const shortDesc = desc.length > 55 ? desc.slice(0, 55) + '…' : desc;
    item.innerHTML = `<span class="slash-cmd">${cmd}</span><span class="slash-desc">${shortDesc}</span>`;
    item.addEventListener('mousedown', (e) => {
      e.preventDefault();
      inputEl.value = cmd;
      hideSlashSuggest();
      inputEl.focus();
      onSend();
    });
    slashSuggestEl.appendChild(item);
  });
  slashSuggestEl.hidden = false;
  inputEl.setAttribute('aria-expanded', 'true');
  inputEl.setAttribute('aria-controls', 'slash-suggest');
}
function hideSlashSuggest() {
  if (slashSuggestEl) slashSuggestEl.hidden = true;
  slashSuggestIdx = -1;
  inputEl.setAttribute('aria-expanded', 'false');
  inputEl.removeAttribute('aria-activedescendant');
}

// Render a yellow banner above the chat when the active page is 小红书
// and the extraction result looks suspicious (too-short desc, no images,
// no title, etc.). We DO NOT silence the result — it still gets sent to
// the LLM — but we tell the user "this might not be the full note, you
// may want to log in to 小红书 in this browser."
function renderDiagnostics(ctx) {
  if (!ctx || ctx.error) {
    diagnosticsEl.hidden = false;
    const errCode = `<code>${escM(ctx?.error || 'unknown')}</code>`;
    diagnosticsEl.innerHTML = escM(_t('xhsReadFailed',
      '无法读取此页面：$1。若这是小红书，请尝试登录或在普通标签页打开该笔记。'))
      .replace('$1', errCode);
    return;
  }
  if (!ctx.xhsSource) {
    // Non-小红书 page — no diagnostics needed.
    diagnosticsEl.hidden = true;
    diagnosticsEl.innerHTML = '';
    return;
  }
  if (!ctx.xhsDegraded) {
    diagnosticsEl.hidden = true;
    diagnosticsEl.innerHTML = '';
    return;
  }
  // Build the warning. The reasons array gives specific signals.
  const reasons = (ctx.xhsDegradeReasons || []).map((r) => `<code>${escM(r)}</code>`).join(', ');
  diagnosticsEl.hidden = false;
  diagnosticsEl.innerHTML = tSub('xhsDegradeBanner',
    `小红书 content may be incomplete ($1). ` +
    `If you're not logged in to <code>xiaohongshu.com</code> in this browser, ` +
    `the XHR often returns a different note or a skeleton. ` +
    `Login there, reload this page, then re-send. ` +
    `<em>Sent content still includes whatever was read; this is just a heads-up.</em>`,
    reasons);
}

// Like renderDiagnostics but driven directly by a live XHR note we
// just intercepted. We don't have to wait for the round-trip to the
// background to re-probe the DOM. This is the post-v0.19.0 fast path.
function renderDiagnosticsFromXhr(note) {
  if (!note) {
    // No XHR yet — fall through to the existing probe-based render.
    sendMessage({ type: 'GET_PAGE_CONTEXT', mode: 'reader', tabId: currentTabId })
      .then((res) => renderDiagnostics(res.data || res))
      .catch(() => {});
    return;
  }
  const descLen = (note.desc || '').length;
  const titleLen = (note.title || '').length;
  const reasons = [];
  if (titleLen === 0) reasons.push('title empty (XHR)');
  if (descLen < 20) reasons.push(`desc too short (${descLen} chars, XHR)`);
  if (note.imageCount === 0 && descLen < 30) reasons.push('no images, near-empty desc (XHR)');
  if (reasons.length > 0) {
    diagnosticsEl.hidden = false;
    const codes = reasons.map((r) => `<code>${escM(r)}</code>`).join(', ');
    diagnosticsEl.innerHTML = escM(_t('xhsXhrThin',
      '小红书内容可能不完整（$1）。XHR 已返回但内容偏薄。若与页面不符，请强制刷新（Ctrl+Shift+R）。'))
      .replace('$1', codes);
  } else {
    // Healthy XHR. The DOM may still be stale, but the data source
    // is good — clear the warning.
    diagnosticsEl.hidden = true;
    diagnosticsEl.innerHTML = '';
  }
}

function applyContextMode(mode) {
  // Legacy modes (reader/full/dom/selected) all map to 'auto' now
  const effective = ['auto', 'screenshot'].includes(mode) ? mode : 'auto';
  for (const r of ctxRadios) r.checked = r.value === effective;
}

/** Cycle: auto → screenshot → auto */
function cycleContextMode() {
  const modes = ['auto', 'screenshot'];
  const cur = [...ctxRadios].find((r) => r.checked)?.value || 'reader';
  const idx = modes.indexOf(cur);
  const next = modes[(idx + 1) % modes.length];
  applyContextMode(next);
  onContextModeChange(); // persist
}

// 方舟把可读错误放在 JSON body 里（upload HTTP 401: {"error":{"message":...}}），
// 整串进 toast 又长又难读（还有无空格的 Request id 长 token）。抽出 error.message
// 让 toast 保持一行可读；解析不出 JSON 原样返回。console.warn 仍记全文。
function compactArkErrorText(msg) {
  const s = String(msg || '');
  const i = s.indexOf('{"');
  if (i === -1) return s;
  try {
    const j = JSON.parse(s.slice(i));
    const inner = j?.error?.message || j?.message || '';
    return inner ? s.slice(0, i) + inner : s;
  } catch (_) {
    return s;
  }
}

// Session DNR rule：给 ASR 媒体下载注入平台 CDN 要求的头（Referer/Origin/Cookie），
// 音频/视频两条管线共用（配方实现见 lib/sidepanel/media-headers.js，每条头为什么
// 必须注入的完整论证在该文件注释里）。
// 播放地址过期（deadline 签名 URL → CDN 无条件 403）的自愈：让页面重拉 playurl
// 换全新签名 URL。want='audio' 只刷音频流（纯 ASR）；'all' 连 video/muxed 一起刷
//（视频解析管线用）。返回流数组；失败返回 null（调用方走现有兜底），不抛错。
async function refreshAsrStreams(platform, want = 'audio', videoUrl) {
  try {
    const r = await sendMessage({ type: 'ASR_FRESH_URLS', tabId: currentTabId, platform, want, videoUrl }).catch(() => null);
    // envelope：background 的 onMessage 把 handle() 返回值包成 {ok, data: result}，
    // ASR_FRESH_URLS 返回扁平 {ok, streams}——判 data.ok（曾嵌套读错层导致永远
    // 解析不到，2026-08-25 实机教训）。
    if (r?.data?.ok && Array.isArray(r.data.streams) && r.data.streams.length) return r.data.streams;
    console.warn('[ASR] playurl refresh failed:', r?.data?.error || r?.error || 'refresh failed');
  } catch (e) {
    console.warn('[ASR] playurl refresh failed:', String((e && e.message) || e));
  }
  return null;
}

// 视频精读管线（v1，当前暂时只支持 B 站）：下载视频流（+ 独立音频流）→ 分别上传方舟 Files API
// → 轮询至 active → Responses API 单请求以 input_video(+input_audio) 引用，产出
// 带 [mm:ss] 时间戳的「视听精读」文档。产物格式与字幕 ASR 完全一致，下游共用。
// durl 合一流（音画合一）走单文件（audioFileId=null）；DASH 分离流走双文件组合
//（input_video + input_audio 共享同一条时间线，均从 0:00 开始）——该组合是设计
// 推演路线，若方舟拒绝，错误原样抛给调用方走回退，用户可退回音频模式。
// 返回 { transcriptText, audioBytes, videoBytes }。
// ── 📎 attach pipelines moved to lib/sidepanel/attach-orchestrator.js ──
// (onAttachPage / runVideoAnalysisPipeline / runAudioTranscribePipeline /
//  downloadAndTranscodeAudioBest / showAsrModeCard). Wired up via
// initAttachOrchestrator() in init(); onAttachPage is imported back in.

// Fixed-anchor status pill above the composer, reusing the chat
// tool-progress styling. Two owners of the same markup/shape lived here
// (attach progress + history-upgrade progress) — one builder now.
// Anchor is right before .composer-box, inside <footer class="composer">
// (unlike the chat tool-progress line, which is anchored to a bubble).
function showFixedProgressPill(id, text) {
  let el = document.getElementById(id);
  if (!el) {
    const composerBox = document.querySelector('.composer-box');
    if (!composerBox) return;
    el = document.createElement('div');
    el.id = id;
    el.className = 'tool-progress';
    el.dataset.tier = 'reading';
    composerBox.parentNode.insertBefore(el, composerBox);
  }
  el.innerHTML = `<span class="tp-icon">${ICONS.book}</span><span class="tp-text">${escM(text)}</span>`;
}

function clearFixedProgressPill(id) {
  document.getElementById(id)?.remove();
}

function showAttachProgress(text) {
  showFixedProgressPill('attach-progress', text);
}

function clearAttachProgress() {
  clearFixedProgressPill('attach-progress');
}

/** Shown while renderHistory()'s background KaTeX/mermaid/echarts upgrade
 * pass is still running, so a long history with several formulas reads as
 * "still working" rather than looking broken/unresponsive. */
function showHistoryUpgradeIndicator() {
  showFixedProgressPill('history-upgrade-progress', _t('renderingHistory', '正在渲染历史消息…'));
}

function hideHistoryUpgradeIndicator() {
  document.getElementById('history-upgrade-progress')?.remove();
}

async function newSession() {
  // 在途回复不取消（2026-09-24）：转后台写回刚保存的会话快照——写入按来源
  // 会话分槽（persistTurnEntry）后，「清空后回复落进新会话开头」的孤儿回复
  // 问题就此了结。
  const wasStreaming = activeController && !activeController.cancelled;
  // Auto-save current conversation if it has messages, then clear
  const history = await storage.getHistory();
  const hasMessages = Array.isArray(history) && history.some(m => m.role === 'user' || m.role === 'assistant');
  let savedId = '';
  if (hasMessages) {
    // 会话归属同 loadSession：已归属的对话原地写回，全新对话才新建条目。
    // 之后的 CLEAR_HISTORY 会把归属指针一并清掉（storage.clearHistory）。
    const activeId = await storage.getActiveSessionId();
    const res = await sendMessage({ type: 'SAVE_SESSION', id: activeId || undefined });
    if (res?.ok && res.data?.session) {
      savedId = res.data.session.id;
      showToast(tSub('sessionSaved', 'Session saved: "$1"', res.data.session.name), 'success');
    }
  }
  if (wasStreaming) {
    if (savedId) {
      sendMessage({ type: 'REASSIGN_STREAM_SESSION', tabId: streamTabIdOf(), sessionId: savedId }).catch(() => {});
      stopWatchingStream();
      showToast(_t('streamMovedToBackground', '进行中的回复已转入后台，完成后写入原会话'), 'info');
    } else {
      // 没有可路由的来源会话（保存失败 / 无消息）——转后台会让孤儿回复在 DONE
      // 落回 live history（清空后的新会话开头，line 318 那个旧 bug）。取消掉。
      cancelStream({ salvage: false });
    }
  }
  await sendMessage({ type: 'CLEAR_HISTORY' });
  // 追问卡/排队消息属于被清掉的这段对话：一起收掉，避免排空到新会话。
  void clearDetailThreads();
  clearFollowups();
  // 整屏清空也是「删除路径」：活图表实例/WebGL viewer/ResizeObserver 必须
  // 先全局收掉（此前只有 renderHistory 做这件事，newSession/clear 直接
  // innerHTML='' 会把它们连同 DOM 一起变成永不自杀的孤儿）。
  disposeChartObservers();
  disposeMolstarViewers();
  messagesEl.innerHTML = '';
  hidxResetTo(0);
  deleteLock = false;
  isUserScrolledUp = false;
  if (scrollToBottomBtn) scrollToBottomBtn.hidden = true;
  images.length = 0; refreshImageStrip(); // clear any pending image attachments
  closeSessionsDrawer();
  refreshTranscriptSource(); // 会话切走了，字幕按钮隐藏、抽屉复位
  inputEl.focus();
}

async function clearChatHistory() {
  const ok = await showConfirmDialog({
    title: _t('clearChatTitle', 'Clear conversation'),
    message: _t('clearChatMsg', 'Delete all messages? This cannot be undone.'),
    confirmLabel: _t('clearChatConfirm', 'Clear'),
    danger: true
  });
  if (!ok) return;
  const discardController = activeController && !activeController.cancelled ? activeController : null;
  let confirmedDiscard = null;
  if (discardController) {
    const dropped = discardController.turnId
      ? await sendMessage({ type: 'STREAM_ABORT', tabId: discardController.tabId ?? currentTabId,
        salvage: false, turnId: discardController.turnId }).catch(() => null)
      : null;
    if (!dropped?.data?.durableDiscarded) {
      showToast(_t('discardRecoveryFailed', 'The stopped turn could not be cleared and may reappear.'), 'error');
      return;
    }
    confirmedDiscard = discardController;
  }
  if (activeController && activeController === confirmedDiscard) {
    // 弃置已在后台确认落盘：本地收尾不再重发 ABORT，避免二次未确认告警。
    const el = activeController.el;
    try { activeController.port?.postMessage({ type: 'STREAM_GOODBYE' }); } catch (_) {}
    try { activeController.port?.disconnect(); } catch (_) {}
    activeController.renderStream?.destroy?.();
    el?.classList.add('done');
    turnChrome.clearToolProgress(el);
    turnChrome.stopWait();
    activeController = null;
    setStreamingUI(false);
  } else {
    cancelStream({ salvage: false }); // 确认后再停流（显式弃置，不收尸）：取消确认不应误杀进行中的回复
  }
  await sendMessage({ type: 'CLEAR_HISTORY' });
  void clearDetailThreads(); // 同上：对话清空，追问卡不再属于任何内容
  clearFollowups(); // 排队消息也不属于任何内容
  disposeChartObservers();  // 同 newSession：清空前先收掉活实例（见彼处注释）
  disposeMolstarViewers();
  messagesEl.innerHTML = '';
  hidxResetTo(0);
  deleteLock = false;
  isUserScrolledUp = false;
  if (scrollToBottomBtn) scrollToBottomBtn.hidden = true;
  images.length = 0; refreshImageStrip();
  refreshTranscriptSource(); // 字幕随历史一起清掉了
}

/**
 * Reconcile nextHistoryIdx with the actual storage length.
 * Called after every DONE event to catch auto-trim (history capped at 60
 * entries / 300K chars): if storage trimmed old entries off the front,
 * nextHistoryIdx and all data-hidx values drift high by the same amount.
 * Fire-and-forget (no await needed at call sites).
 * `expectedLen`（2026-09-30 批C）：DONE 载荷携带的落库后长度——镜像与它一致
 * 就是无漂移的常态，直接返回，省掉整个 ≤8MB history blob 的反序列化
 * （此前每次 DONE 都读一遍，还恰好和最终 renderSafe 抢主线程）。
 */
async function reconcileHistoryIdx(expectedLen) {
  if (typeof expectedLen === 'number' && expectedLen >= 0 && hidxCurrent() === expectedLen) return;
  try {
    const h = await storage.getHistory();
    // Anchor on the LOWEST-hidx bubble (attach bubbles are never rendered, so
    // that isn't necessarily index 0) and let the pure planner decide whether
    // the drift is a real front-trim (shift DOM down) or a failed append
    // (counter was just too high — shifting here desynced every subsequent
    // delete; the pre-0.33.0 code always assumed trim).
    let anchor = null, anchorH = Infinity;
    messagesEl.querySelectorAll('[data-hidx]').forEach(b => {
      const v = parseInt(b.dataset.hidx, 10);
      if (!isNaN(v) && v < anchorH) { anchorH = v; anchor = b; }
    });
    const plan = planHistoryReconcile({
      entries: Array.isArray(h) ? h : [],
      nextHistoryIdx: hidxCurrent(),
      anchorH: anchor ? anchorH : -1,
      anchorRaw: anchor?.dataset?.raw || '',
    });
    if (plan.action === 'none') return;
    if (plan.action === 'shift') {
      // Bubbles whose index goes below 0 are no longer in storage; their
      // delete buttons will be no-ops (REMOVE_HISTORY_ENTRY_BY_INDEX returns
      // ok:false and the UI now honors that), so they degrade safely.
      messagesEl.querySelectorAll('[data-hidx]').forEach(b => {
        const bidx = parseInt(b.dataset.hidx, 10);
        if (!isNaN(bidx)) b.dataset.hidx = bidx - plan.drift;
      });
    }
    hidxResetTo(plan.actualLen);
  } catch (_) { /* storage unavailable — leave as-is */ }
}

const SEND_ICON = `<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M3.478 2.405a.75.75 0 00-.926.94l2.432 7.905H13.5a.75.75 0 010 1.5H4.984l-2.432 7.905a.75.75 0 00.926.94 60.519 60.519 0 0018.445-8.986.75.75 0 000-1.218A60.517 60.517 0 003.478 2.405z"/></svg>`;
const STOP_ICON  = ICONS.stop;

// Drives the topbar status dot's live state (idle / streaming / error) —
// see the .status-dot rules in sidepanel.css. A short-lived 'error' state
// auto-reverts to idle (or streaming, if a stream is still active) so a
// single failed request doesn't leave the dot stuck red.
let statusDotErrorTimer = null;
function setStatusDotState(state) {
  const dot = document.getElementById('status-dot');
  if (!dot) return;
  if (statusDotErrorTimer) { clearTimeout(statusDotErrorTimer); statusDotErrorTimer = null; }
  dot.dataset.state = state;
  if (state === 'error') {
    statusDotErrorTimer = setTimeout(() => {
      dot.dataset.state = activeController ? 'streaming' : 'idle';
      statusDotErrorTimer = null;
    }, 1600);
  }
}

function setStreamingUI(on) {
  if (on) {
    sendBtn.innerHTML = STOP_ICON;
    sendBtn.classList.add('is-stopping');
    sendBtn.disabled = false;
    sendBtn.title = _t('cancelStream', 'Stop (Esc)');
    setStatusDotState('streaming');
    // #messages is aria-live=polite; the streaming bubble rewrites innerHTML
    // every frame, which would make a screen reader re-announce a mutating
    // subtree many times per second. Suspend announcements while streaming and
    // restore them when the reply settles.
    messagesEl.setAttribute('aria-live', 'off');
    messagesEl.setAttribute('aria-busy', 'true');
  } else {
    sendBtn.innerHTML = SEND_ICON;
    sendBtn.classList.remove('is-stopping');
    sendBtn.disabled = false;
    sendBtn.title = '';
    setStatusDotState('idle');
    messagesEl.setAttribute('aria-live', 'polite');
    messagesEl.removeAttribute('aria-busy');
    turnChrome.stopWait(); // catch-all: cancel / resume-end / error teardown
  }
}

/**
 * Auto-drain one queued follow-up when a turn finishes normally (DONE).
 * Runs a tick late so DONE's DOM cleanup settles first, and is guarded
 * against clobbering newer user intent: skipped while the composer holds
 * text (retry/edit flows park content there) or a new turn already started.
 * User-canceled streams never reach DONE, so Esc-to-stop keeps the queue.
 */
function maybeDrainFollowups() {
  setTimeout(() => {
    if (!hasQueuedFollowups() || activeController) return;
    if (inputEl.value.trim()) return;
    const next = takeFirstFollowup();
    if (!next) return;
    inputEl.value = next;
    onSend();
  }, 50);
}

function cancelStream({ salvage = true, detach = false } = {}) {
  if (!activeController) return;  activeController.cancelled = true;
  const wasResumed = activeController.resumed === true;
  const port = activeController.port;
  // Capture these BEFORE touching the port below — port.disconnect() can
  // synchronously fire this same port's onDisconnect listener (jsdom's fake
  // port does; real chrome.runtime.Port normally fires it on a later tick,
  // but nothing guarantees that), and that listener sets activeController
  // to null. Reading activeController.el/.renderStream after disconnect()
  // would then throw.
  const cancelledEl = activeController.el;
  const cancelledRenderStream = activeController.renderStream;
  const cancelledState = activeController.state;
  // The stream is keyed by the tabId captured when the turn STARTED — NOT the
  // live currentTabId. The panel document survives tab switches, so pressing
  // Esc on tab B while tab A's reply is still streaming used to abort (no-op)
  // against B's key: A's server-side run kept burning tokens while the UI
  // claimed "cancelled" (and Hermes /stop never fired). Same for the
  // REASSIGN sites (newSession / sessions-ui) — see streamTabIdOf().
  const streamTabId = activeController.tabId ?? currentTabId;
  const streamTurnId = activeController.turnId;
  // Send STREAM_ABORT first (best-effort). The background's CHAT handler
  // is awaiting chatStream() with the matching AbortController; calling
  // .abort() throws AbortError on the next read(), which the catch
  // block catches and turns into a clean "no history write" return.
  // Then GOODBYE tells the background to drop the port entry. We do
  // NOT send STREAM_RELEASE — the CHAT handler's abort catch already
  // calls clearStreamState, and a second release would just be a
  // harmless no-op, but skipping it keeps the wire clean.
  // detach-only（切会话/新会话转后台）：服务端继续跑，只解除本地观看——不发
  // STREAM_ABORT。salvage:false（clearChatHistory 显式弃置）随 ABORT 传递，
  // 服务端据此跳过「已中断」收尸。
  if (!detach && streamTabId != null) {
    sendMessage({ type: 'STREAM_ABORT', tabId: streamTabId, salvage, ...(streamTurnId ? { turnId: streamTurnId } : {}) }).then((res) => {
      if (res?.data?.durableDiscarded === false) {
        showToast(_t('discardRecoveryFailed', 'The stopped turn could not be cleared and may reappear.'), 'error');
      }
    }).catch(() => {});
  }
  if (port) {
    try { port.postMessage({ type: 'STREAM_GOODBYE' }); } catch (_) {}
    try { port.disconnect(); } catch (_) {}
  }
  // Disconnecting the port above means the background's ERROR/ABORTED
  // message (which normally finalizes the bubble via renderStream(..., true)
  // — see the ERROR handlers elsewhere in onSend/resumeInFlightStream) will
  // never arrive for a user-initiated cancel. Without this, the cancelled
  // bubble's ::after blinking-cursor pseudo-element keeps animating forever,
  // since nothing else ever adds .done to it — a real bug: cancel, then send
  // a new message, and the OLD bubble's cursor is still blinking alongside
  // the new one's.
  if (cancelledEl) {
    // 收尸记账（P0 修复，2026-09-30）：salvage 取消时后台把已流出的部分文本
    // 作为 interrupted 条目落库（chat-handler 的 AbortError catch）——这个
    // 气泡就是那条存储条目的可见化身，必须盖 hidx。此前不盖 → 存储比镜像长
    // 1（负漂移），reconcile 判 none 永不修复，之后每个气泡都盖错一位，
    // 删除/编辑重发全部打中隔壁条目（真删错数据）。只在面板确有内容时盖，
    // 镜像后台的 `partial` 门；罕见的 in-flight delta 差一拍（后台 acc 领先
    // 面板）由 planHistoryReconcile 的负漂移 reset 兜底。detach（转后台）与
    // salvage:false（显式弃置）都不落 live history，不盖。
    if (!detach && salvage && String(cancelledState?.acc || '').trim()) {
      hidxAssign(cancelledEl);
    }
    cancelledEl.classList.add('done');
    // Clear any transient tool-progress / TS_STATUS indicator so a cancel
    // mid-rewrite (or mid-tool-call) doesn't leave the status lingering
    // above the now-finalized bubble.
    turnChrome.clearToolProgress(cancelledEl);
    turnChrome.stopWait();
    cancelledRenderStream?.destroy?.();
    // C3 单一收尾（2026-11-03 审计，与 detail-thread stopTurn 同形）：destroy 只停
    // pacer/移除 live-think，不做最终装饰——被取消的部分回复此前缺代码复制按钮、
    // [mm:ss] 不链化、已存图片尺寸不重放（finishBubble 是 applyStoredImageSizes 唯一
    // 挂点）。有文本则经气泡替换事务定稿（capture→swap→reinsert→finish→refresh
    // 单点；取消路径曾漏 refresh，Esc 后引文高亮静默消失）。
    // fire-and-forget：cancelStream 的调用方（Esc/切会话）是同步口，装饰异步落地即可。
    const cancelledPartial = String(cancelledState?.acc || '');
    if (cancelledPartial.trim()) {
      swapBubbleContent(cancelledEl, async () => {
        cancelledEl.innerHTML = await renderSafe(cancelledPartial);
        cancelledEl.dataset.raw = cancelledPartial;
      }, { decorate: () => finishBubble(cancelledEl) }).catch(() => {});
    }
  }
  activeController = null;
  setStreamingUI(false);
  // Distinguish user-initiated cancel (wasResumed=false) from cancel
  // of a resumed stream (wasResumed=true). A resumed stream's "cancel"
  // is closer to "stop watching" — the LLM is still running for the
  // tab. Same UX though: the local assistant bubble is dropped.
  if (!detach) appendSystem(wasResumed
    ? _t('stoppedWatchingResumed', '⚠ Stopped watching resumed stream')
    : _t('streamCancelled', '⚠ Stream cancelled'));
}

// 切会话/新会话：停止观看（本地收尾同 cancelStream——端口分离、气泡定稿、
// UI 复位）但不取消服务端的回复——流转后台，完成后写回来源会话快照
// （chat-handler 的 persistTurnEntry）。
function stopWatchingStream() { cancelStream({ detach: true }); }

// The tabId the in-flight stream is keyed by (the tab its turn STARTED on),
// falling back to the live currentTabId when no turn is active. Every side
// addressing a RUNNING stream (cancel, session-switch REASSIGN) must use
// this — the panel document survives tab switches, so currentTabId may
// already point at a DIFFERENT tab than the stream's.
function streamTabIdOf() { return activeController?.tabId ?? currentTabId; }

async function openSettingsPage() {
  // chrome.runtime.openOptionsPage() is unreliable when invoked from a side
  // panel context (Chromium 41294020). Workaround: ask the service worker
  // to open a new tab pointing at our options.html. The extension URL is
  // chrome.runtime.getURL('options.html').
  try {
    const url = chrome.runtime.getURL('options.html');
    const res = await sendMessage({ type: 'OPEN_OPTIONS_TAB', url });
    // ui-utils 的 sendMessage 不 reject（lastError 也走 resolve），catch 是
    // 死代码——回退判断必须看返回值本身。
    if (!res?.ok) throw new Error(res?.error || 'OPEN_OPTIONS_TAB failed');
  } catch (e) {
    // Fallback: try the direct API
    try {
      chrome.runtime.openOptionsPage();
    } catch (e2) {
      appendError(tSub('cannotOpenSettings', 'Cannot open settings: $1', e2.message));
    }
  }
}

async function onProviderChange() {
  syncProviderCaption();
  const name = providerSel.value;
  const opt = providerSel.selectedOptions[0];
  // 多模型 provider：选项按 Alias · model 展示，选中的具体模型随 provider 一起落存储
  const model = opt?.dataset?.model || '';
  await sendMessage({ type: 'SET_ACTIVE_PROVIDER', name, model });
  showToast(tSub('switchedTo', 'Switched to $1', opt?.dataset?.display || displayProviderName(name)), 'success');
  // 背填是一次性意图，绑定「切过去后的下一轮」——换目标（含切回）即作废
  pendingAgentBackfill = false;
  await maybeProviderSwitchCard();
}

// 切到 agent 类 provider 时询问当前对话的去留（仿 ASR 模式选择卡）：上下文对
// agent 天然不延续（agent 自己持有 transcript，browsa 只发单轮），跨 provider
// 切换后它对之前聊过的内容一无所知。切回原 provider 卡片自动消失（= 撤销）；
// 两个选项：带上当前对话继续（背填）或新建会话。切到 LLM 不问——LLM 每轮
// 全量重发历史，上下文天然连续。
async function maybeProviderSwitchCard() {
  document.querySelectorAll('.provider-switch-card').forEach((c) => c.remove());
  const name = providerSel.value;
  const pcfg = cachedProviders[name];
  if (!pcfg) return;
  const opt = providerSel.selectedOptions[0];
  const model = opt?.dataset?.model || '';
  const needs = agentSwitchNeedsPrompt({
    currentIsAgent: (pcfg.type || 'llm') === 'agent',
    currentKey: { name, model },
    lastKey: lastReplyKey,
  });
  if (!needs) return;
  showProviderSwitchCard(opt?.dataset?.display || displayProviderName(name, pcfg));
}

function showProviderSwitchCard(label) {
  const card = document.createElement('div');
  card.className = 'msg system asr-mode-card provider-switch-card';
  const title = document.createElement('div');
  title.className = 'asr-mode-title';
  title.textContent = tSub('providerSwitchTitle', '已切换到 $1。当前对话怎么处理？', label);
  card.appendChild(title);
  const row = document.createElement('div');
  row.className = 'asr-mode-row';
  const mkBtn = (main, sub, onClick) => buildModeButton(card, main, sub, { onPick: onClick });
  row.appendChild(mkBtn(
    _t('providerSwitchCarry', '带上当前对话继续'),
    _t('providerSwitchCarrySub', '对话记录作为第一条消息发给它'),
    () => {
      pendingAgentBackfill = true;
      showToast(tSub('providerSwitchCarryToast', '下一条消息会把当前对话带给 $1', label), 'success');
    }
  ));
  row.appendChild(mkBtn(
    _t('providerSwitchFresh', '新建会话'),
    _t('providerSwitchFreshSub', '当前对话归档，从零开始'),
    () => { newSession(); }
  ));
  card.appendChild(row);
  const note = document.createElement('div');
  note.className = 'provider-switch-note';
  note.textContent = _t('providerSwitchDirectHint', '不选择直接发送，则不带上下文继续');
  card.appendChild(note);
  // 卡片在用户选择前被移除（会话切换/newSession 重渲染消息流）→ 静默消失，
  // 与 ASR 模式卡同一防挂起语义；重新弹出由下次 onProviderChange 决定。
  const obs = new MutationObserver(() => {
    if (!card.isConnected) obs.disconnect();
  });
  obs.observe(messagesEl, { childList: true });
  messagesEl.appendChild(card);
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

async function onContextModeChange() {
  const mode = [...ctxRadios].find((r) => r.checked)?.value || 'reader';
  await sendMessage({ type: 'SET_CONTEXT_MODE', mode });
}

// --- Image attachment helpers ---
// The pipeline itself (FileReader, the 20MB pre-read gate, the image-budget
// gate + rejection copy, the .imagepreview strip builder, the clipboard scan)
// lives in the shared lib/sidepanel/image-drop.js — the detail-thread cards
// ingest through the exact same module (2026-09-30 批D；此前两份近逐字副本
// 已漂移过一次：同一个拒绝在两边分别是 compact appendError 和 showToast)。
// Per-surface bits only: WHERE images live (`images`), WHERE the strip
// renders (imagePreviewsEl + the composer's "+N images" info line), and HOW
// rejections are announced (compact appendError).

async function handleDroppedFiles(fileList) {
  await ingestImageFiles(fileList, images, (text) => appendError(text, { compact: true }));
  refreshImageStrip();
}

function removeImage(idx) {
  images.splice(idx, 1);
  refreshImageStrip();
}

function refreshImageStrip() {
  renderImageStrip(imagePreviewsEl, images, removeImage);
  imageInfoEl.textContent = images.length ? tSub('imagesAttachedCount', `+${images.length} image${images.length > 1 ? 's' : ''}`, images.length) : '';
  // The composer info row now only carries this attachment count. (The old
  // token estimate and, until 2026-10-21, an exact character count were
  // removed; token numbers come only from provider usage after a turn.)
  if (composerInfoEl) composerInfoEl.style.display = imageInfoEl.textContent ? '' : 'none';
}

async function onPaste(e) {
  const imageItems = pastedImageFiles(e);
  if (imageItems.length > 0) {
    e.preventDefault(); // don't paste file name text
    await handleDroppedFiles(imageItems);
  }
}

// --- </Image> ---

const SLASH_COMMANDS = {
  '/summarize':  'Summarize the page content in 3-5 bullet points. Be concise.',
  '/translate':  'Translate the page content to 中文 (Chinese).',
  '/rewrite':    'Rewrite the page content in a more concise and direct style. Keep all key facts.',
  '/explain':    'Explain the page content as if teaching a beginner. Use simple language.',
  '/outline':    'List the structure of the page as a nested outline (headings only).',
  '/keypoints':  'Extract the 5 most important takeaways from the page.',
  '/prompt':     '__SHOW_PROMPT__',  // special: intercepted before sending to LLM
};

function expandSlash(text) {
  if (!text.startsWith('/')) return null;
  const space = text.indexOf(' ');
  const cmd = space > 0 ? text.slice(0, space) : text;
  const rest = space > 0 ? text.slice(space + 1).trim() : '';
  const template = SLASH_COMMANDS[cmd];
  if (!template) return null; // unknown command, treat as normal text
  return rest ? `${template}\n\nAdditional instruction: ${rest}` : template;
}

// Starts a 20s SW keep-alive ping loop — shared by onSend() and
// resumeInFlightStream(). Returns the interval id so the caller can
// clear it via clearInterval(id), which is what stopKeepAlive() does in
// wireChatStreamPort and what port.onDisconnect does in both functions.
function startSwPingKeepAlive(port) {
  return setInterval(() => {
    try { port.postMessage({ type: 'SW_PING' }); } catch (_) {}
  }, 20_000);
}

// Shown in port.onDisconnect when the port dies before any chunks arrived —
// a real hint vs a silent empty bubble. Shared by onSend() and
// resumeInFlightStream(). The blinking caret is a CSS ::after pseudo-element,
// so an untouched bubble has EMPTY textContent (the old `textContent === '▍'`
// check never matched — this hint was dead), and appendAssistant() always
// appends a .msg-time stamp, so "no children" never holds either. The real
// signal is: accumulator empty AND no content nodes besides the timestamp.
function showNoChunkHint(el, state) {
  if (!el || state.acc !== '') return;
  const hasContent = [...el.childNodes].some(
    (n) => !(n.nodeType === 1 && n.classList?.contains('msg-time'))
  );
  if (hasContent) return;
  const hint = _t('noChunkReceived', '(no chunks received — check Service Worker DevTools)');
  // Insert before the timestamp rather than replacing textContent, so the
  // turn's time stamp survives.
  el.insertBefore(document.createTextNode(hint), el.firstChild);
}

// ─── StreamTarget ─────────────────────────────────────────────────────────────
// The (bubble, renderer) pair wireChatStreamPort() streams into:
//   getEl()          — the CURRENT assistant bubble element
//   getRenderer()    — the CURRENT makeStreamRenderer() closure
//   onElementChanged — notified (newEl, newRenderer) when the implementation
//                      swapped bubbles mid-stream, so the owner can re-point
//                      its own bookkeeping (activeController)
// Two implementations, one per call site (C10 — the "DOM identity drift"
// semantics used to be scattered across both callers' closures):
//   createFixedStreamTarget — onSend(): the bubble exists from the start and
//     only the RETRY hook swaps the renderer (through the getRenderer closure).
//   createDriftingStreamTarget — resumeInFlightStream(): the bubble is
//     re-resolved on EVERY access (a renderHistory()/innerHTML restore replaces
//     the whole subtree, so node identity can change mid-stream) and the
//     renderer is rebuilt on identity change — the abandoned one's paced reveal
//     is destroyed so it can't keep writing into a detached node.
function createFixedStreamTarget(el, getRenderer) {
  return { getEl: () => el, getRenderer, onElementChanged: () => {} };
}

function createDriftingStreamTarget({ initialEl, resolveEl, makeRenderer, onElementChanged }) {
  let el = initialEl;
  let renderer = makeRenderer(initialEl);
  function ensure() {
    const cur = resolveEl();
    if (cur !== el) {
      renderer?.destroy?.(); // stop the stale-el renderer's paced reveal
      el = cur;
      renderer = makeRenderer(el);
      onElementChanged?.(el, renderer);
    }
    return renderer;
  }
  return {
    getEl: () => { ensure(); return el; },
    getRenderer: () => ensure(),
    onElementChanged,
  };
}

// Sends STREAM_HELLO on `port` and waits for STREAM_HELLO_ACK, with a 500ms
// safety-net timeout that resolves unconditionally so we never hang. Shared
// by onSend() (which also calls `onAck` — the `attachChunkListener` wiring
// that must happen right as the ACK arrives, before the outer `await` returns
// so no in-flight chunks miss the listener) and resumeInFlightStream() (which
// needs no onAck since it wires wireChatStreamPort() after the await returns).
// `resume:true` marks the HELLO as a PEEK→resume handshake: ONLY then may the
// background replay a terminal tombstone (the PEEK→HELLO race, background.js)
// — a fresh-send HELLO arrives before its CHAT even started and must never
// pick up the previous turn's DONE.
function waitForStreamHelloAck(port, tabId, { onAck, resume = false } = {}) {
  return new Promise((resolve) => {
    function once(m) {
      if (m.type === 'STREAM_HELLO_ACK') {
        clearTimeout(ackTimeout);
        port.onMessage.removeListener(once);
        onAck?.();
        resolve();
      }
    }
    // 超时也移除 once（2026-11-03 审计）：否则迟到的 ACK 会在 await 已返回后才
    // 触发 onAck，时序倒置。调用方对 onAck 的接线须幂等并在 await 后兜底补挂。
    const ackTimeout = setTimeout(() => { port.onMessage.removeListener(once); resolve(); }, 500);
    port.onMessage.addListener(once);
    port.postMessage({ type: 'STREAM_HELLO', tabId, ...(resume ? { resume: true } : {}) });
  });
}

// Shared `browsa-chat` port message handler, used by BOTH onSend() (a fresh
// send) and resumeInFlightStream() (reconnecting to a stream already running
// on the background). These two call sites used to each hand-roll their own
// near-identical `port.onMessage.addListener(async (m) => {...})` body; a
// real bug sweep (see test/lib-sidepanel-resume-streaming.test.mjs) found
// four places where a feature added to onSend()'s copy was never mirrored
// into resumeInFlightStream()'s (videoSrc stamp, CHOICE_REQUEST buttons, the
// max-turns "→ 继续" button, and ERROR/ABORTED rendering). Extracting the
// CHUNK/TOOL_PROGRESS/APPROVAL/CLARIFY/DONE/ERROR handling into one function
// removes the possibility of that class of drift going forward — only the
// genuinely different bits stay as caller-supplied hooks.
//
//   port / tabId   — the turn's dedicated port and the tab it streams for.
//   target         — StreamTarget { getEl, getRenderer, onElementChanged } (see
//                    above): fixed bubble for onSend, drifting for resume.
//   state          — mutable { acc, toolEvents, startedAt } shared with the
//                    caller. startedAt = first-chunk timestamp retained for
//                    resume/PEEK parity; the usage chip no longer derives a
//                    rate from it (only provider-reported numbers are shown).
//   hooks          — the genuinely caller-specific bits, all optional:
//     stopKeepAlive()— clears the caller's SW_PING setInterval.
//     onRetry(m)   — caller-specific RETRY reset, run BEFORE the shared
//                    ⟳ Retrying… line (onSend() wipes the bubble and starts a
//                    fresh renderer; resume needs no reset).
//     afterDone(el)— extra cleanup once DONE has run the shared handling
//                    (onSend has none; resume also calls setStreamingUI(false)).
//     onAborted()  — extra cleanup on ERROR/ABORTED (resume also disconnects
//                    its port; onSend does not).
function wireChatStreamPort({ port, tabId, target, state, hooks = {} }) {
  const {
    stopKeepAlive = () => {},
    onRetry = null,
    afterDone = null,
    onAborted = null,
  } = hooks;
  turnChrome.startWait(target.getEl);
  port.onMessage.addListener(async (m) => {
    if (m.type === 'CHUNK') {
      turnChrome.stopWait();
      if (!state.startedAt) state.startedAt = Date.now(); // mark first-token time
      state.acc += m.delta;
      target.getRenderer()(m.delta, false); // pass delta, not accumulated text
      // Fence sniff: the instant a diagram fence appears in the stream, warm
      // the matching chart vendors so the render at DONE finds them cached.
      // Rolling-window scan (see sniffStreamingChartFence) — only the
      // languages that actually appeared are warmed.
      sniffStreamingChartFence(state, m.delta);

    } else if (m.type === 'TOOL_PROGRESS') {
      turnChrome.stopWait();
      // 背景推送带 msgKey 时走应用内语言字典（fallback 逐字 = 背景中文原文）
      const ptext = m.msgKey ? _t(m.msgKey, m.text) : m.text;
      state.toolEvents.push(ptext);
      turnChrome.showToolProgress(target.getEl(), ptext);

    } else if (m.type === 'TS_STATUS') {
      turnChrome.stopWait();
      // Transient status from the background's auto timestamp-rewrite
      // (video notes whose first reply lacked [mm:ss]). Shown like
      // tool-progress but NOT recorded into toolEvents, so DONE's
      // renderToolHistory won't render it as a tool event; DONE's
      // existing clearTurnChrome removes it.
      turnChrome.showToolProgress(target.getEl(), m.msgKey ? _t(m.msgKey, m.text) : m.text, 'warn');

    } else if (m.type === 'APPROVAL') {
      turnChrome.stopWait();
      turnChrome.showApprovalCard(target.getEl(), m.data, m.reqKey);

    } else if (m.type === 'CLARIFY') {
      turnChrome.stopWait();
      turnChrome.showClarifyCard(target.getEl(), m.data, m.reqKey);

    } else if (m.type === 'RETRY') {
      // Caller-specific reset first (onSend wipes the bubble + rebuilds the
      // renderer), then the shared retry line both call sites show.
      onRetry?.(m);
      turnChrome.showToolProgress(target.getEl(), `⟳ Retrying… (attempt ${m.attempt}/${m.maxAttempts})`, 'warn');

    } else if (m.type === 'DONE') {
      const el = target.getEl();
      const r = target.getRenderer();
      turnChrome.clearTurnChrome(el); // wait indicator + tool-progress line + pending agent cards
      if (state.toolEvents.length > 0) {
        turnChrome.renderToolHistory(el, state.toolEvents);
        state.toolEvents = [];
      }
      const finalText = m.full || state.acc;
      // Belt-and-suspenders sniff: a silent rewrite/continuation can produce
      // a final text whose fences differ from what the deltas streamed.
      const finalLangs = chartVendorLangs(finalText);
      if (finalLangs.size) warmChartVendors(finalLangs);
      hidxAssign(el); // assistant turn stored in background
      el.classList.add('done'); // stream over → content-visibility 恢复生效（CSS 豁免条件）
      // videoSrc 必须在最终渲染前落戳：renderStream isDone 里的 finishBubble→
      // linkifyTimestamps 靠 data-video-src 门控（无盖章不链，2026-09-26）——
      // 倒置 = 视频笔记回复的时间戳静默失效（resume-streaming 回归测试锁这一点）。
      if (m.videoSrc) el.dataset.videoSrc = JSON.stringify(m.videoSrc);
      // isDone replaces the bubble's innerHTML — nested 追问 cards survive via
      // the swapContent transaction inside renderStream (streamRendererOpts):
      // its own finally reinserts them even when the swap/decoration throws.
      // 终态清理 finally 化（2026-11-03 审计，与 detail-thread finalize 的 B6
      // 同形）：此前清理排在 await 终渲之后，finishBubble 装饰链/onDone 钩子
      // 一抛错就跳过全部清理——activeController 泄漏、端口不断、followups 永不
      // drain。渲染/装饰失败只记日志，收尾无条件执行。
      try {
        await r(finalText, true);
        // finishBubble（decorate/linkify/thinkCopy/richRender）已在 renderStream
        // 的 isDone 路径里跑完（C3）；provider 铭牌等站点差异在渲染后补。
        if (m.providerLabel) addProviderChip(el, m.providerLabel);
        if (m.providerKey) lastReplyKey = m.providerKey;
        // Provider-reported token/cache numbers; the decode rate is derived only
        // for turn-scoped usage over the first-token → DONE window (session-
        // scoped channels get no rate — see lib/usage.js).
        if (m.usage) {
          const durationMs = state.startedAt ? Math.max(0, Date.now() - state.startedAt) : 0;
          turnChrome.showTokenUsage(el, m.usage, m.usageScope, durationMs);
          state.startedAt = 0;
        }
        // 输出被模型长度上限截断（finish_reason=length）——明示，别让用户以为是
        // browsa 吞了内容（真实用户反馈 2026-08-24：回复分几截，只能喊“继续”）。
        if (m.outputTruncated) {
          // 背景端已自动续写一次；走到这里说明续写后仍被上限截断。
          showToast(_t('outputTruncatedToast', '回复仍被模型输出上限截断，可点「继续生成」或回复「继续」'), 'info');
          appendMsgAction(el, _t('continueGenerate', '→ 继续生成'), () => { inputEl.value = '继续'; onSend(); });
        }
        if (m.choiceRequest) renderChoiceRequest(el, m.choiceRequest);
        // Detect max-turns: agent hit the tool-call ceiling and is asking
        // the user to continue. Show a one-click Continue button.
        if (/reached.*max.*turns|maximum.*turns|max_turns|已达上限|工具调用.*上限|继续.*完成/i.test(finalText)) {
          appendMsgAction(el, _t('continueMaxTurns', '→ 继续'), () => { inputEl.value = '继续'; onSend(); });
        }
      } catch (e) {
        console.error('[chat] DONE finalize failed', e);
        el.classList.add('done');
      } finally {
        // innerHTML was replaced — rebuild any 追问 quote highlight in this bubble
        // (cards themselves are reinserted by the swapContent transaction).
        refreshDetailHighlights(el);
        stopKeepAlive();
        try { port.postMessage({ type: 'STREAM_GOODBYE' }); } catch (_) {}
        try { port.disconnect(); } catch (_) {}
        // port.disconnect() does NOT fire this side's own onDisconnect listener
        // (only the other end's), so activeController must be cleared here —
        // otherwise it stays set until the async round trip settles, and a
        // Send click in that window is misrouted to cancelStream() instead.
        activeController = null;
        // epoch 前置接线（第五批 sw-3 的 SW 门）：DONE 若带回合 epoch 就随
        // RELEASE 附上；当前 SW 忽略未知字段，无行为变化。
        sendMessage({ type: 'STREAM_RELEASE', tabId, ...(m.epoch != null ? { epoch: m.epoch } : {}),
          ...(m.turnId ? { turnId: m.turnId } : {}) }).catch(() => {});
        reconcileHistoryIdx(typeof m.historyLen === 'number' ? m.historyLen : undefined); // no-drift fast path skips the full-history read (批C)
        maybeDrainFollowups();
        // caller 钩子最末且单独包住：钩子抛错不得再吃掉任何清理。
        try { afterDone?.(el); } catch (e) { console.error('[chat] afterDone hook failed', e); }
      }

    } else if (m.type === 'ERROR') {
      // ABORTED: clean cancel. Other ERROR chunks (2026-10-13) come from the
      // SW-death path only — a real error on a turn whose panel was already
      // closed: the background tombstones it (the response channel is dead)
      // and a resume replays it here. Show why the stream died — the bubble
      // keeps the partial text, the wait indicator stops.
      turnChrome.stopWait();
      stopKeepAlive();
      const el = target.getEl();
      el.classList.add('done'); // 流结束（错误/中止）→ content-visibility 恢复生效
      // 与 DONE 同形的 finally 化（2026-11-03 审计）：终渲抛错不得跳过清理。
      // 嵌套追问卡由 isDone 内的 swapContent 事务保活（同 DONE）。
      try {
        if (m.code === 'ABORTED') {
          const r = target.getRenderer();
          await r(state.acc ? state.acc + '\n\n_(cancelled)_' : '_(cancelled)_', true);
          // 后台发起的中止（空闲超时/网络断——端口仍连着才走到这里）已把部分
          // 文本作为 interrupted 条目收尸入库：这个气泡就是那条条目的可见化身，
          // 盖 hidx 保持镜像同步（用户主动 Esc 走 cancelStream 本地盖章，收不
          // 到这条 ERROR）。与 cancelStream 的收尸记账同一不变量。
          if (m.salvaged) hidxAssign(el);
        } else {
          // SW-death tombstone replay：先定稿部分文本气泡——isDone 重渲会 destroy
          // renderer（移除 live-think「思考中…」块）并跑 finishBubble 装饰/图片尺寸
          // 重放，再追加错误提示。2026-11-03 审计前此分支只 appendError，renderer 不
          // destroy→live-think 永久挂在死气泡上方直到下次 renderHistory（与 ABORTED
          // 分支同一收尾不变量）。
          const r = target.getRenderer();
          await r(state.acc || '', true);
          appendError(tSub('streamDied', '⚠️ 回复流中断：$1', m.error || '未知错误'));
        }
      } catch (e) {
        console.error('[chat] ERROR finalize failed', e);
      } finally {
        // 卡已由 swapContent 事务放回气泡；这里重建引文高亮。
        refreshDetailHighlights(el);
        // The background never disconnects the port after pushing ERROR —
        // without this cleanup activeController leaks, and every later send
        // gets silently routed into the followups queue (which never drains
        // because DONE can never run again). Port self-disconnect() does NOT
        // fire our own onDisconnect, so do the full cleanup here.
        activeController = null;
        setStreamingUI(false);
        try { port.disconnect(); } catch (_) {}
        // caller 钩子最末且单独包住：钩子抛错不得再吃掉任何清理。
        try { onAborted?.(); } catch (e2) { console.error('[chat] onAborted hook failed', e2); }
      }
    }
  });
}

let preparingSend = false;
const seenRecoveryNotices = new Map();

async function onSend() {
  if (preparingSend) return;
  if (!currentTabId) {
    appendError(_t('noActiveTab', 'No active tab.'));
    return;
  }
  const rawText = inputEl.value.trim();

  if (!rawText) {
    // 纯图发送合法（2026-09-24 真机 bug：空文本门把「只发图」挡死）。
    // followup 队列只承载文字（图无法随队列重发）——流式期间的纯图不排队不动。
    if (!images.length) return;
    if (activeController && !activeController.cancelled) return;
  }

  // Chart vendors are no longer pre-warmed on every send (2026-09-23): the
  // CHUNK handler below warms them the moment a diagram fence actually
  // streams by, so users whose replies never contain diagrams never pay the
  // ~7MB parse at all, and users whose replies do still get the vendor
  // loaded well before DONE (the stream has the rest of the turn to run).

  // Slash commands: expand `/summarize` etc. into full prompts. The original
  // slash text is shown in the user bubble; the expanded prompt is what the
  // LLM receives. Unknown commands pass through as-is.
  // /prompt is handled locally — show effective system prompt modal
  if (rawText.trim() === '/prompt') {
    inputEl.value = '';
    showEffectivePrompt();
    return;
  }

  // Mid-stream send (Enter/quick chip while a reply is still streaming):
  // starting a second parallel CHAT would put two ports on the same tabId —
  // the two replies fight over one chunk feed and corrupt history indices.
  // Queue it instead; the dock above the composer drains automatically when
  // this turn finishes (maybeDrainFollowups in the DONE branch).
  if (activeController && !activeController.cancelled) {
    // 入队失败 = 队列满：提示并保留输入。此前返回值被忽略，第 6 条起被静默
    // 清空丢弃（无 toast、无 chip、不进 ↑ 召回）。
    if (!enqueueFollowup(rawText)) {
      showToast(_t('followupQueueFull', '排队已满（最多 5 条），先等当前回复完成'), 'warn');
      return;
    }
    resetHistoryNav(inputEl); // 同 onSend：先复位召回态再清空
    inputEl.value = '';
    clearPersistedDraft();
    return;
  }

  const slashExpanded = expandSlash(rawText);
  const text = slashExpanded || rawText;

  // Resolve durable recovery before stamping a new bubble: a recovered entry
  // inserted behind the panel's history mirror otherwise shifts every hidx.
  const sendTabId = currentTabId;
  const wasInputDisabled = inputEl.disabled;
  const wasSendDisabled = sendBtn.disabled;
  let expectedHistoryState;
  preparingSend = true;
  inputEl.disabled = true;
  sendBtn.disabled = true;
  try {
    const before = { activeSessionId: (await storage.get('activeSessionId')) || '',
      historyGeneration: await storage.ensureHistoryGeneration() };
    const ready = await sendMessage({ type: 'PREPARE_CHAT', tabId: sendTabId });
    if (!ready?.ok) { appendError(ready?.error || 'Unable to recover the previous reply. Please try again.'); return; }
    const after = { activeSessionId: (await storage.get('activeSessionId')) || '',
      historyGeneration: (await storage.get('historyGeneration')) || '' };
    if (currentTabId !== sendTabId || before.activeSessionId !== after.activeSessionId || before.historyGeneration !== after.historyGeneration) return;
    const notice = ready.data?.recoveryNotice;
    const history = await storage.getHistory();
    const hasStreamBubble = !!activeController && !activeController.cancelled;
    const historyDrifted = !hasStreamBubble && hidxCurrent() !== history.length;
    if ((notice && seenRecoveryNotices.get(sendTabId) !== notice) || historyDrifted) {
      await renderHistory();
      if (notice) seenRecoveryNotices.set(sendTabId, notice);
    }
    if (typeof sendTabId === 'number') {
      try {
        const live = await chrome.tabs.get(sendTabId);
        if (live) {
          pagemetaEl.textContent = live.title || live.url || '';
          pagemetaEl.href = live.url || '#';
          pagemetaEl.title = live.url || '';
        }
      } catch (_) { /* tab gone or permission denied */ }
    }
    const current = { activeSessionId: (await storage.get('activeSessionId')) || '',
      historyGeneration: (await storage.get('historyGeneration')) || '' };
    if (currentTabId !== sendTabId || before.activeSessionId !== current.activeSessionId || before.historyGeneration !== current.historyGeneration) return;
    expectedHistoryState = { activeSessionId: current.activeSessionId, historyGeneration: current.historyGeneration, historyLen: history.length };
  } finally {
    preparingSend = false;
    inputEl.disabled = wasInputDisabled;
    sendBtn.disabled = wasSendDisabled;
  }

  // User bubble — show the original slash command, not the expanded prompt
  if (rawText) pushInputHistory(rawText); // ↑ recall list（纯图轮不进召回）
  const pendingImageUrls = images.length > 0 ? images.map(i => i.dataUrl) : null;
  const userBubble = appendUser(rawText || (pendingImageUrls ? '(image)' : '(page only)'), pendingImageUrls);
  hidxAssign(userBubble); // user turn stored in background CHAT handler
  // 复位 ↑ 召回态——不复位的话 _navIdx 保持武装，发送后敲的第一个字会被旧
  // 草稿顶掉。resetHistoryNav 会把召回前的草稿写回 value，所以必须先复位、
  // 再清空。
  resetHistoryNav(inputEl);
  inputEl.value = '';
  clearPersistedDraft();
  setStreamingUI(true);

  // Placeholder assistant bubble
  const assistantEl = appendAssistant('');
  // toolEvents accumulate TOOL_PROGRESS events for post-stream history panel.
  // (startedAt is kept for resume/PEEK parity — the chip shows provider data
  // only, no derived rate.)
  const state = { acc: '', toolEvents: [], startedAt: 0 };
  _chartFenceScanPos = 0; // fresh rolling fence scan for this turn
  let renderStream = makeStreamRenderer(assistantEl, streamRendererOpts);
  // StreamTarget: one FIXED bubble for this turn — the renderer is swapped
  // only through the RETRY hook below (which reassigns renderStream).
  const target = createFixedStreamTarget(assistantEl, () => renderStream);

  // Open streaming port FIRST so the background can push CHUNKs as they
  // arrive. We pass the port's name to the background via msg.port; the
  // background matches it to the connected port and pushes deltas back.
  // turnTabId 钉住这一轮归属的 tab：HELLO/CHAT/activeController 必须用同一个
  // 值（onSend 的 await 链中途 currentTabId 可能随 onActivated 变掉，混用会
  // 让 cancel/REASSIGN 打错 streamState 键——2026-09-30 批A）。
  const turnTabId = currentTabId;
  const turnId = crypto.randomUUID();
  const port = chrome.runtime.connect({ name: 'browsa-chat' });
  activeController = { port, cancelled: false, el: assistantEl, renderStream, tabId: turnTabId, state, turnId };

  // Keep the SW alive during streaming by pinging it every 20s.
  // Chrome's MV3 SW can be killed for idleness when the SSE stream goes
  // silent (e.g. while an agent is executing a tool call server-side),
  // which aborts the in-flight fetch and shows _(cancelled)_.
  const _swPingInterval = startSwPingKeepAlive(port);

  // Hand the tabId to the background so it knows which port serves which tab.
  // The background stores the port in a Map keyed by tabId; when the CHAT
  // handler emits a delta, it looks up the port via this tabId.
  // We wait for an ACK before sending the CHAT message, to avoid a race
  // where the first chunk fires before the background has registered us.
  let chunkListenerAttached = false;
  await waitForStreamHelloAck(port, turnTabId, { onAck: attachChunkListener });
  // 超时兜底（2026-11-03 审计）：ACK 迟于 500ms（SW 冷启动完全可能）时 onAck
  // 不触发，旧实现此后永不挂监听→CHAT 照发但 CHUNK/DONE 无人接，整轮回复在 UI
  // 消失。这里无条件补挂；幂等守卫保证 ACK 正常到达（onAck 已挂）时不重复接线，
  // 与 detail-thread「await 后无条件挂监听」的正确形状对齐。
  attachChunkListener();

  function attachChunkListener() {
    if (chunkListenerAttached) return;
    chunkListenerAttached = true;
    wireChatStreamPort({
      port,
      tabId: turnTabId,
      target,
      state,
      hooks: {
        stopKeepAlive: () => clearInterval(_swPingInterval),
        onRetry: (m) => {
          // Background is retrying. Reset accumulator and renderer so the bubble
          // shows only the new attempt's content, not stale content from the failed one.
          state.acc = '';
          state.toolEvents = [];
          // Remove any stale live-think block from the previous attempt.
          // thinkEl is inserted BEFORE assistantEl (as a sibling), so innerHTML='' won't catch it.
          const prevSib = assistantEl.previousElementSibling;
          if (prevSib?.classList.contains('live-think')) prevSib.remove();
          // innerHTML='' also destroys any 追问 card nested in this bubble —
          // the transaction puts it back (anchored by its saved text; the next
          // DONE re-captures it anyway). refresh 刻意跳过：旧文本已不存在，
          // DONE 会重建高亮。
          swapBubbleContent(assistantEl, () => { assistantEl.innerHTML = ''; }, { refresh: false });
          renderStream.destroy?.(); // stop the abandoned attempt's paced reveal
          renderStream = makeStreamRenderer(assistantEl, streamRendererOpts);
          if (activeController) activeController.renderStream = renderStream;
          // (the shared "⟳ Retrying…" line is rendered by wireChatStreamPort
          // right after this hook returns)
        },
      },
    });
  }
  port.onDisconnect.addListener(() => {
    clearInterval(_swPingInterval);
    setStreamingUI(false);
    activeController = null;
    // No chunks received AND bubble still shows the placeholder: background
    // reported an error before any delta was emitted — show a clear hint.
    showNoChunkHint(assistantEl, state);
  });

  try {
    const imageDataUrls = images.length > 0 ? images.map(i => i.dataUrl) : null;
    // Clear thumbnails immediately — the LLM may take seconds to respond
    images.length = 0;
    refreshImageStrip();

    // 切换卡还没选就直接发送 = 「不带上下文继续」（今天的默认行为），卡撤销
    document.querySelectorAll('.provider-switch-card').forEach((c) => c.remove());
    const backfill = pendingAgentBackfill;
    pendingAgentBackfill = false; // 一次性：无论本轮是否 agent，意图已消费
    // sessionId 钉住这一轮属于哪个会话：中途切会话时回复写回它（转后台），
    // 而不是落进用户切过去的对话（见 chat-handler 的 persistTurnEntry）。
    const sessionForTurn = (await storage.getActiveSessionId()) || undefined;
    const res = await sendMessage({
      type: 'CHAT',
      tabId: turnTabId,
      turnId,
      userText: text,
      stream: true,
      portName: 'browsa-chat',
      images: imageDataUrls,
      backfill,
      sessionId: sessionForTurn,
      expectedHistoryState
    });
    if (!res.ok) {
      if (res.code === 'HistoryChangedError') {
        clearInterval(_swPingInterval);
        activeController = null;
        try { port.disconnect(); } catch (_) {}
        setStreamingUI(false);
        await renderHistory();
        if (rawText) inputEl.value = inputEl.value ? `${rawText}\n\n${inputEl.value}` : rawText;
        if (imageDataUrls?.length) { images.push(...imageDataUrls.map(dataUrl => ({ dataUrl }))); refreshImageStrip(); }
        pendingAgentBackfill = backfill;
        appendError(res.error || 'Conversation changed; please send again.');
        return;
      }
      // Real error (re-thrown by background, port receives nothing).
      // Clean up NOW: the port will never receive DONE/ERROR, so without
      // this activeController leaks and the retry button below would
      // route into the followups queue instead of re-sending.
      clearInterval(_swPingInterval);
      activeController = null;
      try { port.disconnect(); } catch (_) {}
      // The turn is terminal — release the background's streamState too, or
      // it lingers as a zombie: a panel reopened inside the GC window would
      // PEEK inFlight, resume, and spin forever on a stream that already
      // errored (same loss family as the closed-panel case).
      sendMessage({ type: 'STREAM_RELEASE', tabId: turnTabId }).catch(() => {});
      // Preserve any partial streaming content; append the error inline.
      // 气泡替换事务保活嵌套追问卡并重建引文高亮（textContent 分支同样换 DOM）。
      const errMsg = res.error || 'Unknown error';
      await swapBubbleContent(assistantEl, async () => {
        if (state.acc) {
          await renderStream(state.acc + `\n\n---\n❌ **${errMsg}**`, true);
        } else {
          assistantEl.textContent = `❌ ${errMsg}`;
        }
      });
      // 错误重试走 regenerateReply（原位截断重放）：chat-handler 在派发 LLM 前已把
      // 用户轮（含图）入库，截断重放图才不丢、已入库的轮次也不会在上下文里存两遍；
      // CHAT 没入库的极端情况由 regenerateReply 的气泡 DOM 兜底接住。
      appendMsgAction(assistantEl, _t('retryAction', '重试'), () => regenerateReply(userBubble), ICONS.retry);
      if (res.hint) appendSystem(res.hint);
      // Resync counter — user turn may or may not have been stored.
      reconcileHistoryIdx();
    }
  } catch (e) {
    // sendMessage itself threw (SW restart, no receiver, etc.).
    // The CHAT handler never ran, so the user turn was likely NOT stored.
    clearInterval(_swPingInterval);
    activeController = null;
    try { port.disconnect(); } catch (_) {}
    await swapBubbleContent(assistantEl, async () => {
      if (state.acc) {
        await renderStream(state.acc + `\n\n---\n❌ **${e.message}**`, true);
      } else {
        assistantEl.textContent = `❌ ${e.message}`;
      }
    });
    // 错误重试走 regenerateReply（原位截断重放）：chat-handler 在派发 LLM 前已把
    // 用户轮（含图）入库，截断重放图才不丢、已入库的轮次也不会在上下文里存两遍；
    // CHAT 没入库的极端情况由 regenerateReply 的气泡 DOM 兜底接住。
    appendMsgAction(assistantEl, _t('retryAction', '重试'), () => regenerateReply(userBubble), ICONS.retry);
    reconcileHistoryIdx();
  } finally {
    setStreamingUI(false);
  }
}

// Re-attach a streaming port for a tab whose LLM reply is still in
// flight on the background. Called on:
//   - init() after history is rendered (catches the case where the
//     user just opened the side panel during a stream)
//   - chrome.tabs.onActivated when the user switches back to a tab
//     that had an active stream when the panel was torn down.
//
// The background's STREAM_HELLO handler will drain any accumulated
// reply text into our new port as one synthetic CHUNK, so we rehydrate
// the assistant bubble from the same starting state the old panel had,
// then continue receiving live deltas through the same listener.
// Without this, the panel would only ever see storage (which doesn't
// update until the reply is DONE) and would sit on an empty bubble
// for the entire duration of a slow reply.
async function resumeInFlightStream(tabId) {
  if (tabId == null) return;
  // If this panel session is already the owner of an in-flight stream,
  // don't open a second port. This can happen if onActivated fires
  // before the panel's own onSend's port fully wired up.
  if (activeController && activeController.tabId === tabId && !activeController.cancelled) {
    return;
  }
  // Ask the background: is there a stream for this tab, and if so,
  // what do you have so far? The bridge envelopes every reply as
  // { ok, data } — the payload fields live under .data.
  // sessionId 让服务端在「这个会话正是该流的来源」时把它从后台召回（bg 解除）；
  // 不匹配则仍是别的会话在后台跑的流——绝不能渲染进当前视图（peek.bg 挡下）。
  const peekRes = await sendMessage({ type: 'STREAM_PEEK', tabId, sessionId: (await storage.getActiveSessionId()) || undefined });
  const peek = peekRes?.data || {};
  if (!peek.inFlight || peek.bg) {
    // No stream running. The "switch tab and come back" path lands
    // here for the common case where the stream finished while the
    // user was away — storage already has the reply, renderHistory
    // (called by onActivated / init) has shown it. Nothing to do.
    // `recovered` (SW-death salvage, 2026-10-13): the peek just swept a
    // durable record of a turn whose SW died mid-stream — the interrupted
    // partial landed in history AFTER this panel's init renderHistory read
    // storage, so re-render once to show it. A second full render is cheap
    // next to losing the partial again.
    // `justFinished` (2026-10-14 field report: streaming close→reopen showed
    // nothing): the turn COMPLETED inside the reopen window — DONE persisted
    // after init's renderHistory read storage, PEEK answered after
    // clearStreamState — same invisible-reply shape, same one re-render fix.
    if (peek.recovered || peek.justFinished) {
      await renderHistory();
      requestAnimationFrame(() => scrollToBottom());
    }
    return;
  }
  // Seed the usage chip's timer from the real stream origin so tokens/sec
  // reflects total stream duration, not just the post-resume portion.
  const startedAt = peek.startedAt || Date.now();
  // A resumed stream is a LIVE turn again: restore the streaming composer /
  // status-dot / aria state. This path used to leave the panel in idle UI —
  // the send button said "send" while clicking it actually cancelled, and
  // #messages kept aria-live=polite so every streamed frame was announced.
  setStreamingUI(true);
  // From here, the background is still streaming. The DOM is whatever
  // the previous panel session left behind (or just renderHistory()
  // output if the panel was opened fresh). We need to:
  //   1. Open a new browsa-chat port
  //   2. STREAM_PEEK gave us the accumulated text already — pre-render
  //      it into an assistant bubble so the user sees something
  //      immediately (not just "▍" for seconds).
  //   3. HELLO the background so it knows our port is the new owner
  //   4. Wire the chunk listener for any deltas that arrive from now on
  //   5. Re-resolve the assistant bubble on every chunk because the
  //      DOM node identity can change (innerHTML restore in
  //      onActivated replaces the whole subtree).
  const port = chrome.runtime.connect({ name: 'browsa-chat' });
  // Same SW keep-alive as the onSend path — resumed streams face identical risk.
  const _swPingInterval = startSwPingKeepAlive(port);
  const state = { acc: peek.acc || '', toolEvents: [], startedAt };
  _chartFenceScanPos = 0; // resumed stream: seeded acc is re-scanned from 0
  function getOrCreateAssistantBubble() {
    // Reuse the tail assistant bubble only when it is the very last `.msg`.
    // Deliberately NOT `.msg.assistant:last-of-type` — that pseudo-class
    // requires the element to be the last DIV among its siblings BY TAG NAME,
    // and trailing non-`.msg` siblings (renderChoiceRequest's .choice-request
    // wrap, appendMsgAction's .msg-actions row) silently un-qualify it.
    //
    // The reuse-or-append decision matters: the assistant turn is persisted
    // only at DONE (chat-handler), so on a FRESH panel open mid-stream
    // renderHistory() renders storage as […, assistant(prev), user(cur)]. The
    // last `.msg.assistant` is then the PREVIOUS reply — reusing it streams
    // this reply into the old bubble and wipes the previous answer. Only when
    // the tail is itself an assistant (a leftover in-flight bubble, or a
    // genuine resume) is reuse correct; a tail user/system bubble means a new
    // assistant bubble is required.
    const msgs = messagesEl.querySelectorAll('.msg');
    const tail = msgs.length ? msgs[msgs.length - 1] : null;
    const el = (tail && tail.classList.contains('assistant')) ? tail : appendAssistant('');
    return el;
  }
  function resolveAssistantEl() {
    // The DOM node identity may have changed (innerHTML restore
    // replaces the whole subtree). Re-resolve on every access.
    let el = [...messagesEl.querySelectorAll('.msg.assistant')].pop();
    if (!el) el = appendAssistant('');
    return el;
  }
  // StreamTarget: DRIFTING — re-resolves the bubble on every access and
  // rebuilds the renderer on identity change (see createDriftingStreamTarget).
  // The INITIAL bubble goes through getOrCreateAssistantBubble's tail guard
  // (never adopt the previous reply's bubble); later drift re-resolves by
  // node identity the way this path always has.
  const target = createDriftingStreamTarget({
    initialEl: getOrCreateAssistantBubble(),
    resolveEl: resolveAssistantEl,
    makeRenderer: (el) => makeStreamRenderer(el, streamRendererOpts),
    onElementChanged: (el, renderer) => {
      // Re-point the controller's bookkeeping at the swapped bubble/renderer.
      if (activeController) { activeController.el = el; activeController.renderStream = renderer; }
    },
  });
  // Pre-render the accumulated text from the PEEK. This is the only
  // place this initial text is rendered — the background's STREAM_HELLO
  // does NOT push a drain chunk (see background.js for why). Subsequent
  // CHUNKs are pure new deltas; state.acc += m.delta inside
  // wireChatStreamPort is correct because we seed state.acc from
  // peek.acc, not ''. The seed is flushed past the reveal-pacer: this text
  // already exists (pacing it would fake-type up to ~30s of a long reply);
  // only the live deltas that follow should be paced.
  if (state.acc) {
    const seedRenderer = target.getRenderer();
    seedRenderer(state.acc, false);
    seedRenderer.flush?.();
  }
  if (peek.providerLabel) addProviderChip(target.getEl(), peek.providerLabel);
  refreshDetailHighlights(target.getEl());
  // HELLO the background so it knows this port owns the stream now.
  // Wait for ACK so any in-flight delta that's about to fire from the
  // LLM (after the PEEK/HELLO race window) goes to a port that's
  // already wired with a listener. resume:true lets the background replay
  // a terminal tombstone when the turn finished INSIDE the PEEK→HELLO
  // window (its DONE went to the old/absent port) — without the replay the
  // panel would spin forever on a stream that no longer exists.
  await waitForStreamHelloAck(port, tabId, { resume: true });
  // The DONE/ERROR/CHUNK/TOOL_PROGRESS/APPROVAL/CLARIFY handling itself is
  // shared with onSend() via wireChatStreamPort — see its doc comment. Only
  // the genuinely different bits live in the hooks: afterDone also calls
  // setStreamingUI(false) (onSend()'s own port.onDisconnect already does that;
  // this path's onDisconnect fires on user-Esc/cleanup, not on a normal DONE),
  // and onAborted additionally disconnects the port (onSend()'s ABORTED branch
  // relies on the background having already disconnected first). No onRetry
  // reset is needed here — wireChatStreamPort's shared ⟳ line covers it.
  wireChatStreamPort({
    port,
    tabId,
    target,
    state,
    hooks: {
      stopKeepAlive: () => clearInterval(_swPingInterval),
      afterDone: () => {
        setStreamingUI(false);
      },
      onAborted: () => {
        try { port.disconnect(); } catch (_) {}
      },
    },
  });
  // 补挂仍未决的审批/澄清卡（并发审批堆叠，2026-10-15）：面板重开时流可能
  // 正停在等审批——没有卡用户就无法应答，只能干等到 idle-stop。已答条目已在
  // RESPOND 成功时从后台删除，不会重复补挂；若回合在补挂后立刻 DONE，
  // clearTurnChrome 照常清场。
  for (const c of peek.pendingAgentCards?.approvals || []) {
    turnChrome.showApprovalCard(target.getEl(), c.data, c.reqKey);
  }
  for (const c of peek.pendingAgentCards?.clarifies || []) {
    turnChrome.showClarifyCard(target.getEl(), c.data, c.reqKey);
  }
  port.onDisconnect.addListener(() => {
    clearInterval(_swPingInterval);
    setStreamingUI(false);
    activeController = null;
    // Same no-chunks hint as onSend's onDisconnect handler.
    showNoChunkHint([...messagesEl.querySelectorAll('.msg.assistant')].pop(), state);
  });
  // Track this stream on the activeController slot so Esc-to-cancel
  // and the early-return guard above work. cancelled is false (this
  // is a resume, not a user-initiated stream). If the user hits Esc
  // during a resumed stream, cancelStream() disconnects the port and
  // sends STREAM_RELEASE; the background keeps streaming but no chunks
  // reach us, and PEEK stops returning in-flight. Reasonable trade-off
  // for v0.20.4; v0.20.5 will plumb an AbortController through.
  activeController = { port, cancelled: false, tabId, resumed: true, el: target.getEl(), renderStream: target.getRenderer(), state,
    ...(typeof peek.turnId === 'string' && peek.turnId ? { turnId: peek.turnId } : {}) };
}

/**
 * Show a full-panel crop UI over the sidepanel.
 * The user can drag to select a rectangular region or use the full image.
 * onConfirm(dataUrl) is called with the final (possibly cropped) JPEG data URL.
 */
function showScreenshotCropUI({ imageDataUrl, metaUrl, metaTitle }, onConfirm) {
  // <dialog>（top-layer）：Esc（cancel 事件）此前不关闭裁剪界面，现免费获得。
  // jsdom 无 showModal → open 属性兜底。
  const modal = document.createElement('dialog');
  modal.className = 'crop-modal';

  modal.innerHTML = `
    <div class="crop-header">
      <span class="crop-hint">${escM(_t('cropHint', '拖动选择截图区域'))}</span>
      <div class="crop-actions">
        <button class="crop-cancel">${escM(_t('cropCancel', '取消'))}</button>
        <button class="crop-use-full">${escM(_t('cropUseFull', '使用完整截图'))}</button>
        <button class="crop-confirm" disabled>${escM(_t('cropConfirm', '裁剪并使用'))}</button>
      </div>
    </div>
    <div class="crop-body">
      <canvas class="crop-canvas"></canvas>
    </div>
  `;
  document.body.appendChild(modal);
  if (typeof modal.showModal === 'function') modal.showModal();
  else modal.setAttribute('open', '');

  const canvas   = modal.querySelector('.crop-canvas');
  const body     = modal.querySelector('.crop-body');
  const confirmBtn = modal.querySelector('.crop-confirm');
  const fullBtn  = modal.querySelector('.crop-use-full');
  const cancelBtn = modal.querySelector('.crop-cancel');

  // Escape hatches wired BEFORE the image loads — cancel, the native dialog
  // 'close' event, and onerror below. These used to live inside img.onload, so
  // a failed/slow image load left a modal with no operable button at all.
  function closeCrop() {
    try { modal.close?.(); } catch (_) {} // close 事件统一收尾；remove 兜底 jsdom
    modal.remove();
  }
  modal.addEventListener('close', () => modal.remove());
  cancelBtn.addEventListener('click', closeCrop);

  const img = new Image();
  img.onerror = () => {
    closeCrop();
    showToast(_t('screenshotFailed', '截图加载失败，请重试'), 'error');
  };
  img.onload = () => {
    // Scale image to fit the crop body area
    const maxW = body.clientWidth  || 380;
    const maxH = body.clientHeight || 480;
    const scale = Math.min(maxW / img.naturalWidth, maxH / img.naturalHeight, 1);
    canvas.width  = Math.round(img.naturalWidth  * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    const ctx2d = canvas.getContext('2d');

    function redraw(sel) {
      ctx2d.drawImage(img, 0, 0, canvas.width, canvas.height);
      if (!sel || sel.w < 2 || sel.h < 2) return;
      // dim outside selection
      ctx2d.fillStyle = 'rgba(0,0,0,0.5)';
      ctx2d.fillRect(0, 0, canvas.width, canvas.height);
      // clear selection hole + redraw image inside
      ctx2d.clearRect(sel.x, sel.y, sel.w, sel.h);
      ctx2d.drawImage(img,
        sel.x / scale, sel.y / scale, sel.w / scale, sel.h / scale,
        sel.x, sel.y, sel.w, sel.h);
      // selection border
      ctx2d.strokeStyle = 'rgba(255,255,255,0.9)';
      ctx2d.lineWidth = 1.5;
      ctx2d.strokeRect(sel.x + 0.75, sel.y + 0.75, sel.w - 1.5, sel.h - 1.5);
      // corner handles
      const hs = 6;
      ctx2d.fillStyle = '#fff';
      [[sel.x, sel.y], [sel.x + sel.w, sel.y],
       [sel.x, sel.y + sel.h], [sel.x + sel.w, sel.y + sel.h]].forEach(([hx, hy]) => {
        ctx2d.fillRect(hx - hs / 2, hy - hs / 2, hs, hs);
      });
    }
    redraw(null);

    let startX = 0, startY = 0, dragging = false, selection = null;

    canvas.addEventListener('mousedown', (e) => {
      const r = canvas.getBoundingClientRect();
      startX = e.clientX - r.left;
      startY = e.clientY - r.top;
      dragging = true;
      selection = null;
      confirmBtn.disabled = true;
    });
    canvas.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const r = canvas.getBoundingClientRect();
      const cx = Math.max(0, Math.min(canvas.width,  e.clientX - r.left));
      const cy = Math.max(0, Math.min(canvas.height, e.clientY - r.top));
      selection = {
        x: Math.round(Math.min(startX, cx)),
        y: Math.round(Math.min(startY, cy)),
        w: Math.round(Math.abs(cx - startX)),
        h: Math.round(Math.abs(cy - startY)),
      };
      redraw(selection);
    });
    canvas.addEventListener('mouseup', () => {
      dragging = false;
      if (selection && selection.w > 5 && selection.h > 5) {
        confirmBtn.disabled = false;
      } else {
        selection = null;
        redraw(null);
      }
    });

    // Keyboard region selection — the drag path above is mouse-only, so a
    // keyboard user could not pick a crop region at all. Arrow keys move the
    // selection, Shift+arrows resize it, Enter confirms, Escape cancels (the
    // native dialog's cancel event already handles Escape).
    canvas.setAttribute('tabindex', '0');
    canvas.setAttribute('role', 'application');
    canvas.setAttribute('aria-label', _t('cropCanvasLabel', '拖拽或用方向键选择截图区域'));
    const NUDGE = 6;
    const ensureSelection = () => {
      if (selection) return;
      const w = Math.round(canvas.width * 0.6), h = Math.round(canvas.height * 0.6);
      selection = { x: Math.round((canvas.width - w) / 2), y: Math.round((canvas.height - h) / 2), w, h };
    };
    const commitSelection = () => {
      selection.w = Math.max(4, Math.min(selection.w, canvas.width));
      selection.h = Math.max(4, Math.min(selection.h, canvas.height));
      selection.x = Math.max(0, Math.min(selection.x, canvas.width - selection.w));
      selection.y = Math.max(0, Math.min(selection.y, canvas.height - selection.h));
      redraw(selection);
      confirmBtn.disabled = !(selection.w > 5 && selection.h > 5);
    };
    canvas.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { if (!confirmBtn.disabled) confirmBtn.click(); return; }
      const dx = e.key === 'ArrowLeft' ? -NUDGE : e.key === 'ArrowRight' ? NUDGE : 0;
      const dy = e.key === 'ArrowUp' ? -NUDGE : e.key === 'ArrowDown' ? NUDGE : 0;
      if (!dx && !dy) return;
      e.preventDefault();
      ensureSelection();
      if (e.shiftKey) { selection.w += dx; selection.h += dy; } else { selection.x += dx; selection.y += dy; }
      commitSelection();
    });
    canvas.addEventListener('focus', () => { if (!selection) { ensureSelection(); commitSelection(); } });

    // Downscale a JPEG data URL to at most maxWidth px wide (proportional).
    // Retina / 4K screenshots can be 2560-3840px wide — most vision models
    // perform equally well at 1400px and the token cost drops significantly.
    // Returns a Promise<string> resolving to the (possibly smaller) data URL.
    function resizeScreenshot(dataUrl, maxWidth = 1400, quality = 0.85) {
      return new Promise((resolve) => {
        const src = new Image();
        src.onload = () => {
          if (src.naturalWidth <= maxWidth) { resolve(dataUrl); return; }
          const ratio = maxWidth / src.naturalWidth;
          const rc = document.createElement('canvas');
          rc.width  = maxWidth;
          rc.height = Math.round(src.naturalHeight * ratio);
          rc.getContext('2d').drawImage(src, 0, 0, rc.width, rc.height);
          resolve(rc.toDataURL('image/jpeg', quality));
        };
        src.onerror = () => resolve(dataUrl); // fall back to original on any error
        src.src = dataUrl;
      });
    }

    fullBtn.addEventListener('click', async () => {
      closeCrop();
      onConfirm(await resizeScreenshot(imageDataUrl));
    });

    confirmBtn.addEventListener('click', async () => {
      if (!selection || selection.w < 2 || selection.h < 2) return;
      // Crop at original resolution
      const oc = document.createElement('canvas');
      oc.width  = Math.round(selection.w / scale);
      oc.height = Math.round(selection.h / scale);
      oc.getContext('2d').drawImage(img,
        selection.x / scale, selection.y / scale,
        oc.width, oc.height,
        0, 0, oc.width, oc.height);
      closeCrop();
      onConfirm(await resizeScreenshot(oc.toDataURL('image/jpeg', 0.85)));
    });
  };
  img.src = imageDataUrl;
}

function appendUser(text, imageDataUrls) {
  const el = document.createElement('div');
  el.className = 'msg user';
  el.dataset.raw = text;
  if (imageDataUrls?.length) {
    const strip = document.createElement('div');
    strip.className = 'msg-images';
    for (const url of imageDataUrls) {
      const img = document.createElement('img');
      img.src = url;
      img.className = 'msg-image';
      img.alt = 'attached image';
      img.loading = 'lazy';   // 视口外不解码（MB 级 data URL 的解码成本是真实的）
      img.decoding = 'async';
      strip.appendChild(img);
    }
    el.appendChild(strip);
  }
  const span = document.createElement('span');
  span.className = 'msg-text';
  if (text.includes('`')) {
    // 用户代码受限渲染（2026-09-26）：``` 围栏 → 高亮代码块、`code` → 行内码，
    // 其余文字逐字原样（刻意不做全量 Markdown——用户输入常含非 Markdown 意图的
    // 字符）。dataset.raw 不动：重试/编辑重发/复制拿的仍是原文。
    renderUserContent(span, text);
  } else {
    span.textContent = text; // 快路径：绝大多数消息没有反引号
  }
  el.appendChild(span);
  if (span.querySelector('pre')) addCodeCopyButtons(el, { autoDetect: true });
  addTimestamp(el);
  addMsgActions(el, () => el.dataset.raw || text);
  messagesEl.appendChild(el);
  scrollToBottom(true);
  return el;
}
// Click a [mm:ss] marker in a video-note reply -> seek the source video tab's
// <video> in place; fall back to opening the original video at ?t=N when the
// tab is gone or has no <video> (user closed/navigated away from it).
// Shared with the transcript drawer's row clicks via seekVideo(vs, seconds).
async function onTimestampClick(ts) {
  // A live text selection means the user was dragging across text, not
  // aiming at the marker — seeking then would be a surprise.
  const sel = typeof window.getSelection === 'function' ? window.getSelection() : null;
  if (sel && !sel.isCollapsed) return;
  const seconds = Number(ts.dataset.s) || 0;
  const msgEl = ts.closest('.msg');
  let vs = null;
  try { vs = msgEl ? JSON.parse(msgEl.dataset.videoSrc || 'null') : null; } catch (_) {}
  await seekVideo(vs, seconds);
}

// Which tab still shows the video this videoSrc was stamped from? Priority:
// the stamped tabId first (the attach-time source tab — seeking it in place
// is the established behavior even when the user has since switched tabs),
// then the tab the panel is currently following. Covers the recycle cases the
// stamped id alone can't: browser restart (ids recycled), source tab closed
// or navigated away while the same video is open (or reopened) in the tab
// the panel now follows. URL-judged via videoUrlMatches — no network.
function resolveVideoTabId(vs) {
  return resolveMatchingTabId(
    [vs?.tabId, currentTabId],
    async (id) => (await chrome.tabs.get(id))?.url,
    vs?.url
  );
}

// Seek the given video source ({platform,url,tabId}) to `seconds`. Returns
// true when a seek path (in-place or new tab) was taken.
async function seekVideo(vs, seconds) {
  const tabId = await resolveVideoTabId(vs);
  if (tabId != null) {
    try {
      const res = await sendMessage({ type: 'SEEK_VIDEO', tabId, seconds, url: vs.url });
      // background envelopes every reply as { ok, data } — res.ok is just
      // "the handler didn't throw" and is true even when the seek itself
      // failed (tab gone / no <video>). The inner data.ok is the real
      // verdict; reading the outer one silently disabled the ?t= fallback.
      if (res?.data?.ok) return true;
    } catch (_) {}
  }
  // No live tab shows this video (stamped id stale AND current tab is not
  // the video) — only now is opening a fresh tab the right move.
  if (vs?.url) {
    chrome.tabs.create({ url: appendTimeParam(vs.url, seconds) });
    return true;
  }
  showToast(_t('videoSourceGone', '视频源已失效，无法跳转'), 'warn');
  return false;
}

// The drawer's follow poll and row seeks both run off videoSrc.tabId. When
// the stamped tab is gone but the panel's current tab shows the same video,
// retarget so playback-follow keeps working instead of failing 4 ticks and
// going quiet (same stale-id cases resolveVideoTabId covers for seekVideo).
async function retargetVideoSrcToLiveTab(vs) {
  if (!vs) return vs;
  const liveId = await resolveVideoTabId(vs);
  return liveId != null && liveId !== vs.tabId ? { ...vs, tabId: liveId } : vs;
}

// Transcript drawer source scan: the LAST user history entry stamped with
// videoSrc (ATTACH_PAGE on a video page, or ATTACH_ASR_CONFIRM). Its content
// carries the `## 字幕` block as [mm:ss] lines. `knownList` skips the storage
// read when the caller already has the deserialized history.
async function getVideoTranscriptSource(knownList) {
  try {
    const history = Array.isArray(knownList) ? knownList : await storage.getHistory();
    const list = Array.isArray(history) ? history : [];
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (m?.role !== 'user' || !m.videoSrc) continue;
      if (typeof m.content === 'string') {
        return { raw: m.content, videoSrc: await retargetVideoSrcToLiveTab(m.videoSrc), figures: [] };
      }
      // 交错多模态条目（视频精读 + 关键帧）：text 部件拼接为时间线原文，
      // image 部件按序抽出——[图N] 锚点行渲染成内联截图卡片。
      if (Array.isArray(m.content)) {
        const raw = m.content
          .filter((p) => p.type === 'text' || p.type === 'input_text')
          .map((p) => p.text)
          .join('\n');
        if (!raw) continue;
        const figures = m.content
          .filter((p) => p.type === 'image_url')
          .map((p) => (typeof p.image_url === 'string' ? p.image_url : p.image_url?.url))
          .filter(Boolean);
        return { raw, videoSrc: await retargetVideoSrcToLiveTab(m.videoSrc), figures };
      }
    }
  } catch (_) {}
  return null;
}

// Transcript drawer 「记一笔」: turn the line being played (−3s reaction
// offset applied in pickNoteLine) into a timestamped draft in the composer.
// The user adds their reaction on top and sends; the [mm:ss] stays clickable.
function noteFromTranscript(seconds, line) {
  if (seconds == null || !line) {
    showToast(_t('noTranscriptPosition', '还没有可用的播放位置或字幕行'), 'info');
    return;
  }
  const note = `[${formatTs(seconds)}] 「${line.label ? line.label + ' ' : ''}${line.text}」`;
  inputEl.value = inputEl.value ? `${inputEl.value}\n${note}` : note;
  inputEl.focus();
  inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length);
}

// Append/replace a seek-to-time param on a video URL. YouTube (watch?v=…&t=N)
// and Bilibili (video/BV…?t=N) both accept a bare integer seconds value.
function appendTimeParam(url, seconds) {
  try {
    const u = new URL(url);
    u.searchParams.set('t', String(seconds));
    return u.toString();
  } catch (_) {
    const sep = url.includes('?') ? '&' : '?';
    return `${url}${sep}t=${seconds}`;
  }
}

function appendAssistant(initial, done = false) {
  const el = document.createElement('div');
  el.className = 'msg assistant' + (done ? ' done' : '');
  el.textContent = initial;
  addTimestamp(el);
  // Actions are added by the caller once raw markdown content is available.
  messagesEl.appendChild(el);
  scrollToBottom(true);
  return el;
}

/**
 * Add a hoverable action bar (reply + delete) to a message bubble.
 * getRaw() must return the original un-rendered text (raw markdown for
 * assistant, plain text for user) — used for history content matching.
 */
function addMsgActions(el, getRaw) {
  // 图标按钮的无障碍命名：title 与 aria-label 同源（U10）。
  const labelIconBtn = (btn, key, fallback) => {
    btn.title = _t(key, fallback);
    btn.setAttribute('aria-label', btn.title);
  };
  if (el.querySelector('.msg-actions')) return; // idempotent
  const wrap = document.createElement('div');
  wrap.className = 'msg-actions';

  // Reply / quote
  const replyBtn = document.createElement('button');
  replyBtn.className = 'msg-action-icon';
  labelIconBtn(replyBtn, 'quoteTitle', 'Quote');
  replyBtn.innerHTML = ICONS.reply;
  replyBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const raw = (getRaw() || '').trim();
    if (!raw) return;
    const preview = raw.length > 120 ? raw.slice(0, 120) + '…' : raw;
    const quoted = preview.split('\n').map(l => `> ${l}`).join('\n');
    inputEl.value = quoted + '\n\n' + inputEl.value;
    inputEl.focus();
    inputEl.selectionStart = inputEl.selectionEnd = inputEl.value.length;
  });

  // Delete
  const delBtn = document.createElement('button');
  delBtn.className = 'msg-action-icon delete-icon';
  labelIconBtn(delBtn, 'deleteTitle', 'Delete message');
  delBtn.innerHTML = ICONS.trash;
  delBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    // Serialise: ignore rapid concurrent clicks to prevent index races.
    if (deleteLock) return;
    // 两步 armed（同会话删除的既有形态）：首击武装 2s、再击才删；Ctrl/Cmd+click 直删。
    if (!delBtn.classList.contains('armed') && !(e.ctrlKey || e.metaKey)) {
      delBtn.classList.add('armed');
      labelIconBtn(delBtn, 'deleteConfirmTitle', '再次点击确认删除');
      setTimeout(() => {
        delBtn.classList.remove('armed');
        labelIconBtn(delBtn, 'deleteTitle', 'Delete message');
      }, 2000);
      return;
    }
    deleteLock = true;
    const idx = parseInt(el.dataset.hidx, 10);
    // 门控（批C）：只有被删气泡自己带 videoSrc 时才需要重扫字幕来源——
    // refreshTranscriptSource 是一次全量 history 反序列化，删纯文本气泡
    // 不可能改变「最后一条带 videoSrc 的条目」。
    const hadVideoSrc = !!el.dataset.videoSrc;
    try {
      if (isNaN(idx)) {
        // 不在 storage 里的气泡（如未落库的空泡）：直接移除 DOM。
        closeDetailThreadsIn(el); // 宿主气泡没了，追问卡与记录一起收掉
        disposeRenderInstancesIn(el); // 气泡里的活图表/WebGL viewer 随 DOM 一起收掉
        el.remove();
      } else {
        const res = await sendMessage({ type: 'REMOVE_HISTORY_ENTRY_BY_INDEX', index: idx }).catch(() => null);
        // 真判据在 envelope 的 data.ok 里——res.ok 只是「handler 没抛异常」，
        // 索引超界时 storage 静默返回 ok:false，误当成功会平移错所有 hidx。
        if (res?.data?.ok) {
          // 确认成功才动 DOM。失败时气泡必须留在屏上：storage 条目还在，
          // 删了 DOM 会在 reload 后复活（multiselect 同款兜底，单删此前缺失）。
          closeDetailThreadsIn(el); // 宿主要删了，卡与记录一起收掉
          disposeRenderInstancesIn(el); // 定向 dispose：删除路径不走 renderHistory 的全局清扫
          el.remove();
          // Confirmed: shift indices of all remaining bubbles after the deleted slot.
          hidxShiftAfter(idx);
        } else {
          // Removal failed (index out of range or storage error) — resync.
          reconcileHistoryIdx();
          showToast(_t('deleteFailed', '删除失败，消息已保留'), 'error');
        }
      }
    } finally {
      deleteLock = false;
      // 删掉的可能是带 videoSrc 的字幕附件——顶栏按钮的可见性要重算。
      if (hadVideoSrc) refreshTranscriptSource();
    }
  });

  const buttons = [replyBtn, delBtn];

  // Edit — only for user messages
  if (el.classList.contains('user')) {
    const editBtn = document.createElement('button');
    editBtn.className = 'msg-action-icon';
    labelIconBtn(editBtn, 'editResendTitle', 'Edit & resend');
    editBtn.innerHTML = ICONS.edit;
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      startMsgEdit(el);
    });
    buttons.push(editBtn);
  }

  // Copy — only for assistant messages
  if (el.classList.contains('assistant')) {
    // Regenerate — truncate back to the user turn and re-run it (the same
    // flow edit&resend uses, just without letting the user touch the text).
    const regenBtn = document.createElement('button');
    regenBtn.className = 'msg-action-icon';
    labelIconBtn(regenBtn, 'regenTitle', 'Regenerate response');
    regenBtn.innerHTML = ICONS.retry;
    regenBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const ub = findPrevUserBubble(el);
      if (ub) regenerateReply(ub);
    });
    buttons.push(regenBtn);

    const copyBtn = document.createElement('button');
    copyBtn.className = 'msg-action-icon';
    labelIconBtn(copyBtn, 'copyResponseTitle', 'Copy response');
    copyBtn.innerHTML = ICONS.copy;
    copyBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      // 只复制正文：剥掉 <think>…</think>（思考内容有自己的「Copy thinking」小
      // 按钮，见 addThinkCopyButtons）。getRaw() 为空的兜底路径同样剔除 think 块
      // 的 DOM（克隆后移除 .think-block 再取 innerText——展开状态下的 innerText
      // 会带出 think 正文）。
      let text = stripThinkSegments(getRaw() || '');
      if (!text) {
        // getRaw() 为空的兜底路径（克隆后取 innerText）：剥掉全部面板自带的
        // UI chrome，只留正文——主路径的原始 markdown 里本来就没有这些东西，
        // 兜底必须逼近同一产物。否则 code 块复制按钮的「复制」、时间戳、
        // token 芯片、工具折叠条、provider 铭牌、图表面板按钮（复制代码/
        // 导出SVG…）都会混进剪贴板（同 code-copy-btn 标签泄漏，用户报告）。
        // 注意只剥面板自己的类；模型自产的 <details><summary> 原样保留
        // （与 math-copy.js 选区复制的剥离清单同一口径）。
        const clone = el.cloneNode(true);
        clone.querySelectorAll(
          '.think-block, .msg-actions, .code-copy-btn, .msg-time, .token-usage, .tool-history, .msg-provider, .mermaid-toolbar, .recovered-interruption'
        ).forEach((n) => n.remove());
        text = (clone.innerText || '').trim();
      }
      try {
        await _copyText(text);
        copyBtn.textContent = '✓';
        showToast(_t('copied', 'Copied'), 'success');
        setTimeout(() => { copyBtn.innerHTML = ICONS.copy; }, 2000);
      } catch (_) {
        copyBtn.textContent = '✗';
        setTimeout(() => { copyBtn.innerHTML = ICONS.copy; }, 1500);
      }
    });
    buttons.push(copyBtn);

    // Collapse/expand — manual, per-message, purely visual (never persisted
    // to history/storage; resets on reload/session-switch since renderHistory
    // rebuilds the DOM fresh each time). No auto-length heuristic: the user
    // decides which long replies to fold, so there's no "how long is long"
    // guessing to get wrong.
    const foldBtn = document.createElement('button');
    foldBtn.className = 'msg-action-icon fold-btn';
    labelIconBtn(foldBtn, 'collapseExpandTitle', 'Collapse/expand');
    foldBtn.innerHTML = ICONS.chevron;
    foldBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      el.classList.toggle('collapsed');
    });
    buttons.push(foldBtn);
  }

  wrap.append(...buttons);
  el.appendChild(wrap);
}

/**
 * Find the user bubble a reply answers to, skipping the streaming-era
 * siblings that live between them (think blocks, tool-progress lines,
 * token-usage chips, action rows).
 */
function findPrevUserBubble(el) {
  const SKIP = new Set(['token-usage', 'tool-progress', 'live-think', 'msg-action-row']);
  let p = el.previousElementSibling;
  while (p) {
    if (p.classList.contains('user')) return p;
    if ([...SKIP].some((c) => p.classList.contains(c)) || p.tagName === 'DETAILS') { p = p.previousElementSibling; continue; }
    return null;
  }
  return null;
}

/**
 * Read a user history entry back from storage for retry / edit-and-resend.
 * Text parts join into the canonical raw; image parts come back verbatim —
 * display pixels ARE storage pixels (ADR-0013), so replaying these URLs
 * re-sends exactly what the bubble showed. Null when storage is unreadable
 * or the index doesn't point at a user turn (callers fall back to the
 * bubble's rendered text).
 */
async function readUserEntryForResend(idx) {
  try {
    const history = await storage.getHistory();
    const entry = Array.isArray(history) ? history[idx] : null;
    if (!entry || entry.role !== 'user') return null;
    if (Array.isArray(entry.content)) {
      const text = entry.content
        .filter((p) => p?.type === 'text' || p?.type === 'input_text')
        .map((p) => p?.text || '')
        .join('\n');
      const imageUrls = entry.content
        .filter((p) => p?.type === 'image_url')
        .map((p) => (typeof p.image_url === 'string' ? p.image_url : p.image_url?.url))
        .filter(Boolean);
      return { text, imageUrls };
    }
    return { text: String(entry.content ?? ''), imageUrls: [] };
  } catch (_) {
    return null;
  }
}

/**
 * Regenerate: cancel any stream, truncate stored history from the user turn
 * onward, drop the reply (and anything after it) from the DOM, re-send the
 * SAME user turn — text AND attached images, both read back from storage
 * (ADR-0013: the bubble shows storage pixels, so replay is byte-identical).
 */
async function regenerateReply(userBubble) {
  const idx = parseInt(userBubble.dataset.hidx, 10);
  if (isNaN(idx)) return;
  const stored = await readUserEntryForResend(idx);
  const raw = (stored?.text ?? userBubble.dataset.raw ?? userBubble.querySelector('.msg-text')?.textContent ?? '').trim();
  // 图片读回的兜底链：storage 里没有这轮（发送本身失败、CHAT 未入库的错误重试）
  // 就拿气泡里已渲染的 <img src>——展示像素即存储像素（ADR-0013），同一份 data URL。
  const imageUrls = stored?.imageUrls?.length
    ? stored.imageUrls
    : [...userBubble.querySelectorAll('.msg-image')].map((img) => img.src).filter(Boolean);
  if (!raw && !imageUrls.length) return;

  if (activeController && !activeController.cancelled) cancelStream();
  const truncRes = await sendMessage({ type: 'TRUNCATE_HISTORY_FROM_INDEX', index: idx }).catch(() => null);
  // 内层 ok:false（负索引等）说明 storage 没截成——此时绝不能清 DOM，否则
  // storage 里残留的后续轮次会和界面分叉，下一轮悄悄混进上下文。
  if (!truncRes?.data?.ok) { showToast(_t('truncRegenCancelled', '历史截断失败，已取消重新生成'), 'error'); return; }
  let sib = userBubble.nextElementSibling;
  while (sib) {
    const next = sib.nextElementSibling;
    closeDetailThreadsIn(sib); // 被丢弃轮次的追问卡不能留成孤儿记录
    disposeRenderInstancesIn(sib); // 被丢弃轮次里的活图表/WebGL viewer 定向收掉
    sib.remove();
    sib = next;
  }
  // 旧 user 气泡必须一并移除：onSend 会新建一条并 hidxAssign 出同一个 idx，
  // 留着旧泡就是两条同 hidx 气泡争同一 storage 槽（删任一条都会删错条目）。
  disposeRenderInstancesIn(userBubble);
  userBubble.remove();
  hidxResetTo(idx);

  // 原轮次的图片原样重发（onSend 消费 composer 的 images 数组并在 CHAT 交接
  // 后清空）——重试丢图的根因就是只摆渡了文本。
  images.push(...imageUrls.map((u) => ({ dataUrl: u })));

  // onSend() reads the composer as its input source; preserve whatever is
  // parked there and restore after the regenerated turn has been handed off.
  const savedDraft = inputEl.value;
  inputEl.value = raw;
  try {
    await onSend();
  } finally {
    // onSend resolves at the CHAT ack (network RTT). Only restore the parked
    // draft when the composer is still empty — otherwise we'd erase whatever
    // the user typed (or a transcript-drawer 记一笔 filled) meanwhile.
    if (!inputEl.value.trim()) inputEl.value = savedDraft;
  }
}

/**
 * Put a user bubble into edit mode: replace the text span with a textarea.
 * On save: update history in background, then re-run CHAT from that point.
 */
function startMsgEdit(el) {
  if (el.querySelector('.msg-edit-textarea')) return; // already editing
  const msgText = el.querySelector('.msg-text');
  if (!msgText) return;
  const originalText = el.dataset.raw || msgText.textContent;

  // Hide the text span (don't remove — keeps layout stable)
  const textarea = document.createElement('textarea');
  textarea.className = 'msg-edit-textarea';
  textarea.value = originalText;

  const bar = document.createElement('div');
  bar.className = 'msg-edit-bar';

  const saveBtn = document.createElement('button');
  saveBtn.className = 'msg-edit-save';
  saveBtn.textContent = _t('editSendBtn', 'Send');

  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'msg-edit-cancel';
  cancelBtn.textContent = _t('editCancelBtn', 'Cancel');

  bar.append(saveBtn, cancelBtn);

  msgText.replaceWith(textarea);
  el.appendChild(bar);
  textarea.focus();
  textarea.selectionStart = textarea.selectionEnd = textarea.value.length;

  cancelBtn.addEventListener('click', () => {
    textarea.replaceWith(msgText);
    bar.remove();
  });

  saveBtn.addEventListener('click', async () => {
    const newText = textarea.value.trim();
    if (!newText) return;
    const idx = parseInt(el.dataset.hidx, 10);
    if (activeController && !activeController.cancelled) cancelStream();
    // 原条目的图片部件要先于截断读回（ADR-0013）：编辑只改文本，重发不能把
    // 原轮次的图弄丢。
    const stored = !isNaN(idx) ? await readUserEntryForResend(idx) : null;
    const imageUrls = stored?.imageUrls || [];

    // 先截 storage、成功了才动 DOM：失败时保持编辑态——否则气泡显示新文本
    // 而 storage 仍是旧的（toast 说「未保存修改」界面却像已保存）。
    if (!isNaN(idx)) {
      // Truncate history from this point onward, then re-send
      const truncRes = await sendMessage({ type: 'TRUNCATE_HISTORY_FROM_INDEX', index: idx }).catch(() => null);
      if (!truncRes?.data?.ok) { showToast(_t('truncEditNotSaved', '历史截断失败，未保存修改'), 'error'); return; }
      // Remove all DOM bubbles after this one (assistant reply + any following)
      let sib = el.nextElementSibling;
      while (sib) {
        const next = sib.nextElementSibling;
        closeDetailThreadsIn(sib); // 被截掉轮次的追问卡随宿主一起收掉
        disposeRenderInstancesIn(sib); // 同 regenerateReply：被截掉轮次的活实例定向收掉
        sib.remove();
        sib = next;
      }
    }
    // 旧气泡一并移除，由 onSend 的新气泡取代（同 regenerateReply）：留着旧泡
    // 就是两条同 hidx 气泡争同一 storage 槽。
    disposeRenderInstancesIn(el);
    el.remove();
    if (!isNaN(idx)) hidxResetTo(idx); // will be re-assigned when CHAT handler stores new turns
    // Re-send as new turn — original images ride along verbatim.
    images.push(...imageUrls.map((u) => ({ dataUrl: u })));
    inputEl.value = newText;
    await onSend();
  });

  textarea.addEventListener('keydown', (e) => {
    // 同主输入框：中文 IME 确认候选词的 Enter 不能触发保存重发。
    if (e.key === 'Enter' && !e.shiftKey && !isImeComposing(e) && !e.repeat) { e.preventDefault(); saveBtn.click(); }
    if (e.key === 'Escape') cancelBtn.click();
  });
}

function appendScreenshot(dataUrl) {
  const el = document.createElement('div');
  el.className = 'msg screenshot-preview';
  const img = document.createElement('img');
  img.src = dataUrl;
  img.alt = _t('screenshotAlt', '截图');
  img.title = _t('screenshotOpenFull', '点击查看大图');
  // No per-element click handler: #messages' delegated handler already opens
  // the in-panel lightbox for <img>. The old `window.open(dataUrl)` was a DEAD
  // path — Chrome blocks top-level navigation to data: URLs — and having both
  // meant two competing openers.
  el.appendChild(img);
  messagesEl.appendChild(el);
  scrollToBottom(true);
  return el;
}
function appendSystem(text) {
  const el = document.createElement('div');
  el.className = 'msg system';
  el.textContent = text;
  messagesEl.appendChild(el);
  scrollToBottom(true);
  return el;
}

function appendAttachSystem(text, relatedEl, ctxText, figures, hint, attachId) {
  const el = document.createElement('div');
  el.className = 'msg system attach-msg';
  const span = document.createElement('span');
  span.textContent = text;

  const figList = Array.isArray(figures)
    ? figures.filter((f) => f && (typeof f === 'string' ? f : f.url))
    : [];

  // "检查" button — shows the raw context sent to the model in a scrollable overlay.
  if (ctxText || figList.length) {
    const inspectBtn = document.createElement('button');
    inspectBtn.className = 'undo-attach inspect-ctx';
    inspectBtn.textContent = _t('inspectCtx', '检查');
    inspectBtn.title = _t('inspectCtxTitle', '查看发送给模型的完整上下文');
    inspectBtn.addEventListener('click', () => {
      const box = document.createElement('div');
      box.className = 'ctx-inspector-modal';
      box.innerHTML = `
        <div class="ctx-inspector-header">
          <span class="ctx-inspector-title" id="ctx-inspector-title">${escM(_t('ctxInspectorTitle', '上下文预览'))}</span>
          <span class="ctx-inspector-len">${(ctxText || '').length.toLocaleString()} ${escM(_t('charsUnit', '字符'))}${figList.length ? ` · ${figList.length} figure${figList.length > 1 ? 's' : ''}` : ''}</span>
          <button class="ctx-inspector-copy">${escM(_t('copy', '复制'))}</button>
          <button class="ctx-inspector-close" aria-label="${escM(_t('closeBtn', '关闭'))}">✕</button>
        </div>
        <pre class="ctx-inspector-body"></pre>
        ${figList.length ? '<div class="ctx-inspector-figures"></div>' : ''}`;
      // Set textContent on the <pre> to avoid any XSS from raw page content.
      box.querySelector('.ctx-inspector-body').textContent = ctxText || _t('noText', '(no text)');
      const figContainer = box.querySelector('.ctx-inspector-figures');
      if (figContainer && figList.length) {
        const figTitle = document.createElement('div');
        figTitle.className = 'ctx-fig-title';
        figTitle.textContent = tSub('figuresInContext', '图片（$1 张，按上下文顺序）', String(figList.length));
        figContainer.appendChild(figTitle);
        figList.forEach((f, i) => {
          const url = typeof f === 'string' ? f : f.url;
          const cap = typeof f === 'string' ? '' : (f.caption || '');
          const page = typeof f === 'string' ? '' : (f.page || '');
          const figure = document.createElement('figure');
          figure.className = 'ctx-fig';
          const img = document.createElement('img');
          img.src = url;
          const figLabel = cap || tSub('figureOnPage', '第 $1 页的图片', String(page || '?'));
          img.alt = figLabel;
          const figcaption = document.createElement('figcaption');
          figcaption.textContent = `${i + 1}. ${figLabel}`;
          figure.appendChild(img);
          figure.appendChild(figcaption);
          figContainer.appendChild(figure);
        });
      }
      // openPanelDialog owns Esc/scrim/focus (2026-11-11): the old div overlay
      // hand-wired Escape on document and leaked the listener when closed via
      // ✕/backdrop; the native dialog needs none of that wiring.
      const { dialog, close } = openPanelDialog({ body: box, labelledBy: 'ctx-inspector-title' });
      dialog.querySelector('.ctx-inspector-close').addEventListener('click', () => close());
      dialog.querySelector('.ctx-inspector-copy').addEventListener('click', () => {
        _copyText(ctxText || '');
        showToast(_t('copied', '已复制'), 'success');
      });
    });
    el.appendChild(span);
    el.appendChild(inspectBtn);
  } else {
    el.appendChild(span);
  }

  // Optional hint line (e.g. "video has no subtitles, enable ASR") rendered
  // as a FULL-WIDTH second row under the pill — appended after the 撤销/检查
  // buttons so flex-wrap puts it on its own line instead of squeezing it into
  // a skinny column between the label and the buttons.
  const btn = document.createElement('button');
  btn.className = 'undo-attach';
  btn.textContent = _t('undoAttach', '撤销');
  btn.title = _t('undoAttachTitle', '从会话中移除此次附加的页面内容');
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    // attachId identifies the history entry THIS label owns. Without it the
    // handler removed the LAST page-context entry — with two attachments,
    // undoing the older one deleted the newer entry and left the older
    // content in context (the model then answered from the "undone" page).
    const res = await sendMessage({ type: 'UNDO_ATTACH', attachId }).catch(() => null);
    // Handler returns { ok: removedIdx>=0, removedIdx } INSIDE the envelope —
    // read both off res.data (reading res.removedIdx off the envelope always
    // gave undefined, so the hidx shift never ran and indices drifted).
    const d = res?.data || {};
    if (res?.ok && d.ok) {
      const removedIdx = d.removedIdx ?? -1;
      if (removedIdx >= 0) {
        // Shift data-hidx on every DOM bubble that came after the removed entry.
        hidxShiftAfter(removedIdx);
      } else {
        hidxDecrement();
      }
      span.textContent = text + '（已撤销）';
      span.style.opacity = '0.45';
      btn.remove();
      el.querySelector('.inspect-ctx')?.remove();
      // The undone attachment (e.g. the screenshot preview bubble) must
      // disappear too — leaving it visible after "撤销" reads as if the
      // undo only touched the label text, not the actual attached content.
      relatedEl?.remove();
    } else {
      btn.disabled = false;
    }
  });
  el.appendChild(btn);
  if (hint) {
    const hintEl = document.createElement('span');
    hintEl.className = 'attach-hint';
    hintEl.textContent = hint;
    el.appendChild(hintEl);
  }
  messagesEl.appendChild(el);
  scrollToBottom(true);
}


/**
 * Render CHOICE_REQUEST interactive buttons after the assistant bubble.
 * The agent outputs: CHOICE_REQUEST:{"question":"...","choices":["A","B"]}
 */
function renderChoiceRequest(bubbleEl, req) {
  const { question, choices } = req || {};
  if (!Array.isArray(choices) || !choices.length) return;
  const wrap = document.createElement('div');
  wrap.className = 'choice-request';
  if (question) {
    const q = document.createElement('p');
    q.className = 'choice-question';
    q.textContent = question;
    wrap.appendChild(q);
  }
  const row = document.createElement('div');
  row.className = 'choice-buttons';
  for (const choice of choices) {
    const btn = document.createElement('button');
    btn.className = 'choice-btn';
    btn.textContent = choice;
    btn.addEventListener('click', () => {
      wrap.remove();
      inputEl.value = choice;
      onSend();
    });
    row.appendChild(btn);
  }
  wrap.appendChild(row);
  bubbleEl.insertAdjacentElement('afterend', wrap);
}

/** Append a small action button row directly after a message bubble. */

function appendMsgAction(bubbleEl, label, onClick, icon) {
  // Remove any existing action row on this bubble first (avoid stacking).
  bubbleEl.nextElementSibling?.classList.contains('msg-action-row') &&
    bubbleEl.nextElementSibling.remove();
  const row = document.createElement('div');
  row.className = 'msg-action-row';
  const btn = document.createElement('button');
  btn.className = 'msg-action-btn';
  btn.innerHTML = (icon || '') + `<span>${escM(label)}</span>`;
  btn.addEventListener('click', () => { row.remove(); onClick(); });
  row.appendChild(btn);
  bubbleEl.insertAdjacentElement('afterend', row);
}

/**
 * Error display (Cherry Studio's ErrorBlock pattern): a known failure class
 * leads with one human headline, the raw provider message is clamped below
 * and stays collapsible for the full copyable text. Short unmatched notices
 * ('No active tab.', selection hints) keep the old compact single-line form
 * — a card around "please select text again" would be noise.
 * `compact` marks a LOCAL refusal (a rejected attachment, a client-side check)
 * as opposed to a provider failure: it gets that one-line ⚠ chip whatever its
 * length, instead of falling past the 80-char threshold into the card
 * ("Something went wrong" + "Raw error" + Copy), whose chrome is about
 * diagnosing a remote failure.
 */
function appendError(text, { compact = false } = {}) {
  const el = document.createElement('div');
  el.className = 'msg error';
  const raw = String(text ?? '');

  const cls = compact ? null : classifyErrorText(raw);
  if (compact || (!cls && raw.length <= 80)) {
    el.textContent = '⚠ ' + raw;
    messagesEl.appendChild(el);
    scrollToBottom(true);
    setStatusDotState('error');
    return;
  }
  el.classList.add('has-detail');

  const head = document.createElement('div');
  head.className = 'err-head';
  const icon = document.createElement('span');
  icon.className = 'err-icon';
  icon.textContent = '⚠';
  const title = document.createElement('span');
  title.className = 'err-title';
  title.textContent = _t(cls?.key || 'errGeneric', cls ? '' : 'Something went wrong');
  head.append(icon, title);
  el.appendChild(head);

  // 鉴权/模型类错误的修复动作在设置页——给一个直达按钮，不让用户从文案里
  // 自己找路（借鉴 web-clipper 的 SaveErrorDetail.primaryAction；retry 需要
  // 逐调用点回调，不在此列）。
  if (cls && (cls.key === 'errAuth' || cls.key === 'errModel')) {
    const actions = document.createElement('div');
    actions.className = 'err-actions';
    const settingsBtn = document.createElement('button');
    settingsBtn.type = 'button';
    settingsBtn.className = 'err-action-btn';
    settingsBtn.textContent = _t('errOpenSettings', 'Open settings');
    settingsBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openSettingsPage();
    });
    actions.appendChild(settingsBtn);
    el.appendChild(actions);
  }

  if (raw) {
    const detail = document.createElement('div');
    detail.className = 'err-detail';
    detail.textContent = raw;
    el.appendChild(detail);

    const more = document.createElement('details');
    more.className = 'err-more';
    const summary = document.createElement('summary');
    summary.textContent = _t('errRawToggle', 'Raw error');
    const pre = document.createElement('pre');
    pre.textContent = raw;
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'err-copy-btn';
    copyBtn.textContent = _t('copyLabel', 'Copy');
    copyBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      try {
        await _copyText(raw);
        copyBtn.textContent = '✓';
      } catch (_) {
        copyBtn.textContent = '✗';
      }
      setTimeout(() => { copyBtn.textContent = _t('copyLabel', 'Copy'); }, 1500);
    });
    more.append(summary, pre, copyBtn);
    el.appendChild(more);
  }

  messagesEl.appendChild(el);
  scrollToBottom(true);
  setStatusDotState('error');
}

// force=true: always scroll (user action, new message).
// force=false (default): respect user scroll position during streaming — both
// the scrolled-up gate AND the 150ms active-scroll cooldown (scroll-follow.js):
// a wheel flick inside the bottom tolerance no longer yanks the viewport back
// mid-gesture; once the hand settles, following resumes.
//
// `_suppressAutoScroll` (2026-10-17): renderHistory paints N bubbles in a loop
// and each append* helper forces a layout read via scrollToBottom(true).
// Suppress during the loop and scroll ONCE at the end (long histories paid N
// synchronous reflows). Orthogonal to the gesture cooldown above.
let _suppressAutoScroll = false;
function scrollToBottom(force = false) {
  if (_suppressAutoScroll) return;
  if (!shouldFollowStream({ force, isUserScrolledUp, lastUserScrollInputAt, now: performance.now() })) return;
  messagesEl.scrollTop = messagesEl.scrollHeight;
  if (scrollToBottomBtn) { scrollToBottomBtn.hidden = true; scrollToBottomBtn.classList.remove('has-new'); }
  isUserScrolledUp = false;
  stickToBottom = true; // deliberate follow → the intent is "stay at the bottom"
  lastScrollTop = messagesEl.scrollTop;
}

// ─── Effective system prompt inspector (/prompt command) ─────────────────────
async function showEffectivePrompt() {
  // C5：所见即所发——分节视图与发送组装共用 prompt-assembly 的同一套零件
  //（此前是不完整镜像：缺 capabilityHints 与 choiceRequestHint，用户看到的
  // 比实际发出的少两块）。
  // 渲染契约每轮全量下发（2026-10-20 回滚按家族门控）：检视器列出的就是
  // 实际发送的全部文本，不需要再读 history 重算家族。
  const cfg = await storage.get(['systemPrompt', 'replyLanguage']);
  const sections = effectiveSystemPromptSections(cfg, {
    capabilityHints: CAPABILITY_HINTS,
    choiceRequestHint: CHOICE_REQUEST_HINT,
  });

  const modal = document.createElement('div');
  modal.className = 'prompt-inspector-modal';
  // Build modal with safe DOM APIs (textContent) to avoid XSS from user-configured prompts
  const titleEl = document.createElement('div');
  titleEl.className = 'confirm-title';
  titleEl.id = 'prompt-inspector-title';
  titleEl.textContent = _t('effectivePromptTitle', '实际生效的系统提示词');
  const urlEl = document.createElement('div');
  urlEl.className = 'prompt-inspector-url';
  // 当前页 URL 从顶栏的 pagemeta 链接取（tab 切换时会同步更新）；原代码引用
  // 了不存在的 tabUrl，/prompt 一执行就 ReferenceError，输入还被清空。
  urlEl.textContent = pagemetaEl?.href?.startsWith('http') ? pagemetaEl.href : '(no page)';
  modal.appendChild(titleEl);
  modal.appendChild(urlEl);
  if (sections.length) {
    for (const s of sections) {
      const labelEl = document.createElement('div');
      labelEl.className = 'prompt-section-label';
      labelEl.textContent = s.label;
      const bodyEl = document.createElement('pre');
      bodyEl.className = 'prompt-section-body';
      bodyEl.textContent = s.text;
      modal.appendChild(labelEl);
      modal.appendChild(bodyEl);
    }
  } else {
    const emptyEl = document.createElement('p');
    emptyEl.style.cssText = 'color:var(--muted);font-size:13px';
    emptyEl.textContent = _t('noSystemPrompt', '未配置系统提示词。');
    modal.appendChild(emptyEl);
  }
  const actionsEl = document.createElement('div');
  actionsEl.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:12px';
  const copyBtn = document.createElement('button');
  copyBtn.className = 'pi-copy';
  copyBtn.innerHTML = `${ICONS.copy}<span>${escM(_t('copyFullPrompt', '复制完整提示词'))}</span>`;
  const closeBtn = document.createElement('button');
  closeBtn.className = 'pi-close confirm-ok';
  closeBtn.textContent = _t('closeBtn', '关闭');
  actionsEl.appendChild(copyBtn);
  actionsEl.appendChild(closeBtn);
  modal.appendChild(actionsEl);

  const fullPrompt = sections.map(s => s.text).join('\n\n');
  // openPanelDialog owns Esc/scrim/focus (2026-11-11); Enter-to-close is this
  // inspector's own semantic, IME-gated like every other Enter path.
  const { close } = openPanelDialog({
    body: modal,
    labelledBy: 'prompt-inspector-title',
    onKey: (e, closeWith) => {
      if (e.key === 'Enter' && !isImeComposing(e) && !e.target?.closest?.('button')) { e.preventDefault(); closeWith(); }
    },
  });
  copyBtn.addEventListener('click', async () => {
    await _copyText(fullPrompt).catch(() => {});
    showToast(_t('copied', 'Copied'), 'success');
  });
  closeBtn.addEventListener('click', () => close());
}


let historyUpgradeIO = null;     // IntersectionObserver driving the lazy renderSafe upgrades
let pendingAgentBackfill = false; // one-shot: carry the conversation into the next agent turn
let lastReplyKey = null;         // {name, model} of the provider that wrote the latest reply

function isStepsOnlyInterruption(entry) {
  return !!recoveredStepMetadata(entry);
}

function showRecoveredInterruption(el, steps) {
  const notice = document.createElement('p');
  notice.className = 'recovered-interruption';
  notice.textContent = _t('recoveredTurnInterrupted', 'Reply interrupted before any text was produced.');
  el.appendChild(notice);
  const events = formatStepsForTurn(steps, { pendingLabel: _t('toolOutcomeUnknown', 'outcome unknown') }).split('\n');
  const details = turnChrome.renderToolHistory(el, events);
  if (details) {
    details.open = true;
    el.appendChild(details); // the steps are part of this entry and leave with it on delete
  }
}

async function renderHistory() {
  if (historyUpgradeIO) { historyUpgradeIO.disconnect(); historyUpgradeIO = null; }
  disposeChartObservers(); // chart/markmap ResizeObservers hold strong refs to the DOM we're about to wipe
  disposeMolstarViewers(); // Mol* viewers hold WebGL contexts — browsers cap ~16, dispose before the wipe
  messagesEl.innerHTML = '';
  messagesEl.classList.remove('cv-settled');
  const history = await storage.getHistory();
  const list = Array.isArray(history) ? history : [];
  hidxResetTo(list.length); // keep local mirror in sync with storage

  // Warm-up sniff (2026-09-23): while we already have every entry's text in
  // hand, record whether this history ever contained a diagram fence or a
  // PDF attach trace — init's gated idle warm-up reads exactly this (see the
  // scheduleIdle call there). Costs two regexes over the entry text; a fresh
  // or plain-text session leaves both false and warms nothing.
  let historyHasCharts = false, historyHasPdf = false;
  const historyChartLangs = new Set();
  const sniffText = (content) => {
    const text = typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.filter((p) => p?.type === 'text').map((p) => p.text || '').join('\n')
        : '';
    for (const l of chartVendorLangs(text)) historyChartLangs.add(l);
    if (historyChartLangs.size) historyHasCharts = true;
    if (hasPdfTrace(text)) historyHasPdf = true;
  };

  // Two-pass rendering: paint bubbles synchronously first (renderStreamingSafe,
  // no async KaTeX) so the panel is visible immediately, then upgrade each
  // assistant bubble to the full renderSafe() output in parallel. Previously
  // this was a single serial loop `await renderSafe()` per message, which
  // meant init() blocked for (N assistant messages × KaTeX Worker latency)
  // before the panel showed anything — visibly 5+ seconds with a long history.
  const asyncUpgrades = []; // [{ el, rawContent, videoSrc }] to upgrade in parallel

  _suppressAutoScroll = true;
  try {
    for (let i = 0; i < list.length; i++) {
      // Yield every 25 bubbles so the first screenful paints before the rest
      // of a long history is parsed synchronously (the comment above promises
      // "visible immediately"; without a yield the whole loop finishes first).
      // A macrotask (not rAF) keeps this working identically under jsdom.
      if (i > 0 && i % 25 === 0) await new Promise((r) => setTimeout(r, 0));
      const m = list[i];
      sniffText(m.content); // runs before any `continue` — attached (skipped) entries carry the PDF traces
      if (m.role === 'user') {
        if (Array.isArray(m.content)) {
          // ALL text parts, in order — a first-text-part-only read silently
          // dropped everything after an image (interleaved entries render as
          // "strip + text"; the text must be everything that was typed).
          const textPart = m.content
            .filter(p => p?.type === 'text' || p?.type === 'input_text')
            .map(p => p?.text || '')
            .join('\n');
          if (textPart.startsWith(PAGE_CONTEXT_PREFIX)) continue;
          const imgUrls = m.content
            .filter(p => p.type === 'image_url')
            .map(p => p.image_url?.url || p.image_url)
            .filter(Boolean);
          const el = appendUser(textPart || '(image)', imgUrls.length ? imgUrls : null);
          el.dataset.hidx = i;
          continue;
        }
        if (m.content.startsWith(PAGE_CONTEXT_PREFIX)) continue;
        const el = appendUser(m.content);
        el.dataset.hidx = i;
      } else if (m.role === 'assistant') {
        const rawContent = m.content;
        const recoveredWithoutText = isStepsOnlyInterruption(m);
        const providerLabel = recoveredStepMetadata(m)?.providerLabel ?? m.providerLabel;
        const el = appendAssistant('', true);
        // Sync fast-render so the bubble is visible immediately
        el.innerHTML = renderStreamingSafe(rawContent);
        if (recoveredWithoutText) {
          showRecoveredInterruption(el, m.steps);
        }
        // Only resolve preceding figures when this reply actually references
        // them — figuresBeforeEntry walks backwards to the nearest image-bearing
        // user entry, which in a text-only history scans to index 0 per reply.
        const figs = /\[图\d+\]/.test(rawContent) ? figuresBeforeEntry(list, i) : [];
        decorateFigureRefs(el, figs);
        el.dataset.raw = rawContent;
        el.dataset.hidx = i;
        if (m.videoSrc) el.dataset.videoSrc = JSON.stringify(m.videoSrc);
        addMsgActions(el, () => rawContent);
        addProviderChip(el, providerLabel);
        asyncUpgrades.push({ el, rawContent, videoSrc: m.videoSrc, figs, providerLabel, recoveredSteps: recoveredWithoutText ? m.steps : null });
      }
    }
  } finally {
    _suppressAutoScroll = false;
  }
  // Switch-prompt decision input: which provider/endpoint produced the most
  // recent reply (null when the conversation has no replies yet).
  lastReplyKey = [...list].reverse().filter((m) => m.role === 'assistant')
    .map((m) => recoveredStepMetadata(m)?.providerKey ?? m.providerKey).find(Boolean) || null;

  // Synchronous rendering done — panel is visible. Wire shallow decorations
  // (copy buttons, timestamps) on the fast-rendered content now so they work
  // even before the full upgrade resolves. highlight:false — the upgrade
  // replaces this HTML and re-highlights; doing it twice is pure main-thread
  // cost on a long history.
  addCodeCopyButtons(undefined, { highlight: false });
  scrollToBottom(true);
  // cv 延迟到首帧稳定后生效（两次 rAF）：初始渲染与滚动定位期间绝不启用——
  // cv 的占位高度会拖慢首开、并把 scrollToBottom 的落点算错（指南明写的反模式）。
  requestAnimationFrame(() => requestAnimationFrame(() => {
    messagesEl.classList.add('cv-settled');
  }));
  // Whether this conversation carries a video transcript decides the
  // transcript-drawer button's visibility — rescan after every history load.
  // Pass the list we just deserialized: the scan is otherwise a SECOND full
  // ≤8MB history read (it only needs role/videoSrc/content).
  refreshTranscriptSource(list);

  // Re-attach 追问 cards that were open when the panel was last torn down
  // (closing the side panel destroys the document, but the card state lives
  // in chrome.storage.session). Fire-and-forget: restoring re-renders the
  // card's own replies (KaTeX/diagrams) and must not block init's wiring.
  restoreDetailThreads()
    .then(() => { if (!isUserScrolledUp) scrollToBottom(true); })
    .catch((e) => console.error('[detail-thread] restore failed', e));

  // Upgrade all assistant bubbles to the full renderSafe() output (KaTeX
  // math, proper think-block handling, etc.) in the BACKGROUND — deliberately
  // NOT awaited here. init() awaits renderHistory() before wiring every
  // other button's event listener; if this function didn't return until
  // every formula/mermaid diagram finished rendering, the whole panel would
  // stay uninteractive (nothing clickable) for that entire stretch on a long
  // history, reading as "the extension is broken" rather than "still
  // loading." A visible pill covers the gap instead. Each bubble still
  // upgrades independently as soon as its own renderSafe resolves — a long
  // formula in message 3 doesn't delay message 5 from upgrading.
  if (asyncUpgrades.length > 0) {
    // Full renderSafe() upgrade (KaTeX / mermaid / think blocks) per bubble.
    // Eager for ALL bubbles was the v1 behavior: fine for short histories, but
    // a 100+-bubble conversation paid the entire upgrade cost on every panel
    // open. IntersectionObserver-driven: upgrade when the bubble nears the
    // scrollport (rootMargin pre-renders ahead of scroll). jsdom has no
    // IntersectionObserver → eager fallback keeps tests and old behavior.
    const runUpgrade = async ({ el, rawContent, figs, providerLabel, recoveredSteps }) => {
      const html = await renderSafe(rawContent);
      // 气泡替换事务（单点）：嵌套卡 capture→reinsert；同步渲染缺块时暂落
      // 气泡后的卡 moveSiblings 移回真实锚点；decorate 重跑全部装饰（C3 单一
      // 收尾 + .msg-actions 重建 + 铭牌）；最后对最终渲染重建引文高亮。
      await swapBubbleContent(el, () => { el.innerHTML = html; }, {
        moveSiblings: true,
        decorate: () => {
          if (recoveredSteps) showRecoveredInterruption(el, recoveredSteps);
          finishBubble(el); // innerHTML 重建后全部装饰重跑（C3 单一收尾）
          decorateFigureRefs(el, figs);
          // el.innerHTML above wipes out the .msg-actions row appended during the
          // sync pass (it's a child of el, not a sibling) — re-add it here.
          // addMsgActions is idempotent (no-ops if .msg-actions already present),
          // but since innerHTML just destroyed the old one, this always re-creates it.
          addMsgActions(el, () => rawContent);
          addProviderChip(el, providerLabel);
        },
      });
    };
    if (typeof IntersectionObserver !== 'function') {
      showHistoryUpgradeIndicator();
      Promise.all(asyncUpgrades.map(runUpgrade)).finally(hideHistoryUpgradeIndicator);
    } else {
      const byEl = new Map(asyncUpgrades.map((j) => [j.el, j]));
      let inFlight = 0;
      historyUpgradeIO = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          historyUpgradeIO.unobserve(entry.target);
          const job = byEl.get(entry.target);
          if (!job || job._started) continue;
          job._started = true;
          inFlight++;
          runUpgrade(job).finally(() => {
            inFlight--;
            if (inFlight === 0) hideHistoryUpgradeIndicator();
          });
        }
      }, { root: messagesEl, rootMargin: '1200px 0px' });
      showHistoryUpgradeIndicator(); // covers the initially-visible bubbles' upgrade gap
      for (const job of asyncUpgrades) historyUpgradeIO.observe(job.el);
    }
  }
  return { historyHasCharts, historyHasPdf, historyChartLangs: [...historyChartLangs] };
}

// ═══════════════════════════════════════════════════════════════════════════════
// ─── Feature: Font size / font family ──────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════════
function applyFontSize(px) {
  document.documentElement.style.setProperty('--msg-font-size', px + 'px');
  // 已渲染的图按新字号重排（延迟防抖；设置初始化时没有图 = no-op）。
  refreshMermaidDiagrams();
}

// 「正文字体」设置（设置页 fontFamily: system/serif/mono）：写 --msg-font-family
// 供 .msg.user/.msg.assistant 消费；图形渲染经 render.js panelFontFamily() 读同
// 一变量跟手。'system' 移除内联值，落回 :root 的 CSS 默认（= body 同款栈）。
function applyFontFamily(key) {
  const stack = msgFontStackOf(key);
  if (stack) document.documentElement.style.setProperty('--msg-font-family', stack);
  else document.documentElement.style.removeProperty('--msg-font-family');
  // mermaid 的布局按字体宽度算：已渲染的图必须跟着设置重排（其余 SVG 渲染器
  // 下次渲染即跟手，mermaid 是唯一有异步布局缓存的）。
  refreshMermaidDiagrams();
}


// ═══════════════════════════════════════════════════════════════════════════════
// ─── Feature: Image lightbox ──────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════════
function showImageLightbox(src, alt) {
  // <dialog>（top-layer）：Esc/焦点陷阱/置顶免费获得，替代手写 keydown 监听。
  // jsdom 无 showModal → open 属性兜底（CSS 里有 :not([open]) 守卫）。
  const dlg = document.createElement('dialog');
  dlg.className = 'lightbox-overlay';
  const img = document.createElement('img');
  img.className = 'lightbox-img';
  img.src = src;
  img.alt = alt || '';
  const closeBtn = document.createElement('button');
  closeBtn.className = 'lightbox-close';
  closeBtn.innerHTML = ICONS.close;
  const dismiss = () => { try { dlg.close?.(); } catch (_) {} dlg.remove(); };
  closeBtn.addEventListener('click', dismiss);
  dlg.appendChild(img);
  dlg.appendChild(closeBtn);
  // Cursor-anchored pan/zoom (2026-10-17 motion pass, CDS physics). A drag
  // that ends over the backdrop fires a trailing click on the dialog — the
  // zoom handle remembers it so it can't dismiss the viewer mid-pan.
  const zoom = attachLightboxZoom(img, dlg);
  dlg.addEventListener('click', (e) => { if (e.target === dlg && !zoom.consumeDraggedClick()) dismiss(); });
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); dlg.close(); });
  dlg.addEventListener('close', () => dlg.remove());
  document.body.appendChild(dlg);
  if (typeof dlg.showModal === 'function') dlg.showModal();
  else dlg.setAttribute('open', '');
}
