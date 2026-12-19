// lib/site-synthesizers.js — turns cached XHR data from browsa's 9
// SITE_CACHES-backed sites (YouTube/掘金/知乎/得到/极客时间/Bilibili/雪球/
// Twitter/小宇宙) into the same {meta, mode, text, articleTitle,
// articleByline?, truncated} shape Readability/DOM extraction returns, so
// downstream code in page-extractor.js/background.js is agnostic to which
// path produced a result. Extracted out of page-extractor.js (previously
// its single largest, most mixed-responsibility file) since none of these
// are MAIN-world-injected functions — unlike the extraction functions that
// stay in page-extractor.js, these run in the normal extension context and
// have no "must be self-contained for chrome.scripting.executeScript"
// constraint, so factoring them into their own module (and testing them
// independently of the MAIN-world extraction logic) is safe.
//
// XHS is deliberately NOT here — it uses a separate xhsXhrCache Map with its
// own synthesis logic (synthesizeXhsResultFromXhr, now in
// lib/xhs-extractor.js), not the SITE_CACHES/synthesizeSiteCache dispatch this
// file covers.

// All 9 site synthesize*Result functions below build the same result shape
// (meta/mode/text/articleTitle/[articleByline]/truncated) from very
// different per-site field lists -- only this trailing shape is shared, so
// it's factored out here rather than duplicated 9 times. `truncated` is
// always `wasCapped: false` because these synthesized texts are built from
// already-small structured API responses, never subject to the same
// character-cap truncation the generic Readability/DOM-tree paths apply.
function makeSynthResult(mode, meta, text, extra = {}) {
  return {
    meta, mode, text, ...extra,
    // 站点合成器产物标记：站点路径拿到的是权威数据，长度天然可能很短
    // （推文/Reddit 短帖/小宇宙无字幕）——background auto 模式的「<200 字符
    // 视为提取失败」回退必须跳过它，否则短推文会被 jina 登录墙顶掉
    // （2026-10-16 用户抓到的残余 bug：auto 模式 + 短推文仍降级）。
    siteSynthesized: true,
    truncated: { rawTextLength: text.length, textLength: text.length, wasCapped: false }
  };
}

// 6 of the 9 synthesize functions share the same title/byline field names —
// factored out so the extraction stays in one place instead of being repeated
// as an inline object literal 6 times.
function byAuthor(data) {
  return { articleTitle: data.title || '', articleByline: data.author || '' };
}

// Formats a total-seconds count as mm:ss (used by YouTube, Bilibili,
// Xiaoyuzhou — all three had identical inline ternary/padStart expressions).
function formatMmSs(totalSeconds) {
  return `${Math.floor(totalSeconds / 60)}:${String(totalSeconds % 60).padStart(2, '0')}`;
}

export function synthesizeYouTubeResult(data, meta) {
  const duration = data.lengthSeconds > 0 ? formatMmSs(data.lengthSeconds) : '';
  const parts = [];
  if (data.author) parts.push(`**Channel**: ${data.author}${data.subsText ? ` (${data.subsText})` : ''}`);
  if (data.title) parts.push(`# ${data.title}`);

  const stats = [];
  if (data.viewsText)   stats.push(data.viewsText);
  if (data.likesText)   stats.push(`👍 ${data.likesText}`);
  if (duration)         stats.push(`时长 ${duration}`);
  if (data.publishDate) stats.push(data.publishDate);
  if (data.category)    stats.push(data.category);
  if (stats.length) parts.push(stats.join(' | '));

  if (data.shortDescription) parts.push(`**Description**: ${data.shortDescription}`);
  if (Array.isArray(data.keywords) && data.keywords.length > 0) {
    parts.push(`**Tags**: ${data.keywords.join(', ')}`);
  }
  if (Array.isArray(data.chapters) && data.chapters.length > 1) {
    parts.push(`## Chapters\n\n${data.chapters.join('\n')}`);
  }
  if (data.transcript) {
    parts.push(`## Transcript\n\n${data.transcript}`);
  } else {
    parts.push('*(No captions available for this video)*');
  }
  const text = parts.join('\n\n');
  // noTranscript flag: same structured signal as synthesizeBilibiliResult — ASR
  // detection keys off this field, NOT the `*(No captions available...)*` text
  // marker (auto mode's silent Jina fallback can rewrite ctx.text and drop it).
  return makeSynthResult('youtube', meta, text, { ...byAuthor(data), noTranscript: !data.transcript });
}

