// lib/sidepanel/render.js — Markdown/Mermaid/ECharts/Markmap rendering pipeline for sidepanel.js.
// Extracted verbatim (Phase 3 of the sidepanel/background modularization
// refactor) from what used to be ~900 lines spread through sidepanel.js.

import marked from '../vendor/marked.bundle.js';
import DOMPurify from '../vendor/purify.bundle.js';
import hljs from '../vendor/highlight.bundle.js';
import { ICONS } from './icons.js';
import { escM, _copyText, showToast, sendMessage } from './ui-utils.js';
import { createRevealPacer } from './reveal-pacer.js';
import { renderMathBatch } from './katex-worker-client.js';
import { estimateMermaidPreviewHeight, clampMermaidPreviewHeight, renderMermaidWithRetry, formatMermaidParseError, findMermaidFlowDirection, toggleMermaidDirection, stripFrontMatterConfig, isMermaidFenceLanguage } from './mermaid-utils.js';
import { addMathCopyButtons, serializeNode } from './math-copy.js';
import { applyStoredImageSizes } from './image-resize.js';
import { applyHeadingFolds } from './heading-fold.js';
import { COPY_STRIP } from './panel-chrome.js';
import { applyReplyToc } from './reply-toc.js';
import { t as _t } from '../i18n.js';

// Configure marked: GitHub-flavored breaks for line breaks.
// DOMPurify handles XSS sanitization downstream.
marked.setOptions({
  gfm: true,
  breaks: true
});

// Wide tables must scroll WITHIN the bubble: `pre` and block math already get
// overflow-x containment, tables didn't — a 6+ column comparison table (a
// common LLM output) at side-panel width exceeded the bubble's min-content
// width and dragged the ENTIRE messages area sideways (`.messages` computes
// overflow-x:auto from its overflow-y:auto). Wrapping at the marked layer
// covers every consumer (streaming block commits + final render) with no DOM
// post-pass.
// WHY hooks.postprocess and not a renderer override: the committed vendor
// bundle predates marked v13 and calls renderer extensions with the OLD
// (headerHTML, bodyHTML) string signature, while package-lock resolves
// marked 16.4.2 — a renderer.table override is therefore bundle-version
// dependent (a future vendor rebuild would silently break it). postprocess's
// string-level contract is stable across both APIs. Only real <table> tags
// are wrapped: fenced-code occurrences are already &lt;-escaped at this
// point, and a model's raw-HTML table gets the same containment (desired).
marked.use({
  hooks: {
    postprocess(html) {
      return html
        .replace(/<table(\s[^>]*)?>/g, '<div class="table-scroll"><table$1>')
        .replace(/<\/table>/g, '</table></div>');
    },
  },
});

// Auto-collapse <thinking> blocks — set from sidepanel.js's init()/storage
// listener (user preference), read by renderSafe/makeStreamRenderer below.
// 默认折叠（用户反馈展开不好看）；sidepanel 侧以 cfg.thoughtAutoCollapse !== false
// 传入——storage 里显式存过 false（用户取消勾选）才展开。
let thoughtAutoCollapse = true;
export function setThoughtAutoCollapse(v) { thoughtAutoCollapse = !!v; }

import { t, tSub } from '../i18n.js';
// 既有调用点保留短别名；t() 解析顺序：显式语言字典 → chrome.i18n → 内联 fallback
// （jsdom 无 chrome.i18n 时显示源文案，测试零扰动）。
const _msg = t;

const SAFE_URI_REGEXP = /^(?:https?:|mailto:|tel:|data:image\/|#)/;
// Attribute names actually validated against SAFE_URI_REGEXP by the hook
// below — NOT passed as DOMPurify's ALLOWED_URI_REGEXP option (see hook
// comment for why that blanket form is unsafe for non-URI attributes).
const URI_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'poster', 'cite', 'background', 'xlink:href']);
// ALLOWED_URI_REGEXP above does NOT govern data: URIs on <img> — DOMPurify
// puts img/video/audio/source/track in a default DATA_URI_TAGS allow-list
// and validates data: URIs on those tags via its own internal check,
// bypassing ALLOWED_URI_REGEXP entirely (confirmed empirically: tightening
// the regex to exclude svg+xml had no effect on <img src>). So block
// data:image/svg+xml — an SVG data URL can carry its own <script>/
// event-handler content, same class of risk sanitizeMermaidSvg addresses
// for Mermaid's SVG output below — via a sanitize-attribute hook instead,
// matching stream-markdown-parser's isUnsafeHtmlUrl policy for image sources.
DOMPurify.addHook('uponSanitizeAttribute', (_node, data) => {
  if (data.attrName === 'src' && /^data:image\/svg\+xml/i.test(data.attrValue)) {
    data.keepAttr = false;
    return;
  }
  // Enforce SAFE_URI_REGEXP only on attributes that actually carry a URI.
  // Passing ALLOWED_URI_REGEXP directly to sanitize() was tried first and
  // caused a real bug: DOMPurify applies that regex to the VALUE of every
  // attribute not on its own internal "safe" allow-list (id/class/style/
  // title/alt/... — see ADD_URI_SAFE_ATTR in DOMPurify's source), not just
  // href/src. That silently stripped <ol start="N"> (a plain number fails
  // an https?:/mailto:/tel:/data:image:/# allowlist), <td colspan="N">, and
  // <input type="checkbox"> — confirmed empirically by diffing sanitize()
  // output with/without the option on identical input. Checking the
  // attribute name here instead scopes the regex to what it was meant for.
  if (URI_ATTRS.has(data.attrName) && data.attrValue && !SAFE_URI_REGEXP.test(data.attrValue)) {
    data.keepAttr = false;
  }
});

// ─── Mermaid ────────────────────────────────────────────────────────────────
let mermaidModule = null; // lazily loaded on first mermaid block
let sanitizeModule = null; // stream-markdown-parser (388KB) — only ever used
                           // for sanitizeMermaidSvg, so it lazy-loads with the
                           // first mermaid block instead of at panel startup

// ─── 渲染上限与宿主责任（2026-10-19，借 pele 的 limit 模型）────────────────
// mermaid 自身的默认值：maxTextSize 50k、maxEdges 500（bundle 里的 throw 文案
// 分别是 "Maximum text size in diagram exceeded" 与 "Edge limit exceeded"）。
// 显式 pin 三个数并把 secure 列表写明，让模型源码里的 `%%{init: …}%%` 不能
// 覆盖安全/上限项——升级 mermaid 时默认值漂移不会静默放宽。
// maxEdges 500 → 2000：模型产出的架构图常有几十上百条边，500 是 mermaid
// 为旧版渲染性能定的保守值；2000 仍远低于 pele 的 5000，兼顾弱机。
const MERMAID_MAX_TEXT_SIZE = 50_000;
const MERMAID_MAX_EDGES = 2_000;
// 输出上限（pele 用 4M）：源码合法也可能描述出巨大 SVG，落 DOM 前挡住。
const MERMAID_MAX_SVG_CHARS = 4_000_000;
// 图内链接/图片协议白名单（pele 的 host policy）：securityLevel:'loose' 允许
// 模型输出 <a>/<img>，sanitizeMermaidSvg 之后再过这一道，永不保留
// javascript:/data:/vbscript:/相对地址（相对地址在扩展页上也是无效导航）。
const MERMAID_LINK_SCHEMES = new Set(['http:', 'https:', 'mailto:', 'tel:']);
const MERMAID_IMAGE_SCHEMES = new Set(['http:', 'https:']);

async function getSanitizeMermaidSvg() {
  if (!sanitizeModule) sanitizeModule = import('../vendor/stream-markdown-parser.bundle.js');
  return (await sanitizeModule).sanitizeMermaidSvg;
}

// ─── 图形文字跟正文一致（2026-10-14 用户报告）────────────────────────────────
// 四个 SVG 渲染器此前各带一套字体：mermaid 用 vendor 默认 trebuchet 栈 +
// 硬编码 18px，echarts 用 sans-serif 12px，markmap 用 vendor 的
// 300 16px/20px sans-serif（sidepanel.css 覆盖其 --markmap-font 变量），
// graphviz 在每个 <text> 上写死 Times 衬线（rethemeDotSvg 只改写这个默认值，
// 模型自选 fontname 保留）。族/字号每次渲染现读面板 live 值（--msg-font-family
// ——「正文字体」设置可写它——+ --msg-font-size，跟设置档位联动），正文将来改
// 字体不用改这里；字面量只是 jsdom/无 CSS 环境兜底，由 render-contract-lockstep
// .test.mjs 与 sidepanel.css 互相钉死。
const _FONT_STACK_FALLBACK = '-apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif';
const _FONT_SIZE_FALLBACK = 13.5; // sidepanel.css :root --msg-font-size 默认值
function panelFontFamily() {
  try {
    // 「正文字体」设置（sidepanel.js applyFontFamily 写内联 var；:root 有
    // CSS 默认 = body 栈）——读它让图形跟手设置，而不是只跟 body。
    const v = getComputedStyle(document.documentElement).getPropertyValue('--msg-font-family');
    if (v) return v.trim();
    const f = getComputedStyle(document.body).fontFamily;
    if (f) return f;
  } catch (_) { /* jsdom */ }
  return _FONT_STACK_FALLBACK;
}
function bubbleFontSize() {
  try {
    const n = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--msg-font-size'));
    if (Number.isFinite(n) && n > 0) return n;
  } catch (_) { /* jsdom */ }
  return _FONT_SIZE_FALLBACK;
}

// Mermaid 主题只在该 helper 换挡（2026-10-01）：主题快照若随 initialize 只跑
// 一次，OS 暗色热切换后新图沿用旧主题（echarts/markmap/dot/rdkit 都是每次
// 渲染现读 matchMedia，mermaid 是唯一例外——第一轮审计的搁置疑点，实锤）。
// 每次渲染前调用：键 = 主题 + 面板字体——主题没变且字号档位没变 = 一次
// matchMedia/比较；变了才重新 initialize——mermaid v11 允许运行期重初始化，
// 已渲染的 SVG 不受影响。导出供单测。
let mermaidThemeKey = null;
export function initMermaidTheme(mermaid, variant = 'horizontal') {
  const theme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'default';
  const key = `${theme}|${panelFontFamily()}|${bubbleFontSize()}|${variant}`;
  if (mermaidThemeKey === key) return;
  // 间距是布局的宽/高杠杆（AGENTS：宽度杠杆是 nodeSpacing/rankSpacing 不是
  // 字号）。横向要省宽（30/40）；纵向（TD）宽度不再是约束，用宽松间距防
  // edge label 与节点挤在一起——mermaid TD 的老毛病，也是横转纵后排版差的
  // 主要来源。
  const vertical = variant === 'vertical';
  mermaid.initialize({
    startOnLoad: false,
    theme,
    fontFamily: panelFontFamily(),
    // loose lets Mermaid build HTML labels; sanitizeMermaidSvg then downgrades
    // every foreignObject to plain text (security boundary), and we never call
    // Mermaid's bindFunctions (loose would let model output bind click
    // handlers). Math is converted to Unicode BEFORE the render, so label math
    // never depends on KaTeX-in-foreignObject.
    securityLevel: 'loose',
    maxTextSize: MERMAID_MAX_TEXT_SIZE,
    maxEdges: MERMAID_MAX_EDGES,
    // 这些键不允许被图源里的 %%{init}%% 指令覆盖。mermaid 的 secure 是**整表
    // 替换**默认值，所以默认五项必须抄全；额外封掉会注入 CSS / 放大布局的
    // 配置键（主题与字号由宿主统一管）。
    secure: [
      'secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'suppressErrorRendering', 'maxEdges',
      // `layout` is pinned to dagre for the narrow-panel spacing; a per-diagram
      // %%{init: {'layout':'elk'}}%% must not silently swap it back to ELK.
      'layout',
      'themeCSS', 'themeVariables', 'fontFamily', 'altFontFamily', 'fontSize', 'dompurifyConfig',
    ],
    // Mermaid 12 defaults the diagram layout to ELK, whose converter hardcodes
    // spacing (and ignores flowchart.nodeSpacing/rankSpacing) — the narrow-
    // panel tuning silently stopped applying after the v11→v12 upgrade. `layout`
    // is a TOP-LEVEL MermaidConfig key (putting it inside `flowchart` is
    // ignored by the bundled renderer); pin dagre, the layout the spacing
    // values were tuned against.
    layout: 'dagre',
    flowchart: vertical ? { nodeSpacing: 50, rankSpacing: 60 } : { nodeSpacing: 30, rankSpacing: 40 },
    // 时序图长消息默认会横向撑爆窄侧栏；wrap 让消息在参与者之间折行（pele
    // 的 label 自动换行解决的是同一问题）。
    sequence: { wrap: true },
    themeVariables: {
      fontSize: `${bubbleFontSize()}px`,
      // Mermaid 12.2's default quadrantPointFill runs darken(quadrant1Fill)
      // with NO amount → hsl(240, 100%, NaN%); sanitizeMermaidSvg rejects any
      // SVG containing a NaN attribute, so a quadrantChart disappeared whole.
      // Pin a valid fill (#9370DB = mermaid's default primaryBorderColor).
      quadrantPointFill: '#9370DB',
    },
  });
  mermaidThemeKey = key;
}

async function getMermaid() {
  if (mermaidModule) return mermaidModule;
  try {
    // katex.bundle.js (264KB) used to be a top-level `import` in this file,
    // eagerly parsed/evaluated on every sidepanel load even though its ONLY
    // use is this one assignment -- purely dead weight on the main thread
    // for the (common) case where the user never opens a mermaid diagram.
    // Dynamic-imported here instead, alongside mermaid itself.
    const [{ default: mermaid }, { default: katex }] = await Promise.all([
      import('../vendor/mermaid.bundle.js'),
      import('../vendor/katex.bundle.js'),
    ]);
    // Expose KaTeX globally so Mermaid v11 can render $$...$$ math in node labels
    window.katex = katex;
    // Legibility in the narrow side panel: the SVG gets scaled down to the
    // bubble width via `max-width:100%`, so a wide layout means tiny text.
    // Tighter default flowchart spacing shrinks the natural width (bigger
    // effective scale). The old 18px base-font bump was retired 2026-10-14
    // (user report): diagram text must look like the text around it, so
    // family/size now follow the live panel values (see the 图形文字跟正文
    // 一致 block above); spacing stays as the width lever. Layout-only —
    // no semantic change to user diagrams.
    // （配置本体在 initMermaidTheme——主题、字体与布局必须同处一个 initialize。）
    initMermaidTheme(mermaid);
    mermaidModule = mermaid;
  } catch (e) {
    console.warn('browsa: mermaid load failed', e);
  }
  return mermaidModule;
}

export async function renderMermaid(el) {
  // The prompt teaches ```mermaid, but models often use the diagram type as the
  // fence language (```quadrantChart, ```sequenceDiagram, ```gantt). Accept
  // those aliases too instead of leaving the block as raw code.
  const blocks = [...el.querySelectorAll('code[class*="language-"]')].filter((code) => {
    const token = [...code.classList].find((c) => c.startsWith('language-'));
    return isMermaidFenceLanguage(token ? token.slice('language-'.length) : '');
  });
  if (!blocks.length) {
    console.debug('browsa: no mermaid code block found in', el);
    return;
  }
  const m = await getMermaid();
  // OS 主题热切换跟手（见 initMermaidTheme 注释）——与其余五个渲染器对齐。
  initMermaidTheme(m);
  // Mermaid v10+ needs a DOM-attached container during render. Its width
  // determines the diagram's actual layout (node spacing, lifeline
  // spacing, etc.) — a fixed width here regardless of the real container
  // was a real bug: browsa's side panel is typically much narrower than a
  // hardcoded 800px, so diagrams got laid out for 800px of space and then
  // visually squashed down to fit via the `max-width:100%` on the SVG,
  // distorting proportions. Match the actual bubble's rendered width
  // instead, with a sane floor for the (rare) case el isn't laid out yet.
  const host = document.createElement('div');
  const hostWidth = Math.max(_contentWidth(el), 280);
  host.style.cssText = `position:fixed;left:-9999px;top:0;width:${hostWidth}px;opacity:0;pointer-events:none`;
  document.body.appendChild(host);
  for (const code of [...blocks]) {
    const pre = code.closest('pre') || code;
    const source = code.textContent;
    const errDiv = document.createElement('div');
    errDiv.className = 'mermaid-error';
    // Estimate the diagram's likely height before rendering starts, and hold
    // ONLY the temporary placeholder code-fence at roughly that height —
    // reduces the visible jump between "raw code block" and "rendered
    // diagram" once pre.replaceWith(wrapper) swaps them below. Must NOT
    // carry over to the final wrapper: the estimate formula (ported from
    // markstream-vue, tuned for its own rendering context) can overshoot the
    // real SVG height for browsa's typically simpler diagrams, and a
    // min-height on the FINAL wrapper would then force it taller than its
    // actual content — a large blank gap below the diagram. The final
    // wrapper sizes to its real content (the SVG) once rendered.
    const estimatedHeight = clampMermaidPreviewHeight(estimateMermaidPreviewHeight(source));
    pre.style.minHeight = estimatedHeight + 'px';
    try {
      if (!m) throw new Error(_msg('mermaidLoadFailed', 'mermaid 模块加载失败，请检查控制台'));
      await _replaceWithMermaid(m, timelineBreakLongRuns(source), pre, host);
    } catch (e) {
      console.warn('browsa: mermaid render failed', e);
      _showMermaidError(m, errDiv, pre, source, e);
    }
  }
  document.body.removeChild(host);
}

function _mermaidSvgId() {
  return 'mermaid-' + Math.random().toString(36).slice(2, 10);
}

function _mermaidLimitError(reason) {
  const err = new Error(reason);
  err.browsaMermaidLimit = true;
  return err;
}

// 渲染 + 输出上限 + 消毒，全部在落地前完成；是否提交 DOM 由调用方决定
// （方向切换/宽度重排必须事务化：新图失败时旧图原样保留）。
async function _renderMermaidSvg(m, id, source, host) {
  // 方向档位：纵向图用宽松间距（见 initMermaidTheme 注释）。
  const dirHit = findMermaidFlowDirection(source);
  initMermaidTheme(m, dirHit && !dirHit.horizontal ? 'vertical' : 'horizontal');
  // front matter 的 config: 绕过 mermaid 的 directive 消毒器（见 mermaid-utils
  // 的 stripFrontMatterConfig 注释），在进入 mermaid 之前整块剥掉。
  const safeSource = stripFrontMatterConfig(source);
  // Mermaid 的 $$…$$ 数学由 KaTeX 生成 HTML，而 sanitizeMermaidSvg 会把所有
  // foreignObject 的 HTML 压平成纯文本（安全边界）——公式只剩 “dk”，脚标和
  // 符号全丢。不要把 MathML 注回消毒后的 SVG（等于绕过那条边界）；改为在
  // 进 mermaid 前把公式转成 Unicode 数学字符（dₖ、QKᵀ、√、×），纯文本标签
  // 原样穿过消毒器。prompt 同步改教 Unicode（见 MERMAID_LABEL_MATH_RULE）。
  const mathSafeSource = mermaidMathToText(safeSource);
  const { svg } = await renderMermaidWithRetry(m, id, mathSafeSource, host);
  if (String(svg).length > MERMAID_MAX_SVG_CHARS) throw _mermaidLimitError('svg-too-large');
  // securityLevel:'loose' (HTML labels; see initMermaidTheme) also permits
  // arbitrary HTML/click-binding content in foreignObject labels to reach
  // innerHTML unsanitized — sanitizeMermaidSvg() strips scripts/event handlers/
  // dangerous URLs and downgrades foreignObject HTML to plain text before it
  // lands here.
  // sanitizeMermaidSvg returns null when it REJECTS the svg (degenerate
  // layout NaNs, missing drawing elements). Falling back to the raw
  // string here would inject the never-sanitized markup precisely on
  // the reject path — render nothing instead.
  const sanitizeMermaidSvg = await getSanitizeMermaidSvg();
  return { svg, clean: sanitizeMermaidSvg(svg) ?? '' };
}

function _initialHorizontalDirection(source) {
  return findMermaidFlowDirection(source)?.direction === 'RL' ? 'RL' : 'LR';
}

function _directionSpec(state) {
  const dir = findMermaidFlowDirection(state.source);
  if (!dir) return null;
  return {
    title: dir.horizontal
      ? _msg('mermaidToggleVertical', '切换为纵向布局')
      : _msg('mermaidToggleHorizontal', '切换为横向布局'),
    text: dir.horizontal ? '↕' : '↔',
    action: (btn) => { void _toggleMermaidDirection(state, btn); },
  };
}

async function _toggleMermaidDirection(state, btn) {
  if (state.busy || state.dead) return;
  const next = toggleMermaidDirection(state.source, state.horizontalDirection);
  if (!next) return;
  try {
    await _rerenderMermaidState(state, next.source);
  } catch (e) {
    console.warn('browsa: mermaid direction toggle failed', e);
    showToast(_msg('mermaidToggleFailed', '切换布局失败'), 'error');
    return;
  }
  // 记住用户原本的横向走向（RL），切回来时还原而不是一律 LR。
  if (next.from === 'LR' || next.from === 'RL') state.horizontalDirection = next.from;
  const horizontal = next.to === 'LR' || next.to === 'RL';
  btn.textContent = horizontal ? '↕' : '↔';
  btn.title = horizontal
    ? _msg('mermaidToggleVertical', '切换为纵向布局')
    : _msg('mermaidToggleHorizontal', '切换为横向布局');
}

// 事务化重渲：只有新图完整渲染+消毒成功才替换 DOM；失败时旧图不动。
async function _rerenderMermaidState(state, newSource, widthOverride) {
  if (state.busy || state.dead) return false;
  // 字体/字号/方向档位可能刚变：重渲前必须让 mermaid 按新值重新 initialize，
  // 否则重新排版还是旧字体/旧间距（key 未变时是零成本 no-op）。
  const dirHit = findMermaidFlowDirection(newSource);
  initMermaidTheme(state.m, dirHit && !dirHit.horizontal ? 'vertical' : 'horizontal');
  const width = Math.max(Math.round(widthOverride || _contentWidth(state.wrapper) || state.width || 0), 280);
  // 输入没变就不付一次完整渲染：消息气泡是 fit-content 时，面板变宽并不改变
  // 这张图的实际宽度；重复点同一字号档位也不改变 themeKey。渲染缓存不做
  // （内存/staleness 风险），只做这个输入相等短路。
  if (newSource === state.source && width === state.width && mermaidThemeKey === state.themeKey) return false;
  state.busy = true;
  const host = _makeOffscreenHost(width);
  try {
    const out = await _renderMermaidSvg(state.m, _mermaidSvgId(), newSource, host);
    if (!out.clean) throw new Error('mermaid sanitizer rejected the svg');
    const changed = out.svg !== state.svg || newSource !== state.source;
    state.source = newSource;
    state.width = width;
    state.themeKey = mermaidThemeKey;
    if (changed) _commitMermaidSvg(state, out);
    return changed;
  } finally {
    state.busy = false;
    host.remove();
  }
}

function _commitMermaidSvg(state, out) {
  state.svg = out.svg;
  state.svgWrap.innerHTML = out.clean;
  enforceSafeDiagramLinks(state.svgWrap);
  // 新几何：旧的 viewBox 捕获和缩放/平移全部失效，重置后再量测。
  _mermaidReset(state.svgWrap);
  decorateLinks(state.wrapper);
  fitSvgShapesToText(state.svgWrap.querySelector('svg'));
}

// 面板宽度变化后按新宽度重排（pele mount() 的 refresh 思路）。观察 #messages
// 而不是每个 wrapper：气泡自身宽度可能随内容变化，观察它会造成「重排→宽度变
// →再重排」的自激；#messages 的宽度只由侧栏决定。只重排视口内的图，300ms
// 防抖，同宽不重渲（渲染结果逐字节相同则连 DOM 都不碰）。
const _mermaidReflowStates = new Set();
let _mermaidReflowHost = null;
let _mermaidReflowWidth = 0;
let _mermaidReflowTimer = null;

function _trackMermaidReflow(state) {
  _mermaidReflowStates.add(state);
  _addDisposer(state.wrapper, () => {
    state.dead = true;
    _mermaidReflowStates.delete(state);
  });
  _ensureMermaidReflowObserver();
}

function _ensureMermaidReflowObserver() {
  if (_mermaidReflowHost || typeof ResizeObserver === 'undefined') return;
  const host = document.getElementById('messages');
  if (!host) return;
  _mermaidReflowHost = host;
  _mermaidReflowWidth = host.clientWidth;
  _observeResize(host, () => {
    const width = host.clientWidth;
    if (!width || Math.abs(width - _mermaidReflowWidth) < 40) return;
    _mermaidReflowWidth = width;
    if (_mermaidReflowTimer) clearTimeout(_mermaidReflowTimer);
    _mermaidReflowTimer = setTimeout(() => {
      _mermaidReflowTimer = null;
      void _reflowVisibleMermaid();
    }, 250);
  }, () => {
    _mermaidReflowHost = null;
    if (_mermaidReflowTimer) { clearTimeout(_mermaidReflowTimer); _mermaidReflowTimer = null; }
  });
}

async function _reflowVisibleMermaid() {
  for (const state of [..._mermaidReflowStates]) {
    if (state.dead || !state.wrapper.isConnected) {
      _mermaidReflowStates.delete(state);
      continue;
    }
    const rect = state.wrapper.getBoundingClientRect();
    if (rect.width < 1) continue;
    if (rect.bottom < 0 || rect.top > (window.innerHeight || 0)) continue;
    try {
      await _rerenderMermaidState(state, state.source, _contentWidth(state.wrapper));
    } catch (_) { /* 保留旧图，等下一次宽度变化再试 */ }
  }
}

