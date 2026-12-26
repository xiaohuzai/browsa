// lib/handlers/attach-summarizer.js — auto-summarize very long page/video
// attachments before they enter history. Ported from auditing BiliNote's
// chunk-summarize-merge pipeline for long transcripts.
//
// Why this exists: an attached page/video's extracted text is stored
// verbatim as a role:'user' history entry (background.js's ATTACH_PAGE
// case), and buildMessages() re-sends the FULL history on every subsequent
// turn — so an oversized attachment isn't a one-time cost, it's resent in
// full on every message for the rest of the session, and can silently
// exceed a smaller-context provider's window (browsa's own maxTextChars
// cap defaults to 1M chars, far above what many self-hosted/local
// providers can handle).
//
// The raw attach text is never rendered in the chat bubble (the UI only
// shows a small "已附加" chip, driven by PAGE_CONTEXT_PREFIX detection, not
// by rendering `content`) — so replacing the stored entry's content after
// the fact requires zero UI changes. This lets maybeSummarizeAttachment()
// run fire-and-forget, AFTER the ATTACH_PAGE response has already been
// sent, with no "compressing..." progress UI needed.
//
// Every failure mode (provider not configured, network error, timeout,
// empty/garbage result, the entry having been removed/undone/truncated by
// the time summarization finishes) is caught and left as a silent no-op —
// the original raw entry is NEVER touched on any failure path, so the
// worst case is identical to today's already-shipped behavior (full text
// kept, resent every turn).

import * as storage from '../storage.js';
import { providerContractFor } from '../provider-capabilities.js';
import { chatStream, DEFAULT_MAX_TOKENS } from '../llm-client.js';
import { buildPageContextText, interleaveImageParts } from '../message-builder.js';
import { splitIntoMarkdownChunks } from '../markdown-chunker.js';
import { resolveChatModel } from './provider-resolver.js';

// Deliberately 100K: this is the fidelity/floor knob, not the overflow guard —
// a too-eager default would silently replace big-window users' verbatim
// attachments with digests. Overflowing anyway is handled at SEND time by
// chat-handler's context-overflow self-rescue (stub + one retry), which knows
// the request actually failed; see isContextOverflowError there.
const DEFAULT_THRESHOLD_CHARS = 100_000;
const DEFAULT_CHUNK_CHARS = 12_000;
const CHUNK_TIMEOUT_MS = 90_000;

// Compaction collapses repeated U+FFFD marks much faster than it reduces
// token cost. Preserve the default pre-compaction decision only if the
// actual recovered payload is still large. UTF-8 size is a local proxy,
// not a provider tokenizer. Explicit user limits always use final text.
const RECOVERED_PDF_BYTES = 128 * 1024;

export function shouldSummarize(text, thresholdChars, ctx) {
  if (!text) return false;
  if (thresholdChars > 0) return text.length > thresholdChars;
  if (text.length > DEFAULT_THRESHOLD_CHARS) return true;
  const saved = ctx?.recoveryCharsSaved;
  return ctx?.mode === 'pdf' && Number.isSafeInteger(saved) && saved > 0 &&
    text.length + saved > DEFAULT_THRESHOLD_CHARS &&
    new TextEncoder().encode(text).byteLength > RECOVERED_PDF_BYTES;
}

// Greedy line-respecting packing — never splits mid-line, since every
// transcript line is a "[mm:ss] text" unit that must stay intact for the
// timestamp-preservation instructions below to make sense.
export function splitIntoChunks(text, chunkSizeChars = DEFAULT_CHUNK_CHARS) {
  if (!text) return [];
  const lines = text.split('\n');
  const chunks = [];
  let current = [];
  let currentLen = 0;
  for (const line of lines) {
    const lineLen = line.length + 1; // +1 for the newline that'll rejoin it
    // A single line longer than the budget still gets pushed as its own
    // (oversized) chunk on the next iteration rather than looping forever —
    // `current.length > 0` guards against flushing an empty pending chunk.
    if (current.length > 0 && currentLen + lineLen > chunkSizeChars) {
      chunks.push(current.join('\n'));
      current = [];
      currentLen = 0;
    }
    current.push(line);
    currentLen += lineLen;
  }
  if (current.length) chunks.push(current.join('\n'));
  return chunks;
}

function isVideoMode(mode) {
  return mode === 'youtube' || mode === 'bilibili';
}

// Paper attachments (meta.paper) get research-shaped prompts: chunk summaries
// keep each section's heading + page marker so the merged digest preserves
// document structure, and the merged output keeps [Page N] anchors (the
// wasm/plain extractors stamp them) so later turns can cite page positions.
function isPaperMode(ctx) {
  return !!ctx?.meta?.paper;
}

