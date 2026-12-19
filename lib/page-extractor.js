// lib/page-extractor.js
import { synthesizeSiteCache, synthesizeXiaoyuzhouResult, isXiaoyuzhouEpisodeUrl, twitterArticleIncomplete } from './site-synthesizers.js';
import { tryYoutubeActiveFallback, tryBilibiliActiveFallback, tryXActiveFallback, tryRedditActiveFallback, tryZhihuActiveFallback } from './site-fallbacks.js';
import { tryXhsExtraction } from './xhs-extractor.js';
import { tryFeishuExtraction } from './feishu-extractor.js';
import { ensureReadabilityInjected } from './readability-injector.js';
import { getActiveTab, isPdfDocument, checkContentTypeIsPdf, captureVisibleTab } from './tab-helpers.js';

// background.js imports tryXActiveFallback straight from this module (the
// jina-mode branch predates the 2026-10-17 split); re-exporting keeps that
// import surface stable without a second copy.
export { tryXActiveFallback };

// ── auto 模式 jina 回退的判据（2026-10-16 用户问「怎样算提取失败」后正解化）──
// 旧判据是绝对长度（<200 字符 = 失败）：短页面被误判（假失败）、抓了一堆
// 导航垃圾的半失败反而过检（假成功）。新判据两层：
//   ① 绝对下限：提取量 < 200 字符 → 失败（原有救援全保留）；
//   ② 相对亏空：页面自己的可见文本量大而提取量是零头 → 失败（付费墙/
//      重 JS 页的救援反而变多——此前 400 字符的半失败状态不触发救援）；
//     bodyTextLen 用 body.innerText 量（innerText 排除 script/style 隐藏
//      文本——textContent 会把几 MB 的脚本字面量算进去，任何提取都像亏空）。
// 站点合成产物（siteSynthesized）是权威数据，长度无关，永不回退。
// 探针不可用（tab 已关/executeScript 抛）→ bodyTextLen=null → 相对层失效、
// 绝对层照旧——fail-open。
export const AUTO_JINA_MIN_CHARS = 200;     // 绝对下限（原有阈值，不变）
export const AUTO_JINA_PAGE_FLOOR = 2000;   // 页面文本量低于此不谈「亏空」（导航壳都凑不够）
export const AUTO_JINA_DEFICIT = 0.2;       // 提取量不足页面文本量的两成 = 明显亏空

export function autoJinaFallbackWarranted({ textLen = 0, siteSynthesized = false, bodyTextLen = null } = {}) {
  if (siteSynthesized) return false;
  if (textLen < AUTO_JINA_MIN_CHARS) return true;
  if (bodyTextLen == null) return false;
  return bodyTextLen > AUTO_JINA_PAGE_FLOOR && textLen < bodyTextLen * AUTO_JINA_DEFICIT;
}

// Extracts page context from the active tab. The user can choose the mode:
//   - 'reader'   : Mozilla Readability extracts the main article content (recommended)
//   - 'full'     : dump of <body> innerText (no HTML tags, but no semantic filtering)
//   - 'selected' : only the user's text selection
//   - 'screenshot' : PNG of the visible tab (multimodal)
//
// Readability is the same algorithm Firefox Reader View uses; LLMFeeder (a
// similar extension) uses it. We bundle Readability.js as a single 90KB file
// and load it via chrome.scripting.executeScript in the page's MAIN world so
// the algorithm has access to a real `document`.
//
// Why "reader" by default?
//   - innerText still includes nav, ads, related-article widgets, comments
//   - Readability picks the highest-text-density subtree (the article) and
//     returns clean textContent, typically 5-20K chars for an article that
//     would be 100-300K of outerHTML
//   - No need for arbitrary character caps — the input is already small

