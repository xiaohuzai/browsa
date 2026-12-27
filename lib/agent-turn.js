// lib/agent-turn.js — shared turn-shape + image caps for the FIXED AGENT
// providers (bridge / opencode). This is the deliberately COMMON layer: both
// providers send only the user's turn (the agent keeps its own transcript),
// so the trailing-page-context walk, the image collection, and the image
// size limits are identical for both and live here — one implementation, no
// drift. Provider-specific wire details stay in their own clients
// (lib/bridge-client.js, lib/opencode-client.js); pure LLM message assembly
// stays in message-builder.js.

import { FENCE_INDEX, SHARED_RENDER_RULES } from './prompt-assembly.js';
import { AGENT_TURN_MAX_IMAGES, AGENT_TURN_IMAGE_BUDGET_CHARS, isAgentImageUrl, pickTurnImages, imageAnchorNote } from './image-budget.js';
import { formatStepsForTurn, walkTrailingPageContext, imagePartUrl } from './message-builder.js';
import { recoveredStepMetadata } from './tool-call-id.js';

// ─── Image caps ──────────────────────────────────────────────────────────────
// Both fixed agent providers carry a turn's images as URL strings — the bridge
// as /turns' `images` array (daemon cap: ≤8, bounded by its 4MB JSON body
// cap), opencode as prompt `files` attachments ({uri} data: URLs, verified
// live on 1.18.29 to reach the model). browsa pre-applies the shared limits
// here so an over-budget turn degrades to "text + a note" instead of a 4xx
// killing the whole turn. The budget counts raw URL string chars (a data
// URL's base64 ≈ 4/3 of its binary size), leaving ~1MB of the bridge's 4MB
// body for the turn text and JSON overhead.
//
// The caps + helpers now live in lib/image-budget.js (neutral — the LLM legs
// apply the same limits); re-exported here so existing consumers/tests keep
// importing them from agent-turn.js.
export { AGENT_TURN_MAX_IMAGES, AGENT_TURN_IMAGE_BUDGET_CHARS, isAgentImageUrl, pickTurnImages };

/** Combine a built turn text with its capped image list: drops over-budget
 * images and appends a note when any were dropped, so the agent knows images
 * existed and were omitted (model-facing, like the attach directive). The
 * surviving images are anchored as [图N] (imageAnchorNote) so「这张图」resolves
 * to THIS turn's attachments — agent transcripts keep older images as pixels
 * and would otherwise answer about them (user-reported 2026-09-25). */
export function withTurnImages(text, images) {
  const picked = pickTurnImages(images);
  const anchor = imageAnchorNote(picked.images.length);
  const note = picked.dropped
    ? `\n\n（注：另有 ${picked.dropped} 张图片因超出单条消息大小上限未能随附。）`
    : '';
  return { text: text + (anchor ? '\n\n' + anchor : '') + note, images: picked.images };
}

// ─── Turn shape ──────────────────────────────────────────────────────────────

/** Build the single turn for a fixed agent provider. Returns `{text, images}`.
 *
 * Sends ONLY the user's turn (the agent keeps its own transcript — full-
 * history resend would fight the agent's own context management). Page
 * context is the exception: it lives only in browsa's local history and the
 * agent has never seen it, so the trailing run of page-context user turns IS
 * forwarded (one attach = one turn; consecutive attaches before a question
 * are forwarded together). Later questions rely on the agent retaining that
 * turn in its own session transcript.
 * Interleaved text parts (图文交错条目) are ALL joined — taking only the
 * first segment silently drops the body (squilla lesson, 2026-09-01).
 *
 * `opts.backfill` (provider-switch continuation): prepends the conversation
 * recorded BEFORE the trailing page-context run as a plain text transcript
 * (buildAgentBackfill) — used when the user switched to this agent
 * mid-conversation and chose "carry the conversation over". One-shot: the
 * agent's transcript holds it from this turn on, so continuation/rewrite
 * legs never pass it.
 *
 * `images` collects the current turn's own images (msg.images) FIRST (so
 * budget pressure drops stale attach figures before fresh pastes), then the
 * image_url parts of the trailing page-context run in attach order
 * (screenshots / PDF figures / video keyframes — the agent has never seen
 * those either). Exported for unit tests. */
