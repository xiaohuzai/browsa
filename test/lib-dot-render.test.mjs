// ```dot fence（Graphviz DOT，viz-js/WASM）——真实执行测试。viz 的 WASM 在
// Node 里可直接实例化，所以这里跑真渲染（断言真 SVG），不是结构桩测。
// 前置：DOMParser 必须先于 import render.js 全局化——viz.renderSVGElement
// 用它建 SVG 节点（真浏览器里天然存在）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, writable: true, configurable: true });
globalThis.Node = dom.window.Node;
globalThis.NodeFilter = dom.window.NodeFilter;
globalThis.XMLSerializer = dom.window.XMLSerializer;
globalThis.location = dom.window.location;
globalThis.DOMParser = dom.window.DOMParser;
globalThis.chrome = { downloads: { download: async () => {} } };
globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(0), 0);
dom.window.matchMedia = () => ({ matches: false, addListener() {}, addEventListener() {} });
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

const { renderDot, wantsChartVendors, FENCED_RENDERERS } = await import('../lib/sidepanel/render.js');

function makeDotEl(source) {
  const el = document.createElement('div');
  const pre = document.createElement('pre');
  const code = document.createElement('code');
  code.className = 'language-dot';
  code.textContent = source;
  pre.appendChild(code);
  el.appendChild(pre);
  document.body.appendChild(el);
  return el;
}

test('FENCED_RENDERERS carries dot, not nn', () => {
  assert.ok(FENCED_RENDERERS.includes('dot'));
  assert.ok(!FENCED_RENDERERS.includes('nn'));
  assert.ok(wantsChartVendors('look:\n```dot\ndigraph { a -> b }\n```'), 'the fence sniff must fire for ```dot');
  assert.ok(!wantsChartVendors('plain text, no fences'));
});

test('renderDot renders a real SVG via the vendored Graphviz WASM and swaps out the code block', async () => {
  const el = makeDotEl('digraph { rankdir=LR; a [shape=box]; a -> b [label="x"]; }');
  await renderDot(el);
  const svg = el.querySelector('.dot-diagram svg');
  assert.ok(svg, 'a real <svg> must be rendered');
  assert.equal(svg.tagName, 'svg');
  assert.ok(svg.querySelector('path'), 'the graph must contain drawn geometry');
  assert.ok(svg.getAttribute('viewBox'), 'viewBox present (mermaid zoom helpers depend on it)');
  assert.ok(el.querySelector('.dot-diagram .mermaid-toolbar'), 'the reusable mermaid toolbar must be attached');
  assert.equal(el.querySelector('pre'), null, 'the raw code block must be swapped out');
});

test('renderDot strips javascript: link targets Graphviz emits from href attributes', async () => {
  const el = makeDotEl('digraph { c [href="javascript:alert(1)"]; c -> d; }');
  await renderDot(el);
  const svg = el.querySelector('.dot-diagram svg');
  assert.ok(svg, 'the diagram must still render');
  // <a> 壳保留（图形节点在其中），但点击目标必须被剥掉——无 href 的 a 是惰性的
  for (const a of svg.querySelectorAll('a')) {
    assert.equal(a.getAttribute('href'), null);
    assert.equal(a.getAttribute('xlink:href'), null);
  }
  assert.ok(!svg.outerHTML.includes('javascript:'), 'no javascript: URL may survive');
});

test('invalid DOT keeps the code block and inserts an error note before it', async () => {
  const el = makeDotEl('digraph { a -> }');
  await renderDot(el);
  assert.ok(el.querySelector('pre code.language-dot'), 'the raw code block must stay for copy/re-ask');
  const err = el.querySelector('.dot-error');
  assert.ok(err, 'an error note must be inserted');
  assert.match(err.textContent, /DOT/, 'the note must name the fence type');
});

// ─── DOT repair: statement-level commas (2026-11-03 RNN-cluster user report) ──
// 模型把 subgraph/graph 属性当成属性列表用逗号分隔：`label="X", color=Y`。语句层
// DOT 用分号分隔属性，逗号是 syntax error near ','。逗号在 [...] 属性列表内和引号
// 内合法，必须保留。
test('repairDotSource: statement-level attribute commas become semicolons', () => {
  const src = 'digraph G {\n  subgraph cluster_t { label="展开", color=lightgrey; fontsize=10;\n    a -> b;\n  }\n}';
  const out = repairDotSource(src);
  assert.match(out, /label="展开"; color=lightgrey/, 'the comma between statement-level attrs becomes a semicolon');
  assert.ok(!/label="展开", color/.test(out), 'no statement-level comma remains');
});

test('repairDotSource: commas inside [...] attr lists and quoted strings are preserved', () => {
  const src = 'digraph G { node [shape=box, style="rounded,filled"]; a [label="a,b,c"]; a -> b; }';
  const out = repairDotSource(src);
  assert.match(out, /shape=box, style="rounded,filled"/, 'attr-list comma stays');
  assert.match(out, /label="a,b,c"/, 'quoted comma stays');
});

test('repairDotSource: multiple statement-level commas each become a semicolon', () => {
  const src = 'digraph G { label="T", color=lightgrey, fontsize=10; a -> b; }';
  const out = repairDotSource(src);
  assert.match(out, /label="T"; color=lightgrey; fontsize=10/);
});

test('renderDot repairs the RNN cluster DOT (statement-level comma) and renders a real SVG', async () => {
  const src = `digraph RNN {
  rankdir=LR;
  node [shape=box, style="rounded,filled", fillcolor="#dbeafe", color="#3b6ea5", fontsize=10];
  subgraph cluster_t { label="按时间展开：每个 s_t 都是同一个单元、同一组参数 W", color=lightgrey; fontsize=10;
    x0 [label="x₀"]; s0 [label="s₀"]; o0 [label="o₀", fillcolor="#fde68a"];
    x1 [label="x₁"]; s1 [label="s₁"]; o1 [label="o₁", fillcolor="#fde68a"];
    x0 -> s0; x1 -> s1;
    s0 -> s1;
    s0 -> o0; s1 -> o1;
  }
}`;
  const el = makeDotEl(src);
  await renderDot(el);
  assert.equal(el.querySelector('.dot-error'), null, 'the repaired DOT must not surface an error note');
  const svg = el.querySelector('.dot-diagram svg');
  assert.ok(svg, 'a real <svg> must be rendered after repair');
  assert.ok(svg.querySelector('path'), 'the graph must contain drawn geometry');
  assert.equal(el.querySelector('pre'), null, 'the raw code block must be swapped out');
});