// Run in the page's MAIN world. The Readability constructor expects a
// Document, so we operate on document.cloneNode(true) to keep the page's
// original DOM intact (Readability mutates).
//
// Turndown is also injected into the page world so it can use the real
// browser DOMParser / document.implementation to parse the article HTML.
//
// Pipeline:
//   1. Clone document, strip obvious noise
//   2. Readability → { title, byline, content (HTML), textContent }
//   3. Inline image URLs into textContent (so Markdown preserves them)
//   4. Turndown(content) → clean Markdown
//   5. Return { markdown (from text), imageCount, ... }
export function extractInPageWorld({ mode, htmlCap }) {
  if (typeof Readability === 'undefined' || typeof TurndownService === 'undefined') {
    // Diagnostic: report WHICH lib is missing (a real attach bug report on
    // pi.dev showed reader silently failing in auto mode and falling to DOM;
    // knowing whether Readability or Turndown is absent distinguishes an
    // injection failure from a parse failure).
    const missing = [];
    if (typeof Readability === 'undefined') missing.push('Readability');
    if (typeof TurndownService === 'undefined') missing.push('TurndownService');
    return { error: `page libs not loaded in page world (missing: ${missing.join(', ')})` };
  }

  // 1) selection is mode-independent
  const sel = window.getSelection ? String(window.getSelection() || '') : '';

  if (mode === 'selected') {
    return { selection: sel };
  }

  // 2) Mark CSS-hidden elements on the LIVE document before cloning --
  //    getComputedStyle needs rendering info a detached clone doesn't have.
  //    NOISE_SELECTORS below only catches [hidden]/[aria-hidden="true"]
  //    attributes; this catches the stylesheet-driven equivalents
  //    (display:none, visibility:hidden, opacity:0, font-size:0, or
  //    zero-dimension boxes) that a page can use to hide boilerplate --
  //    or an actual prompt-injection payload -- from a human reader while
  //    still feeding it to an LLM. Same threat model as the <template>/
  //    comment stripping below, just a CSS-based blind spot. Only checked
  //    on elements that actually carry text, to bound cost and avoid
  //    false-positives on empty containers awaiting JS hydration.
  const HIDDEN_MARK = 'data-browsa-hidden';
  const markedEls = [];
  // Declared OUTSIDE the try: both are consumed after it (un-marking the live
  // DOM and injecting the captured content into the clone).
  const EMBED_MARK = 'data-browsa-embed';
  const embeds = []; // { html, kind: 'shadow'|'iframe' }
  const embedEls = [];
  try {
    // Two-phase (2026-10-17): collect hidden candidates FIRST, then write the
    // attributes in one batch. The old loop interleaved setAttribute with the
    // next element's getComputedStyle/offsetWidth reads, so every write
    // invalidated the styles the next read needed (forced synchronous layout
    // per element on a large DOM). A hidden ANCESTOR also hid its whole
    // subtree, and every descendant then re-ran the same checks — skipped
    // here, since a marked ancestor already covers them.
    const hiddenEls = [];
    const candidates = document.body ? document.body.querySelectorAll('*') : [];
    let markedAncestor = null;
    // Embeds ride the SAME traversal (2026-10-17): this used to be a second
    // full querySelectorAll('*') walk of the live DOM, which on a large page
    // is the most expensive part of the pre-clone pass.
    const MAX_EMBEDS = 20;
    for (const el of candidates) {
      if (embeds.length < MAX_EMBEDS) {
        if (el.shadowRoot) {
          const t = (el.shadowRoot.textContent || '').trim();
          if (t.length > 40) {
            el.setAttribute(EMBED_MARK, String(embeds.length));
            embeds.push({ html: el.shadowRoot.innerHTML, kind: 'shadow' });
            embedEls.push(el);
          }
        } else if (el.tagName === 'IFRAME') {
          try {
            const body = el.contentDocument && el.contentDocument.body;
            const t = body ? (body.textContent || '').trim() : '';
            if (t.length > 40) {
              el.setAttribute(EMBED_MARK, String(embeds.length));
              embeds.push({ html: body.innerHTML, kind: 'iframe' });
              embedEls.push(el);
            }
          } catch (_) { /* cross-origin -- expected, skip */ }
        }
      }
      if (markedAncestor) {
        if (markedAncestor.contains(el)) continue;
        markedAncestor = null;
      }
      // Cheap text probe before any style/layout query (unchanged semantics:
      // textContent includes descendants, so a text-bearing container qualifies).
      if (!el.textContent || !el.textContent.trim()) continue;
      const cs = window.getComputedStyle(el);
      if (!cs) continue;
      // display:contents generates no box (offsetWidth/offsetHeight are 0 by
      // spec) while its children render normally. The zero-dimension clause
      // used to strip such a page wrapper whole: Readability then saw an empty
      // document and auto mode fell to DOM-tree (antmicro.com/platforms/renode,
      // 2026-12-18). Only that clause skips it; its text-bearing descendants
      // are judged one by one.
      const hidden = cs.display === 'none' || cs.visibility === 'hidden' ||
        parseFloat(cs.opacity) === 0 || parseFloat(cs.fontSize) === 0 ||
        (cs.display !== 'contents' && el.offsetWidth === 0 && el.offsetHeight === 0);
      if (hidden) {
        hiddenEls.push(el);
        markedAncestor = el;
      }
    }
    for (const el of hiddenEls) {
      el.setAttribute(HIDDEN_MARK, '1');
      markedEls.push(el);
    }
  } catch (_) {
    // ignore
  }

  // 2c) MathJax 3/4 CHTML renders every formula into an <mjx-container> whose
  //     visible glyphs are CSS pseudo-elements (no DOM text) and whose class
  //     carries MathJax's context-menu marker ("CtxtMenu_Attached_0").
  //     Readability's unlikelyCandidates regex matches "menu" (case
  //     insensitive), so it deletes the WHOLE container -- assistive MathML
  //     included -- and every formula silently vanished from reader output
  //     (2026-11-02 audit on lilianweng.github.io: 7/7 formulas lost, the
  //     prose was left with "in time: , , and ..." gaps). Harvest the
  //     original TeX from MathJax's runtime BEFORE cloning: the clone's
  //     containers are then rewritten into data-browsa-math spans (the same
  //     marker the arXiv LaTeXML path uses), which Readability keeps and the
  //     Turndown rule below passes through verbatim.
  //
  //     The harvest runs against the LIVE document (MathJax's MathDocument
  //     indexes the elements it actually typeset; a clone lookup returns
  //     nothing) and stickers each container with its own payload. The clone
  //     carries the attribute over, so the rewrite never depends on
  //     document-order indexes lining up -- a container that appears between
  //     the two passes simply has no payload and degrades below.
  const MATH_MARK = 'data-browsa-math-src';
  const markedMath = [];
  try {
    const mathDoc = window.MathJax && window.MathJax.startup && window.MathJax.startup.document;
    document.querySelectorAll('mjx-container').forEach((el) => {
      let tex = '';
      let display = el.getAttribute('display') === 'true';
      try {
        const items = mathDoc && typeof mathDoc.getMathItemsWithin === 'function'
          ? mathDoc.getMathItemsWithin(el) : null;
        const it = items && items[0];
        // inputJax.name !== 'tex' means the source was MathML/AsciiMath --
        // wrapping that in $…$ would hand the model raw XML, so let the
        // assistive-text fallback below handle those. MathJax 3 reports the
        // input jax name as 'TeX' (capitalized), so match case-insensitively.
        if (it && typeof it.math === 'string' && it.math.trim() &&
            (!it.inputJax || /^tex$/i.test(it.inputJax.name || ''))) {
          tex = it.math;
          // Keep the element-attribute fallback when a MathJax major stops
          // exposing .display on MathItem.
          if (typeof it.display === 'boolean') display = it.display;
        }
      } catch (_) {
        // API absent (MathJax 2 has no mjx-container, or MathJax not loaded)
      }
      let plain = '';
      if (!tex) {
        try {
          const am = el.querySelector('mjx-assistive-mml');
          // Collapse whitespace: a MathML serializer that pretty-prints would
          // otherwise inject newlines into the markdown line.
          plain = am ? (am.textContent || '').replace(/\s+/g, ' ').trim() : '';
        } catch (_) {
          // no assistive copy -- nothing to preserve
        }
      }
      el.setAttribute(MATH_MARK, JSON.stringify({ tex, display, plain }));
      markedMath.push(el);
    });
  } catch (_) {
    // MathJax absent or DOM hostile -- leave containers untouched
  }

  // Un-mark helper: the live page must NEVER be left mutated — whether the clone
  // succeeds or throws. Before 2026-11-03 cloneNode sat outside any try, so a
  // clone failure (超大 DOM 内存压力) skipped the cleanup below and leaked
  // data-browsa-* onto the live page; the next attach's clone inherited them and
  // NOISE_SELECTORS stripped still-visible elements as hidden.
  const unmarkLive = () => {
    try {
      markedEls.forEach((el) => el.removeAttribute(HIDDEN_MARK));
      embedEls.forEach((el) => el.removeAttribute(EMBED_MARK));
      markedMath.forEach((el) => el.removeAttribute(MATH_MARK));
    } catch (_) { /* ignore */ }
  };

  // 3) clone document so Readability's mutations don't affect the live page
  //    (the HIDDEN_MARK/EMBED_MARK/MATH_MARK attributes set above carry over
  //    onto the clone)
  let docClone;
  try {
    docClone = document.cloneNode(true);
  } catch (e) {
    unmarkLive(); // 克隆失败也不把标记留在活页面
    throw e;
  }

  // 3a) Rewrite the clone's MathJax containers from their own payload.
  //     Harvested TeX wins (verbatim $…$ / $$…$$); without it, the flattened
  //     assistive MathML text survives as plain content. A container that
  //     carries no payload (the harvest threw, or it appeared mid-flight)
  //     keeps its text but loses the class Readability treats as navigation --
  //     the same graceful degradation, without ever misassigning another
  //     container's formula to it.
  try {
    docClone.querySelectorAll('mjx-container').forEach((el) => {
      let m = null;
      try {
        m = JSON.parse(el.getAttribute(MATH_MARK) || 'null');
      } catch (_) {
        m = null;
      }
      if (!m) {
        el.removeAttribute('class');
        return;
      }
      const span = docClone.createElement('span');
      // The marker means "verbatim LaTeX" -- only the harvested-TeX path
      // gets it. The assistive-text fallback is plain prose, so Turndown
      // should still escape it (an unescaped _ would become emphasis).
      if (m.tex) span.setAttribute('data-browsa-math', '1');
      span.textContent = m.tex
        ? (m.display ? '$$' + m.tex + '$$' : '$' + m.tex + '$')
        : m.plain;
      el.replaceWith(span);
    });
  } catch (_) {
    // container rewrite failed -- same behavior as before this pass
  }

  // Un-mark the live document immediately -- the clone already has its own
  // copies of the attribute, so the live page must not be left mutated.
  unmarkLive();

  // Inject captured embed content into the clone BEFORE the NOISE_SELECTORS
  // strip below (which still removes bare <iframe> tags) -- this way the
  // injected content flows through the same noise/template/comment
  // stripping and Readability parsing as native page content.
  embeds.forEach((embed, i) => {
    const marked = docClone.querySelector(`[${EMBED_MARK}="${i}"]`);
    if (!marked) return;
    const div = docClone.createElement('div');
    div.innerHTML = embed.html;
    if (embed.kind === 'iframe') {
      // The iframe tag itself gets removed wholesale by NOISE_SELECTORS --
      // replace it with a plain div so the captured content survives.
      marked.replaceWith(div);
    } else {
      // Shadow-DOM host survives NOISE_SELECTORS -- append as a child so we
      // don't clobber any of the host's own light-DOM (e.g. slotted) content.
      marked.appendChild(div);
    }
  });

  // 3b) Responsive images often carry a low-res/placeholder `src` (lazy-load)
  //     with the real high-res candidates only in `srcset`. Turndown converts
  //     `<img>` using `src`, so without this the extracted Markdown can point
  //     at a blurry placeholder even though a much better URL was available.
  //     `w`/`x` descriptors are never mixed within one srcset per spec, so
  //     comparing raw parsed floats within one image's own candidate list is
  //     safe (even though "800w" and "2x" aren't cross-comparable in general).
  try {
    docClone.querySelectorAll('img[srcset]').forEach((img) => {
      const candidates = (img.getAttribute('srcset') || '').split(',').map((s) => s.trim()).filter(Boolean);
      let best = null, bestScore = -1;
      for (const c of candidates) {
        const [url, descriptor = ''] = c.split(/\s+/);
        const score = parseFloat(descriptor) || 0;
        if (url && score >= bestScore) { bestScore = score; best = url; }
      }
      if (best) img.setAttribute('src', best);
    });
  } catch (_) {
    // malformed srcset -- leave original src
  }

  // 3c) Lazy-load placeholders: WeChat 公众号 (and many CMS themes) render
  //     below-fold images as a 1x1 data:image/svg+xml spacer with the real
  //     URL parked in data-src until scroll. Turndown emits the spacer src,
  //     so below-fold figures extracted as multi-hundred-char data:-URI
  //     noise lines and never reached the [图N] image pipeline (2026-08-31
  //     user report: a WeChat article produced 7 placeholder lines while
  //     every real in-article figure was missed). Swap in the first
  //     absolute http(s) URL from the common lazy attributes -- only when
  //     the current src is empty or a data:/blob: placeholder, so normal
  //     images are never touched.
  try {
    docClone.querySelectorAll('img').forEach((img) => {
      const cur = (img.getAttribute('src') || '').trim();
      if (cur && !/^(?:data|blob):/i.test(cur)) return;
      for (const attr of ['data-src', 'data-original', 'data-lazy-src', 'data-lazy']) {
        const v = (img.getAttribute(attr) || '').trim();
        if (/^https?:\/\//i.test(v)) { img.setAttribute('src', v); break; }
      }
    });
  } catch (_) {
    // no data-src available -- leave placeholders as-is
  }

  // 4) pre-strip obvious noise. This is the recipe recommended in Mozilla's
  //    Readability docs: remove elements Readability can't classify.
  const NOISE_SELECTORS = [
    'script', 'style', 'noscript', 'iframe', 'canvas', 'video',
    // Inline SVG: never article content, but cloning + Readability-parsing a
    // page carrying huge inline SVGs (知乎 is the common case) is disproportionately
    // expensive. Stripped from the CLONE only — the live page is untouched.
    'svg',
    'header', 'footer', 'nav', 'aside',
    '.ad, .ads, .advert, .advertisement',
    '.cookie, .cookie-banner, #cookie, #cookie-banner',
    '.share, .social, .social-share',
    '.comments, #comments, .comment-section',
    '.related, .recommended, .suggestions',
    '.sidebar, .widget',
    '.lang-selector, .language, #language-selector',
    '.breadcrumbs, #breadcrumbs',
    '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]',
    '[aria-hidden="true"]', '[hidden]',
    `[${HIDDEN_MARK}]`
  ];
  try {
    docClone.querySelectorAll(NOISE_SELECTORS.join(',')).forEach((el) => el.remove());
  } catch (_) {
    // ignore selector errors
  }

  // Prompt-injection defensive pass: <template> content isn't live DOM but
  // its raw markup can still bias Readability's scoring, and HTML comments
  // occasionally carry hidden instructions meant for an LLM reading the page
  // (rather than a human viewing it). Both are safe to strip on this clone.
  try {
    docClone.querySelectorAll('template').forEach((el) => el.remove());
    const commentWalker = docClone.createTreeWalker(docClone, NodeFilter.SHOW_COMMENT);
    const comments = [];
    while (commentWalker.nextNode()) comments.push(commentWalker.currentNode);
    comments.forEach((c) => c.remove());
  } catch (_) {
    // ignore
  }

  // 4a) Image-wrapper class-weight rescue (2026-11-07). Readability's
  //     REGEXPS.negative includes "media", and _cleanConditionally deletes a
  //     <div> whose class weight is negative before it even counts its <img>.
  //     CMS wrappers like .dynamic_media/.media__image therefore lose the
  //     figure AND any caption inside the same block (Google Research's
  //     hypertension post was a live repro: 4/4 figures + one caption gone).
  //     Neutralize only the "media" token on nearby single-image wrapper
  //     ancestors in the CLONE; "meta" is deliberately NOT included because
  //     author/date cards use it far more often than figures.
  function rescueMediaWrappers(root) {
    const MEDIA_CLASS_RE = /(^|[\s_-])media([\s_-]|$)/i;
    const NON_CONTENT_WRAPPER_RE = /(^|[\s_-])(author|byline|avatar|profile|date|promo|related|sponsor|advert|share|social|comment|sidebar|nav|navbar|navigation|footer)([\s_-]|$)/i;
    const MIN_LABEL_CHARS = 8;
    const MAX_WRAPPER_TEXT_CHARS = 1200;
    const MAX_ANCESTOR_DEPTH = 6;
    const stripMediaTokens = (className) => {
      const kept = [];
      for (const token of className.split(/\s+/).filter(Boolean)) {
        if (!MEDIA_CLASS_RE.test(token)) {
          kept.push(token);
          continue;
        }
        const stripped = token.split(/[_-]+/).filter(Boolean)
          .filter((part) => !/^media$/i.test(part)).join('-');
        if (stripped) kept.push(stripped);
      }
      return kept;
    };
    for (const img of root.querySelectorAll('img[src]')) {
      const label = ((img.getAttribute('alt') || '') + ' ' + (img.getAttribute('title') || '')).trim();
      let hasCaption = !!img.closest('figure');
      let probe = img.parentElement;
      for (let depth = 0; probe && probe !== root.body && depth < MAX_ANCESTOR_DEPTH; depth++, probe = probe.parentElement) {
        if (probe.querySelector('figcaption, .caption, [class*="caption"]')) {
          hasCaption = true;
          break;
        }
      }
      if (label.length < MIN_LABEL_CHARS && !hasCaption) continue;
      let el = img.parentElement;
      for (let depth = 0; el && el !== root.body && depth < MAX_ANCESTOR_DEPTH; depth++, el = el.parentElement) {
        const cls = typeof el.className === 'string' ? el.className : '';
        const id = el.id || '';
        const wrapperKey = cls + ' ' + id;
        if (!MEDIA_CLASS_RE.test(wrapperKey)) continue;
        if (NON_CONTENT_WRAPPER_RE.test(wrapperKey)) continue;
        if (el.querySelectorAll('img').length > 1) continue;
        if ((el.textContent || '').length > MAX_WRAPPER_TEXT_CHARS) continue;
        const classTokens = cls.split(/\s+/).filter(Boolean);
        const keptClasses = stripMediaTokens(cls);
        if (keptClasses.join(' ') !== classTokens.join(' ')) {
          if (keptClasses.length) el.setAttribute('class', keptClasses.join(' '));
          else el.removeAttribute('class');
        }
        if (id && MEDIA_CLASS_RE.test(id)) el.removeAttribute('id');
      }
    }
  }
  try {
    rescueMediaWrappers(docClone);
  } catch (_) {
    // best-effort: a hostile DOM must not break extraction
  }

  let article = null;
  try {
    const reader = new Readability(docClone, {
      charThreshold: 500,    // Readability default; nav/footer stripping is done above
      keepClasses: false,
      debug: false
    });
    article = reader.parse();
  } catch (e) {
    return { error: 'Readability parse failed: ' + e.message };
  }

  if (!article || !article.textContent) {
    return { error: 'Readability returned no content (page may not be article-like)' };
  }

  // 4) Turndown handles <img> natively (turns into ![](url) Markdown), so we
  //    don't need to inject image URLs ourselves. We do count images so the
  //    UI can warn the user when the page is heavy on figures.
  //    Nested (not a module-level sibling) -- a real bug found while adding
  //    postProcessMarkdown below: chrome.scripting.executeScript's `func`
  //    injection only serializes the ONE function it's given (Function.
  //    toString() of just that function, re-evaluated in the page's own
  //    realm), so a call to a sibling top-level function like the old
  //    module-scope `countImages` throws ReferenceError in real Chrome the
  //    moment Readability actually succeeds -- it only appeared to work in
  //    this file's own tests because the test harness manually concatenated
  //    both function bodies into one vm context, something the real
  //    chrome.scripting.executeScript call never does.
  function countImages(contentHtml) {
    if (!contentHtml) return 0;
    try {
      const doc = new DOMParser().parseFromString(contentHtml, 'text/html');
      return doc.querySelectorAll('img').length;
    } catch (_) {
      return 0;
    }
  }
  const imageCount = countImages(article.content);

  // Academic pages (PMC/JATS/HighWire) put authors in
  // <meta name="citation_author">, which Readability does not read -- its
  // byline comes out null and the author line is lost (2026-10-24 audit).
  // Fall back to the citation meta when Readability has nothing; plain
  // commas keep the byline a one-line string. Institutions deliberately NOT
  // appended (byline is a one-liner in the attach chip).
  function collectCitationAuthors(d) {
    try {
      return Array.from(d.querySelectorAll('meta[name="citation_author"]'))
        .map((m) => (m.getAttribute('content') || '').trim())
        .filter(Boolean)
        .join(', ');
    } catch (_) {
      return '';
    }
  }

  // 5a) Table normalization (see the nested function's comment for why).
  //     Declared nested for the same executeScript-serialization reason as
  //     countImages / postProcessMarkdown above and below.
  function normalizeTablesForTurndown(contentHtml) {
    if (!contentHtml || contentHtml.indexOf('<table') === -1) return contentHtml;
    let tdoc;
    try {
      tdoc = new DOMParser().parseFromString(contentHtml, 'text/html');
    } catch (_) {
      return contentHtml;
    }
    let changed = false;
    for (const t of Array.from(tdoc.querySelectorAll('table'))) {
      // Nested tables travel inside their outer cell's innerHTML -- the
      // outer pass owns them.
      if (t.parentElement && t.parentElement.closest('table')) continue;
      const saved = t.cloneNode(true);
      try {
        if (!t.rows || !t.rows.length) continue;
        const probe = Array.from(t.querySelectorAll('td, th'));
        const hasBigSpan = probe.some((c) =>
          (parseInt(c.getAttribute('colspan') || '1', 10) || 1) > 1 ||
          (parseInt(c.getAttribute('rowspan') || '1', 10) || 1) > 1);
        const banded = t.querySelectorAll('tbody').length > 1;
        const hasColgroup = t.querySelector('colgroup') !== null;
        // Readability serializes its output without indentation, so a
        // newline inside a cell is real line-structure, not authoring
        // whitespace -- turndown-gfm emits broken tables for those.
        const multiline = probe.some((c) => /\n/.test(c.textContent));
        if (!hasBigSpan && !banded && !hasColgroup && !multiline) continue;

        t.querySelectorAll('colgroup, col').forEach((el) => el.remove());
        for (const cell of Array.from(t.querySelectorAll('td, th'))) {
          if (cell.getAttribute('colspan') === '1') cell.removeAttribute('colspan');
          if (cell.getAttribute('rowspan') === '1') cell.removeAttribute('rowspan');
          cell.innerHTML = cell.innerHTML.replace(/\s+/g, ' ').trim();
        }
        const tbodies = Array.from(t.querySelectorAll('tbody'));
        if (tbodies.length > 1) {
          const first = tbodies[0];
          for (let i = 1; i < tbodies.length; i++) {
            while (tbodies[i].firstChild) first.appendChild(tbodies[i].firstChild);
            tbodies[i].remove();
          }
        }

        // Group-header / footnote rows (exactly one cell) are lifted out as
        // bold paragraphs, splitting the table into clean uniform grids --
        // turndown-gfm otherwise turns a colspan header row into a
        // ragged single-column row that breaks the Markdown grid.
        const rowList = Array.from(t.rows);
        const headerRows = rowList.filter((tr) => tr.cells.length === 1);
        const dataRows = rowList.filter((tr) => tr.cells.length > 1);
        const colCount = dataRows.length ? dataRows[0].cells.length : 0;
        const hasResidualSpan = dataRows.some((tr) => Array.from(tr.cells).some((c) =>
          (parseInt(c.getAttribute('colspan') || '1', 10) || 1) > 1 ||
          (parseInt(c.getAttribute('rowspan') || '1', 10) || 1) > 1));
        // Block-level children would produce newlines inside GFM cells;
        // img/em/strong/span/a/sub/sup stay inline and are fine.
        const BLOCKISH = 'p,div,ul,ol,table,blockquote,pre,br,h1,h2,h3,h4,h5,h6';
        const hasBlockish = dataRows.some((tr) => Array.from(tr.cells).some((c) => c.querySelector(BLOCKISH)));
        if (dataRows.length === 0 || hasResidualSpan || hasBlockish ||
            dataRows.some((tr) => tr.cells.length !== colCount)) {
          t.replaceWith(saved);
          continue;
        }

        const frag = tdoc.createDocumentFragment();
        const caption = t.querySelector('caption');
        const capText = caption ? (caption.textContent || '').replace(/\s+/g, ' ').trim() : '';
        if (capText) {
          const capP = tdoc.createElement('p');
          capP.textContent = capText;
          frag.appendChild(capP);
        }
        // Walk rows in document order: a single-cell row closes the current
        // sub-table and emits its text as a bold paragraph, so each band
        // (PMC multi-campaign tables) keeps its header next to its rows.
        let currentRows = [];
        const flushRows = () => {
          if (!currentRows.length) return;
          const newTable = tdoc.createElement('table');
          const newBody = tdoc.createElement('tbody');
          for (const tr of currentRows) newBody.appendChild(tr);
          newTable.appendChild(newBody);
          frag.appendChild(newTable);
          currentRows = [];
        };
        for (const tr of rowList) {
          if (tr.cells.length === 1) {
            flushRows();
            const text = (tr.cells[0].textContent || '').replace(/\s+/g, ' ').trim();
            if (!text) continue;
            const p = tdoc.createElement('p');
            const strong = tdoc.createElement('strong');
            strong.textContent = text;
            p.appendChild(strong);
            frag.appendChild(p);
          } else {
            currentRows.push(tr);
          }
        }
        flushRows();
        t.replaceWith(frag);
        changed = true;
      } catch (_) {
        try { t.replaceWith(saved); } catch (_) { /* keep whatever state holds */ }
      }
    }
    return changed ? tdoc.body.innerHTML : contentHtml;
  }

  // 5) Turndown: HTML → Markdown
  let markdown;
  // Populated by postProcessMarkdown's citation-numbering step (if triggered)
  // and appended AFTER truncation below, never before -- appending it inside
  // postProcessMarkdown (pre-truncation) would let the hard htmlCap cut land
  // before reaching the References list on a long page, leaving dangling
  // ⟨N⟩ markers in the model's input with no way to resolve which URL they
  // refer to (exactly the long-page scenario this feature targets).
  let referencesBlock = '';
  try {
    const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
    // Optional GFM plugin (tables/strikethrough/task-lists) -- injected
    // alongside Turndown by ensureReadabilityInjected, but best-effort: if
    // it's missing for any reason, fall through to plain Turndown output
    // rather than erroring (see ensureReadabilityInjected's doc comment).
    if (typeof TurndownPluginGfm !== 'undefined' && TurndownPluginGfm.gfm) {
      td.use(TurndownPluginGfm.gfm);
    }
    // MathJax-harvested formulas (step 2c) must pass through VERBATIM:
    // turndown's text escaping would mangle the LaTeX (\frac → \\frac,
    // o_{i} → o\_{i}) exactly as in fetchArxivHtmlInPageWorld's rule, and a
    // formula the model cannot parse is barely better than the empty gap this
    // pass exists to fix.
    td.addRule('browsaMath', {
      filter: (node) => node.nodeName === 'SPAN' && node.hasAttribute && node.hasAttribute('data-browsa-math'),
      replacement: (content, node) => node.textContent || ''
    });
    // JATS/NCBI-style tables (colgroup, colspan band headers, multi-tbody
    // banding, indented cells) otherwise ride to the model as one raw
    // <table> HTML blob -- normalize them into clean grids first.
    let forTurndown = article.content;
    try {
      forTurndown = normalizeTablesForTurndown(article.content);
    } catch (_) {
      forTurndown = article.content;
    }
    markdown = td.turndown(forTurndown);
    // Markdown-level cleanup pass, applied after Turndown so it works on the
    // final text regardless of which HTML shape produced it. Declared as a
    // nested function (not a module-level sibling like countImages above) --
    // chrome.scripting.executeScript's `func` injection only serializes the
    // ONE function it's given (see the XHS/dom-similarity comments elsewhere
    // in this file for the same constraint), so a helper this function
    // depends on must live inside its own body to survive injection.
    function postProcessMarkdown(md) {
      if (!md) return md;
      // Inline base64 images bloat the char budget for nothing -- this is
      // plain text sent to the model, not a vision attachment, so the model
      // never "sees" the pixels either way, base64 or not.
      let out = md.replace(/(!\[.*?\])\(data:image\/[^)]*?;base64,[^)]*?\)/g, '$1(<image-removed>)');
      // URL-encoded / angle-bracketed forms (WeChat's 1x1 SVG spacer is
      // data:image/svg+xml,%3C… with \( \) escapes) slip past the base64
      // rule above -- collapse any STANDALONE line that is just one
      // data:/blob: image. Lines where an image is inline within text are
      // left alone (vanishingly rare, and the alt text there may matter).
      out = out.split(/\r?\n/).map((line) => {
        const m = /^\s*!\[([^\]]*)\]\(\s*<?(?:data|blob):/.exec(line);
        return m ? `![${m[1]}](<image-removed>)` : line;
      }).join('\n');
      // "Skip to Content" a11y anchors are boilerplate present on the vast
      // majority of CMS/framework themes -- pure noise for an LLM reader.
      out = out.replace(/\[skip(?: to)? (?:the )?(?:main )?content\]\([^)]*\)\n*/gi, '');
      // A link whose visible text spans multiple lines breaks Markdown's
      // single-line [text](url) syntax -- escape the inner newlines.
      out = out.replace(/\[([^\]]*\n[^\]]*)\]\(([^)]+)\)/g, (m, text, url) => `[${text.replace(/\n/g, '\\\n')}](${url})`);
      // SPA-embedded JSON state/config blobs (LinkedIn, Facebook, and similar
      // component-driven sites leave large JSON-object blobs sitting inside
      // otherwise-readable DOM text) bloat the char budget with data the
      // model can't meaningfully use. Ported from browser-use's
      // _preprocess_markdown_content: size-gated regexes (avoids stripping
      // small legitimate inline JSON examples) plus a per-line JSON.parse
      // sanity check before dropping a long line that merely starts with an
      // opening brace or bracket -- a prefix check alone isn't enough since
      // markdown links/images also start with an opening bracket.
      // 2026-11-03: these three regexes used to spell every brace as \x7B/\x7D and
      // read the opening brace through charCodeAt, because the test harness that
      // extracts this function's body counted braces character by character with
      // no awareness of literals — a harness bug that had been pushed into the
      // product. The harness now masks literals before counting, so the source is
      // readable again (and a future string containing '}' cannot silently
      // truncate an extracted body).
      out = out.replace(/`\{["\w][\s\S]{100,}?\}`/g, ''); // JSON inside a code span
      out = out.replace(/\{"\$type":[\s\S]{100,}?\}/g, ''); // JSON with a $type field (common SPA pattern)
      out = out.replace(/\{"[^"]{5,}":\{[\s\S]{100,}?\}/g, ''); // nested JSON objects
      out = out.split('\n').filter((line) => {
        const t = line.trim();
        const first = t.charCodeAt(0);
        if (t.length <= 100 || (first !== 0x7B && first !== 0x5B)) return true;
        try { JSON.parse(t); return false; } catch (_) { return true; }
      }).join('\n');
      // Link-to-citation numbering (ported from auditing crawl4ai's
      // convert_links_to_citations): on link-dense pages, replacing
      // [text](https://long-url...) with text⟨N⟩ and appending a
      // References section significantly cuts token usage (URLs don't repeat
      // inline, just appear once in the footer list). Only applied when
      // unique URL count >= 6 -- pages with a handful of links are left
      // untouched since the overhead (added markers + a References header)
      // is not worth the small savings.
      // Unicode angle brackets ⟨/⟩ used rather than <N> (which
      // DOMPurify would strip if this text ever went through a renderer) or
      // [N] (which could be confused with Markdown link syntax).
      // Negative lookbehind (?<!!) excludes image syntax ![alt](url).
      // (?!\!) additionally excludes links whose TEXT starts with "!" --
      // real-Chrome Readability keeps <a href=landing><img src=figure></a>
      // wrappers, turndown emits [![Figure N:](figure.jpg)](landing), and
      // rewriting that OUTER link replaces the figure URL with the landing
      // page, so every figure degrades to an HTML page and the [图N] image
      // pipeline loses all pixels (2026-10-25 live-Chrome PMC regression
      // report; jsdom never showed it because its Readability drops the
      // wrapper).
      const LINK_RE = /(?<!!)\[(?!\!)([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
      const urlIndex = new Map();
      let linkMatch;
      while ((linkMatch = LINK_RE.exec(out)) !== null) {
        if (!urlIndex.has(linkMatch[2])) urlIndex.set(linkMatch[2], urlIndex.size + 1);
      }
      if (urlIndex.size >= 6) {
        LINK_RE.lastIndex = 0;
        out = out.replace(LINK_RE, (_, text, url) => text + '⟨' + urlIndex.get(url) + '⟩');
        const refLines = ['\n\n## References'];
        for (const [url, n] of urlIndex) refLines.push('[' + n + '] ' + url);
        referencesBlock = refLines.join('\n');
      }
      return out;
    }
    markdown = postProcessMarkdown(markdown);
    console.log('browsa: turndown output length', markdown.length, 'chars (from', article.content.length, 'bytes HTML)');
  } catch (e) {
    console.warn('browsa: turndown failed, falling back to textContent', e);
    markdown = article.textContent.trim();
  }

  // 6) Strip zero-width/control characters the page may carry to hide
  //    prompt-injection text from a human reader while still reaching the
  //    LLM (concept ported from Scrapling's AI-facing sanitization pass;
  //    logic mirrors lib/dom-similarity.js's cleanText, duplicated here
  //    since MAIN-world injected functions can't import that module).
  //    Also strips UNPAIRED UTF-16 surrogates (ported from auditing
  //    browser-use's sanitize_surrogates) -- real-world pages sometimes leak
  //    broken emoji/symbol encodings as lone surrogate code units, which can
  //    break JSON encoding of the request body or get rejected by a provider.
  //    Must only remove surrogates that AREN'T part of a valid pair, or real
  //    emoji/astral characters (which are exactly a valid high+low pair)
  //    would be silently destroyed too.
  markdown = markdown
    .replace(new RegExp("[\\u200B\\u200C\\u200D\\u2060\\uFEFF]", "g"), "")
    .replace(new RegExp("[\\u0000-\\u0008\\u000B-\\u001F\\u007F-\\u009F]", "g"), "")
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");

  // 7) Apply the hard cap. Markdown is denser than HTML, so 1M chars is
  //    well past the practical limit for any modern LLM.
  // findSafeCutPoint avoids slicing inside a fenced code block or on a table
  // row line. Inlined here (not imported from lib/markdown-chunker.js) because
  // chrome.scripting.executeScript's `func` injection only serializes the ONE
  // given function -- any module-level sibling would throw ReferenceError in
  // the page's realm (same countImages/postProcessMarkdown lesson). Braces and
  // backtick chars use hex escapes to keep this function's raw source text
  // brace-balanced for test/page-extractor.test.mjs's loadSiblingFn.
  function findSafeCutPoint(txt, cap) {
    if (!txt || cap >= txt.length) return cap;
    var lastSafe = -1;
    var inFence = false;
    var pos = 0;
    while (pos < cap) {
      var nl = txt.indexOf('\n', pos);
      var lineEnd = nl === -1 ? txt.length : nl;
      if (lineEnd > cap) break;
      var ls = pos;
      var t0 = txt[ls]; var t1 = txt[ls + 1]; var t2 = txt[ls + 2];
      var isFence = (t0 === '\x60' && t1 === '\x60' && t2 === '\x60') ||
                   (t0 === '\x7e' && t1 === '\x7e' && t2 === '\x7e');
      if (isFence) inFence = !inFence;
      var isTable = t0 === '\x7c';
      if (!inFence && !isTable && nl !== -1 && nl <= cap) lastSafe = nl;
      if (nl === -1) break;
      pos = nl + 1;
    }
    return lastSafe > 0 ? lastSafe : cap;
  }
  const wasCapped = markdown.length > htmlCap;
  const finalText = wasCapped
    ? markdown.slice(0, findSafeCutPoint(markdown, htmlCap)) + `\n\n[... truncated at ${htmlCap} chars ...]` + referencesBlock
    : markdown + referencesBlock;

  return {
    text: finalText,
    format: 'markdown',
    rawTextLength: markdown.length,
    wasCapped,
    articleTitle: article.title || '',
    articleExcerpt: article.excerpt || '',
    articleByline: article.byline || collectCitationAuthors(docClone) || '',
    articleSiteName: article.siteName || '',
    imageCount,
    // HighWire 平台（biorxiv/medrxiv 及其期刊）把表格预渲染成 GIF 图片、
    // 藏在 XHR expansion 端点后——主 DOM 只有 [data-table-url] 占位和
    // caption。计数在此（同步、零成本），background 见 >0 才发起第二次
    // executeScript 去 fetchHighwireTablesInPageWorld；普通站点恒 0。
    highwireTableCount: document.querySelectorAll('[data-table-url]').length,
    selection: sel,
    limitHint: markdown.length > 300_000
      ? `⚠ Page content is large (~${Math.round(markdown.length/1000)}K chars). The LLM may not see everything. Use Selection mode.`
      : null
  };
}

// HighWire 表格适配（biorxiv/medrxiv 及其期刊，2026-10-25）：在页面 MAIN world
// 内对每个 [data-table-url] 占位 fetch HighWire 的 expansion 端点（同源、带页面
// cookie，匿名可取），从响应片段里提取表格图片 URL（HighWire 把表格预渲染成
// GIF；真 HTML 表格出现时也认）。返回 {alt, imageUrl} 列表——background 把它们
// 以 ![alt](url) 追加进 reader 文本，走既有 [图N] 管线变成 vision 附件；
// alt 携带 "Table N: 标题"（主 DOM caption 提取），模型文本面可读。
// 全程 fail-open：无占位/fetch 失败/无图 → 该表格跳过。上限 8 个表格。
export async function fetchHighwireTablesInPageWorld() {
  const nodes = Array.from(document.querySelectorAll('[data-table-url]')).slice(0, 8);
  const out = [];
  for (const el of nodes) {
    try {
      const rel = el.getAttribute('data-table-url') || '';
      if (!rel) continue;
      const abs = new URL(rel, location.href).href;
      // 占位 <a> 在表格块（id="T1" 等）内；caption 与编号都在块上。
      const host = el.closest('[id]');
      const tableId = host && /^T\d+$/.test(host.id || '') ? host.id : '';
      let alt = '';
      if (host) {
        const label = host.querySelector('.table-label');
        const title = host.querySelector('.caption-title');
        const labelTxt = label ? label.textContent.trim().replace(/\s+/g, ' ') : '';
        const titleTxt = title ? title.textContent.trim().replace(/\s+/g, ' ') : '';
        alt = (labelTxt + ' ' + titleTxt).trim();
      }
      if (!alt) alt = tableId ? 'Table ' + tableId.slice(1) : 'Table';
      const res = await fetch(abs, { credentials: 'include' });
      if (!res.ok) continue;
      const html = await res.text();
      const doc = new DOMParser().parseFromString(html, 'text/html');
      if (doc.querySelector('table')) continue; // 真 HTML 表格走表格规范化管线，不在此注入
      // expansion 片段里的表格图自己也带 1x1 data: gif 懒加载占位（HighWire
      // 里外都是懒加载）——真图在 data-src 系属性里，与 reader 管线 3c 同款补救。
      const imgs = Array.from(doc.querySelectorAll('img'));
      const img = imgs.find((el) => el.classList.contains('fragment-table')) || imgs[0];
      if (!img) continue;
      let src = img.getAttribute('src') || '';
      if (!src || /^(?:data|blob):/i.test(src)) {
        for (const attr of ['data-src', 'data-original', 'data-lazy-src', 'data-lazy']) {
          const v = (img.getAttribute(attr) || '').trim();
          if (/^https?:\/\//i.test(v)) { src = v; break; }
        }
      }
      if (!src || /^(?:data|blob):/i.test(src)) continue;
      const imageUrl = new URL(src, abs).href;
      out.push({ tableId, alt, imageUrl });
    } catch (_) { /* per-table fail-open */ }
  }
  return out;
}

// ── arXiv /html/ full-text redirect (2026-10-25) ─────────────────────────────
// arxiv.org/abs/<id> pages carry only the abstract; arXiv generates LaTeXML
// HTML5 full text at /html/<id> for ~97% of new TeX submissions (real HTML
// tables, LaTeX in <annotation encoding="application/x-tex">, figures).
// reader/auto extraction on an abs page redirects there, fail-open to the
// plain abs page when HTML is missing (old preprints 404) or the fetch fails.
export function arxivAbsIdFromUrl(url) {
  const m = /^https?:\/\/(?:www\.)?arxiv\.org\/abs\/([^\s?#]+)/.exec(url || '');
  return m ? m[1] : null;
}

// Runs in the page's MAIN world (vendor Readability/Turndown/GFM already
// injected by ensureReadabilityInjected; same-origin is irrelevant since
// arxiv.org/html and arxiv.org/abs share the origin). Self-contained per the
// executeScript serialization constraint.
//
// LaTeXML markup specifics handled here:
//  - display formulas are typeset as <table class="ltx_eqn_…"> layout grids
//    (pad cells + equation + "(1)" tag) -- they must NOT become markdown
//    tables; the <math> inside is converted first, then the layout table
//    collapses to a paragraph.
//  - every <math> carries <annotation encoding="application/x-tex"> with the
//    original LaTeX (fallback: alttext attribute). Inline math -> $…$,
//    display math -> $$…$$.
//  - data tables (<table class="ltx_tabular">) use rowspan/colspan (13 rowspans
//    on the sample paper) -- spans are EXPANDED by cell duplication so GFM can
//    grid-ify; row-header th rows become the markdown header row.
//  - figure <img> src is relative to the /html/<id> URL -- absolutized.
export async function fetchArxivHtmlInPageWorld(absUrl) {
  const idMatch = /\/abs\/([^\s?#]+)/.exec(absUrl || '');
  if (!idMatch) return { error: 'not an arxiv abs url' };
  const htmlUrl = 'https://arxiv.org/html/' + idMatch[1];
  let html;
  try {
    const res = await fetch(htmlUrl, { credentials: 'include' });
    if (!res.ok) return { error: 'no html version (status ' + res.status + ')' };
    html = await res.text();
  } catch (e) {
    return { error: 'fetch failed: ' + e.message };
  }
  const doc = new DOMParser().parseFromString(html, 'text/html');
  if (!doc.querySelector('main, .ltx_page_content, section.ltx_intro') || !doc.querySelector('math, .ltx_tabular, figure')) {
    return { error: 'html version looks like an error page' };
  }
  try {
    doc.querySelectorAll('script, style, noscript, header, footer, nav, aside').forEach((el) => el.remove());
    // Math: annotation LaTeX -> $ / $$ spans (also inside eqn layout tables).
    doc.querySelectorAll('math').forEach((mathEl) => {
      const ann = mathEl.querySelector('annotation[encoding="application/x-tex"]');
      const tex = (ann ? ann.textContent : '') || mathEl.getAttribute('alttext') || '';
      if (!tex.trim()) return;
      const display = mathEl.getAttribute('display') === 'block' || mathEl.closest('.ltx_disp_equation, .ltx_equation') !== null;
      const span = doc.createElement('span');
      // data attribute, NOT a class: Readability runs with keepClasses:false
      // and would strip the marker before the turndown rule sees it.
      span.setAttribute('data-browsa-math', '1');
      span.textContent = display ? '$$' + tex + '$$' : '$' + tex + '$';
      mathEl.replaceWith(span);
    });
    // Equation layout tables: collapse to a paragraph. Math spans must move
    // INTO the paragraph as nodes (textContent concatenation would strip the
    // data-browsa-math marker and let turndown escape the LaTeX).
    doc.querySelectorAll('table').forEach((t) => {
      if (t.querySelector('.ltx_eqn_cell, .ltx_equation')) {
        const p = doc.createElement('p');
        t.querySelectorAll('span[data-browsa-math]').forEach((sp) => {
          p.appendChild(sp);
          p.appendChild(doc.createTextNode(' '));
        });
        const tag = t.querySelector('.ltx_tag');
        if (tag) p.appendChild(doc.createTextNode(tag.textContent.trim()));
        if (!p.childNodes.length) p.textContent = (t.textContent || '').replace(/\s+/g, ' ').trim();
        t.replaceWith(p);
      }
    });
    // Figure/plot src absolutization (relative to the /html/<id> URL).
    doc.querySelectorAll('img[src]').forEach((img) => {
      try { img.setAttribute('src', new URL(img.getAttribute('src'), htmlUrl).href); } catch (_) { /* leave */ }
    });
    // Data tables: expand rowspan/colspan by cell duplication so the GFM
    // grid conversion sees a uniform matrix.
    doc.querySelectorAll('table').forEach((t) => {
      const rows = Array.from(t.querySelectorAll('tr'));
      if (!rows.length) return;
      const grid = [];
      for (let r = 0; r < rows.length; r++) {
        if (!grid[r]) grid[r] = [];
        let c = 0;
        for (const cell of Array.from(rows[r].cells)) {
          while (grid[r][c] !== undefined) c++;
          const cs = parseInt(cell.getAttribute('colspan') || '1', 10) || 1;
          const rs = parseInt(cell.getAttribute('rowspan') || '1', 10) || 1;
          const txt = (cell.textContent || '').replace(/\s+/g, ' ').trim();
          for (let dr = 0; dr < rs; dr++) {
            for (let dc = 0; dc < cs; dc++) {
              if (!grid[r + dr]) grid[r + dr] = [];
              grid[r + dr][c + dc] = txt;
            }
          }
          c += cs;
        }
      }
      if (!grid.length) return;
      const width = Math.max.apply(null, grid.map((row) => row.length));
      const newT = doc.createElement('table');
      // First row becomes a real thead/th header -- turndown-gfm's table rule
      // only emits a markdown grid when the table has a thead; all-<td>
      // tables pass through as raw HTML (live arXiv sample).
      const head = doc.createElement('thead');
      const headTr = doc.createElement('tr');
      for (let c = 0; c < width; c++) {
        const th = doc.createElement('th');
        th.textContent = grid[0][c] === undefined ? '' : grid[0][c];
        headTr.appendChild(th);
      }
      head.appendChild(headTr);
      newT.appendChild(head);
      const tb = doc.createElement('tbody');
      for (let r = 1; r < grid.length; r++) {
        const row = grid[r];
        const tr = doc.createElement('tr');
        for (let c = 0; c < width; c++) {
          const td = doc.createElement('td');
          td.textContent = row[c] === undefined ? '' : row[c];
          tr.appendChild(td);
        }
        tb.appendChild(tr);
      }
      newT.appendChild(tb);
      t.replaceWith(newT);
    });
    const reader = new Readability(doc.cloneNode(true), { charThreshold: 500, keepClasses: false, debug: false });
    const article = reader.parse();
    if (!article || !article.textContent || article.textContent.length < 300) {
      return { error: 'readability produced nothing usable' };
    }
    const td2 = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
    if (typeof TurndownPluginGfm !== 'undefined' && TurndownPluginGfm.gfm) td2.use(TurndownPluginGfm.gfm);
    // Math spans must pass through VERBATIM: turndown's text escaping would
    // mangle LaTeX (\frac → \\frac, o_{i} → o\_{i}) and break the model's
    // reading of the formula. A custom rule's replacement string is emitted
    // unescaped.
    td2.addRule('browsaMath', {
      filter: (node) => node.nodeName === 'SPAN' && node.hasAttribute && node.hasAttribute('data-browsa-math'),
      replacement: (content, node) => node.textContent || ''
    });
    const markdown = td2.turndown(article.content);
    // Citation numbering (condensed port of extractInPageWorld's
    // postProcessMarkdown step -- LaTeXML output is clean, no base64/JSON
    // noise to strip): external links become ⟨N⟩ + a References footer.
    // The (?!\!) guard excludes nested image links ([![Figure…](fig) →
    // landing) so figure URLs keep reaching the [图N] pipeline -- the same
    // live-Chrome regression the PMC path hit on 2026-10-25.
    let finalText = markdown;
    {
      const LINK_RE = /(?<!!)\[(?!\!)([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
      const urlIndex = new Map();
      let lm;
      while ((lm = LINK_RE.exec(markdown)) !== null) {
        if (!urlIndex.has(lm[2])) urlIndex.set(lm[2], urlIndex.size + 1);
      }
      if (urlIndex.size >= 6) {
        LINK_RE.lastIndex = 0;
        const replaced = markdown.replace(LINK_RE, (_, text, url) => text + '⟨' + urlIndex.get(url) + '⟩');
        const refLines = ['\n\n## References'];
        for (const [url, n] of urlIndex) refLines.push('[' + n + '] ' + url);
        finalText = replaced + refLines.join('\n');
      }
    }
    let byline = '';
    try {
      byline = Array.from(doc.querySelectorAll('meta[name="citation_author"]'))
        .map((m2) => (m2.getAttribute('content') || '').trim())
        .filter(Boolean)
        .join(', ');
    } catch (_) { /* no meta -- fine */ }
    return { text: finalText, articleTitle: article.title || '', articleByline: byline };
  } catch (e) {
    return { error: 'arxiv html pipeline failed: ' + e.message };
  }
}

// SW-side helper: run the /html/ redirect in-tab; null keeps the plain abs
// cascade. Typed threshold mirrors AUTO_JINA_MIN_CHARS intent: a conversion
// error page must not win over the abs page's abstract.
async function tryArxivHtmlFallback(tab, meta, mode) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: fetchArxivHtmlInPageWorld,
      args: [meta.url],
      world: 'MAIN'
    });
    const out = res?.result;
    if (!out || out.error || (out.text || '').length < 500) return null;
    console.log(`browsa: arxiv — using /html/ full text (${(out.text || '').length} chars)`);
    return {
      meta,
      mode: 'reader',
      autoMode: mode === 'auto' ? 'arxiv-html' : undefined,
      arxivHtml: true,
      text: out.text,
      articleTitle: out.articleTitle || meta.title || '',
      truncated: { rawTextLength: (out.text || '').length, textLength: (out.text || '').length, wasCapped: false }
    };
  } catch (_) {
    return null; // fail-open to the abs page cascade
  }
}

// DOM tree extraction mode: produces a structured, indexed summary of the
// page's visible DOM — better than "full" for SPA/app pages where Readability
// returns nothing useful (dashboards, github, figma, etc.).
//
// Output format (LLM-friendly):
//   # Heading text           ← h1-h6 as markdown headers
//   Paragraph text…          ← p / li / td text nodes
//   [0]<a> Link label → /path  ← interactive elements with numeric index
//   [1]<button> Submit
//
// Interactive elements are indexed so the user can refer to them by number.
// Container elements (div, section…) are traversed without emitting a line.
export function extractDomTreeInPageWorld({ htmlCap, query }) {
  const sel = window.getSelection ? String(window.getSelection() || '') : '';

  const SKIP = new Set(['script','style','noscript','head','meta','link',
    'svg','path','defs','symbol','use','g','circle','rect','polygon',
    'canvas','video','audio','iframe','template','slot','picture']);
  const HEADINGS = new Set(['h1','h2','h3','h4','h5','h6']);
  const INTERACTIVE = new Set(['a','button','input','select','textarea','summary']);
  const TEXTBLOCK = new Set(['p','li','td','th','dt','dd','caption','blockquote',
    'pre','figcaption','label','time']);

  let idx = 0;
  const lines = [];

  function isHidden(el) {
    try {
      const s = window.getComputedStyle(el);
      if (s.display === 'none' || s.visibility === 'hidden') return true;
    } catch (_) {}
    return el.hidden === true;
  }

  // Site chrome (navigation, sidebars, page/site header+footer, the right-hand
  // "on this page" TOC on docs sites) is pure noise to an LLM reader -- it
  // repeats on every page of the site and crowds out the actual content. Reader
  // mode (extractInPageWorld) strips exactly these tags/roles/attrs via
  // NOISE_SELECTORS; DOM-tree mode was the one path that dumped them all,
  // which is what makes a docs-page attach come back as a wall of menu links
  // (real user report: pi.dev/docs/latest/settings attached via 📎 came back as
  // the full nav/sidebar/"On this page"/footer dump instead of the article).
  // Mirroring reader mode's structural selectors here keeps the two modes'
  // noise handling consistent. Nested helper (not a module-level sibling) per
  // the MAIN-world chrome.scripting.executeScript constraint. `hidden` is
  // already covered by isHidden() above; `aria-hidden="true"` is not.
  function isChromeNoise(el) {
    const t = el.tagName.toLowerCase();
    if (t === 'nav' || t === 'header' || t === 'footer' || t === 'aside') return true;
    const role = (el.getAttribute && el.getAttribute('role')) || '';
    if (role === 'navigation' || role === 'banner' || role === 'contentinfo' ||
        role === 'complementary' || role === 'search') return true;
    // A collapsible <details>/<summary> disclosure that wraps navigation chrome
    // (a mobile nav panel, a "On this page" TOC drawer) is itself chrome -- its
    // <summary> label AND any nav-section heading text inside (pi.dev renders
    // its mobile sidebar/TOC this way, as <details class="docs-mobile-*">
    // siblings OUTSIDE the <aside> rails, with a <p class="docs-mobile-nav-
    // heading">On this page</p> label beside the <nav>) would otherwise leak
    // bare "Navigation / Documentation / On this page" labels into the
    // extraction even though the <nav> they wrap is stripped. A legit FAQ
    // accordion (<details><summary>Question</summary><p>Answer</p></details>)
    // has no <nav>/<aside>/etc. descendant and is untouched. One querySelector
    // per details, bounded (details are rare, subtrees are small).
    if (t === 'details') {
      if (el.querySelector('nav, aside, header, footer, [role="navigation"], [role="banner"], [role="contentinfo"], [role="complementary"], [role="search"]')) {
        return true;
      }
    }
    return (el.getAttribute && el.getAttribute('aria-hidden')) === 'true';
  }

  function compress(text) {
    // Also strips zero-width/control chars a page may use to hide
    // prompt-injection text from a human reader (see extractInPageWorld's
    // matching pass; lib/dom-similarity.js's cleanText is the tested source
    // of truth for this logic, duplicated here since MAIN-world injected
    // functions can't import that module). Also strips unpaired UTF-16
    // surrogates -- see extractInPageWorld's matching comment for why the
    // regex must be pair-aware (real emoji/astral chars are valid pairs).
    return (text || '')
      .replace(new RegExp("[\\u200B\\u200C\\u200D\\u2060\\uFEFF]", "g"), "")
      .replace(new RegExp("[\\u0000-\\u0008\\u000B-\\u001F\\u007F-\\u009F]", "g"), "")
      .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
      .replace(/\s+/g, ' ').trim();
  }

  function shortText(el, max) {
    const t = compress(el.textContent);
    return t.length > max ? t.slice(0, max) + '…' : t;
  }

  function getLabel(el) {
    return compress(
      el.getAttribute('aria-label') ||
      el.getAttribute('title') ||
      el.getAttribute('placeholder') ||
      el.getAttribute('alt') ||
      el.textContent || el.tagName
    ).slice(0, 120);
  }

  // Repeated-structure detection: a lightweight heuristic (tag + primary
  // class token) to spot sibling elements that are "the same kind of thing
  // repeated" — product cards, comment rows, search results. Without this,
  // walk()'s per-tag line emission scatters a single item's title/price/link
  // across separate lines with nothing tying them together, and the LLM
  // can't tell where one item ends and the next begins. Concept: give each
  // detected item a numbered boundary marker so its fields stay grouped.
  function fingerprint(el) {
    const cls = (el.className && typeof el.className === 'string')
      ? el.className.trim().split(/\s+/)[0] || ''
      : '';
    return el.tagName.toLowerCase() + '|' + cls;
  }

  /** Returns the dominant group of >=3 structurally-similar children, or null. */
  function findRepeatedGroup(children) {
    const groups = new Map();
    for (const child of children) {
      const fp = fingerprint(child);
      if (!groups.has(fp)) groups.set(fp, []);
      groups.get(fp).push(child);
    }
    let dominant = null;
    for (const grp of groups.values()) {
      if (grp.length >= 3 && (!dominant || grp.length > dominant.length)) dominant = grp;
    }
    // Require the dominant group to make up most of this container's visible
    // children — otherwise a handful of similarly-tagged nav buttons among
    // mostly-unrelated content would get spuriously numbered.
    if (dominant && dominant.length >= 3 && dominant.length >= children.length * 0.6) {
      return dominant;
    }
    return null;
  }

  // BM25 relevance scoring over character bigrams (ported from auditing
  // crawl4ai's BM25ContentFilter). Nested here (not a module-level sibling)
  // per the MAIN-world chrome.scripting.executeScript constraint: only this
  // function's own body is serialized on injection, never sibling top-level
  // declarations. Bigram tokens (not crawl4ai's whitespace-split + stemmed
  // words) are used as BM25's "terms" -- CJK text has no word-boundary
  // whitespace, and this reuses the same bigram technique already duplicated
  // elsewhere in this file (lib/dom-similarity.js's stringRatio, the XHS
  // anchor-relocation code) rather than needing a stemmer/tokenizer dependency.
  // Unlike the plain Dice-coefficient cosine this replaces, proper BM25 term
  // frequency + document-length normalization + inverse-document-frequency
  // weighting rewards items that are distinctively about the query rather
  // than merely containing common bigrams, and doesn't need a stemmer since
  // bigrams sidestep morphology entirely.
  function tokenizeBigrams(s) {
    const str = String(s).toLowerCase();
    const tokens = [];
    for (let i = 0; i < str.length - 1; i++) tokens.push(str.slice(i, i + 2));
    if (tokens.length === 0 && str.length > 0) tokens.push(str);
    return tokens;
  }

  // Computes BM25 scores for `texts` (the CURRENT repeated-group's items,
  // treated as the whole corpus -- N = group size, not the whole page) against
  // `queryText`. k1/b are the standard Okapi BM25 defaults.
  function bm25ScoreItems(texts, queryText) {
    const qTokens = tokenizeBigrams(queryText);
    if (qTokens.length === 0) return texts.map(() => 0);
    const docs = texts.map(tokenizeBigrams);
    const N = docs.length;
    const avgdl = docs.reduce((s, d) => s + d.length, 0) / (N || 1);
    const df = new Map();
    for (const d of docs) {
      for (const tok of new Set(d)) df.set(tok, (df.get(tok) || 0) + 1);
    }
    const k1 = 1.5;
    const b = 0.75;
    const idf = new Map();
    for (const qt of new Set(qTokens)) {
      const n = df.get(qt) || 0;
      idf.set(qt, Math.log(1 + (N - n + 0.5) / (n + 0.5)));
    }
    return docs.map((d) => {
      const dl = d.length;
      const tf = new Map();
      for (const tok of d) tf.set(tok, (tf.get(tok) || 0) + 1);
      let score = 0;
      for (const qt of new Set(qTokens)) {
        const f = tf.get(qt) || 0;
        if (f === 0) continue;
        const denom = f + k1 * (1 - b + b * (dl / (avgdl || 1)));
        score += (idf.get(qt) || 0) * (f * (k1 + 1)) / (denom || 1);
      }
      return score;
    });
  }

  // Gentle multiplier for items whose dominant heading is h1-h6 -- much
  // gentler than crawl4ai's page-wide h1x5 weighting, since repeated-group
  // items are all the same type of thing (e.g. product cards), not a mixed
  // document tree where an h1 is structurally far more important than a div.
  function tagPriorityWeight(el) {
    const h = el.querySelector && el.querySelector('h1,h2,h3,h4,h5,h6');
    if (!h) return 1.0;
    const weights = { h1: 1.5, h2: 1.35, h3: 1.2, h4: 1.1, h5: 1.1, h6: 1.1 };
    return weights[h.tagName.toLowerCase()] || 1.0;
  }

  function walk(el, depth) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return;
    const tag = el.tagName.toLowerCase();

    // Same-origin iframes are otherwise pure noise (SKIP below), but their
    // body content is real page content the LLM would silently never see.
    // Cross-origin access throws/returns null depending on engine — expected,
    // just fall through to the normal skip in that case.
    if (tag === 'iframe') {
      try {
        const body = el.contentDocument && el.contentDocument.body;
        if (body && (body.textContent || '').trim().length > 40) {
          walk(body, depth + 1);
        }
      } catch (_) { /* cross-origin — expected, skip */ }
      return;
    }

    if (SKIP.has(tag)) return;
    if (isHidden(el)) return;
    if (isChromeNoise(el)) return;

    // Open shadow roots are a separate tree from el's light DOM — el's own
    // textContent never includes shadow content, so recursing here can't
    // double-count text. Runs regardless of which branch below el falls
    // into, since several of them return early.
    if (el.shadowRoot) {
      for (const child of el.shadowRoot.children) walk(child, depth + 1);
    }

    const indent = '  '.repeat(Math.min(depth, 6));

    if (HEADINGS.has(tag)) {
      const t = shortText(el, 150);
      if (t) lines.push(`${indent}${'#'.repeat(parseInt(tag[1]))} ${t}`);
      return;
    }

    if (INTERACTIVE.has(tag)) {
      const label = getLabel(el);
      let extra = '';
      if (tag === 'a') {
        const href = (el.getAttribute('href') || '').slice(0, 80);
        if (href && !href.startsWith('#')) extra = ` → ${href}`;
      } else if (tag === 'input') {
        const type = el.getAttribute('type') || 'text';
        const val = el.value ? ` value="${el.value.slice(0,40)}"` : '';
        extra = ` [${type}${val}]`;
      } else if (tag === 'select') {
        const chosen = el.options[el.selectedIndex]?.text || '';
        if (chosen) extra = ` [selected: ${chosen}]`;
      }
      lines.push(`${indent}[${idx}]<${tag}> ${label}${extra}`);
      idx++;
      return;
    }

    if (TEXTBLOCK.has(tag)) {
      const t = shortText(el, 300);
      if (t.length > 3) lines.push(`${indent}${t}`);
      return;
    }

    // <img> is not in SKIP/HEADINGS/INTERACTIVE/TEXTBLOCK and has no
    // children/text of its own, so without this branch it silently vanishes
    // -- unlike extractInPageWorld (Readability+Turndown), which converts it
    // to markdown image syntax. Real bug found via a paid-article page whose
    // body had 13 <img> tags: none appeared anywhere in the DOM-tree output.
    // Small icon/spacer images (explicit width/height both < 16) are skipped
    // as noise -- everything else gets a line so the LLM at least knows an
    // image was there, even without alt text.
    if (tag === 'img') {
      const w = parseInt(el.getAttribute('width') || '', 10);
      const h = parseInt(el.getAttribute('height') || '', 10);
      if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 && w < 16 && h < 16) return;
      const alt = compress(el.getAttribute('alt') || '').slice(0, 120);
      let src = (el.getAttribute('src') || el.getAttribute('data-src') || el.getAttribute('data-original') || '').trim();
      // A truncated base64 data: URI is meaningless noise to the LLM (and can
      // be megabytes long) -- report that it's an inline image instead of
      // dumping garbage bytes.
      src = src.startsWith('data:') ? '(inline data URI)' : src.slice(0, 200);
      if (!alt && !src) return;
      lines.push(`${indent}[${idx}]<img> ${alt || '(no alt text)'}${src ? ` → ${src}` : ''}`);
      idx++;
      return;
    }

    // Container — check for a repeated-structure list among children first,
    // so each item's fields (title/price/link, etc.) stay visibly grouped
    // under a numbered boundary instead of interleaving across siblings.
    const visibleChildren = Array.from(el.children).filter(
      (c) => !isHidden(c) && !SKIP.has(c.tagName.toLowerCase()) && !isChromeNoise(c)
    );
    const repeatedGroup = visibleChildren.length >= 3 ? findRepeatedGroup(visibleChildren) : null;

    if (repeatedGroup) {
      // Set 命中 O(1)：下方两处遍历 el.children 各查一次成员资格，数组 includes
      // 是 O(n)→含数千项的 feed/评论列表整体 O(n²)（2026-11-03 审计）。
      const groupSet = new Set(repeatedGroup);
      // Capture each group item's true DOM-order position BEFORE any
      // relevance reordering -- "— Item N —" must always mean the Nth such
      // item on the page, never its position in a reordered output slot.
      const orderedGroupItems = [];
      let n = 0;
      for (const child of el.children) {
        if (groupSet.has(child)) { n++; orderedGroupItems.push({ child, itemNum: n }); }
      }
      // When a non-empty query is available, promote items whose text overlaps
      // the query into earlier slots so they survive if the total output is
      // later truncated at htmlCap. query='' (the common case: user attaches
      // before typing) is a provable no-op -- stable sort with all-equal scores
      // keeps the original DOM order unchanged, producing byte-identical output.
      // Scoring: BM25 over the group's items as the corpus, weighted by a
      // gentle tag-priority multiplier for items containing a heading.
      let emitQueue = orderedGroupItems;
      if (query) {
        const texts = orderedGroupItems.map((it) => compress(it.child.textContent));
        const bm25 = bm25ScoreItems(texts, query);
        const weighted = orderedGroupItems.map((it, i) => bm25[i] * tagPriorityWeight(it.child));
        emitQueue = orderedGroupItems
          .map((it, i) => ({ it, score: weighted[i] }))
          .sort((a, b) => b.score - a.score)
          .map((x) => x.it);
      }
      // Walk el.children in original DOM order -- non-group "outlier" siblings
      // (e.g. a "Load more" button among item cards) keep their exact original
      // relative position; only which group-item's content appears in each
      // group-slot is reordered by the relevance queue.
      let slot = 0;
      for (const child of el.children) {
        if (groupSet.has(child)) {
          const item = emitQueue[slot++];
          lines.push(`${indent}— Item ${item.itemNum} —`);
          walk(item.child, depth + 1);
        } else {
          walk(child, depth + 1);
        }
      }
      return;
    }

    // Plain container — recurse into children AND emit any direct text
    // nodes this container has, so bare text (no wrapping <p>/TEXTBLOCK
    // element — common in custom rich-text renderers, e.g. a paid article
    // site that renders each paragraph as `<div class="rich-text">plain
    // text</div>` with no <p> tag) isn't silently dropped. A real bug found
    // this way: such a page's headings/links/item-markers all survived
    // (they're proper elements, walked below), but every paragraph's actual
    // words were gone — because el.children only enumerates ELEMENT nodes,
    // never TEXT nodes, so a container with no matching element children
    // had nothing to recurse into and its own text was never read anywhere.
    // childNodes (not children, not el.textContent) is deliberate: el.textContent
    // would double-count text also captured by recursing into child elements
    // below; iterating childNodes precisely visits each text run and each
    // element exactly once.
    for (const child of el.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        const t = compress(child.textContent);
        if (t.length > 3) lines.push(`${indent}${t}`);
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        walk(child, depth + 1);
      }
    }
  }

  walk(document.body, 0);

  // Deduplicate adjacent identical lines and remove blanks
  const deduped = lines.filter((l, i) => l.trim() && l !== lines[i - 1]);
  const raw = deduped.join('\n');
  // findDomTreeCutPoint: prefer cutting at an item-group boundary or heading
  // rather than mid-line. Scans backward from cap for a '\n' followed by
  // '— Item ' or '#' (ATX heading). Falls back to the last plain '\n'.
  // Inlined for the same MAIN-world serialization reason as findSafeCutPoint
  // in extractInPageWorld. Hex-escapes used for brace-balance in loadSiblingFn.
  function findDomTreeCutPoint(txt, cap) {
    if (!txt || cap >= txt.length) return cap;
    var i = cap;
    while (i > 0) {
      if (txt[i] === '\n') {
        var next = txt[i + 1];
        if (next === '—' || next === '#') return i;
      }
      i--;
    }
    var plain = txt.lastIndexOf('\n', cap);
    return plain > 0 ? plain : cap;
  }
  const wasCapped = raw.length > htmlCap;
  const text = wasCapped
    ? raw.slice(0, findDomTreeCutPoint(raw, htmlCap)) + `\n\n[... truncated at ${htmlCap} chars ...]`
    : raw;

  return {
    text,
    rawTextLength: raw.length,
    wasCapped,
    selection: sel,
    format: 'dom-tree'
  };
}

// Same as above but for the "full" (non-Readability) fallback mode.
// Uses textContent (catches CSS-hidden text) + innerText as fallback.
export function extractFullInPageWorld({ htmlCap }) {
  const sel = window.getSelection ? String(window.getSelection() || '') : '';
  // textContent includes all text nodes (even display:none); innerText respects CSS.
  // Some sites (小红书) hide content with CSS — textContent catches it. But
  // script/style text is never prose: SPA frameworks inline tens of KB of
  // <script> (Next.js RSC flight payloads) at the top of <body>, and the raw
  // textContent dump turned an attach of labuladong.online into 124K chars
  // that were half serialized flight-data JSON. Clone-and-strip keeps the
  // hidden-content capture while dropping dead markup text; the live DOM is
  // never touched, and any failure falls back to the unstripped dump.
  let raw = '';
  try {
    const clone = document.body ? document.body.cloneNode(true) : null;
    if (clone) {
      clone.querySelectorAll('script, style, noscript, template').forEach((el) => { try { el.remove(); } catch (_) {} });
      raw = (clone.textContent || '').trim();
    }
  } catch (_) { /* fall back to the raw dump below */ }
  if (!raw) raw = (document.body?.textContent || document.body?.innerText || '').trim();
  // If still empty, try walking all text nodes directly (bypasses Shadow DOM limits)
  if (!raw) {
    const parts = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const t = walker.currentNode.textContent?.trim();
      if (t && t.length > 20) parts.push(t);
    }
    raw = parts.join('\n\n');
  }
  // textContent/innerText/TreeWalker above never cross shadow-DOM or frame
  // boundaries — pull in same-origin iframe bodies and open shadow roots
  // separately so their content isn't silently dropped. Bounded to avoid
  // pathological pages (many iframes/web components) blowing up cost.
  try {
    const MAX_EMBEDS = 20;
    let embedCount = 0;
    const candidates = document.body ? document.body.querySelectorAll('*') : [];
    for (const el of candidates) {
      if (embedCount >= MAX_EMBEDS) break;
      let t = '';
      if (el.shadowRoot) {
        t = (el.shadowRoot.textContent || '').trim();
      } else if (el.tagName === 'IFRAME') {
        try {
          const body = el.contentDocument && el.contentDocument.body;
          t = body ? (body.textContent || '').trim() : '';
        } catch (_) { /* cross-origin — expected, skip */ }
      }
      if (t.length > 40) {
        raw += '\n\n' + t;
        embedCount++;
      }
    }
  } catch (_) { /* ignore */ }
  // Strip zero-width/control chars a page may use to hide prompt-injection
  // text from a human reader (same logic as extractInPageWorld/compress()).
  // Also strips unpaired UTF-16 surrogates -- see extractInPageWorld's
  // matching comment for why the regex must be pair-aware.
  raw = raw
    .replace(new RegExp("[\\u200B\\u200C\\u200D\\u2060\\uFEFF]", "g"), "")
    .replace(new RegExp("[\\u0000-\\u0008\\u000B-\\u001F\\u007F-\\u009F]", "g"), "")
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
  const wasCapped = raw.length > htmlCap;
  // For the raw textContent dump, prefer cutting at a paragraph boundary
  // (\n\n = source join) over slicing mid-word. Plain lastIndexOf suffices --
  // no fences or tables to track. Inlined for MAIN-world serialization reason.
  var fullCut = htmlCap;
  if (wasCapped) {
    var nn = raw.lastIndexOf('\n\n', htmlCap);
    var n1 = raw.lastIndexOf('\n', htmlCap);
    fullCut = nn > 0 ? nn : (n1 > 0 ? n1 : htmlCap);
  }
  const text = wasCapped ? raw.slice(0, fullCut) + `\n\n[... truncated at ${htmlCap} chars ...]` : raw;
  return { text, rawTextLength: raw.length, wasCapped, selection: sel };
}

/**
 * Public API: extract page context. The caller (background.js) injects the
 * Readability library source first, then calls us.
 *
 * @param {Object} opts
 * @param {string} opts.mode       'reader' | 'full' | 'selected' | 'screenshot'
 * @param {number} opts.maxTextChars  hard cap on returned text
 * @returns {Promise<{text, imageDataUrl?, meta, mode, fallback?, truncated?}>}
 */
export async function extractActiveTab({ mode = 'reader', maxTextChars, xhsXhrNote = null, siteCache = null, query = '', preClean = true, tabId = null } = {}) {
  // Readability typically yields <30K chars; we only cap as a safety net.
  const textCap = maxTextChars && maxTextChars > 0 ? maxTextChars : 1_000_000;

  // Prefer the caller-supplied tabId (from ATTACH_PAGE's msg.tabId) so we
  // always extract the tab the user intended — getActiveTab() uses
  // lastFocusedWindow which can return the wrong tab when the side panel
  // has focus.
  const tab = tabId
    ? await chrome.tabs.get(tabId).catch(() => null)
    : await getActiveTab();
  if (!tab) throw new Error('No active tab');
  if (!tab.id) throw new Error('Active tab has no id');
  if (!/^https?:/.test(tab.url || '')) {
    throw new Error(`Cannot extract from non-http(s) URL: ${tab.url}`);
  }

  const meta = {
    url: tab.url,
    title: tab.title,
    favIconUrl: tab.favIconUrl || ''
  };

  const result = { meta, mode };

  // PDF: skip all extraction — pass the URL directly so the agent can fetch
  // and process it with its own tools (curl, pdftotext, OCR, etc.).
  const pdf = await tryPdfExtraction(tab, mode, meta);
  if (pdf) return pdf;

  // Office documents (docx/pptx/xlsx/odt/rtf/epub/…): fetch the raw bytes
  // in-tab and hand them to the sidepanel's docling.rs-wasm worker for fully
  // local Markdown conversion (see lib/sidepanel/office-extractor.js).
  // Fail-open to a URL placeholder exactly like the PDF path.
  const office = await tryOfficeExtraction(tab, meta);
  if (office) return office;

  // Screenshot mode: just capture, no DOM walking.
  if (mode === 'screenshot') {
    result.imageDataUrl = await captureVisibleTab(tab.id);
    result.text = `(screenshot of "${meta.title}")`;
    result.truncated = { rawTextLength: 0, textLength: 0, wasCapped: false };
    return result;
  }

  // Site-specific fast path: use XHR-intercepted data from content scripts.
  // This is the primary extraction method for SPAs where Readability fails.
  // The content script fires when the SPA makes its own API call (with the
  // user's auth cookies), so we get fully authenticated content for free.
  if (siteCache) {
    // YouTube: skip XHR cache entirely — installYouTubeInterceptor() never
    // runs in MAIN world (chrome.runtime is undefined there), so SITE_CACHES
    // never gets YouTube data from the passive interceptor path. All YouTube
    // extraction goes through activeYouTubeFetch.
    if (siteCache.source !== 'youtube') {
      const synthesized = synthesizeSiteCache(siteCache, meta);
      const articleIncomplete = siteCache.source === 'twitter' && twitterArticleIncomplete(siteCache.data);
      if (synthesized && !articleIncomplete) {
        console.log(`browsa: ${siteCache.source} using XHR-cached data (${synthesized.text?.length || 0} chars)`);
        return synthesized;
      }
      // Cached tweet still carries only the X Article preview (or link): let
      // the in-page DOM article fill the body before accepting the short form.
      if (articleIncomplete) {
        const xtw = await tryXActiveFallback(tab, meta, siteCache.data);
        if (xtw) return xtw;
        if (synthesized) {
          console.log(`browsa: ${siteCache.source} using XHR-cached data (${synthesized.text?.length || 0} chars)`);
          return synthesized;
        }
      }
    }
  }

  // 小宇宙 URL 兜底：拦截器没捕到（扩展加载前打开的页面 / bfcache / SPA 本地缓存）
  // 时，页面 URL 仍能认出节目页——以最小数据合成（eid 来自 URL，标题等留空），
  // mode=xiaoyuzhou + noTranscript 让 ASR 移交生效，媒体地址走 buildAsrPendingCtx
  // 的 og:audio 兜底；两路都失败仍 fail-open 成普通附加 + 无字幕提示。
  if (isXiaoyuzhouEpisodeUrl(meta?.url)) {
    console.log('browsa: xiaoyuzhou episode via URL fallback (interceptor cache empty)');
    return synthesizeXiaoyuzhouResult({ eid: (meta.url.match(/\/episode\/([0-9a-f]+)/i) || [])[1] || '' }, meta);
  }

  // arXiv abs → /html/ 全文重定向（2026-10-25）：abs 页只有摘要，官方 HTML5
  // 全文（~97% 新 TeX 提交）有真 HTML 表格 + LaTeX 公式 + 图。URL 门命中且
  // reader/auto 时先行尝试，失败（老论文 404 / fetch 失败 / 转换错误页）落回
  // 下方常规 abs 页 cascade——fail-open。
  const arxivId = arxivAbsIdFromUrl(tab.url || meta?.url || '');
  if (arxivId && (mode === 'reader' || mode === 'auto')) {
    const ax = await tryArxivHtmlFallback(tab, meta, mode);
    if (ax) return ax;
  }

  const youtube = await tryYoutubeActiveFallback(tab, meta);
  if (youtube) return youtube;

  const bilibili = await tryBilibiliActiveFallback(tab, meta);
  if (bilibili) return bilibili;

  // X/Twitter: reached only when the passive cache had nothing (page opened
  // before the extension loaded, SPA state the interceptor never saw, …) — a
  // cache hit returned above. Tweet pages would otherwise fall through to the
  // generic DOM-tree dump (which for X's div-based layout includes all the
  // nav/trending/sidebar chrome). Active fallback reads the tweet conversation
  // out of window.__INITIAL_STATE__ (or the rendered DOM), like the XHS path.
  const xtw = await tryXActiveFallback(tab, meta);
  if (xtw) return xtw;

  // Reddit: no passive interceptor exists (componentized SPA, no simple XHR
  // to hook), so pages fall through to the generic DOM-tree dump which pulls
  // in the whole chrome (skip links, vote buttons, ads, footer, SML.load
  // noise). Active fallback reads the post + comments out of
  // window.__INITIAL_STATE__ or the shreddit-* web components, like the
  // X/XHS paths.
  const reddit = await tryRedditActiveFallback(tab, meta);
  if (reddit) return reddit;

  // Zhihu single-answer / zhuanlan pages: SSR-rendered, so the passive
  // interceptor often has nothing to catch, and the rendered DOM collapses
  // long answers behind 展开阅读全文. Fetch the item's own API in-page instead.
  const zhihu = await tryZhihuActiveFallback(tab, meta);
  if (zhihu) return zhihu;

  // Xiaohongshu (小红書) detail page: skip Readability entirely (see
  // tryXhsExtraction for why). Falls through to the generic cascade below
  // if it can't get authoritative data in time.
  const isXhsNote = /^https?:\/\/(www\.)?xiaohongshu\.com\/explore\//.test(tab.url || '');
  if (isXhsNote) {
    const xhs = await tryXhsExtraction(tab, meta, xhsXhrNote, textCap, result);
    if (xhs) return xhs;
  }

  // Feishu / Lark document fast path: feishu renders docs through a
  // slate-style editor with virtual scrolling — Readability/Turndown flatten
  // tables and miss lazy-rendered blocks. Extract the block structure to
  // clean Markdown instead. Fail-open -> null falls through to generic.
  const feishu = await tryFeishuExtraction(tab, meta, textCap, result);
  if (feishu) return feishu;

  // GitHub repo root / /tree/: structured metadata (description/topics/license/
  // stars) via the public API + the raw README — the About sidebar is nav
  // chrome Readability drops. Fail-open into the /blob/ and generic paths.
  const ghRepo = await tryGithubRepoExtraction(tab, meta, textCap);
  if (ghRepo) return ghRepo;

  // GitHub /blob/ fast path: fetch the file's raw source directly, bypassing
  // preExtractCleanup (whose [aria-expanded] clicks churn the GitHub UI) and
  // Readability. Fail-open -> null falls through to runGenericExtraction.
  const gh = await tryGithubExtraction(tab, meta, textCap);
  if (gh) return gh;

  return await runGenericExtraction(tab, mode, meta, textCap, result, query, preClean);
}

// Max PDF size we'll fetch+base64-encode for client-side text extraction.
// 30 MiB accommodates real-world ~20 MiB PDFs (e.g. a GitHub-hosted book) with
// headroom; the tradeoff is that base64 inflates this to ~40 MB travelling
// through chrome.runtime messaging, and wasm/pdf.js parsing a file this large
// is slower -- onAttachPage's race timeout and the wasm worker TIMEOUT_MS are
// sized accordingly. Bigger than this, or any fetch/parse failure, falls back
// to the placeholder text below unchanged -- pdf.js extraction is a pure
// enhancement, never a dependency the rest of the pipeline can get stuck on.
const MAX_PDF_BYTES = 30 * 1024 * 1024;

// Runs IN THE TAB (MAIN world) so the fetch carries the page's own cookies --
// same reasoning as fetchImageBase64 above for XHS images: a background/
// service-worker fetch of an arbitrary site's URL is cross-origin and will be
// CORS-blocked for anything login-gated, but a fetch from inside the page
// itself is same-origin and gets cookies automatically. Self-contained (no
// sibling module-scope calls) per the countImages MAIN-world lesson from this
// same file -- chrome.scripting.executeScript only serializes this function.
//
// Two refinements over a plain fetch(location.href):
//  1. GitHub /blob/ rewrite. A github.com/{owner}/{repo}/blob/{ref}/{path} URL
//     serves the GitHub web UI (text/html), NOT the file's bytes -- so for a
//     /blob/ .pdf link, fetch(location.href) returns a page of HTML, which then
//     fails PDF parsing and falls back to the URL-only placeholder. toRawPdfUrl
//     rewrites such URLs to raw.githubusercontent.com, which serves the actual
//     file bytes and sends Access-Control-Allow-Origin:*. That cross-origin
//     fetch must use credentials:'omit' -- raw.githubusercontent.com does not
//     send Access-Control-Allow-Credentials, so 'include' would be blocked by
//     the browser (and the public raw endpoint needs no auth anyway). Same-site
//     (non-rewritten) fetches still use 'include' to carry login cookies.
//  2. HTML viewer detection. After fetching, if the Content-Type is text/html
//     this is a viewer page rather than the PDF itself (some other host's docs
//     viewer, or a /blob/ URL we did not rewrite). Surface it as an error
//     instead of base64-encoding a page of HTML and shipping it to the PDF
//     parser -- the caller then falls through to the placeholder cleanly. A
//     genuine PDF served as application/pdf, application/octet-stream, or even
//     text/plain still passes (only text/html is rejected).
function _fetchBytesInPageWorld(maxBytes, notDocMessage, tooLargeMessage) {
  // MAIN-world injection constraint: the body must stay self-contained (nested
  // helpers only, no module imports, no closures over module state) — see the
  // countImages lesson. PDF and Office attach used to carry byte-identical copies of
  // this function plus the GitHub /blob/→raw rewrite; they differ only in the two
  // caller-facing error strings, which are now parameters (2026-11-03).
  function toRawUrl(url) {
    try {
      const u = new URL(url, location.origin);
      if (u.hostname === 'github.com' || u.hostname === 'www.github.com') {
        const m = u.pathname.match(/^\/([^/]+)\/([^/]+)\/blob\/(.+)$/);
        if (m) return 'https://raw.githubusercontent.com/' + m[1] + '/' + m[2] + '/' + m[3] + u.search;
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  function fetchAsBase64(url, credentials) {
    return fetch(url, { credentials })
      .then((resp) => {
        if (!resp.ok) return { error: 'fetch failed: ' + resp.status };
        const ct = (resp.headers && resp.headers.get('content-type')) || '';
        if (/text\/html/i.test(ct)) return { error: notDocMessage + ct };
        return resp.blob().then((blob) => {
          if (blob.size > maxBytes) return { error: tooLargeMessage + blob.size };
          return blob.arrayBuffer().then((buf) => {
            const bytes = new Uint8Array(buf);
            let binary = '';
            const chunkSize = 0x8000;
            for (let i = 0; i < bytes.length; i += chunkSize) {
              binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
            }
            return { base64: btoa(binary), byteLength: bytes.length };
          });
        });
      });
  }

  const rawUrl = toRawUrl(location.href);
  if (rawUrl) return fetchAsBase64(rawUrl, 'omit').catch((e) => ({ error: e.message }));
  return fetchAsBase64(location.href, 'include').catch((e) => ({ error: e.message }));
}

/**
 * PDF served with or without ".pdf" in the URL. Tries to fetch the PDF's raw
 * bytes in-tab (for pdf.js text extraction to run in sidepanel.js, which has
 * a real `window` pdf.js's getDocument() needs -- background.js's service
 * worker does not). On any failure, falls back to the pre-existing URL-only
 * placeholder result unchanged, so PDF extraction is a pure enhancement with
 * no new failure mode reachable by the caller. Returns null if not a PDF.
 */
async function tryPdfExtraction(tab, mode, meta) {
  // Some sites (e.g. arxiv.org/pdf/1807.00412) serve PDFs without ".pdf" in
  // the URL, so also do a cheap in-page contentType check — this catches
  // Chrome's built-in PDF viewer instantly, before the slow Readability
  // pipeline gets a chance to run (and fail) on it.
  if (!(/\.pdf(\?.*)?$/i.test(tab.url) || (mode !== 'screenshot' && await isPdfDocument(tab.id)))) {
    return null;
  }
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: _fetchBytesInPageWorld,
      // The two caller-facing error strings are the ONLY difference between the PDF
      // and Office fetches; everything else (GitHub /blob/ rewrite, HTML-viewer
      // rejection, size cap, base64 encode) is shared.
      args: [MAX_PDF_BYTES, 'not a pdf (html viewer page): ', 'pdf too large: '],
      world: 'MAIN'
    });
    const fetched = res?.result;
    if (fetched?.base64) {
      return {
        meta,
        mode: 'pdf-pending',
        pdfBase64: fetched.base64,
        truncated: { rawTextLength: fetched.byteLength, textLength: 0, wasCapped: false }
      };
    }
    if (fetched?.error) {
      console.warn('browsa: pdf byte fetch failed, falling back to placeholder:', fetched.error);
    }
  } catch (e) {
    console.warn('browsa: pdf byte fetch threw, falling back to placeholder:', e.message);
  }
  const text = `[PDF file — agent should fetch and read directly]\nURL: ${tab.url}\nTitle: ${meta.title}`;
  return {
    meta,
    mode: 'pdf-url',
    text,
    truncated: { rawTextLength: text.length, textLength: text.length, wasCapped: false }
  };
}

// ── Office-document attach (docx/pptx/xlsx/odt/rtf/epub/…) ─────────────────
// Mirrors the PDF flow byte-fetch-for-byte: URL-extension gate → MAIN-world
// fetch (page's own cookies) → {mode:'office-pending', officeBase64} handed
// to the sidepanel, whose docling.rs-wasm worker (lib/sidepanel/
// office-extractor.js) converts fully locally; any failure degrades to a
// URL placeholder (mode 'office-url') — a pure enhancement, no new failure
// mode. Legacy .doc/.xls/.ppt are NOT in the gate: the wasm build's
// supported extension list (verified at runtime in the spike) doesn't
// include them, and letting one through would waste a fetch on a guaranteed
// conversion failure. Plain-text-ish web formats (md/txt/html/xml/json) are
// excluded on purpose: those URLs are pages the generic pipeline already
// reads well.

const MAX_OFFICE_BYTES = 30 * 1024 * 1024; // same ceiling as MAX_PDF_BYTES —
// base64 inflates 30 MiB to ~40 MB through chrome.runtime messaging, which
// the pdf flow already proves survives the 64MB message limit.

// Extension gate + filename derivation, module-level PURE (exported for
// tests; safe because neither is ever injected into a page — only
// _fetchBytesInPageWorld below is executeScript'd).
const OFFICE_EXTS = new Set([
  'docx', 'docm', 'dotx', 'dotm',
  'pptx', 'pptm', 'ppsx', 'potx', 'potm',
  'xlsx', 'xlsm', 'xlsb', 'xltx', 'xltm',
  'odt', 'ott', 'ods', 'ots', 'odp', 'otp',
  'rtf', 'epub', 'eml', 'mht', 'mhtml',
  'csv', 'tsv', 'tex', 'adoc', 'asc', 'vtt'
]);

export function isOfficeUrl(url) {
  const m = /\.([a-z0-9]+)(\?.*)?(#.*)?$/i.test(url || '') ? url.match(/\.([a-z0-9]+)(\?.*)?(#.*)?$/i) : null;
  return !!m && OFFICE_EXTS.has(m[1].toLowerCase());
}

export function officeFilenameFromUrl(url) {
  try {
    const path = new URL(url).pathname;
    const base = path.split('/').pop() || '';
    if (/\.[a-z0-9]+$/i.test(base)) return decodeURIComponent(base);
  } catch (_) { /* relative/invalid URL — fall through */ }
  return 'document';
}

/**
 * Office document behind a direct URL (extension-gated). Fetches raw bytes
 * in-tab and returns {mode:'office-pending', officeBase64, filename}; on any
 * failure returns the same shape of URL-only placeholder the PDF path uses
 * (mode 'office-url'). Returns null when the URL isn't an office document.
 */
async function tryOfficeExtraction(tab, meta) {
  if (!isOfficeUrl(tab.url)) return null;
  const filename = officeFilenameFromUrl(tab.url);
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: _fetchBytesInPageWorld,
      args: [MAX_OFFICE_BYTES, 'not an office document (html viewer page): ', 'document too large: '],
      world: 'MAIN'
    });
    const fetched = res?.result;
    if (fetched?.base64) {
      return {
        meta,
        mode: 'office-pending',
        officeBase64: fetched.base64,
        filename,
        truncated: { rawTextLength: fetched.byteLength, textLength: 0, wasCapped: false }
      };
    }
    if (fetched?.error) {
      console.warn('browsa: office byte fetch failed, falling back to placeholder:', fetched.error);
    }
  } catch (e) {
    console.warn('browsa: office byte fetch threw, falling back to placeholder:', e.message);
  }
  const text = `[Document — agent should fetch and read directly]\nURL: ${tab.url}\nTitle: ${meta.title}`;
  return {
    meta,
    mode: 'office-url',
    text,
    filename,
    truncated: { rawTextLength: text.length, textLength: text.length, wasCapped: false }
  };
}

