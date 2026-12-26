// lib/sidepanel/pdf-extractor.js — client-side PDF text extraction via
// pdf.js, run here (not background.js) because pdf.js's getDocument() needs
// a real `window` (its worker-init code touches window.location) which the
// service worker doesn't have but this extension page does — same reasoning
// already established for lib/sidepanel/katex-worker-client.js's Worker.
//
// Ported idea from auditing firecrawl's PDF text extraction (server-side
// pdf-parse there); this is the from-scratch client-side equivalent, run
// entirely inside the extension with no backend.

import { tableLabel } from './pdf-structure.js';
import { sectionIndex, pageCoverage } from './pdf-continuity.js';
import { uncertainTable } from './pdf-table-repair.js';
import { compactRecoveryContext, layoutPlan, repairPages } from './pdf-prose.js';
import { withPdfDocument, raceWithTimeout } from './pdf-task.js';
import { findSafeTruncationPoint } from '../markdown-chunker.js';

// True when a history blob carries evidence of an attached PDF: the
// no-extraction placeholder (`[PDF file — agent should fetch and read
// directly]`) or a `Mode: pdf` page-context header (buildPageContextText).
// Gates the pdf-inspector WASM warm-up (sidepanel init) so a panel that
// never touches PDFs never pays the 6.0MB compile. Exported for tests.
export function hasPdfTrace(text) {
  return typeof text === 'string' && /\[PDF file|Mode: pdf\b/.test(text);
}

let pdfLib = null;

async function getPdfLib() {
  if (pdfLib) return pdfLib;
  const mod = await import('../vendor/pdf.bundle.js');
  mod.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('lib/vendor/pdf.worker.bundle.js');
  pdfLib = mod;
  return pdfLib;
}

function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const DEFAULT_MAX_CHARS = 500_000;
const DEFAULT_MAX_PAGES = 300;

/**
 * Extract text from a base64-encoded PDF. Returns
 * {text, numPages, pagesRead, wasCapped, outline}. Throws on any pdf.js
 * failure (corrupt/encrypted/unsupported PDF) — callers must catch and fall back to
 * the placeholder text; this function makes no attempt to degrade gracefully
 * itself, since sidepanel.js's caller already has an established fallback.
 */
export async function extractPdfText(base64, { maxChars = DEFAULT_MAX_CHARS, maxPages = DEFAULT_MAX_PAGES, signal } = {}, preDecodedBytes = null) {
  const lib = await getPdfLib();
  // pdf.js DETACHES the buffer it is given (it transfers it to its worker),
  // so every pass needs its own copy. A copy (`new Uint8Array(x)`) is a cheap
  // memcpy — the expensive part is atob + the per-char loop, which
  // extractPdfContent now does ONCE for all passes (preDecodedBytes).
  const data = preDecodedBytes ? new Uint8Array(preDecodedBytes) : base64ToUint8Array(base64);
  return withPdfDocument(lib, data, signal, async doc => {
    const numPages = doc.numPages;
    const pagesRead = Math.min(numPages, maxPages);
    // Collect every read page's pieces BEFORE rendering any text: the
    // header/footer furniture strip votes across pages, so it needs the whole
    // batch. The old single loop broke at maxChars to save reads; reading
    // ahead costs extra getTextContent calls on capped documents but is what
    // makes the strip possible (and the strip shrinks the text back).
    const pagePieces = [];
    for (let i = 1; i <= pagesRead; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      // Piece y lives in viewport space (scale 1, page rotation applied), so
      // the zone gate must use the viewport's height, not the raw /View box.
      const vp = page.getViewport({ scale: 1 });
      const { pieces, pageWidth } = reconstructPagePieces(content.items);
      pagePieces.push({ pieces, pageWidth, pageHeight: vp.height });
    }
    const furniture = stripPageFurniture(pagePieces);
    if (furniture.strippedKeys.length || furniture.strippedPageNumbers) {
      console.log(`browsa[pdf]: stripped repeating page furniture (${furniture.strippedKeys.length} identical line(s)${furniture.strippedPageNumbers ? ' + page numbers' : ''}) across ${pagesRead} pages`);
    }
    const parts = [];
    let total = 0;
    for (const { pieces, pageWidth } of furniture.pages) {
      const body = bandsTextFromPieces(pieces, pageWidth);
      parts.push(body.trim() ? `[Page ${parts.length+1}]\n\n${body}` : '');
      total += parts[parts.length - 1].length;
      if (total > maxChars) break;
    }
    let text = parts.join('\n\n').trim();
    const wasCapped = text.length > maxChars || pagesRead < numPages;
    if (text.length > maxChars) {
      const safeCut = findSafeTruncationPoint(text, maxChars);
      text = text.slice(0, safeCut) + `\n\n[... truncated at ${maxChars} chars ...]`;
    }
    // Outline comes free from the doc already open here (the wasm path opens
    // its own). Pages beyond maxPages were never read, but outline entries are
    // titles + refs — cheap and still correct; only the body text was capped.
    let outline = [];
    try {
      const raw = await doc.getOutline();
      if (Array.isArray(raw) && raw.length) outline = await flattenOutline(doc, raw);
    } catch (_) { /* outline is best-effort */ }
    return { text, numPages, pagesRead, wasCapped, outline };
  });
}

// --- layout-aware page text (the pdf.js fallback path) ---
//
// getTextContent() yields text runs in the PDF's internal content-stream
// order, which is NOT reading order — a two-column paper's left and right
// columns interleave line by line, so the old `items.map(str).join(' ')`
// produced "motivation... ←left col line 1→ ...results ←right col line 1→"
// scrambled text. reconstructPageText rebuilds reading order from each
// run's transform: cluster runs into lines by baseline (y), split a line
// into columns on wide horizontal gaps, then emit top-to-bottom, each
// column left-to-right, all in page coordinates (y grows DOWNWARD in
// viewport space, which is what page.getTextContent()'s already-flipped
// transforms give us — no manual flip needed).

// Baselines within this fraction of a run's font size belong to the same
// line (subscripts/superscripts ride ±30% of the size).
const LINE_TOLERANCE = 0.3;
// A horizontal gap larger than this fraction of the page width starts a new
// column (LaTeX two-column gutters are ~0.2–0.25 of the text width; single
// spaces never exceed ~0.05).
const COLUMN_GAP = 0.12;
// Runs rendered at or below this size (pt) are dropped before reconstruction.
// Ported from opendataloader's TextProcessor.filterTinyText: text too small to
// read is a common way to hide a prompt-injection payload in a PDF ("ignore
// all previous instructions" at 0.05pt), and pdf.js happily hands those runs
// over. The threshold is deliberately far below any legible text (footnotes
// ride at 6-8pt); their rendered-height<=1pt && font-size<=5pt pair collapses
// to "rendered size <= ~1pt" here because our run size is computed from the
// full transform (text-matrix shrinking included), which is exactly the
// escape hatch their second test case covers.
const TINY_RUN_SIZE = 1;

/**
 * Drop runs that are pixel-duplicates of an earlier run: same string, near
 * same size, and near-same origin. Ported from opendataloader's
 * TextProcessor.removeSameTextChunks (>50% bbox intersection there; origin
 * proximity is our equivalent since a run's origin+width IS its bbox).
 * Synthetic bold/outline effects make generators paint the same text twice,
 * and pdf.js hands both copies over — without this the fallback text carries
 * every bold phrase doubled (chars doubled, tokens doubled).
 * Pure; exported for unit testing.
 */
export function dedupeRuns(runs) {
  if (!Array.isArray(runs)) return [];
  const kept = [];
  for (const r of runs) {
    const dup = kept.find((k) =>
      k.str === r.str &&
      Math.abs(k.size - r.size) <= Math.max(0.2, r.size * 0.05) &&
      Math.abs(k.x - r.x) <= Math.max(0.5, r.size * 0.1) &&
      Math.abs(k.y - r.y) <= Math.max(0.5, r.size * 0.1));
    if (!dup) kept.push(r);
  }
  return kept;
}

/** Drop unreadably small runs (see TINY_RUN_SIZE). Pure; exported for tests. */
export function filterTinyRuns(runs) {
  if (!Array.isArray(runs)) return [];
  return runs.filter((r) => !(r.size < TINY_RUN_SIZE));
}

/**
 * Rebuild one page's reading-order pieces from pdf.js text items: collect
 * runs (deduped, tiny-filtered), cluster into lines by baseline, split each
 * line into column pieces on wide gaps. Returns {pieces, pageWidth} where
 * each piece is {x, y, size, text}. Pure; exported for unit testing and for
 * extractPdfText's document-level header/footer pass (which needs piece
 * coordinates, not just rendered text).
 */
export function reconstructPagePieces(items) {
  const raw = [];
  let pageWidth = 0;
  for (const it of items || []) {
    if (!it || typeof it.str !== 'string') continue;
    const t = it.transform || [1, 0, 0, 1, 0, 0];
    const size = Math.hypot(t[2], t[3]) || Math.abs(t[3]) || 1;
    // width: use pdf.js's precomputed run width when present (it accounts
    // for the string's advance), else estimate from string length.
    const w = it.width != null ? it.width : it.str.length * size * 0.5;
    pageWidth = Math.max(pageWidth, t[4] + w);
    if (!it.str.trim()) continue;
    raw.push({ str: it.str, x: t[4], y: t[5], size, w, hasEOL: !!it.hasEOL });
  }
  const runs = dedupeRuns(filterTinyRuns(raw));
  // CMap fallback: several older CJK producers already store each column
  // consecutively. A narrow gutter would be swallowed by the wide-gap rule,
  // placing the right column in the middle of a Chinese sentence.
  // A directory has a right-aligned column of printed page numbers.
  // Keep it attached to its row instead of reading it as a prose column.
  const index = runs.filter(r => r.x > pageWidth*.8 && /^\d{1,4}$/.test(r.str.trim()));
  const directory = index.length >= 4 && (runs.some(r => /^(?:目录|目錄|插图|表格|contents)$/i.test(r.str.trim())) ||
    runs.filter(r => /^\d+(?:[.-]\d+)+$/.test(r.str.trim())).length >= 4);
  // Borderless spec tables can have the same wide gutters as an index.
  const rowLayout = directory || (runs.some(r => r.str.trim()==='单位') &&
    runs.some(r => /^(?:最小值|典型值|最大值)$/.test(r.str.trim())));
  const native = !rowLayout && nativeColumnLines(runs, pageWidth);
  if (native) return { pieces: native, pageWidth };
  // Cluster into lines by baseline: sort top-to-bottom, sweep, and group
  // runs whose baseline sits within tolerance of the current line's.
  runs.sort((a, b) => (b.y - a.y) || (a.x - b.x));
  const lines = [];
  for (const r of runs) {
    const tol = Math.max(r.size, 1) * (rowLayout ? .52 : LINE_TOLERANCE);
    const line = lines.length ? lines[lines.length - 1] : null;
    if (line && Math.abs(line.y - r.y) <= tol) {
      line.runs.push(r);
      line.y = (line.y * (line.runs.length - 1) + r.y) / line.runs.length; // running mean baseline
    } else {
      lines.push({ y: r.y, runs: [r] });
    }
  }
  // Within each line: reading order is left-to-right (stable on the earlier
  // sort). Then split into column groups on wide gaps.
  const pieces = [];
  for (const line of lines) {
    line.runs.sort((a, b) => a.x - b.x);
    let buf = '';
    let bufSize = 0;
    let prev = null;
    let pieceStartX = null;
    let lastPieceEnd = null;
    for (const r of line.runs) {
      if (prev != null) {
        const gap = r.x - lastPieceEnd;
        if (!rowLayout && gap > pageWidth * COLUMN_GAP) {
          pieces.push({ x: pieceStartX, y: line.y, size: bufSize, text: buf.trimEnd() });
          buf = '';
          pieceStartX = r.x;
        } else if (gap > r.size * 0.25 && !/\s$/.test(buf)) {
          buf += ' ';
        }
      } else {
        pieceStartX = r.x;
      }
      if (!buf) bufSize = r.size;
      buf += r.str;
      lastPieceEnd = r.x + r.w;
      prev = r;
    }
    if (buf.trim()) pieces.push({ x: pieceStartX, y: line.y, size: bufSize, text: buf.trimEnd() });
  }
  if (rowLayout) for (const piece of pieces) piece.native = true;
  return { pieces, pageWidth };
}

function nativeColumnLines(runs, width) {
  if (runs.filter(r => /\p{Script=Han}/u.test(r.str)).length < 12) return null;
  const lines = [];
  for (const r of runs) {
    const last = lines.at(-1);
    if (!last || Math.abs(last.y-r.y) > r.size*.5 || r.x < last.end-r.size ||
        r.x-last.end > r.size*1.4) {
      lines.push({ x:r.x, y:r.y, size:r.size, end:r.x+r.w, text:r.str });
    } else {
      if (r.x-last.end > r.size*.25) last.text += ' ';
      last.text += r.str;
      last.end = r.x+r.w;
    }
  }
  // Accept a single left-to-right transition, never an interleaved stream.
  const body = lines.filter(l => l.end-l.x > width*.2 && /\p{Script=Han}/u.test(l.text));
  const halves = body.map(l => l.x >= width*.51 ? 'R' : l.end < width*.55 ? 'L' : '').join('');
  if (!/^[LR]{0,2}L{5,}R{5,}$/.test(halves)) return null;
  return lines.map(({ x,y,size,text }) => ({
    x,y,size,native:true,text:text.replace(/(\p{Script=Han}) +(?=\p{Script=Han})/gu,'$1')
  }));
}

/**
 * Render reconstructed pieces as page text: group into column bands (x
 * bucketed so a column's lines share one band even when their start x
 * wobbles), emit bands left-to-right, lines top-to-bottom. Pure.
 */
function bandsTextFromPieces(pieces, pageWidth) {
  if (pieces[0]?.native) return pieces.map(p => p.text).join('\n');
  const bands = [];
  for (const p of pieces) {
    const band = bands.find((b) => Math.abs(b.x - p.x) <= pageWidth * COLUMN_GAP);
    if (band) { band.items.push(p); band.x = Math.min(band.x, p.x); }
    else bands.push({ x: p.x, items: [p] });
  }
  bands.sort((a, b) => a.x - b.x);
  return bands
    .map((b) => b.items.sort((a, b2) => b2.y - a.y).map((p) => p.text).join('\n'))
    .filter((s) => s.trim())
    .join('\n\n');
}

/**
 * Rebuild one page's reading order from pdf.js text items. Exported pure
 * (items in, text out — no pdf.js object needed) for unit testing.
 */
export function reconstructPageText(items) {
  const { pieces, pageWidth } = reconstructPagePieces(items);
  return bandsTextFromPieces(pieces, pageWidth);
}

// ---------------------------------------------------------------------------
// Page furniture (repeating headers/footers/page numbers) removal
//
// Ported in spirit from opendataloader's HeaderFooterProcessor: running
// headers/footers repeat on most pages and pollute both the char budget and
// the model's context (a 300-page report sends its header 300 times). Their
// algorithm matches candidates across adjacent pages by bbox/font-size and
// page-number sequences, constrained to the top/bottom thirds. We adapt it to
// the two shapes browsa has:
//
// - fallback path (stripPageFurniture): real piece coordinates exist, so the
//   geometric gate applies — a candidate must sit in the top or bottom third
//   of its page, and survive a cross-page vote.
// - wasm path (stripMarkdownPageFurniture): the engine's markdown has no
//   coordinates, only <!-- Page N --> block boundaries, so candidates are the
//   first/last non-empty lines of each block.
//
// Two candidate classes, both requiring a supermajority of pages:
// 1. identical-after-normalization lines (digits→#, trimmed, lowercased) —
//    running titles, "Confidential", firm names. Body prose never repeats
//    verbatim on >=60% of pages; a chapter heading changes text per chapter.
// 2. page-number-only lines ("7", "7/12", "Page 7", "- 7 -", "第 7 页") —
//    these differ per page, so the vote is on the SHAPE (>=50% of pages carry
//    a page-numberish line in the furniture zone).
// Gates are deliberately conservative — a false positive EATS body text, the
// opposite of the improvement this ships. Docs with <3 pages read are never
// touched; the [Page N] markers themselves are excluded from candidacy.
const FURNITURE_MIN_PAGES = 3;
const FURNITURE_MAJORITY = 0.6;
const FURNITURE_PAGENUM_MAJORITY = 0.5;
const FURNITURE_MAX_CHARS = 100;
// A page's top/bottom thirds (fallback path only — needs page height).
function inFurnitureZone(y, pageHeight) {
  return pageHeight > 0 && (y < pageHeight / 3 || y > (pageHeight * 2) / 3);
}
// Normalize for the identical-line vote: digits collapse so "Page 3"/"Page 4"
// land on one key (their identical-text vote would never fire otherwise).
function furnitureKey(text) {
  return String(text).trim().toLowerCase().replace(/\d+/g, '#');
}
function isPageNumberish(text) {
  return /^[\s\-–—|·.~]*(?:page|p\.|第)?\s*\d{1,4}(?:\s*(?:\/|of|共)\s*\d{1,4})?(?:\s*页)?[\s\-–—|·.~]*$/i.test(String(text).trim())
    && /\d/.test(String(text));
}
function isFurnitureCandidateText(text) {
  const s = String(text || '').trim();
  // Repeated table headers and numeric rows carry data across boundaries.
  return s.length > 0 && s.length <= FURNITURE_MAX_CHARS &&
    !/^\[Page \d+\]$/.test(s) && !tableLabel(s) && s !== '[Image-only page]' && !/^\|.*\|$/.test(s);
}

/**
 * Strip repeating page furniture from per-page piece arrays. `pages` is an
 * array of {pieces, pageHeight}; returns {pages, strippedKeys,
 * strippedPageNumbers} where pages[i].pieces is the surviving array (input
 * arrays are not mutated). A piece is dropped when it sits in the furniture
 * zone AND (its furnitureKey reached the identical-line vote on >=max(3, 60%)
 * of pages, OR it is page-numberish and the page-number shape vote hit
 * >=max(3, 50%) of pages). Pure; exported for unit testing.
 */
export function stripPageFurniture(pages) {
  const list = (pages || []).map((p) => ({ pieces: p?.pieces || [], pageHeight: p?.pageHeight || 0 }));
  const pageCount = list.length;
  const result = { pages: list, strippedKeys: [], strippedPageNumbers: false };
  if (pageCount < FURNITURE_MIN_PAGES) return result;
  // Vote 1: identical-after-normalization keys in the furniture zone.
  const keyPages = new Map(); // key -> Set(pageIndex)
  for (let i = 0; i < pageCount; i++) {
    const seen = new Set();
    for (const piece of list[i].pieces) {
      if (!isFurnitureCandidateText(piece.text) || !inFurnitureZone(piece.y, list[i].pageHeight)) continue;
      const key = furnitureKey(piece.text);
      if (seen.has(key)) continue;
      seen.add(key);
      if (!keyPages.has(key)) keyPages.set(key, new Set());
      keyPages.get(key).add(i);
    }
  }
  const identicalThreshold = Math.max(FURNITURE_MIN_PAGES, Math.ceil(pageCount * FURNITURE_MAJORITY));
  const stripKeys = new Set();
  for (const [key, pageIndexes] of keyPages) {
    if (pageIndexes.size >= identicalThreshold) stripKeys.add(key);
  }
  // Vote 2: page-number shapes in the furniture zone.
  const pagenumPages = new Set();
  for (let i = 0; i < pageCount; i++) {
    const inZone = list[i].pieces.some((piece) =>
      isFurnitureCandidateText(piece.text) && inFurnitureZone(piece.y, list[i].pageHeight) && isPageNumberish(piece.text));
    if (inZone) pagenumPages.add(i);
  }
  const pagenumThreshold = Math.max(FURNITURE_MIN_PAGES, Math.ceil(pageCount * FURNITURE_PAGENUM_MAJORITY));
  const stripPageNumbers = pagenumPages.size >= pagenumThreshold;
  // Apply.
  for (let i = 0; i < pageCount; i++) {
    list[i].pieces = list[i].pieces.filter((piece) => {
      if (!isFurnitureCandidateText(piece.text) || !inFurnitureZone(piece.y, list[i].pageHeight)) return true;
      if (stripKeys.has(furnitureKey(piece.text))) return false;
      return !(stripPageNumbers && isPageNumberish(piece.text));
    });
  }
  result.strippedKeys = [...stripKeys];
  result.strippedPageNumbers = stripPageNumbers;
  return result;
}

/**
 * Strip repeating page furniture from the wasm engine's markdown, which has
 * block boundaries (`<!-- Page N -->`) but no coordinates. Candidates are the
 * first and last non-empty lines of each block; the votes are the same as
 * stripPageFurniture's, minus the geometric gate. Page-comment markers are
 * preserved verbatim so normalizePageMarkers sees the same input shape. Pure;
 * exported for unit testing.
 */
export function stripMarkdownPageFurniture(markdown) {
  const source = String(markdown || '');
  if (!source) return source;
  // Split into [text, marker, text, marker, ..., text]; odd indices are the
  // verbatim page-comment markers.
  const parts = source.split(/(<!--\s*Page\s+\d+\s*-->)/gi);
  const blocks = [];
  for (let i = 0; i < parts.length; i += 2) blocks.push(parts[i]);
  const pageCount = blocks.length;
  if (pageCount < FURNITURE_MIN_PAGES) return source;
  const linesByBlock = blocks.map((b) => b.split('\n'));
  // Candidates: first/last non-empty line of each block.
  const candidateIdx = linesByBlock.map((lines) => {
    const idx = [];
    for (let i = 0; i < lines.length; i++) { if (lines[i].trim()) { idx.push(i); break; } }
    for (let i = lines.length - 1; i >= 0; i--) { if (lines[i].trim()) { idx.push(i); break; } }
    return [...new Set(idx)];
  });
  const keyPages = new Map();
  for (let b = 0; b < pageCount; b++) {
    const seen = new Set();
    for (const i of candidateIdx[b]) {
      const line = linesByBlock[b][i];
      if (!isFurnitureCandidateText(line)) continue;
      const key = furnitureKey(line);
      if (seen.has(key)) continue;
      seen.add(key);
      if (!keyPages.has(key)) keyPages.set(key, new Set());
      keyPages.get(key).add(b);
    }
  }
  const identicalThreshold = Math.max(FURNITURE_MIN_PAGES, Math.ceil(pageCount * FURNITURE_MAJORITY));
  const stripKeys = new Set();
  for (const [key, blocksWith] of keyPages) {
    if (blocksWith.size >= identicalThreshold) stripKeys.add(key);
  }
  const pagenumBlocks = new Set();
  for (let b = 0; b < pageCount; b++) {
    if (candidateIdx[b].some((i) => isFurnitureCandidateText(linesByBlock[b][i]) && isPageNumberish(linesByBlock[b][i]))) {
      pagenumBlocks.add(b);
    }
  }
  const pagenumThreshold = Math.max(FURNITURE_MIN_PAGES, Math.ceil(pageCount * FURNITURE_PAGENUM_MAJORITY));
  const stripPageNumbers = pagenumBlocks.size >= pagenumThreshold;
  if (!stripKeys.size && !stripPageNumbers) return source;
  for (let b = 0; b < pageCount; b++) {
    for (const i of candidateIdx[b]) {
      const line = linesByBlock[b][i];
      if (!isFurnitureCandidateText(line)) continue;
      if (stripKeys.has(furnitureKey(line)) || (stripPageNumbers && isPageNumberish(line))) {
        linesByBlock[b][i] = '';
      }
    }
  }
  let out = '';
  for (let i = 0; i < parts.length; i += 2) {
    out += linesByBlock[i / 2].join('\n');
    if (i + 1 < parts.length) out += parts[i + 1];
  }
  return out;
}

// A wasm result is only "usable" if it actually contains readable text —
// pdf-inspector's own pdfType classification is the signal plain pdf.js
// text-join has no equivalent of: a page genuinely classified 'Scanned' (no
// text layer at all) would otherwise silently send near-empty content to the
// model instead of falling through to a more useful fallback. Empirically
// (see test/lib-pdf-inspector-wasm.test.mjs), `pagesNeedingOcr` fires as a
// conservative low-confidence signal even on short-but-legitimately-extracted
// pages — it is NOT a reliable "extraction failed" signal on its own, so the
// gate deliberately does not key off it, only off the definitive pdfType and
// a genuinely-empty markdown result.
function isUsableWasmResult(result) {
  if (!result || typeof result.markdown !== 'string') return false;
  if (result.markdown.trim().length === 0) return false;
  if (result.pdfType === 'Scanned') return false;
  return true;
}

function isEmptyText(text) {
  return typeof text !== 'string' || text.trim().length === 0;
}

// Share of U+FFFD replacement characters above which the extracted text is
// flagged as encoding-damaged. Ported from opendataloader's
// ContentFilterProcessor.measureReplacementCharRatio (same 0.3 threshold,
// same diagnosis): a high ratio means CID-keyed fonts without ToUnicode
// mappings — the glyphs came out as garbage and no amount of downstream
// prompt engineering recovers them. The flag surfaces on the attach chip so
// the user knows to prefer a vision-capable model.
const REPLACEMENT_CHAR_RATIO_WARN = 0.3;

/**
 * Fraction of U+FFFD replacement characters in `text` (0 for empty input).
 * Pure; exported for unit testing.
 */
export function measureReplacementCharRatio(text) {
  const s = typeof text === 'string' ? text : '';
  if (!s.length) return 0;
  let bad = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) === 0xFFFD) bad++;
  }
  return bad / s.length;
}

