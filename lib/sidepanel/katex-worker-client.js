// lib/sidepanel/katex-worker-client.js — simplified port of markstream-vue's
// katexWorkerClient.ts, reshaped for browsa's architecture: ONE renderSafe()
// call extracts ALL of a message's formulas up front and needs them all
// rendered before it can finish sanitizing/assembling that message's HTML.
// Markstream's original targets many independently-mounted Vue components
// (one per formula) and needs concurrency caps/backpressure/retry to keep
// them from starving each other — browsa has no such contention (it's one
// batch per message), so none of that machinery is ported. See the plan's
// Phase 9 context for the full reasoning.
import { recommendNForSamples } from './katex-threshold.js';

// katex.bundle.js (266KB) is lazy-imported on the first sync fallback render
// instead of at module top level: the common path (worker batch) never needs
// main-thread katex at all, and a top-level import made render.js's own
// dynamic `import()` in getMermaid() a no-op cache hit — the bundle was
// parsed on every panel load either way.
let katexModule = null;
async function getKatex() {
  if (!katexModule) katexModule = import('../vendor/katex.bundle.js');
  return (await katexModule).default;
}

// Ported near-verbatim from markstream-vue's src/utils/normalizeKaTeXRenderInput.ts.
// U+00B7 (·) breaks inside KaTeX \text{...} (maps to \cdotp there, not a
// plain interpunct); U+2103 (℃) has no KaTeX glyph metrics. Both are common
// in Chinese text (e.g. "kg·℃" unit/temperature notation), so this runs on
// every formula before rendering, caching, or dispatch — cache keys and
// worker input are both normalized, never the raw LLM-supplied text.
export function normalizeKaTeXRenderInput(content) {
  return content.replace(/·/g, '⋅').replace(/℃/g, '°C');
}

const CACHE_MAX = 200;
const cache = new Map(); // `${d|i}:${formula}` -> html
const BATCH_TIMEOUT_MS = 2000;

function cacheKey(formula, displayMode) {
  return `${displayMode ? 'd' : 'i'}:${formula}`;
}

function cacheSet(formula, displayMode, html) {
  const key = cacheKey(formula, displayMode);
  cache.set(key, html);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

async function renderSync(formula, displayMode) {
  try {
    const katex = await getKatex();
    const html = katex.renderToString(formula, {
      output: 'mathml',
      throwOnError: false,
      displayMode,
      strict: false
    });
    cacheSet(formula, displayMode, html);
    return { ok: true, html };
  } catch {
    return { ok: false };
  }
}

let worker = null;
let workerFailed = false; // sticky — once worker construction fails, stop retrying construction
const pendingBatches = new Map(); // batchId → pending batch

function ensureWorker() {
  if (worker) return worker;
  if (workerFailed) return null;
  try {
    worker = new Worker(chrome.runtime.getURL('lib/sidepanel/katex.worker.js'), { type: 'module' });
    worker.addEventListener('message', (ev) => {
      // Match the reply to ITS batch by id. The old blind shift() resolved
      // the WRONG pending batch when a timed-out batch's late reply arrived,
      // contaminating the next message's formulas with the previous
      // message's results (results are indexed from 0 in both).
      pendingBatches.get(ev.data?.batchId)?.resolve(ev.data?.jobs || []);
    });
    worker.addEventListener('error', (e) => {
      console.warn('browsa: katex worker error, falling back to sync render', e);
      workerFailed = true;
      try { worker?.terminate(); } catch (_) {}
      worker = null;
      for (const entry of pendingBatches.values()) entry.resolve(null);
    });
    return worker;
  } catch (e) {
    console.warn('browsa: katex worker construction failed, falling back to sync render', e);
    workerFailed = true;
    return null;
  }
}

// Sends one batch, resolves with the worker's job results, or `null` on
// timeout/unavailability (caller falls back to sync for the whole batch —
// never a partial worker/sync mix within one message).
let batchSeq = 0;

function renderBatchViaWorker(jobs) {
  const wk = ensureWorker();
  if (!wk) return Promise.resolve(null);
  return new Promise((resolve) => {
    const batchId = ++batchSeq;
    const timeoutId = setTimeout(() => entry.resolve(null), BATCH_TIMEOUT_MS);
    const entry = {
      resolve(jobResults) {
        clearTimeout(timeoutId);
        pendingBatches.delete(batchId);
        resolve(jobResults);
      }
    };
    pendingBatches.set(batchId, entry);
    try { wk.postMessage({ jobs, batchId }); }
    catch (_) {
      entry.resolve(null);
    }
  });
}

// mathParts: {formula, displayMode}[] -> Promise<Array<{ok:true,html}|{ok:false}>>
// Always resolves (never rejects) so renderSafe() never needs its own
// worker-specific error handling.
export async function renderMathBatch(mathParts) {
  const results = new Array(mathParts.length);
  // Deduplicate before choosing the worker threshold. Keep the original
  // positions for repeated formulas and distinguish display from inline.
  const unique = new Map();
  mathParts.forEach(({ formula: raw, displayMode }, i) => {
    const formula = normalizeKaTeXRenderInput(raw);
    const key = cacheKey(formula, displayMode);
    const cached = cache.get(key);
    if (cached != null) {
      results[i] = { ok: true, html: cached };
      return;
    }
    if (!unique.has(key)) unique.set(key, { id: i, formula, displayMode, indices: [] });
    unique.get(key).indices.push(i);
  });
  if (!unique.size) return results;

  const jobs = Array.from(unique.values(), ({ id, formula, displayMode }) => ({ id, formula, displayMode }));
  const useWorker = !workerFailed && jobs.length > recommendNForSamples(jobs.map(j => j.formula));
  const replies = useWorker ? await renderBatchViaWorker(jobs) : null;
  const byId = replies && new Map(replies.map(r => [r.id, r.html]));
  for (const { id, formula, displayMode, indices } of unique.values()) {
    let result;
    if (byId) {
      const html = byId.get(id);
      if (html != null) cacheSet(formula, displayMode, html);
      result = html != null ? { ok: true, html } : { ok: false };
    } else {
      result = await renderSync(formula, displayMode);
    }
    for (const index of indices) results[index] = result;
  }
  return results;
}
