// lib/content-scripts/twitter-content-script.js
//
// Injected into twitter.com / x.com pages at document_start (MAIN world).
// Intercepts GraphQL API calls for individual tweet detail pages.
//
// Twitter uses GraphQL with rotating operation hashes in the path:
//   https://twitter.com/i/api/graphql/{HASH}/TweetDetail
//   https://twitter.com/i/api/graphql/{HASH}/TweetResultByRestId
//
// The hash changes with each deploy but the operation name suffix is stable.
// We match on the pathname pattern rather than the exact hash.

// GraphQL operations whose response carries the tweet/article we want. The
// path suffix is stable across query-hash deploys. Both hosts matter: the
// logged-in client calls x.com/i/api/graphql/…, the guest client calls
// api.x.com/graphql/… (2026-12-19 probe); the old host gate rejected api.x.com.
var TWITTER_GRAPHQL_OPS = ['TweetDetail', 'TweetResultByRestId', 'ArticleByTweetId'];
function twitterGraphqlOp(url) {
  if (typeof url !== 'string') return '';
  try {
    const u = new URL(url, typeof location !== 'undefined' ? location.origin : undefined);
    const host = u.hostname.toLowerCase();
    if (host !== 'x.com' && host !== 'twitter.com' && host !== 'api.x.com' && host !== 'api.twitter.com') return '';
    if (!u.pathname.includes('/graphql/')) return '';
    const path = u.pathname.replace(/\/+$/, '');
    const op = path.slice(path.lastIndexOf('/') + 1);
    return TWITTER_GRAPHQL_OPS.includes(op) ? op : '';
  } catch (_) { return ''; }
}

function isTwitterTweetUrl(url) {
  return twitterGraphqlOp(url) !== '';
}

// Navigate Twitter GraphQL response structure to find a single tweet.
// Pure: photo URLs from a legacy tweet entity's media lists (extendedEntities
// is the fuller one; entities.media mirrors it when present), in order, capped
// at 4. Videos/GIFs are skipped — only type "photo".
function tweetPhotosFromLegacy(legacy) {
  const media = legacy?.extendedEntities?.media || legacy?.extended_entities?.media || legacy?.entities?.media || [];
  const out = [];
  for (const m of media) {
    if (m?.type !== 'photo') continue;
    const url = (m.media_url_https || m.media_url || '').trim();
    if (url && !out.includes(url)) out.push(url);
    if (out.length >= 4) break;
  }
  return out;
}

// Pure: an original pbs media URL at the "large" size (≈1200px) when the
// payload gives no size query — small enough for the download budget, sharp
// enough after the ≤1024px compression. Anything off X's image CDN yields ''
// (the photo lists only ever carry first-party media).
function pbsLargePhotoUrl(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!/^https:\/\/pbs\.twimg\.com\/media\//.test(url)) return '';
  return /[?]/.test(url) ? url : url + '?name=large';
}

// Pure: photo URLs of a tweet result. The 2026-12 shape keeps media in
// `media_entities2` (its legacy.entities.media is reduced to {expanded_url});
// the legacy shape keeps the lists tweetPhotosFromLegacy reads.
function tweetPhotosFromResult(tweet, legacy) {
  const out = tweetPhotosFromLegacy(legacy);
  for (const m of (Array.isArray(tweet?.media_entities2) ? tweet.media_entities2 : [])) {
    if (m?.type !== 'photo') continue;
    const url = pbsLargePhotoUrl(m.media_url_https || m.media_url);
    if (url && !out.includes(url)) out.push(url);
    if (out.length >= 4) break;
  }
  return out;
}

// Pure: upgrade a rendered tweet-photo URL from the placeholder size the DOM
// serves (name=small / :small ≈ 240px) to medium (≈680px) — enough detail for
// a 1024px-capped canvas compression without pulling the XXL originals.
function upgradeTweetPhotoUrl(src) {
  const s = String(src || '');
  if (!s) return '';
  if (/(?:\?|&)name=small/.test(s)) return s.replace(/name=small/, 'name=medium');
  if (/:small$/.test(s)) return s.replace(/:small$/, '?name=medium');
  return s;
}

// New-shape payloads (2026-12 guest/live client) dropped legacy.full_text:
// the visible text lives in details.full_text and links are expanded through
// url_entities. The user object may carry `.core` ({name, screen_name}) where
// the legacy shape had `.legacy`; counts moved to tweet.counts on the wrapper.
function expandTweetUrls(text, urlEntities) {
  let out = String(text || '');
  if (!Array.isArray(urlEntities)) return out;
  for (const u of urlEntities) {
    const short = u?.url;
    const expanded = u?.expanded_url;
    if (!short || !expanded || short === expanded) continue;
    out = out.split(short).join(expanded);
  }
  return out;
}