export function buildAgentTurn(msg, history, opts = {}) {
  const parts = [];
  const { contexts, entries } = walkTrailingPageContext(history);
  const runLen = contexts.length; // trailing page-context entries consumed
  const runImages = [];
  for (const m of entries) {
    if (!Array.isArray(m.content)) continue;
    // image_url parts of this attach entry, in entry order — entries come
    // oldest-first, so push preserves attach order. 解包走单点 imagePartUrl
    // （2026-11-03 审计）：旧手写 `typeof p.image_url?.url === 'string'` 漏掉 legacy
    // 扁平部件 {type:'image_url', image_url:'data:…'}（旧存储条目仍有）→ agent 腿
    // 静默丢图只留锚点。imagePartUrl 收录全部形状，与 LLM 腿同源。
    const entryImages = m.content
      .filter(p => p?.type === 'image_url')
      .map(p => imagePartUrl(p))
      .filter(Boolean);
    if (entryImages.length) runImages.push(...entryImages);
  }
  if (contexts.length) {
    // Tell the agent the content is attached locally, so it answers from it
    // instead of habitually fetching the URL itself.
    contexts.push('（注：以上是用户已在本地附加的完整页面内容——含全部文字与截图，回答时直接基于它，不要重新访问或抓取该 URL。）');
    parts.push(...contexts);
  }
  if (opts.backfill) {
    const transcript = buildAgentBackfill((history || []).slice(0, (history?.length || 0) - runLen));
    if (transcript) {
      parts.unshift(transcript);
    }
  }
  if (msg?.userText) parts.push(msg.userText);
  return {
    text: parts.join('\n\n'),
    images: [...(Array.isArray(msg?.images) ? msg.images : []), ...runImages],
  };
}

// ─── Provider-switch backfill ────────────────────────────────────────────────
// An agent provider only ever receives the user's turn (+ trailing page
// context) — its own transcript holds the rest of the conversation. When the
// user switches to an agent from another provider mid-conversation, that
// transcript starts empty and the agent is deaf to everything discussed
// before the switch. The sidepanel offers a choice (carry the conversation /
// new session); "carry" = this transcript prepended to the FIRST turn sent
// to the agent (one-shot, see buildAgentTurn's opts.backfill).

const BACKFILL_MAX_CHARS = 200_000;

/** Render a history slice as a plain text transcript (用户/助手 turns) for
 * agent-switch backfill. Image parts become a marker (text transcript —
 * images themselves ride future turns as usual). Keeps the TAIL when over
 * the cap (recent turns matter most). Returns '' when the slice has no
 * renderable turns. Exported for unit tests. */
export function buildAgentBackfill(history) {
  if (!Array.isArray(history) || !history.length) return '';
  const lines = [];
  for (const m of history) {
    if (m?.role !== 'user' && m?.role !== 'assistant') continue;
    let text = '';
    let hasImage = false;
    if (typeof m.content === 'string') text = m.content;
    else if (Array.isArray(m.content)) {
      text = m.content
        .filter(p => p?.type === 'text' && typeof p.text === 'string')
        .map(p => p.text).join('\n');
      hasImage = m.content.some(p => p?.type === 'image_url');
    }
    text = (text || '').trim();
    const recovery = recoveredStepMetadata(m);
    const recoveredWithoutText = !!recovery;
    if (!text && !recoveredWithoutText) continue;
    // The provider label matters here: "assistant:" alone hides that a
    // DIFFERENT agent (or a plain LLM) produced that half of the thread.
    const providerLabel = recovery?.providerLabel ?? m.providerLabel;
    const who = m.role === 'user' ? '用户' : (providerLabel ? `助手（${providerLabel}）` : '助手');
    let line = recoveredWithoutText ? `${who}（该回合已中断）` : `${who}：${text}${hasImage ? '（附图，未随记录转发）' : ''}`;
    // What that turn actually DID. Without this the new agent reads "I fixed
    // it" and cannot name the file — the hole the ledger exists to close
    // (情形 2/3 of the Orca study).
    const steps = formatStepsForTurn(m.steps, recoveredWithoutText ? { pendingLabel: 'outcome unknown' } : undefined);
    if (steps) line += `\n[该回合执行过]\n${steps}`;
    lines.push(line);
  }
  if (!lines.length) return '';
  let transcript = lines.join('\n\n');
  if (transcript.length > BACKFILL_MAX_CHARS) {
    transcript = '（更早的对话已省略）\n\n' + transcript.slice(transcript.length - BACKFILL_MAX_CHARS);
  }
  return `以下是切换对话对象之前的聊天记录，供接续上下文：\n\n${transcript}`;
}