export function synthesizeJuejinResult(data, meta) {
  const parts = [];
  if (data.author)         parts.push(`**作者**: ${data.author}`);
  if (data.title)          parts.push(`# ${data.title}`);
  if (data.markContent)    parts.push(data.markContent);
  if (data.tags?.length)   parts.push('Tags: ' + data.tags.map(t => '#' + t).join(' '));
  const stats = [];
  if (data.viewCount)    stats.push(`👁 ${data.viewCount}`);
  if (data.diggCount)    stats.push(`👍 ${data.diggCount}`);
  if (data.commentCount) stats.push(`💬 ${data.commentCount}`);
  if (stats.length) parts.push(stats.join('  ·  '));
  const text = parts.join('\n\n');
  return makeSynthResult('juejin', meta, text, byAuthor(data));
}

export function synthesizeZhihuResult(data, meta) {
  const parts = [];
  if (data.author) parts.push(`**作者**: ${data.author}`);
  if (data.title)  parts.push(`# ${data.title}`);
  if (data.text)   parts.push(data.text);
  const stats = [];
  if (data.voteupCount)  stats.push(`👍 ${data.voteupCount}`);
  if (data.commentCount) stats.push(`💬 ${data.commentCount}`);
  if (stats.length) parts.push(stats.join('  ·  '));
  // Q&A: append top answers
  if (data.type === 'question' && data.answers?.length) {
    parts.push('\n## 高赞回答');
    for (const ans of data.answers.slice(0, 3)) {
      parts.push(`### ${ans.author}（👍 ${ans.voteupCount}）\n\n${ans.text}`);
    }
  }
  const text = parts.join('\n\n');
  return makeSynthResult('zhihu', meta, text, byAuthor(data));
}

export function synthesizeDedaoResult(data, meta) {
  const parts = [];
  if (data.author)  parts.push(`**作者**: ${data.author}`);
  if (data.title)   parts.push(`# ${data.title}`);
  if (data.content) parts.push(data.content);
  const text = parts.join('\n\n');
  return makeSynthResult('dedao', meta, text, byAuthor(data));
}

export function synthesizeGeektimeResult(data, meta) {
  const parts = [];
  if (data.author)  parts.push(`**作者**: ${data.author}`);
  if (data.title)   parts.push(`# ${data.title}`);
  if (data.summary) parts.push(`> ${data.summary}`);
  if (data.text)    parts.push(data.text);
  const text = parts.join('\n\n');
  return makeSynthResult('geektime', meta, text, byAuthor(data));
}

export function synthesizeBilibiliResult(data, meta) {
  const parts = [];
  if (data.author) parts.push(`**UP主**: ${data.author}`);
  if (data.title)  parts.push(`# ${data.title}`);
  if (data.tname)  parts.push(`**分区**: ${data.tname}`);
  // Multi-page videos: name which P the attach covers (the cid/subtitle/
  // duration above are all this page's, not P1's).
  if (data.pageCount > 1 && data.page) {
    parts.push(`**分P**: P${data.page}${data.part ? ` ${data.part}` : ''}`);
  }
  if (data.desc)   parts.push(data.desc);
  const duration = data.duration > 0 ? formatMmSs(data.duration) : '';
  const stats = [];
  if (data.stat?.view)     stats.push(`${data.stat.view.toLocaleString()} 播放`);
  if (data.stat?.like)     stats.push(`${data.stat.like.toLocaleString()} 点赞`);
  if (data.stat?.coin)     stats.push(`${data.stat.coin.toLocaleString()} 投币`);
  if (data.stat?.favorite) stats.push(`${data.stat.favorite.toLocaleString()} 收藏`);
  if (duration)            stats.push(`时长 ${duration}`);
  if (stats.length) parts.push(stats.join(' | '));
  // Creator-defined chapters (player API view_points), same shape as the
  // YouTube synthesizer's Chapters section.
  if (Array.isArray(data.viewPoints) && data.viewPoints.length > 1) {
    parts.push(`## 章节\n\n${data.viewPoints.join('\n')}`);
  }
  if (data.summary) parts.push(`## B站AI总结\n\n${data.summary}`);
  if (data.transcript) {
    parts.push(`## 字幕\n\n${data.transcript}`);
  }
  const text = parts.join('\n\n');
  // noTranscript flag: ASR detection keys off this structured field rather than
  // the `## 字幕` text marker — auto mode's silent Jina fallback can rewrite
  // ctx.text (a subtitle-less bilibili synthesis is <200 chars, so Jina fires),
  // silently dropping the marker. Object.assign in background.js's Jina branch
  // preserves this flag across the rewrite.
  return makeSynthResult('bilibili', meta, text, { ...byAuthor(data), noTranscript: !data.transcript });
}