test('renderDot with no dot blocks is a no-op (does not load the vendor)', async () => {
  const el = document.createElement('div');
  el.innerHTML = '<pre><code class="language-js">const x = 1;</code></pre>';
  document.body.appendChild(el);
  await renderDot(el);
  assert.equal(el.querySelector('.dot-diagram'), null);
  assert.equal(el.querySelector('.dot-error'), null);
  el.remove();
});

// ─── DOT label math (2026-10-21 user report: formulas in digraph labels) ────
// Graphviz has no math mode; `n×d_k` used to print the underscore literally.
// Labels now turn `_x`/`^{…}` into SVG tspans, and paired $…$ / common LaTeX
// operators are mapped to their plain-text glyphs.
const { dotMathParts, applyDotMathText } = await import('../lib/sidepanel/render.js');

test('dotMathParts: sub/superscripts, braces, LaTeX glyphs and $…$ wrappers', () => {
  assert.deepEqual(dotMathParts('n×d_k'), ['n×d', { script: 'sub', text: 'k' }]);
  assert.deepEqual(dotMathParts('QK^{T}'), ['QK', { script: 'super', text: 'T' }]);
  assert.deepEqual(dotMathParts('$d_{ij}$'), ['d', { script: 'sub', text: 'ij' }]);
  assert.deepEqual(dotMathParts('\\sqrt{d_k}'), ['√d', { script: 'sub', text: 'k' }]);
  assert.deepEqual(dotMathParts('$\\frac{QK^T}{\\sqrt{d_k}}$'),
    ['(QK', { script: 'super', text: 'T' }, ')/(√d', { script: 'sub', text: 'k' }, ')']);
  assert.deepEqual(dotMathParts('\\alpha \\leq \\infty'), ['α ≤ ∞']);
  assert.equal(dotMathParts('plain tensor shape'), null, 'labels without scripts stay untouched');
});

test('renderDot renders sub/superscript labels as tspans instead of literal _ and ^', async () => {
  const el = makeDotEl('digraph { rankdir=LR; Q [label="Q\\nn×d_k"]; D [label="QK^{T}"]; Q -> D [label="softmax_行"]; }');
  await renderDot(el);
  const svg = el.querySelector('.dot-diagram svg');
  assert.ok(svg, 'the diagram must render');
  const labels = [...svg.querySelectorAll('g.node text, g.edge text')].map((t) => t.textContent);
  assert.ok(labels.includes('n×dk'), 'the underscore must be consumed by a tspan: ' + JSON.stringify(labels));
  assert.ok(labels.includes('QKT'), 'the caret/braces must be consumed: ' + JSON.stringify(labels));
  const subs = [...svg.querySelectorAll('g.node text tspan[baseline-shift="sub"], g.edge text tspan[baseline-shift="sub"]')];
  const sups = [...svg.querySelectorAll('g.node text tspan[baseline-shift="super"], g.edge text tspan[baseline-shift="super"]')];
  assert.equal(subs.length, 2, 'n×d_k and softmax_行 each contribute a subscript');
  assert.equal(sups.length, 1, 'QK^{T} contributes a superscript');
  assert.ok(!svg.outerHTML.includes('d_k'), 'no literal _k may survive in the SVG');
  assert.ok(!svg.outerHTML.includes('QK^{'), 'no literal braces may survive');
});

test('applyDotMathText leaves script-free labels (and their text nodes) alone', () => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  g.setAttribute('class', 'node');
  const t = document.createElementNS('http://www.w3.org/2000/svg', 'text');
  t.textContent = 'Mask 可选，置 -∞';
  g.appendChild(t);
  svg.appendChild(g);
  applyDotMathText(svg);
  assert.equal(t.textContent, 'Mask 可选，置 -∞');
  assert.equal(t.querySelector('tspan'), null);
});

// ─── rethemeDotSvg (2026-09-30 field report: black-filled nodes + dark mode) ─
// viz-js emits default-black ink over a white canvas polygon; models love
// `style=filled, fillcolor=black` without fontcolor (black-on-black). The
// retheme: white canvas dropped both themes, dark-mode ink remap (default
// black only — model colors kept), and a contrast rescue flipping labels on
// dark-filled nodes to light ink in BOTH themes.

const { rethemeDotSvg } = await import('../lib/sidepanel/render.js');