// 字体/字号设置变更后重排已渲染的图（pele mount().refresh() 的字体侧）：
// 未变的图渲染结果逐字节相同，_rerenderMermaidState 会跳过 DOM 提交。
// 先同步处理视口内的图（用户立刻看到新字体），屏幕外的排到空闲批处理，
// 避免设置变更时几十张图排队把面板卡住；generation 防止旧批次覆盖新设置。
let _mermaidFontRefreshTimer = null;
let _mermaidRefreshGen = 0;
export function refreshMermaidDiagrams() {
  if (_mermaidFontRefreshTimer) clearTimeout(_mermaidFontRefreshTimer);
  const gen = ++_mermaidRefreshGen;
  _mermaidFontRefreshTimer = setTimeout(() => {
    _mermaidFontRefreshTimer = null;
    void _refreshMermaidStates(gen);
  }, 150);
}

// OS 主题热切换：已渲染的 mermaid 图也跟手（pele 的 mount().refresh() 由宿主在
// 主题变化时调用；initMermaidTheme 只影响新图，旧 SVG 不会自己换色）。其余
// 渲染器的既有图同样只在重渲时换主题，这里先把 mermaid 补上。
if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
  const colorScheme = window.matchMedia('(prefers-color-scheme: dark)');
  colorScheme.addEventListener?.('change', () => refreshMermaidDiagrams());
}

async function _rerenderStateSafely(state, gen) {
  if (gen !== _mermaidRefreshGen) return;
  if (state.dead || !state.wrapper.isConnected) {
    _mermaidReflowStates.delete(state);
    return;
  }
  try {
    await _rerenderMermaidState(state, state.source, _contentWidth(state.wrapper));
  } catch (_) { /* 保留旧图；下次设置变更再试 */ }
}

async function _refreshMermaidStates(gen) {
  const offscreen = [];
  for (const state of [..._mermaidReflowStates]) {
    if (gen !== _mermaidRefreshGen) return;
    if (state.dead || !state.wrapper.isConnected) {
      _mermaidReflowStates.delete(state);
      continue;
    }
    const rect = state.wrapper.getBoundingClientRect();
    if (rect.bottom < 0 || rect.top > (window.innerHeight || 0)) {
      offscreen.push(state);
      continue;
    }
    await _rerenderStateSafely(state, gen);
  }
  if (!offscreen.length || gen !== _mermaidRefreshGen) return;
  const run = async () => {
    for (const state of offscreen) {
      if (gen !== _mermaidRefreshGen) return;
      await _rerenderStateSafely(state, gen);
    }
  };
  if (typeof requestIdleCallback === 'function') {
    requestIdleCallback(() => { void run(); }, { timeout: 2000 });
  } else {
    setTimeout(() => { void run(); }, 0);
  }
}

// 渲染 source 并用渲染结果替换 replaceEl。host 传调用方的共享离屏测量容器
// （主渲染路径一个循环复用）；不传则自建自删——AI 修复重绘路径在错误卡就地
// 换图时没有共享 host 可用。返回已插入 DOM 的 wrapper。
async function _replaceWithMermaid(m, source, replaceEl, host = null) {
  const ownHost = host || _makeOffscreenHost(_contentWidth(replaceEl));
  try {
    const width = Math.max(Math.round(_contentWidth(replaceEl)), 280);
    const out = await _renderMermaidSvg(m, _mermaidSvgId(), source, ownHost);
    const wrapper = document.createElement('div');
    wrapper.className = 'mermaid-diagram';
    const svgWrap = document.createElement('div');
    svgWrap.className = 'mermaid-svg-wrap';
    svgWrap.innerHTML = out.clean;
    enforceSafeDiagramLinks(svgWrap);
    const state = {
      m, source, svg: out.svg, width, themeKey: mermaidThemeKey,
      wrapper, svgWrap, busy: false, dead: false,
      horizontalDirection: _initialHorizontalDirection(source),
    };
    wrapper.appendChild(svgWrap);
    wrapper.appendChild(_mermaidToolbar(svgWrap, () => state.source, { direction: _directionSpec(state) }));
    _mermaidInteractions(wrapper, svgWrap);
    // mermaid 也能产出带链接的节点（clickCallback/linkUrl）——与正文锚点同一
    // 外链加固（target=_blank + rel），避免点击把扩展页自身导航走。
    decorateLinks(wrapper);
    replaceEl.replaceWith(wrapper);
    markBubbleWide(wrapper);
    // 挂载后才能量测（离屏 host 里的 svgWrap 此刻才进文档）——见
    // fitSvgShapesToText 注释；zoom 的几何缓存同样只能在此刻捕获。
    _mermaidApply(svgWrap);
    fitSvgShapesToText(svgWrap.querySelector('svg'));
    _trackMermaidReflow(state);
    return wrapper;
  } finally {
    if (!host) ownHost.remove();
  }
}

// 布局可用宽度 = clientWidth 减左右 padding（pele 的 room()）。用外框宽会让
// mermaid 按比实际内容区更宽的画布布局，再被压回来。
function _contentWidth(el) {
  if (!el) return 0;
  let width = el.clientWidth || 0;
  try {
    const style = getComputedStyle(el);
    width -= (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
  } catch (_) { /* jsdom */ }
  return Math.max(0, width);
}

function _makeOffscreenHost(widthPx) {
  const host = document.createElement('div');
  // 与主渲染路径同一宽度来源：侧栏实际宽度（280px 兜底），避免 mermaid 按
  // 猜测的画布宽度布局再被压缩变形。
  host.style.cssText = `position:fixed;left:-9999px;top:0;width:${Math.max(widthPx || 0, 280)}px;opacity:0;pointer-events:none`;
  document.body.appendChild(host);
  return host;
}

// 错误分型（2026-10-19，借 pele 的 PeleErrorCode 思路）：mermaid 自己会在
// 超过 maxTextSize/maxEdges 时 throw，深嵌套还可能抛 RangeError（栈溢出）。
// 这些不是「源码语法错」，不该把原始堆栈甩给用户，也不该喂给 AI 修复链。
// 其余非 parse 错误按 pele 的 summary 规则只显示首行（在哪）+ 末行（什么错），
// 完整文本留在「查看源码」。
export function mermaidErrorKind(err) {
  const raw = String(err?.message || err || '');
  if (err?.browsaMermaidLimit) return 'limit';
  if (err?.name === 'RangeError' || /Maximum call stack size exceeded/i.test(raw)) return 'limit';
  if (/Maximum text size in diagram exceeded|Edge limit exceeded/i.test(raw)) return 'limit';
  return formatMermaidParseError(raw) ? 'syntax' : 'other';
}

export function summarizeMermaidErrorMessage(err) {
  const raw = String(err?.message || err || '').trim();
  if (!raw) return '';
  const lines = raw.split('\n').map((line) => line.trim()).filter(Boolean);
  if (lines.length <= 1) return lines[0];
  return `${lines[0]} ${lines[lines.length - 1]}`;
}

// 错误卡：parse error 只亮短句（行号 + 出错原文），完整 token 转储收进「查看
// 源码」；修图按钮把坏源码发给当前 provider（REPAIR_MERMAID），修复稿先过本地
// mermaid parse 校验，通过才就地替换错误卡——替换失败则按钮复位可重试。
function _showMermaidError(m, errDiv, pre, source, err) {
  const raw = String(err?.message || err);
  const kind = mermaidErrorKind(err);
  const parsed = kind === 'syntax' ? formatMermaidParseError(raw) : null;
  const short = parsed
    ? tSub('mermaidSyntaxErrAt', '第 $1 行语法错误：$2', parsed.line, parsed.excerpt.slice(0, 80))
    : kind === 'limit'
      ? _msg('mermaidErrTooComplex', '图过于复杂，超出渲染上限')
      : summarizeMermaidErrorMessage(err);
  errDiv.innerHTML =
    `<span>⚠ Mermaid: ${escM(short)}</span>` +
    (m ? `<button type="button" class="mermaid-err-fix">${_msg('mermaidAIFix', 'AI 修复重绘')}</button>` : '') +
    `<button type="button" class="mermaid-err-copy">${_msg('mermaidCopyCode', '复制代码')}</button>` +
    `<details><summary>${_msg('mermaidViewSource', '查看源码')}</summary><pre class="mermaid-err-src">${escM(source)}</pre>${parsed ? `<pre class="mermaid-err-src">${escM(raw)}</pre>` : ''}</details>`;
  errDiv.querySelector('.mermaid-err-copy').addEventListener('click', (ev) => {
    _copyText(source)
      .then(() => _flashOk(ev.target, _msg('mermaidCopyCode', '复制代码')))
      .catch(() => {});
  });
  const fixBtn = errDiv.querySelector('.mermaid-err-fix');
  if (fixBtn) {
    fixBtn.addEventListener('click', async () => {
      if (fixBtn.disabled) return;
      fixBtn.disabled = true;
      fixBtn.textContent = _msg('mermaidFixing', '修图中…');
      try {
        const res = await sendMessage({ type: 'REPAIR_MERMAID', source, error: raw });
        const fixed = res?.data?.source;
        if (!res?.data?.ok || !fixed) throw new Error(res?.data?.error || 'empty reply');
        await m.parse(fixed); // 修复稿必须本地 parse 通过才上屏
        await _replaceWithMermaid(m, fixed, errDiv, null);
      } catch (e2) {
        console.warn('browsa: mermaid AI fix failed', e2);
        showToast(tSub('mermaidFixFailed', '修复失败：$1', String(e2?.message || e2).slice(0, 120)), 'error');
        fixBtn.disabled = false;
        fixBtn.textContent = _msg('mermaidAIFix', 'AI 修复重绘');
      }
    });
  }
  pre.replaceWith(errDiv);
}

// Shared "render failed" card for the JSON/text-source renderers (echarts,
// markmap): styled chip + copy-source button + the raw source in a <details>,
// so a failed block NEVER destroys the model's source (it stays readable,
// copyable, re-askable — the contract mermaid/dot/smiles all follow; echarts
// used to be the one renderer that replaced the fence with a bare unstyled
// message and lost the JSON). Reuses the .mermaid-error class family — same
// precedent as .mermaid-toolbar being shared across all six renderers.
// Mermaid keeps its own richer card (AI-fix + parse-error formatting are
// mermaid-parser-specific).
function _diagramErrorCard(label, source, err) {
  const errDiv = document.createElement('div');
  errDiv.className = 'mermaid-error';
  errDiv.innerHTML =
    `<span>⚠ ${label}: ${escM(String(err?.message || err))}</span>` +
    `<button type="button" class="mermaid-err-copy">${_msg('mermaidCopyCode', '复制代码')}</button>` +
    `<details><summary>${_msg('mermaidViewSource', '查看源码')}</summary><pre class="mermaid-err-src">${escM(source)}</pre></details>`;
  errDiv.querySelector('.mermaid-err-copy').addEventListener('click', (ev) => {
    _copyText(source)
      .then(() => _flashOk(ev.target, _msg('mermaidCopyCode', '复制代码')))
      .catch(() => {});
  });
  return errDiv;
}

// Shared toolbar builder for the three diagram renderers (mermaid / echarts /
// markmap). They all paint the same `.mermaid-toolbar` bar of `.mermaid-btn`
// buttons and differ only in the button list — the DOM plumbing lives here so a
// styling or interaction change happens once. `specs` is a list of
// { title, text?, html?, action(btn) }.
function _diagramToolbar(specs) {
  const bar = document.createElement('div');
  bar.className = 'mermaid-toolbar'; // shared styling class across all three
  for (const { title, text, html, action, ref } of specs) {
    const btn = document.createElement('button');
    btn.className = 'mermaid-btn';
    btn.title = title;
    if (html) btn.innerHTML = html; else btn.textContent = text;
    btn.addEventListener('click', (e) => { e.stopPropagation(); action(btn); });
    ref?.(btn);
    bar.appendChild(btn);
  }
  return bar;
}

/**
 * "✓ for a moment, then back to the button's normal face" — the shared copy /
 * export feedback. Six call sites had their own copy of the timer, three of them
 * inlining the restore value, so duration and restored face could drift apart
 * (and one used an Event as the button). `restore` is a string (textContent), a
 * `{ html }` for icon buttons, or a callback. The 2000ms+toast variant for the
 * long "copy the whole reply" action stays inline on purpose: it is a different
 * interaction, not the same one with another number.
 */
function _flashOk(btn, restore, ms = 1500) {
  if (!btn) return;
  btn.textContent = '✓';
  setTimeout(() => {
    if (typeof restore === 'function') restore(btn);
    else if (restore && typeof restore === 'object' && 'html' in restore) btn.innerHTML = restore.html;
    else btn.textContent = restore;
  }, ms);
}

// Shared "copy diagram source" button action (identical across diagrams).
// A getter keeps the copy target live: the mermaid toolbar's source changes
// after a direction toggle, and copy/export must follow it, not the first render.
function _copyCodeAction(source) {
  const getSource = typeof source === 'function' ? source : () => source;
  return (btn) => _copyText(getSource())
    .then(() => _flashOk(btn, { html: ICONS.copy }))
    .catch(() => {});
}

// Shared "export diagram to a file" button action: flash ✓ then restore `label`.
function _exportAction(label, run) {
  return (btn) => run()
    .then(() => _flashOk(btn, label))
    .catch(() => {});
}

function _mermaidToolbar(svgWrap, source, opts = {}) {
  let zoomInBtn = null;
  let zoomOutBtn = null;
  let resetBtn = null;
  const bar = _diagramToolbar([
    // 方向切换只对识别出显式 LR/RL/TD/TB/BT 的 flowchart 出现（dot/markmap
    // 复用同一个工具条，opts.direction 缺省即无此键）。
    ...(opts.direction ? [opts.direction] : []),
    { title: _msg('mermaidZoomIn', '放大'), text: '+', ref: (b) => { zoomInBtn = b; }, action: () => _mermaidZoomBy(svgWrap, _MM_ZOOM_STEP) },
    { title: _msg('mermaidZoomOut', '缩小'), text: '−', ref: (b) => { zoomOutBtn = b; }, action: () => _mermaidZoomBy(svgWrap, 1 / _MM_ZOOM_STEP) },
    { title: _msg('mermaidReset', '重置'), text: '⊙', ref: (b) => { resetBtn = b; }, action: () => _mermaidReset(svgWrap) },
    { title: _msg('mermaidCopyCode', '复制代码'), html: ICONS.copy, action: _copyCodeAction(source) },
    { title: _msg('mermaidExportPng', '导出PNG'), text: '↓', action: _exportAction('↓', () => _exportSvgWrapAsPng(svgWrap, 'diagram.png')) },
  ]);
  svgWrap._zoomBtns = { in: zoomInBtn, out: zoomOutBtn, reset: resetBtn };
  _mermaidSyncZoomButtons(svgWrap);
  return bar;
}

// 缩放范围 0.2–4（恢复 peles 之前 browsa 的旧范围；用户拍板：静止时也要能
// 缩小——<1 会露出图外留白，属预期行为）。_MM_FIT(1) 是「适配」档：平移、
// 方向键、拖拽只在放大过（>1）时才有意义。
const _MM_ZOOM_MIN = 0.2;
const _MM_FIT = 1;
const _MM_ZOOM_MAX = 4;
const _MM_ZOOM_STEP = 1.25;
const _MM_PAN_STEP = 48;
// 方向键各挪多少屏幕像素（正值 = 视野往那个方向走）。
const _MM_ARROW_PAN = {
  ArrowLeft: [_MM_PAN_STEP, 0], ArrowRight: [-_MM_PAN_STEP, 0],
  ArrowUp: [0, _MM_PAN_STEP], ArrowDown: [0, -_MM_PAN_STEP],
};
// 指针走过这么多屏幕像素（曼哈顿距离）才算「拖动」：决定尾随 click 算不算点击、
// 门禁档要不要解释一次。
const _MM_DRAG_SLOP = 4;

// 「适配档」的唯一口径。缩放往返会留下 1e-16 级的浮点残差（Ctrl+滚轮一档放大再
// 缩小得 0.9999999999999999），触控板的亚像素 delta 能把 scale 顶到 1+1e-4——视觉上
// 都是适配档。按钮态、双击、光标、touch-action 全部问它，不再各带一套容差：此前
// === 1 与 1e-3 并存，滚轮往返后 touch-action 变成 none（触屏没法在图上滑动页面），
// 亚像素捏合后光标 grab、拖动把门禁绕过（2026-12-03 真 Chrome 复现）。
const _MM_FIT_EPS = 1e-3;
const _MM_FIT_PAN_EPS = 0.5; // 屏幕像素
const _mermaidAtFit = (s) => Math.abs(s.scale - _MM_FIT) <= _MM_FIT_EPS
  && Math.abs(s.tx) <= _MM_FIT_PAN_EPS && Math.abs(s.ty) <= _MM_FIT_PAN_EPS;

// 平移门禁的唯一出处：整图都在视野内（适配档与缩小档）时平移没有意义。拖动、
// 方向键与下面的光标/提示全部问它——门禁与反馈不会再各说各话。容差与 _mermaidAtFit
// 同源：视觉上还在适配档的，门禁不放。
const _mermaidCanPan = (s) => s.scale > _MM_FIT + _MM_FIT_EPS;

// 光标只承诺当前真能做的手势。此前门禁挡住平移时，适配档露 default、缩小档露
// grab（后者承诺了一个做不了的手势），且拖动毫无反馈——这就是 2026-11-24「能
// 缩放但鼠标拖不动」的观感来源：门禁本身是裁决（见 AGENTS.md），错在沉默。门禁
// 档可做的手势是放大，所以露 zoom-in。
function _mermaidCursor(s) {
  if (s.dragging) return 'grabbing';
  return _mermaidCanPan(s) ? 'grab' : 'zoom-in';
}

function _mermaidState(svgWrap) {
  if (!svgWrap._mstate) svgWrap._mstate = { scale: 1, tx: 0, ty: 0, dragging: false };
  return svgWrap._mstate;
}

// 纯函数，导出供测试：在 (px, py)（容器内 0..1 的比例位置）锚定缩放，返回
// 新的屏幕像素平移量。当前 viewport 由 scale/tx/ty 按 _mermaidApply 的同一
// 公式还原；缩放后让锚点对应的图坐标仍落在同一个屏幕比例上（pele 的
// "keeps the point under (clientX, clientY) where it is"）。
export function computeAnchoredZoom(orig, fromScale, toScale, tx, ty, px, py, svgW, svgH) {
  const { x: ox, y: oy, w: ow, h: oh } = orig;
  const w = svgW || 1;
  const h = svgH || 1;
  const vbW = ow / fromScale;
  const vbH = oh / fromScale;
  const vbX = ox + (ow - vbW) / 2 - tx * vbW / w;
  const vbY = oy + (oh - vbH) / 2 - ty * vbH / h;
  const anchorX = vbX + px * vbW;
  const anchorY = vbY + py * vbH;
  const nW = ow / toScale;
  const nH = oh / toScale;
  return {
    tx: -(anchorX - px * nW - (ox + (ow - nW) / 2)) * w / nW,
    ty: -(anchorY - py * nH - (oy + (oh - nH) / 2)) * h / nH,
  };
}

function _mermaidApply(svgWrap) {
  const s = _mermaidState(svgWrap);
  const svgEl = svgWrap.querySelector('svg');
  if (!svgEl) return;

  // Lazily capture the original viewBox and screen size on first use.
  // We manipulate the SVG viewBox directly rather than CSS transform/dimensions:
  // - CSS transform on a div rasterizes it → blurry at non-1x scales
  // - Changing SVG width/height is blocked by Mermaid's inline max-width style
  // - viewBox manipulation keeps the SVG at its natural screen size and re-renders
  //   purely as vectors at any zoom level → always crisp
  if (!s._origVB) {
    const vb = svgEl.viewBox?.baseVal;
    if (vb && vb.width > 0) {
      s._origVB = { x: vb.x, y: vb.y, w: vb.width, h: vb.height };
    } else {
      // No viewBox — synthesize one from element dimensions
      const rect = svgEl.getBoundingClientRect();
      const w = rect.width || parseFloat(svgEl.getAttribute('width')) || 600;
      const h = rect.height || parseFloat(svgEl.getAttribute('height')) || 400;
      s._origVB = { x: 0, y: 0, w, h };
      svgEl.setAttribute('viewBox', `0 0 ${w} ${h}`);
    }
    // Cache screen size (stable since we never change SVG element dimensions)
    const r = svgEl.getBoundingClientRect();
    s._svgW = r.width  || s._origVB.w;
    s._svgH = r.height || s._origVB.h;
  } else {
    // 面板宽度变化后（重排可能因 SVG 逐字节相同而不提交 DOM）屏幕尺寸会变；
    // 每次交互顺带刷新，避免用旧的 svgW 换算平移/锚点。
    const live = svgEl.getBoundingClientRect();
    if (live.width > 0) s._svgW = live.width;
    if (live.height > 0) s._svgH = live.height;
  }

  s.scale = Math.min(_MM_ZOOM_MAX, Math.max(_MM_ZOOM_MIN, s.scale || 1));
  const { x: ox, y: oy, w: ow, h: oh } = s._origVB;

  if (_mermaidAtFit(s)) {
    svgEl.setAttribute('viewBox', `${ox} ${oy} ${ow} ${oh}`);
    svgWrap.style.transform = '';
    _mermaidSyncZoomButtons(svgWrap);
    svgWrap.style.cursor = _mermaidCursor(s);
    // 静止态保留单指纵向滚动：图上滑一下仍能滚消息列表。
    svgWrap.style.touchAction = 'pan-y';
    return;
  }

  // Zoomed viewport in viewBox units
  const vbW = ow / s.scale;
  const vbH = oh / s.scale;

  // Clamp pan (screen-pixel units, mutating s.tx/s.ty in place so a later
  // drag in the opposite direction resumes smoothly instead of first
  // having to "unwind" through a dead zone) so the viewport can never
  // fully separate from the diagram — previously unbounded, letting users
  // drag the diagram arbitrarily far off-screen with no way back short of
  // hitting the reset button. Bound derived from requiring the panned
  // viewBox window to keep at least touching the diagram's original
  // extent: maxPan(viewBox units) = (ow + vbW) / 2, converted to screen
  // pixels via the same vbW/svgW ratio used below, which simplifies to
  // svgW * (scale + 1) / 2 (same shape for the Y axis with oh/svgH/vbH).
  const maxTx = s._svgW * (s.scale + 1) / 2;
  const maxTy = s._svgH * (s.scale + 1) / 2;
  s.tx = Math.min(maxTx, Math.max(-maxTx, s.tx));
  s.ty = Math.min(maxTy, Math.max(-maxTy, s.ty));

  // Convert screen-pixel pan to viewBox units
  const panX = -s.tx * vbW / s._svgW;
  const panY = -s.ty * vbH / s._svgH;

  // Center the zoom window, then apply pan
  const vbX = ox + (ow - vbW) / 2 + panX;
  const vbY = oy + (oh - vbH) / 2 + panY;

  svgEl.setAttribute('viewBox', `${vbX} ${vbY} ${vbW} ${vbH}`);
  svgWrap.style.transform = '';
  _mermaidSyncZoomButtons(svgWrap);
  svgWrap.style.cursor = _mermaidCursor(s);
  svgWrap.style.touchAction = 'none';
}

function _mermaidSyncZoomButtons(svgWrap) {
  const b = svgWrap._zoomBtns;
  if (!b) return;
  const s = _mermaidState(svgWrap);
  const offFit = !_mermaidAtFit(s);
  if (b.in) b.in.disabled = s.scale >= _MM_ZOOM_MAX - 1e-3;
  if (b.out) b.out.disabled = s.scale <= _MM_ZOOM_MIN + 1e-3;
  if (b.reset) b.reset.disabled = !offFit;
}

// 乘性缩放（触控板/滚轮的连续 delta 比固定 ±0.2 自然），锚点可选。
function _mermaidZoomBy(svgWrap, factor, clientX, clientY) {
  const svgEl = svgWrap.querySelector('svg');
  if (!svgEl) return;
  _mermaidApply(svgWrap); // 先捕获原 viewBox/屏幕尺寸
  const s = _mermaidState(svgWrap);
  const next = Math.min(_MM_ZOOM_MAX, Math.max(_MM_ZOOM_MIN, s.scale * factor));
  if (Math.abs(next - s.scale) < 1e-6) return;
  const rect = svgWrap.getBoundingClientRect();
  const w = s._svgW || rect.width || s._origVB.w;
  const h = s._svgH || rect.height || s._origVB.h;
  let px = 0.5;
  let py = 0.5;
  if (Number.isFinite(clientX) && Number.isFinite(clientY) && w > 0 && h > 0) {
    px = Math.min(1, Math.max(0, (clientX - rect.left) / w));
    py = Math.min(1, Math.max(0, (clientY - rect.top) / h));
  }
  const pan = computeAnchoredZoom(s._origVB, s.scale, next, s.tx, s.ty, px, py, w, h);
  s.scale = next;
  s.tx = pan.tx;
  s.ty = pan.ty;
  _mermaidApply(svgWrap);
}

// 门禁只在这里判一次；返回这次有没有真的平移——方向键据此决定要不要拦默认行为，
// 手势收尾据此决定这次按住算不算「挪动过视图」。
function _mermaidPanByScreen(svgWrap, dx, dy) {
  const s = _mermaidState(svgWrap);
  if (!_mermaidCanPan(s)) return false; // 整图都在视野内（含缩小态），平移没有意义
  s.tx += dx;
  s.ty += dy;
  _mermaidApply(svgWrap);
  return true;
}

function _mermaidReset(svgWrap) {
  const s = _mermaidState(svgWrap);
  const svgEl = svgWrap.querySelector('svg');
  if (svgEl && s._origVB) {
    const { x, y, w, h } = s._origVB;
    svgEl.setAttribute('viewBox', `${x} ${y} ${w} ${h}`);
  }
  s.scale = 1; s.tx = 0; s.ty = 0; s.dragging = false;
  s._origVB = null; s._svgW = null; s._svgH = null;
  svgWrap.style.transform = '';
  // 重新捕获（此时 viewBox 已经是完整图）并同步 cursor/touch-action/按钮态。
  _mermaidApply(svgWrap);
}

// ONE export contract for every SVG-rendering diagram (mermaid / dot /
// markmap): PNG at 2x with the CURRENT theme's backdrop baked in — the same
// contract echarts (getDataURL backgroundColor) and smiles/pdb (_rasterizeSvg
// opts.bg) already follow. (Before the 2026-09-30 unification the same ↓
// glyph exported SVG here but PNG on the other three renderers — and a
// transparent-background SVG opens black-on-black in viewers outside the
// extension. Theme constants match the smiles export's.)
async function _exportSvgWrapAsPng(svgWrap, name) {
  const svgEl = svgWrap.querySelector('svg');
  if (!svgEl) throw new Error('no svg');
  const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  _downloadDataUrl(await _rasterizeSvg(svgEl, { bg: dark ? '#16181d' : '#ffffff' }), name);
}

function _mermaidInteractions(wrapper, svgWrap) {
  // Keyboard + focus (pele zoom.ts 的 a11y 面)：+ / − 缩放、0/Esc 重置、
  // 方向键平移（仅缩放后）。tabindex 让图进入 Tab 序。
  svgWrap.tabIndex = 0;
  svgWrap.setAttribute('role', 'group');
  svgWrap.setAttribute('aria-label', _msg('mermaidZoomHint', '图表：+ / − 缩放，放大后方向键平移，0 重置'));
  svgWrap.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    switch (e.key) {
      case '+': case '=': _mermaidZoomBy(svgWrap, _MM_ZOOM_STEP); break;
      case '-': _mermaidZoomBy(svgWrap, 1 / _MM_ZOOM_STEP); break;
      case '0': case 'Escape': _mermaidReset(svgWrap); break;
      case 'ArrowLeft': case 'ArrowRight': case 'ArrowUp': case 'ArrowDown': {
        // 门禁挡住就直接返回、不 preventDefault：按键留给消息列表滚动。
        const [dx, dy] = _MM_ARROW_PAN[e.key];
        if (!_mermaidPanByScreen(svgWrap, dx, dy)) return;
        break;
      }
      default: return;
    }
    e.preventDefault();
  });

  // 滚轮/触控板捏合：需要 Ctrl/⌘（否则滚轮归消息列表）。delta 越小越细，
  // 按指数缩放——pele 同款灵敏度，光标位置保持不动。
  wrapper.addEventListener('wheel', (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const turn = Math.min(Math.max(-e.deltaY, -24), 24);
    _mermaidZoomBy(svgWrap, 2 ** (turn * 0.02), e.clientX, e.clientY);
  }, { passive: false });

  // 双击：适配态以双击点放大 2×，离开适配（放大或缩小）就回到适配。
  svgWrap.addEventListener('dblclick', (e) => {
    const s = _mermaidState(svgWrap);
    if (!_mermaidAtFit(s)) _mermaidReset(svgWrap);
    else _mermaidZoomBy(svgWrap, 2, e.clientX, e.clientY);
  });

  // Pointer Events：鼠标拖动、单指平移（仅缩放后）、双指捏合。pointer capture
  // 让事件在元素外也能收到；监听挂在元素上，图被移除时随元素一起消失——不再
  // 需要旧的模块级 window 监听（曾因每图一份而泄漏）。
  const pointers = new Map();
  let pinch = null;
  // 一次按住只记两件事：指针走了多远（travel，屏幕像素的曼哈顿距离），有没有真的
  // 挪动过视图（viewMoved：平移或捏合成功过）。收尾时的「吞不吞尾随 click」「要不要
  // 解释门禁」都由它们按松手那一刻的状态推导——门禁在手势中途翻转（捏合放大、
  // 拖动中重置）也不会留下上一个阶段的残留。
  let travel = 0;
  let viewMoved = false;

  svgWrap.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { svgWrap.setPointerCapture(e.pointerId); } catch (_) { /* synthetic events */ }
    const s = _mermaidState(svgWrap);
    if (pointers.size === 1) {
      travel = 0;
      viewMoved = false;
      s.dragging = _mermaidCanPan(s);
    } else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = { distance: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      s.dragging = true;
    }
    if (s.dragging) {
      svgWrap.style.cursor = _mermaidCursor(s); // 拖动中 → grabbing（光标策略只在这里定义）
      if (e.pointerType === 'mouse') e.preventDefault();
    }
  });

  svgWrap.addEventListener('pointermove', (e) => {
    const last = pointers.get(e.pointerId);
    if (!last) return;
    if (pointers.size === 2 && pinch) {
      const prev = pinch;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const [a, b] = [...pointers.values()];
      const distance = Math.hypot(a.x - b.x, a.y - b.y);
      const x = (a.x + b.x) / 2;
      const y = (a.y + b.y) / 2;
      if (prev.distance > 0 && distance > 0) _mermaidZoomBy(svgWrap, distance / prev.distance, x, y);
      _mermaidPanByScreen(svgWrap, x - prev.x, y - prev.y);
      pinch = { distance, x, y };
      travel = 99; // 捏合视作大幅拖动
      viewMoved = true;
      return;
    }
    const dx = e.clientX - last.x;
    const dy = e.clientY - last.y;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    travel += Math.abs(dx) + Math.abs(dy);
    if (_mermaidPanByScreen(svgWrap, dx, dy)) viewMoved = true;
  });

  const endPointer = (e) => {
    if (!pointers.delete(e.pointerId)) return;
    pinch = null;
    const s = _mermaidState(svgWrap);
    if (pointers.size === 0) {
      s.dragging = false;
      const travelled = travel > _MM_DRAG_SLOP;
      // 拖动或捏合真的挪动过视图时，落在链接上的尾随 click 不算点击（pele 同款）。
      // 门禁档的拖动不吞：指针捕获下这次 click 落在外层容器上，正好替我们关掉上
      // 一条提示，提示不会越拖越多。
      // 只在 pointerup 上布防：被取消的按住（原生链接拖拽、系统手势）没有尾随
      // click，留下标志会把下一次真实点击白白吞掉。
      svgWrap._msuppressClick = e.type === 'pointerup' && travelled && viewMoved;
      // 门禁挡住平移时，鼠标拖动既不移动图也不会落到页面滚动（触摸会：
      // touch-action: pan-y）——不吭声就是「能缩放但拖不动」（2026-11-24 用户
      // 报告）。必须等松手才解释：拖动中途弹出的 toast 会被这次手势自己合成的
      // click 当成「点了外面」立刻关掉；click 与 pointerup 同一任务派发，早于
      // toast 挂 outside-click 监听。被取消的按住（原生链接拖拽）不解释；这次按住
      // 中途挪动过视图的（捏合放大、拖动中重置后再拖）也不解释——按松手那一刻算。
      if (e.type === 'pointerup' && e.pointerType === 'mouse' && travelled && !viewMoved) {
        showToast(_msg('mermaidPanHint', '放大后可拖动：双击或 Ctrl+滚轮'), 'info');
      }
      _mermaidApply(svgWrap);
    }
  };
  svgWrap.addEventListener('pointerup', endPointer);
  svgWrap.addEventListener('pointercancel', endPointer);

  svgWrap.addEventListener('click', (e) => {
    if (!svgWrap._msuppressClick) return;
    svgWrap._msuppressClick = false;
    e.preventDefault();
    e.stopPropagation();
  }, { capture: true });

  // 只设初态样式；几何捕获必须等 wrapper 进入文档后（调用方在插入后跑
  // _mermaidApply），否则 getBoundingClientRect 全 0，屏幕像素平移会算错。
  svgWrap.style.cursor = _mermaidCursor(_mermaidState(svgWrap));
  svgWrap.style.touchAction = 'pan-y';
  _mermaidSyncZoomButtons(svgWrap);
}