export function synthesizeXueqiuResult(data, meta) {
  const parts = [];
  if (data.type === 'stock') {
    parts.push(`# ${data.name} (${data.symbol})`);
    if (data.exchange) parts.push(`**交易所**: ${data.exchange}`);
    const priceStats = [];
    if (data.current !== undefined) priceStats.push(`现价: ${data.current}`);
    if (data.percent !== undefined) priceStats.push(`涨跌幅: ${(+data.percent).toFixed(2)}%`);
    if (data.open !== undefined)    priceStats.push(`开盘: ${data.open}`);
    if (data.high !== undefined)    priceStats.push(`最高: ${data.high}`);
    if (data.low !== undefined)     priceStats.push(`最低: ${data.low}`);
    if (data.pe !== undefined && data.pe !== null) priceStats.push(`PE(TTM): ${(+data.pe).toFixed(2)}`);
    if (priceStats.length) parts.push(priceStats.join(' | '));
    if (data.marketCapital) parts.push(`**总市值**: ${(data.marketCapital / 1e8).toFixed(2)} 亿`);
    if (data.orgName) parts.push(data.orgName);
  } else if (data.type === 'post') {
    if (data.author) parts.push(`**作者**: ${data.author}`);
    if (data.title)  parts.push(`# ${data.title}`);
    if (data.text)   parts.push(data.text);
    const stats = [];
    if (data.likes)    stats.push(`${data.likes} 点赞`);
    if (data.comments) stats.push(`${data.comments} 评论`);
    if (stats.length) parts.push(stats.join(' | '));
  }
  const text = parts.join('\n\n');
  return makeSynthResult('xueqiu', meta, text, { articleTitle: data.name || data.title || '' });
}

/** True when a cached tweet clearly points at an X Article but its body is
 *  still the embedded preview / missing (passive interceptor missed the
 *  ArticleByTweetId response). The extraction layer then tries the in-page
 *  DOM article before accepting the short tweet. */
export function twitterArticleIncomplete(data) {
  if (!data || typeof data !== 'object') return false;
  const article = data.article;
  const hasRef = !!article
    || /https?:\/\/(?:www\.)?(?:x|twitter)\.com\/(?:i\/article\/|[^/\s]+\/article\/)\d+/i.test(String(data.text || ''));
  if (!hasRef) return false;
  if (!article) return true;
  if (article.partial === true) return true;
  return !(String(article.text || '').trim() || String(article.title || '').trim());
}

