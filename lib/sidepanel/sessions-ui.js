// lib/sidepanel/sessions-ui.js — sessions drawer (list/rename/export/delete/load),
// extracted verbatim from sidepanel.js (Phase 3 of the modularization
// refactor).
//
// A few functions here (loadSession) need to reach back into sidepanel.js-
// owned state (the active stream controller, renderHistory, the pending
// image-attachment strip) — those are injected once via initSessionsUI()
// from sidepanel.js's init(), rather than imported back from sidepanel.js
// (which would create a module cycle).

import { PAGE_CONTEXT_PREFIX } from '../constants.js';
import { getActiveSessionId, getHistory } from '../storage.js';
import { t, uiLocale } from '../i18n.js';
import { ICONS } from './icons.js';
import { $, escM, _copyText, showToast, showConfirmDialog, sendMessage, isImeComposing, initArrowNav } from './ui-utils.js';

let _deps = {
  isStreaming: () => false, stopWatchingStream: () => {}, getTabId: () => null, resumeInFlight: () => {},
  renderHistory: async () => {}, scrollToBottom: () => {}, clearPendingImages: () => {},
  getAgentSessionInfo: async () => null, clearDetailThreads: () => {},
};
export function initSessionsUI(deps) {
  _deps = { ..._deps, ...deps };
}

function relativeTime(ts) {
  const diffMs = Date.now() - ts;
  const s = Math.floor(diffMs / 1000);
  if (s < 60) return _msg('relJustNow', 'just now');
  // 相对时间走 Intl（U11）：英文字面模板让中文界面也显示 "3h ago"。
  const rtf = new Intl.RelativeTimeFormat(uiLocale(), { numeric: 'auto' });
  const m = Math.floor(s / 60);
  if (m < 60) return rtf.format(-m, 'minute');
  const h = Math.floor(m / 60);
  if (h < 24) return rtf.format(-h, 'hour');
  const d = Math.floor(h / 24);
  if (d < 30) return rtf.format(-d, 'day');
  return new Date(ts).toLocaleDateString(uiLocale(), { month: 'short', day: 'numeric' });
}

// Lazily resolved so we're guaranteed the DOM is ready when first used.
export function getSessionsDrawer() { return document.getElementById('sessions-drawer'); }

let _sessionsBackdrop = null;
function getOrCreateBackdrop() {
  if (!_sessionsBackdrop) {
    _sessionsBackdrop = document.createElement('div');
    _sessionsBackdrop.className = 'sessions-backdrop';
    _sessionsBackdrop.addEventListener('click', closeSessionsDrawer);
    document.body.appendChild(_sessionsBackdrop);
  }
  return _sessionsBackdrop;
}

let _sessionsFilter = '';
let _renameClickTimer = null; // debounce: distinguish single-click-load from double-click-rename
let _sessionsRenderGen = 0;   // generation counter: cancel stale concurrent renders
let _searchDebounceTimer = null;
let _drawerReturnFocus = null; // element to refocus when the drawer closes

// 跨入口接力（2026-10-01）：抽屉头部下方的「Agent 会话」行——当前 provider 在
// agent 侧的服务端会话 ID（可复制），让用户能在 agent 自己的 web UI / CLI 里
// 找到同一会话接着干。会话已由后台自动命名为「browsa：<首条用户文字>」（Hermes
// 先行），这里同时让 ID 可核对。非 agent provider / 尚无会话 → 整行隐藏。
export async function renderAgentSessionLine() {
  const el = document.getElementById('agent-session-line');
  if (!el) return;
  const gen = _sessionsRenderGen;
  let info = null;
  try { info = await _deps.getAgentSessionInfo(); } catch { info = null; }
  if (_sessionsRenderGen !== gen) return;
  if (!info?.id) { el.hidden = true; el.innerHTML = ''; return; }
  const short = info.id.length > 18 ? `${info.id.slice(0, 8)}…${info.id.slice(-6)}` : info.id;
  el.innerHTML = `<span class="agent-session-label">${escM(t('agentSessionLabel', 'Agent session'))}</span>` +
    `<code class="agent-session-id" title="${escM(info.id)}">${escM(short)}</code>` +
    `<button type="button" class="agent-session-copy iconbtn" data-i18n-title="agentSessionCopy" title="${escM(t('agentSessionCopy', 'Copy session ID'))}" aria-label="${escM(t('agentSessionCopy', 'Copy session ID'))}">${ICONS.copy || '⧉'}</button>`;
  el.hidden = false;
  el.querySelector('.agent-session-copy')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    try {
      // _copyText resolves (not truthy-returns) on success — completion IS the signal.
      await _copyText(info.id);
      btn.classList.add('copied');
      const prev = btn.innerHTML;
      btn.innerHTML = '✓';
      setTimeout(() => { btn.innerHTML = prev; btn.classList.remove('copied'); }, 1200);
    } catch {
      showToast(t('agentSessionCopyFailed', 'Copy failed'), 'error');
    }
  });
}

