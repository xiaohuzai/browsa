// test/attach-page-video-fallback.test.mjs
//
// Regression: tryYoutubeActiveFallback / tryBilibiliActiveFallback used to
// rely on the content script having been injected at document_start (manifest
// registration). Tabs opened before the extension was installed/reloaded
// therefore silently fell back to a DOM-tree extraction even on video pages.
//
// Fix: inject the script on-demand via `files:` parameter (Chrome handles
// deduplication) before calling the extraction function, so the active fallback
// always works regardless of when the tab was opened.
//
// These tests assert that ATTACH_PAGE on a YouTube/Bilibili URL triggers an
// executeScript call that carries `files` (the on-demand injection) rather
// than the old `typeof activeYouTubeFetch !== 'function'` guard pattern.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeStorageArea } from './helpers/chrome-mock.mjs';

const localArea = makeStorageArea({
  activeProvider: 'compatible',
  providers: { compatible: { type: 'llm', baseUrl: 'http://localhost:9999', apiKey: '', model: 'test-model' } },
  autoSummarizeAttachments: false,
});
const sessionArea = makeStorageArea();

let executeScriptCalls = [];

const chromeMock = {
  runtime: {
    onMessage: { _listeners: [], addListener(fn) { this._listeners.push(fn); }, removeListener(fn) { this._listeners = this._listeners.filter(l => l !== fn); } },
    onConnect: { addListener: () => {} },
    onInstalled: { addListener: () => {} },
    sendMessage: () => {},
    connect: () => null,
    getURL: (p) => p,
    lastError: undefined
  },
  tabs: {
    onActivated: { addListener: () => {} },
    onRemoved: { addListener: () => {} },
    query: async () => [{ id: 1, url: 'https://www.youtube.com/watch?v=abc123', title: 'Test Video' }],
    get: async (id) => ({ id, url: 'https://www.youtube.com/watch?v=abc123', title: 'Test Video', favIconUrl: '' }),
  },
  sidePanel: { setOptions: () => {}, setPanelBehavior: async () => {} },
  webNavigation: {
    onHistoryStateUpdated: { addListener: () => {} },
    onCommitted: { addListener: () => {} },
    onBeforeNavigate: { addListener: () => {} },
  },
  scripting: {
    executeScript: async (opts) => {
      executeScriptCalls.push(opts);
      // When the bridge file is injected, simulate sendMessage with the fake result.
      // files injection: return nothing (void)
      if (opts.files) return [{ result: undefined }];
      // probe calls
      const body = opts.func?.toString() || '';
      if (body.includes('contentType') || body.includes('Readability') || body.includes('Turndown')) {
        return [{ result: false }];
      }
      if (opts.func?.name === 'preExtractCleanup') return [{ result: {} }];
      // YouTube activeYouTubeFetch() call
      if (body.includes('activeYouTubeFetch')) {
        return [{ result: {
          videoId: 'abc123', title: 'Test Video', author: 'Channel',
          lengthSeconds: 300, shortDescription: 'desc', transcript: '[00:01] hello',
          chapters: null, rawAt: Date.now()
        } }];
      }
      // Bilibili active fetch func
      if (body.includes('activeFetchBilibiliVideo')) {
        return [{ result: {
          bvid: 'BV1xx411c7mD', title: 'Test', upMid: 1, cid: 999,
          duration: 300, desc: 'desc', transcript: '[00:01] 测试', stat: {}
        } }];
      }
      // generic extraction fallback
      return [{ result: { text: 'mock content', rawTextLength: 12, wasCapped: false } }];
    },
  },
  storage: {
    onChanged: { addListener: () => {} },
    local: localArea,
    session: sessionArea,
  },
  alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
  contextMenus: { create: () => {}, onClicked: { addListener: () => {} } },
};

Object.defineProperty(globalThis, 'chrome', { value: chromeMock, writable: true, configurable: true });