// Pure: the visible tweet text. URL entities are expanded in place (t.co →
// real URL). The t.co tokens left over belong to media cards (photo/video),
// which say nothing once the media itself is attached — dropped, but only
// when the tweet does carry media: a link the payload left undescribed stays.
function cleanTweetText(rawText, urlEntities, mediaCount) {
  let out = expandTweetUrls(rawText, urlEntities).trim();
  if (mediaCount > 0) out = out.replace(/https?:\/\/t\.co\/[A-Za-z0-9]+/g, '').replace(/[ \t]{2,}/g, ' ').trim();
  return out;
}

function extractTweetFromResult(result) {
  if (!result) return null;
  // Unwrap typename wrappers
  const tweet = result.__typename === 'TweetWithVisibilityResults' ? result.tweet : result;
  if (!tweet) return null;
  const legacy = tweet.legacy || {};
  const details = tweet.details || {};
  const tweetId = String(legacy.id_str || tweet.rest_id || tweet.id_str || '').trim();
  if (!tweetId) return null;
  const noteText = (tweet?.note_tweet?.note_tweet_results?.result?.text || '').trim();
  const rawText = noteText || legacy.full_text || legacy.text || details.full_text || details.text || '';
  const urlEntities = tweet.url_entities || legacy.entities?.urls || details.entities?.urls || [];
  const media = Array.isArray(tweet.media_entities2) && tweet.media_entities2.length
    ? tweet.media_entities2
    : (legacy.extendedEntities?.media || legacy.extended_entities?.media || legacy.entities?.media || []);
  const text = cleanTweetText(rawText, urlEntities, media.length);
  const userResult = tweet.core?.user_results?.result;
  const user = userResult?.legacy || userResult?.core || {};
  const counts = tweet.counts || {};
  const createdAtMs = details.created_at_ms;
  const createdAt = legacy.created_at
    || (typeof createdAtMs === 'number' && createdAtMs > 0 ? new Date(createdAtMs).toISOString() : '');
  const photos = tweetPhotosFromResult(tweet, legacy);
  const tweetOut = {
    tweetId,
    text,
    author: String(user?.name || '').trim(),
    screenName: String(user?.screen_name || '').trim(),
    likes: legacy.favorite_count ?? counts.favorite_count ?? 0,
    retweets: legacy.retweet_count ?? counts.retweet_count ?? 0,
    replies: legacy.reply_count ?? counts.reply_count ?? 0,
    quotes: legacy.quote_count ?? counts.quote_count ?? 0,
    lang: legacy.lang || tweet.lang || '',
    createdAt,
    photos,
    rawAt: Date.now()
  };
  // Embedded article preview (TweetResultByRestId/TweetDetail carry the title,
  // preview_text and cover media; the full body arrives via ArticleByTweetId
  // and replaces this partial copy in the interceptor's map).
  const embedded = articleFromEntity(tweet.article?.article_results?.result, tweetId);
  if (embedded) tweetOut.article = embedded;
  return tweetOut;
}

// ─── X Articles (long-form posts attached to a tweet) ───────────────────────
// An article rides in a separate GraphQL response (`ArticleByTweetId`):
// data.tweet_result_by_rest_id.result.article.article_results.result.
// `content_state.blocks` is the rendered structure (header-two,
// unordered-list-item, ordered-list-item, block-quote, atomic media); `plain_text`
// is the flattened body and serves as the fallback. Atomic blocks are media
// anchors with no text; images come from media_entities/cover_media_results.
//
// Blocks are Draft.js content: `entity_ranges` link a text span to an
// `entity_map` entry (LINK → url, MEDIA → media_items[].media_id into
// media_entities), `inline_style_ranges` mark Bold. Both are restored into the
// Markdown (links as [text](url), images in place as ![图](url)) — a live
// article carried 32 links and 12 in-place figures, all silently dropped by a
// text-only conversion (2026-12-19 sweep).
function articleEntityLookup(article) {
  const cs = article?.content_state || {};
  const rawMap = cs.entity_map || cs.entityMap;
  const imageById = new Map();
  for (const m of (Array.isArray(article?.media_entities) ? article.media_entities : [])) {
    const info = m?.media_info || {};
    if (info.__typename && info.__typename !== 'ApiImage') continue;
    const url = pbsLargePhotoUrl(info.original_img_url);
    if (m?.media_id && url) imageById.set(String(m.media_id), url);
  }
  const out = new Map();
  const add = (key, value) => {
    const type = String(value?.type || '').toUpperCase();
    const data = value?.data || {};
    if (type === 'LINK' && data.url) out.set(String(key), { type: 'LINK', url: String(data.url) });
    else if (type === 'MEDIA') {
      const id = data.media_items?.[0]?.media_id ?? data.media_id;
      out.set(String(key), { type: 'MEDIA', url: id != null ? (imageById.get(String(id)) || '') : '' });
    }
  };
  if (Array.isArray(rawMap)) {
    for (const e of rawMap) if (e && e.key != null) add(e.key, e.value);
  } else if (rawMap && typeof rawMap === 'object') {
    for (const [k, v] of Object.entries(rawMap)) add(k, v);
  }
  return out;
}