export function openSessionsDrawer() {
  const el = getSessionsDrawer();
  if (!el) return;
  el.hidden = false;
  // NO aria-modal without modal behavior: the drawer has a backdrop but no
  // inert/focus-trap, so the claim would lie to screen readers (they'd hide
  // the still-navigable background). role=dialog + focus move + Esc-to-close
  // stay. Same one-principle pass as the transcript drawer (2026-09-30):
  // only true modals — the native <dialog>s from openPanelDialog, whose
  // modal semantics the platform supplies — claim it.
  _drawerReturnFocus = document.activeElement;
  getOrCreateBackdrop().classList.add('active');
  // Reset search filter and clear the input each time drawer opens
  _sessionsFilter = '';
  const searchEl = el.querySelector('.sessions-search');
  if (searchEl) searchEl.value = '';
  renderSessionsList();
  // The drawer is role=dialog; move focus into it so keyboard users aren't left
  // tabbing through the obscured page behind it.
  setTimeout(() => { el.querySelector('.sessions-search')?.focus(); }, 0);
}

export function onSessionSearch(e) {
  _sessionsFilter = e.target.value;
  clearTimeout(_searchDebounceTimer);
  _searchDebounceTimer = setTimeout(renderSessionsList, 200);
}

export function closeSessionsDrawer() {
  ++_sessionsRenderGen; // ignore replies already in flight
  const el = getSessionsDrawer();
  if (el) el.hidden = true;
  if (_sessionsBackdrop) _sessionsBackdrop.classList.remove('active');
  clearTimeout(_renameClickTimer);   // cancel any pending single-click load
  _renameClickTimer = null;
  clearTimeout(_searchDebounceTimer); // cancel pending search render on close
  _searchDebounceTimer = null;
  // Return focus to whatever opened the drawer.
  try { _drawerReturnFocus?.focus?.(); } catch (_) {}
  _drawerReturnFocus = null;
}

// Localized string — 统一走共享 i18n（2026-10-01）：私有 chrome.i18n-only 副本
// 绕过应用内语言覆盖字典（transcript-drawer 同款迁移；本文件内部此前还混用
// 共享 t 与私有 _msg 两种）。委托保留以少动调用点。
function _msg(key, fallback) {
  return t(key, fallback);
}

const TIME_BUCKETS = [
  { id: 'today', labelKey: 'sessionsToday', fallback: 'Today' },
  { id: 'yesterday', labelKey: 'sessionsYesterday', fallback: 'Yesterday' },
  { id: 'week', labelKey: 'sessionsWeek', fallback: 'This week' },
  { id: 'earlier', labelKey: 'sessionsEarlier', fallback: 'Earlier' },
];