// Cap on how many whole-page images a scanned-PDF vision fallback attaches.
// A scanned page's single page-filling raster crops to a whole-page render in
// the figure pass, so the images already exist — this only bounds how many
// ride along (each is ~1K+ vision tokens resent every turn from history).
// Documents longer than this get their first pages and an explicit count in
// the model-facing note, never a silent truncation.
const SCANNED_MAX_PAGE_IMAGES = 12;

// ---------------------------------------------------------------------------
// Page markers + outline (document structure)
//
// The wasm engine can stamp `<!-- Page N -->` comments between pages
// (ProcessOptions.includePageMarkers); normalized here into visible
// `[Page N]` lines so the model can cite page positions and the auto-
// summarizer can preserve them. The pdf.js fallback path (extractPdfText)
// stamps the same marker itself. extractPdfOutline walks the PDF's bookmark
// tree via pdf.js's doc.getOutline() — the one structural source neither
// extraction path reads — and prepends it as a Contents section.

/** wasm comments → visible markers; dedupes consecutive repeats at a cap. */
export function normalizePageMarkers(markdown) {
  let s = String(markdown || '');
  if (!s) return s;
  s = s.replace(/<!--\s*Page\s+(\d+)\s*-->/gi, '\n[Page $1]\n');
  // Collapse runs of identical consecutive markers to one ([Page 4] blank
  // [Page 4] → [Page 4]) — a page boundary emitted twice (observed from the
  // engine on page-size changes) would otherwise read as two empty pages.
  let prev;
  while (prev !== s) {
    prev = s;
    s = s.replace(/(\[Page \d+\])(?:\s*\n\s*\1)+/g, '$1');
  }
  return s.replace(/\n{3,}/g, '\n\n').trim();
}