// Pure: one block's text with its Draft.js ranges restored. Ranges are applied
// back-to-front so earlier offsets stay valid; overlaps keep the earlier
// (longer-first) range, and offsets are clamped to the text.
function articleApplyRanges(raw, block, entityMap) {
  const text = String(raw ?? '');
  const ranges = [];
  for (const r of (Array.isArray(block?.entity_ranges) ? block.entity_ranges : [])) {
    if (!r || typeof r.offset !== 'number' || typeof r.length !== 'number' || r.length <= 0) continue;
    const ent = entityMap.get(String(r.key));
    if (!ent) continue;
    ranges.push({ offset: r.offset, length: r.length, kind: ent.type === 'LINK' ? 'link' : 'image', url: ent.url });
  }
  for (const s of (Array.isArray(block?.inline_style_ranges) ? block.inline_style_ranges : [])) {
    if (!s || typeof s.offset !== 'number' || typeof s.length !== 'number' || s.length <= 0) continue;
    if (String(s.style || '').toLowerCase() === 'bold') ranges.push({ offset: s.offset, length: s.length, kind: 'bold' });
  }
  if (!ranges.length) return raw;
  ranges.sort((a, b) => a.offset - b.offset || b.length - a.length);
  const picked = [];
  let end = -1;
  for (const r of ranges) {
    const start = Math.max(0, Math.min(r.offset, text.length));
    const stop = Math.max(start, Math.min(r.offset + r.length, text.length));
    if (stop <= start || start < end) continue;
    end = stop;
    picked.push({ ...r, start, stop });
  }
  let out = text;
  for (let i = picked.length - 1; i >= 0; i--) {
    const r = picked[i];
    const inner = out.slice(r.start, r.stop);
    let piece;
    if (r.kind === 'bold') piece = `**${inner.trim()}**`;
    else if (r.kind === 'link') {
      const label = inner.replace(/[\[\]\n]/g, ' ').trim() || r.url;
      piece = `[${label}](${r.url})`;
    } else piece = r.url ? `![图](${r.url})` : '[图片]';
    out = out.slice(0, r.start) + piece + out.slice(r.stop);
  }
  return out;
}

function articleTextFromContentState(article) {
  const blocks = article?.content_state?.blocks;
  if (!Array.isArray(blocks) || !blocks.length) return '';
  const entityMap = articleEntityLookup(article);
  const segments = [];
  let ordered = 0;
  let listType = '';
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    const type = String(b.type || 'unstyled');
    const raw = String(b.text ?? '');
    const ranged = articleApplyRanges(raw, b, entityMap);
    if (type === 'atomic') {
      // Media anchor: keep the image marker, drop the bare placeholder space.
      const marker = String(ranged).trim();
      if (/^(?:!\[图\]\(|\[图片\])/.test(marker)) segments.push(marker);
      listType = '';
      ordered = 0;
      continue;
    }
    const text = String(ranged).trim();
    if (!text) continue;
    let line;
    if (type === 'header-one') line = '# ' + text;
    else if (type === 'header-two') line = '## ' + text;
    else if (type === 'header-three') line = '### ' + text;
    else if (type === 'header-four') line = '#### ' + text;
    else if (type === 'header-five') line = '##### ' + text;
    else if (type === 'header-six') line = '###### ' + text;
    else if (type === 'unordered-list-item') line = '- ' + text;
    else if (type === 'ordered-list-item') {
      ordered = listType === type ? ordered + 1 : 1;
      line = `${ordered}. ${text}`;
    } else if (type === 'block-quote') line = '> ' + text;
    else if (type === 'code-block') line = '```\n' + raw.trim() + '\n```';
    else line = text;
    const isList = type === 'unordered-list-item' || type === 'ordered-list-item';
    if (isList && listType === type && segments.length) segments[segments.length - 1] += '\n' + line;
    else segments.push(line);
    if (!isList) ordered = 0;
    listType = isList ? type : '';
  }
  return segments.join('\n\n').trim();
}

function articleBodyFromEntity(article) {
  const fromBlocks = articleTextFromContentState(article);
  if (fromBlocks) return fromBlocks;
  return String(article?.plain_text || article?.preview_text || '').trim();
}

function articleCoverUrl(article) {
  return pbsLargePhotoUrl(article?.cover_media_results?.result?.media_info?.original_img_url);
}