export function synthesizeTwitterResult(data, meta) {
  const parts = [];
  const author = [data.author, data.screenName ? `@${data.screenName}` : ''].filter(Boolean).join(' ');
  if (author) parts.push(`**作者**: ${author}`);
  if (data.text) parts.push(data.text);
  const stats = [];
  if (data.likes)    stats.push(`${data.likes} 喜欢`);
  if (data.retweets) stats.push(`${data.retweets} 转推`);
  if (data.repliesCount || data.replies) stats.push(`${data.repliesCount || data.replies} 回复`);
  if (data.quotes)   stats.push(`${data.quotes} 引用`);
  if (stats.length) parts.push(stats.join(' | '));
  // Long-form X Article attached to the tweet (2026-12-19, user report: an
  // article tweet used to attach as just the one-line tweet + stats). The
  // article body is the payload's content_state converted to Markdown; title
  // alone still renders a heading so an article without body is never silent.
  const rawArticle = data.article && (data.article.title || data.article.text) ? data.article : null;
  const article = rawArticle ? {
    title: String(rawArticle.title || '').trim(),
    text: String(rawArticle.text || '').trim(),
    cover: String(rawArticle.cover || '').trim(),
  } : null;
  // Bytes from the in-page fetcher ride ctx.imageBase64List → ATTACH_PAGE's
  // siteImageBytes conversion (entry content [text, ...images], no [图N]
  // anchors — the count line below is the only text reference).
  const inlineImages = Array.isArray(data.imageBase64List) ? data.imageBase64List.filter(Boolean) : [];
  if (article) {
    const heading = article.title ? `## 文章：${article.title}` : '## 文章';
    const cover = article.cover && !inlineImages.length ? `![封面](${article.cover})` : '';
    parts.push([heading, cover, article.text].filter(Boolean).join('\n\n'));
  }
  // URL-only photos (passive-interceptor path) go out as Markdown images so
  // the `twitter` mode's inlineImages cap hands them to the [图N] pipeline
  // (lib/page-images.js download + [图N] anchors). They used to be bare
  // `[图N] url` lines the model could not open — a photo tweet attached
  // without its photo (2026-12-19 sweep: v0.45.4's reader path had carried
  // it). Article figures already sit in the body/cover Markdown; only the
  // ones the text doesn't reference are listed here.
  const photoUrls = [];
  if (!inlineImages.length) {
    const inArticle = new Set([...(article?.text || '').matchAll(/!\[[^\]]*\]\(([^)\s]+)[^)]*\)/g)].map((m) => m[1]));
    if (article?.cover) inArticle.add(article.cover);
    for (const u of [
      ...(Array.isArray(data.photos) ? data.photos : []),
      ...(rawArticle && Array.isArray(rawArticle.photos) ? rawArticle.photos : []),
    ]) {
      if (typeof u === 'string' && u && !inArticle.has(u) && !photoUrls.includes(u)) photoUrls.push(u);
    }
  }
  if (inlineImages.length) {
    parts.push(`**配图**: ${inlineImages.length} 张（图片数据已随消息附上）`);
  } else if (photoUrls.length) {
    parts.push(`## 配图\n\n${photoUrls.map((u) => `![配图](${u})`).join('\n')}`);
  }
  // Quoted tweet (quote-post): the quoted content used to survive only as a
  // t.co link the model cannot open — render it inline when extraction got it.
  const q = data.quoted;
  if (q?.text) {
    const who = [q.author, q.screenName ? `@${q.screenName}` : ''].filter(Boolean).join(' ');
    parts.push(`## 引用\n\n${who ? `**${who}**：\n\n` : ''}> ${q.text.replace(/\n+/g, '\n> ')}`);
  }
  // Conversation: the replies visible on the tweet detail page, in order.
  // The passive XHR interceptor used to deliver only the single main tweet;
  // the active fallback (activeXFetch) also returns the visible thread so the
  // model sees the replies, not just the parent tweet.
  const replies = Array.isArray(data.replies) ? data.replies : [];
  if (replies.length) {
    const replyLines = replies.map((r, i) => {
      const who = [r.author, r.screenName ? `@${r.screenName}` : ''].filter(Boolean).join(' ');
      return `${i + 1}. ${who ? `**${who}**: ` : ''}${r.text || ''}`;
    });
    parts.push(`## 回复\n${replyLines.join('\n')}`);
  }
  const text = parts.join('\n\n');
  return makeSynthResult('twitter', meta, text, {
    articleTitle: article?.title?.slice(0, 80) || data.text?.slice(0, 80) || '',
    articleByline: data.author || '',
    // bytes survive synthesis — ATTACH_PAGE's siteImageBytes conversion turns
    // them into the entry's image parts (the count line above is text-only)
    imageBase64List: inlineImages
  });
}