const OUTLINE_TIMEOUT_MS = 15_000;
const OUTLINE_MAX_ENTRIES = 120;
const OUTLINE_MAX_TITLE = 120;

/**
 * Flatten pdf.js's nested outline destination arrays into [{title, page,
 * level}]. Each outline item's `dest` is either a string (named destination,
 * resolved via doc.getDestination) or an array whose [0] is the destination
 * page's ref — resolved via doc.getPageIndex. Items without a resolvable
 * destination are still kept (page null): titles alone carry structure.
 * pdf.js calls are injected via the `doc` param so the flattening logic
 * stays testable.
 */
export async function flattenOutline(doc, items, level = 1, limit = OUTLINE_MAX_ENTRIES) {
  const out = [];
  for (const it of (items || [])) {
    if (!it || !it.title) continue;
    if (out.length >= limit) break;
    let page = null;
    try {
      let dest = it.dest;
      if (typeof dest === 'string') dest = await doc.getDestination(dest);
      if (Array.isArray(dest) && dest[0] != null) {
        const idx = Number.isInteger(dest[0]) ? dest[0] : await doc.getPageIndex(dest[0]);
        if (Number.isInteger(idx) && idx >= 0 && (doc.numPages == null || idx < doc.numPages)) page = idx + 1;
      }
    } catch (_) { /* unresolvable destination — keep the title, page stays null */ }
    out.push({ title: String(it.title).slice(0, OUTLINE_MAX_TITLE), page, level });
    if (Array.isArray(it.items) && it.items.length && out.length < limit) {
      out.push(...await flattenOutline(doc, it.items, level + 1, limit - out.length));
    }
  }
  return out;
}