// Cover first, then the body figures in payload order. The active path fetches
// these in-page; the passive path emits them as Markdown images instead.
function articlePhotosFromEntity(article) {
  const out = [];
  const push = (url) => {
    if (url && !out.includes(url)) out.push(url);
  };
  push(articleCoverUrl(article));
  for (const m of (Array.isArray(article?.media_entities) ? article.media_entities : [])) {
    const info = m?.media_info || {};
    if (info.__typename && info.__typename !== 'ApiImage') continue;
    push(pbsLargePhotoUrl(info.original_img_url));
  }
  return out;
}

function articleFromEntity(article, tweetId) {
  if (!article || typeof article !== 'object') return null;
  const title = String(article.title || '').trim();
  const text = articleBodyFromEntity(article);
  if (!title && !text) return null;
  const hasStructuredBody = (Array.isArray(article?.content_state?.blocks) && article.content_state.blocks.length > 0)
    || !!String(article?.plain_text || '').trim();
  const out = {
    id: String(article.rest_id || article.id || '').trim(),
    title,
    text,
    cover: articleCoverUrl(article),
    photos: articlePhotosFromEntity(article),
  };
  // Embedded tweet payloads carry only title + preview_text. Flag the copy so
  // the extraction layer knows to ask the active fallback for the full body
  // when ArticleByTweetId never arrived.
  if (!hasStructuredBody) out.partial = true;
  if (tweetId) out.tweetId = String(tweetId).trim();
  return out;
}

function extractTwitterArticle(data) {
  try {
    if (!data || typeof data !== 'object') return null;
    const container = data.data?.tweet_result_by_rest_id || data.tweet_result_by_rest_id
      || data.data?.tweetResult || data.tweetResult;
    const result = container?.result || container;
    const raw = result?.article?.article_results?.result;
    if (!raw) return null;
    const tweetId = String(container?.rest_id || result?.rest_id || result?.legacy?.id_str || '').trim();
    return articleFromEntity(raw, tweetId);
  } catch (_) { return null; }
}

function extractTwitterTweet(data) {
  try {
    // TweetResultByRestId (new snake_case response and legacy camelCase)
    const byId = data?.data?.tweet_result_by_rest_id?.result
      || data?.data?.tweetResult?.result
      || data?.tweet_result_by_rest_id?.result;
    if (byId) return extractTweetFromResult(byId);

    // TweetDetail: conversation thread — the focused tweet is the one direct
    // TimelineTweet entry (ancestors/replies sit inside TimelineModule items).
    // Instructions and items carry `type`/`itemType` in the legacy shape and
    // `__typename` in the 2026-12 shape.
    const instructions =
      data?.data?.threaded_conversation_with_injections_v2?.instructions || [];
    for (const inst of instructions) {
      if ((inst.type || inst.__typename) !== 'TimelineAddEntries') continue;
      for (const entry of (inst.entries || [])) {
        const itemContent = entry?.content?.itemContent;
        if ((itemContent?.itemType || itemContent?.__typename) === 'TimelineTweet') {
          const result = itemContent?.tweet_results?.result;
          if (result) return extractTweetFromResult(result);
        }
      }
    }
    return null;
  } catch (_) {
    return null;
  }
}

// MAIN world has no chrome.runtime — pushes go out via the ISOLATED-world
// relay (lib/content-scripts/site-relay.js, injected on this same site):
// it forwards window messages to chrome.runtime.sendMessage, feeding the
// background SITE_MESSAGE_MAP / XHS_XHR_NOTE receiver. (Restored 2026-10-01;
// this channel had been silently dead since the v0.19.1 MAIN-world move.)
// The postMessage wire shape lives in lib/content-scripts/site-common.js,
// injected as the first MAIN-world script for every site (manifest ordering is
// asserted in test/site-content-scripts.test.mjs). Resolved lazily so this
// file still loads under Node for the pure-function tests.
// The forwarder is installed by site-common.js (first in this script's
// manifest entry). If that ever fails to load, this wrapper used to throw a
// TypeError into each caller's fail-open catch — the site's whole data
// channel went dark with NO diagnostic (exactly the v0.19.1 failure mode).
// Warn once per page instead, and keep the callers' fail-open contract.
function relayToHost(msg) {
  const forward = window.__browsaRelayToHost;
  if (typeof forward !== 'function') {
    if (!window.__browsaRelayMissing) {
      window.__browsaRelayMissing = true;
      console.warn('browsa: site-common.js did not load before this site script — page data cannot reach the panel');
    }
    return;
  }
  return forward(msg);
}