// X syndication（cdn.syndication.twimg.com/tweet-result，X 自家 embed 数据源，
// 免登录）→ synthesizeTwitterResult 消费的提取形状。与 activeXFetch 的返回
// 同构，差两点：① text 是 raw rendering——末尾拖着 t.co 媒体短链，
// display_text_range 才是可见文本，按它截；② 端点不含回复，photos 由
// mediaDetails 给出（name=large 取大图；video/animated_gif 跳过并出提示行，
// 与页内路径「只取 photo」同一取舍，但这里用户连画面缩略都看不到，值得点名）。
// 纯函数；任何不合语法的载荷返回 null（调用方 fail-open 进下一级）。
export function twitterFromSyndication(p) {
  if (!p || p.__typename !== 'Tweet' || !p.id_str || !p.text) return null;
  const raw = String(p.text);
  const range = Array.isArray(p.display_text_range) ? p.display_text_range : null;
  const trimmed = range ? raw.slice(range[0], range[1]) : raw;
  const text = trimmed.trim();
  if (!text) return null;
  const media = Array.isArray(p.mediaDetails) ? p.mediaDetails : [];
  // 白名单只认 X 自家 https 图床（与 redditImagesFromJson 的 redd.it 门同型，
  // 2026-11-03 第二批审计）：拼 ?name=large 之前校验原始 URL，不合者跳过
  // ——fail-open 只缺一张图，SW 侧下载绝不追任意域。
  const photos = media
    .filter((m) => m?.type === 'photo' && /^https:\/\/pbs\.twimg\.com\//.test(String(m?.media_url_https || '')))
    .map((m) => m.media_url_https + '?name=large')
    .slice(0, 4);
  const hasVideo = media.some((m) => m?.type === 'video' || m?.type === 'animated_gif');
  return {
    tweetId: p.id_str,
    text: hasVideo && !photos.length ? text + '\n\n（此推文含视频/GIF，画面未提取）' : text,
    author: p.user?.name || '',
    screenName: p.user?.screen_name || '',
    likes: p.favorite_count || 0,
    retweets: 0,
    replies: p.conversation_count || 0,
    quotes: 0,
    lang: p.lang || '',
    createdAt: p.created_at || '',
    photos,
  };
}

export function synthesizeRedditResult(data, meta) {
  const parts = [];
  const post = data?.post || {};
  const title = post.title || '';
  if (title) parts.push(`# ${title}`);
  const metaBits = [];
  if (post.subreddit) metaBits.push(post.subreddit.startsWith('r/') ? post.subreddit : `r/${post.subreddit}`);
  if (post.author)    metaBits.push(`u/${post.author}`);
  if (post.score)     metaBits.push(`${post.score} 分`);
  if (post.numComments) metaBits.push(`${post.numComments} 条评论`);
  if (metaBits.length) parts.push(metaBits.join(' · '));
  if (post.selftext) parts.push(post.selftext);
  // Gallery/link images (JSON-API path): bytes ride ctx.imageBase64List →
  // ATTACH_PAGE's siteImageBytes conversion (entry content [text, ...images],
  // same as tweet/XHS bytes); URL-only stays as [图N] lines — the model can't
  // open URLs, but knows what it can't see.
  const redditImages = Array.isArray(post.images) ? post.images : [];
  const redditInline = Array.isArray(data.imageBase64List) ? data.imageBase64List.filter(Boolean) : [];
  if (redditInline.length) {
    parts.push(`**配图**: ${redditInline.length} 张（图片数据已随消息附上）`);
  } else if (redditImages.length) {
    parts.push(`## 配图\n\n${redditImages.map((im, i) => `[图${i + 1}] ${im.url}${im.alt ? ` ${im.alt}` : ''}`).join('\n')}`);
  }
  // Comments in tree order, indented by depth (Reddit nests replies).
  const comments = Array.isArray(data?.comments) ? data.comments : [];
  if (comments.length) {
    const lines = comments.map((c) => {
      const who = c.author ? `**${c.author}**${c.score ? ` (${c.score})` : ''}: ` : '';
      const indent = '  '.repeat(Math.min(c.depth || 0, 6));
      return `${indent}${who}${c.text || ''}`;
    });
    parts.push(`## 评论\n${lines.join('\n')}`);
  }
  const text = parts.join('\n\n');
  return makeSynthResult('reddit', meta, text, {
    articleTitle: title.slice(0, 80) || '',
    articleByline: post.author || '',
    imageBase64List: redditInline
  });
}

/**
 * 小宇宙节目页 URL 判定（纯函数，Node 可直接测试）：被动拦截器只在 SPA 重新请求
 * api.xiaoyuzhoufm.com 时才捕得到单集数据——扩展加载前打开的页面、bfcache 恢复、
 * SPA 命中本地缓存不重发请求时 SITE_CACHES 是空的。页面 URL 本身就带 eid，
 * 供 page-extractor 兜底判定，媒体地址由 buildAsrPendingCtx 的 og:audio 兜底拿。
 */
export function isXiaoyuzhouEpisodeUrl(url) {
  if (typeof url !== 'string' || !url) return false;
  try {
    const u = new URL(url);
    if (u.hostname !== 'www.xiaoyuzhoufm.com' && u.hostname !== 'xiaoyuzhoufm.com') return false;
    return /^\/episode\/[0-9a-f]{16,}$/i.test(u.pathname);
  } catch (_) {
    return false;
  }
}

export function synthesizeXiaoyuzhouResult(data, meta) {
  const parts = [];
  if (data.podcast) parts.push(`**播客**: ${data.podcast}`);
  if (data.title)   parts.push(`# ${data.title}`);
  if (data.description) parts.push(data.description);
  if (data.duration > 0) {
    parts.push(`**时长**: ${formatMmSs(data.duration)}`);
  }
  const text = parts.join('\n\n');
  // noTranscript: 节目页从不自带字幕文本——这个结构化标记让 background 的 ASR
  // 移交条件（ctx.noTranscript || subtitleSource==='asr'）对播客恒成立，与
  // youtube/bilibili 合成器的同一契约一致。
  return makeSynthResult('xiaoyuzhou', meta, text, { articleTitle: data.title || '', noTranscript: true });
}

/** Dispatch siteCache to the right synthesis function based on source tag. */
// Extract the URL query param that identifies the specific content for a given
// site — used by synthesizeSiteCache to detect SPA navigation cache staleness.
// Returns the ID string, or null if not applicable / not extractable.
function currentPageId(source, url) {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (source === 'youtube')  return u.searchParams.get('v');
    if (source === 'bilibili') return (u.pathname.match(/\/(BV[A-Za-z0-9]+)/) || [])[1] || null;
    if (source === 'xiaoyuzhou') return (u.pathname.match(/\/episode\/([A-Za-z0-9]+)/) || [])[1] || null;
  } catch (_) {}
  return null;
}