// ResizeObserver disposal rides the per-element disposer registry below. ECharts/
// markmap observe their container to re-fit on panel resize, but a ResizeObserver
// holds a strong ref to its target until disconnected — and renderHistory wipes
// and rebuilds the whole message list, orphaning every observer (and the chart
// behind it). A second observer Set used to mirror the same observers
// (2026-11-03 removed): every sweep had to walk both, and the mermaid reflow path
// had hand-copied the registration steps instead of using _observeResize, so one
// of the two registries could miss an observer.
// Per-element disposer registry (2026-09-30 批C): element -> Set of cleanup
// callbacks (ResizeObserver disconnect, echarts instance dispose, Mol* viewer
// dispose). Before this, disposal ONLY happened in renderHistory's global
// sweep — the per-message delete paths (single delete, multiselect,
// regenerate, detail-thread close) dropped subtrees with live instances: a
// deleted ```pdb bubble left a detached WebGL context whose rAF render loop
// kept burning CPU/GPU and occupied one of the browser's ~16 context slots,
// and echarts instances stayed in echarts' own module-level registry forever.
// Callers removing a bubble/card call disposeRenderInstancesIn(el) first;
// renderHistory's global sweep now runs every registered disposer too.
const _renderDisposers = new Map(); // el -> Set<() => void> (entries deleted on dispose; bounded by live diagrams)

function _addDisposer(el, fn) {
  let set = _renderDisposers.get(el);
  if (!set) { set = new Set(); _renderDisposers.set(el, set); }
  set.add(fn);
}

/** Dispose every live render instance (charts, viewers, observers) whose
 * registered element is `scope` itself or lives inside it. Call BEFORE
 * removing a bubble/card from the DOM. */
export function disposeRenderInstancesIn(scope) {
  if (!scope) return;
  for (const [el, set] of [..._renderDisposers]) {
    if (el === scope || (scope.contains && scope.contains(el))) {
      _renderDisposers.delete(el);
      for (const fn of set) { try { fn(); } catch (_) {} }
    }
  }
}

/**
 * The ONE registration path for a ResizeObserver in this module. The observer is
 * torn down by whoever removes its element (disposeRenderInstancesIn) and by
 * renderHistory's global sweep (disposeChartObservers) — both run the same
 * per-element disposer, so a single registry is enough. `onDispose` runs after
 * the disconnect for callers that keep extra bookkeeping (mermaid reflow host/
 * timer).
 */
function _observeResize(target, cb, onDispose) {
  const ro = new ResizeObserver(cb);
  ro.observe(target);
  _addDisposer(target, () => {
    ro.disconnect();
    if (onDispose) { try { onDispose(); } catch (_) {} }
  });
  return ro;
}
/**
 * ResizeObserver callback that runs `fit` only while `el` has a layout box.
 * A heading fold (heading-fold.js) hides a diagram wrapper with `hidden`;
 * the observer then reports a 0×0 box and markmap's fit() writes NaN
 * transforms — one SVG attribute error per <g>, 240 console errors in a
 * single fold/resize/unfold probe (2026-12-20). Nothing to fit while
 * unrendered: the next notification, once the element is visible again,
 * carries a real size.
 */
export function fitWhenLaidOut(el, fit) {
  return () => { if (el.clientWidth || el.clientHeight) fit(); };
}
export function disposeChartObservers() {
  // Run every registered disposer — observers, echarts instances, WebGL viewers.
  // (echarts instances must be disposed explicitly or they stay in echarts'
  // internal registry; a disconnected ResizeObserver releases its target ref.)
  // Then drop the registry: renderHistory replaces the whole DOM right after, so
  // pinned elements must go with it.
  for (const [, set] of _renderDisposers) {
    for (const fn of set) { try { fn(); } catch (_) {} }
  }
  _renderDisposers.clear();
}

// ─── ECharts ────────────────────────────────────────────────────────────────
let echartsModule = null; // lazily loaded on first echarts block

async function getEcharts() {
  if (echartsModule) return echartsModule;
  try {
    const mod = await import('../vendor/echarts.bundle.js');
    echartsModule = mod.default || mod;
  } catch (e) {
    console.warn('browsa: echarts load failed', e);
  }
  return echartsModule;
}

function _echartsToolbar(source, chart, container) {
  const ORIG_H = 380;
  let scale = 1;
  const zoom = (delta) => {
    scale = Math.min(3, Math.max(0.4, scale + delta));
    const newH = Math.round(ORIG_H * scale);
    container.style.height = newH + 'px';
    // Pass explicit height so ECharts doesn't read stale DOM before reflow
    chart.resize({ height: newH });
  };
  return _diagramToolbar([
    { title: _msg('mermaidZoomIn', '放大'),    text: '+',  action: () => zoom(0.2) },
    { title: _msg('mermaidZoomOut', '缩小'),    text: '−',  action: () => zoom(-0.2) },
    { title: _msg('mermaidReset', '重置'),    text: '⊙',  action: () => { scale = 1; container.style.height = ORIG_H + 'px'; chart.resize({ height: ORIG_H }); } },
    { title: _msg('mermaidCopyCode', '复制代码'), html: ICONS.copy, action: _copyCodeAction(source) },
    { title: _msg('mermaidExportPng', '导出PNG'), text: '↓',  action: (btn) => {
        // Bake the CURRENT theme's backdrop (same constants as the smiles
        // export) — the chart canvas is transparent, and a dark-theme chart
        // exported onto white flips readability of nothing but looks broken;
        // a light-theme chart exported onto #16181d likewise.
        const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
        _downloadDataUrl(chart.getDataURL({ type: 'png', pixelRatio: 2, backgroundColor: dark ? '#16181d' : '#ffffff' }), 'chart.png');
        _flashOk(btn, '↓');
      }
    },
  ]);
}

// ECharts text fields (title.text, axis/legend labels, series names, etc.)
// render as plain text, not HTML — unlike Mermaid node labels. CAPABILITY_HINTS
// (background.js) already asks the model not to put raw HTML tags there, but
// that's a soft instruction the model can still ignore, so this is the
// deterministic backstop: recursively strip/convert HTML tags from every
// string in the parsed option before handing it to ECharts. <br/> (in any of
// its written forms) becomes a real newline since that's almost always what
// was actually meant; everything else is just stripped, keeping the inner
// text (e.g. "<b>foo</b>" -> "foo" — ECharts text fields can't render bold
// anyway without its own rich-text syntax, so there's nothing to preserve).
const _ECHARTS_MATH_HINT = /[_^\\]|^[A-Za-z]$/;

// ECharts draws text on canvas — no MathML/KaTeX and no HTML. A model that
// follows MATH_RULE may still put `$...$` into title/axis/legend strings, and
// those dollars would be painted literally. Convert math-ish spans to Unicode
// here; bare currency pairs ("$5 and $10") are left alone by the heuristic.
function _mathSpansToUnicode(text) {
  return String(text).replace(/\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$/g, (m, display, inline) => {
    if (display !== undefined) return mathToUnicode(display);
    if (!_ECHARTS_MATH_HINT.test(inline)) return m;
    return mathToUnicode(inline);
  });
}

export function sanitizeEchartsText(value) {
  if (typeof value === 'string') {
    return _mathSpansToUnicode(value
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/?[a-zA-Z][^>]*>/g, ''));
  }
  if (Array.isArray(value)) return value.map(sanitizeEchartsText);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = sanitizeEchartsText(value[key]);
    return out;
  }
  return value;
}

export async function renderEcharts(el) {
  const blocks = el.querySelectorAll('code.language-echarts');
  if (!blocks.length) return;
  if (!await getEcharts()) return;
  for (const code of [...blocks]) {
    const pre = code.closest('pre') || code;
    const source = code.textContent.trim();
    let wrapper = null; // 提升到 try 外：catch 要在 pre 已脱挂后换 wrapper
    let chart = null;
    try {
      const option = sanitizeEchartsText(JSON.parse(source));
      wrapper = document.createElement('div');
      wrapper.className = 'echarts-diagram';
      const container = document.createElement('div');
      container.style.cssText = 'width:100%;height:100%;'; // 填满可拖拽 wrapper
      wrapper.appendChild(container);
      pre.replaceWith(wrapper);
      markBubbleWide(wrapper);
      // Dark theme: echarts ships a built-in 'dark' theme — without it the
      // default theme's #333/#6E7079 title/axis/legend text renders ~2:1 on
      // the dark wrapper (all five sibling renderers adapt; echarts was the
      // odd one out). Canvas stays transparent so the wrapper's themed
      // --bg-2 shows through, unless the model's option picks its own bg.
      const isDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
      chart = echartsModule.init(container, isDark ? 'dark' : undefined);
      if (option && typeof option === 'object' && !('backgroundColor' in option)) option.backgroundColor = 'transparent';
      // 全局文字默认压在模型 option 之下（2026-10-14 字体一致性）：分两次
      // setOption 合并——模型自带 textStyle（哪怕只写一部分）时仍继承这里的
      // 族/字号默认，只有模型写过的字段被覆盖。
      chart.setOption({ textStyle: { fontFamily: panelFontFamily(), fontSize: bubbleFontSize() } });
      chart.setOption(option);
      wrapper.appendChild(_echartsToolbar(source, chart, container));
      // Re-render when container width changes (e.g. panel resize)
      _observeResize(container, () => chart.resize());
      // The instance must be DISPOSED, not just unwatched: echarts keeps
      // every instance in its own module-level registry keyed by the DOM
      // node, so an undisposed chart on a deleted bubble never GCs (canvas
      // + listeners + the whole option tree stay reachable).
      _addDisposer(wrapper, () => { try { chart.dispose(); } catch (_) {} });
    } catch (e) {
      console.warn('browsa: echarts render failed', e);
      try { chart?.dispose?.(); } catch (_) {}
      // 原始 JSON 必须活过渲染失败（可拷贝、可拿去追问）——此前 echarts 是
      // 六个渲染器里唯一把源码块销毁成一行无样式文本的。
      // 失败可能发生在 pre.replaceWith(wrapper) 之后（合法 JSON 但非法 option，
      // init/setOption 抛错）——那时 pre 已脱挂、对其 replaceWith 是规范定义的
      // 无操作，错误卡会静默丢失且 disposer 未注册。换已入 DOM 的 wrapper，
      // 两种失败时序（JSON.parse 失败 / init·setOption 失败）都成立。
      (wrapper || pre).replaceWith(_diagramErrorCard('ECharts', source, e));
    }
  }
}

// ─── Markmap (mind map) ─────────────────────────────────────────────────────
let markmapLibModule = null;
let markmapViewModule = null;

async function getMarkmapLib() {
  if (markmapLibModule) return markmapLibModule;
  try {
    markmapLibModule = await import('../vendor/markmap-lib.bundle.js');
  } catch (e) {
    console.warn('browsa: markmap-lib load failed', e);
  }
  return markmapLibModule;
}

async function getMarkmapView() {
  if (markmapViewModule) return markmapViewModule;
  try {
    markmapViewModule = await import('../vendor/markmap-view.bundle.js');
    // markmap-view expects this stylesheet to exist globally — it doesn't
    // inline per-instance styles the way mermaid/echarts do, so inject it
    // once on first use (same rationale as mermaid's window.katex assignment
    // in getMermaid() above).
    const style = document.createElement('style');
    style.textContent = markmapViewModule.globalCSS;
    document.head.appendChild(style);
  } catch (e) {
    console.warn('browsa: markmap-view load failed', e);
  }
  return markmapViewModule;
}

// Speculative warm-up, keyed by the fences the stream ACTUALLY contains.
// Warming all six renderers on any fence cost ~13MB of JS (mermaid 3.4MB +
// viz 1.5MB + echarts 1.1MB + markmap 1.8MB) plus RDKit's 7MB wasm compile
// and Mol*'s 5MB script for a reply that might only contain one ```mermaid.
// `langs` is the subset returned by chartVendorLangs(); the heavy wasm
// renderers (smiles/pdb) are deliberately NOT pre-warmed at all — their
// first render happens behind the DONE spinner and they'd otherwise pay a
// wasm compilation for a diagram that may never appear.
export function preloadChartVendors(langs) {
  const want = langs instanceof Set ? langs : new Set(langs || FENCED_RENDERERS);
  if (want.has('mermaid')) getMermaid();
  if (want.has('dot')) getViz();
  if (want.has('echarts')) getEcharts();
  if (want.has('markmap')) { getMarkmapLib(); getMarkmapView(); }
}

// markmap-view is built on d3-zoom, which stashes the live transform on the
// SVG DOM node as `svgNode.__zoom` (the same field the public
// d3.zoomTransform(node) helper reads internally) — reading it directly here
// avoids pulling in a separate d3 dependency just for this one lookup.
// mermaid's zoom (viewBox mutation) is NOT reused for markmap: markmap-view
// already drives its own zoom/pan via a transform on its inner <g>, and
// mutating the <svg> viewBox on top of that would fight the library's own
// zoom state instead of cooperating with it.
function _markmapScale(svgEl) {
  return svgEl.__zoom?.k ?? 1;
}

// mm.rescale(t) treats `t` as a RELATIVE multiplier applied on top of the
// CURRENT transform (confirmed by reading markmap-view's source: it composes
// the existing transform's k with the given t), not an absolute target scale.
// A real bug this fixes: the zoom buttons used to pre-multiply the current
// scale into the argument themselves (`rescale(current * 1.25)`), so the
// current scale got applied a SECOND time inside rescale() — squaring it.
// Since the diagram starts auto-fit below 1x, squaring a sub-1 number makes
// it SMALLER, so both the + and - buttons visibly shrank the diagram. Fix:
// compute the desired absolute target (clamped to a sane range), then derive
// the relative factor rescale() actually needs to land exactly on it.
function _markmapZoomBy(mm, svgEl, factor) {
  const current = _markmapScale(svgEl);
  if (current <= 0) return;
  const target = Math.min(4, Math.max(0.2, current * factor));
  mm.rescale(target / current);
}

function _markmapToolbar(mm, source, svgEl, wrapper) {
  return _diagramToolbar([
    { title: _msg('mermaidZoomIn', '放大'), text: '+', action: () => _markmapZoomBy(mm, svgEl, 1.25) },
    { title: _msg('mermaidZoomOut', '缩小'), text: '−', action: () => _markmapZoomBy(mm, svgEl, 0.8) },
    { title: _msg('mermaidReset', '重置'), text: '⊙', action: () => mm.fit() },
    { title: _msg('mermaidCopyCode', '复制代码'), html: ICONS.copy, action: _copyCodeAction(source) },
    { title: _msg('mermaidExportPng', '导出PNG'), text: '↓', action: _exportAction('↓', () => _exportSvgWrapAsPng(wrapper, 'mindmap.png')) },
  ]);
}

// markmap 节点内容消毒（2026-10-01）：markmap-lib 以 html:true 解析围栏，节点
// HTML 经 markmap-view 的 d3 innerHTML 直入扩展页 DOM——六渲染器里唯一不过
// 消毒的路径（mermaid 有 sanitizeMermaidSvg 对照）。script/iframe/object/
// embed/form 等结构由 DOMPurify 剥除（CSP 挡得住 script 执行，挡不住结构注入
// 的资源加载/表单），URI 属性由 render.js 的全局 uponSanitizeAttribute 钩子
// 一并把关；锚点的 target/rel 由 renderMarkmap 里的 decorateLinks 补。
// 导出以便 jsdom 直接单测（Markmap.create 依赖真实布局，jsdom 测不了整条链）。
export function sanitizeMarkmapNodeHtml(html) {
  return DOMPurify.sanitize(html, {
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'style', 'link', 'meta', 'base'],
  });
}

// markmap-lib renders `$…$` through its bundled KaTeX with the default
// htmlAndMathml output. This extension does NOT ship katex.css (main-chat math
// is native MathML), so the .katex-html branch is an unstyled duplicate and
// the <annotation> LaTeX leaks as visible text once DOMPurify removes its
// wrapper. Keep only the MathML branch — it renders natively and its metrics
// are what markmap then sizes nodes against. Runs BEFORE Markmap.create so the
// layout is measured from the math that actually remains.
export function stripMarkmapKatexHtml(node) {
  if (!node || typeof node !== 'object') return;
  if (typeof node.content === 'string' && node.content.includes('katex')) {
    const holder = document.createElement('div');
    holder.innerHTML = node.content;
    holder.querySelectorAll('.katex-html').forEach((n) => n.remove());
    holder.querySelectorAll('annotation').forEach((n) => n.remove());
    node.content = holder.innerHTML;
  }
  if (Array.isArray(node.children)) node.children.forEach(stripMarkmapKatexHtml);
}

export async function renderMarkmap(el) {
  const blocks = el.querySelectorAll('code.language-markmap');
  if (!blocks.length) return;
  // markmap-lib (1.7MB) and markmap-view (80KB) have no dependency on each
  // other — loading them sequentially wastes markmap-view's entire fetch/
  // parse time behind markmap-lib's much larger one. Load in parallel.
  const [lib, view] = await Promise.all([getMarkmapLib(), getMarkmapView()]);
  for (const code of [...blocks]) {
    const pre = code.closest('pre') || code;
    const source = code.textContent;
    // markmap-view needs a DOM-attached <svg> to measure node text extents
    // during layout, so the wrapper is inserted (replacing the placeholder
    // <pre>) BEFORE calling Markmap.create — unlike renderMermaid/
    // renderEcharts, whose risky work all happens before their own
    // replaceWith. That means a failure past this point must replace the
    // wrapper (now the thing actually in the DOM), not the already-detached
    // `pre`.
    const wrapper = document.createElement('div');
    wrapper.className = 'markmap-diagram';
    // markmap-view ships a full `.markmap-dark .markmap { … }` palette
    // override (node text #333 → light) in its injected globalCSS, but
    // nothing ever activated it — mind maps rendered ~1.7:1 node text on
    // the dark wrapper. Same matchMedia read the other renderers use.
    if (window.matchMedia('(prefers-color-scheme: dark)').matches) wrapper.classList.add('markmap-dark');
    const svgEl = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svgEl.setAttribute('class', 'markmap-svg');
    wrapper.appendChild(svgEl);
    pre.replaceWith(wrapper);
    markBubbleWide(wrapper);
    try {
      if (!lib || !view) throw new Error(_msg('markmapLoadFailed', 'markmap 模块加载失败，请检查控制台'));
      const { root } = new lib.Transformer().transform(source);
      stripMarkmapKatexHtml(root);
      const mm = view.Markmap.create(svgEl, {}, root);
      // 节点内容消毒 + 锚点外链加固（见 sanitizeMarkmapNodeHtml 注释）。
      for (const fo of svgEl.querySelectorAll('foreignObject')) {
        fo.innerHTML = sanitizeMarkmapNodeHtml(fo.innerHTML);
      }
      decorateLinks(wrapper);
      wrapper.appendChild(_markmapToolbar(mm, source, svgEl, wrapper));
      // Re-fit when the container width changes (e.g. side panel resize),
      // same rationale as renderEcharts's ResizeObserver -> chart.resize().
      // Not while the wrapper is hidden by a heading fold: a 0×0 fit is NaN.
      _observeResize(wrapper, fitWhenLaidOut(wrapper, () => mm.fit()));
    } catch (e) {
      console.warn('browsa: markmap render failed', e);
      wrapper.replaceWith(_diagramErrorCard('Markmap', source, e));
    }
  }
}