const ATTACHMENT_PROMPTS = {
  "video": {
    "chunk": "You are compressing one segment of a long timestamped video transcript (lines formatted as \"[mm:ss] text\") so it can be used to write video notes later. Condense repetitive, filler, and low-information content, merging closely related consecutive lines into a single condensed point. CRITICAL: every point you keep MUST retain its original [mm:ss] timestamp marker exactly as written (use the earliest timestamp among lines merged into one point) — never invent, renumber, or drop timestamp brackets. Output condensed lines in the same \"[mm:ss] point\" format only — no preamble, no explanation.",
    "merge": "You are given several condensed segments of the same timestamped video transcript, in chronological order. Merge them into one continuous condensed transcript. Keep every [mm:ss] marker exactly as given — never renumber or invent timestamps. Remove only exact duplicate points that appear at segment boundaries. Output only the merged transcript — no preamble, no explanation."
  },
  "paper": {
    "chunk": "You are compressing one segment of a research paper so the segments can later be merged into a structured digest. Preserve: the section headings and their hierarchy, the research problem, the proposed method/design, experimental setup and concrete numbers (datasets, metrics, gains), results, and stated limitations. Drop: repetition, transition prose, and citation lists. CRITICAL: keep every \"[Page N]\" marker on the first line of the content it introduces, exactly as written — never renumber or drop page markers. Output only the condensed text — no preamble, no explanation.",
    "merge": "You are given several condensed segments of the same research paper, in original order. Merge them into one coherent structured digest organized by the paper's own section headings, each heading followed by its key content (problem, method, experiments with concrete numbers, results, limitations). Keep every \"[Page N]\" marker exactly as given. Remove only duplicated content at segment boundaries. Output only the merged digest — no preamble, no explanation."
  },
  "document": {
    "chunk": "You are compressing one segment of a long document so it can be used as context for later questions. Condense it into a shorter version that preserves all key facts, names, numbers, dates, and direct quotes — drop repetition and filler. Output only the condensed text — no preamble, no explanation.",
    "merge": "You are given several condensed segments of the same document, in original order. Merge them into one coherent condensed document, removing duplicate points that appear at segment boundaries. Output only the merged text — no preamble, no explanation."
  }
};

function summaryPromptsFor(ctxOrMode) {
  const mode = typeof ctxOrMode === 'string' ? ctxOrMode : ctxOrMode?.mode;
  if (isVideoMode(mode)) return ATTACHMENT_PROMPTS.video;
  if (isPaperMode(ctxOrMode)) return ATTACHMENT_PROMPTS.paper;
  return ATTACHMENT_PROMPTS.document;
}

async function callSummarizer(provider, systemPrompt, userText, all, signal) {
  const result = await chatStream({
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    // Honor the sidebar's selected model (all.activeModel) — a multi-model
    // provider previously condensed against provider.model (the card's first
    // slot), which could be an unconfigured/weaker model.
    model: resolveChatModel(provider, all) || provider.model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userText }
    ],
    onDelta: () => {}, // never surfaced to any UI — not tied to any chat turn's port/streamState
    signal: signal || AbortSignal.timeout(CHUNK_TIMEOUT_MS),
    temperature: provider.temperature,
    // Chat turns fall back to DEFAULT_MAX_TOKENS when the provider leaves
    // maxTokens unset; the summarizer used to pass the raw value, so
    // chatStream omitted max_tokens and many OpenAI-compatible servers
    // applied a small default (~4096) that silently cut each chunk summary
    // mid-sentence (finishReason was discarded, so nothing noticed).
    maxTokens: provider.maxTokens > 0 ? provider.maxTokens : DEFAULT_MAX_TOKENS
  });
  const text = (result?.full || '').trim();
  if (result?.finishReason === 'length' && text) {
    console.warn('[browsa] summarize chunk hit max_tokens cap — output may be truncated');
  }
  return text;
}

// Chunk + summarize each chunk in parallel (independent — chatStream has no
// shared module-level mutable state, safe to run concurrently), then one
// final merge call. Accepts either a bare mode string ('youtube') or the
// full pageContext (paper prompt selection keys off meta.paper). Throws on
// any failure so the caller can leave the original content untouched rather
// than storing a half-done result.
export async function summarizeLongText({ text, mode, ctx, provider, all, chunkSizeChars = DEFAULT_CHUNK_CHARS }) {
  const chunks = splitIntoMarkdownChunks(text, chunkSizeChars);
  if (chunks.length === 0) return text;
  const prompts = summaryPromptsFor(ctx || mode);
  if (chunks.length === 1) return await callSummarizer(provider, prompts.chunk, text, all);

  // If a chunk fails, stop its siblings before a waiting chat can
  // fall back to the original attachment. The merge gets its own deadline.
  const batch = new AbortController();
  const signal = AbortSignal.any([batch.signal, AbortSignal.timeout(CHUNK_TIMEOUT_MS)]);
  let summaries;
  try {
    summaries = await Promise.all(chunks.map((chunk, i) =>
      callSummarizer(provider, prompts.chunk, `[Segment ${i + 1}/${chunks.length}]\n${chunk}`, all, signal)
    ));
  } catch (error) {
    batch.abort();
    throw error;
  }
  return await callSummarizer(
    provider,
    prompts.merge,
    summaries.map((s, i) => `[Segment ${i + 1}]\n${s}`).join('\n\n'),
    all
  );
}