/**
 * GitHub /blob/ fast path: fetch the file's raw source directly from
 * raw.githubusercontent.com instead of scraping the rendered GitHub UI.
 *
 * Why: the GitHub blob page is a JS-heavy UI whose nav mega-menus
 * (Platform/Solutions/Resources/...), branch picker, and file-search box
 * are all `[aria-expanded="false"]` controls - 13 of them on a typical
 * page. preExtractCleanup's Step 2 clicks up to 8 of them, opening those
 * overlays in a real browser (visible "the page is operating on itself"
 * churn) AND polluting the DOM clone that Readability then parses, so the
 * extracted article is wrong. Fetching the raw bytes sidesteps both: no
 * page mutation, no Readability, and the raw source (markdown for READMEs,
 * source for code files) preserves code fences / link URLs / tables that
 * Readability flattens to plain text.
 *
 * raw.githubusercontent.com serves `access-control-allow-origin: *` and
 * text/plain for text files (verified), so the service worker can fetch it
 * directly - no MAIN-world/cookie dance (unlike XHS image fetches). The
 * rewrite mirrors _fetchBytesInPageWorld's toRawUrl. Fail-open: 404
 * (private repo), binary, or non-text content-type returns null and the
 * caller falls through to the generic cascade (which still works via the
 * authenticated page for private repos). PDFs never reach here -
 * tryPdfExtraction runs first and has its own raw rewrite.
 */