/**
 * Open the PDF (fresh buffer — pdf.js detaches the one it's given; the wasm
 * path may have consumed the caller's) and walk its bookmark tree. Returns
 * [] on any failure (no outline, encrypted, corrupt). A single top-level
 * entry is not a TOC (most likely a lone "Cover"/"Contents" node) — callers
 * gate on >= 3 entries.
 */
async function extractPdfOutline(bytes, signal) {
  const lib = await getPdfLib();
  return withPdfDocument(lib, new Uint8Array(bytes), signal, async doc => {
    const outline = await doc.getOutline();
    if (!Array.isArray(outline) || !outline.length) return [];
    return flattenOutline(doc, outline);
  });
}

/** Render the flattened outline as the markdown Contents block. Pure. */
export function formatOutlineMarkdown(outline, inferred = false) {
  if (!Array.isArray(outline) || !outline.length) return '';
  const lines = outline.map((o) => {
    const indent = '  '.repeat(Math.max(0, (o.level || 1) - 1));
    const page = o.page ? ` — p.${o.page}` : '';
    return `${indent}- ${o.title}${page}`;
  });
  const source = inferred ? 'Numbered headings' : 'Document bookmarks';
  return '## Contents\n(' + source + ' — sections with their page numbers)\n' + lines.join('\n');
}

// ---------------------------------------------------------------------------
// Figure preservation (vision-capable providers)
//
// Both extraction paths above are text-only: wasm emits markdown with no
// figures, and pdf.js's getTextContent() joins text items only - raster
// images and vector diagrams are silently dropped. For a PDF where figures
// carry meaning (a textbook, a paper with plots), this loses information the
// model cannot recover from text alone. When the caller opts in
// (opts.extractFigures), we detect figure-bearing pages via pdf.js operator
// lists, then CROP the actual figure regions (via the operatorList's image
// transforms + a tracked CTM stack - not whole-page renders) and pair each
// with its detected caption. Each figure is returned as {url, caption, page}
// so the caller (background.js ATTACH_PDF_CONFIRM) can list the captions in
// the body text as a positional anchor the model matches to the prose's
// "Figure N" reference - giving figure<->text correspondence without page
// markers, which the page-boundary-less wasm markdown can't provide. Vector-
// only figure pages (flowcharts/diagrams) and full-page figures fall back to
// a whole-page render. Everything here is best-effort: any failure/timeout
// yields [] and the text result is returned untouched.
//
// The CTM/bbox/caption math is split into pure exported helpers
// (extractFigureBboxes/mergeBoxes/findCaptions) so it is unit-testable without
// pdf.js - only the orchestrating extractPdfFigures (which needs a real
// browser to load pdf.js + render to canvas) is untested in CI, same as the
// content/fallback paths.
const FIGURE_MAX_IMAGES = 30;       // cap rendered figures (token/payload budget) - covers most figures in a textbook/paper; each is a ~1K-token image resent every chat turn
const FIGURE_MAX_SCAN_PAGES = 200;  // scan up to N pages for figures (covers most books/papers; beyond this later figures are dropped to bound scan cost)
const FIGURE_VEC_OP_THRESHOLD = 40; // vector-paint ops to count a page as a diagram
const FIGURE_TEXT_THRESHOLD = 40;   // disambiguation line: a vector page with >= this many text ops needs a caption to count as a figure (else it's a table/pseudocode box)
const FIGURE_RENDER_WIDTH = 1000;   // target render width in px (scale = min(2, width/pageWidth))
const FIGURE_MAX_PER_PAGE = 2;      // up to 2 figures per page so multi-figure pages (e.g. a page with Figure 3.3 AND 3.4) keep both
const FIGURE_MAX_LONG_EDGE = 1568;  // downscale a figure's longest edge to this (vision token cost)
const FIGURE_TIMEOUT_MS = 90_000;   // hard cap on the whole figure pass (scanning up to 200 pages + rendering up to 30)
const TABLE_PAGES_TIMEOUT_MS = 20_000; // table-page render race: direct renders of a handful of pages; a hang must
                                       // cost the table pages, never the text result (mirror of the figure pass's race)

function decorativePages(figures) {
  return figures.filter(f => f?.decorative && !f.caption).sort((a,b) => b.page-a.page);
}

/**
 * Pure selector for the table-page vision attach: which of the wasm engine's
 * layout.pagesWithTables should be rendered whole as additional [图N] page
 * images. Pages already cited by ANY figure entry are skipped (a caption-
 * matched "Table N" page already rides along whole; adding the same page
 * again would duplicate payload under the shared budget). Selection is
 * document order. Only decorative fallbacks may yield to an earlier table
 * after its image has been rendered successfully. Exported for unit testing (no pdf.js).
 */
export function selectTablePages(pagesWithTables, figures, maxPage) {
  const figList = Array.isArray(figures) ? figures : [];
  const covered = new Set(figList.map((f) => f?.page).filter(Boolean));
  const slots = Math.max(0, FIGURE_MAX_IMAGES - figList.length);
  const low = decorativePages(figList);
  const seen = new Set();
  const out = [];
  for (const p of (Array.isArray(pagesWithTables) ? pagesWithTables : []).slice().sort((a, b) => a - b)) {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 1 || (maxPage && n > maxPage)) continue;
    if (seen.has(n) || covered.has(n)) continue;
    if (out.length >= slots && !(low[out.length-slots]?.page > n)) break;
    seen.add(n);
    out.push(n);
  }
  return out;
}

/**
 * Pure detector: classify a page's pdf.js operator fn list into figure
 * signals. Counts raster image ops, vector paint ops, and text-showing ops,
 * then decides figure-bearing. Exported for unit testing (needs no pdf.js).
 *
 * A page is figure-bearing if it has any raster image op, OR enough vector
 * paint ops (>= FIGURE_VEC_OP_THRESHOLD) alongside little text
 * (< FIGURE_TEXT_THRESHOLD) - the signature of a diagram/chart rather than a
 * page of body text. `signal` ranks pages by figure density (image ops
 * weighted 3x vector ops) so the top-N render budget goes to the most
 * figure-dense pages.
 */
export function classifyPageOps(fnArray, OPS) {
  let imageOps = 0;
  let vecOps = 0;
  let textOps = 0;
  for (let k = 0; k < fnArray.length; k++) {
    const fn = fnArray[k];
    if (fn === OPS.paintImageXObject || fn === OPS.paintImageMaskXObject ||
        fn === OPS.paintInlineImageXObject || fn === OPS.paintImageXObjectRepeat) {
      imageOps++;
    } else if (fn === OPS.showText || fn === OPS.showSpacedText || fn === OPS.nextLineShowText) {
      textOps++;
    } else if (fn === OPS.constructPath || fn === OPS.stroke || fn === OPS.closeStroke ||
               fn === OPS.fill || fn === OPS.eoFill || fn === OPS.fillStroke ||
               fn === OPS.eoFillStroke || fn === OPS.closeFillStroke ||
               fn === OPS.closeEOFillStroke || fn === OPS.endPath) {
      vecOps++;
    }
  }
  const isFigure = imageOps > 0 || (vecOps >= FIGURE_VEC_OP_THRESHOLD && textOps < FIGURE_TEXT_THRESHOLD);
  const signal = imageOps * 3 + vecOps;
  return { imageOps, vecOps, textOps, isFigure, signal };
}