export async function renderSessionsList() {
  const listEl = $('sessions-list');
  // ↑/↓ jumps between session rows. The FOCUSABLE element is the inner
  // `.session-item-body` (tabIndex=0), not the row wrapper — targeting the
  // wrapper made rows.indexOf(activeElement) always -1 and the feature a
  // no-op (plus a listener leak on every render; initArrowNav is idempotent
  // per container now).
  initArrowNav(listEl, '.session-item-body');
  if (!listEl) return;
  const gen = ++_sessionsRenderGen;
  // 「Agent 会话」行随列表一起刷新（开抽屉/抽屉开着时回合完成/清历史都走到这里）。
  await renderAgentSessionLine();
  if (_sessionsRenderGen !== gen) return;
  // Search runs server-side (GET_SESSIONS q): names AND message content,
  // pinned-first ordering included. The drawer never sees full histories.
  const q = _sessionsFilter.trim();
  const res = await sendMessage({ type: 'GET_SESSIONS', q });
  // Bail out if a newer call has already started (prevents duplicate items from concurrent renders)
  if (_sessionsRenderGen !== gen) return;
  if (!res?.ok) {
    showToast(res?.error || _msg('unknownError', 'unknown error'), 'error');
    return;
  }
  const sessions = res?.data?.sessions || [];
  listEl.innerHTML = '';

  if (!sessions.length) {
    listEl.innerHTML = `<div class="sessions-empty">${q ? _msg('sessionsNoMatch', 'No sessions match your search.') : `${_msg('sessionsEmpty', 'No saved sessions yet.')}<br>${_msg('sessionsEmptyHint', 'Start a new session to archive this conversation.')}`}</div>`;
    return;
  }

  // With an active search, bucket headers are noise — show one flat result
  // list. Without, pinned sessions float above the time buckets.
  const searching = q.length > 0;
  let groups;
  if (searching) {
    groups = [{ label: '', items: sessions }];
  } else {
    // Compute local calendar boundaries once per render. A DST transition
    // can make yesterday 23 or 25 hours long.
    const now = new Date();
    const midnight = daysAgo => new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo).getTime();
    const today = midnight(0), yesterday = midnight(1), week = midnight(6);
    const buckets = { pinned: [], today: [], yesterday: [], week: [], earlier: [] };
    for (const session of sessions) {
      const ts = session.createdAt;
      const key = session.pinned ? 'pinned' : ts >= today ? 'today'
        : ts >= yesterday ? 'yesterday' : ts >= week ? 'week' : 'earlier';
      buckets[key].push(session);
    }
    groups = [{ label: _msg('pinnedGroupLabel', 'Pinned'), items: buckets.pinned }];
    for (const b of TIME_BUCKETS) {
      groups.push({ label: _msg(b.labelKey, b.fallback), items: buckets[b.id] });
    }
  }

  for (const g of groups) {
    if (!g.items.length) continue;
    if (g.label && groups.length > 1) {
      const head = document.createElement('div');
      head.className = 'sessions-group-label';
      head.textContent = g.label;
      listEl.appendChild(head);
    }
    for (const s of g.items) listEl.appendChild(createSessionRow(s));
  }
}