function installTwitterInterceptor() {
  if (typeof window === 'undefined') return false;
  if (window.__browsaTwitterInterceptorInstalled) return true;
  window.__browsaTwitterInterceptorInstalled = true;

  // TweetDetail/TweetResultByRestId and ArticleByTweetId are separate requests
  // on an article tweet page and can arrive in either order. Keep both by
  // tweet id and publish the merged object on every update: the cache write is
  // last-message-wins, so whichever arrives second must carry the other half.
  const tweetsById = new Map();
  const articlesById = new Map();

  function safeSend(tweet) {
    try { relayToHost({ type: 'TWITTER_TWEET', tweet }); } catch (_) {}
  }

  function publish(tweetId) {
    const id = String(tweetId || '').trim();
    if (!id) return;
    const tweet = tweetsById.get(id);
    const article = articlesById.get(id) || tweet?.article;
    if (!tweet && !article) return;
    const merged = tweet
      ? Object.assign({}, tweet)
      : {
          tweetId: id, text: '', author: '', screenName: '',
          likes: 0, retweets: 0, replies: 0, quotes: 0, lang: '', createdAt: '', photos: [],
        };
    if (article) {
      merged.article = article;
      const photos = [];
      for (const u of [...(Array.isArray(merged.photos) ? merged.photos : []), ...(Array.isArray(article.photos) ? article.photos : [])]) {
        if (u && !photos.includes(u)) photos.push(u);
      }
      merged.photos = photos;
    }
    safeSend(merged);
  }

  function handleGraphqlResponse(url, data) {
    const op = twitterGraphqlOp(url);
    if (!op) return;
    if (op === 'ArticleByTweetId') {
      const article = extractTwitterArticle(data);
      const pageStatusId = (typeof window !== 'undefined' && String(window.location?.pathname || '').match(/\/status\/(\d+)/) || [])[1] || '';
      const id = article?.tweetId || (article ? pageStatusId : '');
      if (article && id) {
        const withId = article.tweetId ? article : Object.assign({}, article, { tweetId: id });
        articlesById.set(id, withId);
        publish(id);
      }
      return;
    }
    const tweet = extractTwitterTweet(data);
    if (tweet?.tweetId) {
      tweetsById.set(String(tweet.tweetId), tweet);
      publish(tweet.tweetId);
    }
  }

  const nativeFetch = window.fetch?.bind(window);
  if (nativeFetch) {
    window.fetch = function browsaFetch(input, init) {
      const url = typeof input === 'string' ? input : (input?.url || '');
      const p = nativeFetch(input, init);
      if (isTwitterTweetUrl(url)) {
        p.then(r => r.clone().json())
          .then(data => handleGraphqlResponse(url, data))
          .catch(() => {});
      }
      return p;
    };
  }

  // XHR fallback
  const NativeXHR = window.XMLHttpRequest;
  if (NativeXHR?.prototype) {
    const nativeOpen = NativeXHR.prototype.open;
    const nativeSend = NativeXHR.prototype.send;
    NativeXHR.prototype.open = function(method, url) {
      this.__browsaUrl = String(url || '');
      return nativeOpen.apply(this, arguments);
    };
    NativeXHR.prototype.send = function() {
      if (isTwitterTweetUrl(this.__browsaUrl)) {
        const url = this.__browsaUrl;
        this.addEventListener('load', function() {
          try {
            handleGraphqlResponse(url, JSON.parse(this.responseText));
          } catch (_) {}
        });
      }
      return nativeSend.apply(this, arguments);
    };
  }

  return true;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    twitterGraphqlOp, isTwitterTweetUrl, extractTweetFromResult, extractTwitterTweet,
    installTwitterInterceptor, activeXFetch, extractTweetFromDom, extractTweetsFromInitState,
    tweetPhotosFromLegacy, upgradeTweetPhotoUrl, quotedTweetFromArticle,
    extractTwitterArticle, articleTextFromContentState, extractArticleFromDom,
  };
}

if (typeof window !== 'undefined') {
  installTwitterInterceptor();
}

// ---------------------------------------------------------------------------
// Active extraction (SW-injectable, MAIN world).
//
// The passive installTwitterInterceptor above only runs when chrome.runtime
// is defined — and in a MAIN-world content script it is NOT (same lesson as
// YouTube: installYouTubeInterceptor() must not guard on chrome.runtime). So
// SITE_CACHES.twitter is effectively never populated by the passive path, and
// a tweet page otherwise falls through to the generic DOM-tree dump (which
// for X's div-based layout includes all the nav/trending/sidebar chrome).
//
// This is the active fallback that actually works, mirroring the exact
// pattern of activeYouTubeFetch / activeFetchBilibiliVideo / XHS's
// tryXhsExtraction: the service worker injects this script via
// chrome.scripting.executeScript({ world: 'MAIN', func: () => activeXFetch() })
// and reads the result. Reads the current tweet (+ its visible replies) out of
// window.__INITIAL_STATE__ (X embeds the conversation in the SSR state, same
// idea as Bilibili/XHS), falling back to the rendered DOM's stable data-testid
// attributes if the state object is absent/stale.