// Pure: which repo does a GitHub URL point at? Repo ROOT (/{owner}/{name}) and
// directory listings (/{owner}/{name}/tree/…) qualify; every other section
// (/blob/, /issues/, /pull/, /releases/…) is a different surface with its own
// fast path or a fine generic-cascade target. Mirrors EdgeEver's repo-clip
// target rule.
export function githubRepoTarget(pageUrl) {
  let u;
  try { u = new URL(pageUrl); } catch (_) { return null; }
  if (u.hostname !== 'github.com' && u.hostname !== 'www.github.com') return null;
  const parts = u.pathname.split('/').filter(Boolean).map((p) => {
    try { return decodeURIComponent(p); } catch (_) { return p; }
  });
  if (parts.length < 2) return null;
  const [owner, name, section] = parts;
  if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(name)) return null;
  if (section && section !== 'tree') return null;
  return { owner, name, canonicalUrl: `https://github.com/${owner}/${name}` };
}

// Pure: assemble the structured repo text (metadata block + raw README). Both
// inputs are required — metadata without the README (or vice versa) is worse
// than the generic cascade's output, so the caller returns null instead.
export function formatGithubRepoText(repo, readme, textCap) {
  if (!repo || typeof readme !== 'string' || !readme.trim()) return null;
  const meta = [];
  if (repo.description) meta.push(`**Description**: ${repo.description}`);
  if (repo.homepage) meta.push(`**Homepage**: ${repo.homepage}`);
  const stats = [];
  if (repo.language) stats.push(`Language: ${repo.language}`);
  if (repo.licenseSpdx) stats.push(`License: ${repo.licenseSpdx}`);
  if (repo.stars > 0) stats.push(`Stars: ${repo.stars.toLocaleString('en-US')}`);
  if (repo.forks > 0) stats.push(`Forks: ${repo.forks.toLocaleString('en-US')}`);
  if (stats.length) meta.push(stats.join(' · '));
  if (Array.isArray(repo.topics) && repo.topics.length) {
    meta.push(`**Topics**: ${repo.topics.slice(0, 15).join(', ')}`);
  }
  const rawLen = readme.length;
  let body = readme;
  let wasCapped = false;
  if (textCap > 0 && rawLen > textCap) {
    body = readme.slice(0, textCap);
    wasCapped = true;
  }
  const text = [`# ${repo.fullName}`, ...(meta.length ? [meta.join('\n')] : []), `## README`, body].join('\n\n');
  return { text, rawLen, wasCapped };
}