function vizFixture() {
  const holder = document.createElement('div');
  // Mirrors viz-js output shape: g.graph > polygon(canvas); g.node > path(shape) + text; g.edge > path + polygon(arrowhead) + text
  holder.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg">
    <g id="graph0" class="graph">
      <polygon fill="white" stroke="none"/>
      <g id="node1" class="node"><title>A</title><path fill="black" stroke="black"/><text stroke="none" fill="black">A</text></g>
      <g id="node2" class="node"><title>B</title><path fill="lightgrey" stroke="black"/><text stroke="none">B</text></g>
      <g id="node3" class="node"><title>C</title><path fill="#3B82F6" stroke="black"/><text stroke="none">C</text></g>
      <g id="edge1" class="edge"><title>A->B</title><path fill="none" stroke="black"/><polygon fill="black" stroke="black"/><text fill="black">label</text></g>
    </g>
  </svg>`;
  return holder.firstElementChild;
}

test('rethemeDotSvg light: white canvas dropped, black ink kept, dark-fill label flipped to light', () => {
  const svg = vizFixture();
  rethemeDotSvg(svg, false);
  assert.equal(svg.querySelector('g.graph > polygon').getAttribute('fill'), 'none', 'canvas dropped in light mode');
  assert.equal(svg.querySelector('#node2 text').getAttribute('fill'), null, 'normal-fill label keeps default black ink');
  assert.equal(svg.querySelector('#node1 text').getAttribute('fill'), '#F8F9FA', 'black-filled node label flipped light (contrast rescue)');
  assert.equal(svg.querySelector('#node3 text').getAttribute('fill'), null, 'mid-luminance model color untouched');
  assert.equal(svg.querySelector('#edge1 text').getAttribute('fill'), 'black', 'light-mode edge label untouched');
});

test('rethemeDotSvg dark: default black ink/strokes remapped, model colors kept, arrowhead remapped', () => {
  const svg = vizFixture();
  rethemeDotSvg(svg, true);
  assert.equal(svg.querySelector('g.graph > polygon').getAttribute('fill'), 'none', 'canvas dropped in dark mode');
  assert.equal(svg.querySelector('#node2 text').getAttribute('fill'), '#E1E1E6', 'default-black label remapped to light ink');
  assert.equal(svg.querySelector('#node3 text').getAttribute('fill'), '#E1E1E6', 'no fill attr = default black → remapped');
  assert.equal(svg.querySelector('#node2 path').getAttribute('stroke'), '#9A9AA5', 'black shape stroke remapped');
  assert.equal(svg.querySelector('#node3 path').getAttribute('stroke'), '#9A9AA5', 'stroke=black is DEFAULT ink → remapped (the fill #3B82F6 is what the model chose, and fills are kept)');
  assert.equal(svg.querySelector('#edge1 polygon').getAttribute('fill'), '#9A9AA5', 'black arrowhead remapped');
  assert.equal(svg.querySelector('#edge1 path').getAttribute('fill'), 'none', 'edge path fill=none untouched');
  assert.equal(svg.querySelector('#node1 text').getAttribute('fill'), '#E1E1E6', 'dark-filled node label flipped in dark mode too');
});

test('rethemeDotSvg: the 3-hex and named-color luminance paths do not crash', () => {
  const svg = vizFixture();
  svg.querySelector('#node2 path').setAttribute('fill', '#222');
  svg.querySelector('#node3 path').setAttribute('fill', 'darkslateblue');
  assert.doesNotThrow(() => rethemeDotSvg(svg, false));
});

// ─── rethemeDotSvg font normalization (2026-10-14 用户报告：图形文字跟正文一致) ─
// graphviz 把自家默认字体（Times 衬线）写死在每个 <text> 的 font-family 上；
// 只改写这个默认值到面板字体栈，模型自选 fontname 保留。字号不动——布局按它量的。
test('rethemeDotSvg rewrites the graphviz default Times font to the panel stack, keeps model fontnames', () => {
  const svg = vizFixture();
  const texts = svg.querySelectorAll('text');
  texts[0].setAttribute('font-family', 'Times,serif');      // graphviz 默认
  texts[1].setAttribute('font-family', 'Times New Roman,serif'); // 默认的别名形状
  texts[2].setAttribute('font-family', 'Arial');            // 模型自选 → 保留
  texts[3].setAttribute('font-family', '"Segoe UI"');       // 带引号自选 → 保留
  rethemeDotSvg(svg, false, 'PanelStack');
  const ffs = [...svg.querySelectorAll('text')].map((t) => t.getAttribute('font-family'));
  assert.deepEqual(ffs, ['PanelStack', 'PanelStack', 'Arial', '"Segoe UI"']);
});

test('rethemeDotSvg font rewrite falls back to the sidepanel.css body stack when no family passed', () => {
  const svg = vizFixture();
  svg.querySelector('#node1 text').setAttribute('font-family', 'Times,serif');
  rethemeDotSvg(svg, false); // jsdom computed family 为空 → 兜底字面量
  assert.match(svg.querySelector('#node1 text').getAttribute('font-family'), /sans-serif/);
});

test('rethemeDotSvg leaves text without a font-family attribute untouched', () => {
  const svg = vizFixture(); // fixture 的 text 本就无 font-family
  assert.doesNotThrow(() => rethemeDotSvg(svg, true));
  for (const t of svg.querySelectorAll('text')) {
    assert.equal(t.getAttribute('font-family'), null, 'no attribute in → no attribute out');
  }
});

// --- repair: bare-string label shorthand (2026-10-25 PMC flowchart) ---------
// Models keep emitting ID["label"] (and attrs inside edge statements, which
// Graphviz only allows at the END of an edge). The capability hint already
// forbids the shorthand, but compliance is probabilistic — renderDot gets a
// deterministic repair + one retry after a parse failure.

const { repairDotSource, quoteReservedDotIds } = await import('../lib/sidepanel/render.js');

test('repairDotSource rewrites bare-string labels inside edge statements into declarations', () => {
  const src = 'digraph G {\n  A["x<br/>y"] -> B["z"]\n}';
  const fixed = repairDotSource(src);
  // attrs split out of the edge statement (Graphviz rejects attrs on the
  // edge SOURCE and mid-chain), label= added, <br/> becomes \n
  assert.ok(fixed.includes('A[label="x\\ny"];'), 'edge SOURCE attrs split out as a declaration');
  assert.ok(fixed.includes('A -> B[label="z"]'), 'edge TARGET keeps attrs in place with label= added');
  assert.ok(!fixed.includes('A["'), 'no bare-string shorthand remains');
  assert.ok(!fixed.includes('<br'), 'no literal <br/> remains');
});

test('repairDotSource extracts mid-chain attrs too', () => {
  const fixed = repairDotSource('digraph { A -> B[label="y"] -> C; }');
  assert.ok(fixed.includes('A -> B -> C'), 'chain is attr-free after repair');
  assert.ok(fixed.includes('B[label="y"];'), 'B attrs split out');
});

test('repairDotSource adds label= to plain node-statement shorthand', () => {
  const fixed = repairDotSource('digraph { A["hello"]; }');
  assert.equal(fixed, 'digraph { A[label="hello"]; }');
});

test('repairDotSource leaves valid DOT untouched', () => {
  for (const ok of [
    'digraph { a [shape=box]; a -> b [label="x"]; }',
    'digraph { A[label="x"]; A -> B[label="y"]; }',
    'digraph { node [shape=box]; a -> b }',
    'digraph { A[label=<b>html</b>]; }',
  ]) {
    assert.equal(repairDotSource(ok), ok, 'must not touch: ' + ok);
  }
});

test('repairDotSource is quote-aware (] and -> inside labels)', () => {
  const fixed = repairDotSource('digraph { A["a]b"] -> B["c->d"]; }');
  assert.ok(fixed.includes('A[label="a]b"];'), '] inside a quoted label must not end the attr list');
  assert.ok(fixed.includes('B[label="c->d"];'), '-> inside a quoted label must not read as an edge op');
  assert.ok(fixed.includes('A -> B['), 'the real edge survives with its legal trailing attrs');
});

test('repairDotSource: escaped quotes inside a label do not end the string', () => {
  // DOT allows \" inside a quoted id. The repair scanner is a hand-written char
  // scanner shared by three passes (<br/> rewrite, structural pass, quote-aware
  // `]` matcher); if any stops skipping the escaped char, the inner quote reads as
  // the end of the string and the shorthand conversion is skipped altogether — the
  // line then reaches Graphviz unchecked and the repair silently does nothing.
  assert.equal(
    repairDotSource('digraph { A["a\\"b"]; }'),
    'digraph { A[label="a\\"b"]; }',
    'shorthand conversion must survive an escaped quote inside the label',
  );
  assert.equal(
    repairDotSource('digraph { A[label="say \\"hi\\""]; A -> B[label="y"]; }'),
    'digraph { A[label="say \\"hi\\""]; A -> B[label="y"]; }',
    'valid DOT with escaped quotes comes back byte-identical',
  );
});

test('renderDot repairs and renders the reported PMC-style DOT (real WASM render)', async () => {
  // exact shape from the user report: bare-string labels on both ends of
  // every edge, <br/> line breaks, Unicode superscripts, CJK text
  const el = makeDotEl(`digraph G {
  rankdir=LR;
  node [shape=box, style="filled", fillcolor="#eef3fb", fontcolor="#111", fontsize=11];
  A["ePCR 建库<br/>10⁸~10⁹ 变体"] -> B["酵母展示<br/>一细胞一克隆"]
  B -> C["MACS 粗筛"]
  C -> F["NGS 测序<br/>每轮一份快照"]
  L -> M["产出：0.18 nM"]
}`);
  await renderDot(el);
  const svg = el.querySelector('.dot-diagram svg');
  assert.ok(svg, 'repaired DOT must render into a real SVG');
  assert.equal(svg.querySelectorAll('g.node').length, 6, 'all 6 nodes drawn');
  assert.equal(svg.querySelectorAll('g.edge').length, 4, 'all 4 edges drawn');
  const texts = [...svg.querySelectorAll('text')].map((t) => t.textContent);
  assert.ok(texts.includes('ePCR 建库'), 'multi-line label first line');
  assert.ok(texts.includes('10⁸~10⁹ 变体'), 'superscript label line');
  assert.ok(!texts.some((t) => t.includes('<br')), 'no literal <br/> text');
  assert.equal(el.querySelector('.dot-error'), null, 'no error card');
  assert.equal(el.querySelector('pre'), null, 'code block swapped out');
});

test('renderDot keeps the original error card for DOT repair cannot fix', async () => {
  const el = makeDotEl('digraph { A[label= }');
  await renderDot(el);
  assert.ok(el.querySelector('.dot-error'), 'unfixable DOT still shows the error');
  assert.ok(el.querySelector('pre'), 'source block kept for copying');
});

// ─── DOT repair: 保留字当名字用（2026-12-21 用户报告）────────────────────────
// node / edge / graph / subgraph（不分大小写）是 DOT 的保留字，凡是需要名字的位置
// 都不能裸写：边的两头、子图名、属性值、端口。Graphviz 只报「syntax error in line 30
// near 'edge'」——用户这张 RingSim 图里「Edge 算法」节点起名 edge：它自己那行
// `edge [label=…]` 被当成「所有连线的默认属性」合法地收下了，四行之后
// `firmware -> edge` 才报错，整张图没渲染出来。
const USER_DOT = [
  'digraph G {',
  '    rankdir=TB;',
  '    node [shape=box, style="rounded,filled", fontname="Arial"];',
  '',
  '    ci [label="GitHub Actions", fillcolor="#EDE9FE", fontcolor="#5B21B6"];',
  '    test [label="端到端测试 Story", fillcolor="#EDE9FE", fontcolor="#5B21B6"];',
  '',
  '    subgraph cluster_ios {',
  '        label="iOS Simulator";',
  '        color="#6096BA";',
  '        ui [label="Cori App UI", fillcolor="#DBEAFE", fontcolor="#1E3A8A"];',
  '        business [label="App 业务逻辑", fillcolor="#DBEAFE", fontcolor="#1E3A8A"];',
  '        protocol [label="App 通信协议", fillcolor="#DBEAFE", fontcolor="#1E3A8A"];',
  '',
  '        ui -> business [dir=both];',
  '        business -> protocol [dir=both];',
  '    }',
  '',
  '    tcp [label="TCP 虚拟传输层", fillcolor="#FEF3C7", fontcolor="#92400E"];',
  '',
  '    subgraph cluster_ring {',
  '        label="RingSim";',
  '        color="#40916C";',
  '        ringprotocol [label="Ring 通信协议", fillcolor="#DCFCE7", fontcolor="#14532D"];',
  '        firmware [label="Ring 固件业务逻辑", fillcolor="#DCFCE7", fontcolor="#14532D"];',
  '        edge [label="Edge 算法", fillcolor="#DCFCE7", fontcolor="#14532D"];',
  '        sensor [label="模拟传感器", fillcolor="#DCFCE7", fontcolor="#14532D"];',
  '',
  '        ringprotocol -> firmware [dir=both];',
  '        firmware -> edge [dir=both];',
  '        sensor -> edge;',
  '    }',
  '',
  '    fixture [label="PPG / IMU 数据集", fillcolor="#F3F4F6", fontcolor="#374151"];',
  '    report [label="跨端断言与测试报告", fillcolor="#EDE9FE", fontcolor="#5B21B6"];',
  '',
  '    ci -> test;',
  '    test -> ui [label=" UI 操作"];',
  '    protocol -> tcp [dir=both];',
  '    tcp -> ringprotocol [dir=both];',
  '    test -> fixture [style=dashed];',
  '    fixture -> sensor;',
  '    test -> report [style=dashed];',
  '    firmware -> report [style=dashed, label=" 固件观测"];',
  '    ui -> report [style=dashed, label=" UI 观测"];',
  '}',
].join('\n');

test('renderDot repairs a reserved word used as a node name (the reported RingSim figure) and renders a real SVG', async () => {
  const el = makeDotEl(USER_DOT);
  await renderDot(el);
  assert.equal(el.querySelector('.dot-error'), null, 'no error note: ' + (el.querySelector('.dot-error')?.textContent || ''));
  const svg = el.querySelector('.dot-diagram svg');
  assert.ok(svg, 'a real <svg> must be rendered');
  const nodeTitles = [...svg.querySelectorAll('g.node title')].map((t) => t.textContent);
  for (const id of ['ci', 'test', 'ui', 'business', 'protocol', 'tcp', 'ringprotocol', 'firmware', 'edge', 'sensor', 'fixture', 'report']) {
    assert.ok(nodeTitles.includes(id), `node ${id} is in the graph`);
  }
  assert.equal(nodeTitles.length, 12, 'twelve nodes, no more');
  // What was written on the `edge [...]` line belongs to that NODE: no edge carries its label as a default.
  const edgeTexts = [...svg.querySelectorAll('g.edge text')].map((t) => t.textContent);
  assert.deepEqual(edgeTexts.sort(), [' UI 操作', ' UI 观测', ' 固件观测'].sort());
  const edgeNode = [...svg.querySelectorAll('g.node')].find((g) => g.querySelector('title')?.textContent === 'edge');
  assert.equal(edgeNode.querySelector('text')?.textContent, 'Edge 算法');
  // Graphviz lowercases colour values in the SVG.
  assert.equal(edgeNode.querySelector('polygon, path, ellipse')?.getAttribute('fill')?.toLowerCase(), '#dcfce7', 'the fill written on its line');
});

test('quoteReservedDotIds: a reserved word in a name position is quoted — edge ends, chains, subgraph names, attribute values, ports, brace lists, any case', () => {
  const fix = quoteReservedDotIds;
  assert.equal(fix('digraph { a -> edge; }'), 'digraph { a -> "edge"; }');
  assert.equal(fix('digraph { edge -> a; }'), 'digraph { "edge" -> a; }');
  assert.equal(fix('digraph { firmware -> edge [dir=both]; }'), 'digraph { firmware -> "edge" [dir=both]; }');
  assert.equal(fix('digraph { a -> node -> graph; }'), 'digraph { a -> "node" -> "graph"; }');
  assert.equal(fix('digraph { a -- subgraph; }'), 'digraph { a -- "subgraph"; }');
  assert.equal(fix('digraph { subgraph edge { a; } }'), 'digraph { subgraph "edge" { a; } }');
  assert.equal(fix('digraph { subgraph subgraph { a; } }'), 'digraph { subgraph "subgraph" { a; } }');
  assert.equal(fix('digraph edge { a; }'), 'digraph "edge" { a; }');
  assert.equal(fix('digraph { a [label=edge]; }'), 'digraph { a [label="edge"]; }');
  assert.equal(fix('digraph { edge:p -> a; }'), 'digraph { "edge":p -> a; }');
  assert.equal(fix('digraph { a:p -> edge:q; }'), 'digraph { a:p -> "edge":q; }');
  assert.equal(fix('digraph { a -> {edge b}; }'), 'digraph { a -> {"edge" b}; }');
  assert.equal(fix('digraph { a -> EDGE; Node -> b; }'), 'digraph { a -> "EDGE"; "Node" -> b; }');
  assert.equal(fix('digraph { a -> strict; b -> digraph; }'), 'digraph { a -> "strict"; b -> "digraph"; }', 'every keyword, quoted when it is a name');
  // Look-alikes are ordinary ids.
  assert.equal(fix('digraph { a -> edge_node -> edge2 -> edges; }'), 'digraph { a -> edge_node -> edge2 -> edges; }');
  // A statement also starts after the ']' of an attr list and after a subgraph's '}'.
  assert.equal(fix('digraph { a [shape=box] edge [label="E"]; b -> edge; }'), 'digraph { a [shape=box] "edge" [label="E"]; b -> "edge"; }');
  assert.equal(fix('digraph { subgraph x { a; } edge [label="E"]; b -> edge; }'), 'digraph { subgraph x { a; } "edge" [label="E"]; b -> "edge"; }');
});

test('quoteReservedDotIds: keyword positions stay keywords, and words inside strings, comments and HTML labels are never touched', () => {
  for (const ok of [
    'digraph G { node [shape=box]; edge [arrowhead=vee]; graph [rankdir=LR]; }',
    'digraph { node; edge; graph; }',
    'strict digraph { a -> b; }',
    'graph G { a -- b; }',
    'strict graph { a -- b; }',
    'digraph { subgraph { a; } subgraph cluster_x { label="edge"; b; } }',
    'digraph { a [label="edge node"]; /* edge */ b; // node\n c; # graph\n }',
    'digraph { a [label=<<B>edge</B> node>]; a -> b; }',
    'digraph { edge_x [label="x"]; a -> b [label="--"]; }',
  ]) {
    assert.equal(quoteReservedDotIds(ok), ok, 'must not touch: ' + ok);
  }
});

test('quoteReservedDotIds: comments are skipped — a statement still starts after a comment that follows a ;', () => {
  // Without comment skipping the word would sit behind a '/' or '#' token and
  // never count as statement-start, so the node's line would stay a default statement.
  assert.equal(quoteReservedDotIds('digraph { a -> b; // edge\n edge [label="E"]; c -> edge; }'), 'digraph { a -> b; // edge\n "edge" [label="E"]; c -> "edge"; }');
  assert.equal(quoteReservedDotIds('digraph { /* edge */ edge [label="E"]; c -> edge; }'), 'digraph { /* edge */ "edge" [label="E"]; c -> "edge"; }');
  assert.equal(quoteReservedDotIds('digraph { a -> b; # edge\n edge [label="E"]; c -> edge; }'), 'digraph { a -> b; # edge\n "edge" [label="E"]; c -> "edge"; }');
});

test('quoteReservedDotIds: a bare `word [...]` line is a default-attribute statement unless the word is a name elsewhere and the line carries a label', () => {
  const fix = quoteReservedDotIds;
  // Alone: a legal default-edge statement.
  assert.equal(fix('digraph { edge [arrowhead=vee]; a -> b; }'), 'digraph { edge [arrowhead=vee]; a -> b; }');
  // `node` is a name elsewhere, but this line is a scheme, not that node's — left as the default.
  assert.equal(fix('digraph { node [shape=box]; a -> node; }'), 'digraph { node [shape=box]; a -> "node"; }');
  // …also when the scheme's values are quoted strings: a value is not a label.
  assert.equal(fix('digraph { node [shape=box, style="rounded,filled", fontname="Arial"]; a -> node; }'),
    'digraph { node [shape=box, style="rounded,filled", fontname="Arial"]; a -> "node"; }');
  // The node's own line: has a label, and the word is a name elsewhere → quoted.
  assert.equal(fix('digraph { edge [label="Edge 算法"]; a -> edge; }'), 'digraph { "edge" [label="Edge 算法"]; a -> "edge"; }');
  assert.equal(fix('digraph { node [label="N", fillcolor=red]; a -> node; }'), 'digraph { "node" [label="N", fillcolor=red]; a -> "node"; }');
  // A bare declaration.
  assert.equal(fix('digraph { { rank=same; edge; c; } a -> edge; }'), 'digraph { { rank=same; "edge"; c; } a -> "edge"; }');
  // The bare-string shorthand reads like a node's line too.
  assert.equal(fix('digraph { edge ["E"]; a -> edge; }'), 'digraph { "edge" ["E"]; a -> "edge"; }');
  // Attributes right before an edge operator can only belong to a node (illegal on a default statement).
  assert.equal(fix('digraph { edge [dir=both] -> a; }'), 'digraph { "edge" [dir=both] -> a; }');
});

test('repairDotSource adds label= to the bare-string shorthand after a quoted node id too', () => {
  assert.equal(repairDotSource('digraph { "my node" ["hello"]; }'), 'digraph { "my node" [label="hello"]; }');
  assert.equal(repairDotSource('digraph { a -> "B node" ["y"]; }'), 'digraph { a -> "B node" [label="y"]; }');
  // Already well formed: untouched.
  assert.equal(repairDotSource('digraph { "my node" [label="hello"]; }'), 'digraph { "my node" [label="hello"]; }');
  // Both repairs together: the reserved word quoted, then its shorthand fixed.
  assert.equal(repairDotSource('digraph { edge ["E"]; a -> edge; }'), 'digraph { "edge" [label="E"]; a -> "edge"; }');
});

test('renderDot: reserved words as names in one real render, with keyword statements intact', async () => {
  const el = makeDotEl('digraph { node [shape=box]; edge [arrowhead=vee]; a -> node; graph -> a; subgraph subgraph { b; } }');
  await renderDot(el);
  const svg = el.querySelector('.dot-diagram svg');
  assert.ok(svg, 'rendered: ' + (el.querySelector('.dot-error')?.textContent || ''));
  // `subgraph subgraph { b; }` is a subgraph NAMED subgraph — b is its node; node/graph are names here.
  assert.deepEqual([...svg.querySelectorAll('g.node title')].map((t) => t.textContent).sort(), ['a', 'b', 'graph', 'node']);
});

// ─── 门禁档的拖动反馈（2026-11-24 用户报告「能缩放但鼠标拖不动」）──────────────
// 平移门禁本身是用户拍板、勿回退的（lib/sidepanel/AGENTS.md：平移/方向键/拖拽
// 只在 >fit(1) 时启用——整图都在视野内时平移只会把图拖偏）。这里锁的不是放开
// 门禁，而是门禁挡掉拖动时用户看到的反馈：光标只承诺真能做的手势，鼠标拖动
// 得到一句解释而不是沉默。真 WASM 渲染 + 真 PointerEvent，断言用户可见结果。
async function renderGatedDiagram(source = 'digraph { rankdir=LR; a -> b -> c; }') {
  // 不在这里删 toast 容器做隔离：showToast 用模块级变量缓存容器，删掉后新 toast 全
  // 挂到游离容器上、文档里数不到，「不该弹提示」的断言会永远成立（2026-12-03 评审
  // 抓到）。残留由 drag() 按身份只数本次手势新建的 toast 来隔离。
  const el = makeDotEl(source);
  await renderDot(el);
  const [plus, minus, reset] = el.querySelectorAll('.mermaid-btn'); // 工具条顺序：+ − ⊙ 复制 导出
  const wrapper = el.querySelector('.dot-diagram'); // 滚轮监听挂在这一层
  return { wrap: wrapper.querySelector('.mermaid-svg-wrap'), plus, minus, reset, wrapper };
}
function pointer(wrap, type, init) {
  wrap.dispatchEvent(new dom.window.PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, isPrimary: true, ...init }));
}
// 一次手势：按住 → 分四步拖开 →（让出一个宏任务，模拟真人拖动的时间跨度：
// toast 的「点外面关闭」监听正是在这个间隙挂上的）→ 松开 → 浏览器随后合成的
// click。返回这次手势新建、且在自己的 click 之后仍留在文档里的 toast（数组）——
// 在拖动中途弹出的 toast 会被这次手势自己的 click 当成「点了外面」立刻关掉，真
// Chrome 里等于没提示（2026-11-24 真机复验抓到，jsdom 不会从 pointerup 合成
// click）。按身份只数新建的：上一个测试的 toast 会被本次 click 关掉，数净增会
// 变成负数。clickTarget 默认是容器（指针捕获下真 Chrome 就把它派发到这儿）。
async function drag(wrap, pointerType, end = 'pointerup', clickTarget = wrap) {
  const seen = new Set(document.querySelectorAll('.toast'));
  const at = (i) => ({ clientX: 100 + 15 * i, clientY: 100 + 8 * i });
  pointer(wrap, 'pointerdown', { pointerType, button: 0, buttons: 1, ...at(0) });
  for (let i = 1; i <= 4; i++) pointer(wrap, 'pointermove', { pointerType, buttons: 1, ...at(i) });
  await new Promise((r) => setTimeout(r, 0));
  pointer(wrap, end, { pointerType, button: 0, ...at(4) });
  // 被取消的按住（原生链接拖拽）后面没有 click。
  if (end === 'pointerup') clickTarget.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  return toastsSince(seen);
}
// seen 之后新建、此刻仍在文档里的 toast。
const toastsSince = (seen) => [...document.querySelectorAll('.toast')].filter((t) => !seen.has(t));
const PAN_HINT = '放大后可拖动：双击或 Ctrl+滚轮';

test('gated-off pan: the cursor advertises zoom at fit and below fit; grab only once panning works', async () => {
  const { wrap, plus, minus } = await renderGatedDiagram();
  assert.equal(wrap.style.cursor, 'zoom-in', 'fit: a silent arrow reads as "not interactive"');
  plus.click();
  assert.equal(wrap.style.cursor, 'grab', 'zoomed in: dragging pans, so say so');
  minus.click(); minus.click(); // 1.25 → 1 → 0.8
  assert.equal(wrap.style.cursor, 'zoom-in', 'below fit: a grab cursor promises a drag that is gated off');
});

test('gated-off pan: a mouse drag stays put and raises one info toast that outlives the gesture', async () => {
  const { wrap, plus, minus } = await renderGatedDiagram();
  const svg = wrap.querySelector('svg');
  const fitVB = svg.getAttribute('viewBox');
  const raised = await drag(wrap, 'mouse');
  assert.equal(raised.length, 1, 'fit: one hint, still visible after the gesture\'s own click');
  assert.equal(svg.getAttribute('viewBox'), fitVB, 'fit: the hint replaces silence, not the pan gate');
  assert.ok(raised[0].classList.contains('toast-info'), 'an explanation, not an error');
  assert.equal(raised[0].querySelector('span').textContent, PAN_HINT);
  assert.equal((await drag(wrap, 'mouse', 'pointercancel')).length, 0, 'a press that is cancelled (native link drag) explains nothing');
  plus.click(); minus.click(); minus.click(); // below fit
  const outVB = svg.getAttribute('viewBox');
  assert.equal((await drag(wrap, 'mouse')).length, 1, 'below fit: the same explanation');
  assert.equal(svg.getAttribute('viewBox'), outVB, 'below fit: still no pan');
});

test('gated-off pan: a touch drag raises no hint (it is a list scroll, not a failed pan)', async () => {
  const { wrap } = await renderGatedDiagram();
  assert.equal((await drag(wrap, 'touch')).length, 0, 'touch-action: pan-y hands the gesture to the page scroller');
});

test('pan enabled: a mouse drag pans and stays silent', async () => {
  const { wrap, plus } = await renderGatedDiagram();
  const svg = wrap.querySelector('svg');
  plus.click();
  // 基线取在放大之后：放大本身已经改了 viewBox，拿适配档的 viewBox 比等于没断言。
  const zoomVB = svg.getAttribute('viewBox');
  assert.equal((await drag(wrap, 'mouse')).length, 0, 'a drag that works needs no explanation');
  assert.notEqual(svg.getAttribute('viewBox'), zoomVB, 'zoomed in: the drag must actually pan');
});

// ─── 手势收尾的既有契约（2026-12-03，先钉住再改「位移只量一次」）────────────────
// 键盘方向键、吞尾随 click、捏合——850fb4f / 2f93911 定下的行为，此前没有行为测试
// （mutator 在方向键四行上的 10 个变异全部存活）。
function key(wrap, k) {
  const e = new dom.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
  wrap.dispatchEvent(e);
  return e.defaultPrevented;
}
const viewBox = (wrap) => wrap.querySelector('svg').getAttribute('viewBox').split(' ').map(Number);
const click = (el) => el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));

test('keyboard pan: arrow keys are left to the page at fit and pan only once zoomed in', async () => {
  const { wrap, plus } = await renderGatedDiagram();
  const fitVB = viewBox(wrap);
  assert.equal(key(wrap, 'ArrowRight'), false, 'fit: the key is not intercepted (the message list may scroll)');
  assert.deepEqual(viewBox(wrap), fitVB, 'fit: arrows do not pan');
  plus.click();
  const zoomVB = viewBox(wrap);
  assert.equal(key(wrap, 'ArrowRight'), true, 'zoomed: the diagram owns the key');
  assert.notDeepEqual(viewBox(wrap), zoomVB, 'zoomed: the arrow key pans');
  assert.equal(key(wrap, '0'), true, '0 resets');
  assert.equal(wrap.style.cursor, 'zoom-in');
});

test('keyboard pan: each arrow moves the view its own way by the same step', async () => {
  const { wrap, plus } = await renderGatedDiagram();
  plus.click();
  const [x0, y0] = viewBox(wrap);
  key(wrap, 'ArrowRight');
  const [xR] = viewBox(wrap);
  key(wrap, 'ArrowLeft');
  key(wrap, 'ArrowLeft');
  const [xL] = viewBox(wrap);
  key(wrap, 'ArrowRight');
  key(wrap, 'ArrowDown');
  const [, yD] = viewBox(wrap);
  key(wrap, 'ArrowUp');
  key(wrap, 'ArrowUp');
  const [, yU] = viewBox(wrap);
  assert.ok(xR > x0 && xL < x0, 'Right moves the view right, Left moves it left');
  assert.ok(yD > y0 && yU < y0, 'Down moves the view down, Up moves it up');
  // 从右移一步的位置左移两步 → 左移一步处；上下同理。
  assert.ok(Math.abs((xR - x0) - (x0 - xL)) < 1e-6, 'Left and Right step the same distance');
  assert.ok(Math.abs((yD - y0) - (y0 - yU)) < 1e-6, 'Up and Down step the same distance');
});

test('a drag that moved the view swallows its trailing click; a gated drag leaves it alone', async () => {
  const { wrap, plus } = await renderGatedDiagram('digraph { rankdir=LR; a [href="https://example.com"]; a -> b; }');
  const link = wrap.querySelector('svg a');
  let delivered = 0;
  link.addEventListener('click', (e) => { delivered++; e.preventDefault(); });
  await drag(wrap, 'mouse', 'pointerup', link);
  assert.equal(delivered, 1, 'gated: nothing moved, so the click is not swallowed (in Chrome it lands on the container and closes the previous hint)');
  plus.click();
  await drag(wrap, 'mouse', 'pointerup', link);
  assert.equal(delivered, 1, 'panned: a drag that ends on a link is not a click');
  click(link);
  assert.equal(delivered, 2, 'the swallow flag is consumed by exactly one click');
});

test('a pinch zooms in, raises no hint, and swallows its trailing click', async () => {
  const { wrap } = await renderGatedDiagram();
  const fitVB = viewBox(wrap);
  const seen = new Set(document.querySelectorAll('.toast'));
  const finger = (type, pointerId, x) => pointer(wrap, type, { pointerType: 'touch', pointerId, isPrimary: pointerId === 1, clientX: x, clientY: 100 });
  finger('pointerdown', 1, 100);
  finger('pointerdown', 2, 200);
  finger('pointermove', 2, 300);
  finger('pointerup', 1, 100);
  finger('pointerup', 2, 300);
  assert.notDeepEqual(viewBox(wrap), fitVB, 'the pinch zoomed in');
  assert.equal(toastsSince(seen).length, 0, 'a pinch is not a failed pan');
  let delivered = 0;
  wrap.addEventListener('click', () => { delivered++; });
  click(wrap);
  assert.equal(delivered, 0, 'the trailing click after a pinch is swallowed');
  click(wrap);
  assert.equal(delivered, 1, '…exactly once');
});

test('a cancelled press does not swallow the next real click', async () => {
  const { wrap, plus } = await renderGatedDiagram('digraph { rankdir=LR; a [href="https://example.com"]; a -> b; }');
  const link = wrap.querySelector('svg a');
  let delivered = 0;
  link.addEventListener('click', (e) => { delivered++; e.preventDefault(); });
  plus.click();
  await drag(wrap, 'mouse', 'pointercancel', link); // 平移过的按住被取消（原生链接拖拽）
  click(link);
  assert.equal(delivered, 1, 'a cancelled press has no trailing click, so it must not arm the swallow');
});

// ─── 提示按松手那一刻的门禁算（2026-12-03 评审）──────────────────────────────────
// 手势中途门禁翻转（捏合放大、拖动中重置）时，提示不能按「起手时被挡」算。
test('a gesture that ended up moving the view raises no hint, even if it started gated', async () => {
  const { wrap } = await renderGatedDiagram();
  const seen = new Set(document.querySelectorAll('.toast'));
  // 鼠标在门禁档先拖（被挡）→ 手指按下捏合放大 → 手指抬起后鼠标接着拖：此刻已经能平移。
  pointer(wrap, 'pointerdown', { pointerType: 'mouse', button: 0, buttons: 1, clientX: 100, clientY: 100 });
  for (let i = 1; i <= 4; i++) pointer(wrap, 'pointermove', { pointerType: 'mouse', buttons: 1, clientX: 100 + 15 * i, clientY: 100 + 8 * i });
  pointer(wrap, 'pointerdown', { pointerType: 'touch', pointerId: 2, isPrimary: false, clientX: 300, clientY: 100 });
  pointer(wrap, 'pointermove', { pointerType: 'touch', pointerId: 2, clientX: 420, clientY: 100 });
  pointer(wrap, 'pointerup', { pointerType: 'touch', pointerId: 2, clientX: 420, clientY: 100 });
  const pinchVB = viewBox(wrap);
  pointer(wrap, 'pointermove', { pointerType: 'mouse', buttons: 1, clientX: 180, clientY: 150 });
  assert.notDeepEqual(viewBox(wrap), pinchVB, 'the mouse drag now pans');
  pointer(wrap, 'pointerup', { pointerType: 'mouse', button: 0, clientX: 180, clientY: 150 });
  assert.equal(toastsSince(seen).length, 0, 'a gesture that panned needs no explanation');
});

test('resetting in the middle of a drag does not turn the rest of it into a failed pan', async () => {
  const { wrap, plus } = await renderGatedDiagram();
  plus.click();
  const seen = new Set(document.querySelectorAll('.toast'));
  pointer(wrap, 'pointerdown', { pointerType: 'mouse', button: 0, buttons: 1, clientX: 100, clientY: 100 });
  pointer(wrap, 'pointermove', { pointerType: 'mouse', buttons: 1, clientX: 150, clientY: 120 }); // panned
  key(wrap, '0'); // back to fit while the button is still held
  for (let i = 1; i <= 4; i++) pointer(wrap, 'pointermove', { pointerType: 'mouse', buttons: 1, clientX: 150 + 15 * i, clientY: 120 + 8 * i });
  pointer(wrap, 'pointerup', { pointerType: 'mouse', button: 0, clientX: 210, clientY: 152 });
  assert.equal(toastsSince(seen).length, 0, 'this gesture already panned before the reset');
});

// ─── 适配档只有一个判断（2026-12-03 评审）──────────────────────────────────────
// 「是否在适配档」此前有三种算法、两种容差；缩放往返的浮点残差和触控板的亚像素
// delta 会让它们分叉（真 Chrome 复现：滚轮一档往返后 touch-action 变 none，触屏没法
// 在图上滑动页面；亚像素捏合后光标 grab，拖动把门禁绕过）。
function wheel(wrapper, deltaY, x = 10) {
  const e = new dom.window.WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey: true, deltaY, clientX: x, clientY: 10 });
  wrapper.dispatchEvent(e);
  return e.defaultPrevented;
}

test('fit is one state: a wheel notch in and back out leaves the diagram at fit', async () => {
  const { wrap, wrapper, reset } = await renderGatedDiagram();
  const fitVB = viewBox(wrap);
  assert.equal(wheel(wrapper, -100), true, 'Ctrl+wheel belongs to the diagram, not the message list');
  assert.equal(wrap.style.cursor, 'grab', 'zoomed in');
  wheel(wrapper, 100);
  assert.equal(wrap.style.cursor, 'zoom-in', 'back at fit: nothing to drag');
  assert.equal(wrap.style.touchAction, 'pan-y', 'back at fit: a finger still scrolls the message list over the diagram');
  assert.equal(reset.disabled, true, 'back at fit: nothing to reset');
  assert.deepEqual(viewBox(wrap), fitVB, 'back at fit: the whole diagram, centered');
  assert.equal(key(wrap, 'ArrowRight'), false, 'back at fit: arrows are left to the page');
  wrap.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
  assert.equal(wrap.style.cursor, 'grab', 'back at fit: a double-click zooms in (there is no hidden "off fit" to reset)');
});

test('fit is one state: a sub-pixel trackpad pinch does not open the pan gate', async () => {
  const { wrap, wrapper, reset } = await renderGatedDiagram();
  const fitVB = viewBox(wrap);
  wheel(wrapper, -0.01); // ×2^(0.02×0.01) ≈ 1.00014
  assert.equal(wrap.style.cursor, 'zoom-in', 'visually at fit: the cursor must not promise a drag');
  assert.equal(wrap.style.touchAction, 'pan-y');
  assert.equal(reset.disabled, true);
  assert.equal((await drag(wrap, 'mouse')).length, 1, 'still gated: the drag is explained, not performed');
  assert.deepEqual(viewBox(wrap), fitVB, 'still gated: the drag did not move the diagram');
  wrap.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
  assert.equal(wrap.style.cursor, 'grab', 'a double-click zooms in rather than "resetting" an offset nobody can see');
});

test('fit is one state: a real offset is not fit, even at fit zoom', async () => {
  const { wrap, wrapper, reset } = await renderGatedDiagram();
  const fitVB = viewBox(wrap);
  // 锚定缩放保持光标下的点不动：换锚点往返，缩放回到适配档，图却被平移了几十像素。
  wheel(wrapper, -100, 10);
  wheel(wrapper, 100, 140);
  assert.notDeepEqual(viewBox(wrap), fitVB, 'the diagram came back shifted');
  assert.equal(reset.disabled, false, 'a visible offset is not "fit": the reset button stays available');
  assert.equal(wrap.style.cursor, 'zoom-in', 'at fit zoom there is still nothing to drag');
  reset.click();
  assert.deepEqual(viewBox(wrap), fitVB, 'reset recenters the whole diagram');
});