/** Build one session row (pin/export/delete + dblclick-rename + click-load). */
function createSessionRow(s) {
  const item = document.createElement('div');
  item.className = 'session-item' + (s.pinned ? ' pinned' : '');
  const relTime = relativeTime(s.createdAt);
  const absTime = new Date(s.createdAt).toLocaleString(uiLocale());

  item.innerHTML = `
      <div class="session-item-body">
        <div class="session-item-name" title="${escM(_msg('dblClickRename', 'Double-click to rename'))}">${escM(s.name)}</div>
        <div class="session-item-date" title="${escM(absTime)}">${relTime}${s.contentMatch ? `<span class="session-content-hit" title="${escM(_msg('contentMatchHint', 'matched in message content'))}"></span>` : ''}${s.active ? `<span class="session-active-dot" title="${escM(_msg('sessionActiveDot', '进行中'))}"></span>` : ''}</div>
      </div>
      <div class="session-item-actions">
        <button class="session-rename-btn" title="${escM(_msg('renameSession', 'Rename session'))}" aria-label="${escM(_msg('renameSession', 'Rename session'))}" data-id="${s.id}">${ICONS.edit}</button>
        <button class="session-pin-btn${s.pinned ? ' active' : ''}" title="${s.pinned ? escM(_msg('unpinSession', 'Unpin')) : escM(_msg('pinSession', 'Pin'))}" data-id="${s.id}">${ICONS.pin}</button>
        <button class="session-export-btn" title="${escM(_msg('exportMarkdown', 'Export as Markdown'))}" data-id="${s.id}"><svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12m-5-5 5 5 5-5M5 16v5h14v-5"/></svg></button>
        ${s.pinned ? '' : `<button class="session-del-btn" title="${escM(_msg('deleteSession', 'Delete session'))}" data-id="${s.id}">${ICONS.trash}</button>`}
      </div>`;

  // Click body → load session; double-click name → rename.
  // A double-click fires two click events before dblclick — debounce
  // the click so we can cancel it when dblclick arrives.
  const nameEl = item.querySelector('.session-item-name');
  const bodyEl = item.querySelector('.session-item-body');
  item.querySelector('.session-rename-btn').addEventListener('pointerdown', (e) => {
    // Clicking the same edit action again should keep the active input;
    // moving focus to its button would otherwise commit on blur first.
    if (bodyEl.querySelector('.session-rename-input')) e.preventDefault();
  });
  item.querySelector('.session-rename-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    clearTimeout(_renameClickTimer);
    _renameClickTimer = null;
    const existing = bodyEl.querySelector('.session-rename-input');
    if (existing) { existing.focus(); return; }
    startSessionRename(nameEl, s);
  });
  // 键盘可达（U1）：行主体此前是 div+click/dblclick，键盘用户无法加载或
  // 重命名任何会话。Enter/Space=加载（同点击），F2=重命名（同双击）。
  bodyEl.tabIndex = 0;
  bodyEl.setAttribute('role', 'button');
  bodyEl.addEventListener('keydown', (e) => {
    if (e.target.closest('input, textarea, select, button')) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      loadSession(s.id, s.name);
    } else if (e.key === 'F2') {
      e.preventDefault();
      startSessionRename(nameEl, s);
    }
  });
  bodyEl.addEventListener('click', (e) => {
    // 编辑控件内的点击不是「选择会话」——重命名输入框里点一下调整光标，
    // 否则会冒泡到这里的 else 分支立刻 loadSession，把进行中的重命名丢掉。
    if (e.target.closest('input, textarea, select, button')) return;
    if (e.target.closest('.session-item-name')) {
      clearTimeout(_renameClickTimer);
      _renameClickTimer = setTimeout(() => loadSession(s.id, s.name), 220);
    } else {
      // Clear any pending name-click timer so we don't double-load
      clearTimeout(_renameClickTimer);
      _renameClickTimer = null;
      loadSession(s.id, s.name);
    }
  });
  nameEl.addEventListener('dblclick', (e) => {
    clearTimeout(_renameClickTimer); // cancel the pending single-click load
    e.stopPropagation();
    startSessionRename(nameEl, s);
  });

  // Pin / unpin — toggles immediately, no confirm (reversible by design).
  item.querySelector('.session-pin-btn').addEventListener('click', async (e) => {
    e.stopPropagation();
    const res = await sendMessage({ type: 'PIN_SESSION', id: s.id, pinned: !s.pinned });
    if (!res?.ok) {
      showToast(res?.error || _msg('unknownError', 'unknown error'), 'error');
      return;
    }
    renderSessionsList();
  });

  // Export button
  item.querySelector('.session-export-btn').addEventListener('click', async (e) => {
    e.stopPropagation();
    await exportSession(s.id, s.name);
  });

  // Delete — two-step arm instead of a confirm dialog: first click turns the
  // row's delete into red for 2s ("sure?" state), a second click commits.
  // Ctrl/Cmd+click skips the arming step like Cherry Studio does. Pinned
  // rows simply have no delete button (see innerHTML above).
  const delBtn = item.querySelector('.session-del-btn');
  if (delBtn) {
    let armed = false;
    let disarmTimer = null;
    const disarm = () => {
      armed = false;
      clearTimeout(disarmTimer);
      disarmTimer = null;
      delBtn.classList.remove('armed');
      delBtn.title = _msg('deleteSession', 'Delete session');
    };
    delBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!(e.ctrlKey || e.metaKey) && !armed) {
        armed = true;
        delBtn.classList.add('armed');
        delBtn.title = _msg('deleteArmedHint', 'Click again to delete');
        disarmTimer = setTimeout(disarm, 2000);
        return;
      }
      clearTimeout(disarmTimer);
      const ok = true; // already confirmed by the two-step arm
      if (!ok) return;
      const res = await sendMessage({ type: 'DELETE_SESSION', id: s.id });
      if (!res?.ok) {
        disarm();
        showToast(res?.error || _msg('unknownError', 'unknown error'), 'error');
        return;
      }
      showToast(_msg('sessionDeleted', 'Session deleted'), 'success');
      renderSessionsList();
    });
  }
  return item;
}