const { handle } = await import('../background.js');

test('YouTube active fallback: injects content script (MAIN) then calls activeYouTubeFetch()', async () => {
  executeScriptCalls = [];
  const res = await handle({ type: 'ATTACH_PAGE', tabId: 1, mode: 'auto' }, { tab: { id: 1 } });
  assert.equal(res.ok, true);
  const fileInjections = executeScriptCalls.filter((c) => Array.isArray(c.files));
  assert.ok(
    fileInjections.some((c) => c.files.some((f) => f.includes('youtube-content-script.js'))),
    'must inject youtube-content-script.js'
  );
  // 2026-11-03 审计：site-common.js 必须先于站点脚本同批注入——否则 manifest 没
  // 跑过的 tab 上站点脚本走 require 桥（MAIN world 无 require）整体失效。
  const siteInjection = fileInjections.find((c) => c.files.some((f) => f.includes('youtube-content-script.js')));
  const commonIdx = siteInjection.files.findIndex((f) => f.includes('site-common.js'));
  const siteIdx = siteInjection.files.findIndex((f) => f.includes('youtube-content-script.js'));
  assert.ok(commonIdx !== -1 && commonIdx < siteIdx, 'site-common.js must precede the site script in the same injection');
});

// Bilibili variant — re-use same chrome mock with a bilibili URL
test('Bilibili active fallback: injects content script file on-demand before calling the function', async () => {
  // Override tabs mock to return a bilibili URL
  chromeMock.tabs.query = async () => [{ id: 2, url: 'https://www.bilibili.com/video/BV1xx411c7mD', title: 'Test' }];
  chromeMock.tabs.get = async (id) => ({ id, url: 'https://www.bilibili.com/video/BV1xx411c7mD', title: 'Test', favIconUrl: '' });
  chromeMock.scripting.executeScript = async (opts) => {
    executeScriptCalls.push(opts);
    if (opts.files) return [{ result: undefined }];
    const body = opts.func?.toString() || '';
    if (body.includes('contentType') || body.includes('Readability') || body.includes('Turndown')) return [{ result: false }];
    if (opts.func?.name === 'preExtractCleanup') return [{ result: {} }];
    if (body.includes('activeFetchBilibiliVideo')) {
      return [{ result: { bvid: 'BV1xx411c7mD', title: 'Test', upMid: 1, cid: 999, duration: 300, desc: 'desc', transcript: '[00:01] 测试', stat: {} } }];
    }
    return [{ result: { text: 'mock content', rawTextLength: 12, wasCapped: false } }];
  };

  executeScriptCalls = [];
  const res = await handle({ type: 'ATTACH_PAGE', tabId: 2, mode: 'auto' }, { tab: { id: 2 } });
  assert.equal(res.ok, true);
  const fileInjections = executeScriptCalls.filter((c) => Array.isArray(c.files));
  assert.ok(
    fileInjections.some((c) => c.files.some((f) => f.includes('bilibili-content-script.js'))),
    'must inject bilibili-content-script.js'
  );
});