// ─── Diff syntax highlighting ─────────────────────────────────────────────────
// highlight.js's own `diff` grammar (already in the common bundle, `patch` is
// its alias) — the standard tokenizer for +/-/@@ lines. Before 2026-09-29 this
// was a hand-rolled per-line classifier, exactly the "self-rolled where an
// industry-standard exists" pattern the Mol*/viz-js swaps closed; the grammar
// was sitting unused in the vendor the whole time. Theme CSS carries the
// hljs-addition/deletion/meta colors (diff-scoped green override in
// sidepanel.css keeps the +/- green/red the hand-rolled version showed).
export function highlightDiffBlocks(el) {
  for (const code of el.querySelectorAll('code.language-diff, code.language-patch')) {
    if (code.dataset.diffDone) continue;
    code.dataset.diffDone = '1';
    code.innerHTML = hljs.highlight(code.textContent, { language: 'diff' }).value;
  }
}

// Add a copy button to each think-block <summary> (idempotent).
// root defaults to '#messages' (main chat: only .msg.assistant bubbles get
// copy buttons). Pass an explicit element (e.g. a detail-thread card's AI
// bubble) to scope everything to just that element instead.
export function addThinkCopyButtons(el) {
  for (const details of (el || document.getElementById('messages')).querySelectorAll('.think-block:not([data-copy-added])')) {
    details.dataset.copyAdded = '1';
    const summary = details.querySelector('summary');
    if (!summary) continue;
    const btn = document.createElement('button');
    btn.className = 'think-copy-btn';
    btn.title = _t('copyThinkingTitle', 'Copy thinking');
    btn.setAttribute('aria-label', btn.title);
    btn.innerHTML = ICONS.copy;
    btn.addEventListener('click', async (e) => {
      e.stopPropagation(); // don't toggle the details
      const body = details.querySelector('.think-body');
      try {
        await _copyText(body?.textContent || '');
        _flashOk(btn, { html: ICONS.copy });
      } catch (_) {}
    });
    summary.appendChild(btn);
  }
}

// The fenced-block live renderers, in fan-out order. ONE home: the bubble
// decoration pass iterates this list, and the highlight.js skip list derives
// from it (+ diff/patch, which are highlight-only). Adding a renderer = one
// entry here + its renderXxx export — the three call sites (DONE, history
// upgrade, detail-thread postRender) follow automatically via
// addRichRenderFeatures. (CAPABILITY_HINTS and AGENT_RENDER_HINT mirror this
// list as PROMPT TEXT — they are byte-stable for KV-cache reasons and are
// updated by hand, deliberately.)
export const FENCED_RENDERERS = ['mermaid', 'echarts', 'markmap', 'smiles', 'pdb', 'dot'];
const HLJS_SKIP_LANGS = new Set([...FENCED_RENDERERS, 'diff', 'patch']);
// Languages of the live-rendered fences present in `text` — the trigger AND
// scope for speculatively warming the multi-MB diagram vendor bundles (see
// sidepanel.js's gated preloadChartVendors call sites). Built from
// FENCED_RENDERERS so the sniff and the renderer list can never drift; a
// global regex with lastIndex reset per call collects EVERY fence language,
// not just the first.
const FENCE_LANG_RE = new RegExp('```[ \\t]*(' + FENCED_RENDERERS.join('|') + ')\\b', 'gi');
export function chartVendorLangs(text) {
  const out = new Set();
  if (typeof text !== 'string' || !text.includes('```')) return out;
  FENCE_LANG_RE.lastIndex = 0;
  let m;
  while ((m = FENCE_LANG_RE.exec(text)) !== null) out.add(m[1].toLowerCase());
  return out;
}
export function wantsChartVendors(text) {
  return typeof text === 'string' && text.includes('```') && chartVendorLangs(text).size > 0;
}
// Function declarations hoist, so this initializer can sit above their
// definitions in the file.
const RENDERER_FNS = {
  mermaid: (el) => renderMermaid(el),
  echarts: (el) => renderEcharts(el),
  markmap: (el) => renderMarkmap(el),
  smiles: (el) => renderSmiles(el),
  pdb: (el) => renderPdb(el),
  dot: (el) => renderDot(el),
};

// highlightAuto 的语法子集——声明语言失败与用户气泡裸围栏自动检测共用一份，
// 勿两处各写一份（lockstep）。
const _HLJS_AUTO_SUBSET = ['python','javascript','typescript','java','c','cpp','go','rust','ruby','php','swift','kotlin','sql','bash','shell','json','yaml','xml','html','css'];

// autoDetect：no-lang 围栏也跑 hljs.highlightAuto（相关性 >5 才采纳）。默认关——
// 助手气泡维持原行为（只有声明语言失败才兜底检测）；用户气泡开（用户经常懒得
// 写语言标签，见 appendUser 的调用）。
export function addCodeCopyButtons(root, { autoDetect = false, highlight = true } = {}) {
  const scoped = root != null;
  const messagesEl = document.getElementById('messages');
  // `highlight:false` is for the synchronous first-paint pass of renderHistory:
  // that content is replaced by the async full-render upgrade moments later,
  // so running highlight.js over every block twice only burns main-thread
  // time. The copy buttons themselves MUST still be wired there (they are
  // the whole point of the fast pass).
  if (highlight) highlightDiffBlocks(scoped ? root : messagesEl);
  addThinkCopyButtons(scoped ? root : messagesEl);
  const pres = scoped ? root.querySelectorAll('pre') : messagesEl.querySelectorAll('.msg.assistant pre');
  for (const pre of pres) {
    // Add language label (from code[class*="language-xxx"])
    // 裸 code（无 language- 类）也要解析出来——no-lang 围栏要进 autoDetect 分支、
    // extractCodeText 直读 textContent；此前裸 code 下 code=null，整个高亮块被
    // 无声跳过（也是旧 catch 兜底死了多年没人发现的原因）。
    const code = pre.querySelector('code[class*="language-"]') || pre.querySelector('code');
    if (code && !pre.hasAttribute('data-lang')) {
      const cls = code.className.match(/language-(\w+)/);
      if (cls) pre.setAttribute('data-lang', cls[1]);
    }

    // Apply syntax highlighting via highlight.js (skip mermaid + diff — handled separately;
    // skip our own renderer languages — no hljs grammar exists for them and the attempt
    // logs a console warning per block)
    if (code && !code.dataset.highlighted && highlight) {
      const lang = code.className.match(/language-(\w+)/)?.[1];
      if (lang && !HLJS_SKIP_LANGS.has(lang)) {
        try {
          const result = hljs.highlight(code.textContent, { language: lang, ignoreIllegals: true });
          code.innerHTML = result.value;
          code.dataset.highlighted = '1';
        } catch (_) {
          // Language not supported — try auto-detect for unknown blocks.
          // highlightAuto 的第二参是语言数组本体（位置参数），不是选项对象——
          // 旧代码传 {subset:[...]} 一直在内部抛 m.filter is not a function
          // 且被静默吞掉，这个兜底实际从未生效过（2026-09-26 修）。
          if (lang === 'text' || lang === 'plain' || lang === 'plaintext') {
            // skip
          } else {
            try {
              const result = hljs.highlightAuto(code.textContent, _HLJS_AUTO_SUBSET);
              if (result.relevance > 5) { code.innerHTML = result.value; code.dataset.highlighted = '1'; }
            } catch (_2) {}
          }
        }
      } else if (!lang && autoDetect) {
        // 用户气泡裸围栏（没写语言标签）——自动检测，检不出就保持纯等宽
        try {
          const result = hljs.highlightAuto(code.textContent, _HLJS_AUTO_SUBSET);
          if (result.relevance > 5) { code.innerHTML = result.value; code.dataset.highlighted = '1'; }
        } catch (_3) {}
      }
    }

    if (pre.querySelector('.code-copy-btn')) continue;
    const btn = document.createElement('button');
    btn.className = 'code-copy-btn';
    btn.textContent = _msg('copy', 'Copy');
    btn.addEventListener('click', async () => {
      const text = extractCodeText(pre, code);
      try {
        await _copyText(text);
        btn.textContent = '✓';
        showToast(_msg('copied', 'Copied'), 'success');
        setTimeout(() => { btn.textContent = _msg('copy', 'Copy'); }, 2000);
      } catch (_) {}
    });
    pre.style.position = 'relative';
    pre.appendChild(btn);
  }
}

// Text a code-copy button should put on the clipboard. The button itself is
// appended INTO the <pre>, so the plain-text fallback must not read
// pre.textContent verbatim — that carries the button's own 「复制/Copy」 label
// into the clipboard (real user report: un-tagged fenced blocks — the ones
// with no `code[class*="language-"]` child — copied as `…code…复制`).
export function extractCodeText(pre, code) {
  if (code?.textContent != null) return code.textContent;
  const clone = pre.cloneNode(true);
  clone.querySelectorAll('.code-copy-btn').forEach((n) => n.remove());
  return clone.textContent || '';
}

// ─── User-bubble code rendering ─────────────────────────────────────────────
// 用户消息默认逐字纯文本（appendUser 的 textContent 快路径）。这里只加一层受限
// 渲染：识别 ``` 围栏（行首开栏；未闭合 → 代码到末尾，与流式渲染对部分围栏的
// 语义一致）与行内 `code`，其余文字保持 verbatim 文本节点。刻意不做全量
// Markdown——用户输入里的 # 注释、URL 下划线、* 等常无 Markdown 意图，全量渲染
// 会篡改原意；诉求只是「代码有代码的样子」。安全即构造：非代码段全走
// createTextNode（连转义都不需要），唯一的 innerHTML 来自 addCodeCopyButtons
// 的 hljs 输出（与助手气泡同一信任路径）。调用方（appendUser）随后跑
// addCodeCopyButtons(el, {autoDetect:true}) 补高亮+复制按钮（用户经常不写语言
// 标签，裸围栏也要能高亮）。
function _appendUserInline(container, chunk) {
  const parts = chunk.split(/`([^`\n]+)`/); // 奇数位 = 行内代码；落单的 ` 不切分
  for (let k = 0; k < parts.length; k++) {
    if (k % 2) {
      const c = document.createElement('code');
      c.textContent = parts[k];
      container.appendChild(c);
    } else if (parts[k]) {
      container.appendChild(document.createTextNode(parts[k]));
    }
  }
}

function _buildUserPre(lang, codeText) {
  const pre = document.createElement('pre');
  pre.className = 'user-code';
  const code = document.createElement('code');
  if (lang) code.className = `language-${lang}`;
  code.textContent = codeText;
  pre.appendChild(code);
  return pre;
}

export function renderUserContent(container, text) {
  const lines = String(text).split('\n');
  let buf = null;
  const flushPlain = () => {
    if (buf) { _appendUserInline(container, buf.join('\n')); buf = null; }
  };
  let fence = null; // { lang, lines: [] }
  for (const line of lines) {
    if (fence) {
      if (/^```\s*$/.test(line)) {
        container.appendChild(_buildUserPre(fence.lang, fence.lines.join('\n')));
        fence = null;
      } else {
        fence.lines.push(line);
      }
      continue;
    }
    const m = /^```([^`\n]*)\s*$/.exec(line);
    if (m) {
      flushPlain();
      fence = { lang: m[1].trim(), lines: [] };
      continue;
    }
    (buf ??= []).push(line);
  }
  if (fence) container.appendChild(_buildUserPre(fence.lang, fence.lines.join('\n')));
  else flushPlain();
}

// A live-render block is percentage-sized with no intrinsic width, so a reply
// that is ONLY a fence (no lead-in text) would collapse the fit-content bubble
// to the block's min-width and the viewer renders into a sliver (field report:
// bare ```pdb → 185px Mol* column). The bubble needs a definite width.
//
// 2026-10-17: this used to be six `.msg.assistant:has(.xxx-block)` CSS rules.
// Every streamed frame inserts/replaces children in an assistant bubble, so
// `:has()` forced the browser to re-match those rules on the ANCESTOR for each
// mutation. The renderer now stamps the bubble itself once, when it swaps the
// fence for its wrapper — same visual result, no ancestor invalidation.
export function markBubbleWide(blockEl) {
  const bubble = blockEl?.closest?.('.msg.assistant');
  if (bubble) bubble.classList.add('has-live-diagram');
}

// The per-bubble "rich content" decoration pass — the shared tail of all
// three render completion sites (main-chat DONE, history IntersectionObserver
// upgrade, detail-thread postRender): code copy buttons, the six fenced
// renderer fan-outs, math copy buttons. One home so a new renderer (or copy
// surface) can never be added to one site and forgotten in another.
export function addRichRenderFeatures(el) {
  addCodeCopyButtons(el);
  for (const renderer of FENCED_RENDERERS) RENDERER_FNS[renderer](el);
  addMathCopyButtons(el);
}

// 「收尾一个气泡」的唯一实现（C3）：此前四条完成路径（renderStream isDone、
// 主聊天 DONE 分支、renderHistory runUpgrade、detail-thread stopTurn）各持一张
// 步骤表，stopTurn 已漂移缺 linkifyTimestamps（■ 中止回复的 [mm:ss] 不可点）。
// 每步幂等（data-* 标记守卫）：多调无害、少调可见。站点差异（figs 引用还原/
// provider 铭牌/操作条）留在站点自己手里。
export function finishBubble(el) {
  decorateLinks(el);
  linkifyTimestamps(el);
  addThinkCopyButtons(el);
  addRichRenderFeatures(el);
  // 拖拽缩放过的图按 src 指纹把宽度重放回来：每次 innerHTML 重建都会换新的
  // <img>，尺寸是数据（存在 size map 里）不是 DOM 状态。幂等。
  applyStoredImageSizes(el);
  // 标题折叠（点标题收起/展开其下内容）必须排最后：围栏渲染器换完块之后
  // 气泡的子元素表才是终稿，标题下「有没有可收起的内容」按终稿判定。
  applyHeadingFolds(el);
  // 目录入口看的是同一份终稿标题表。
  applyReplyToc(el);
}

// ─── CJK + emphasis-delimiter spacing fix ──────────────────────────────────
// Two distinct model quirks break CommonMark's emphasis flanking rule for
// **bold** spans, both fixed in one pass over matched **...** pairs (not
// independent regexes each scanning for a local pattern — see below for why
// that combination actively fought itself):
//
// 1. CJK-adjacent punctuation: a ** delimiter can't open/close when it
//    directly touches a CJK character on one side AND punctuation (e.g. a
//    quote mark) on the other, with no space — marked.js then renders it as
//    literal asterisks instead of <strong>. Verified directly against this
//    project's marked bundle: 用一个**"x"**因子 fails to bold, 用一个 **"x"**
//    因子 (space added) and 用一个**x**因子 (no punctuation inside) both work.
// 2. Internal padding: models sometimes pad spans with whitespace just
//    inside the delimiters (e.g. "** text **" or "**text **"), presumably
//    overcorrecting for quirk #1. A delimiter run must NOT be followed
//    (opening) / preceded (closing) by whitespace to flank — so "** text **"
//    also renders as literal asterisks.
//
// CAPABILITY_HINTS in background.js already asks the model to avoid both,
// but models don't always comply — this is a deterministic backstop.
//
// An earlier version fixed these independently: a trim pass for #2, then
// two local-window regexes for #1 (CJK char + ** + punctuation-lookahead,
// fired unconditionally wherever that 3-character pattern appeared). That
// regex can't tell whether the ** it's looking at is an *opening* or a
// *closing* delimiter of some other bold span — so for ordinary
// "**bold内容**：" (a valid closing ** immediately preceded by CJK content
// and followed by punctuation, needing no fix), it fired anyway and
// inserted a space between the CJK content and the closing **, which
// *reintroduced* a broken whitespace-preceded closing delimiter — undoing
// the trim pass for the single most common shape of this bug. Matching
// **...** as pairs first and checking only the true boundary chars (before
// the opening delimiter / after the closing one, vs. the first/last char of
// the trimmed inner content) avoids that ambiguity entirely.
const PUNCT_RE = /[\p{P}\p{S}]/u;
const BOLD_SPAN_RE = /\*\*([^\n*]*?)\*\*/g;
// Marked's emphasis flanking rules treat ANY letter/digit (CJK 汉字 ⊂ \p{L}, but
// also ASCII words like "MRR") before a punctuation-opening `**` the same way —
// and its punctuation class includes \p{S} symbols ($, ×, +, %, |…) that plain
// \p{P} misses. Both classes must mirror that, or `从**$8K**` / `**2.5×**涨到`
// stay literal asterisks (2026-09-30 field report, found via a 810-case fuzz).
const LETTERLIKE_RE = /[\p{L}\p{N}]/u;
export function fixBoldSpans(text) {
  let result = '';
  let last = 0;
  let m;
  BOLD_SPAN_RE.lastIndex = 0;
  while ((m = BOLD_SPAN_RE.exec(text))) {
    const start = m.index, end = start + m[0].length;
    const inner = m[1].replace(/^[ \t]+/, '').replace(/[ \t]+$/, '');
    if (!inner) { result += text.slice(last, end); last = end; continue; }
    const before = text[start - 1] || '';
    const after = text[end] || '';
    const openPad = (LETTERLIKE_RE.test(before) && PUNCT_RE.test(inner[0])) ? ' ' : '';
    const closePad = (LETTERLIKE_RE.test(after) && PUNCT_RE.test(inner[inner.length - 1])) ? ' ' : '';
    result += text.slice(last, start) + openPad + '**' + inner + '**' + closePad;
    last = end;
  }
  return result + text.slice(last);
}

export function fixCjkEmphasisSpacing(text) {
  if (!text) return text;
  // Split on fenced code blocks and inline code spans first so real code
  // (e.g. Python's x**2) is never touched — only the prose segments in
  // between (even indices) get the fix applied.
  return text.split(/(```[\s\S]*?```|`[^`\n]*`)/).map((part, i) => {
    if (i % 2 === 1) return part;
    return fixBoldSpans(part);
  }).join('');
}

// Markdown -> sanitized HTML pipeline with proper LaTeX rendering.
//
// Order of operations matters:
//   1. Extract $...$ and $$...$$ BEFORE marked so markdown syntax (_, *, etc.)
//      inside formulas doesn't get mangled.
//   2. Parse the placeholder-substituted markdown with marked.
//   3. Sanitize with DOMPurify (placeholders are plain text — safe, survive).
//   4. Replace placeholders with KaTeX MathML output AFTER sanitization so
//      DOMPurify never sees (or strips) MathML attributes.
//
// Chrome 114+ supports MathML Core natively, so output:'mathml' works with
// zero extra CSS or font files.

// 数学提取的代码围栏护栏（2026-10-01）：```/~~~ 围栏与行内 `code` 里的 $…$/$$
// 是逐字数据不是公式——LaTeX 教程恰恰把原始 LaTeX 放进围栏防渲染，shell/awk
// 文档的 `echo $$` 还会跨围栏配对成一个大"公式"。与 fixCjkEmphasisSpacing 同款
// split，只在正文段（偶数位）跑两条提取；mathParts 由调用方持有以便渲染回填，
// 两套正则与护栏语义（\\、\$ 先吃 / 行内 $ 的 Pandoc 紧凑规则）自 renderSafe
// 原样迁入，逐字节未变。
const _MATH_CODE_SPLIT_RE = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`)/;
function _extractMathOutsideCode(text, mathParts) {
  return text.split(_MATH_CODE_SPLIT_RE).map((part, seg) => {
    if (seg % 2 === 1) return part; // fenced/inline code — verbatim data, never touched
    return part
      // Block math: $$...$$ or \[...\]. The two leading alternatives consume
      // the markdown escapes \\ and \$ verbatim FIRST — a price like \$8K in a
      // table must reach marked as \$ (→ literal $), never lose its $ to the
      // math scanner (2026-09-30 field report: \$8K | \$20K in one table row
      // paired into the invalid formula "8K | \" → red katex-error echo).
      .replace(/\\\\|\\\$|\$\$([\s\S]*?)\$\$|\\\[([\s\S]*?)\\\]/g, (m, a, b, offset, str) => {
        if (a === undefined && b === undefined) return m; // \\ or \$ — markdown escape, left for marked
        const k = mathParts.push({ displayMode: true,  formula: (a ?? b).trim() }) - 1;
        // Display math inside a table cell must stay INLINE: the current
        // prompt explicitly tells models to put $$...$$ in table cells, but
        // the surrounding blank lines ended the Markdown table at that point
        // (the rest of the row rendered as prose). Count pipes OUTSIDE the
        // formula: \left|x\right| and array column specs contain pipes of
        // their own and must not be mistaken for a table row.
        const lineStart = str.lastIndexOf('\n', offset - 1) + 1;
        const lineEnd = str.indexOf('\n', offset + m.length);
        const before = str.slice(lineStart, offset);
        const after = str.slice(offset + m.length, lineEnd < 0 ? str.length : lineEnd);
        const outsidePipes = (before.match(/\|/g) || []).length + (after.match(/\|/g) || []).length;
        if (outsidePipes >= 2) return `BROWSAMATH${k}END`;
        return `\n\nBROWSAMATH${k}END\n\n`;
      })
      // Inline math: $...$ or \(...\) — same \\ / \$ escape guard as block math
      // (leftmost-match wins, so a \\ INSIDE $...$ still rides within the formula),
      // plus Pandoc's inline-$ delimiter rules (battle-tested against prose full
      // of dollar amounts): tight opening/closing (no space right after the
      // opener / right before the closer) and the closer must not be followed
      // by a digit. Field report 2026-09-30: 从**$8K**、**$20K** paired the two
      // bare $ into the "formula" 8K**、** — KaTeX rendered the *s as ∗ (U+2217)
      // and the bubble showed the ∗∗、∗∗ wreckage. A rejected candidate returns
      // m verbatim — marked keeps seeing plain text.
      .replace(/\\\\|\\\$|\$([^$\n]+?)\$|\\\(([^)]+?)\\\)/g, (m, a, b, offset, str) => {
        if (a === undefined && b === undefined) return m; // \\ or \$ — markdown escape, left for marked
        if (a !== undefined && (/^\s|\s$/.test(a) || /\d/.test(str[offset + m.length] || ''))) return m;
        const k = mathParts.push({ displayMode: false, formula: (a ?? b).trim() }) - 1;
        return `BROWSAMATH${k}END`;
      });
  }).join('');
}

// Lightweight markdown render used during streaming (skips KaTeX + think blocks).
export function renderStreamingSafe(text) {
  try {
    return DOMPurify.sanitize(marked.parse(fixCjkEmphasisSpacing(text || '')), {
      ADD_ATTR: ['target', 'rel']
    });
  } catch (_) {
    return DOMPurify.sanitize(text || '');
  }
}

export async function renderSafe(markdown) {
  try {
    const mathParts = []; // { displayMode: bool, formula: string }
    const thinkBlocks = []; // extracted <think>…</think> content

    let md = fixCjkEmphasisSpacing(markdown || '')
      // Extract <think>/<thinking> blocks before marked (handles Claude + DeepSeek).
      // Whitespace-only think blocks (a reasoning model's empty think around a
      // trivial reply) are dropped outright — an empty collapsible that just
      // says "thinking" reads as a bug to the user.
      .replace(/<(?:think|thinking|antml:thinking)[^>]*>([\s\S]*?)<\/(?:think|thinking|antml:thinking)>/gi, (_, content) => {
        const trimmed = content.trim();
        if (!trimmed) return '\n\n';
        // Reasoning traces carry formulas too (MATH_RULE applies to the whole
        // reply). They used to go through marked without the math scanner, so
        // `$d_k$` stayed literal inside the folded think block. Extract into the
        // SAME mathParts batch as the visible body — one worker round trip.
        const i = thinkBlocks.push(_extractMathOutsideCode(trimmed, mathParts)) - 1;
        return `\n\n<div data-think="${i}"></div>\n\n`;
      });
    // 数学提取走 _extractMathOutsideCode：```/~~~ 围栏与行内 code 让出、只跑
    // 正文段（此前围栏里的 $…$ 与跨围栏配对的 echo $$ 会被吞成公式占位符，
    // 流式正常、DONE/历史渲染一过就损坏）。两条正则与护栏语义原样迁入 helper。
    md = _extractMathOutsideCode(md, mathParts);

    let html = marked.parse(md);

    html = DOMPurify.sanitize(html, {
      ADD_ATTR: ['target', 'rel', 'data-think']
    });

    // Restore rendered math after sanitization — KaTeX output is trusted.
    // Rendering happens off the main thread for message-sized batches of
    // formulas (see katex-worker-client.js); small batches stay synchronous
    // with zero added latency. Results are resolved BEFORE the replace pass
    // below, since a regex replace callback can't itself be async.
    const mathResults = mathParts.length > 0 ? await renderMathBatch(mathParts) : [];
    const restoreMath = (s) => mathParts.length === 0 ? s : s.replace(/BROWSAMATH(\d+)END/g, (_, idx) => {
      const part = mathParts[+idx];
      // A reply echoing the literal placeholder string (model quoting our
      // own output) would destructure undefined and throw — the outer
      // catch downgrades the ENTIRE message to escaped plain text.
      if (!part) return '';
      const { displayMode, formula } = part;
      const result = mathResults[+idx];
      if (result?.ok) return result.html;
      return displayMode
        ? `<div class="math-block">${escM(formula)}</div>`
        : `<code>${escM(formula)}</code>`;
    });
    html = restoreMath(html);

    // Restore think blocks as collapsible <details> elements (after sanitization
    // so DOMPurify never sees the raw inner content). The summary is a done-state
    // noun ("思考过程"/"Thought process") — the stream is over by the time this
    // renders, and a permanent "Thinking…" progress label on finished messages
    // reads as something still in flight.
    if (thinkBlocks.length > 0) {
      const openAttr = thoughtAutoCollapse ? '' : ' open';
      html = html.replace(/<div data-think="(\d+)"><\/div>/g, (_, idx) => {
        const content = thinkBlocks[+idx];
        // Literal <div data-think="7"> in the reply (survives DOMPurify via
        // ALLOW_DATA_ATTR) must not crash the whole render.
        if (content == null) return '';
        const inner = restoreMath(DOMPurify.sanitize(marked.parse(fixCjkEmphasisSpacing(content))));
        return `<details class="think-block"${openAttr}><summary>${_msg('thinkDoneTitle', 'Thought process')}</summary><div class="think-body">${inner}</div></details>`;
      });
    }

    return html;
  } catch (e) {
    return renderFallbackText(markdown);
  }
}

/**
 * Last-resort render: the reply as escaped plain text, sanitized. Extracted so the
 * XSS-relevant escaping has a test that calls it directly — the old test could
 * only assert `html.length > 0` because from the outside there is no honest way
 * to force marked/KaTeX to throw, and a "must be non-empty" assertion passes for
 * ANY return value, including unescaped markup.
 */
export function renderFallbackText(markdown) {
  return DOMPurify.sanitize(
    (markdown || '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;',
      '"': '&quot;', "'": '&#39;'
    }[c]))
  );
}

// 追问卡引用块的公式补渲染（2026-09-26 用户报告：选中的公式在追问卡引用里
// 显示为 LaTeX 源码/纯文本）。引用文本由 math-copy 的 selectionTextWithMath
// 生成——公式已是 $…$ / $$…$$（与原始 markdown 同形），这里只把成对的公式段
// 换成 KaTeX，其余文字保持逐字文本节点。刻意不走 renderSafe（那是全量
// Markdown，会把引用里的普通文本——标题井号、下划线、星号——再解释一遍，
// 篡改选区原意）；delimiters 只认我们自己的提取产物，代码/价格里的落单 $ 不受
// 影响（成对字面 $ 的假阳性理论存在，属可接受小代价）。
export async function renderMathInPlainText(el) {
  if (!el) return;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null);
  const targets = [];
  let n;
  while ((n = walker.nextNode())) {
    if (n.nodeValue && n.nodeValue.includes('$')) targets.push(n);
  }
  const parts = []; // { displayMode, formula } — 传给 renderMathBatch（内部自带归一化）
  const plan = [];  // per node: { node, segments: [{type:'text',text} | {type:'math',idx}] }
  for (const node of targets) {
    const text = node.nodeValue;
    const re = /\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$/g;
    const segments = [];
    let last = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > last) segments.push({ type: 'text', text: text.slice(last, m.index) });
      const displayMode = m[1] !== undefined;
      const formula = (displayMode ? m[1] : m[2]).trim();
      segments.push({ type: 'math', idx: parts.push({ displayMode, formula }) - 1 });
      last = m.index + m[0].length;
    }
    if (!segments.length) continue;
    if (last < text.length) segments.push({ type: 'text', text: text.slice(last) });
    plan.push({ node, segments });
  }
  if (!plan.length) return;
  const results = await renderMathBatch(parts);
  for (const { node, segments } of plan) {
    if (!node.parentNode) continue; // 引用块被流式重渲染整体换掉时静默让位
    const frag = document.createDocumentFragment();
    for (const seg of segments) {
      if (seg.type === 'text') {
        frag.appendChild(document.createTextNode(seg.text));
      } else {
        const part = parts[seg.idx];
        const result = results?.[seg.idx];
        const holder = document.createElement(part.displayMode ? 'div' : 'span');
        holder.className = part.displayMode ? 'math-block' : 'qtex-inline';
        // KaTeX 输出受信（与 renderSafe 同一信任路径）；失败回落源码形态
        holder.innerHTML = result?.ok
          ? result.html
          : part.displayMode ? escM(part.formula) : `<code>${escM(part.formula)}</code>`;
        frag.appendChild(holder);
      }
    }
    node.parentNode.replaceChild(frag, node);
  }
}