// --- CTM / bbox geometry (pure, unit-testable) ---
//
// pdf.js's operatorList exposes the raw content-stream operators with
// resources resolved but WITHOUT the page's default matrix (MediaBox/CropBox
// + /Rotate) baked in - that matrix is applied separately at render time via
// the Viewport.transform. So the transform (cm) ops tracked here accumulate a
// CTM in "default user space" (PDF coords, origin bottom-left, pre-rotation),
// and the Viewport.transform later maps that to device pixels. Crucially,
// getTextContent() item positions live in the SAME default user space, so
// figure bboxes and caption positions match directly with no viewport
// conversion - the viewport only enters when cropping a rendered page to
// canvas pixels.
//
// An image XObject is always painted in the unit square [0,1]x[0,1]; the
// preceding cm maps that square to the image's placement. So an image's
// default-user-space bbox = (accumulated CTM) x (unit square corners).

function multiplyMatrix(m1, m2) {
  // m1 x m2, each [a,b,c,d,e,f] = | a c e | b d f | 0 0 1 |
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
  ];
}

function applyMatrix(m, x, y) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function unitSquareBbox(ctm) {
  const p00 = applyMatrix(ctm, 0, 0);
  const p10 = applyMatrix(ctm, 1, 0);
  const p01 = applyMatrix(ctm, 0, 1);
  const p11 = applyMatrix(ctm, 1, 1);
  const xs = [p00[0], p10[0], p01[0], p11[0]];
  const ys = [p00[1], p10[1], p01[1], p11[1]];
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}

/**
 * Walk a page's pdf.js operator list tracking the graphics-state CTM stack
 * (transform premultiplies; save/restore push/pop) and return the default-
 * user-space bounding box of every raster image placement. Vector-only paths
 * (constructPath/stroke/fill) are NOT bbox'd here - they are far harder to
 * bound, and a vector-only figure page falls back to a whole-page render in
 * extractPdfFigures instead. paintImageXObjectRepeat carries its own transform
 * in args[3] (not via the cm stack), so its bbox is approximate (one tile).
 * Pure - exported for unit testing without pdf.js.
 */
export function extractFigureBboxes(fnArray, argsArray, OPS) {
  const boxes = [];
  let stack = [[1, 0, 0, 1, 0, 0]]; // identity CTM in default user space
  for (let k = 0; k < fnArray.length; k++) {
    const fn = fnArray[k];
    const args = argsArray[k];
    if (fn === OPS.transform) {
      // pdf.js's `transform` op follows the canvas post-multiply convention
      // (CTM' = CTM × args), NOT PDF's text-book prepend (args × CTM). A
      // translate applied before a scale must reach the final CTM UNSCALED so
      // the image lands at its on-page position; pre-multiplying scaled the
      // translate, throwing every bbox ~25x off-page -> degenerate (zero-area)
      // crops -> every figure fell back to a whole-page render. Real bug found
      // by dumping pdf.js's operator list for a LaTeX book page whose three
      // transforms (translate(36,315) -> scale(0.14) -> scale(1472,542)) should
      // place the unit square at (36,315)-size-209x77 but pre-multiply put it
      // at (7536,24330).
      stack[stack.length - 1] = multiplyMatrix(stack[stack.length - 1], args);
    } else if (fn === OPS.save) {
      stack.push(stack[stack.length - 1].slice());
    } else if (fn === OPS.restore) {
      if (stack.length > 1) stack.pop();
    } else if (
      fn === OPS.paintImageXObject || fn === OPS.paintImageMaskXObject ||
      fn === OPS.paintInlineImageXObject
    ) {
      const box = unitSquareBbox(stack[stack.length - 1]);
      // paintImageXObject's args[0] is the image XObject's objId (a name).
      // Two paints with the same objId are the SAME image painted at two
      // positions (a repeated logo/watermark/decoration, or the same figure
      // referenced twice) - tagged here so dedupeBoxesByName can drop the
      // duplicate before it wastes a figure slot. paintImageMaskXObject /
      // paintInlineImageXObject carry no resolvable name, so left untagged.
      if (fn === OPS.paintImageXObject && args && args[0] != null) box.name = args[0];
      boxes.push(box);
    } else if (fn === OPS.paintImageXObjectRepeat) {
      // args: [objId, repeatWidth, repeatHeight, mapTransform]
      const map = Array.isArray(args) ? args[3] : null;
      if (Array.isArray(map) && map.length >= 6) {
        const box = unitSquareBbox(map);
        if (args && args[0] != null) box.name = args[0];
        boxes.push(box);
      }
    }
  }
  return boxes;
}

/**
 * Drop boxes that reference the same named image XObject more than once on a
 * page. A repeated logo/watermark/decoration - or the same figure painted at
 * two positions - arrives as multiple bboxes sharing one `name` (the
 * paintImageXObject objId) at different positions; without this dedup each
 * would be cropped separately, yielding identical thumbnails (a real bug seen
 * on a LaTeX book: a page's same diagram painted twice produced two identical
 * figures that wasted 2 of the 6-figure budget). Keeps the LARGEST-area box
 * per name (the real figure placement, not a tiny repeat) and preserves the
 * first-occurrence order of the survivors. Boxes without a `name`
 * (mask/inline images, or pre-existing callers that don't tag names) are kept
 * untouched. Runs BEFORE mergeBoxes and the per-page cap so a duplicate never
 * wastes a figure slot that a different figure could have used. Pure -
 * exported for unit testing without pdf.js.
 */
export function dedupeBoxesByName(boxes) {
  if (!boxes.length) return [];
  const seen = new Map(); // name -> { ref, area }
  const out = [];
  for (const b of boxes || []) {
    if (b.name == null) { out.push(b); continue; }
    const curArea = (b.x1 - b.x0) * (b.y1 - b.y0);
    const prev = seen.get(b.name);
    if (!prev) {
      seen.set(b.name, { ref: b, area: curArea });
      out.push(b);
    } else if (curArea > prev.area) {
      // Larger placement wins - replace the earlier survivor in place.
      const idx = out.indexOf(prev.ref);
      if (idx >= 0) out[idx] = b;
      prev.ref = b;
      prev.area = curArea;
    }
  }
  return out;
}

/**
 * Merge boxes that overlap or sit within `gap` units of each other. A figure
 * built from several subpanel images (a/b/c) arrives as separate placements
 * and should be cropped as one region. Iterates to a fixpoint so transitive
 * merges (A near B near C) collapse. Pure - exported for unit testing.
 */
export function mergeBoxes(boxes, gap = 0) {
  if (!boxes.length) return [];
  const merged = boxes.map((b) => ({ x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 }));
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < merged.length; i++) {
      for (let j = i + 1; j < merged.length; j++) {
        const a = merged[i], b = merged[j];
        const near = (a.x0 - gap) <= b.x1 && (b.x0 - gap) <= a.x1 &&
                     (a.y0 - gap) <= b.y1 && (b.y0 - gap) <= a.y1;
        if (near) {
          a.x0 = Math.min(a.x0, b.x0); a.y0 = Math.min(a.y0, b.y0);
          a.x1 = Math.max(a.x1, b.x1); a.y1 = Math.max(a.y1, b.y1);
          merged.splice(j, 1);
          changed = true;
          break;
        }
      }
      if (changed) break;
    }
  }
  return merged;
}

/**
 * Pair each figure bbox with its nearest caption text item. Captions are text
 * runs starting with "Figure N" / "Fig. N" / "Table N" / Chinese "图 N" /
 * "表 N"; the caption is the anchor that lets the model place a figure
 * relative to body text that references "Figure N" - without needing page
 * markers in the (page-boundary-less) wasm markdown. Nearest by Euclidean
 * distance in default user space, gated by maxDist (a caption far from every
 * figure is ignored rather than mis-paired). textItems are pdf.js
 * getTextContent() items ({str, transform:[a,b,c,d,e,f]}). Pure - exported
 * for unit testing.
 */
export function findCaptions(textItems, figureBboxes, opts = {}) {
  const maxDist = opts.maxDist != null ? opts.maxDist : Infinity;
  const capRe = opts.captionRe || /^(figure|fig\.?|table|图|表)\s*\d+/i;
  // Collect caption-candidate text runs (those starting with "Figure N"/"图N"/etc.).
  const captions = [];
  for (const it of textItems || []) {
    if (!it || !it.str) continue;
    const s = it.str.trim();
    if (!s || !capRe.test(s)) continue;
    const t = it.transform || [1, 0, 0, 1, 0, 0];
    captions.push({ str: s, x: t[4], y: t[5] });
  }
  return figureBboxes.map((box) => {
    let best = null, bestDist = Infinity;
    for (const cap of captions) {
      // Point-to-rectangle distance (0 when inside), NOT distance to the bbox
      // center: captions are left-aligned at the page margin / the figure's
      // left edge, not centered under the figure, so a center metric over-
      // penalizes the horizontal offset and rejects perfectly good captions
      // (e.g. "Figure 1.1" sitting just below a figure's left edge measured
      // 119u to-center vs 19u to-edge on a real fixture). dx/dy are the clamped
      // separations from the point to the nearest rectangle edge.
      const dx = Math.max(box.x0 - cap.x, 0, cap.x - box.x1);
      const dy = Math.max(box.y0 - cap.y, 0, cap.y - box.y1);
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d < bestDist && d <= maxDist) { bestDist = d; best = cap.str; }
    }
    return best;
  });
}

// --- render helpers (need a real DOM/canvas - not unit-tested) ---

