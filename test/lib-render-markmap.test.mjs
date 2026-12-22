// test/lib-render-markmap.test.mjs — structural regression tests for the
// ```markmap fenced-code-block rendering pipeline (lib/sidepanel/render.js),
// ported from auditing BiliNote's markmap-based mind-map notes. Same
// treatment as the existing echarts tests in test/lib-render.test.mjs: no
// real markmap-lib/markmap-view engine load (heavy, and markmap-view needs
// a real laid-out DOM to measure text extents, not worth it for a unit
// test) — instead assert the source actually wires the real API up the way
// the mermaid/echarts precedent does.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const src = await readFile(new URL('../lib/sidepanel/render.js', import.meta.url), 'utf8');

test('renderMarkmap selects code.language-markmap blocks', () => {
  assert.match(src, /el\.querySelectorAll\('code\.language-markmap'\)/);
});

test('renderMarkmap lazily loads markmap-lib and markmap-view vendor bundles', () => {
  assert.match(src, /import\(['"]\.\.\/vendor\/markmap-lib\.bundle\.js['"]\)/);
  assert.match(src, /import\(['"]\.\.\/vendor\/markmap-view\.bundle\.js['"]\)/);
});

test('renderMarkmap loads markmap-lib and markmap-view in parallel (Promise.all), not sequentially', () => {
  // markmap-lib (1.7MB) and markmap-view (80KB) are independent — parallel
  // load avoids markmap-view waiting behind markmap-lib's much larger parse time.
  assert.match(src, /Promise\.all\(\[getMarkmapLib\(\), getMarkmapView\(\)\]\)/);
});

test('renderMarkmap injects markmap-view\'s globalCSS once on first load', () => {
  assert.match(src, /style\.textContent = markmapViewModule\.globalCSS/);
  assert.match(src, /document\.head\.appendChild\(style\)/);
});

test('renderMarkmap transforms the code block source via Transformer and renders via Markmap.create', () => {
  assert.match(src, /new lib\.Transformer\(\)\.transform\(source\)/);
  assert.match(src, /view\.Markmap\.create\(svgEl, \{\}, root\)/);
});

test('renderMarkmap strips the stale KaTeX HTML branch BEFORE Markmap.create measures the nodes', () => {
  // This extension ships no katex.css, so .katex-html is an unstyled duplicate
  // and <annotation> leaks as text. Removing it first keeps layout measurement
  // on the MathML that actually remains.
  const stripAt = src.indexOf('stripMarkmapKatexHtml(root)');
  const createAt = src.indexOf('view.Markmap.create(svgEl, {}, root)');
  assert.ok(stripAt > 0, 'stripMarkmapKatexHtml(root) must be wired');
  assert.ok(stripAt < createAt, 'the strip must run before create (layout measures the final content)');
});

test('renderMarkmap wraps the diagram in .markmap-diagram containing an svg.markmap-svg', () => {
  assert.match(src, /wrapper\.className = 'markmap-diagram'/);
  assert.match(src, /svgEl\.setAttribute\('class', 'markmap-svg'\)/);
});

test('renderMarkmap regression: a render failure must replace the wrapper actually in the DOM, not the already-detached <pre>', () => {
  // The wrapper is inserted (pre.replaceWith(wrapper)) BEFORE Markmap.create
  // runs, because markmap-view needs a DOM-attached <svg> to measure text
  // extents during layout — unlike mermaid/echarts, whose risky work all
  // happens before their own replaceWith. A naive catch block that calls
  // pre.replaceWith(errDiv) here would be a no-op (pre is already detached),
  // silently leaving a broken/empty diagram visible instead of the error UI.
  assert.match(src, /wrapper\.replaceWith\(_diagramErrorCard\('Markmap'/,
    'the catch block must replace the wrapper, not the stale pre reference');
});

test('renderMarkmap error UI is the SHARED diagram error card: message + copy button + collapsible raw source', () => {
  // 2026-09-30 批B：markmap 手搓的 .markmap-error 卡（硬编码中文按钮）换成
  // 与 echarts 共享的 _diagramErrorCard（.mermaid-error 样式族 + i18n 的
  // mermaidCopyCode/mermaidViewSource 键）——错误卡与 mermaid 同构且不再
  // 在英文界面漏中文。
  assert.match(src, /_diagramErrorCard\('Markmap', source, e\)/);
  assert.match(src, /function _diagramErrorCard\(/);
  assert.match(src, /errDiv\.className = 'mermaid-error'/, 'shared card rides the styled .mermaid-error family');
});

test('addCodeCopyButtons excludes markmap (alongside our renderer languages) from highlight.js syntax highlighting', () => {
  // echarts/smiles/pdb joined the skip list (2026-09-13), nn (2026-09-14):
  // no hljs grammar exists for them and the attempt logs a console warning
  // per block. 2026-09-20 deepening pass: the list became FENCED_RENDERERS
  // (single home for the renderer fan-out) + diff/patch; the skip set derives
  // from it, so pin the derivation and the list contents.
  assert.match(src, /HLJS_SKIP_LANGS = new Set\(\[\.\.\.FENCED_RENDERERS, 'diff', 'patch'\]\)/);
  assert.match(src, /FENCED_RENDERERS = \['mermaid', 'echarts', 'markmap', 'smiles', 'pdb', 'dot'\]/);
});

test('renderMarkmap is exported', () => {
  assert.match(src, /export async function renderMarkmap\(el\)/);
});

// ─── Toolbar (zoom/reset/copy/export) ────────────────────────────────────────
// markmap-view is built on d3-zoom and already drives its own transform on
// the inner <g> — reusing mermaid's viewBox-mutation zoom functions would
// fight that instead of cooperating with it, so the toolbar must drive
// markmap-view's own .fit()/.rescale() API. This requires Markmap.create()'s
// return value to actually be captured, not discarded.

test('renderMarkmap captures Markmap.create()\'s return value instead of discarding it', () => {
  assert.match(src, /const mm = view\.Markmap\.create\(svgEl, \{\}, root\)/,
    'the Markmap instance must be kept so the toolbar can call .fit()/.rescale() on it');
});

test('renderMarkmap appends a toolbar only on the success path, using the same mm instance', () => {
  assert.match(src, /wrapper\.appendChild\(_markmapToolbar\(mm, source, svgEl, wrapper\)\)/);
});

test('_markmapToolbar reuses the shared _diagramToolbar (mermaid-toolbar/mermaid-btn CSS classes)', () => {
  const fnMatch = src.match(/function _markmapToolbar\([^)]*\)\s*\{[\s\S]*?\n\}/);
  assert.ok(fnMatch, '_markmapToolbar function must exist');
  // The three diagram toolbars now share one builder; markmap must go through it
  // rather than hand-rolling its own bar (which is where the classes live).
  assert.match(fnMatch[0], /_diagramToolbar\(/, '_markmapToolbar must use the shared toolbar builder');
  assert.match(src, /function _diagramToolbar\([\s\S]*?bar\.className = 'mermaid-toolbar'/);
  assert.match(src, /function _diagramToolbar\([\s\S]*?btn\.className = 'mermaid-btn'/);
});

test('_markmapToolbar drives zoom via _markmapZoomBy and reset via mm.fit() — never mermaid\'s viewBox-mutation helpers', () => {
  const fnMatch = src.match(/function _markmapToolbar\([^)]*\)\s*\{[\s\S]*?\n\}/);
  assert.match(fnMatch[0], /_markmapZoomBy\(mm, svgEl,/);
  assert.match(fnMatch[0], /mm\.fit\(\)/);
  assert.doesNotMatch(fnMatch[0], /_mermaidZoom|_mermaidReset|_mermaidApply/,
    'markmap must not reuse mermaid\'s viewBox-mutation zoom scheme — it would fight markmap-view\'s own d3-zoom transform');
});

test('_markmapZoomBy calls mm.rescale() with the RELATIVE factor needed to reach clamped target — not the current scale pre-multiplied', () => {
  // Real bug this tests against: the original implementation passed
  // rescale(current * factor) where rescale() ALSO multiplies current scale
  // by its argument internally — squaring the current scale and causing both
  // + and - to shrink the diagram (since auto-fit scale is <1 and x^2 < x
  // when x<1). Fix: pass target/current (the relative factor needed to land
  // exactly on the clamped target absolute scale) instead.
  const fnMatch = src.match(/function _markmapZoomBy\([^)]*\)\s*\{[\s\S]*?\n\}/);
  assert.ok(fnMatch, '_markmapZoomBy must exist');
  assert.match(fnMatch[0], /mm\.rescale\(/);
  assert.match(fnMatch[0], /target \/ current/, 'must pass the relative factor (target/current) to rescale(), not the raw target');
  assert.doesNotMatch(fnMatch[0], /rescale\(Math/, 'must not call rescale(Math.min/max...) directly — that was the bug');
});

test('_markmapToolbar exports PNG via the shared _exportSvgWrapAsPng (one ↓ = one PNG on all six renderers)', () => {
  // 2026-09-30 批B 导出统一：mermaid/dot/markmap 的 ↓ 从 SVG 换成带主题
  // 底色的 PNG（_exportSvgWrapAsPng），与 echarts/smiles/pdb 同一契约。
  const fnMatch = src.match(/function _markmapToolbar\([^)]*\)\s*\{[\s\S]*?\n\}/);
  assert.match(fnMatch[0], /_exportSvgWrapAsPng\(wrapper, 'mindmap\.png'\)/);
  assert.doesNotMatch(fnMatch[0], /_mermaidExportSvg/, 'the SVG-export path is gone');
});

test('renderMarkmap wires a ResizeObserver to re-fit the mind map on container size changes', () => {
  // Now routed through _observeResize, which registers the observer so
  // renderHistory can disconnect the batch (they hold strong refs to the DOM).
  // Through fitWhenLaidOut since 2026-12-20: a heading fold hides the wrapper
  // (0×0) and a fit at that size writes NaN transforms. Behavioural test in
  // test/lib-heading-fold.test.mjs.
  assert.match(src, /_observeResize\(wrapper, fitWhenLaidOut\(wrapper, \(\) => mm\.fit\(\)\)\)/);
});

test('_markmapScale reads the live d3-zoom transform from the SVG node\'s __zoom field, not a separate d3 import', () => {
  assert.match(src, /function _markmapScale\(svgEl\)/);
  assert.match(src, /svgEl\.__zoom\?\.k/);
});