// After every innerHTML update, ensure external links open in new tab with
// rel="noopener noreferrer". Cheap (runs on the bubble subtree only).
// ─── 图内链接/图片协议白名单（2026-10-19，pele 的 host policy）────────────
// 只作用于图表 SVG（mermaid/dot 等），不改变正文 Markdown 的既有复制/导航
// 语义。securityLevel:'loose' 让模型能在标签里写 <a>/<img>；sanitizeMermaidSvg
// 是第一道，这里是最后一道：非 http(s)/mailto/tel 的链接、非 http(s) 的图片
// 一律剥掉地址（保留元素文本），协议相对/相对地址也剥（扩展页上无意义且
// 可能解析成 chrome-extension: 导航）。通过者统一 target/rel。
export function enforceSafeDiagramLinks(root) {
  if (!root?.querySelectorAll) return;
  for (const a of root.querySelectorAll('a[href], a[xlink\\:href]')) {
    const attr = a.hasAttribute('href') ? 'href' : 'xlink:href';
    if (!_allowedDiagramUrl(a.getAttribute(attr), MERMAID_LINK_SCHEMES)) {
      a.removeAttribute('href');
      a.removeAttribute('xlink:href');
      a.removeAttribute('target');
      continue;
    }
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
  }
  for (const img of root.querySelectorAll('img[src], image[href], image[xlink\\:href]')) {
    const attr = img.hasAttribute('src') ? 'src' : (img.hasAttribute('href') ? 'href' : 'xlink:href');
    if (!_allowedDiagramUrl(img.getAttribute(attr), MERMAID_IMAGE_SCHEMES)) img.removeAttribute(attr);
  }
}

function _allowedDiagramUrl(raw, schemes) {
  const value = String(raw ?? '').trim();
  // 显式 scheme 必须是白名单；相对地址与 //host 一律拒绝（pele 同策略）。
  if (!/^[a-z][a-z0-9+.-]*:/i.test(value)) return false;
  try {
    return schemes.has(new URL(value).protocol);
  } catch (_) {
    return false;
  }
}

export function decorateLinks(el) {
  for (const a of el.querySelectorAll('a[href]')) {
    if (a.host && a.host !== location.host) {
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    }
  }
}

// Wrap [mm:ss] / [h:mm:ss] timestamps (and BiliNote-style *Content-[mm:ss]
// markers, in case the model emits them) in clickable spans so video-note
// replies can seek the video in place. Operates on TEXT nodes only via a
// TreeWalker, so it never disturbs the surrounding HTML; skips text inside
// <script>/<style>/<a> and <pre>/<code> — inside a fence or inline code the
// brackets are verbatim data, not a seek affordance (real user report
// 2026-09-26: Python-slice [0:23]/[26:49] rows in a code-block ASCII diagram
// rendered as clickable stamps). The whole pass is gated on the bubble's
// stamped videoSrc — a pill with no seek target is a lie that error-toasts
// on click. Spans (not <a>) are used on purpose so decorateLinks
// can't mis-tag them as external links. The actual seek happens
// via a delegated click handler in sidepanel.js reading data-s + the bubble's
// data-video-src.
// 兼容 [mm:ss] 单点与 [mm:ss, mm:ss] / [mm:ss-mm:ss] 区间（模型会输出逗号区间——真实案例
// 2026-08-24）；区间点击跳转取起始时刻（m[1..3]），分隔符类 [-,\s] 与 ASR 归一化保持一致。
// 序列切片防线一（lookbehind）：`[` 紧跟在标识符字符后面（name[0:23]、arr[0:2][0:23]）是
// 切片不是时间戳——正文里的切片总是贴着名字，真实时间戳几乎总是行首/空格/标点之后。
// 防线二（秒位收紧 [0-5]\d）：真实时间戳秒位 ≤59，秒位>59（[0:80]、[26:99]）必是切片，
// 零误杀；分钟位不能收（[105:30] 是合法总分钟数）。这套 lookbehind/秒位与 chat-handler
// 的 _TS_PRESENT_RE（补时间戳改写门）lockstep，改一处必改另一处。
// 独立悬浮的 [0:23] 在正文里单看形状真有歧义——由第三道剪枝裁决：见函数体内的
// videoSrc 门控（无视频上下文时时间戳解释无法兑现成跳转，一律不链）。
const _TS_TEST_RE = /(?<![A-Za-z0-9_$\]\)])(?:\*Content-)?\[(?:(\d+):)?(\d{1,3}):([0-5]\d)(?:(?:\s*[-,]\s*|\s+)(?:(?:\d+):)?\d{1,3}:[0-5]\d)*\]/;
const _TS_RE = /(?<![A-Za-z0-9_$\]\)])(?:\*Content-)?\[(?:(\d+):)?(\d{1,3}):([0-5]\d)(?:(?:\s*[-,]\s*|\s+)(?:(?:\d+):)?\d{1,3}:[0-5]\d)*\]/g;
export function linkifyTimestamps(el) {
  if (!el) return;
  // 误报剪枝三（videoSrc 门控）：胶囊的唯一动作是 seek，落点全靠 .msg 上的
  // data-video-src 盖章——无盖章的气泡（非视频讨论里的独立 [26:49]、追问卡引用
  // 的选区文本）里胶囊只是样式说谎，点击还会弹「视频源已失效」toast。无盖章一律
  // 不链。前提：videoSrc 盖章先于本函数执行（renderHistory 先戳后升；主聊天 DONE
  // 分支在 await r(finalText) 前落戳——顺序勿倒，倒置=视频笔记的时间戳静默失效）。
  const msgEl = el.closest?.('.msg');
  if (!msgEl || !msgEl.dataset.videoSrc) return;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const v = node.nodeValue;
      if (!v || !v.includes('[')) return NodeFilter.FILTER_REJECT;
      let p = node.parentNode;
      while (p && p !== el) {
        const nn = p.nodeName;
        if (nn === 'SCRIPT' || nn === 'STYLE' || nn === 'A' || nn === 'PRE' || nn === 'CODE') return NodeFilter.FILTER_REJECT;
        if (p.classList?.contains('browsa-ts')) return NodeFilter.FILTER_REJECT; // 已是胶囊 → 幂等
        p = p.parentNode;
      }
      return _TS_TEST_RE.test(v) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  const targets = [];
  let n;
  while ((n = walker.nextNode())) targets.push(n);
  for (const node of targets) {
    const text = node.nodeValue;
    _TS_RE.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let last = 0;
    let m;
    let any = false;
    while ((m = _TS_RE.exec(text))) {
      any = true;
      if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
      const seconds = (m[1] ? parseInt(m[1], 10) : 0) * 3600 + parseInt(m[2], 10) * 60 + parseInt(m[3], 10);
      const span = document.createElement('span');
      span.className = 'browsa-ts';
      span.dataset.s = String(seconds);
      span.setAttribute('role', 'button');
      span.setAttribute('tabindex', '0');
      span.title = tSub('tsJumpTo', '跳转到 $1', m[0].replace(/^\*Content-/, ''));
      span.textContent = m[0].replace(/^\*Content-/, ''); // strip BiliNote prefix in display
      frag.appendChild(span);
      last = m.index + m[0].length;
    }
    if (!any) continue;
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    node.parentNode.replaceChild(frag, node);
  }
}

// Matches <think> / <thinking> opening and closing tags (Claude, DeepSeek, etc.)
const _THINK_OPEN_RE  = /<(think|antml:thinking)(\s[^>]*)?>|<thinking>/i;
const _THINK_CLOSE_RE = /<\/(think|antml:thinking)>|<\/thinking>/i;

/**
 * 从原始 markdown 剥掉 <think>/<thinking>/<antml:thinking> 段，只留正文（纯函数，
 * Node 可直接测试；首尾空白随剥除一并收掉——think 常在开头/结尾，留下空行会进
 * 剪贴板）。消息 copy 按钮用——thinking 已有专属的「Copy thinking」小按钮
 * （addThinkCopyButtons），整条消息的复制不应把思考内容夹带进去。标签词表与
 * renderSafe 的提取正则（<think|thinking|antml:thinking>）保持一致；未闭合的尾部
 * think（流式中断时 getRaw() 可能停在 think 内部）连同其后的内容一并丢弃。
 */
export function stripThinkSegments(markdown) {
  let rest = String(markdown || '');
  let out = '';
  for (;;) {
    const open = /<(?:think|thinking|antml:thinking)[^>]*>/i.exec(rest);
    if (!open) { out += rest; break; }
    out += rest.slice(0, open.index);
    rest = rest.slice(open.index + open[0].length);
    const close = /<\/(?:think|thinking|antml:thinking)>/i.exec(rest);
    if (!close) break; // 未闭合 → 剩余全是 think，丢弃
    rest = rest.slice(close.index + close[0].length);
  }
  return out.trim();
}

/**
 * 消息「复制」的兜底（sidepanel.js addMsgActions：getRaw() 为空时）——气泡的
 * 渲染文字，去掉面板自己的附件（哪些算附件、哪些算正文，只有 panel-chrome.js
 * 的 COPY_STRIP 一处说了算）。主路径的原始 markdown 里本来就没有这些，兜底必须
 * 逼近同一产物：否则 code 块复制按钮的「复制」、时间戳、token 芯片、工具折叠条、
 * provider 铭牌、目录入口、图表面板按钮（复制代码/导出SVG…）、气泡里展开着的
 * 追问卡（它是对话，不是这条回复）都会混进剪贴板（同 code-copy-btn 标签泄漏，
 * 用户报告）。模型自产的 <details><summary>、出错回复的正文原样保留。
 *
 * 克隆件是游离的、没有排版，innerText 会退化成 textContent——列表项、表格
 * 单元格粘成一行（真实扩展实测：一份 6 节的回复 24 个换行只剩 13 个），所以
 * 经 math-copy 的离屏容器读（serializeNode）。
 *
 * 导出给测试：复制按钮的 getRaw 是最终 markdown 的闭包，外部没法把它置空，
 * 兜底只能直接调用（2026-12-20 之前的测试「删 dataset.raw 再点复制」其实
 * 一直走的是主路径——把兜底函数体换成哨兵它照样绿）。
 */
export function bubbleCopyText(el) {
  const clone = el.cloneNode(true);
  clone.querySelectorAll(COPY_STRIP).forEach((n) => n.remove());
  return serializeNode(clone, el.ownerDocument).text;
}