/**
 * GitHub repo fast path (2026-10-07, ported concept from EdgeEver's repo
 * clip): a repo root / /tree/ page is a JS-heavy UI whose About sidebar —
 * description, topics, license, stars — is exactly the kind of sidebar chrome
 * Readability drops, so the generic cascade attaches little more than the
 * DOM-scraped README. Fetch the repo's public API (unauthenticated, CORS *,
 * credentials:'omit' — api.github.com sends no ACA-Credentials, same reasoning
 * as the raw path) + the README's raw bytes via the API's raw media type (one
 * call each; no README-filename probing). 60 req/hr unauthenticated per IP is
 * far above attach frequency, and every failure (403 rate limit, private
 * repo, offline) returns null — the generic cascade still works via the
 * logged-in DOM.
 */
export async function tryGithubRepoExtraction(tab, meta, textCap) {
  const target = githubRepoTarget(tab.url || '');
  if (!target) return null;
  const base = `https://api.github.com/repos/${target.owner}/${target.name}`;
  const headers = { 'Accept': 'application/vnd.github+json' };
  let repoRes, readmeRes;
  try {
    [repoRes, readmeRes] = await Promise.all([
      fetch(base, { credentials: 'omit', headers, signal: AbortSignal.timeout(8000) }),
      fetch(`${base}/readme`, { credentials: 'omit', headers: { 'Accept': 'application/vnd.github.raw' }, signal: AbortSignal.timeout(8000) }),
    ]);
  } catch (_) { return null; }
  if (!repoRes.ok || !readmeRes.ok) return null;
  let repo;
  try { repo = await repoRes.json(); } catch (_) { return null; }
  if (!repo || typeof repo !== 'object' || !repo.full_name) return null;
  let readme;
  try { readme = await readmeRes.text(); } catch (_) { return null; }
  if (/\x00/.test(String(readme).slice(0, 4000))) return null; // binary disguised as text
  const formatted = formatGithubRepoText({
    fullName: repo.full_name,
    description: (repo.description || '').trim(),
    homepage: (repo.homepage || '').trim(),
    language: (repo.language || '').trim(),
    licenseSpdx: repo.license?.spdx_id && repo.license.spdx_id !== 'NOASSERTION' ? repo.license.spdx_id : '',
    stars: repo.stargazers_count || 0,
    forks: repo.forks_count || 0,
    topics: Array.isArray(repo.topics) ? repo.topics.filter((t) => typeof t === 'string') : [],
  }, readme, textCap);
  if (!formatted) return null;
  console.log(`browsa: github repo fast-path (${formatted.text.length} chars, readme ${formatted.rawLen}) for ${target.canonicalUrl}`);
  return {
    meta,
    mode: 'github-repo',
    text: formatted.text,
    articleTitle: `${target.owner}/${target.name}`,
    truncated: { rawTextLength: formatted.rawLen, textLength: formatted.text.length, wasCapped: formatted.wasCapped, textCap }
  };
}