// Regression (user report 2026-10-19): festival/活动页（/festival/jzj2023?bvid=BV…）
// was rejected by the tryBilibiliActiveFallback URL gate (`bilibili.com\/video\/`),
// so the whole bilibili pipeline never ran and attach degraded to the generic
// page dump (llms.txt + DOM text). The gate must accept activity pages whose
// bvid rides the query string.
test('Bilibili festival page (?bvid= query): active fallback must run, not fall through to generic extraction', async () => {
  const festivalUrl = 'https://www.bilibili.com/festival/jzj2023?bvid=BV1zK4y1F7pk&spm_id_from=333.1387.homepage.video_card.click';
  chromeMock.tabs.query = async () => [{ id: 4, url: festivalUrl, title: '拜年祭' }];
  chromeMock.tabs.get = async (id) => ({ id, url: festivalUrl, title: '拜年祭', favIconUrl: '' });
  const sawBilibiliFetch = { v: false };
  chromeMock.scripting.executeScript = async (opts) => {
    executeScriptCalls.push(opts);
    if (opts.files) return [{ result: undefined }];
    const body = opts.func?.toString() || '';
    if (body.includes('contentType') || body.includes('Readability') || body.includes('Turndown')) return [{ result: false }];
    if (opts.func?.name === 'preExtractCleanup') return [{ result: {} }];
    if (body.includes('activeFetchBilibiliVideo')) {
      sawBilibiliFetch.v = true;
      return [{ result: { bvid: 'BV1zK4y1F7pk', title: '英伟达GPU', upMid: 1, cid: 1298613617, duration: 1800, desc: 'desc', transcript: '[00:01] 字幕', stat: {} } }];
    }
    // generic extraction — if we ever get here, the gate failed its job
    return [{ result: { text: 'GENERIC PAGE DUMP', rawTextLength: 17, wasCapped: false } }];
  };

  executeScriptCalls = [];
  const res = await handle({ type: 'ATTACH_PAGE', tabId: 4, mode: 'auto' }, { tab: { id: 4 } });
  assert.equal(res.ok, true);
  assert.ok(sawBilibiliFetch.v, 'festival page must reach activeFetchBilibiliVideo (not the generic extractor)');
  assert.ok(
    (res.ctx?.text || '').includes('[00:01] 字幕'),
    'attached ctx must carry the bilibili transcript, not the generic page dump'
  );
});

// Regression (same-day): /shorts/、/live/、/embed/ pages were rejected by the
// tryYoutubeActiveFallback gate (`youtube.com\/watch\?`) — the videoId path
// extraction added for those forms was dead code behind the gate.
test('YouTube Shorts page (/shorts/): active fallback must run', async () => {
  const shortsUrl = 'https://www.youtube.com/shorts/dQw4w9WgXcQ';
  chromeMock.tabs.query = async () => [{ id: 5, url: shortsUrl, title: 'Short' }];
  chromeMock.tabs.get = async (id) => ({ id, url: shortsUrl, title: 'Short', favIconUrl: '' });
  const sawYoutubeFetch = { v: false };
  chromeMock.scripting.executeScript = async (opts) => {
    executeScriptCalls.push(opts);
    if (opts.files) return [{ result: undefined }];
    const body = opts.func?.toString() || '';
    if (body.includes('contentType') || body.includes('Readability') || body.includes('Turndown')) return [{ result: false }];
    if (opts.func?.name === 'preExtractCleanup') return [{ result: {} }];
    if (body.includes('activeYouTubeFetch')) {
      sawYoutubeFetch.v = true;
      return [{ result: { videoId: 'dQw4w9WgXcQ', title: 'Short', author: 'A', lengthSeconds: 30, shortDescription: 'd', transcript: '[00:01] hi', chapters: null, rawAt: Date.now() } }];
    }
    return [{ result: { text: 'GENERIC PAGE DUMP', rawTextLength: 17, wasCapped: false } }];
  };

  executeScriptCalls = [];
  const res = await handle({ type: 'ATTACH_PAGE', tabId: 5, mode: 'auto' }, { tab: { id: 5 } });
  assert.equal(res.ok, true);
  assert.ok(sawYoutubeFetch.v, 'shorts page must reach activeYouTubeFetch');
  assert.ok(
    (res.ctx?.text || '').includes('[00:01] hi'),
    'attached ctx must carry the youtube transcript, not the generic page dump'
  );
});