/** Whether switching to this provider/endpoint needs the "carry the
 * conversation / new session" prompt: only when the target is an agent
 * provider AND there is a previous reply AND it came from a DIFFERENT
 * provider/endpoint. Switching to an LLM never prompts (LLMs receive full
 * history every turn — context is inherently continuous); re-selecting the
 * same agent endpoint doesn't either (its own transcript already holds the
 * thread). Pure; exported for unit tests. */
export function agentSwitchNeedsPrompt({ currentIsAgent, currentKey, lastKey }) {
  if (!currentIsAgent || !lastKey) return false;
  return currentKey.name !== lastKey.name || currentKey.model !== lastKey.model;
}

/** Appended to the FIRST turn of an agent-provider session (opencode /
 * agent-bridge / squilla). These agents never receive background.js's
 * CAPABILITY_HINTS (they run their own pipelines and system prompts —
 * injecting those as user content was rejected as boundary pollution), so the
 * panel's rendering contract rides in the turn text itself. First-turn-only:
 * the agent's server-side transcript retains it for the rest of the thread.
 *
 * MAINTENANCE (2026-09-28 起): the rendering contract is NOT kept here — it
 * lives in prompt-assembly.js's CAPABILITY_HINTS_ENTRIES and is reused
 * verbatim via SHARED_RENDER_RULES (byte-identical with the LLM channel's
 * CAPABILITY_HINTS; the shared-entry assertion in
 * test/lib-agent-turn.test.mjs is the guard). Only the framing + file clause
 * are channel-specific: chat's "never create HTML files or write files to
 * disk" is an ANTI-instruction for tool-bearing agents (file I/O is their
 * job), so it becomes "do not write diagram files to disk" here. Adding a
 * renderer = edit FENCE_INDEX + the shared entries once.
 * History: before 2026-09-28 this hint hand-mirrored CAPABILITY_HINTS and
 * drifted twice — ```nn a day late (agents said "there is no NN format"),
 * and the math rule was never mirrored at all (agents wrote formulas as
 * backtick code pills, 2026-09-28 field report). */
export const AGENT_RENDER_HINT =
  '[browsa rendering hints] The user reads your reply in the browsa side panel, which renders fenced code blocks live: ' +
  FENCE_INDEX +
  ' — output them as inline fenced blocks in the reply itself, do not write diagram files to disk. ' +
  SHARED_RENDER_RULES;
export function withAgentRenderHints(text, isFirstTurn) {
  return isFirstTurn ? `${text}\n\n${AGENT_RENDER_HINT}` : text;
}

// Link cancellation only for the lifetime of this turn. In particular an
// expired OpenCode listener must never interrupt a later prompt in the same
// session. Register before POST, but don't interrupt for a never-started turn.
export async function runAgentStream(options, run, interrupt) {
  const { signal } = options;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const controller = new AbortController();
  const onAbort = () => {
    // Do not forward string reasons: fetch must reject with AbortError.
    controller.abort();
    interrupt?.(options);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await run(options, controller);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    controller.abort();
  }
}