// ─── Blockwise incremental streaming render ─────────────────────────────────
// The old streaming path re-rendered the ENTIRE accumulated text every reveal
// frame (`el.innerHTML = renderStreamingSafe(display)` per rAF) — O(n²) over a
// stream: a 20KB reply cost ~3MB of re-parse; a long reasoning stream (think
// block included) re-parsed tens of MB. The pacer caps visible growth at
// ~1000 chars/s at 30fps, so frames are many and each one paid for the whole
// document. The vendored stream-markdown-parser has an incremental parser but
// it emits an AST for a component-tree renderer, not HTML — so instead the
// incrementalism is done at the BLOCK level with plain marked:
//
//   text ──► [committed stable blocks: parsed ONCE, appended to the DOM] ──►
//            [open tail: the last incomplete block, re-parsed per frame]
//
// A block boundary is only committed where markdown is context-free (see
// findStreamingBlockBoundary), so each committed chunk parses in isolation
// exactly as it would in the full document. The tail is bounded by one block
// (the common case: the paragraph currently being streamed), so per-frame
// parse cost is O(block), not O(document). DONE still re-renders the full
// text through renderSafe (KaTeX + think blocks), which fixes any streaming
// approximation — loose lists and reference-style links commit late rather
// than wrong.
//
// Closing-fence test WITHOUT per-line regex compilation. The boundary scan
// re-runs on every reveal frame over the whole open tail, and while a fence
// streams that tail IS the fence — the `new RegExp(...)` this replaces was
// compiled once per fence line per frame (a 300-line block at ~30fps =
// ~9000 compilations/s), the residual O(lines×frames) hot spot the blockwise
// commit was built to remove. Same semantics as the old
// /^[ \t]{0,3}\`{N,}[ \t]*$/ pattern: ≤3 leading blanks, ≥minLen fence
// chars, then only blanks to end of line.
// Loop-body regexes hoisted to module constants (2026-10-17): a literal inside
// findStreamingBlockBoundary is re-evaluated once per LINE per frame — a
// 300-line open tail at 30fps allocated ~9000 RegExp objects/s purely to run
// the same three patterns. Semantics are byte-identical to the literals.
const FENCE_OPENER_RE = /^([ \t]{0,3})(`{3,}|~{3,})/;
const BLANK_LINE_RE = /^[ \t]*$/;
const LIST_ITEM_RE = /^[ \t]{0,3}(?:[-*+][ \t]|\d{1,9}[.)][ \t])/;

function _isCloseFence(line, ch, minLen) {
  let i = 0;
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
  if (i > 3) return false;
  let n = 0;
  while (i < line.length && line[i] === ch) { i++; n++; }
  if (n < minLen) return false;
  for (; i < line.length; i++) {
    const c = line[i];
    if (c !== ' ' && c !== '\t') return false;
  }
  return true;
}

// The largest position ≥ `from` where `text` can be split so that everything
// before it is a sequence of COMPLETE markdown blocks. Split points are
// blank-line boundaries, rejected when context-dependent:
//   - inside a ```/~~~ fence — an unclosed fence keeps everything after its
//     opening line in the tail, which renders as a growing code block
//     (marked auto-closes an unclosed fence at EOF, same as the old
//     whole-text parse showed);
//   - immediately followed by a list item — a blank line between two items is
//     a LOOSE list (one <ul>/<ol>); splitting there would render two lists,
//     so the whole list stays in the tail until a non-item line ends it.
// Setext underlines and GFM tables can't cross blank lines, so they never
// straddle a split. Exported for tests.
export function findStreamingBlockBoundary(text, from = 0) {
  let best = from;
  let inFence = false, fenceChar = '', fenceLen = 0;
  const len = text.length;
  let i = from;
  while (i < len) {
    let nl = text.indexOf('\n', i);
    if (nl === -1) nl = len;
    const line = text.slice(i, nl);
    if (inFence) {
      // Closing fence: only fence chars + whitespace, at least opener length.
      if (_isCloseFence(line, fenceChar, fenceLen)) inFence = false;
    } else {
      // 缩进上限刻意只认 ≤3 空格（2026-10-01 取舍，勿「修」成列表感知）：列表
      // 项内 ≥4 空格缩进的围栏（CommonMark 合法）流式中不被识别，围栏体内的
      // 空行会被当边界提交——仅瞬态观感（DONE 全量 renderSafe 自愈，marked
      // 那边处理正确）。真修需要容器感知的列表缩进测量，误修成「任意 ≥4 空格
      // 即围栏」反而会把普通缩进代码块从中间错切。
      // （[ \t] 必须单反斜杠——09-22 初版曾写成 [ \\t]，字符类退化为「反斜杠
      // 或字母 t」，1-3 空格缩进的围栏/列表行在流式中全部识别失效，DONE 自愈
      // 故长期无人察觉。改双反斜杠 = 回归这个 bug。）
      const opener = FENCE_OPENER_RE.exec(line);
      if (opener) {
        inFence = true;
        fenceChar = opener[2][0];
        fenceLen = opener[2].length;
      } else if (BLANK_LINE_RE.test(line) && i > from) {
        // Blank-line boundary candidate at `i`. Lookahead past the blank run:
        // commit only if the next non-blank line doesn't continue a loose list.
        let j = nl + 1;
        let nextLine = null;
        while (j < len) {
          let nl2 = text.indexOf('\n', j);
          if (nl2 === -1) nl2 = len;
          const l2 = text.slice(j, nl2);
          if (!BLANK_LINE_RE.test(l2)) { nextLine = l2; break; }
          j = nl2 + 1;
        }
        if (nextLine === null || !LIST_ITEM_RE.test(nextLine)) best = i;
      }
    }
    i = nl + 1;
  }
  return best;
}

// When the ENTIRE open tail is one unclosed fenced code block, return
// { lang, body } so createStreamingTarget can paint it directly instead of
// re-parsing it. Returns null for anything else (no opener, closed fence,
// content after the fence). `lang` is the opener info string's first word
// (marked's language-class convention), '' when bare.
function _openFenceTail(tail) {
  // The committed boundary sits at the START of the blank-line run that
  // ended the previous block, so the tail usually begins with '\n' — skip
  // leading blank lines (they render as nothing) before matching the opener.
  let start = 0;
  while (start < tail.length) {
    const nl0 = tail.indexOf('\n', start);
    const line0 = nl0 === -1 ? tail.slice(start) : tail.slice(start, nl0);
    if (line0.trim() !== '') break;
    if (nl0 === -1) return null; // tail is ALL blank — no fence
    start = nl0 + 1;
  }
  const rest = tail.slice(start);
  const nl = rest.indexOf('\n');
  const firstLine = nl === -1 ? rest : rest.slice(0, nl);
  const opener = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(firstLine);
  if (!opener) return null;
  const ch = opener[1][0];
  const minLen = opener[1].length;
  // Scan the rest for a closing fence — a closed fence (even without a
  // following blank line) is NOT fast-path material: it commits through the
  // normal marked path on the next boundary.
  let i = nl === -1 ? rest.length : nl + 1;
  while (i < rest.length) {
    let nl2 = rest.indexOf('\n', i);
    if (nl2 === -1) nl2 = rest.length;
    if (_isCloseFence(rest.slice(i, nl2), ch, minLen)) return null;
    i = nl2 + 1;
  }
  const info = firstLine.slice(opener[0].length).trim();
  const lang = (info.match(/^\S+/) || [''])[0];
  return { lang, body: nl === -1 ? '' : rest.slice(nl + 1) };
}

// One incremental render target bound to a host element (the bubble content el,
// or the live think-body div). `update(text)` renders the grown text with the
// committed-prefix/tail strategy above; the committed region only ever grows
// (display text is prefix-stable — the only thing that ever disappears from it
// is a PARTIAL <think>/<thinking> tag at the buffer end, which contains no
// newline and therefore always sits after the last committed boundary).
function createStreamingTarget(host) {
  let committed = 0;  // chars of `text` already rendered as stable appended HTML
  let tailNodes = []; // top-level nodes currently representing the open tail
  let lastText = null;
  // Reused <pre><code> element while the tail stays one open fence (see
  // _openFenceTail) — per-frame cost drops from a full marked+DOMPurify
  // re-parse of the whole fence to one textContent assignment.
  let fenceTail = null; // { pre, code, lang }
  return {
    update(text) {
      if (text === lastText) return; // frozen input (closed think block; display idle while think streams) — no work
      lastText = text;
      // CRLF 归一化：空行（"\r"）与闭栏（"```\r"）判定只认 \n——含 \r\n 的回复
      // 会让所有边界失效，整段停在全量重解析路径（每帧对全部累计文本跑
      // marked+DOMPurify，批C 专门消灭的 O(n²) 回归）。整串归一化是前缀稳定
      // 的（\r\n→\n 只删 \r），已提交边界在后续帧仍指向同一内容位置。
      if (text.includes('\r')) text = text.replace(/\r\n?/g, '\n');
      if (text.length < committed) {
        // Defensive: the prefix-stability invariant above says this can't
        // happen; if it ever does, start over rather than render garbage.
        host.innerHTML = '';
        committed = 0;
        tailNodes = [];
        fenceTail = null;
      }
      const boundary = findStreamingBlockBoundary(text, committed);
      if (boundary > committed) {
        const chunkHtml = renderStreamingSafe(text.slice(committed, boundary));
        for (const n of tailNodes) n.remove();
        tailNodes = [];
        fenceTail = null; // a committed chunk may have absorbed the fence — never resurrect a stale element
        host.insertAdjacentHTML('beforeend', chunkHtml);
        committed = boundary;
      }
      for (const n of tailNodes) n.remove();
      tailNodes = [];
      const tail = text.slice(committed);
      if (!tail) { fenceTail = null; return; }
      // Fast path: an open fence is the ONE unbounded tail block — streaming
      // a 300-line code block used to re-parse the entire fence through
      // marked+DOMPurify every frame (~300KB/s of re-parse at 30fps), the
      // exact O(n²)-over-the-stream class the blockwise commit exists to
      // prevent (paragraphs are bounded, fences are not). Paint it directly:
      // textContent can't execute, so skipping sanitize is safe by
      // construction; the shape mirrors marked's <pre><code class=language-*>
      // output. Transient by design — DONE's full renderSafe re-render is the
      // definitive one (hljs + copy buttons only exist post-DONE anyway).
      const f = _openFenceTail(tail);
      if (f) {
        if (!fenceTail || fenceTail.lang !== f.lang) {
          const pre = document.createElement('pre');
          const code = document.createElement('code');
          if (f.lang) code.className = `language-${f.lang}`;
          pre.appendChild(code);
          fenceTail = { pre, code, lang: f.lang };
        }
        fenceTail.code.textContent = f.body;
        tailNodes = [fenceTail.pre];
        host.append(fenceTail.pre);
        return;
      }
      fenceTail = null;
      const t = document.createElement('template');
      t.innerHTML = renderStreamingSafe(tail);
      tailNodes = [...t.content.childNodes];
      host.append(...tailNodes);
    }
  };
}

// Build a streaming-render closure for a specific bubble.
// During streaming:
//   - <think>/<thinking> content shown in a live collapsible element above the bubble
//   - Non-think text rendered blockwise-incrementally (marked + DOMPurify once
//     per completed block, tail-only re-parse per frame — see the block comment
//     above findStreamingBlockBoundary)
// At DONE: live think removed; full renderSafe() handles KaTeX + final think blocks.
//
// Live think collapse policy (2026-10-07): thoughtAutoCollapse owns the AUTO
// side — created collapsed per the setting, collapsed once per COMPLETED think
// block (edge-triggered via the scan's close count — splitThink rescans the
// whole buffer every frame, so a level-triggered open=false re-collapsed the
// block on EVERY delta and fought every user expand). A summary click pins the
// user's choice for the rest of the turn (thinkPinned) and beats the auto
// policy; DONE carries a pin to the static think-blocks so the phase boundary
// doesn't snap it back either. thinkEl.open must have no other writers.
//
// `onDone(el, delta)` is called once the stream finishes and el.innerHTML has
// already been set to the final renderSafe(delta) output — sidepanel.js
// passes a callback that wires up addMsgActions/scrollToBottom, since those
// are sidepanel.js-owned UI concerns this module doesn't need to know about.
export function makeStreamRenderer(el, { onTick, onDone, swapContent } = {}) {
  let fullAccum = '';
  let raf = null;
  let thinkEl = null;
  let thinkBodyEl = null;
  let thinkTarget = null;
  // null = auto policy owns `open`; true/false = the user toggled the live
  // block this turn — their choice, no auto write may override it.
  let thinkPinned = null;
  // Completed-think-block count already consumed by the collapse edge.
  let thinkClosesSeen = 0;
  // 内滚贴底跟随（2026-10-07，配 .think-body 的 max-height 内滚）：内容增长时
  // 自动滚到最新思考；用户在块内上滑即让位，滑回底部（距底 <24px）自动恢复。
  // thinkBodyEl 随 DONE 移除，监听器随之消亡。
  let thinkStick = true;
  // splitThink memo (2026-09-30 批C): rAF frames that fire with no newly
  // revealed text (pacer tick cadence > delta cadence, e.g. the resume seed's
  // catch-up frames) skip the O(buffer) regex split + string rebuilds.
  // Growth frames still rebuild both strings — unavoidable, the downstream
  // freeze-checks compare full strings — so an incremental tag state machine
  // was evaluated and NOT warranted (the scan is µs at typical sizes; the
  // memo kills the repeated-identical-frame case, which is the real waste).
  let lastSplitInput = null;
  let lastSplitResult = null;
  const displayTarget = createStreamingTarget(el);

  function ensureThinkEl() {
    if (!thinkEl) {
      thinkEl = document.createElement('details');
      thinkEl.className = 'think-block live-think';
      thinkEl.open = !thoughtAutoCollapse;
      const sum = document.createElement('summary');
      sum.textContent = _msg('thinkingLabel', '思考中…');
      sum.addEventListener('click', (e) => {
        if (e.target.closest('button')) return; // copy-thinking button is not a collapse intent
        e.preventDefault(); // we own the toggle (also keeps jsdom's missing activation out of the way)
        thinkPinned = !thinkEl.open; // click fires before the flip — pin the post-toggle state
        thinkEl.open = thinkPinned;
        // 展开即看最新思考（限高内滚下，否则打开看到的是顶部旧内容）
        if (thinkPinned && thinkBodyEl) {
          thinkStick = true;
          thinkBodyEl.scrollTop = thinkBodyEl.scrollHeight;
        }
      });
      thinkBodyEl = document.createElement('div');
      thinkBodyEl.className = 'think-body';
      const body = thinkBodyEl; // 局部捕获：thinkBodyEl 在 DONE/destroy 会被置空
      body.addEventListener('scroll', () => {
        thinkStick = body.scrollHeight - body.scrollTop - body.clientHeight < 24;
      });
      thinkEl.appendChild(sum);
      thinkEl.appendChild(thinkBodyEl);
      el.parentNode.insertBefore(thinkEl, el);
      thinkTarget = createStreamingTarget(thinkBodyEl);
    }
  }

  // Split accumulated text into display (non-think) and think portions.
  // Scans the full buffer each tick so partial tags across chunk boundaries are handled.
  // Pure with respect to the DOM — reports the number of completed think blocks
  // (`closes`); the caller turns a GROWING count into the once-per-block
  // collapse. Writing open=false here (the pre-2026-10-07 shape) re-fired on
  // every rescan of an already-closed tag, i.e. on every delta frame.
  function splitThink(text) {
    let display = '';
    let think = '';
    let closes = 0;
    let rest = text;
    let inside = false;
    while (rest.length > 0) {
      if (!inside) {
        const m = _THINK_OPEN_RE.exec(rest);
        if (!m) { display += rest; break; }
        display += rest.slice(0, m.index);
        rest = rest.slice(m.index + m[0].length);
        inside = true;
      } else {
        const m = _THINK_CLOSE_RE.exec(rest);
        if (!m) { think += rest; break; }
        think += rest.slice(0, m.index);
        rest = rest.slice(m.index + m[0].length);
        inside = false;
        closes++;
      }
    }
    return { display, think, closes };
  }

  // Deltas pass through a pacer (markstream-core) before hitting fullAccum/raf,
  // so a bursty single delta (e.g. one big paragraph) reveals smoothly instead
  // of jumping. Pacing only affects the timing of intermediate ticks — the
  // isDone branch below is untouched and always renders the caller's exact
  // final text immediately, regardless of pacer backlog.
  const pacer = createRevealPacer((revealedDelta) => {
    fullAccum += revealedDelta;
    if (raf != null) return;
    raf = requestAnimationFrame(() => {
      raf = null;
      if (fullAccum !== lastSplitInput) {
        lastSplitInput = fullAccum;
        lastSplitResult = splitThink(fullAccum);
      }
      const { display, think, closes } = lastSplitResult;
      // Render as markdown (same renderStreamingSafe path as the main
      // display text) instead of textContent — otherwise live thinking
      // shows raw markdown syntax (lists, bold, code) as literal characters,
      // then snaps to properly-rendered markdown the instant the stream
      // finishes and the final renderSafe() think-block pass takes over.
      if (think) { ensureThinkEl(); thinkTarget.update(think); }
      // 限高内滚的贴底跟随：开着且未上滑才推；jsdom 无布局（scrollHeight 0）时是 no-op
      if (thinkEl && thinkEl.open && thinkStick) thinkBodyEl.scrollTop = thinkBodyEl.scrollHeight;
      // Edge-triggered auto-collapse: exactly once per completed think block,
      // and only while the auto policy owns `open` (no user pin, setting on).
      if (closes > thinkClosesSeen) {
        thinkClosesSeen = closes;
        if (thinkEl && thinkPinned === null && thoughtAutoCollapse) thinkEl.open = false;
      }
      displayTarget.update(display);
      el.classList.remove('done');
      onTick?.(el);
    });
  });

  const renderStream = async function renderStream(delta, isDone) {
    if (isDone) {
      pacer.destroy();
      if (raf) { cancelAnimationFrame(raf); raf = null; }
      const pinnedThinkOpen = thinkPinned; // user's explicit choice this turn, or null
      if (thinkEl) { thinkEl.remove(); thinkEl = null; thinkBodyEl = null; thinkTarget = null; }
      // 内容替换经注入的事务（sidepanel 传 detail-thread 的 swapBubbleContent，
      // 嵌套追问卡的 capture/reinsert 在替换前后统一执行）——render.js 不能
      // import detail-thread（成环），顺序知识也不留在每个调用点。未注入时
      // 保持裸替换（追问卡自己的 renderer 不注入：卡内没有更深的卡）。
      const finalHtml = await renderSafe(delta);
      if (swapContent) await swapContent(el, finalHtml);
      else el.innerHTML = finalHtml;
      // Without a pin the static blocks already carry the same default the
      // live element showed; with one, carry the user's choice across the
      // phase boundary instead of snapping back to the setting's default.
      if (pinnedThinkOpen !== null) {
        for (const d of el.querySelectorAll('details.think-block')) d.open = pinnedThinkOpen;
      }
      el.classList.add('done');
      el.dataset.raw = delta; // raw markdown, mirrors appendUser's dataset.raw — read by openDetailThread
      finishBubble(el);
      onDone?.(el, delta);
      return;
    }
    pacer.enqueue(delta);
  };
  // Exposed so callers that reassign renderStream mid-stream (before isDone
  // ever fires — e.g. a RETRY or a tab-switch DOM-identity change) can clean
  // up the abandoned pacer instead of leaving it to reveal into a stale el.
  renderStream.destroy = () => {
    pacer.destroy();
    // A raf already scheduled by the last pacer tick would still fire once
    // after destroy, repainting the abandoned attempt into a possibly
    // re-targeted bubble (RETRY / tab-switch paths).
    if (raf) { cancelAnimationFrame(raf); raf = null; }
    // The live think block must go with the abandoned attempt too — otherwise
    // a retried/aborted turn leaves the old "Thinking…" element stranded above
    // the bubble (and a new attempt inserting its own would duplicate it).
    if (thinkEl) { thinkEl.remove(); thinkEl = null; thinkBodyEl = null; thinkTarget = null; }
  };
  // Reveal everything enqueued so far at once (no pacing). The mid-stream
  // resume path seeds the renderer with the PEEK's already-accumulated text
  // in ONE enqueue — without this it would fake-type that whole backlog at
  // the pacer's ~1000 chars/s default (a 30KB reply = ~30s of re-typing text
  // the user is returning to, not watching arrive). Live deltas after the
  // seed keep normal pacing.
  renderStream.flush = () => pacer.flush();
  return renderStream;
}

// ─── Chemistry / biostructures (RDKit + Mol*) ────────────────────────────────
// Same "model emits a fenced block, the pipeline swaps it for a live render"
// pattern as mermaid/echarts/markmap, for two formats LLMs natively speak:
//
//   ```smiles          → 2D chemical structure diagram, drawn by RDKit
//                        (render.js renderSmiles, SVG with viewBox). Reaction
//                        SMILES (reactants>agents>products, contains '>')
//                        routes to get_rxn — plain molecule SMILES can never
//                        contain '>', so the discrimination is lossless.
//                        RDKit is also the VALIDATOR: get_mol/get_rxn return
//                        null for chemically impossible input → an explicit
//                        error note with the raw text kept (renderDot's
//                        pattern), never a silently-wrong drawing. Molecules
//                        get a descriptor property line (MW/logP/TPSA/HBD/HBA
//                        — the small-molecule analog of the pLDDT legend).
//   ```pdb\n1UBQ\n```  → interactive 3D viewer for an RCSB PDB structure
//                        (Mol* WebGL; the ID is fetched from files.rcsb.org
//                        at render time — models must NEVER emit raw ATOM
//                        coordinates, they would be fabricated)
//   ```pdb\nAF-P00533-F1\n``` → the same viewer for an AlphaFold DB predicted
//                        model. The accession is resolved through the DB's
//                        API (versions advance — hardcoding model_vN 404s) to
//                        the CURRENT .pdb file. AlphaFold models render with
//                        molstar's BUILT-IN pLDDT-confidence preset
//                        (preset-structure-representation-ma-quality-assessment-
//                        plddt) — its four bands are byte-identical to AlphaFold
//                        DB's palette (pLDDT travels in the PDB B-factor
//                        column); our own compact .pdb-legend strip stays as the
//                        visible key because molstar's legend lives in the
//                        controls panel we hide.
//
// Mol* (2026-09-29, replacing 3Dmol.js — user call: "业内都用 Mol*") is what
// RCSB PDB / PDBe / AlphaFold DB themselves embed, and it natively ships the
// information layer 3Dmol lacked: hover residue tooltips, click highlight, and
// the sequence strip. It's an IIFE assigning the `molstar` global — RAW-copied
// by build.mjs and loaded here via a classic <script> tag plus a <link> for
// molstar.css (the plugin layout is styles, not inline). Zero worker spawns in
// the bundle; its only wasm (h264-mp4-encoder, snapshot video export) is never
// invoked by browsa.

let rdkitPromise = null;
export function getRDKit() {
  if (!rdkitPromise) {
    rdkitPromise = new Promise((resolve, reject) => {
      if (window.initRDKitModule) { resolve(window.initRDKitModule()); return; }
      const script = document.createElement('script');
      script.src = new URL('../vendor/RDKit_minimal.js', import.meta.url).href;
      script.onload = () => {
        try {
          if (window.initRDKitModule) resolve(window.initRDKitModule());
          else reject(new Error('RDKit loaded but initRDKitModule missing'));
        } catch (e) { reject(e); } // factory can throw synchronously on wasm failure
      };
      script.onerror = () => reject(new Error('RDKit script failed to load'));
      document.head.appendChild(script);
    }).catch((e) => { rdkitPromise = null; throw e; });
  }
  return rdkitPromise;
}

let molstarPromise = null;
export function getMolstar() {
  if (!molstarPromise) {
    molstarPromise = new Promise((resolve, reject) => {
      if (window.molstar?.Viewer) { resolve(window.molstar); return; }
      // Inject the stylesheet BEFORE the script so the first paint after init
      // is already laid out (idempotent via the data attribute).
      if (!document.querySelector('link[data-molstar]')) {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.dataset.molstar = '';
        link.href = new URL('../vendor/molstar.css', import.meta.url).href;
        document.head.appendChild(link);
      }
      const script = document.createElement('script');
      script.src = new URL('../vendor/molstar.js', import.meta.url).href;
      script.onload = () => {
        if (window.molstar?.Viewer) resolve(window.molstar);
        else reject(new Error('molstar loaded but molstar global missing'));
      };
      script.onerror = () => reject(new Error('molstar script failed to load'));
      document.head.appendChild(script);
    }).catch((e) => { molstarPromise = null; throw e; });
  }
  return molstarPromise;
}

// Every live Mol* Viewer holds a WebGL context. renderHistory wipes and
// re-renders the whole conversation, and browsers cap active WebGL contexts
// (~16) — without an explicit dispose, enough pdb blocks across re-renders
// would starve the cap and silently kill older viewers' contexts. Disposed
// alongside the chart ResizeObservers from renderHistory.
const _molstarViewers = new Set();
export function disposeMolstarViewers() {
  for (const v of _molstarViewers) { try { v.dispose(); } catch (_) {} }
  _molstarViewers.clear();
}

// Pure: classify a ```pdb block's content — a bare 4-char PDB ID (fetch from
// RCSB) vs an AlphaFold model ID / bare UniProt accession (fetch from the
// AlphaFold DB API) vs an inline PDB payload (render directly) vs garbage
// (leave the block as text). Exported for tests.
export function parsePdbBlock(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  if (/^(HEADER|ATOM  |HETATM|MODEL |COMPND|CRYST1|REMARK)/m.test(t)) return { kind: 'data', value: t };
  if (/^[0-9][0-9A-Za-z]{3}$/.test(t)) return { kind: 'id', value: t.toUpperCase() };
  // AlphaFold: `AF-{UniProt accession}-F{model}`, tolerating the full
  // filename form (`...-model_v4` — the version suffix is meaningless to us,
  // the API resolves the current one) and case. The accession grammar
  // ([OPQ][0-9][A-Z0-9]{3}[0-9], optional -N isoform suffix) keeps junk like
  // AF-123456-F1 out — an unrecognized ID must stay visible as text so the
  // user can see what the model emitted, never a silent dead block.
  const af = /^AF-([OPQ][0-9][A-Z0-9]{3}[0-9](?:-\d+)?)-F(\d+)(?:-model_v\d+)?$/i.exec(t);
  if (af) return { kind: 'alphafold', value: `AF-${af[1].toUpperCase()}-F${af[2]}` };
  // A bare accession is unambiguous (6+ chars can never be a 4-char PDB ID).
  if (/^[OPQ][0-9][A-Z0-9]{3}[0-9](?:-\d+)?$/.test(t)) return { kind: 'alphafold', value: `AF-${t.toUpperCase()}-F1` };
  return null;
}

// AlphaFold DB's pLDDT confidence palette (the four bands shown on
// alphafold.ebi.ac.uk) is owned by molstar's built-in 'plddt-confidence' color
// theme since the Mol* swap — the legend strip below repeats the same hex
// values, do not let them drift apart.

export async function renderSmiles(el) {
  const blocks = el.querySelectorAll('code.language-smiles');
  if (!blocks.length) return;
  let rdk;
  try { rdk = await getRDKit(); } catch (_) { return; } // vendor failed — keep the code block
  const isDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  for (const code of [...blocks]) {
    const pre = code.closest('pre') || code;
    const smiles = code.textContent.trim();
    if (!smiles) continue;
    // RDKit IS the validator: get_mol/get_rxn return null for chemically
    // impossible input (pentavalent carbon, broken ring closures, garbage) —
    // surface that as an explicit error note with the raw text kept readable
    // (renderDot's invalid-DOT pattern). Never draw chemistry silently wrong.
    const isReaction = smiles.includes('>');
    const parsed = isReaction ? rdk.get_rxn(smiles) : rdk.get_mol(smiles);
    if (!parsed) {
      if (code.dataset.smilesInvalid) continue; // 双渲染防重（DONE + 历史升级各跑一次）
      code.dataset.smilesInvalid = '1';
      const note = document.createElement('div');
      note.className = 'smiles-error';
      note.textContent = _msg('smilesInvalid', '不是有效的化学结构，已保留原文');
      pre.parentNode.insertBefore(note, pre);
      continue;
    }
    const wrapper = document.createElement('div');
    wrapper.className = 'smiles-block';
    // Hover toolbar — same affordance as mermaid/echarts/markmap: copy the
    // source and export the diagram (both PNG and SVG — everything is vector
    // now, molecules and reactions alike).
    const toolbar = _chemToolbar(wrapper, smiles);
    // Swap BEFORE rendering (like renderMarkmap's replaceWith-then-render): on
    // any failure below, the wrapper is swapped back to the original pre so
    // the raw SMILES never disappears.
    pre.replaceWith(wrapper);
    markBubbleWide(wrapper);
    try {
      const width = Math.min(Math.max(el.clientWidth || 0, 280), 460);
      const height = Math.round(width * 0.72);
      let svg, desc = null;
      try {
        svg = parsed.get_svg(width, height);
        if (!isReaction) {
          // Property line (the small-molecule analog of the pLDDT legend):
          // RDKit descriptors — exactmw, CrippenClogP, tpsa, NumHBD/NumHBA.
          try { desc = JSON.parse(parsed.get_descriptors()); } catch (_) {}
        }
      } finally {
        try { parsed.delete(); } catch (_) {} // free the WASM-heap Mol/Reaction
      }
      svg = rethemeRdkitSvg(svg, isDark);
      const holder = document.createElement('div');
      holder.innerHTML = svg;
      const svgEl = holder.firstElementChild;
      svgEl.classList.add('smiles-svg');
      wrapper.append(svgEl);
      if (desc) wrapper.appendChild(_smilesCaption(desc));
      wrapper.appendChild(toolbar);
    } catch (_) {
      wrapper.replaceWith(pre);
    }
  }
}

// RDKit inlines a white background <rect> and black ink via style attributes.
// Bubble-native theming: drop the background in both themes (the bubble's own
// background shows through, same as mermaid/dot SVGs); dark mode rewrites the
// black ink to light gray. CPK heteroatom colors (O red, N blue, S yellow…)
// are chemistry semantics — deliberately kept, never CSS-inverted.
// Pure, exported for tests.
export function rethemeRdkitSvg(svg, isDark) {
  let out = svg.replace('fill:#FFFFFF', 'fill:none');
  if (isDark) out = out.replaceAll('#000000', '#E1E1E6');
  return out.slice(out.indexOf('<svg')); // strip the <?xml?> prolog for innerHTML
}

// Molecular property line under a rendered structure. Chip visual is shared
// with the pLDDT legend (.pdb-legend CSS); labels are universal chemistry
// abbreviations — no translation needed. MW = average molecular weight (amw,
// the textbook value; exactmw is the monoisotopic mass-spec number).
function _smilesCaption(desc) {
  const bar = document.createElement('div');
  bar.className = 'smiles-caption';
  const chips = [
    ['MW', Number(desc.amw ?? desc.exactmw ?? 0).toFixed(2)],
    ['logP', Number(desc.CrippenClogP ?? 0).toFixed(2)],
    ['TPSA', Number(desc.tpsa ?? 0).toFixed(1)],
    ['HBD/HBA', `${desc.NumHBD ?? 0}/${desc.NumHBA ?? 0}`],
  ];
  for (const [label, value] of chips) {
    const chip = document.createElement('span');
    chip.className = 'smiles-caption-chip';
    const l = document.createElement('span');
    l.textContent = label;
    const v = document.createElement('span');
    v.textContent = value;
    chip.append(l, v);
    bar.appendChild(chip);
  }
  return bar;
}

// Vector source → PNG data URL, rasterized at up to 2x (capped to maxEdge on
// the long edge) via an offscreen canvas. Shared by the reaction-SMILES export
// and the ```nn architecture-figure export. `opts.bg` optionally paints an
// opaque backdrop first (transparent SVGs would otherwise export dark-on-
// transparent, unreadable on white viewers).
async function _rasterizeSvg(svg, opts = {}) {
  const vb = svg.viewBox?.baseVal;
  const w = Math.max((vb && vb.width) || svg.clientWidth || 600, 1);
  const h = Math.max((vb && vb.height) || svg.clientHeight || 400, 1);
  // 双向封顶：只限宽时，一张 100×200000 的图会得到 200×400000 的画布（OOM）。
  const maxEdge = opts.maxEdge || 1600;
  const scale = Math.min(2, maxEdge / w, maxEdge / h);
  const pngCanvas = document.createElement('canvas');
  pngCanvas.width = Math.round(w * scale);
  pngCanvas.height = Math.round(h * scale);
  const ctx = pngCanvas.getContext('2d');
  if (opts.bg) {
    ctx.fillStyle = opts.bg;
    ctx.fillRect(0, 0, pngCanvas.width, pngCanvas.height);
  }
  const xml = new XMLSerializer().serializeToString(svg);
  const img = new Image();
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = reject;
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
  });
  ctx.drawImage(img, 0, 0, pngCanvas.width, pngCanvas.height);
  return pngCanvas.toDataURL('image/png');
}

// Hover toolbar for smiles/pdb blocks (reuse .mermaid-toolbar styling): copy
// the source text, and export the rendering — smiles: SVG→PNG (reactions) or
// canvas→PNG (molecules); pdb: pngURI() WebGL snapshot, when the caller
// supplies a snapshot getter.
function _chemToolbar(wrapper, source, getPngUri) {
  const specs = [
    { title: _msg('mermaidCopyCode', '复制代码'), html: ICONS.copy, action: _copyCodeAction(source) },
  ];
  if (getPngUri) {
    specs.push({
      title: _msg('chemExportPng', '导出PNG'),
      text: '↓',
      action: _exportAction('↓', async () => {
        const uri = getPngUri();
        if (!uri) throw new Error('snapshot unavailable');
        _downloadDataUrl(uri, 'structure.png');
      }),
    });
    return _diagramToolbar(specs);
  }
  specs.push({
    title: _msg('chemExportPng', '导出PNG'),
    text: '↓',
    action: _exportAction('↓', async () => {
      const svg = wrapper.querySelector('svg.smiles-svg');
      if (!svg) throw new Error('nothing to export yet');
      // Vector source: rasterize at 2x for a crisp PNG via an offscreen
      // canvas. The rethemed RDKit SVG is background-transparent — bake the
      // current theme's backdrop or dark-mode ink exports unreadable.
      const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
      _downloadDataUrl(await _rasterizeSvg(svg, { bg: dark ? '#16181d' : '#ffffff' }), 'structure.png');
    }),
  });
  // One ↓ = one PNG, on all six renderers (2026-09-30 export unification):
  // smiles' extra "SVG" text button is gone — same glyph, same format, same
  // themed-backdrop contract everywhere. (The raw source stays one click away
  // via the copy button, which is what an editable vector export was for.)
  return _diagramToolbar(specs);
}

function _downloadDataUrl(dataUrl, name) {
  const a = document.createElement('a');
  a.href = dataUrl;
  a.download = name;
  a.click();
}