/** Inline rename: replaces name text with an input field. */
function startSessionRename(nameEl, session) {
  // A blur commit may have started a list refresh just before another row
  // begins editing. Keep its queued response from replacing this editor.
  ++_sessionsRenderGen;
  const editGen = _sessionsRenderGen;
  const oldName = nameEl.textContent;
  const input = document.createElement('input');
  input.className = 'session-rename-input';
  input.value = oldName;
  nameEl.replaceWith(input);
  input.focus();
  input.select();

  let done = false; // prevent double-commit (Enter fires blur on DOM removal)
  const commit = async () => {
    if (done) return;
    done = true;
    const newName = input.value.trim() || oldName;
    if (newName !== oldName) {
      // Blur can submit before a keyboard activation of the edit button.
      // Freeze this editor until the result arrives so later typing cannot
      // be silently discarded by the done guard or an older save response.
      const renameBtn = input.closest('.session-item')?.querySelector('.session-rename-btn');
      input.disabled = true;
      if (renameBtn) renameBtn.disabled = true;
      let res;
      try {
        res = await sendMessage({ type: 'RENAME_SESSION', id: session.id, name: newName });
      } finally {
        if (renameBtn) renameBtn.disabled = false;
      }
      if (!res?.ok) {
        input.replaceWith(nameEl);
        showToast(res?.error || _msg('unknownError', 'unknown error'), 'error');
        return;
      }
      session.name = newName.slice(0, 80); // storage.renameSession applies the same name limit
      nameEl.textContent = session.name;
      showToast(_msg('sessionRenamed', 'Session renamed'), 'success');
    }
    input.replaceWith(nameEl);
    if (_sessionsRenderGen === editGen) renderSessionsList();
  };
  const cancel = () => {
    if (done) return;
    done = true;
    input.replaceWith(nameEl);
    if (_sessionsRenderGen === editGen) renderSessionsList();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !isImeComposing(e)) { e.preventDefault(); commit(); }
    // stopPropagation: the global shortcut chain closes the sessions drawer
    // on Escape — cancelling the RENAME must not also close the drawer
    // (msg-search/transcript already fence their Esc the same way).
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
  });
  input.addEventListener('blur', commit); // normal click-away: save
}