// X/Twitter variant: reached when the passive cache has nothing for this tab
// (page opened before the extension loaded, …) — a cache hit returns earlier.
// Tweet pages would otherwise fall through to the generic DOM dump. The active
// fallback must inject twitter-content-script.js on-demand and call
// activeXFetch(), then synthesize the tweet conversation.
test('X/Twitter active fallback: injects content script then calls activeXFetch and synthesizes the tweet', async () => {
  chromeMock.tabs.query = async () => [{ id: 3, url: 'https://x.com/jayair/status/2090596382306361380', title: 'Tweet' }];
  chromeMock.tabs.get = async (id) => ({ id, url: 'https://x.com/jayair/status/2090596382306361380', title: 'Tweet', favIconUrl: '' });
  chromeMock.scripting.executeScript = async (opts) => {
    executeScriptCalls.push(opts);
    if (opts.files) return [{ result: undefined }];
    const body = opts.func?.toString() || '';
    if (body.includes('contentType') || body.includes('Readability') || body.includes('Turndown')) return [{ result: false }];
    if (opts.func?.name === 'preExtractCleanup') return [{ result: {} }];
    if (body.includes('activeXFetch')) {
      return [{ result: {
        tweetId: '2090596382306361380', text: 'Okay let me tell you about what is happening',
        author: 'Jay', screenName: 'jayair', likes: 1115, retweets: 79, repliesCount: 65, quotes: 171,
        replies: [{ text: 'a reply', author: 'Bob', screenName: 'bob' }],
      } }];
    }
    return [{ result: { text: 'mock content', rawTextLength: 12, wasCapped: false } }];
  };

  executeScriptCalls = [];
  const res = await handle({ type: 'ATTACH_PAGE', tabId: 3, mode: 'reader' }, { tab: { id: 3 } });
  assert.equal(res.ok, true);
  const fileInjections = executeScriptCalls.filter((c) => Array.isArray(c.files));
  assert.ok(
    fileInjections.some((c) => c.files.some((f) => f.includes('twitter-content-script.js'))),
    'must inject twitter-content-script.js'
  );
  // The stored history entry must carry the tweet text (not a DOM dump) and the reply.
  const history = await chromeMock.storage.local.get('history');
  const joined = JSON.stringify(history);
  assert.match(joined, /Okay let me tell you about what is happening/, 'main tweet text must be in the attached content');
  assert.match(joined, /@jayair/, 'author handle must be in the attached content');
  assert.match(joined, /a reply/, 'the visible reply must be in the attached content');
});

// X Article regression (2026-12-19): the active path can yield an article-only
// result (tweet text absent from the new page layout); an article body is
// usable content and must not be rejected by the accept gate.
test('回归：X active fallback accepts an article-only extraction (X Article page without tweet text)', async () => {
  const url = 'https://x.com/eladgil/status/2133665154470683001';
  chromeMock.tabs.query = async () => [{ id: 7, url, title: 'X Article' }];
  chromeMock.tabs.get = async (id) => ({ id, url, title: 'X Article', favIconUrl: '' });
  chromeMock.scripting.executeScript = async (opts) => {
    executeScriptCalls.push(opts);
    if (opts.files) return [{ result: undefined }];
    const body = opts.func?.toString() || '';
    if (body.includes('contentType') || body.includes('Readability') || body.includes('Turndown')) return [{ result: false }];
    if (opts.func?.name === 'preExtractCleanup') return [{ result: {} }];
    if (body.includes('activeXFetch')) {
      return [{ result: {
        tweetId: '2133665154470683001', text: '', author: '', screenName: 'eladgil',
        likes: 0, retweets: 0, repliesCount: 0, quotes: 0,
        article: {
          title: 'AI 10X acceleration in 2027',
          text: 'Everything continues to accelerate in AI. This is the full article body.',
          photos: [],
        },
        replies: [],
      } }];
    }
    return [{ result: { text: 'mock content', rawTextLength: 12, wasCapped: false } }];
  };

  executeScriptCalls = [];
  const res = await handle({ type: 'ATTACH_PAGE', tabId: 7, mode: 'reader' }, { tab: { id: 7 } });
  assert.equal(res.ok, true);
  const history = await chromeMock.storage.local.get('history');
  const joined = JSON.stringify(history);
  assert.match(joined, /AI 10X acceleration in 2027/, 'the article title must be in the attached content');
  assert.match(joined, /This is the full article body\./, 'the article body must be in the attached content');
});