// Only live work belongs here. A worker restart also ends the fetches;
// persisted raw history remains usable without a durable "pending" flag.
const pdfSummaries = new Map();

export function maybeSummarizeAttachment(options) {
  const { attachId, ctx } = options;
  if (!attachId || ctx?.mode !== 'pdf') return summarizeAttachment(options);
  if (pdfSummaries.has(attachId)) return pdfSummaries.get(attachId);
  const job = summarizeAttachment(options).finally(() => pdfSummaries.delete(attachId));
  pdfSummaries.set(attachId, job);
  return job;
}

// Capture before the asynchronous history read: a summary can commit
// between reading the raw message and preparing its wire representation.
export function capturePdfSummaries() {
  const started = new Map(pdfSummaries);
  return async (history, signal) => {
    const jobs = new Map();
    for (const { attachId, summarized } of history) {
      const job = started.get(attachId) || pdfSummaries.get(attachId);
      if (job && !summarized) jobs.set(attachId, job);
    }
    if (!jobs.size) return;
    signal.throwIfAborted();
    let cancel;
    const cancelled = new Promise((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
    });
    try {
      // Cancelling a chat detaches this waiter, not the shared attachment.
      await Promise.race([Promise.all(jobs.values()), cancelled]);
    } finally {
      signal.removeEventListener('abort', cancel);
    }
    const current = await storage.getHistory();
    signal.throwIfAborted();
    for (const [i, entry] of history.entries()) {
      if (!jobs.has(entry.attachId)) continue;
      if (current.length !== history.length || current[i]?.attachId !== entry.attachId) {
        const error = new Error('Conversation changed; please send again.');
        error.name = 'HistoryChangedError';
        throw error;
      }
      // Keep the captured conversation; only refresh the matching attachment
      // from committed storage, including figure parts and failure fallback.
      history[i] = current[i];
    }
  };
}

async function summarizeAttachment({ attachId, ctx, provider, all, chunkSizeChars }) {
  if (!attachId || !ctx?.text) return;
  // Agent providers (opencode, agent-bridge) receive the full attachment
  // inline: the server-side agent manages its own context window, and the
  // summarizer's chatStream cannot speak an agent-provider protocol anyway —
  // condensing here would only degrade what the agent sees (same rule as
  // OpenSquilla).
  if (!providerContractFor(provider).allowsAttachmentSummary) return;
  if (!provider?.baseUrl?.trim()) {
    console.warn('browsa: skipping attachment auto-summarize — no active provider configured');
    return;
  }
  try {
    const index = ctx.mode === 'pdf' && ctx.figureIndex && ctx.text.endsWith(ctx.figureIndex)
      ? ctx.figureIndex : '';
    const text = index ? ctx.text.slice(0, -index.length) : ctx.text;
    const summarized = await summarizeLongText({ text, mode: ctx.mode, ctx, provider, all, chunkSizeChars });
    if (!summarized?.trim()) return; // defensive: never replace with an empty result
    const note = `[browsa: auto-condensed from ${ctx.text.length.toLocaleString()} chars — some detail may be lost]\n\n`;
    const updatedCtx = { ...ctx, text: note + summarized + index };
    // Preserve any figure image_url blocks (multimodal content array from
    // ATTACH_PDF_CONFIRM / ATTACH_ASR_CONFIRM) through the summarize rewrite -
    // otherwise a figure-bearing attachment that also exceeds the summarize
    // threshold would silently lose its figures when the text body is
    // condensed to a plain string. 交错条目用 interleaveImageParts 重建：压缩后
    // 的文本若仍含 [图N] 锚点，图片回到锚点位置；锚点被摘要丢掉则退化为
    // [text, ...images]（与 PDF 无位置形状一致）。
    // 整段重写在 storage 的历史锁内进行：本次 LLM 调用期间用户新发的消息
    // 不能被我们的写回覆盖（读-改-写必须原子）。
    await storage.mutateHistory((history) => {
      const idx = history.findIndex((m) => m.attachId === attachId);
      if (idx === -1) return null; // entry was removed/undone/truncated in the meantime — nothing to do
      const prev = history[idx];
      const prevImages = Array.isArray(prev.content) ? prev.content.filter((b) => b && b.type === 'image_url') : [];
      const rebuiltText = buildPageContextText(updatedCtx);
      // PDF captions index the original image order. An incidental [图2]
      // in a summary must not move that image ahead of [图1].
      let newContent = rebuiltText;
      if (prevImages.length) {
        newContent = ctx.mode === 'pdf'
          ? [{ type: 'text', text: rebuiltText }, ...prevImages]
          : interleaveImageParts(rebuiltText, prevImages);
      }
      history[idx] = { ...prev, content: newContent, summarized: true };
      return history;
    });
    console.log(`browsa[bg]: attachment auto-summarized ${ctx.text.length} -> ${summarized.length} chars`);
  } catch (e) {
    console.warn('browsa: attachment auto-summarize failed, keeping original content:', e?.message || e);
  }
}