/** Export a saved session as a Markdown file. */
async function exportSession(id, name) {
  const res = await sendMessage({ type: 'GET_SESSION_FULL', id });
  const session = res?.data?.session;
  if (!session) { showToast(_msg('sessionExportFailed', 'Could not load session'), 'error'); return; }

  const slug = (name || 'session').replace(/[^a-zA-Z0-9\u4e00-\u9fff]+/g, '-').slice(0, 40);
  const dateStr = new Date().toISOString().slice(0, 10);

  // Markdown export
  const history = session.history || [];
  const lines = [
    `# ${session.name}`,
    `*Exported: ${new Date().toLocaleString(uiLocale())}*`,
    ''
  ];
  for (const m of history) {
    if (m.role === 'user') {
      // Normalize content: extract text from array messages (image+text combos)
      let content;
      if (typeof m.content === 'string') {
        content = m.content;
      } else if (Array.isArray(m.content)) {
        // 多模态条目导出全部文本部件（含 input_text）——「首部件 only」在
        // renderHistory/重发路径修过（图后文字全丢，2026-10-01 审计），导出
        // 路径是最后一个漏网。
        const textPart = m.content
          .filter(p => p?.type === 'text' || p?.type === 'input_text')
          .map(p => p.text).filter(Boolean).join('\n');
        const hasImage = m.content.some(p => p.type === 'image_url');
        content = textPart || (hasImage ? '*(image)*' : null);
      }
      if (!content) continue;
      if (content.startsWith(PAGE_CONTEXT_PREFIX)) {
        const urlLine = content.split('\n').find(l => l.startsWith('URL:')) || '';
        lines.push(`---\n\n*(page context${urlLine ? ' — ' + urlLine.slice(4).trim() : ''})*\n`);
        continue;
      }
      lines.push(`## User\n\n${content}\n`);
    } else if (m.role === 'assistant') {
      lines.push(`## Assistant\n\n${m.content}\n`);
    }
  }

  const blob = new Blob([lines.join('\n')], { type: 'text/markdown; charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `browsa-${slug}-${dateStr}.md`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  showToast(_msg('sessionExported', 'Session exported'), 'success');
}

/** Clear all saved sessions with confirmation. */
export async function clearAllSessions() {
  const ok = await showConfirmDialog({
    title: _msg('clearAllTitle', 'Clear all sessions'),
    message: _msg('clearAllMsg', 'Delete all saved sessions? This cannot be undone.'),
    confirmLabel: _msg('clearAllConfirm', 'Clear all'),
    danger: true
  });
  if (!ok) return;
  const res = await sendMessage({ type: 'CLEAR_ALL_SESSIONS' });
  if (!res?.ok) {
    showToast(res?.error || _msg('unknownError', 'unknown error'), 'error');
    return;
  }
  showToast(_msg('sessionsCleared', 'All sessions cleared'), 'success');
  renderSessionsList();
}

export async function loadSession(id, name) {
  // Clicking the row of the conversation that is ALREADY active must be a
  // no-op. The old path saved, reloaded identical history, and called
  // clearDetailThreads() — silently deleting every open 追问 card (and
  // aborting an in-flight subchat) for a normal click in the drawer.
  const activeIdNow = await getActiveSessionId();
  if (activeIdNow && activeIdNow === id) {
    closeSessionsDrawer();
    return;
  }
  // Auto-save current conversation before switching. 会话归属：当前对话若已
  // 归属于某个保存的会话（activeSessionId），带上 id 让后台原地写回——否则
  // 每点一次历史清单就会 fork 一份副本，列表越点越多；只有全新对话才归档
  // 为新条目（id 缺省时的原行为）。
  //
  // 在途回复不取消（2026-09-24，用户报告「AI 还在 thinking 一切换就全没了」）：
  // 转后台 + 停止观看，回复完成后按来源会话写回它的快照（chat-handler 的
  // persistTurnEntry）。此前切换即取消，thinking 烧几分钟的回复直接蒸发。
  const history = await getHistory();
  const hasMessages = Array.isArray(history) && history.some(m => m.role === 'user' || m.role === 'assistant');
  const wasStreaming = _deps.isStreaming();
  let savedId = '';
  if (hasMessages) {
    const activeId = await getActiveSessionId();
    const saveRes = await sendMessage({ type: 'SAVE_SESSION', id: activeId || undefined });
    savedId = saveRes?.data?.session?.id || activeId || '';
  }
  if (wasStreaming) {
    if (savedId) {
      sendMessage({ type: 'REASSIGN_STREAM_SESSION', tabId: _deps.getTabId(), sessionId: savedId }).catch(() => {});
      _deps.stopWatchingStream();
      showToast(_msg('streamMovedToBackground', '进行中的回复已转入后台，完成后写入原会话'), 'info');
    } else {
      // 来源会话没能保存（SAVE_SESSION 失败且无 activeId）——没有可路由的
      // origin，转后台会让 DONE 落回 live history，把孤儿回复漏进刚切入的
      // 会话（正是 bg 门要防的跨会话泄漏）。显式弃置：取消这一轮。
      _deps.cancelStreamDrop?.();
      showToast(_msg('streamCancelledNoOrigin', '进行中的回复已取消（原会话保存失败）'), 'error');
    }
  }
  const res = await sendMessage({ type: 'LOAD_SESSION', id });
  // 只判内层 data.ok：外层 res.ok 恒为 true（handler 没抛），混层 && 会让失败
  // 分支永不命中——点开已删会话曾假成功（toast Loaded + 挂错 activeSessionId）。
  if (!res?.data?.ok) {
    showToast(_msg('sessionLoadFailed', 'Failed to load session'), 'error');
    return;
  }
  // 归属指针由 storage.loadSession 在锁内与 history 同批落下——面板不得补写：
  // 连点两个会话时面板侧的乱序补写会把指针写回旧会话（跨会话覆盖的复活口）。
  // 追问卡/排队消息是「这段对话」的附属物：切会话后旧内容不再有效。
  _deps.clearDetailThreads?.();
  _deps.clearFollowups?.();
  ++_sessionsRenderGen; // Invalidate a pending lookup from the previous conversation.
  await renderAgentSessionLine();
  await _deps.renderHistory();
  _deps.scrollToBottom(true);
  _deps.clearPendingImages();
  _deps.resumeInFlight(); // 切回：该会话若有在途流，续接渲染（STREAM_PEEK 绑定会话）
  closeSessionsDrawer();
  showToast(`${_msg('sessionLoaded', 'Loaded')}: "${name}"`, 'success');
}