// Extract the content ID that was cached — the field name differs by site.
function cachedPageId(source, data) {
  if (source === 'youtube')  return data.videoId || null;
  if (source === 'bilibili') return data.bvid || null;
  // 小宇宙换集守卫（2026-11-05）：SPA A→B 不重发 API 时缓存仍是 A 的
  // mediaUrl——附 B 会下载 A 的音频并以 B 的 eid 污染 30 天 Ark 缓存键。
  if (source === 'xiaoyuzhou') return data.eid || null;
  return null;
}

// Which hostnames each passive-interceptor source can originate from. The
// cache is keyed by tabId only, and never cleared on navigation — so after a
// same-tab cross-site hop the first matching cache would otherwise be
// synthesized for the WRONG page (real case: Zhihu article content attached
// as context for a Bilibili video opened in the same tab).
const SOURCE_HOSTS = {
  youtube: ['youtube.com', 'youtu.be'],
  juejin: ['juejin.cn'],
  zhihu: ['zhihu.com'],
  dedao: ['dedao.cn', 'igetget.com'],
  geektime: ['geekbang.org'],
  bilibili: ['bilibili.com'],
  xueqiu: ['xueqiu.com'],
  twitter: ['x.com', 'twitter.com'],
  xiaoyuzhou: ['xiaoyuzhoufm.com'],
};

export function synthesizeSiteCache(siteCache, meta) {
  if (!siteCache?.data) return null;
  // Cross-site staleness guard: the cache's source site must match the
  // CURRENT page's hostname. Page-id matching below handles same-site SPA
  // hops for youtube/bilibili; this handles everything else.
  const hosts = SOURCE_HOSTS[siteCache.source];
  const pageUrl = meta?.url || '';
  if (hosts && pageUrl) {
    let host = '';
    try { host = new URL(pageUrl).hostname; } catch (_) {}
    if (host && !hosts.some((h) => host === h || host.endsWith('.' + h))) return null;
  }
  // Guard against SPA navigation: both YouTube and Bilibili are SPAs where the
  // user can switch to a different video without a full page load. The cache is
  // keyed by tabId, so if the intercepted XHR hasn't fired yet for the new
  // video, the cache still holds the previous one's data. Reject the cache hit
  // when the cached content ID doesn't match the current page URL.
  const cachedId  = cachedPageId(siteCache.source, siteCache.data);
  const currentId = currentPageId(siteCache.source, meta?.url);
  if (cachedId && currentId && cachedId !== currentId) return null;

  switch (siteCache.source) {
    case 'youtube':    return synthesizeYouTubeResult(siteCache.data, meta);
    case 'juejin':     return synthesizeJuejinResult(siteCache.data, meta);
    case 'zhihu':      return synthesizeZhihuResult(siteCache.data, meta);
    case 'dedao':      return synthesizeDedaoResult(siteCache.data, meta);
    case 'geektime':   return synthesizeGeektimeResult(siteCache.data, meta);
    case 'bilibili':   return synthesizeBilibiliResult(siteCache.data, meta);
    case 'xueqiu':     return synthesizeXueqiuResult(siteCache.data, meta);
    case 'twitter':    return synthesizeTwitterResult(siteCache.data, meta);
    case 'xiaoyuzhou': return synthesizeXiaoyuzhouResult(siteCache.data, meta);
    default: return null;
  }
}