// Passive cache regression: when the tweet response carries only the embedded
// article preview (ArticleByTweetId response missed), the cache must not
// short-circuit the active in-page article extraction.
test('回归：缓存的文章推文只有预览时先走 active fallback 补全正文', async () => {
  const url = 'https://x.com/eladgil/status/2133665154470683001';
  chromeMock.tabs.query = async () => [{ id: 8, url, title: 'X Article' }];
  chromeMock.tabs.get = async (id) => ({ id, url, title: 'X Article', favIconUrl: '' });
  const cacheRes = await handle({
    type: 'TWITTER_TWEET',
    tweet: {
      tweetId: '2133665154470683001',
      text: 'So much is happening in AI. https://x.com/i/article/2133660391771426816',
      author: 'Elad Gil', screenName: 'eladgil', likes: 5, retweets: 1, replies: 0, quotes: 0,
      article: { title: 'AI 10X acceleration in 2027', text: 'preview only', partial: true },
    },
  }, { tab: { id: 8 } });
  assert.equal(cacheRes.ok, true);
  chromeMock.scripting.executeScript = async (opts) => {
    executeScriptCalls.push(opts);
    if (opts.files) return [{ result: undefined }];
    const body = opts.func?.toString() || '';
    if (body.includes('contentType') || body.includes('Readability') || body.includes('Turndown')) return [{ result: false }];
    if (opts.func?.name === 'preExtractCleanup') return [{ result: {} }];
    if (body.includes('activeXFetch')) {
      return [{ result: {
        tweetId: '2133665154470683001', text: '', author: '', screenName: 'eladgil',
        likes: 0, retweets: 0, repliesCount: 0, quotes: 0,
        article: { title: 'AI 10X acceleration in 2027', text: 'Everything continues to accelerate in AI. The real full article body.', photos: [] },
        replies: [],
      } }];
    }
    return [{ result: { text: 'mock content', rawTextLength: 12, wasCapped: false } }];
  };

  executeScriptCalls = [];
  const res = await handle({ type: 'ATTACH_PAGE', tabId: 8, mode: 'reader' }, { tab: { id: 8 } });
  assert.equal(res.ok, true);
  assert.ok(executeScriptCalls.some((c) => String(c.func || '').includes('activeXFetch')),
    'incomplete cached article must trigger the active fallback');
  const history = await chromeMock.storage.local.get('history');
  const joined = JSON.stringify(history);
  assert.match(joined, /The real full article body\./, 'full article body from the in-page fallback must win over the cached preview');
});