// Map a tweet in INITIAL_STATE's entities.tweets to the compact shape the
// synthesizer expects.
function tweetFromInitState(t, users) {
  if (!t || !t.id_str) return null;
  const u = users?.[t.user_id_str];
  const legacy = t; // entities.tweets entries are already legacy-shaped
  return {
    tweetId: legacy.id_str,
    text: (legacy.full_text || legacy.text || '').trim(),
    author: (u?.name || '').trim(),
    screenName: (u?.screen_name || '').trim(),
    likes: legacy.favorite_count || 0,
    retweets: legacy.retweet_count || 0,
    replies: legacy.reply_count || 0,
    quotes: legacy.quote_count || 0,
    lang: legacy.lang || '',
    createdAt: legacy.created_at || '',
    photos: tweetPhotosFromLegacy(legacy),
    // INITIAL_STATE entries keyed by tweet id, plus the user's avatar/handle
    userId: legacy.user_id_str || '',
  };
}

// Read every tweet currently rendered in the DOM using X's stable
// data-testid attributes. Returns an array of tweet-shaped objects in DOM
// order (the conversation's visible order).
// Extract the quoted-tweet card embedded in a tweet article: the tweetText
// sitting inside the article's own `[role="link"]` quote card (EdgeEver's
// main/quote discrimination — the main text is the tweetText NOT inside a
// role=link). Quote-posts otherwise attach as a bare t.co link with the
// quoted content lost. Defensive throughout: mock articles in tests (and any
// DOM drift) degrade to `quoted: null`.
function quotedTweetFromArticle(el) {
  if (typeof el.querySelectorAll !== 'function') return null;
  try {
    const quotedNode = [...el.querySelectorAll('[data-testid="tweetText"]')]
      .find((n) => typeof n.closest === 'function' && n.closest('[role="link"]'));
    if (!quotedNode) return null;
    const text = (quotedNode.textContent || '').trim();
    if (!text) return null;
    const card = quotedNode.closest('[role="link"]');
    const line = (card?.querySelector?.('[data-testid="User-Name"]')?.textContent || '').trim();
    const m = line.match(/^([^\n]+)\n@([A-Za-z0-9_]+)/);
    return { author: m?.[1]?.trim() || '', screenName: m?.[2] || '', text };
  } catch (_) {
    return null;
  }
}

function extractTweetFromDom(root = document) {
  const out = [];
  const seen = new Set();
  try {
    const els = root.querySelectorAll('[data-testid="tweet"]');
    for (const el of els) {
      const textEl = el.querySelector('[data-testid="tweetText"]');
      const userEl = el.querySelector('[data-testid="User-Name"]');
      const text = (textEl?.textContent || '').trim();
      const authorLine = (userEl?.textContent || '').trim();
      // "Alice\n@alice" or "Alice\n@alice\n·\n2h"
      const m = authorLine.match(/^([^\n]+)\n@([A-Za-z0-9_]+)/);
      const key = text + '|' + authorLine;
      if (!text || seen.has(key)) continue;
      seen.add(key);
      const timeEl = el.querySelector('time');
      // The <time> sits inside the article's own permalink — anchors a DOM
      // tweet to its status id so activeXFetch can match it against the main
      // tweet (the first article on a self-thread page is the PARENT, not
      // the tweet the URL points at).
      const statusHref = (typeof timeEl?.closest === 'function' && timeEl.closest('a')?.getAttribute('href')) || '';
      // Rendered photos (placeholder-size URLs; upgradeTweetPhotoUrl fixes them).
      const photos = [];
      if (typeof el.querySelectorAll === 'function') {
        for (const img of el.querySelectorAll('img[data-testid="tweetPhoto"]')) {
          const src = upgradeTweetPhotoUrl(img.currentSrc || img.getAttribute?.('src') || '');
          if (/pbs\.twimg\.com\/media/.test(src) && !photos.includes(src)) photos.push(src);
          if (photos.length >= 4) break;
        }
      }
      out.push({
        tweetId: '',
        text,
        author: m?.[1]?.trim() || '',
        screenName: m?.[2] || '',
        likes: 0, retweets: 0, replies: 0, quotes: 0,
        lang: '',
        createdAt: timeEl?.getAttribute?.('datetime') || '',
        photos,
        statusHref,
        quoted: quotedTweetFromArticle(el),
        userId: '',
      });
    }
  } catch (_) {}
  return out;
}