export async function renderPdb(el) {
  const blocks = el.querySelectorAll('code.language-pdb');
  if (!blocks.length) return;
  let lib;
  try { lib = await getMolstar(); } catch (_) { return; } // vendor failed — keep the code block
  const isDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  for (const code of [...blocks]) {
    const pre = code.closest('pre') || code;
    const parsed = parsePdbBlock(code.textContent);
    if (!parsed) continue; // not recognizable as PDB — leave as text
    const wrapper = document.createElement('div');
    wrapper.className = 'pdb-block';
    const viewerEl = document.createElement('div');
    viewerEl.className = 'pdb-viewer';
    wrapper.appendChild(viewerEl);
    pre.replaceWith(wrapper);
    markBubbleWide(wrapper);
    let viewer = null;
    try {
      let data = parsed.value;
      let isAf = false;
      if (parsed.kind === 'id') {
        const status = document.createElement('div');
        status.className = 'pdb-status';
        status.textContent = `RCSB PDB ${parsed.value}`;
        // Inside viewerEl: .pdb-viewer is the positioned ancestor, so the
        // chip overlays the (still empty, fixed-height) viewer box during
        // the fetch instead of drifting to the bubble bottom.
        viewerEl.appendChild(status);
        const res = await fetch(`https://files.rcsb.org/download/${parsed.value}.pdb`);
        if (!res.ok) throw new Error(`RCSB HTTP ${res.status}`);
        data = await res.text();
        status.remove();
      } else if (parsed.kind === 'alphafold') {
        const status = document.createElement('div');
        status.className = 'pdb-status';
        status.textContent = `AlphaFold ${parsed.value}`;
        viewerEl.appendChild(status);
        // The DB re-runs its models (model_v4 → v6 …), so the version-bearing
        // file URL can ONLY come from the API — hardcoding a version 404s.
        // The API answers with every model for the accession (F1, F2 …);
        // prefer the exact one requested, degrade to the first.
        const acc = parsed.value.slice(3).replace(/-F\d+$/, '');
        const apiRes = await fetch(`https://www.alphafold.ebi.ac.uk/api/prediction/${acc}`);
        if (!apiRes.ok) throw new Error(`AlphaFold HTTP ${apiRes.status}`);
        const entries = await apiRes.json();
        const entry = (Array.isArray(entries) ? entries : []).find((e) => e.modelEntityId === parsed.value)
          || (Array.isArray(entries) ? entries[0] : null);
        if (!entry || !entry.pdbUrl) throw new Error('AlphaFold: no prediction for this accession');
        const res = await fetch(entry.pdbUrl);
        if (!res.ok) throw new Error(`AlphaFold HTTP ${res.status}`);
        data = await res.text();
        status.remove();
        isAf = true;
      }
      // Mol* viewer, embedded-app config: viewport + top sequence strip only.
      // NOTE the gating quirk (molstar-ui plugin.js): layoutShowControls gates
      // the TOP region too — sequence strip dies with controls off — so keep
      // it on and hide each other region individually (left panel component
      // 'none', right collapsed, log off).
      viewer = await lib.Viewer.create(viewerEl, {
        layoutIsExpanded: false,
        layoutShowControls: true,
        layoutShowLeftPanel: false,
        layoutShowRemoteState: false,
        layoutShowSequence: true,
        layoutShowLog: false,
        collapseRightPanel: true,
        viewportShowExpand: false,
        viewportShowControls: false,
        viewportShowSelectionMode: false,
        viewportShowAnimation: false,
        viewportShowTrajectoryControls: false,
        viewportBackgroundColor: isDark ? 'black' : 'white',
        pdbProvider: 'rcsb',
        emdbProvider: 'rcsb'
      });
      _molstarViewers.add(viewer);
      // The model/data → trajectory → model/structure/representation chain in
      // ONE call: the 'default' trajectory-hierarchy preset takes a
      // representationPreset id resolved against the REPRESENTATION registry
      // (hierarchy.applyPreset's own string lookup only knows the hierarchy
      // presets — passing the representation id there silently no-ops, found
      // live: the state tree stopped at trajectory-from-pdb with no error).
      // AlphaFold models get molstar's built-in pLDDT-confidence preset
      // (B-factor = pLDDT there), plain structures the standard auto preset.
      const molData = await viewer.plugin.builders.data.rawData({ data, label: parsed.value });
      const trajectory = await viewer.plugin.builders.structure.parseTrajectory(molData, 'pdb');
      await viewer.plugin.builders.structure.hierarchy.applyPreset(trajectory, 'default', {
        representationPreset: isAf
          ? 'preset-structure-representation-ma-quality-assessment-plddt'
          : 'preset-structure-representation-auto'
      });
      // The plugin's canvas follows WINDOW resizes but not its own container —
      // drive it when the user drags the viewer's resize handle (CSS
      // resize:vertical). Registered via _observeResize so BOTH the global
      // sweep (disposeChartObservers before renderHistory wipes) and the
      // targeted path (disposeRenderInstancesIn before a bubble delete)
      // disconnect it.
      _observeResize(viewerEl, () => {
        try { viewer.plugin.canvas3d?.requestResize?.(); } catch (_) {}
      });
      // Targeted disposal for the WebGL viewer itself: deleting a ```pdb
      // bubble used to leave a detached Mol* plugin running its continuous
      // rAF render loop — burning CPU/GPU and holding one of the browser's
      // ~16 WebGL context slots until the next full renderHistory.
      _addDisposer(viewerEl, () => {
        try { viewer.dispose(); } catch (_) {}
        _molstarViewers.delete(viewer);
      });
      if (isAf) wrapper.appendChild(_plddtLegend());
      // Hover toolbar (copy source + PNG export), appended AFTER Viewer.create
      // so molstar's init can't wipe it; PNG via the plugin's own canvas —
      // molstar renders continuously with preserveDrawingBuffer, toDataURL
      // captures the last frame.
      viewerEl.appendChild(_chemToolbar(wrapper, parsed.value, () => {
        try {
          const c = viewerEl.querySelector('canvas');
          return c ? c.toDataURL('image/png') : null;
        } catch (_) { return null; }
      }));
    } catch (e) {
      if (viewer) {
        try { viewer.dispose(); } catch (_) {}
        _molstarViewers.delete(viewer);
      }
      wrapper.replaceWith(pre); // fetch/render failure — restore the raw block
      console.warn('browsa: pdb render failed', parsed.value, e?.message);
    }
  }
}

// The AlphaFold four-band confidence key (≥90 blue / 70–90 cyan / 50–70
// yellow / <50 orange) as a compact strip under the viewer. Band labels are
// numeric — the only prose is the pLDDT label (i18n).
function _plddtLegend() {
  const bar = document.createElement('div');
  bar.className = 'pdb-legend';
  const label = document.createElement('span');
  label.textContent = _msg('pdbPlddtLegend', 'pLDDT 置信度');
  bar.appendChild(label);
  const bands = [['≥90', '#0053D6'], ['70–90', '#65CBF3'], ['50–70', '#FFDB13'], ['<50', '#FF7D45']];
  for (const [range, color] of bands) {
    const chip = document.createElement('span');
    chip.className = 'pdb-legend-chip';
    const sw = document.createElement('i');
    sw.style.background = color;
    const tx = document.createElement('span');
    tx.textContent = range;
    chip.append(sw, tx);
    bar.appendChild(chip);
  }
  return bar;
}

// ─── Graphviz DOT（```dot fence, renderDot） ──────────────────────────────────
// 模型发 ```dot（Graphviz DOT 文本），viz-js（Graphviz 的 WASM 构建）渲染成
// SVG。2026-09-28 起取代手写的 ```nn 渲染器成为架构图主路径（用户拍板）：
// 自定义 JSON 规格对模型是零训练先验——字段全靠猜，猜错就被容错解析丢掉；
// 而 DOT 是 torchview/torchviz 的导出格式，模型见过海量「神经架构 → DOT」
// 样本，viz-js 顺带覆盖依赖图/数据流/状态机等一切通用图。dist 的 JS 把
// .wasm base64 内联成单文件（~1.5MB，懒加载），WebAssembly.instantiate 走
// 既有 'wasm-unsafe-eval' CSP；Node/jsdom 里也能真执行（测试跑真渲染）。
let vizModule = null;
let vizInstance = null;

async function getViz() {
  if (vizModule) return vizModule;
  try {
    vizModule = await import('../vendor/viz.bundle.js');
  } catch (e) {
    console.warn('browsa: viz load failed', e);
  }
  return vizModule;
}

async function getVizInstance() {
  if (vizInstance) return vizInstance;
  const mod = await getViz();
  if (!mod) return null;
  try {
    vizInstance = await mod.instance();
  } catch (e) {
    console.warn('browsa: viz wasm init failed', e);
    return null;
  }
  return vizInstance;
}

// Graphviz 自身从不出 <script>/事件处理器/foreignObject，但 DOT 的 href/URL
// 属性会变成 <a xlink:href=…>（实测）——锚点属性走与正文 DOMPurify 钩子同一
// 白名单（SAFE_URI_REGEXP），剥掉 javascript:/data:/file: 等一切非白名单 scheme
// 与 on* 属性，其余交还给 SVG 的原生安全面。
function _sanitizeDotSvg(svgEl) {
  svgEl.querySelectorAll('script').forEach((n) => n.remove());
  for (const el of svgEl.querySelectorAll('*')) {
    for (const attr of [...el.attributes]) {
      if (/^on/i.test(attr.name)) el.removeAttribute(attr.name);
      else if (attr.name === 'href' || attr.name === 'xlink:href') {
        const v = String(attr.value || '').trim();
        // 有 scheme 的引用必须过白名单；无 scheme（相对路径/锚点）保留。
        if (/^[a-z][a-z0-9+.-]*:/i.test(v) && !SAFE_URI_REGEXP.test(v)) {
          el.removeAttribute(attr.name);
        }
      }
    }
  }
}

// Relative luminance of a fill color — hex (#rgb/#rrggbb) plus the small set
// of color names viz-js emits by default. Unknown names → undefined (skip).
function _fillLuminance(fill) {
  const m = /^#([0-9a-f]{3,8})$/i.exec(fill || '');
  if (m) {
    let h = m[1];
    if (h.length <= 4) h = [...h].map((c) => c + c).join('').slice(0, 6);
    return 0.2126 * (parseInt(h.slice(0, 2), 16) / 255)
         + 0.7152 * (parseInt(h.slice(2, 4), 16) / 255)
         + 0.0722 * (parseInt(h.slice(4, 6), 16) / 255);
  }
  const names = { black: 0, white: 1, lightgrey: 0.83, lightgray: 0.83, grey: 0.5, gray: 0.5 };
  return names[String(fill || '').toLowerCase()];
}