// 2026-12-19 sweep: the in-page reader on the 2026-12 guest DOM returns the
// article alone (no tweet markers → empty text/author/counts). Returning that
// as-is dropped the tweet the passive cache already held — the attach lost the
// tweet text, author and stats it had a moment earlier.
test('回归：缓存推文 + 页内只读到文章时合并——缓存的正文/作者/计数保留，文章取页内全文', async () => {
  const url = 'https://x.com/eladgil/status/2133665154470683001';
  chromeMock.tabs.query = async () => [{ id: 9, url, title: 'X Article' }];
  chromeMock.tabs.get = async (id) => ({ id, url, title: 'X Article', favIconUrl: '' });
  await handle({
    type: 'TWITTER_TWEET',
    tweet: {
      tweetId: '2133665154470683001',
      text: 'So much is happening in AI. https://x.com/i/article/2133660391771426816',
      author: 'Elad Gil', screenName: 'eladgil', likes: 31068, retweets: 4774, replies: 1227, quotes: 1800,
      article: { title: 'AI 10X acceleration in 2027', text: 'preview only', partial: true },
    },
  }, { tab: { id: 9 } });
  chromeMock.scripting.executeScript = async (opts) => {
    executeScriptCalls.push(opts);
    if (opts.files) return [{ result: undefined }];
    const body = opts.func?.toString() || '';
    if (body.includes('contentType') || body.includes('Readability') || body.includes('Turndown')) return [{ result: false }];
    if (opts.func?.name === 'preExtractCleanup') return [{ result: {} }];
    if (body.includes('activeXFetch')) {
      return [{ result: {
        tweetId: '2133665154470683001', text: '', author: '', screenName: 'eladgil',
        likes: 0, retweets: 0, repliesCount: 0, quotes: 0,
        article: { title: 'AI 10X acceleration in 2027', text: 'The real full article body.', photos: [] },
        replies: [],
      } }];
    }
    return [{ result: { text: 'mock content', rawTextLength: 12, wasCapped: false } }];
  };

  const res = await handle({ type: 'ATTACH_PAGE', tabId: 9, mode: 'reader' }, { tab: { id: 9 } });
  assert.equal(res.ok, true);
  const text = res.ctx.text;
  assert.match(text, /So much is happening in AI\./, 'the cached tweet text is kept');
  assert.match(text, /\*\*作者\*\*: Elad Gil @eladgil/, 'the cached author is kept');
  assert.match(text, /31068 喜欢/, 'the cached stats are kept');
  assert.match(text, /The real full article body\./, 'the in-page article body wins over the cached preview');
  assert.ok(!text.includes('preview only'));
});