// Map a default-user-space bbox to device (canvas-pixel) coords via the
// viewport transform. Transforms all four corners and takes the axis-aligned
// min/max so a rotated page still yields a correct crop rectangle.
function userBoxToDevice(box, transform) {
  const corners = [[box.x0, box.y0], [box.x1, box.y0], [box.x0, box.y1], [box.x1, box.y1]];
  const ps = corners.map(([x, y]) => applyMatrix(transform, x, y));
  const xs = ps.map((p) => p[0]), ys = ps.map((p) => p[1]);
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}

function clampPad(dBox, pad, cw, ch) {
  const x0 = Math.max(0, Math.floor(dBox.x0 - pad));
  const y0 = Math.max(0, Math.floor(dBox.y0 - pad));
  const x1 = Math.min(cw, Math.ceil(dBox.x1 + pad));
  const y1 = Math.min(ch, Math.ceil(dBox.y1 + pad));
  return { x0, y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}

// Every canvas below is read back for JPEG encoding. Prefer a stable CPU
// backing store so switching Canvas backends does not change duplicate keys.
// JPEG-encode a canvas, downscaling so the longest edge stays within the cap.
// Vision-model token cost scales with resolution and figures are resent every
// turn from history, so a tight cap compounds across the whole session.
function cappedJpeg(srcCanvas, w, h) {
  const longEdge = Math.max(w, h);
  if (longEdge <= FIGURE_MAX_LONG_EDGE) return srcCanvas.toDataURL('image/jpeg', 0.7);
  const s = FIGURE_MAX_LONG_EDGE / longEdge;
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * s));
  c.height = Math.max(1, Math.round(h * s));
  c.getContext('2d', { willReadFrequently: true }).drawImage(srcCanvas, 0, 0, c.width, c.height);
  const url = c.toDataURL('image/jpeg', 0.7);
  c.width = c.height = 0;
  return url;
}

function cropCanvasToJpeg(srcCanvas, crop) {
  const c = document.createElement('canvas');
  c.width = crop.w; c.height = crop.h;
  const cx = c.getContext('2d', { willReadFrequently: true });
  cx.fillStyle = '#ffffff'; // PDFs have no background; avoid black-on-black JPEGs
  cx.fillRect(0, 0, crop.w, crop.h);
  cx.drawImage(srcCanvas, crop.x0, crop.y0, crop.w, crop.h, 0, 0, crop.w, crop.h);
  const url = cappedJpeg(c, crop.w, crop.h);
  c.width = c.height = 0;
  return url;
}

/**
 * Detect figure-bearing pages, then for each: render the page ONCE and crop
 * the actual figure regions (via operatorList bboxes) rather than the whole
 * page - tighter images, less token waste. Each figure is paired with its
 * detected caption (the positional anchor). Vector-only figure pages (no
 * raster images - a flowchart/diagram) and full-page figures fall back to a
 * whole-page render. Returns [{url, caption, page}] (caption may be null).
 * Best-effort: unreadable pages are skipped and any thrown error propagates to
 * extractPdfContent's catch (which yields []). Creates a fresh byte buffer
 * (pdf.js detaches the buffer it's given; the wasm path may have consumed it).
 */
async function extractPdfFigures(bytes, signal) {
  const lib = await getPdfLib();
  return withPdfDocument(lib, new Uint8Array(bytes), signal, doc => collectFigures(doc, lib.OPS, signal));
}

// Different pages may carry independent captions or table provenance.
// JPEG bytes can change between renders. Only compare across pages for
// image-only scans and uncaptioned crops, using the full lossless pixels before JPEG encoding.
export function uniqueFigures(figures) {
  const scans = new Set(), seen = new Map(), out = [];
  for (const {scanKey,...figure} of figures) {
    const page = figure.page;
    if (!seen.has(page)) seen.set(page,new Set());
    const local = seen.get(page);
    if (local.has(figure.url) || (scanKey && scans.has(scanKey))) continue;
    local.add(figure.url);
    if (scanKey) scans.add(scanKey);
    out.push(figure);
  }
  return out;
}

export async function rasterIdentity(canvas, crop) {
  const {x0=0,y0=0,w:width,h:height} = crop || {w:canvas.width,h:canvas.height};
  const pixels = canvas.getContext('2d').getImageData(x0,y0,width,height).data;
  const digest = await crypto.subtle.digest('SHA-256',pixels);
  return width+'x'+height+':'+Array.from(new Uint8Array(digest)).join('.');
}

async function collectFigures(doc, OPS, signal) {
  const numPages = doc.numPages;
  const scanPages = Math.min(numPages, FIGURE_MAX_SCAN_PAGES);
  if (numPages > FIGURE_MAX_SCAN_PAGES) {
    console.log(`browsa[pdf-figures]: ${numPages} pages; scanning first ${FIGURE_MAX_SCAN_PAGES} for figures, rest dropped`);
  }


  // Consume pages in document order. Stop decoding as soon as the same
  // pre-deduplication budget is full, releasing each operator list after use.
  // A page qualifies via classifyPageOps's gate (raster image ops, OR a low-text
  // vector page - the classic diagram signature). The ONE case that gate misses
  // is a high-text vector page (vecOps>=40 AND textOps>=40): a matplotlib-style
  // chart whose many axis/legend labels push textOps over the threshold, so the
  // gate reads it as "body text with rules" and rejects it. Such a page is a real
  // figure IFF it carries a "Figure N" caption - so we confirm with getTextContent
  // ONLY on those ambiguous pages (not every page, to bound cost). This also
  // drops high-text vector pages WITHOUT a caption (tables, ruled pseudocode
  // boxes) that a naive vecOps-only gate would falsely admit.
  const CAPTION_RE = /^(figure|fig\.?|table|图|表)\s*\d+/i;
  const figures = [];
  for (let i = 1; i <= scanPages && figures.length < FIGURE_MAX_IMAGES; i++) {
    signal.throwIfAborted();
    let page;
    try {
      page = await doc.getPage(i);
      const ops = await page.getOperatorList();
      const c = classifyPageOps(ops.fnArray, OPS);
      let isFig = c.isFigure;
      if (!isFig && c.vecOps >= FIGURE_VEC_OP_THRESHOLD && c.textOps >= FIGURE_TEXT_THRESHOLD) {
        try {
          const tc = await page.getTextContent();
          isFig = (tc.items || []).some((it) => it && it.str && CAPTION_RE.test(it.str.trim()));
        } catch (_) { /* unreadable text layer -> treat as not-a-figure */ }
      }
      if (!isFig) continue;
      signal.throwIfAborted();
      const pageFigs = await extractFiguresFromPage(page, OPS, ops, c);
      figures.push(...pageFigs.slice(0, FIGURE_MAX_IMAGES-figures.length));
    } catch (error) {
      signal.throwIfAborted();
      console.warn('browsa[pdf-figures]: skipped page', i, error);
    } finally {
      page?.cleanup();
    }
  }
  const unique = uniqueFigures(figures);
  // Present figures in document reading order (page-ascending). Selection is
  // already page-ascending, so this is a no-op on the page key, but it still
  // enforces within-page reading order across the per-page cap and dedupe, and
  // guarantees the figures section + image_url blocks follow the body's order -
  // what caption-anchoring needs, especially for the "Figure on page N" fallback
  // labels. Array.sort is stable in Chrome 114+, so figures from the same page
  // retain their within-page reading order (set by extractFiguresFromPage).
  unique.sort((a, b) => (a.page || 0) - (b.page || 0));
  console.log(`browsa[pdf-figures]: extracted ${unique.length} figure(s) (${figures.length - unique.length} duplicate(s) dropped):`, unique.map((f, i) => `#${i + 1} p${f.page || '?'} "${(f.caption || '').slice(0, 40) || '(no caption)'}"`).join(', ') || '(none)');
  return unique;
}

/**
 * Render whole pages as vision attachments for the table-page attach (wired
 * in extractPdfContent; the page SELECTION is the pure selectTablePages()).
 * DOM-bound like extractPdfFigures (pdf.js + canvas) and covered by the same
 * not-unit-tested-in-CI convention. Same render-scale rule and JPEG cap as
 * the figure pass, so a table page costs the same per-image budget. Rationale:
 * a model reading page images beats text-layer parsing on complex tables
 * (OpenRouter extract-tables tutorial, 2026-10: 644/644 cells incl. rough
 * scans, vs silently-mangled text-layer output) — and the wasm markdown
 * serializes tables lossily even when its layout pass flags them. Best-effort
 * per page: an unreadable page is skipped, the rest still attach.
 */
/** Render one page onto a white canvas at the shared figure-readability scale
 * (also returns the viewport: the figure pass maps PDF boxes through its
 * transform). One render rule for table pages and figure pages. */
async function renderPageCanvas(page) {
  const vp1 = page.getViewport({ scale: 1 });
  const scale = Math.min(2, FIGURE_RENDER_WIDTH / Math.max(1, vp1.width));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  // Context attributes are locked on the first getContext. Match PDF.js
  // getNoAlphaContext for the white page destined for JPEG. Keep the
  // renderer's intermediate transparency groups separate.
  const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
  ctx.fillStyle = '#ffffff'; // PDFs have no background; avoid black-on-black JPEGs
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport }).promise;
  return { canvas, viewport };
}