// ─── X Article DOM fallback (2026-12 page layout) ───────────────────────────
// The current X page (guest probe 2026-12-19) carries no data-testid
// attributes and no __INITIAL_STATE__, so both old readers see nothing on an
// article tweet. The article itself is rendered under stable
// [data-article-part="title"], [data-article-part="body"] and
// [data-article-body-html] markers; read the title/body/photos from those
// when the GraphQL payloads were missed (tab opened before the extension
// loaded, SW restart, …).
function articleTextFromDom(root) {
  if (!root) return '';
  const blocks = [];
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const walk = (node) => {
    if (!node) return;
    if (node.nodeType === 3) {
      const t = norm(node.nodeValue || node.textContent || '');
      if (t) blocks.push(t);
      return;
    }
    if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) return;
    const tag = String(node.tagName || '').toUpperCase();
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'IMG') return;
    if (/^H[1-6]$/.test(tag)) {
      const t = norm(node.textContent);
      if (t) blocks.push('#'.repeat(Number(tag[1])) + ' ' + t);
      return;
    }
    if (tag === 'P') {
      const t = norm(node.textContent);
      if (t) blocks.push(t);
      return;
    }
    if (tag === 'BLOCKQUOTE') {
      const t = norm(node.textContent);
      if (t) blocks.push('> ' + t);
      return;
    }
    if (tag === 'LI') {
      const t = norm(node.textContent);
      if (t) blocks.push('- ' + t);
      return;
    }
    if (tag === 'PRE') {
      const t = String(node.textContent || '').trim();
      if (t) blocks.push('```\n' + t + '\n```');
      return;
    }
    const kids = node.childNodes || [];
    for (const c of Array.from(kids)) walk(c);
  };
  walk(root);
  return blocks.join('\n\n').trim();
}