// Reddit variant: no passive interceptor exists (componentized SPA), so pages
// fell through to the generic DOM dump with all the chrome (skip links, vote
// buttons, ads, footer, SML.load noise). The active fallback must inject
// reddit-content-script.js and call activeRedditFetch(), then synthesize a
// clean post + comments.
test('Reddit active fallback: injects content script then calls activeRedditFetch and synthesizes the post', async () => {
  chromeMock.tabs.query = async () => [{ id: 4, url: 'https://www.reddit.com/user/Meshyai/', title: 'Meshyai' }];
  chromeMock.tabs.get = async (id) => ({ id, url: 'https://www.reddit.com/user/Meshyai/', title: 'Meshyai', favIconUrl: '' });
  chromeMock.scripting.executeScript = async (opts) => {
    executeScriptCalls.push(opts);
    if (opts.files) return [{ result: undefined }];
    const body = opts.func?.toString() || '';
    if (body.includes('contentType') || body.includes('Readability') || body.includes('Turndown')) return [{ result: false }];
    if (opts.func?.name === 'preExtractCleanup') return [{ result: {} }];
    if (body.includes('activeRedditFetch')) {
      return [{ result: {
        post: { postId: 'abc123', title: 'Big issue with new post training', subreddit: 'opencodeCLI', author: 'Meshyai', selftext: 'Hi, so I am working on my own set of custom tools.', score: 120, numComments: 14 },
        comments: [{ author: 'EndlessZone123', score: 5, depth: 0, text: 'cant fail toolcalling if it never uses new tools' }],
      } }];
    }
    return [{ result: { text: 'mock content', rawTextLength: 12, wasCapped: false } }];
  };

  executeScriptCalls = [];
  const res = await handle({ type: 'ATTACH_PAGE', tabId: 4, mode: 'reader' }, { tab: { id: 4 } });
  assert.equal(res.ok, true);
  const fileInjections = executeScriptCalls.filter((c) => Array.isArray(c.files));
  assert.ok(
    fileInjections.some((c) => c.files.some((f) => f.includes('reddit-content-script.js'))),
    'must inject reddit-content-script.js'
  );
  const history = await chromeMock.storage.local.get('history');
  const joined = JSON.stringify(history);
  assert.match(joined, /Big issue with new post training/, 'post title must be in the attached content');
  assert.match(joined, /u\/Meshyai/, 'author must be in the attached content');
  assert.match(joined, /## 评论/, 'a comments section must be emitted');
  assert.match(joined, /cant fail toolcalling/, 'the comment text must be in the attached content');
});

// Host gate regression (2026-10-21 release audit): `/status/<digits>` is a
// generic URL shape. The active fallback must never inject the X script or hit
// the syndication endpoint on a non-X/Twitter host — otherwise a status/ticket
// page whose id happens to match a real tweet silently attaches that tweet.
test('X fallback is host-gated: /status/<digits> on another host is not a tweet', async () => {
  chromeMock.tabs.query = async () => [{ id: 6, url: 'https://example.com/status/123456', title: 'Status page' }];
  chromeMock.tabs.get = async (id) => ({ id, url: 'https://example.com/status/123456', title: 'Status page', favIconUrl: '' });
  chromeMock.scripting.executeScript = async (opts) => {
    executeScriptCalls.push(opts);
    if (opts.files) return [{ result: undefined }];
    const body = opts.func?.toString() || '';
    if (body.includes('contentType') || body.includes('Readability') || body.includes('Turndown')) return [{ result: false }];
    if (opts.func?.name === 'preExtractCleanup') return [{ result: {} }];
    return [{ result: { text: 'mock content', rawTextLength: 12, wasCapped: false } }];
  };

  executeScriptCalls = [];
  const res = await handle({ type: 'ATTACH_PAGE', tabId: 6, mode: 'reader' }, { tab: { id: 6 } });
  assert.equal(res.ok, true);
  const fileInjections = executeScriptCalls.filter((c) => Array.isArray(c.files));
  assert.ok(
    !fileInjections.some((c) => c.files.some((f) => f.includes('twitter-content-script.js'))),
    'must not inject the X content script on a non-X host'
  );
  assert.doesNotMatch(JSON.stringify(res.ctx || {}), /Okay let me tell you/,
    'must not attach a tweet fetched via syndication');
});

test('YouTube/Bilibili fallbacks are host-gated: lookalike PATHS on another host do not inject', async () => {
  // The gates matched /youtube\.com\/watch\?/ etc. against the FULL URL —
  // https://evil.com/youtube.com/watch?v=x passed and injected the site
  // script into the attacker page (X's gate got its host anchor 2026-10-21;
  // these two were the same-shape residue, 2026-11-05 audit).
  for (const url of [
    'https://evil.com/youtube.com/watch?v=abc123',
    'https://evil.com/bilibili.com/video/BV1xx411c7mD',
    'https://youtube.com.evil.com/watch?v=abc123',
    'https://bilibili.com.evil.com/video/BV1xx411c7mD',
  ]) {
    chromeMock.tabs.query = async () => [{ id: 7, url, title: 'Lookalike' }];
    chromeMock.tabs.get = async (id) => ({ id, url, title: 'Lookalike', favIconUrl: '' });
    chromeMock.scripting.executeScript = async (opts) => {
      executeScriptCalls.push(opts);
      if (opts.files) return [{ result: undefined }];
      const body = opts.func?.toString() || '';
      if (body.includes('contentType') || body.includes('Readability') || body.includes('Turndown')) return [{ result: false }];
      if (opts.func?.name === 'preExtractCleanup') return [{ result: {} }];
      return [{ result: { text: 'generic mock content long enough to avoid the jina floor threshold checks entirely', rawTextLength: 90, wasCapped: false } }];
    };
    executeScriptCalls = [];
    const res = await handle({ type: 'ATTACH_PAGE', tabId: 7, mode: 'reader' }, { tab: { id: 7 } });
    assert.equal(res.ok, true);
    const fileInjections = executeScriptCalls.filter((c) => Array.isArray(c.files));
    assert.ok(
      !fileInjections.some((c) => c.files.some((f) => /youtube-content-script|bilibili-content-script/.test(f))),
      `must not inject site scripts on ${url}`
    );
  }
});