async function renderTablePages(bytes, pageNums, signal) {
  const lib = await getPdfLib();
  return withPdfDocument(lib, new Uint8Array(bytes), signal, async doc => {
    const out = [];
    for (const n of pageNums) {
      signal.throwIfAborted();
      try {
        const page = await doc.getPage(n);
        const { canvas } = await renderPageCanvas(page);
        out.push({ url: cappedJpeg(canvas, canvas.width, canvas.height), caption: `Table on page ${n}`, page: n });
        canvas.width = canvas.height = 0;
        page.cleanup();
      } catch (e) {
        console.warn(`browsa[pdf-tables]: page ${n} render failed, skipped:`, e?.message || e);
      }
    }
    return out;
  });
}

// Extract (and render) the figures on a single page. Renders the page exactly
// once and slices figure regions out of that single render, so multiple
// figures on one page share the render cost. See extractPdfFigures for caps.
async function extractFiguresFromPage(page, OPS, opList, classification) {
  const view = page.view || [0, 0, 1, 1]; // [x0,y0,x1,y1] in default user space
  const userW = view[2] - view[0], userH = view[3] - view[1];
  const pageArea = Math.max(1, userW * userH);

  let boxes = extractFigureBboxes(opList.fnArray, opList.argsArray, OPS);
  // Drop same-image duplicates (same XObject painted at multiple positions)
  // before merge + cap, so a duplicate never wastes a figure slot.
  boxes = dedupeBoxesByName(boxes);
  boxes = mergeBoxes(boxes, userW * 0.03);
  // Reading order: top-to-bottom (default user space y grows upward, so
  // descending y), then left-to-right. Caps figures per page for diversity.
  boxes.sort((a, b) => ((b.y0 + b.y1) - (a.y0 + a.y1)) || ((a.x0 + a.x1) - (b.x0 + b.x1)));

  // Render the page once at a readable scale (reused for every crop below and
  // for the whole-page fallbacks).
  const { canvas, viewport } = await renderPageCanvas(page);
  try {
    const result = await encodePageFigures(page, boxes, canvas, viewport, pageArea, userH, view, classification);
    if (!classification.textOps && classification.imageOps && result.length === 1 && !result[0].caption && !result[0].scanKey) {
      try { result[0].scanKey = await rasterIdentity(canvas); }
      catch { /* Keep the scan when identity cannot be verified. */ }
    }
    return result;
  } finally {
    canvas.width = canvas.height = 0;
  }
}

async function encodePageFigures(page, boxes, canvas, viewport, pageArea, userH, view, classification) {
  const pageNum = page.pageNumber;
  const wholePageUrl = () => cappedJpeg(canvas, canvas.width, canvas.height);

  // Vector-only figure page (diagram/flowchart/table): no raster bboxes to
  // crop — the whole page IS the figure. Still pair the page's own caption
  // ("Figure N: …" / "Table N: …") against the full-page box: vector-drawn
  // figures (TikZ diagrams, matplotlib charts, ruled tables) otherwise lost
  // their caption entirely and the model could only anchor them as a weak
  // "Figure on page N". findCaptions returns the first caption-starting text
  // run on the page (all runs sit inside the page box, distance 0).
  if (!boxes.length) {
    let cap = null;
    try {
      const tc = await page.getTextContent();
      const pageBox = { x0: view[0], y0: view[1], x1: view[2], y1: view[3] };
      cap = findCaptions(tc.items, [pageBox], { maxDist: Infinity })[0] || null;
    } catch (_) { /* caption is optional on the fallback path */ }
    return [{ url: wholePageUrl(), caption: cap, page: pageNum }];
  }

  // Captions live in default user space (same coords as `boxes`).
  let captions;
  try {
    const tc = await page.getTextContent();
    captions = findCaptions(tc.items, boxes, { maxDist: userH * 0.15 });
  } catch (_) {
    captions = boxes.map(() => null);
  }

  const out = [];
  for (let i = 0; i < boxes.length; i++) {
    if (out.length >= FIGURE_MAX_PER_PAGE) break;
    const box = boxes[i];
    const area = (box.x1 - box.x0) * (box.y1 - box.y0);
    if (area < pageArea * 0.02) continue; // decorative, skip
    const cap = captions[i] || null;
    if (area >= pageArea * 0.6) { // full-page figure - whole-page render
      out.push({ url: wholePageUrl(), caption: cap, page: pageNum });
      continue;
    }
    const crop = clampPad(userBoxToDevice(box, viewport.transform), 10, canvas.width, canvas.height);
    if (crop.w < 20 || crop.h < 20) { // bbox likely wrong - fall back to whole page
      out.push({ url: wholePageUrl(), caption: cap, page: pageNum });
      continue;
    }
    // Identical uncaptioned raster crops (e.g. recurring slide logos)
    // must not crowd out later tables. Never compare two captioned pages.
    const figure = { url: cropCanvasToJpeg(canvas, crop), caption: cap, page: pageNum };
    if (!cap) {
      try { figure.scanKey = await rasterIdentity(canvas, crop); }
      catch { /* An unreadable crop remains distinct. */ }
    }
    out.push(figure);
  }
  // Page classified as figure-bearing but every box was decorative/skipped -
  // don't lose the page entirely; render it whole as a last resort.
  if (!out.length) out.push({ url: wholePageUrl(), caption: null, page: pageNum,
    decorative: captions.every(c => !c) && boxes.length === 1 &&
      classification.vecOps < FIGURE_VEC_OP_THRESHOLD &&
      (boxes[0].x1-boxes[0].x0)*(boxes[0].y1-boxes[0].y0) < pageArea*.005 });
  return out;
}

/**
 * Primary PDF extraction path: pdf-inspector-wasm (full layout/table/heading
 * reconstruction, running in a Worker — see pdf-inspector-worker-client.js),
 * falling back to the plain-text pdf.js join (extractPdfText above) when the
 * worker is unavailable/times out or its result fails the usability check.
 * Never throws — the pdf.js fallback path is awaited directly, and only its
 * own failure propagates (matching extractPdfText's existing throw contract,
 * so sidepanel.js's caller needs no new catch logic).
 */