export async function tryGithubExtraction(tab, meta, textCap) {
  let u;
  try { u = new URL(tab.url || ''); } catch (_) { return null; }
  if (u.hostname !== 'github.com' && u.hostname !== 'www.github.com') return null;
  // Only /blob/ (the rendered file viewer). /tree/, /releases/, /raw/ etc.
  // are different surfaces - leave them to the generic cascade.
  const m = u.pathname.match(/^\/([^/]+)\/([^/]+)\/blob\/(.+)$/);
  if (!m) return null;
  const rawUrl = 'https://raw.githubusercontent.com/' + m[1] + '/' + m[2] + '/' + m[3];
  let res;
  try {
    // credentials:'omit' - raw sends no Access-Control-Allow-Credentials,
    // so 'include' is browser-blocked (same reasoning as the PDF path).
    // Bounded like every other SW-side fetch in this pipeline — a hung
    // raw.githubusercontent.com socket must not stall ATTACH_PAGE (2026-11-05).
    res = await fetch(rawUrl, { credentials: 'omit', signal: AbortSignal.timeout(10_000) });
  } catch (_) { return null; }
  if (!res.ok) return null;
  // raw serves all text files (.md/.py/.toml/.json/.js) as text/plain;
  // images/PDFs come back as image/* or application/pdf. Only accept text.
  const ct = (res.headers && res.headers.get('content-type')) || '';
  if (!/^text\//i.test(ct)) return null;
  let text;
  try { text = await res.text(); } catch (_) { return null; }
  if (!text) return null;
  // Binary disguised as text (shouldn't happen from raw, but guard).
  if (/\x00/.test(text.slice(0, 4000))) return null;
  const rawLen = text.length;
  let capped = text;
  let wasCapped = false;
  if (textCap > 0 && rawLen > textCap) {
    capped = text.slice(0, textCap);
    wasCapped = true;
  }
  console.log(`browsa: github raw fast-path (${capped.length} chars) from ${rawUrl}`);
  return {
    meta,
    mode: 'github-raw',
    text: capped,
    articleTitle: meta.title || '',
    truncated: { rawTextLength: rawLen, textLength: capped.length, wasCapped, textCap }
  };
}

// ── 页内点击安全策略的单一 owner（2026-11-03 第二批审计）──────────────────
// DANGER 词表与 chrome 排除选择器曾在四个注入函数里手写多份、靠源码文本
// lockstep 守一致——漂移真实发生过（clickIndexed 停旧短表，labuladong 事故）。
// 现在常量是唯一 owner，经 executeScript args 下发（ADR-0009 禁的是共享兄弟
// 函数，不禁传数据）；RegExp 过不了 JSON 序列化，传 source/flags 字符串、
// 函数体内 new RegExp 重建。各注入函数保留同值内嵌兜底——漏传 args 时行为
// 不变而非裸奔；测试钉「兜底 === 常量」+ 全部 7 个注入点接线。
const CLICK_DANGER_RE = /delete|remove|purchase|buy now|checkout|\bpay\b|place order|submit|confirm|\bclear\b|\breset\b|\berase\b|\bwipe\b|\bformat\b|log ?out|sign ?out|删除|清除|清空|重置|注销|退出登录|格式化|购买|下单|支付|提交|确认订单|立即购买/i;
const CHROME_EXCLUDE_SELECTOR = 'nav, header, footer, aside, [role="navigation"], [role="menubar"], [role="complementary"], [role="search"]';
export const CLICK_SAFETY_ARGS = {
  dangerSource: CLICK_DANGER_RE.source,
  dangerFlags: CLICK_DANGER_RE.flags,
  chromeSelector: CHROME_EXCLUDE_SELECTOR,
};

/**
 * Run before extracting a generic page to dismiss cookie banners, expand
 * folded "read more" sections, and (when the page actually lazy-loads)
 * scroll to trigger that loading. Self-contained
 * (no calls to sibling module functions — serialized via chrome.scripting
 * executeScript's func: injection, so only browser built-ins are available)
 * and async (scrolling needs small sleeps for the DOM to react).
 *
 * Safety: cookie dismissal is double-gated —
 *   1. Container scoping: only clicks within elements matching the same cookie/
 *      consent selector family already in NOISE_SELECTORS, so a random "OK"
 *      button elsewhere on the page is never touched.
 *   2. Danger-word veto: even inside a matched banner, a button whose text
 *      contains purchase/delete/confirm/pay-related keywords is skipped.
 * Expansion clicks additionally skip chrome regions (nav/header/footer) —
 * their disclosure widgets are site navigation, not content gates.
 *
 * Invasiveness: the user must never watch the page operate itself (user
 * report). Expansion is bounded and self-bailing; the scroll phase runs
 * ONLY on pages showing lazy-loading/virtualization signals, hidden behind
 * CSS visibility while it runs, and always restores the original position.
 *
 * Best-effort: any thrown exception is caught per-step; the caller also wraps
 * the whole executeScript call in try/catch. Never blocks extraction.
 */
export async function preExtractCleanup({ dangerSource, dangerFlags, chromeSelector } = {}) {
  const BUDGET_MS = 3500;
  const start = Date.now();
  const timeLeft = () => BUDGET_MS - (Date.now() - start);
  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  // Destructive verbs joined the purchase/delete family after a real incident:
  // labuladong.online keeps a 「清除阅读历史」 (clear reading history) button in
  // its sidebar with aria-expanded="false"; Step 2 clicked it and armed a
  // destructive confirmation. `clear`/`reset` need word boundaries — bare
  // substrings would veto a control whose label merely contains them.
  // Owner 是模块级 CLICK_DANGER_RE（经 args 下发）；下面的字面量是漏传 args
  // 时的同值兜底，lockstep 测试钉两者一致。
  const DANGER_WORDS = dangerSource != null
    ? new RegExp(dangerSource, dangerFlags || 'i')
    : /delete|remove|purchase|buy now|checkout|\bpay\b|place order|submit|confirm|\bclear\b|\breset\b|\berase\b|\bwipe\b|\bformat\b|log ?out|sign ?out|删除|清除|清空|重置|注销|退出登录|格式化|购买|下单|支付|提交|确认订单|立即购买/i;
  // 同上：CHROME_EXCLUDE_SELECTOR 的同值兜底。
  const CHROME_SELECTOR = chromeSelector || 'nav, header, footer, aside, [role="navigation"], [role="menubar"], [role="complementary"], [role="search"]';
  const COOKIE_CONTAINER_SELECTOR = '.cookie, .cookie-banner, #cookie, #cookie-banner, [class*="cookie" i], [id*="cookie" i], [class*="consent" i], [id*="consent" i], [class*="gdpr" i]';
  const ACCEPT_TEXT = /accept all|accept cookies|i agree|got it|allow all|agree and continue|同意|接受全部|我知道了|好的|允许全部/i;
  const EXPAND_TEXT = /read more|show more|阅读全文|查看更多|展开全文|^展开$/i;
  const MAX_EXPAND = 8;
  // Known consent-management-platform mounts, market-share ordered — trimmed
  // from crawl4ai's js_snippet/remove_consent_popups.js. These cover vendors
  // the generic [class*=cookie] sweep misses, including shadow-DOM mounts
  // (usercentrics/axeptio) whose host element is not itself a banner.
  // Cross-origin iframe CMPs (Sourcepoint sp_message_iframe) are unreachable
  // from page JS and deliberately not listed.
  const CMP_HOSTS = '#onetrust-banner-sdk, #onetrust-consent-sdk, #CybotCookiebotDialog, '
    + '#didomi-host, #didomi-popup, #quantcast-tcf, #qc-cmp2-container, #qc-cmp2-ui, '
    + '#sp_message_container, #truste-consent-track, #cookie-law-info-bar, #klaro, '
    + '#usercentrics-root, #axeptio_mount, #usercentrics-cmp-ui';

  function safeClick(el) {
    if (!el || typeof el.click !== 'function') return false;
    // An anchor with a real href NAVIGATES the tab. The extraction that
    // follows then dies on a destroyed frame ("Frame with ID 0 was removed")
    // and the whole attach fails. Real report: hfviewer.com's brand link is
    // `<a id="brand" aria-expanded="false" href="/">` -- outside any nav/
    // header, so the chrome exclusion misses it, and its text carries no
    // danger word -- so Step 2 clicked it and left the article for the home
    // page. Same predicate (and same #/javascript: escape hatch for pure JS
    // toggles) interactiveSnapshot already applies to its own controls.
    if (el.tagName === 'A') {
      const href = (el.getAttribute('href') || '').trim();
      if (href && !/^(#|javascript:)/i.test(href)) return false;
    }
    // 否决标签面必须不窄于枚举面（2026-11-03 第二批审计）：Step 2 按
    // aria-expanded 属性选控件，icon-only 的破坏按钮（aria-label="清除阅读
    // 历史"、无文字）曾绕过只查 textContent 的否决。四字段空格连接——直接
    // 拼接会跨字段拼出假词（text 尾 're' + label 头 'move' → remove）。
    // 与 clickIndexed 的内联并集逐字一致（lockstep，test 钉住）。
    const label = [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.value]
      .map((s) => (s || '').trim()).filter(Boolean).join(' ');
    if (DANGER_WORDS.test(label)) return false;
    try { el.click(); return true; } catch (_) { return false; }
  }

  // Chrome regions never hold article read-more controls (the same exclusion
  // detectIncompleteness and interactiveSnapshot apply); expanding their
  // disclosure widgets just opens nav mega-menus in front of the user — the
  // reported GitHub incident. Deliberately aligned with
  // extractDomTreeInPageWorld's isChromeNoise — nav/header/footer/aside plus
  // the complementary/search roles: on labuladong.online the ONLY expander
  // candidate outside nav/header was the sidebar's 清除阅读历史 button, sitting
  // in `aside.hidden.lg:block`, and clicking it armed a destructive
  // confirmation. Nested here per the MAIN-world serialization constraint
  // (no sibling-module sharing).
  function inChrome(el) {
    try {
      return !!(el.closest && el.closest(CHROME_SELECTOR));
    } catch (_) { return false; }
  }

  // A visible dialog means a click armed some site action (confirmations,
  // popups rendered as dialogs) rather than expanded content — and React apps
  // pre-render their dialog text hidden in the DOM, so the body-text sentinel
  // below cannot see it open (same labuladong.online incident: Readability
  // then scored the confirm dialog as the article and the whole cascade fell
  // through to the raw full-text wall). Dismiss whatever popped via an
  // explicitly cancel-labelled control when there is one — NEVER a bare
  // confirm/ok — else programmatically close it. <dialog> answers `.open`;
  // role=dialog divs fall back to checkVisibility (Chrome 105+) then computed
  // style, which jsdom does not really implement (tests exercise the <dialog>
  // path). Nested per the same MAIN-world serialization constraint.
  function dialogVisible(d) {
    if (d.open) return true;
    try { if (typeof d.checkVisibility === 'function' && d.checkVisibility()) return true; } catch (_) {}
    try {
      const cs = window.getComputedStyle ? window.getComputedStyle(d) : null;
      return !!cs && cs.display !== 'none' && cs.visibility !== 'hidden';
    } catch (_) { return false; }
  }
  function dismissOpenDialogs() {
    let closed = 0;
    try {
      for (const d of document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"]')) {
        if (!dialogVisible(d)) continue;
        let done = false;
        for (const b of d.querySelectorAll('button, [role="button"]')) {
          const t = (b.textContent || '').trim();
          if (/^(cancel|close|dismiss|no|not now|later|取消|关闭|不了|暂不|以后再说)/i.test(t)) {
            try { b.click(); done = true; break; } catch (_) {}
          }
        }
        if (!done) {
          try { if (typeof d.close === 'function') d.close(); else if (d.removeAttribute) d.removeAttribute('open'); } catch (_) {}
          try { d.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); } catch (_) {}
        }
        closed++;
      }
    } catch (_) {}
    return closed;
  }

  // Virtualized/windowed-feed detection (ported from auditing crawl4ai's
  // _handle_virtual_scroll). Distinct from ordinary lazy-load (Step 3 below,
  // which only ever APPENDS content): a virtualized feed (e.g. a
  // react-window-style infinite list) REPLACES off-screen items in the DOM
  // as the user scrolls, so most items are never simultaneously present --
  // Step 3 alone would silently lose everything except whatever's rendered
  // at the final scroll position. Nested (not module-level siblings) per the
  // same MAIN-world serialization constraint as everything else in this
  // file -- this duplicates the fingerprint concept from
  // extractDomTreeInPageWorld's findRepeatedGroup rather than sharing code,
  // since the two functions are injected via separate executeScript calls
  // with no shared closure.
  function fpKey(el) {
    const tag = el.tagName ? el.tagName.toLowerCase() : '';
    const cls = (el.className && typeof el.className === 'string') ? el.className.trim().split(/\s+/)[0] : '';
    return tag + '|' + (cls || '');
  }
  function itemHashKey(el) {
    const t = (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 150);
    if (t) return t;
    // Image-only items (photo/thumbnail feeds with no visible text) would
    // otherwise all hash to '' and get silently skipped by a truthy check --
    // fall back to a structural signature (first <img> src + markup length)
    // so distinct image items are still individually trackable.
    const img = el.querySelector && el.querySelector('img[src]');
    const src = img ? (img.getAttribute('src') || '') : '';
    return 'img:' + src.slice(-80) + ':' + (el.innerHTML || '').length;
  }
  function findFeedCandidate() {
    if (!document.body) return null;
    const MAX_CANDIDATES = 500;
    let checked = 0;
    let best = null;
    let bestScore = 0;
    for (const el of document.body.querySelectorAll('*')) {
      if (checked++ >= MAX_CANDIDATES || timeLeft() <= 0) break;
      const children = el.children;
      if (!children || children.length < 3) continue;
      const groups = new Map();
      for (const c of children) {
        const fp = fpKey(c);
        if (!groups.has(fp)) groups.set(fp, []);
        groups.get(fp).push(c);
      }
      let dominant = null;
      for (const g of groups.values()) {
        if (!dominant || g.length > dominant.length) dominant = g;
      }
      if (!dominant || dominant.length < 3) continue;
      const coverage = dominant.length / children.length;
      if (coverage < 0.6) continue;
      const sh = el.scrollHeight || 0;
      const ch = el.clientHeight || (window.innerHeight || 800);
      if (sh <= ch * 1.5) continue; // not meaningfully scrollable
      const score = dominant.length * coverage;
      if (score > bestScore) { bestScore = score; best = { container: el, fpKey: fpKey(dominant[0]) }; }
    }
    return best;
  }

  // Scroll-reveal pages keep every not-yet-seen section at opacity:0 until an
  // IntersectionObserver scrolls it in, and extractInPageWorld's hidden-mark
  // pass rightly strips still-transparent text: reader mode returned 797 of
  // ~7.4K chars on antmicro.com/platforms/renode (2026-12-18). Only the page's
  // own reveal logic can tell "not shown yet" from "hidden for good", so the
  // Step 3 sweep scrolls each candidate through the viewport first; what is
  // still transparent afterwards really is hidden and is still stripped.
  // A candidate is text-bearing, at computed opacity 0, has a layout box, and
  // lies entirely below the viewport: above it the user already scrolled
  // past; intersecting it is a permanently transparent overlay such as an
  // inactive carousel slide.
  // Nested per the MAIN-world serialization constraint.
  const REVEAL_MIN_CHARS = 300;
  // Upper bound of one sweep step; the step itself waits for animation frames.
  const REVEAL_STEP_MS = 90;
  // Three animation frames, capped at REVEAL_STEP_MS when frames are throttled
  // or rAF is absent: frame 1 queues the page's IntersectionObserver task, the
  // task runs before frame 2, the toggled reveal class is styled by frame 3
  // (measured on the page above: every reveal landed within 1-3 frames). A
  // fixed 90ms sleep fitted only 19 of the 20 steps that page needs into the
  // budget and lost its last section every time.
  function revealTick() {
    const raf = typeof window.requestAnimationFrame === 'function' ? window.requestAnimationFrame : null;
    if (!raf) return sleep(REVEAL_STEP_MS);
    return new Promise((resolve) => {
      raf(() => raf(() => raf(resolve)));
      setTimeout(resolve, REVEAL_STEP_MS);
    });
  }
  function findRevealCandidates() {
    const out = { els: 0, chars: 0, spots: [] };
    if (!document.body || typeof window.getComputedStyle !== 'function') return out;
    // Nothing reveals in a hidden document: no animation frames, no
    // IntersectionObserver callbacks. The pagination walker and the
    // interaction copy run this cleanup in a tab they opened with
    // active:false; a sweep there is pure cost, and with timers throttled it
    // eats the budget the lazy-load rounds below still need.
    if (document.visibilityState === 'hidden') return out;
    const vh = window.innerHeight || 800;
    // Document coordinates: the sweep scrolls wherever it likes, so viewport-
    // relative rects are stale the moment anything moves the page.
    const base = window.scrollY || 0;
    let skipUnder = null;
    for (const el of document.body.querySelectorAll('*')) {
      if (timeLeft() <= 0) break;
      if (skipUnder) {
        if (skipUnder.contains(el)) continue;
        skipUnder = null;
      }
      const t = el.textContent;
      if (!t || !t.trim()) continue;
      const cs = window.getComputedStyle(el);
      if (!cs || cs.display === 'none' || cs.visibility === 'hidden' ||
          parseFloat(cs.opacity) !== 0) continue;
      const r = el.getBoundingClientRect();
      if (r.top < vh) continue;
      // A box with no size is a collapsed panel (accordion or tab content at
      // max-height:0, often opacity:0 too, still carrying its full text). It
      // opens on a click, never on scrolling into view; sweeping to it would
      // only spend the budget.
      if (r.width <= 0 || r.height <= 0) continue;
      out.els++;
      out.chars += t.trim().length;
      out.spots.push({ top: r.top + base, bottom: r.bottom + base });
      skipUnder = el;
    }
    return out;
  }

  const actions = { cookieDismissed: false, expandedCount: 0, scrolledRounds: 0 };

  // Step 1: cookie/consent banners — container-gated for safety; the
  // selector family spans the generic cookie/consent classes plus known CMP
  // mounts, and shadow hosts get their open shadowRoot searched too.
  try {
    outer:
    for (const c of document.querySelectorAll(COOKIE_CONTAINER_SELECTOR + ', ' + CMP_HOSTS)) {
      if (timeLeft() <= 0) break;
      const roots = [c];
      if (c.shadowRoot) roots.push(c.shadowRoot);
      for (const root of roots) {
        for (const b of root.querySelectorAll('button, a, [role="button"]')) {
          const t = (b.textContent || '').trim();
          if (ACCEPT_TEXT.test(t) && safeClick(b)) {
            actions.cookieDismissed = true;
            break outer;
          }
        }
      }
    }
  } catch (_) {}

  // Step 2: expand collapsed content — bounded by MAX_EXPAND, with a
  // zero-delta bail-out (crawl4ai's action-result verification): after two
  // consecutive clicks that add no text, stop — the remaining controls are
  // decoration, not content gates, and clicking them only burns budget.
  try {
    const sig = () => {
      const b = document.body;
      if (!b) return 0;
      // JSDOM test worlds have no innerText; textContent is the fallback.
      const t = typeof b.innerText === 'string' ? b.innerText : (b.textContent || '');
      return t.length;
    };
    let lastSig = sig();
    let stale = 0;
    for (const el of document.querySelectorAll('[aria-expanded="false"], [class*="read-more" i], [class*="show-more" i]')) {
      if (actions.expandedCount >= MAX_EXPAND || timeLeft() <= 0) break;
      if (inChrome(el)) continue;
      const t = (el.textContent || '').trim();
      const isExpandable = el.getAttribute('aria-expanded') === 'false' || EXPAND_TEXT.test(t);
      if (isExpandable && safeClick(el)) {
        actions.expandedCount++;
        await sleep(Math.min(150, Math.max(30, timeLeft() - 50)));
        // A click that popped a dialog expanded nothing — it armed a site
        // action. Dismiss what it opened and stop the pass entirely; the
        // body-text sentinel cannot catch this itself, because SPA dialog
        // text usually already exists in the DOM, just hidden.
        const popped = dismissOpenDialogs();
        if (popped) {
          // Key appears only when meaningful, same convention as feedItemsRestored.
          actions.dialogsDismissed = (actions.dialogsDismissed || 0) + popped;
          actions.expandedCount--;
          break;
        }
        const now = sig();
        if (now === lastSig) {
          if (++stale >= 2) break;
        } else {
          stale = 0;
          lastSig = now;
        }
      }
    }
  } catch (_) {}

  // Step 3: sweep reveal-on-scroll blocks through the viewport and scroll to
  // bottom to trigger lazy-loaded content — GATED on the page actually
  // showing scroll-reveal, lazy-loading or virtualization signals. A static
  // article (the majority) must not move at all: the unconditional
  // scroll-jump on every attach was reported as unsettling, and on static
  // pages scrolling accomplishes nothing. When scrolling IS needed, the
  // document is briefly paint-suppressed (opacity) — layout, scroll geometry,
  // scroll events and IntersectionObserver all keep working — so the user
  // sees a blink instead of the page operating itself; restored in the
  // finally below, with a page-world failsafe timer that un-hides even if
  // this injected script is killed before it runs.
  // Interleaved: snapshot any detected virtualized-feed candidate's current
  // items before each scroll, since a virtualized feed may REPLACE (not
  // append) its children as scrolling proceeds.
  const feedCandidate = (() => { try { return findFeedCandidate(); } catch (_) { return null; } })();
  const reveal = (() => { try { return findRevealCandidates(); } catch (_) { return { els: 0, chars: 0, spots: [] }; } })();
  const needsRevealSweep = reveal.chars >= REVEAL_MIN_CHARS;
  let needsLazyScroll = !!feedCandidate || needsRevealSweep;
  if (!needsLazyScroll) {
    try {
      needsLazyScroll = !!document.querySelector(
        'img[loading="lazy"], [data-src], [data-original], [data-lazy-src], .lazyload, [class*="lazyload" i]'
      );
    } catch (_) {}
  }
  const originalScrollX = window.scrollX || 0;
  const originalScrollY = window.scrollY || 0;
  if (needsLazyScroll) {
    const restoredMap = new Map(); // itemHashKey -> cloned element
    const MAX_RESTORED = 30;
    function snapshotFeedItems() {
      if (!feedCandidate || restoredMap.size >= MAX_RESTORED) return;
      try {
        for (const c of feedCandidate.container.children) {
          if (fpKey(c) !== feedCandidate.fpKey) continue;
          const key = itemHashKey(c);
          if (!restoredMap.has(key)) restoredMap.set(key, c.cloneNode(true));
          if (restoredMap.size >= MAX_RESTORED) break;
        }
      } catch (_) {}
    }
    // Paint-suppress with OPACITY, not visibility. visibility is inherited —
    // setting it on <html> flips the computed style of EVERY element in the
    // page, and scroll-reveal pages choreograph against exactly that property:
    // on labuladong.online the suppression race left the article subtree stuck
    // at computed visibility:hidden after the scroll (blanking the user's page
    // AND blinding extractInPageWorld, whose hidden-mark pass then correctly
    // treated the article as hidden and killed reader mode). html's own opacity
    // paints the whole subtree nothing without touching any descendant's
    // computed styles, so the page's own state is never masked.
    const pageRoot = document.documentElement;
    try { if (pageRoot) pageRoot.style.opacity = '0'; } catch (_) {}
    try { setTimeout(() => { try { pageRoot.style.opacity = ''; } catch (_) {} }, 8000); } catch (_) {}
    // scroll-behavior:smooth animates every scrollTo, so the sweep's
    // three-frame steps move on before the viewport arrives and the restore
    // is still in flight when extraction starts (measured on the page above:
    // 11 blocks stayed transparent, 4978 of 7448 chars). behavior:'instant'
    // jumps whatever the page's CSS says. Overriding scroll-behavior inline
    // would work too, but restoring it erases a declaration the page put
    // there itself.
    // The sweep runs from the left edge even on a page the user had scrolled
    // sideways: a shifted viewport clips blocks horizontally and an observer
    // waiting for full visibility never fires (seen live: two extra blocks
    // stayed transparent). The page is paint-suppressed meanwhile; the
    // restore puts both axes back.
    function jumpTo(top, left = 0) {
      window.scrollTo({ left, top, behavior: 'instant' });
    }
    try {
      // Reveal sweep (gated above) runs ahead of the lazy-load rounds, which
      // jump straight to the bottom and so never bring the middle of the page
      // into the viewport. Each step parks the next candidate fully inside the
      // viewport -- tall ones bottom-aligned, so even an observer waiting for
      // 100% visibility fires -- and candidates that step already covers are
      // skipped. One lazy-load round stays reserved; its settle time covers
      // staggered reveals.
      if (needsRevealSweep) {
        const vh = window.innerHeight || 800;
        const spots = reveal.spots;
        let next = 0;
        let steps = 0;
        while (next < spots.length && timeLeft() > 700) {
          const s = spots[next];
          const y = Math.max(0, s.top - vh * 0.3, s.bottom - vh);
          jumpTo(y);
          steps++;
          await revealTick();
          next++;
          while (next < spots.length && spots[next].top >= y && spots[next].bottom <= y + vh) next++;
        }
        actions.revealSweep = { candidates: reveal.els, steps };
      }
      const MAX_ROUNDS = 3;
      let lastHeight = document.body ? document.body.scrollHeight : 0;
      snapshotFeedItems();
      while (actions.scrolledRounds < MAX_ROUNDS && timeLeft() > 400) {
        jumpTo(document.body ? document.body.scrollHeight : 0);
        await sleep(Math.min(500, Math.max(50, timeLeft() - 100)));
        snapshotFeedItems();
        const newHeight = document.body ? document.body.scrollHeight : 0;
        actions.scrolledRounds++;
        if (newHeight <= lastHeight) break;
        lastHeight = newHeight;
      }
    } catch (_) {
      // ignore scroll failures (e.g. the document disappeared mid-flight)
    } finally {
      try { if (pageRoot) pageRoot.style.opacity = ''; } catch (_) {}
      try { jumpTo(originalScrollY, originalScrollX); } catch (_) {}
      // Restore any snapshotted feed items no longer present live, as
      // invisible (position:absolute, off-screen) real DOM children of the
      // original container -- extractDomTreeInPageWorld's later, separate
      // extraction pass picks them up naturally via el.children, correctly
      // grouped under the same fingerprint/numbering scheme. Absolute
      // positioning (not display:none/hidden) avoids extraction's isHidden()
      // treating them as noise, while removing them from visual flow so the
      // user sees no layout shift or flash of duplicate content. This follows
      // the same live-page-mutation risk profile this function already accepts
      // for cookie dismissal and read-more expansion (both permanent, no
      // revert) -- restored clones are strictly lower-risk: additive-only and
      // invisible.
      if (feedCandidate && restoredMap.size > 0) {
        try {
          const liveKeys = new Set();
          for (const c of feedCandidate.container.children) {
            if (fpKey(c) === feedCandidate.fpKey) liveKeys.add(itemHashKey(c));
          }
          let restoredCount = 0;
          for (const [key, clone] of restoredMap) {
            if (liveKeys.has(key)) continue;
            clone.style.cssText = 'position:absolute;left:-9999px;top:-9999px;';
            clone.setAttribute('data-browsa-restored', '1');
            feedCandidate.container.appendChild(clone);
            restoredCount++;
          }
          actions.feedItemsRestored = restoredCount;
        } catch (_) {}
      }
    }
  }

  // Final sweep: nothing this pass did should leave a dialog open when the
  // real extraction runs — an open modal is high-text-density chrome that
  // Readability will happily score as the article. Covers dialogs opened by
  // anything other than a Step 2 expand click (Step 1's accept, scroll
  // handlers, a pre-existing open dialog). Key only set when non-zero,
  // same convention as feedItemsRestored.
  const swept = dismissOpenDialogs();
  if (swept) actions.dialogsDismissed = (actions.dialogsDismissed || 0) + swept;

  return actions;
}

/**
 * Runs IN THE TAB (MAIN world): after the generic extraction cascade, look
 * for signals that the page still holds content the heuristics could not
 * reach — a URL-pagination control, a same-DOM "load more" button, or
 * collapsed expanders that survived preExtractCleanup's bounded pass. The
 * result rides back on the extraction result as `deepExtractSignals` and
 * gates the escalation in lib/agentic-extract.js. Self-contained (MAIN-world
 * serialization — no sibling calls), sync, and cheap (two selector sweeps).
 */
export function detectIncompleteness({ chromeSelector } = {}) {
  const out = { nextPageHref: null, loadMore: false, expandersLeft: 0 };
  // CHROME_EXCLUDE_SELECTOR 的同值兜底（owner 见模块常量，lockstep 测试钉住）。
  const CHROME_SELECTOR = chromeSelector || 'nav, header, footer, aside, [role="navigation"], [role="menubar"], [role="complementary"], [role="search"]';
  try {
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const visible = (el) => {
      const s = getComputedStyle(el);
      return s.display !== 'none' && s.visibility !== 'hidden';
    };
    // Chrome regions never hold "read the rest of the article" controls;
    // excluding them kills the collapsed-nav-menu false positive. 与 preExtractCleanup
    // / interactiveSnapshot 的 chrome 排除对齐（含 aside/complementary/search，2026-11-03）。
    const inChrome = (el) => !!el.closest(CHROME_SELECTOR);

    // 1. Standard rel=next — the one universally safe pagination signal.
    const rel = document.querySelector('link[rel="next"][href], a[rel="next"][href]');
    if (rel) { try { out.nextPageHref = new URL(rel.getAttribute('href'), location.href).href; } catch (_) {} }

    // 2. Anchors scoped to a pagination container whose label says "next".
    //    Bare "›"/"»" symbols are breadcrumb material in the wild, so they
    //    are only trusted inside such a container.
    const NEXT_TEXT = /^(下一页|下一頁|下页|next(\s*page)?|next\s*[›»]|[›»])$/i;
    if (!out.nextPageHref) {
      const containers = document.querySelectorAll(
        '[class*="pagination" i], [class*="pager" i], [id*="pagination" i], [class*="page-nav" i], [class*="pagenav" i]'
      );
      for (const c of containers) {
        for (const a of c.querySelectorAll('a[href]')) {
          if (!visible(a)) continue;
          const label = norm(a.textContent) || norm(a.getAttribute('aria-label')) || norm(a.getAttribute('title'));
          if (NEXT_TEXT.test(label)) {
            try { out.nextPageHref = new URL(a.getAttribute('href'), location.href).href; } catch (_) {}
            break;
          }
        }
        if (out.nextPageHref) break;
      }
    }

    // 3. Global exact-text anchors — CJK labels are unambiguous on their own.
    if (!out.nextPageHref) {
      for (const a of document.querySelectorAll('a[href]')) {
        if (!visible(a) || inChrome(a)) continue;
        if (/^(下一页|下一頁|下页|next page)$/i.test(norm(a.textContent))) {
          try { out.nextPageHref = new URL(a.getAttribute('href'), location.href).href; } catch (_) {}
          break;
        }
      }
    }

    // A "next" pointing right back here (or a non-http scheme) is no page 2.
    // 同源 pin（2026-10-01）：rel=next/「下一页」锚是页面可控的——跨域 href 会让
    // 后台隐藏 tab 带用户 cookie 对第三方发起 GET 导航（GET 型 CSRF/跟踪面）。
    // 合法分页几乎总是同源；跨域丢链只是少读一页，不是功能损坏。
    if (out.nextPageHref) {
      try {
        const u = new URL(out.nextPageHref);
        if (u.href === location.href || !/^https?:/.test(u.href) || u.origin !== location.origin) out.nextPageHref = null;
      } catch (_) { out.nextPageHref = null; }
    }

    // 4. Same-DOM load-more controls (additive by contract — clicking them
    //    appends items without navigating).
    const LOADMORE_TEXT = /(加载更多|載入更多|load more|show more|view more)/i;
    const LOADMORE_CLASS = /load-more|loadmore|show-more|showmore/i;
    for (const el of document.querySelectorAll('button, [role="button"], a, [class*="load-more" i], [class*="show-more" i]')) {
      if (out.loadMore) break;
      if (!visible(el) || inChrome(el)) continue;
      const t = norm(el.textContent);
      if (LOADMORE_CLASS.test(typeof el.className === 'string' ? el.className : '')
        || (t && t.length <= 24 && LOADMORE_TEXT.test(t))) out.loadMore = true;
    }

    // 5. Collapsed expanders still around after preExtractCleanup's pass —
    //    same matcher as its Step 2 so the two counts line up.
    out.expandersLeft = [...document.querySelectorAll('[aria-expanded="false"], [class*="read-more" i], details:not([open]) > summary')]
      .filter((el) => visible(el) && !inChrome(el)).length;
  } catch (_) {}
  return out;
}

/**
 * Runs IN THE TAB (MAIN world): build the numbered control list the
 * deep-extract brain sees, tagging each control with data-browsa-ix so a
 * later clickIndexed() call can re-find it. Only NON-navigating controls are
 * listed — anchors with a real href are excluded outright, so the model can
 * never even point at something that would navigate the user's tab; URL
 * pagination is exclusively the background-tab walker's job. Self-contained.
 */
export function interactiveSnapshot({ maxChars = 5000, chromeSelector } = {}) {
  const out = { text: '', count: 0, items: [] };
  // CHROME_EXCLUDE_SELECTOR 的同值兜底（owner 见模块常量，lockstep 测试钉住）。
  const CHROME_SELECTOR = chromeSelector || 'nav, header, footer, aside, [role="navigation"], [role="menubar"], [role="complementary"], [role="search"]';
  try {
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const visible = (el) => {
      const s = getComputedStyle(el);
      return s.display !== 'none' && s.visibility !== 'hidden';
    };
    const items = [];
    for (const el of document.querySelectorAll(
      'button, [role="button"], [aria-expanded], summary, [onclick], input[type="button"], input[type="submit"], a'
    )) {
      if (items.length >= 150) break;
      if (!visible(el)) continue;
      // Anchors: only href-less (pure JS toggles) are safe to click.
      if (el.tagName === 'A') {
        const href = (el.getAttribute('href') || '').trim();
        if (href && !/^(#|javascript:)/i.test(href)) continue;
      }
      // 与 preExtractCleanup 的 inChrome / extractDomTreeInPageWorld 的 isChromeNoise
      // 对齐（2026-11-03 审计）：aside/complementary/search 里的控件（如 labuladong
      // 侧栏「清除阅读历史」）不该编号喂给 brain。lockstep：test 钉住三处选择器一致。
      if (el.closest(CHROME_SELECTOR)) continue;
      const text = norm(el.textContent).slice(0, 80);
      const label = norm(el.getAttribute('aria-label'));
      if (!text && !label) continue;
      el.setAttribute('data-browsa-ix', String(items.length));
      const expanded = el.getAttribute('aria-expanded');
      const head = `[${items.length}]<${el.tagName.toLowerCase()}${expanded != null ? ` aria-expanded=${expanded}` : ''}>`;
      items.push(head + (label && label !== text ? `${label} | ${text}` : text));
    }
    out.count = items.length;
    out.items = items;
    let text = `Page: ${norm(document.title).slice(0, 120)} — ${String(location.href).slice(0, 120)}\nClickable controls:\n${items.join('\n')}`;
    if (text.length > maxChars) text = text.slice(0, maxChars) + '\n…(list truncated)';
    out.text = text;
  } catch (_) {}
  return out;
}

/**
 * Runs IN THE TAB (MAIN world): re-find the control tagged data-browsa-ix,
 * apply the same danger-word veto preExtractCleanup uses, click it, then
 * sentinel-poll (crawl4ai's content-freshness check): compare a cheap text
 * signature before/after and poll every 100 ms until it changes or the
 * settle budget ends. Returns the next brain observation. Self-contained.
 */
export async function clickIndexed({ index = -1, settleMs = 2000, dangerSource, dangerFlags } = {}) {
  // Owner 是模块级 CLICK_DANGER_RE（经 args 下发，与 preExtractCleanup 同源）：
  // 2026-11-03 审计发现此处曾停留在旧短表，缺 clear/reset/erase/清除/清空/重置
  // /注销等破坏性动词——labuladong 侧栏「清除阅读历史」事故正是这族词。下面
  // 的字面量是漏传 args 时的同值兜底，lockstep 测试钉兜底 === 常量。
  const DANGER = dangerSource != null
    ? new RegExp(dangerSource, dangerFlags || 'i')
    : /delete|remove|purchase|buy now|checkout|\bpay\b|place order|submit|confirm|\bclear\b|\breset\b|\berase\b|\bwipe\b|\bformat\b|log ?out|sign ?out|删除|清除|清空|重置|注销|退出登录|格式化|购买|下单|支付|提交|确认订单|立即购买/i;
  const out = { found: false, clicked: false, vetoed: false, changed: false, deltaChars: 0 };
  try {
    const el = document.querySelector(`[data-browsa-ix="${index}"]`);
    if (!el) return out;
    out.found = true;
    // 与 safeClick 相同的四字段标签并集（interactiveSnapshot 用 aria-label
    // 编号 icon-only 控件，只查 textContent 的否决对它们形同虚设）。
    const label = [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.value]
      .map((s) => (s || '').trim()).filter(Boolean).join(' ');
    if (DANGER.test(label)) { out.vetoed = true; return out; }
    // Already-open controls have nothing left to reveal.
    if (el.getAttribute('aria-expanded') === 'true') return out;
    const sig = () => {
      const b = document.body;
      if (!b) return 0;
      const txt = typeof b.innerText === 'string' ? b.innerText : (b.textContent || '');
      return txt.length;
    };
    const before = sig();
    el.click();
    out.clicked = true;
    const deadline = Date.now() + Math.max(0, settleMs);
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      const now = sig();
      if (now !== before) {
        out.changed = true;
        out.deltaChars = now - before;
        break;
      }
    }
  } catch (_) {}
  return out;
}

/**
 * Generic Reader → DOM → Full cascade, used when no site-specific fast path
 * applied. Also runs the PDF-content-type safety net on empty results.
 */
async function runGenericExtraction(tab, mode, meta, textCap, result, query = '', preClean = true) {
  // Inject + run in the page's MAIN world. We pass the function as a string
  // (chrome.scripting.executeScript's `func` form serializes the function
  // body, but for a function with a closure over a large source string we
  // use `args` + a function literal).
  //
  // Pre-check that the tab still exists. Tabs can be closed (or never
  // existed) between when the side panel captured `currentTabId` and
  // when this call happens, especially with rapid tab switching. Returning
  // a typed error here is friendlier than a generic "No tab with id" throw.
  let page;
  try {
    let tabStill;
    try {
      tabStill = await chrome.tabs.get(tab.id);
    } catch (_) {
      return {
        meta,
        mode,
        error: 'tab-closed',
        text: '',
        articleTitle: meta.title || '',
        wasCapped: false
      };
    }
    // The tab may have changed URL (SPA nav, redirect) since the side
    // panel decided to act on it. Refuse to inject if it's now a chrome://
    // page or a tab we don't have scripting access to.
    if (!tabStill || !/^https?:/i.test(tabStill.url || '')) {
      return {
        meta,
        mode,
        error: 'tab-not-injectable',
        text: '',
        articleTitle: tabStill?.title || meta.title || '',
        wasCapped: false
      };
    }

    // Pre-extraction cleanup: dismiss cookie banners, expand folded content,
    // scroll to trigger lazy-loaded items. Best-effort — any failure here is
    // silently swallowed; the main extraction always runs regardless.
    if (preClean) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: preExtractCleanup,
          args: [CLICK_SAFETY_ARGS],
          world: 'MAIN'
        });
      } catch (_) { /* cleanup is always best-effort */ }
    }

    // A page that navigates (or reloads itself) while we are reading it tears
    // the frame down mid-call and chrome.scripting rejects with "Frame with ID
    // 0 was removed". That raw Chrome string used to reach the user verbatim
    // as "⚠ Failed to read page DOM: Frame with ID 0 was removed." for a tab
    // that was perfectly fine -- once preExtractCleanup's own misclick was
    // fixed (see safeClick), this is what any ordinary redirect or SPA reload
    // inside the ~3.5s cleanup window looked like.
    const inject = (func) => chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func,
      args: [{ htmlCap: textCap, query }],
      world: 'MAIN'
    }).then(([res]) => res?.result || {});

    // The two situations need opposite responses, so they are told apart by
    // URL rather than by error text. Same URL ⇒ the page reloaded itself in
    // place, which is genuinely transient, so retry once. URL moved ⇒ the
    // page the user asked to read is gone; fail with a typed code the side
    // panel can say in the user's own language, rather than silently
    // attaching whatever page replaced it.
    const FRAME_GONE = /frame .*(removed|deleted|gone)|no frame with id/i;
    const run = async (func) => {
      try {
        return await inject(func);
      } catch (e) {
        if (!FRAME_GONE.test(e?.message || '')) throw e;
        const now = await chrome.tabs.get(tab.id).catch(() => null);
        if (now && now.url === tabStill.url) {
          // The new document needs a moment to commit before it can be
          // injected into -- retrying against the dead frame would just throw
          // again (live-verified: 300ms is enough). A different failure on the
          // retry is a real one and propagates as-is.
          await new Promise((r) => setTimeout(r, 300));
          try {
            return await inject(func);
          } catch (e2) {
            if (!FRAME_GONE.test(e2?.message || '')) throw e2;
          }
        }
        const err = new Error(`the page navigated while it was being read (${now?.url || 'tab closed'})`);
        err.code = 'page-navigated';
        throw err;
      }
    };

    if (mode === 'full') {
      page = await run(extractFullInPageWorld);
    } else if (mode === 'dom') {
      page = await run(extractDomTreeInPageWorld);
    } else if (mode === 'reader') {
      // Legacy explicit reader mode — fallback to full on failure (old behaviour)
      page = await run(extractInPageWorld);
      if (page.error) {
        console.warn('browsa: reader mode failed, falling back to full', page.error);
        page = await run(extractFullInPageWorld);
        result.fallback = true;
      }
    } else {
      // 'auto' mode (default): Reader → DOM → Full cascade
      // 1. Try Readability first — best for articles/blogs
      page = await run(extractInPageWorld);
      const readerChars = (page.text || '').length;
      if (page.error || readerChars < 500) {
        // Reader failed. The most common real-world cause is a transient
        // injection failure: ensureReadabilityInjected's probe/inject can
        // silently come back {injected:false} (e.g. the probe executeScript
        // threw, or the vendor-source fetch hiccuped), leaving window.Readability/
        // window.TurndownService undefined so extractInPageWorld returns
        // "Readability not loaded in page world" / "Turndown not loaded in page
        // world" -- and background.js's ATTACH_PAGE awaits it with
        // .catch(() => {}) so the failure is invisible. Re-inject (idempotent)
        // and retry the reader ONCE before giving up to the DOM fallback. A
        // genuine parse failure ("Readability parse failed: ..."/"...no
        // content...") will fail identically on the retry and still fall
        // through to DOM -- the retry only ever helps the injection-transient
        // class of failure.
        console.log(`browsa: auto — reader gave ${readerChars} chars${page.error ? ` (error: ${page.error})` : ''}; re-injecting + retrying once`);
        try {
          await ensureReadabilityInjected(tab.id);
        } catch (_) { /* best-effort; reader may fail for a real reason */ }
        page = await run(extractInPageWorld);
        const retryChars = (page.text || '').length;
        if (!page.error && retryChars >= 500) {
          result.autoMode = 'reader';
          console.log(`browsa: auto — reader retry succeeded (${retryChars} chars)`);
        } else {
          if (page.error) console.log(`browsa: auto — reader retry also failed (error: ${page.error}); trying DOM tree`);
          else console.log(`browsa: auto — reader retry gave ${retryChars} chars; trying DOM tree`);
          const domPage = await run(extractDomTreeInPageWorld);
          const domChars = (domPage.text || '').length;
          if (domChars >= 300) {
            // DOM tree gave useful content
            page = domPage;
            result.autoMode = 'dom';
            console.log(`browsa: auto — using DOM tree (${domChars} chars)`);
          } else {
            // 3. Last resort: full innerText
            console.log(`browsa: auto — DOM gave ${domChars} chars, falling back to full`);
            page = await run(extractFullInPageWorld);
            result.autoMode = 'full';
            result.fallback = true;
          }
        }
      } else {
        result.autoMode = 'reader';
        console.log(`browsa: auto — using reader (${readerChars} chars)`);
      }
    }
  } catch (e) {
    // A typed failure already carries its own reason; re-throw it untouched so
    // the code survives for the side panel to translate, instead of burying it
    // behind the reader-cascade jargon this wrapper exists to explain.
    if (e?.code) throw e;
    throw new Error(`Failed to read page DOM: ${e.message}`);
  }

  // Suppress unused page.error for non-reader modes
  if (page.error && (mode === 'dom' || mode === 'full')) {
    page.error = null;
  }

  if (mode === 'selected') {
    const sel = (page.selection || '').trim();
    if (sel) {
      result.text = sel;
    } else {
      result.text = page.text || '';
      result.fallback = true;
    }
  } else {
    result.text = page.text || '';
    if (page.articleTitle) result.articleTitle = page.articleTitle;
    if (page.articleExcerpt) result.articleExcerpt = page.articleExcerpt;
    if (page.articleByline) result.articleByline = page.articleByline;
    if (page.articleSiteName) result.articleSiteName = page.articleSiteName;
    if (page.limitHint) result.limitHint = page.limitHint;
    // HighWire 表格占位计数（biorxiv/medrxiv 适配，2026-10-25）：透传给
    // background 的 ATTACH_PAGE，>0 才发起第二次 executeScript 去 fetch
    // expansion 提取表格图。白名单字段——这里不透传，下游永远见不到。
    if (page.highwireTableCount) result.highwireTableCount = page.highwireTableCount;
  }

  result.truncated = {
    rawTextLength: page.rawTextLength || 0,
    textLength: (result.text || '').length,
    wasCapped: !!page.wasCapped,
    textCap
  };

  // Last-resort safety net: the upfront document.contentType check in
  // tryPdfExtraction is fast but not guaranteed to catch every
  // PDF-without-".pdf-in-the-URL" case (e.g. if executeScript failed). If
  // extraction still came back empty, double-check via the actual HTTP
  // Content-Type header before giving up.
  if ((result.text || '').trim().length < 50 && mode !== 'selected' && mode !== 'screenshot') {
    const isPdf = await checkContentTypeIsPdf(tab.url);
    if (isPdf) {
      const text =
        `[PDF file — agent should fetch and read directly]\nURL: ${tab.url}\nTitle: ${meta.title}`;
      result.text = text;
      result.mode = 'pdf-url';
      result.truncated = { rawTextLength: text.length, textLength: text.length, wasCapped: false };
    }
  }

  // Content-completeness probe for the deep-extract escalation
  // (lib/agentic-extract.js). One extra cheap executeScript round trip;
  // best-effort — a failed probe just means no escalation. Runs only on
  // this generic path; site fast paths own their extraction entirely.
  try {
    const [probe] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: detectIncompleteness,
      args: [CLICK_SAFETY_ARGS],
      world: 'MAIN'
    });
    result.deepExtractSignals = probe?.result || null;
  } catch (_) { /* probe is best-effort */ }

  return result;
}

/** Cheap check for whether a tab is currently rendering a PDF, for sites that omit ".pdf" from the URL. */

/** HEAD-check whether a URL serves a PDF — last-resort fallback when the in-page check misses. */