function articlePhotosFromDom(bodyEl) {
  let scope = bodyEl;
  try {
    if (bodyEl && typeof bodyEl.closest === 'function') scope = bodyEl.closest('article') || bodyEl;
  } catch (_) {}
  if (!scope || typeof scope.querySelectorAll !== 'function') return [];
  const out = [];
  let imgs = [];
  try { imgs = scope.querySelectorAll('img'); } catch (_) { return out; }
  for (const img of Array.from(imgs || [])) {
    let src = '';
    try {
      src = img.currentSrc || (typeof img.getAttribute === 'function' && img.getAttribute('src')) || img.src || '';
    } catch (_) {}
    src = upgradeTweetPhotoUrl(src);
    if (!/^https:\/\/pbs\.twimg\.com\/media\//.test(src)) continue;
    if (!out.includes(src)) out.push(src);
  }
  return out;
}

function extractArticleFromDom(doc) {
  try {
    if (!doc || typeof doc.querySelector !== 'function') return null;
    const titleEl = doc.querySelector('[data-article-part="title"]');
    const bodyEl = doc.querySelector('[data-article-body-html]') || doc.querySelector('[data-article-part="body"]');
    if (!titleEl && !bodyEl) return null;
    const title = String((titleEl && (titleEl.textContent || titleEl.innerText)) || '').replace(/\s+/g, ' ').trim();
    const text = articleTextFromDom(bodyEl);
    if (!title && !text) return null;
    return { title, text, photos: articlePhotosFromDom(bodyEl) };
  } catch (_) {
    return null;
  }
}

// Main entry: extract the current tweet conversation from the page.
// Returns null (caller falls through to the generic cascade) when neither
// INITIAL_STATE nor the DOM yields anything — never throws.
async function activeXFetch() {
  try {
    // Use window.location, not bare `location` — the Node test harness sets
    // globalThis.window.location, not the bare global, and in the browser
    // MAIN world they're the same object.
    const loc = (typeof window !== 'undefined' && window.location) || (typeof location !== 'undefined' ? location : null);
    const statusId = (String(loc?.pathname || '').match(/\/status\/(\d+)/) || [])[1];
    const tweets = [];
    let main = null;

    // 1. Prefer INITIAL_STATE (authoritative, has engagement counts).
    try {
      const entities = window.__INITIAL_STATE__?.entities;
      const tMap = entities?.tweets || {};
      const uMap = entities?.users || {};
      const ids = Object.keys(tMap);
      if (ids.length) {
        // The main tweet is the one matching the URL status id, else the
        // first (most-recently-loaded) one.
        const ordered = statusId && tMap[statusId]
          ? [tMap[statusId], ...ids.filter((i) => i !== statusId).map((i) => tMap[i])]
          : ids.map((i) => tMap[i]);
        for (const t of ordered) {
          const tw = tweetFromInitState(t, uMap);
          if (tw) {
            if (statusId && t.id_str === statusId && !main) main = tw;
            tweets.push(tw);
          }
        }
      }
    } catch (_) {}

    // 2. DOM fallback: conversation rendered in the timeline. Prefer it when
    // INITIAL_STATE was empty; also used to fill replies the state object
    // didn't carry (e.g. an expanded thread).
    const doc = (typeof window !== 'undefined' && window.document) || (typeof document !== 'undefined' ? document : null);
    const domTweets = extractTweetFromDom(doc);
    if (!tweets.length && domTweets.length) {
      for (const t of domTweets) tweets.push(t);
    }
    // If the state had the main tweet but no visible replies, and the DOM
    // shows more tweets than the state did, merge the extras in order.
    else if (domTweets.length > tweets.length) {
      for (const t of domTweets) {
        if (!tweets.some((x) => x.text === t.text && x.author === t.author)) tweets.push(t);
      }
    }

    const domArticle = extractArticleFromDom(doc);
    if (!main && domArticle && (domArticle.title || domArticle.text)) {
      const handle = (String(loc?.pathname || '').match(/^\/([A-Za-z0-9_]+)\/status\/\d+/) || [])[1] || '';
      main = {
        tweetId: statusId || '', text: '', author: '', screenName: handle,
        likes: 0, retweets: 0, replies: 0, quotes: 0, lang: '', createdAt: '',
        photos: Array.isArray(domArticle.photos) ? domArticle.photos.slice() : [],
        article: domArticle,
      };
      tweets.push(main);
    }

    if (!main && tweets.length) main = tweets[0];
    if (!main) return null;
    // 记下 tweets 数组内的原始引用：下方采纳 DOM 文本/图/引用帖会用 Object.assign
    // 把 main 换成新对象，原对象仍留在 tweets 里。回复过滤必须按原始引用排除主推文，
    // 否则长推文/引用帖（main 被替换后）主推文会混进 replies 第一条（2026-11-03 审计）。
    const mainRef = main;

    // Long tweets: the rendered tweetText carries the FULL text even when the
    // state/GraphQL entity only has the truncated legacy rendering (note_tweet
    // bodies). Adopt the DOM text for the main tweet when it is longer —
    // matched via the article's own permalink so a self-thread parent above
    // the main tweet can't pose as it.
    const mainStatusId = main.tweetId || statusId || '';
    const domMain = mainStatusId
      ? domTweets.find((t) => (t.statusHref || '').replace(/^.*\/status\//, '/status/').endsWith('/status/' + mainStatusId))
      : null;
    if (domMain) {
      if (domMain.text.length > main.text.length) main = Object.assign({}, main, { text: domMain.text });
      if ((!Array.isArray(main.photos) || main.photos.length === 0) && domMain.photos?.length) {
        main = Object.assign({}, main, { photos: domMain.photos });
      }
      if (domMain.quoted) main = Object.assign({}, main, { quoted: domMain.quoted });
    }

    // Replies = everything after the main tweet, in order. 按原始引用排除（main
    // 可能已被 Object.assign 换成新对象）。
    const replies = tweets.filter((t) => t !== mainRef);
    const article = (domArticle && (domArticle.title || domArticle.text)) ? domArticle : (main.article || null);
    const photos = [];
    for (const u of [
      ...(Array.isArray(main.photos) ? main.photos : []),
      ...(article && Array.isArray(article.photos) ? article.photos : []),
    ]) {
      if (u && !photos.includes(u)) photos.push(u);
    }
    return {
      tweetId: main.tweetId,
      text: main.text,
      author: main.author,
      screenName: main.screenName,
      likes: main.likes,
      retweets: main.retweets,
      repliesCount: main.replies,
      quotes: main.quotes,
      lang: main.lang,
      createdAt: main.createdAt,
      photos,
      imageBase64List: await fetchTweetPhotosInPage(photos),
      article,
      quoted: main.quoted || null,
      replies: replies.map((r) => ({ text: r.text, author: r.author, screenName: r.screenName, likes: r.likes, retweets: r.retweets, createdAt: r.createdAt })),
    };
  } catch (_) {
    return null;
  }
}

// Fetch photo bytes in the page MAIN world (pbs.twimg.com serves CORS '*', so
// a plain page fetch works — no DNR/header recipe needed, same tier as the
// XHS image fetcher) and canvas-compress to ≤1024px JPEG data URLs. The
// shared implementation lives in site-common.js
// (__browsaFetchImagesAsJpegDataUrls) — it used to be a byte-twin of the
// reddit fetcher. Up to 4 photos; fail-open everywhere: an unusable
// environment (Node/jsdom tests, blocked CDN, no canvas) returns [] and the
// attach stays text+URL-only.
var siteCommon = (typeof window !== 'undefined' && window.__browsaFetchImagesAsJpegDataUrls)
  ? window.__browsaFetchImagesAsJpegDataUrls
  : require('./site-common.js').fetchImagesAsJpegDataUrls;

async function fetchTweetPhotosInPage(urls) {
  return siteCommon(urls, 4);
}

// Export both helper names for direct unit testing (the Node test harness
// cannot run chrome.scripting.executeScript, so it tests these pure-ish
// extraction helpers directly with a mocked window).
function extractTweetsFromInitState(state) {
  const entities = state?.entities;
  const tMap = entities?.tweets || {};
  const uMap = entities?.users || {};
  const out = [];
  for (const id of Object.keys(tMap)) {
    const tw = tweetFromInitState(tMap[id], uMap);
    if (tw) out.push(tw);
  }
  return out;
}