export async function extractPdfContent(base64, opts = {}) {
  opts.signal?.throwIfAborted();
  const { maxChars = DEFAULT_MAX_CHARS } = opts;
  const bytes = base64ToUint8Array(base64);
  const t0 = performance.now();

  // Three INDEPENDENT passes over the bytes — wasm text, outline, figures
  // each open their own pdf.js doc / worker call from a fresh byte copy.
  // Running them concurrently (rather than sequentially) cuts wall-clock to
  // the slowest single pass: outline used to serialize AFTER the wasm result
  // and figures after that, roughly summing the attach wait. Each pass is
  // individually fail-open — a failure can never corrupt the text result.
  const outlinePromise = (opts.extractOutline !== false)
    ? raceWithTimeout(signal => extractPdfOutline(bytes, signal), OUTLINE_TIMEOUT_MS, null, opts.signal).catch(() => null)
    : Promise.resolve(null);
  const figuresPromise = opts.extractFigures
    ? raceWithTimeout(signal => opts._extractFigures
      ? opts._extractFigures(null, bytes, opts)
      : extractPdfFigures(bytes, signal), FIGURE_TIMEOUT_MS, [], opts.signal)
        .catch((e) => {
          console.warn('browsa: pdf figure extraction failed, continuing text-only', e?.message || e);
          return [];
        })
    : Promise.resolve([]);

  let result;
  const diagnostics = {};
  let inspectorEncodingIssue = false;
  try {
    const { processPdfViaWorker } = await import('./pdf-inspector-worker-client.js');
    // includePageMarkers stamps `<!-- Page N -->` between pages; they are
    // normalized to visible `[Page N]` lines below. Without them the markdown
    // is a page-boundary-less stream: the model can't cite "page 12" and the
    // Figures section can only offer weak "Figure on page N" hints. The
    // markers also let the auto-summarizer preserve page positions through
    // compression and let paper prompts cite section→page mappings.
    opts.signal?.throwIfAborted();
    const response = await processPdfViaWorker(new Uint8Array(bytes), { profile: 'fidelity', includePageMarkers: true }, { transfer: true, signal: opts.signal });
    Object.assign(diagnostics, response?.result?.diagnostics);
    inspectorEncodingIssue = !!response?.result?.hasEncodingIssues;
    if (response?.ok && isUsableWasmResult(response.result)) {
      const r = response.result;
      // Strip repeating headers/footers/page numbers from the engine's
      // per-page markdown blocks BEFORE capping: the votes need all page
      // blocks, and the strip shrinks the text the cap then measures.
      let text = normalizePageMarkers(stripMarkdownPageFurniture(r.markdown));
      // Share a single bounded PDF.js pass across table and prose repairs.
      // Keep the inspector output when coordinates are unavailable.
      const layoutStart = performance.now();
      const progress = {};
      try {
        const selected = layoutPlan(text, r.layout, maxChars, r.pageCount);
        if (selected.length) {
          const repaired = await raceWithTimeout(async signal => {
            const lib = await getPdfLib();
            return withPdfDocument(lib, new Uint8Array(bytes), signal,
              doc => repairPages(text, selected, doc, lib.OPS, signal, progress, reconstructPageText));
          }, 5000, null, opts.signal);
          if (repaired == null) diagnostics.layoutTimeout = true;
          text = repaired ?? progress.snapshot?.() ?? text;
        }
      } catch (error) {
        console.warn('browsa: keeping original PDF layout', error);
      } finally {
        diagnostics.layout = progress.stats || {selected:0};
        diagnostics.layoutMs = Math.round(performance.now() - layoutStart);
      }
      const wasCapped = text.length > maxChars;
      if (wasCapped) {
        const safeCut = findSafeTruncationPoint(text, maxChars);
        text = text.slice(0, safeCut) + `\n\n[... truncated at ${maxChars} chars ...]`;
      }
      result = {
        text,
        numPages: r.pageCount,
        pagesRead: r.pageCount,
        wasCapped,
        viaWasm: true,
        pdfType: r.pdfType,
        confidence: r.confidence,
        pagesNeedingOcr: r.pagesNeedingOcr || [],
        // Document Info metadata + layout signals the engine already computed
        // but the plain-text path had no use for: the embedded title (better
        // than a filename-ish tab title for papers), which pages carry
        // tables/multi-column layout, and whether glyphs came out garbled.
        // All optional — surfaced via the attach system message and the paper
        // analysis prompt, never injected into the body text. The engine's
        // flag is OR'd with our own U+FFFD measurement (opendataloader's
        // replacement-char signal) so a CID-font garbage extraction flags
        // even when the engine's own detector stayed silent.
        docTitle: typeof r.title === 'string' ? r.title.trim() : '',
        layout: {
          pagesWithTables: Array.isArray(r.layout?.pagesWithTables) ? r.layout.pagesWithTables : [],
          pagesWithColumns: Array.isArray(r.layout?.pagesWithColumns) ? r.layout.pagesWithColumns : []
        },
        hasEncodingIssues: !!r.hasEncodingIssues ||
          measureReplacementCharRatio(text) >= REPLACEMENT_CHAR_RATIO_WARN
      };
    }
  } catch (e) {
    opts.signal?.throwIfAborted();
    console.warn('browsa: pdf-inspector-wasm extraction failed, falling back to pdf.js', e);
  }

  opts.signal?.throwIfAborted();
  if (!result) {
    // _extractText is a test seam mirroring _extractFigures: the real
    // extractPdfText needs pdf.js, which cannot load in bare Node.
    const legacy = await (opts._extractText || extractPdfText)(null, opts, bytes);
    // pdf.js doesn't throw on a page with no text layer -- it just joins an
    // empty string per page. Unlike a Mixed-type document (some real pages,
    // some scanned; partial text is still strictly useful and must NOT be
    // rejected here), a wholly-scanned PDF's legacy text comes back entirely
    // empty with no exception to trigger sidepanel.js's existing placeholder
    // fallback. opendataloader routes such pages to an OCR backend; browsa's
    // equivalent is the vision pipeline it already runs for figures — a
    // scanned page is one page-filling raster paint, which the figure pass
    // renders whole, so those page images are attached instead of dropping
    // the document on the floor.
    if (isEmptyText(legacy.text)) {
      const allFigures = await figuresPromise;
      opts.signal?.throwIfAborted();
      const pageImages = allFigures.slice(0, SCANNED_MAX_PAGE_IMAGES);
      if (!pageImages.length) {
        throw new Error('pdf.js extraction produced no text (likely a scanned/image-only PDF)');
      }
      // The note keeps the "[PDF file" prefix: hasPdfTrace() scans stored
      // history for that shape to gate the wasm warm-up on panel init.
      result = {
        text: `[PDF file — scanned, no text layer]\n` +
          `This document has no extractable text (likely scanned pages). ` +
          `The first ${pageImages.length} of ${legacy.numPages || pageImages.length} pages are attached below as page images in reading order — read the images directly to answer.`,
        numPages: legacy.numPages,
        pagesRead: legacy.pagesRead,
        wasCapped: false,
        viaWasm: false,
        scanned: true
      };
    } else {
      result = {
        ...legacy,
        viaWasm: false,
        hasEncodingIssues: inspectorEncodingIssue || measureReplacementCharRatio(legacy.text) >= REPLACEMENT_CHAR_RATIO_WARN
      };
    }
  }

  // Prefer resolved bookmarks. Only infer navigation from a complete,
  // numbered document when there is room in the existing character budget.
  if (!result.scanned) {
    result.tableWarning = uncertainTable(result.text);
    result.coverage = pageCoverage(result.text, result.numPages, result.wasCapped);
    if (result.wasCapped) result.pagesRead = result.coverage.marked;
  }
  const outline = await outlinePromise;
  opts.signal?.throwIfAborted();
  if (Array.isArray(outline) && outline.length >= 3) result.outline = outline;
  let inferred = false;
  if (result.viaWasm && !result.wasCapped && opts.extractOutline !== false && !result.outline?.some(o => o.page)) {
    const sections = sectionIndex(result.text, result.numPages);
    if (sections.length && formatOutlineMarkdown(sections, true).length + 2 + result.text.length <= maxChars) {
      result.outline = sections;
      inferred = true;
    }
  }
  if (Array.isArray(result.outline) && result.outline.length >= 3) {
    result.text = formatOutlineMarkdown(result.outline, inferred) + '\n\n' + result.text;
  }

  if (result.tableWarning) {
    result.text = '[Some table rows or exponents could not be verified. Consult the original page before citing values.]\n' + result.text;
  }
  if (result.coverage?.truncated && result.coverage.last) {
    result.text = `[Partial PDF: last retained page marker ${result.coverage.last} of ${result.numPages}. The last page may be incomplete.]\n` + result.text;
  }
  if (result.coverage?.uncertain && result.numPages > 1 && maxChars >= 100) {
    result.text = '[Incomplete page mapping. Do not infer exact page numbers across gaps.]\n' + result.text;
  }

  if (diagnostics.layout?.partial) {
    const before = result.text.length;
    result.text = compactRecoveryContext(result.text);
    diagnostics.layout.recoveryCharsSaved = before - result.text.length;
  }

  // Figures: awaited (not serialized) — the pass started concurrently above.
  // On the scanned fallback the figures ARE the attached pages: re-slice to
  // the same cap the note announced (the slice is over the identical source
  // array, so the count matches what the text promises).
  const allFigures = await figuresPromise;
  opts.signal?.throwIfAborted();

  // Table pages (wasm path only, 2026-10-28): the engine's layout pass flags
  // which pages carry tables, but its markdown serializes them lossily — and
  // a model reading page IMAGES beats every text-layer parser on complex
  // tables (OpenRouter extract-tables tutorial: 644/644 cells incl. rough
  // scans). Render the flagged pages whole and ride them in the SAME [图N]
  // channel and budget as figures. Page-level dedupe: a page already cited by
  // a figure entry either had its caption-matched whole-page table attached
  // (the common academic case) or contributed a crop — attaching both would
  // duplicate payload under the shared FIGURE_MAX_IMAGES budget, so covered
  // pages are skipped; uncaptioned table pages are exactly the gap this
  // closes. Fail-open: any render error drops the table pages, never the
  // text result.
  if (opts.extractFigures && result.viaWasm && result.layout?.pagesWithTables?.length) {
    const tablePages = selectTablePages(result.layout.pagesWithTables, allFigures, result.numPages || 0);
    if (tablePages.length) {
      // Same shape as the figure pass: a race INSIDE extractPdfContent so a
      // hung pdf.js render costs the table pages, never the text result —
      // the orchestrator's outer cap would otherwise throw the whole extract
      // (text included) to the placeholder on a single image-side hang.
      const extra = await raceWithTimeout(
        signal => opts._renderTablePages
          ? opts._renderTablePages(null, bytes, tablePages)
          : renderTablePages(bytes, tablePages, signal),
        TABLE_PAGES_TIMEOUT_MS, [], opts.signal
      ).catch((e) => {
        console.warn('browsa: pdf table-page rendering failed, continuing text-only:', e?.message || e);
        return [];
      });
      if (extra.length) {
        const overflow = allFigures.length + extra.length - FIGURE_MAX_IMAGES;
        if (overflow > 0) {
          for (const f of decorativePages(allFigures).slice(0,overflow)) {
            allFigures.splice(allFigures.indexOf(f),1);
          }
        }
        allFigures.push(...extra);
        // Stable sort keeps the existing document order and interleaves the
        // table pages, so [图N] numbering follows reading order.
        allFigures.sort((a, b) => (a.page || 0) - (b.page || 0));
        console.log(`browsa[pdf]: attached ${extra.length} uncaptioned table page(s) as page images: p${tablePages.join(', p')}`);
      }
    }
  }
  opts.signal?.throwIfAborted();
  diagnostics.totalMs = Math.round(performance.now() - t0);
  result.diagnostics = diagnostics;
  result.figureImages = result.scanned ? allFigures.slice(0, SCANNED_MAX_PAGE_IMAGES) : allFigures;
  console.log(`browsa[pdf]: extract done in ${Math.round(performance.now() - t0)}ms ` +
    `(viaWasm=${result.viaWasm}, ${result.numPages}p, outline=${result.outline?.length || 0}, figures=${result.figureImages?.length || 0}${result.scanned ? ', scanned' : ''})`);
  return result;
}