// viz-js emits default-black ink over a white canvas polygon. Theme it the
// same way rethemeRdkitSvg themes RDKit: drop the white background both
// themes (bubble bg shows through); dark mode remaps DEFAULT-black
// ink/strokes to light while keeping colors the model chose deliberately.
// Plus a contrast rescue working in BOTH themes: models love
// `style=filled, fillcolor=black` without a matching fontcolor — dark shape
// + black label = unreadable — so any node filled darker than ~0.35
// luminance gets its label flipped to a light ink. Pure, exported for tests.
export function rethemeDotSvg(svgEl, isDark, fontFamily = panelFontFamily()) {
  const INK_DARK = '#E1E1E6';
  // graphviz 把自家默认字体（Times 衬线）写死在每个 <text> 上——只改写这个
  // 默认值到面板字体栈（2026-10-14 字体一致性）；模型自选的 fontname 是刻意
  // 选择，保留。字号不动：布局是按它量的，只改属性会让文字溢出节点框。
  for (const t of svgEl.querySelectorAll('text')) {
    const ff = t.getAttribute('font-family');
    if (ff && /^"?Times(-Roman| New Roman)?"?(, ?serif)?$/i.test(ff)) t.setAttribute('font-family', fontFamily);
  }
  for (const poly of svgEl.querySelectorAll('g.graph > polygon[fill="white"]')) {
    poly.setAttribute('fill', 'none');
  }
  if (isDark) {
    for (const t of svgEl.querySelectorAll('text')) {
      const f = t.getAttribute('fill');
      if (!f || f === 'black' || /^#0{3,6}$/i.test(f)) t.setAttribute('fill', INK_DARK);
    }
    for (const el of svgEl.querySelectorAll('path, polygon, ellipse, line')) {
      const s = el.getAttribute('stroke');
      if (!s || s === 'black' || /^#0{3,6}$/i.test(s)) el.setAttribute('stroke', '#9A9AA5');
      // arrowheads: black-filled polygons inside an edge group
      const fl = el.getAttribute('fill');
      if (el.closest('g.edge') && fl && (fl === 'black' || /^#0{3,6}$/i.test(fl))) {
        el.setAttribute('fill', '#9A9AA5');
      }
    }
  }
  for (const g of svgEl.querySelectorAll('g.node')) {
    const shape = g.querySelector('path, polygon, ellipse');
    const lum = _fillLuminance(shape?.getAttribute('fill'));
    if (lum !== undefined && lum < 0.35) {
      for (const t of g.querySelectorAll('text')) t.setAttribute('fill', isDark ? INK_DARK : '#F8F9FA');
    }
  }
}

// Graphviz has no math mode: a label like `n×d_k` prints the underscore
// literally, and `QK^{T}` prints braces. Models write tensor shapes/attention
// formulas this way by default (DOT_RULE teaches `n×d_k`), so labels get a
// small formatter that turns `_x / _{…}` and `^x / ^{…}` into SVG tspans.
// Graphviz sized the node from the literal text (which is wider), so the box
// is never too small — the label just gets proper script typography inside it.
// A paired `$…$` wrapper is stripped (the label is plain text, not TeX), and
// the handful of LaTeX commands models use for arithmetic/Greek are mapped to
// their Unicode glyphs. Pure function, exported for tests.
const DOT_TEX_SYMBOLS = [
  [/\\times\b/g, '×'], [/\\cdot\b/g, '·'], [/\\div\b/g, '÷'], [/\\pm\b/g, '±'],
  [/\\leq?\b/g, '≤'], [/\\geq?\b/g, '≥'], [/\\neq?\b/g, '≠'], [/\\approx\b/g, '≈'],
  [/\\(?:rightarrow|to)\b/g, '→'], [/\\leftarrow\b/g, '←'], [/\\Rightarrow\b/g, '⇒'],
  [/\\leftrightarrow\b/g, '↔'],
  [/\\alpha\b/g, 'α'], [/\\beta\b/g, 'β'], [/\\gamma\b/g, 'γ'], [/\\delta\b/g, 'δ'],
  [/\\theta\b/g, 'θ'], [/\\lambda\b/g, 'λ'], [/\\mu\b/g, 'μ'], [/\\sigma\b/g, 'σ'],
  [/\\phi\b/g, 'φ'], [/\\omega\b/g, 'ω'], [/\\pi\b/g, 'π'],
  [/\\sqrt\s*\{([^{}]*)\}/g, '√$1'],
  [/\\(?:text|mathrm|mathbf|mathit|operatorname)\s*\{([^{}]*)\}/g, '$1'],
  [/\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, '($1)/($2)'],
  [/\\(?:left|right)\b/g, ''],
  [/\\infty\b/g, '∞'], [/\\partial\b/g, '∂'], [/\\nabla\b/g, '∇'],
  [/\\sum\b/g, 'Σ'], [/\\prod\b/g, '∏'], [/\\int\b/g, '∫'],
  [/\\in\b/g, '∈'], [/\\forall\b/g, '∀'], [/\\exists\b/g, '∃'],
  [/\\(?:ldots|cdots)\b/g, '…'],
];

// Unicode has no complete script alphabet; convert only when EVERY character
// has a glyph, otherwise keep the original marker (readable, never mangled).
const UNICODE_SUB = {
  '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄', '5': '₅', '6': '₆', '7': '₇', '8': '₈', '9': '₉',
  '+': '₊', '-': '₋', '=': '₌', '(': '₍', ')': '₎',
  a: 'ₐ', e: 'ₑ', h: 'ₕ', i: 'ᵢ', j: 'ⱼ', k: 'ₖ', l: 'ₗ', m: 'ₘ', n: 'ₙ', o: 'ₒ', p: 'ₚ',
  r: 'ᵣ', s: 'ₛ', t: 'ₜ', u: 'ᵤ', v: 'ᵥ', x: 'ₓ',
};
const UNICODE_SUP = {
  '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹',
  '+': '⁺', '-': '⁻', '=': '⁼', '(': '⁽', ')': '⁾',
  a: 'ᵃ', b: 'ᵇ', c: 'ᶜ', d: 'ᵈ', e: 'ᵉ', f: 'ᶠ', g: 'ᵍ', h: 'ʰ', i: 'ⁱ', j: 'ʲ', k: 'ᵏ', l: 'ˡ',
  m: 'ᵐ', n: 'ⁿ', o: 'ᵒ', p: 'ᵖ', r: 'ʳ', s: 'ˢ', t: 'ᵗ', u: 'ᵘ', v: 'ᵛ', w: 'ʷ', x: 'ˣ', y: 'ʸ', z: 'ᶻ',
  A: 'ᴬ', B: 'ᴮ', D: 'ᴰ', E: 'ᴱ', G: 'ᴳ', H: 'ᴴ', I: 'ᴵ', J: 'ᴶ', K: 'ᴷ', L: 'ᴸ', M: 'ᴹ',
  N: 'ᴺ', O: 'ᴼ', P: 'ᴾ', R: 'ᴿ', T: 'ᵀ', U: 'ᵁ', V: 'ⱽ', W: 'ᵂ',
};

/** LaTeX-ish formula → plain Unicode text (for surfaces with no math renderer). */
export function mathToUnicode(formula) {
  let text = String(formula || '').trim();
  if (!text) return '';
  for (const [re, rep] of DOT_TEX_SYMBOLS) text = text.replace(re, rep);
  text = text.replace(/[_^](?:\{([^{}]+)\}|([A-Za-z0-9]+|[^\s{}_^]))/g, (m, braced, bare) => {
    const body = braced ?? bare;
    const map = m[0] === '_' ? UNICODE_SUB : UNICODE_SUP;
    const chars = [...body].map((c) => map[c]);
    return chars.every(Boolean) ? chars.join('') : m;
  });
  return text;
}

/** Convert mermaid `$$…$$` math spans to Unicode before mermaid/GV sees them. */
export function mermaidMathToText(source) {
  return String(source || '').replace(/\$\$([\s\S]+?)\$\$/g, (_, formula) => mathToUnicode(formula));
}

export function dotMathParts(raw) {
  const original = String(raw || '');
  let text = original;
  if (!text) return null;
  text = text.replace(/\$([^$]+)\$/g, '$1');
  for (const [re, rep] of DOT_TEX_SYMBOLS) text = text.replace(re, rep);
  const re = /[_^](?:\{([^{}]+)\}|([A-Za-z0-9]+|[^\s{}_^]))/g;
  const parts = [];
  let last = 0;
  let changed = false;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    parts.push({ script: m[0][0] === '_' ? 'sub' : 'super', text: m[1] || m[2] });
    last = re.lastIndex;
    changed = true;
  }
  if (!changed) return text === original ? null : [text];
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

export function applyDotMathText(svgEl) {
  if (!svgEl) return;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  for (const t of svgEl.querySelectorAll('g.node text, g.edge text, g.cluster text')) {
    const parts = dotMathParts(t.textContent || '');
    if (!parts) continue;
    while (t.firstChild) t.removeChild(t.firstChild);
    for (const part of parts) {
      if (typeof part === 'string') {
        t.appendChild(t.ownerDocument.createTextNode(part));
      } else {
        const span = t.ownerDocument.createElementNS(SVG_NS, 'tspan');
        span.setAttribute('baseline-shift', part.script);
        span.setAttribute('font-size', '70%');
        span.textContent = part.text;
        t.appendChild(span);
      }
    }
    t.setAttribute('xml:space', 'preserve');
  }
}

// ── DOT repair: reserved words used as names ────────────────────────────────
// node / edge / graph / subgraph (any case) are keywords wherever DOT expects
// a name — either end of an edge, a subgraph's name, an attribute value, a
// port — and Graphviz only says `syntax error in line 30 near 'edge'`
// (2026-12-21: a RingSim figure whose "Edge 算法" node was called `edge`; its
// own line `edge [label=…]` had been taken for the DEFAULT-EDGE statement, so
// the error only came four lines later, at `firmware -> edge`). Quoted, the
// word is a name: `"edge"` renders. A keyword in keyword position stays one —
// `node [shape=box]`, `edge [arrowhead=vee]`, `graph [rankdir=LR]`,
// `subgraph {`, `digraph G {`. Token scan: strings, comments and <HTML
// labels> are skipped, so a word inside them is never touched.
//
// One shape cannot be decided by syntax alone: a bare `edge [...]` line is a
// legal default-attribute statement AND what a node of that name looks like.
// It is taken as the node's line only when the word is a name elsewhere in
// the source AND the list carries a `label` — a scheme line (shape, style,
// fontname) stays the default it almost always is. Pure, exported for tests;
// only ever applied to source that already failed to render (repairDotSource).
const DOT_RESERVED = new Set(['node', 'edge', 'graph', 'subgraph', 'digraph', 'strict']);

/** The significant tokens of DOT `src` with their offsets: identifiers,
 *  numerals, strings, <HTML labels>, `->`/`--` and single punctuation.
 *  Whitespace and the three comment forms are dropped. */
function _dotTokens(src) {
  const toks = [];
  const isIdStart = (c) => /[A-Za-z_\u0080-\uFFFF]/.test(c);
  const isIdChar = (c) => /[\w\u0080-\uFFFF]/.test(c);
  let i = 0;
  const n = src.length;
  const push = (kind, end) => { toks.push({ kind, text: src.slice(i, end), start: i, end }); i = end; };
  while (i < n) {
    const ch = src[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '"') { push('str', _dotScanString(src, i).end); continue; }
    if (ch === '<') {
      let depth = 0;
      let j = i;
      do { if (src[j] === '<') depth++; else if (src[j] === '>') depth--; j++; } while (j < n && depth > 0);
      push('html', j);
      continue;
    }
    if ((ch === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) || ch === '#') {
      const end = src[i + 1] === '*' ? src.indexOf('*/', i + 2) : -1;
      if (end >= 0) { i = end + 2; continue; }
      const nl = src.indexOf('\n', i);
      i = nl < 0 ? n : nl;
      continue;
    }
    if (ch === '-' && (src[i + 1] === '>' || src[i + 1] === '-')) { push('op', i + 2); continue; }
    if (isIdStart(ch)) { let j = i + 1; while (j < n && isIdChar(src[j])) j++; push('id', j); continue; }
    if (/[0-9]/.test(ch) || ((ch === '.' || ch === '-') && /[0-9.]/.test(src[i + 1] || ''))) {
      let j = i + 1;
      while (j < n && /[0-9.]/.test(src[j])) j++;
      push('num', j);
      continue;
    }
    push('punct', i + 1);
  }
  return toks;
}

export function quoteReservedDotIds(src) {
  if (!src) return src;
  const toks = _dotTokens(src);
  const word = (i) => (toks[i]?.kind === 'id' ? toks[i].text.toLowerCase() : null);
  const isPunct = (i, chars) => !!toks[i] && toks[i].kind === 'punct' && chars.includes(toks[i].text);
  // A statement starts after nothing, ';', '{', '}' or the ']' of the previous one.
  const atStmtStart = (i) => !toks[i - 1] || isPunct(i - 1, ';{}]');
  /** Index of the ']' closing the '[' at `open`, or -1. */
  const closeOf = (open) => {
    let depth = 0;
    for (let j = open; j < toks.length; j++) {
      if (isPunct(j, '[')) depth++;
      else if (isPunct(j, ']') && --depth === 0) return j;
    }
    return -1;
  };
  /** Is the attr list opening at `open` a node's own line — one that assigns a
   *  label, or carries a bare string (the `edge ["E"]` shorthand)? A quoted
   *  VALUE (`style="rounded"`) is neither: scheme lines keep them. */
  const isNodeLine = (open) => {
    const close = closeOf(open);
    for (let j = open + 1; j >= 0 && j < close; j++) {
      if (toks[j].kind === 'str' && !isPunct(j - 1, '=')) return true;
      if (toks[j].kind === 'id' && toks[j].text.toLowerCase() === 'label' && isPunct(j + 1, '=')) return true;
    }
    return false;
  };
  const marks = [];
  const asName = new Set();
  for (let i = 0; i < toks.length; i++) {
    const w = word(i);
    if (!w || !DOT_RESERVED.has(w)) continue;
    const p = toks[i - 1];
    const nx = toks[i + 1];
    const stmtStart = atStmtStart(i);
    let isName = p?.kind === 'op' || nx?.kind === 'op'                              // either end of an edge
      || isPunct(i - 1, '=:')                                                       // an attribute value, a port
      || ['subgraph', 'graph', 'digraph'].includes(word(i - 1))                     // a (sub)graph's name
      || (stmtStart && isPunct(i + 1, ':'))                                         // `edge:p -> a`
      || (stmtStart && nx?.kind === 'id' && (w === 'node' || w === 'edge'));        // `edge b` — never a keyword form
    if (!isName && stmtStart && isPunct(i + 1, '[')) {
      // attrs right before an edge operator: illegal on a default statement
      isName = toks[closeOf(i + 1) + 1]?.kind === 'op';
    }
    if (isName) { marks.push(i); asName.add(w); }
  }
  // The undecidable shape (see above): `edge [...]` / `edge;` at the start of a
  // statement is that node's line only when edge is a name elsewhere — and,
  // with a list, only when the list reads like a node's (label / shorthand).
  for (let i = 0; i < toks.length; i++) {
    if (atStmtStart(i) && asName.has(word(i)) && toks[i + 1]
      && (isPunct(i + 1, ';}]') || (isPunct(i + 1, '[') && isNodeLine(i + 1)))) marks.push(i);
  }
  const sorted = [...new Set(marks)].sort((a, b) => a - b);
  if (!sorted.length) return src;
  let out = '';
  let last = 0;
  for (const i of sorted) { out += src.slice(last, toks[i].start) + '"' + toks[i].text + '"'; last = toks[i].end; }
  return out + src.slice(last);
}

// ── DOT repair: bare-string label shorthand ─────────────────────────────────
// Models keep emitting ID["label"] (mermaid/HTML habits) even though the
// capability hint spells out that only ID [label="text"] is valid Graphviz —
// prompt compliance is probabilistic, so the render failure gets a
// deterministic repair + one retry (2026-10-25 PMC flowchart report). Two
// structural facts drive the rewrite, both verified against the vendored
// Graphviz: (1) a bare string in an attr list is a syntax error — it must
// become label="..."; (2) an attr list is only legal at the END of an edge
// statement — `A[label="x"] -> B` is a syntax error near '->', so nodes
// carrying attrs INSIDE an edge statement must be split out into their own
// declaration lines (order is free in DOT, cluster membership is kept by
// rewriting line-locally). Also rewrites <br/> inside quoted labels to \n
// (Graphviz emits it literally). Char scanner, not regex, so quoted ]/,/
// -> characters can't break it. Default-attr statements (node/edge/graph
// [ ... ]) and subgraph headers are left alone. Success-path DOT is never
// touched: repair only runs after a render failure, and the original error
// is re-thrown when the repaired source fails too.
export function repairDotSource(src) {
  // 无内容才短路。此前还要求含 '"' 与 '['，但语句层逗号修复（_fixDotStatementCommas）
  // 对 `digraph { label=X, color=Y }` 这类无引号/无方括号的形态也有效；各 pass 无命中
  // 时原样返回，故放宽守卫只在渲染失败后多跑一次确定性扫描，无副作用。
  if (!src) return src;
  // Reserved words used as names go first and over the WHOLE source: one line
  // cannot tell a default-attribute statement from that node's own line.
  const quoted = quoteReservedDotIds(src);
  const outLines = [];
  let changed = quoted !== src;
  for (const line of quoted.split('\n')) {
    const r = _repairDotLine(line);
    if (r.changed) changed = true;
    outLines.push(...r.lines);
  }
  return changed ? outLines.join('\n') : src;
}

/**
 * Scan one DOT string literal starting at `start` (the opening quote), honouring
 * backslash escapes: `\\` consumes the next character, so an escaped quote does
 * not close the string. Returns the index just past the closing quote (or the line
 * length when unterminated) plus whether it closed.
 *
 * Three passes in _repairDotLine scan strings by hand (the <br/> rewrite, the
 * structural pass, and the quote-aware `]` matcher); the escape rule has to be
 * identical in all of them or the repaired source disagrees with its own re-scan.
 */
function _dotScanString(line, start) {
  let j = start + 1;
  while (j < line.length) {
    if (line[j] === '\\' && j + 1 < line.length) { j += 2; continue; }
    if (line[j] === '"') return { end: j + 1, closed: true };
    j++;
  }
  return { end: line.length, closed: false };
}

// Models also write graph/subgraph attributes comma-separated like an attr list
// (`subgraph cluster_t { label="X", color=Y; … }`), but at STATEMENT level DOT
// separates attributes with ';' — a comma there is `syntax error near ','`
// (2026-11-03 RNN-cluster report). Commas inside a [...] attr list and inside
// quoted strings are legal and must stay. A bracket-depth-0 comma followed by
// `name=` is unambiguously the illegal statement form; rewrite just those to ';'.
// Char scanner (quote-aware via _dotScanString) so a comma inside a label or an
// attr list is never touched.
function _fixDotStatementCommas(line) {
  const isIdStart = (c) => /[A-Za-z_]/.test(c);
  const isIdChar = (c) => /[A-Za-z0-9_]/.test(c);
  const isWs = (c) => c === ' ' || c === String.fromCharCode(9);
  let out = '';
  let depth = 0;
  let changed = false;
  let i = 0;
  const n = line.length;
  while (i < n) {
    const ch = line[i];
    if (ch === '"') { const { end } = _dotScanString(line, i); out += line.slice(i, end); i = end; continue; }
    if (ch === '[') { depth++; out += ch; i++; continue; }
    if (ch === ']') { depth = Math.max(0, depth - 1); out += ch; i++; continue; }
    if (ch === ',' && depth === 0) {
      // lookahead: ws* identifier ws* '=' → an attribute assignment, so this
      // depth-0 comma is the illegal statement separator; rewrite to ';'.
      let j = i + 1;
      while (j < n && isWs(line[j])) j++;
      if (j < n && isIdStart(line[j])) {
        let k = j + 1;
        while (k < n && isIdChar(line[k])) k++;
        while (k < n && isWs(line[k])) k++;
        if (line[k] === '=') { out += ';'; changed = true; i++; continue; }
      }
    }
    out += ch;
    i++;
  }
  return { text: out, changed };
}

function _repairDotLine(line) {
  const isWs = (c) => c === ' ' || c === String.fromCharCode(9);
  const isIdentStart = (c) => /[A-Za-z_\u0080-\uFFFF]/.test(c);
  const isIdentChar = (c) => /[\w\u0080-\uFFFF]/.test(c);
  const KEYWORDS = /^(node|edge|graph|subgraph)$/i;

  // Pass 1: rewrite <br> variants to \n, but ONLY inside quoted strings.
  let work = '';
  {
    let i = 0;
    const n = line.length;
    while (i < n) {
      if (line[i] === '"') {
        const { end, closed } = _dotScanString(line, i);
        const inner = line.slice(i + 1, closed ? end - 1 : end);
        work += '"' + inner.replace(/<br\s*\/?>/gi, '\\n') + '"';
        i = end;
        continue;
      }
      work += line[i];
      i++;
    }
  }

  // Pass 1.5: statement-level attribute commas → semicolons（见 _fixDotStatementCommas）。
  let changed = false;
  {
    const r = _fixDotStatementCommas(work);
    work = r.text;
    if (r.changed) changed = true;
  }

  // Pass 2: structural repair.
  const decls = [];
  let out = '';
  let i = 0;
  const n = work.length;
  while (i < n) {
    const ch = work[i];
    if (ch === '"') {
      const { end } = _dotScanString(work, i);
      // A quoted id with the shorthand right after it (`"my node" ["label"]`,
      // `a -> "B" ["y"]`) gets label= like a bare id does below. An attribute
      // value never meets a '[' after itself, so only ids take this branch.
      let q = end;
      while (q < n && isWs(work[q])) q++;
      if (work[q] === '[') {
        let r = q + 1;
        while (r < n && isWs(work[r])) r++;
        if (work[r] === '"') { out += work.slice(i, q + 1) + 'label='; changed = true; i = r; continue; }
      }
      out += work.slice(i, end);
      i = end;
      continue;
    }
    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < n && isIdentChar(work[j])) j++;
      const word = work.slice(i, j);
      let k = j;
      while (k < n && isWs(work[k])) k++;
      if (work[k] === '[' && !KEYWORDS.test(word)) {
        // Find the matching ']' (quote-aware).
        let m = k + 1;
        while (m < n) {
          const c = work[m];
          if (c === '"') { m = _dotScanString(work, m).end; continue; }
          if (c === ']') break;
          m++;
        }
        if (m < n) {
          let a = m + 1;
          while (a < n && isWs(work[a])) a++;
          const nextIsEdge = work.startsWith('->', a) || work.startsWith('--', a);
          if (nextIsEdge) {
            // Attr list before an edge operator: illegal position (Graphviz
            // only allows attrs at the END of an edge statement) — split the
            // attrs out as their own declaration (label= inserted if it
            // opens with a bare string).
            let attrs = work.slice(k + 1, m); // without the brackets
            const trimmed = attrs.replace(/^\s+/, '');
            const attrPart = trimmed.startsWith('"')
              ? 'label=' + trimmed
              : trimmed;
            decls.push(word + '[' + attrPart + '];');
            out += word;
            changed = true;
            i = m + 1;
            continue;
          }
          // Not before an edge operator: a trailing attr list is legal where
          // this sits (node statement or edge END) — only the bare-string
          // shorthand still needs label= added.
          let q = k + 1;
          while (q < n && isWs(work[q])) q++;
          if (work[q] === '"') {
            out += word + work.slice(j, k) + '[' + work.slice(k + 1, q) + 'label=';
            changed = true;
            i = q;
            continue;
          }
        }
      }
      out += word;
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  const lines = decls.length ? [out].concat(decls.map((d) => '  ' + d)) : [out];
  return { lines, changed };
}

export async function renderDot(el) {
  const blocks = el.querySelectorAll('code.language-dot');
  if (!blocks.length) return;
  for (const code of [...blocks]) {
    const pre = code.closest('pre') || code;
    let source = code.textContent;
    try {
      const viz = await getVizInstance();
      if (!viz) throw new Error('viz module load failed');
      let svgEl;
      try {
        svgEl = viz.renderSVGElement(source);
      } catch (firstErr) {
        const repaired = repairDotSource(source);
        if (repaired === source) throw firstErr;
        try {
          svgEl = viz.renderSVGElement(repaired);
          source = repaired; // toolbar/copy shows the source that actually renders
        } catch (_) {
          throw firstErr; // genuinely broken DOT: surface the parser's own error
        }
      }
      _sanitizeDotSvg(svgEl);
      rethemeDotSvg(svgEl, window.matchMedia('(prefers-color-scheme: dark)').matches);
      applyDotMathText(svgEl);
      const wrapper = document.createElement('div');
      wrapper.className = 'dot-diagram';
      const svgWrap = document.createElement('div');
      svgWrap.className = 'mermaid-svg-wrap';
      svgWrap.appendChild(svgEl);
      wrapper.appendChild(svgWrap);
      // mermaid 的工具条/缩放/拖拽/导出全部是对 viewBox 的通用操作，直接复用。
      wrapper.appendChild(_mermaidToolbar(svgWrap, source));
      _mermaidInteractions(wrapper, svgWrap);
      // DOT 里 href/URL 生成的 <a> 与 mermaid/正文同一条外链加固：target=_blank
      // + rel。finishBubble 的 decorateLinks 跑在异步渲染器插入 DOM 之前，所以
      // 这里必须自己补一次；否则点击会导航掉扩展页本身。
      decorateLinks(wrapper);
      pre.replaceWith(wrapper);
      markBubbleWide(wrapper);
      // 挂载后才能量测（未挂载 getBBox 全 0）——见 fitSvgShapesToText 注释；
      // zoom 的几何缓存同理。
      _mermaidApply(svgWrap);
      fitSvgShapesToText(svgEl);
    } catch (e) {
      console.warn('browsa: dot render failed', e);
      // 无效 DOT：错误提示插在代码块前，原块保留（源码可读可复制、可让模型改）。
      const errDiv = document.createElement('div');
      errDiv.className = 'dot-error';
      errDiv.textContent = '⚠ DOT: ' + (e?.message || e);
      pre.parentNode.insertBefore(errDiv, pre);
    }
  }
}

// ─── 图形文本贴合（2026-10-07，mermaid + dot 共用） ─────────────────────────
// 两条图管线都在布局期用「自己的」字体度量估节点框宽，而浏览器成版宽度才是
// 真相：viz-js（graphviz WASM）的内建字体表对 CJK 只按 ~0.86em/字估宽（实测
// fontsize=14 → 12.1px/字），真实全宽是 1.0em/字，框必然偏窄 ~18%；mermaid
// timeline 的盒宽干脆硬编码 150px（bundle 内 width:150，config 不可达）。事后
// 修正只有一条路：SVG 挂载后用浏览器真实度量（getBBox/getCTM）把「一个形状 +
// 它的标签」撑到恰好包住文本。规则刻意保守，宁可不修不可修坏：
// - 只处理「父组直接形状子元素唯一、且嵌套组内无形状」的形状——集群/子图
//   （内含子节点）排除；graphviz 边（路径+箭头+标签背景 ≥2 形状）排除。
// - 只放大不缩小；增幅封顶原始尺寸的 2 倍（防度量灾难，也限制 timeline 这类
//   定位布局下的相邻重叠损害）。
// - path 无法可靠改写，跳过；矩阵含旋转/斜切/非等比缩放时放弃该形状。
// - getBBox/getCTM 不可用（jsdom、未挂载）时整个 pass 静默跳过——Node 测试
//   与离屏场景不炸。调用点必须在 replaceWith 之后（挂载后量测才非零）。
const _FIT_PAD = 4;
const _FIT_MAX_GROW = 2; // 增幅上限 = 原始尺寸 × 2

// {a,b,c,d,e,f} 仿射矩阵手写运算——真实 CTM（DOMMatrix）和测试桩（裸对象）
// 都只按字段消费。
function _matMul(m, n) {
  return {
    a: m.a * n.a + m.c * n.b, b: m.b * n.a + m.d * n.b,
    c: m.a * n.c + m.c * n.d, d: m.b * n.c + m.d * n.d,
    e: m.a * n.e + m.c * n.f + m.e, f: m.b * n.e + m.d * n.f + m.f,
  };
}
function _matInv(m) {
  const det = m.a * m.d - m.b * m.c;
  if (!isFinite(det) || Math.abs(det) < 1e-12) return null;
  return {
    a: m.d / det, b: -m.b / det, c: -m.c / det, d: m.a / det,
    e: (m.c * m.f - m.d * m.e) / det, f: (m.b * m.e - m.a * m.f) / det,
  };
}
// Per-pass cache of the svg's inverse screen CTM. The SVG does not move or
// rescale during one fitSvgShapesToText pass (it was just mounted and is not
// touched until the pass ends), yet every shape re-read getScreenCTM() and
// re-inverted it — for a graphviz figure that is hundreds of redundant
// layout queries. Pass `invScreen` when the caller already computed it.
function _ctmToRoot(el, svgEl, invScreen = null) {
  if (typeof el.getCTM !== 'function' || typeof svgEl.getScreenCTM !== 'function') return null;
  const ctm = el.getCTM();
  let inv = invScreen;
  if (!inv) {
    const scr = svgEl.getScreenCTM();
    if (!ctm || !scr) return null;
    inv = _matInv({ a: scr.a, b: scr.b, c: scr.c, d: scr.d, e: scr.e, f: scr.f });
  } else if (!ctm) {
    return null;
  }
  if (!inv) return null;
  const m = _matMul(inv, { a: ctm.a, b: ctm.b, c: ctm.c, d: ctm.d, e: ctm.e, f: ctm.f });
  // 只接受平移 + 等比缩放；mermaid 用 translate 摆标签，graphviz 全绝对坐标，
  // 两者都落在接受范围。旋转/斜切几何改写不可靠 → 放弃（fail-open）。
  if (!(m.a > 1e-9) || Math.abs(m.b) > 1e-6 || Math.abs(m.c) > 1e-6 || Math.abs(m.a - m.d) > 1e-6) return null;
  return m;
}
function _rootBox(el, svgEl, invScreen = null) {
  const b = el.getBBox();
  if (!isFinite(b.x) || !isFinite(b.width)) return null;
  const m = _ctmToRoot(el, svgEl, invScreen);
  if (!m) return null;
  const p1 = { x: m.a * b.x + m.e, y: m.d * b.y + m.f };
  const p2 = { x: m.a * (b.x + b.width) + m.e, y: m.d * (b.y + b.height) + m.f };
  return {
    x: Math.min(p1.x, p2.x), y: Math.min(p1.y, p2.y),
    w: Math.abs(p2.x - p1.x), h: Math.abs(p2.y - p1.y), scale: m.a,
  };
}
export function fitSvgShapesToText(svgEl) {
  try {
    if (!svgEl || typeof svgEl.querySelectorAll !== 'function') return;
    // One inverse screen-CTM for the whole pass (see _ctmToRoot).
    let invScreen = null;
    if (typeof svgEl.getScreenCTM === 'function') {
      const scr = svgEl.getScreenCTM();
      if (scr) invScreen = _matInv({ a: scr.a, b: scr.b, c: scr.c, d: scr.d, e: scr.e, f: scr.f });
    }
    for (const shape of svgEl.querySelectorAll('rect, ellipse, polygon')) {
      try { _fitOneShape(shape, invScreen); } catch { /* fail-open：单形状失败不影响其余 */ }
    }
  } catch { /* fail-open */ }
}
function _fitOneShape(shape, invScreen = null) {
  const g = shape.parentElement;
  if (!g) return;
  // 父组直接形状子元素必须唯一（graphviz 边、带背景+阴影的组排除），
  // 嵌套组内不得再含形状（mermaid cluster、timeline section 容器排除）。
  let directShapes = 0;
  for (const c of g.children) {
    if (/^(rect|ellipse|polygon|path)$/i.test(c.tagName)) directShapes++;
  }
  if (directShapes !== 1) return;
  for (const ng of g.querySelectorAll('g')) {
    if (ng.querySelector('rect, ellipse, polygon, path')) return;
  }
  const svgEl = shape.ownerSVGElement;
  if (!svgEl) return;
  const texts = [...g.querySelectorAll('text, foreignObject')];
  if (!texts.length) return;
  const sBox = _rootBox(shape, svgEl, invScreen);
  if (!sBox || sBox.w <= 0 || sBox.h <= 0) return;
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const t of texts) {
    const tb = _rootBox(t, svgEl, invScreen);
    if (!tb) return;
    x1 = Math.min(x1, tb.x); y1 = Math.min(y1, tb.y);
    x2 = Math.max(x2, tb.x + tb.w); y2 = Math.max(y2, tb.y + tb.h);
  }
  const growW = Math.max(0, (x2 - x1) + _FIT_PAD * 2 - sBox.w);
  const growH = Math.max(0, (y2 - y1) + _FIT_PAD * 2 - sBox.h);
  const capW = sBox.w * _FIT_MAX_GROW, capH = sBox.h * _FIT_MAX_GROW;
  const dw = Math.min(growW, capW) / sBox.scale; // 换回形状本地坐标
  const dh = Math.min(growH, capH) / sBox.scale;
  if (dw <= 0.5 && dh <= 0.5) return;
  const tag = shape.tagName.toLowerCase();
  if (tag === 'rect') {
    const num = (a) => parseFloat(shape.getAttribute(a)) || 0;
    shape.setAttribute('x', num('x') - dw / 2);
    shape.setAttribute('y', num('y') - dh / 2);
    shape.setAttribute('width', num('width') + dw);
    shape.setAttribute('height', num('height') + dh);
  } else if (tag === 'ellipse') {
    shape.setAttribute('rx', (parseFloat(shape.getAttribute('rx')) || 0) + dw / 2);
    shape.setAttribute('ry', (parseFloat(shape.getAttribute('ry')) || 0) + dh / 2);
  } else if (tag === 'polygon') {
    const nums = (shape.getAttribute('points') || '').match(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi);
    if (!nums || !nums.length || nums.length % 2) return;
    const pts = nums.map(Number);
    const sb = shape.getBBox();
    const lx = sb.x + sb.width / 2, ly = sb.y + sb.height / 2;
    const fx = (sb.width + dw) / sb.width, fy = (sb.height + dh) / sb.height;
    const out = pts.map((v, i) => {
      const c = i % 2 === 0 ? lx : ly;
      const f = i % 2 === 0 ? fx : fy;
      return String(c + (v - c) * f);
    });
    const joined = [];
    for (let i = 0; i < out.length; i += 2) joined.push(out[i] + ',' + out[i + 1]);
    shape.setAttribute('points', joined.join(' '));
  }
}

// ─── timeline CJK 断行（2026-10-07） ────────────────────────────────────────
// mermaid timeline 的盒宽硬编码 150px+padding（bundle 内 width:150 字面量，
// config 不可达），换行函数只认 \s+|<br> 切分——CJK 长句没有空格断点，完全
// 无法换行，只能溢出盒外（用户报告的时间线溢出根因）。渲染前给 period/
// event/section 文本里超过限长的不可断串按等效全宽字符数强制插入 `<br>`：
// timeline 原生支持 <br>（换行函数显式处理该 token），盒随行数正常长高，
// 布局不变。非 timeline fence 原样返回（flowchart 的 htmlLabels 由浏览器
// 换行）。错误卡/修图按钮展示与发送的始终是原始 source（见 renderMermaid）。
const _TL_BREAK_AT = 10;  // 不可断串每等效全宽 _TL_BREAK_AT 字插一个 <br>
const _TL_RUN_LIMIT = 13; // 等效全宽 ≤ 此值的串不动（免得不必要碎行）
// 标点规则借自 pele 的 CJK 断行：收尾标点不许落到行首，开头标点不许吊在
// 行尾。命中时最多多带 _TL_PUNCT_SLACK 个字符——10 + 3 = 13 = _TL_RUN_LIMIT，
// 保证第二轮不会再切（幂等）。
const _TL_PUNCT_SLACK = 3;
const _TL_CLOSE = new Set('、。，．：；！？）］｝」』】〕〉》〙〗ー…‥・ゝゞぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮ,.:;!?)]}');
const _TL_OPEN = new Set('（［｛「『【〔〈《〘〖([{');
// 有 OffscreenCanvas 时按真实字体度量取宽（pele 的 measureText 思路），没有
// （jsdom）回退 1/0.5 的全宽近似——测试因此保持确定性。
let _tlMeasureFont = '';
let _tlMeasure = null;
function _tlMeasureSetup() {
  const font = `${bubbleFontSize()}px ${panelFontFamily()}`;
  if (_tlMeasureFont === font) return;
  _tlMeasureFont = font;
  _tlMeasure = null;
  try {
    if (typeof OffscreenCanvas === 'undefined') return;
    const ctx = new OffscreenCanvas(1, 1).getContext('2d');
    if (!ctx) return;
    ctx.font = font;
    _tlMeasure = { ctx, size: bubbleFontSize(), cache: new Map() };
  } catch (_) { _tlMeasure = null; }
}
function _tlCharW(ch) {
  if (ch.charCodeAt(0) <= 0x2e7f) return 0.5;
  if (_tlMeasure) {
    let w = _tlMeasure.cache.get(ch);
    if (w === undefined) {
      try {
        w = _tlMeasure.ctx.measureText(ch).width / _tlMeasure.size;
        if (!Number.isFinite(w) || w <= 0) w = 1;
      } catch (_) { w = 1; }
      _tlMeasure.cache.set(ch, w);
    }
    return w;
  }
  return 1;
}
function _tlLen(chars) { let n = 0; for (const ch of chars) n += _tlCharW(ch); return n; }
export function timelineBreakLongRuns(source) {
  if (typeof source !== 'string') return source;
  const lines = source.split('\n');
  let anchor = 0;
  while (anchor < lines.length && (!lines[anchor].trim() || /^\s*%%/.test(lines[anchor]))) anchor++;
  if (anchor >= lines.length || !/^timeline\b/.test(lines[anchor].trim())) return source;
  _tlMeasureSetup();
  let changed = false;
  for (let j = anchor + 1; j < lines.length; j++) {
    const trimmed = lines[j].trim();
    if (!trimmed || trimmed.startsWith('%%') || /^title\b/.test(trimmed)) continue; // 标题无盒
    const indent = lines[j].match(/^\s*/)[0];
    const segs = trimmed.split(':').map(_tlBreakRun);
    const next = indent + segs.join(':');
    if (next !== lines[j]) { lines[j] = next; changed = true; }
  }
  return changed ? lines.join('\n') : source;
}
function _tlBreakRun(seg) {
  // 既有断点（空白/各种 <br> 写法）原样保留；超限的不可断 token 强制切
  const tokens = seg.split(/(\s+|<br\s*\/?>)/i).filter(Boolean);
  let out = '';
  for (const tok of tokens) {
    if (/^\s+$/.test(tok) || /^<br\s*\/?>$/i.test(tok)) { out += tok; continue; }
    const chars = [...tok];
    if (_tlLen(chars) <= _TL_RUN_LIMIT) { out += tok; continue; }
    let pos = 0;
    while (pos < chars.length) {
      let acc = 0;
      let end = pos;
      while (end < chars.length && acc < _TL_BREAK_AT) {
        acc += _tlCharW(chars[end]);
        end++;
      }
      if (end >= chars.length) { out += chars.slice(pos).join(''); break; }
      // 标点避让：下一行首是收尾标点、或本行尾是开头标点 → 多带几个字符。
      let slack = 0;
      while (end < chars.length && slack < _TL_PUNCT_SLACK
             && (_TL_CLOSE.has(chars[end]) || _TL_OPEN.has(chars[end - 1]))) {
        end++;
        slack++;
      }
      // 末字符后不再插——避免段尾悬空 <br> 多出一条空行
      if (end >= chars.length) { out += chars.slice(pos).join(''); break; }
      out += chars.slice(pos, end).join('') + '<br>';
      pos = end;
    }
  }
  return out;
}

// ─── [图N] 内联缩略图（输出侧） ─────────────────────────────────────────────
// 输入侧：附加条目按 [图N] 锚点交错携带截图（interleaveImageParts）。
// 输出侧：模型在回答中用 [图N] 引用截图（VinQA 式引用生成），渲染时还原为
// 内联缩略图——纯 DOM 后处理，纯函数可直接测试。

/**
 * 找 history 中 idx 之前（不含 idx）最近的带 image 部件的 user 附加条目，
 * 返回其图片 URL 列表（按锚点顺序）。没有则返回 []。
 */
export function figuresBeforeEntry(list, idx) {
  for (let i = Math.min(idx, (list || []).length) - 1; i >= 0; i--) {
    const m = list[i];
    if (!m || m.role !== 'user' || !Array.isArray(m.content)) continue;
    const urls = m.content
      .filter((b) => b && b.type === 'image_url')
      .map((b) => (typeof b.image_url === 'string' ? b.image_url : b.image_url?.url))
      .filter(Boolean);
    if (urls.length) return urls;
  }
  return [];
}

/**
 * 把 el 内文本节点里的 [图N] 引用替换为内联缩略图（figures[N-1]）。
 * N 越界或 figures 为空时原样保留标记（纯文本降级，绝不丢内容）。
 */
export function decorateFigureRefs(el, figures) {
  if (!el || !Array.isArray(figures) || !figures.length) return;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const targets = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeValue && /\[图\d+\]/.test(n.nodeValue)) targets.push(n);
  }
  for (const node of targets) {
    const frag = document.createDocumentFragment();
    const text = node.nodeValue;
    let last = 0;
    let replaced = false;
    const re = /\[图(\d+)\]/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const n = parseInt(m[1], 10);
      const src = figures[n - 1];
      if (!src) continue;
      frag.appendChild(document.createTextNode(text.slice(last, m.index)));
      const img = document.createElement('img');
      img.src = src;
      img.className = 'inline-fig';
      img.alt = tSub('figureAlt', '图$1', n);
      frag.appendChild(img);
      last = m.index + m[0].length;
      replaced = true;
    }
    if (!replaced) continue;
    frag.appendChild(document.createTextNode(text.slice(last)));
    node.parentNode.replaceChild(frag, node);
  }
}
