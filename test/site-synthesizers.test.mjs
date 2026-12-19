// test/site-synthesizers.test.mjs — unit tests for lib/site-synthesizers.js
//
// Focused on synthesizeSiteCache's SPA-navigation staleness guard, which was
// added after a real bug: YouTube/Bilibili are SPAs; switching to a different
// video in the same tab doesn't trigger a page reload, so the XHR-interception
// cache (keyed by tabId) can hold a previous video's data when the user clicks
// 📎 before the new video's XHR fires. Without the guard, the wrong video's
// transcript/metadata would be attached.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { synthesizeSiteCache, synthesizeTwitterResult, synthesizeRedditResult, synthesizeYouTubeResult, synthesizeXiaoyuzhouResult, isXiaoyuzhouEpisodeUrl, twitterFromSyndication, twitterArticleIncomplete } from '../lib/site-synthesizers.js';
import { modeCaps } from '../lib/attach-modes.js';

const fakeMeta = (url) => ({ url, title: 'Test', articleTitle: 'Test' });

// ── YouTube ────────────────────────────────────────────────────────────────

test('synthesizeSiteCache youtube: returns result when cached videoId matches current URL', () => {
  const cache = { source: 'youtube', data: { videoId: 'abc123', title: 'T', author: 'A', lengthSeconds: 0, shortDescription: '', transcript: null } };
  const result = synthesizeSiteCache(cache, fakeMeta('https://www.youtube.com/watch?v=abc123'));
  assert.ok(result, 'should return a result when IDs match');
  assert.equal(result.mode, 'youtube');
});

test('synthesizeSiteCache youtube: returns null (cache miss) when cached videoId differs from current URL — SPA navigation staleness', () => {
  const cache = { source: 'youtube', data: { videoId: 'OLD_VIDEO', title: 'Old', author: 'A', lengthSeconds: 0, shortDescription: '', transcript: null } };
  const result = synthesizeSiteCache(cache, fakeMeta('https://www.youtube.com/watch?v=NEW_VIDEO'));
  assert.equal(result, null, 'stale cache (previous video) must be rejected so the correct video is fetched');
});

test('synthesizeSiteCache youtube: accepts cache when videoId is absent (old cache format without videoId)', () => {
  const cache = { source: 'youtube', data: { title: 'T', author: 'A', lengthSeconds: 0, shortDescription: '', transcript: null } };
  const result = synthesizeSiteCache(cache, fakeMeta('https://www.youtube.com/watch?v=abc123'));
  assert.ok(result, 'no videoId in cache — should degrade gracefully rather than rejecting');
});

test('synthesizeSiteCache youtube: accepts cache when URL has no v= param (non-watch page)', () => {
  const cache = { source: 'youtube', data: { videoId: 'abc123', title: 'T', author: 'A', lengthSeconds: 0, shortDescription: '', transcript: null } };
  const result = synthesizeSiteCache(cache, fakeMeta('https://www.youtube.com/channel/UCxxx'));
  assert.ok(result, 'no v= param in URL — should not reject');
});

// ── Bilibili ───────────────────────────────────────────────────────────────

test('synthesizeSiteCache bilibili: returns result when cached bvid matches current URL', () => {
  const cache = { source: 'bilibili', data: { bvid: 'BV1xx411c7mD', title: 'T', author: 'UP', upMid: 1, cid: 1, duration: 0, desc: '', stat: {} } };
  const result = synthesizeSiteCache(cache, fakeMeta('https://www.bilibili.com/video/BV1xx411c7mD'));
  assert.ok(result, 'should return a result when bvid matches');
  assert.equal(result.mode, 'bilibili');
});

test('synthesizeSiteCache bilibili: returns null (cache miss) when cached bvid differs from current URL — SPA navigation staleness', () => {
  const cache = { source: 'bilibili', data: { bvid: 'BV1oldOldOld', title: 'Old', author: 'UP', upMid: 1, cid: 1, duration: 0, desc: '', stat: {} } };
  const result = synthesizeSiteCache(cache, fakeMeta('https://www.bilibili.com/video/BV1newNewNew'));
  assert.equal(result, null, 'stale cache (previous video) must be rejected so the correct video is fetched');
});

test('synthesizeSiteCache bilibili: accepts cache when bvid is absent (old cache format)', () => {
  const cache = { source: 'bilibili', data: { title: 'T', author: 'UP', upMid: 1, cid: 1, duration: 0, desc: '', stat: {} } };
  const result = synthesizeSiteCache(cache, fakeMeta('https://www.bilibili.com/video/BV1xx411c7mD'));
  assert.ok(result, 'no bvid in cache — should degrade gracefully');
});

// ── Non-video sites unaffected ─────────────────────────────────────────────

test('synthesizeSiteCache juejin: not affected by the SPA staleness guard (no ID field configured)', () => {
  const cache = { source: 'juejin', data: {
    articleId: '1', title: 'Article', markContent: '# hi',
    author: 'A', tags: [], viewCount: 0, diggCount: 0, commentCount: 0, collectCount: 0
  }};
  const result = synthesizeSiteCache(cache, fakeMeta('https://juejin.cn/post/1'));
  assert.ok(result, 'juejin cache must still work — staleness guard only applies to YouTube/Bilibili');
});

test('synthesizeTwitterResult: single tweet keeps the compact shape (no replies section)', () => {
  const result = synthesizeTwitterResult({ author: 'Alice', screenName: 'alice', text: 'hello world', likes: 5, retweets: 2, replies: 1, quotes: 0 }, fakeMeta('https://x.com/alice/status/1'));
  assert.equal(result.mode, 'twitter');
  assert.match(result.text, /\*\*作者\*\*: Alice @alice/);
  assert.match(result.text, /hello world/);
  assert.match(result.text, /5 喜欢/);
  assert.doesNotMatch(result.text, /## 回复/);
});

test('synthesizeTwitterResult: includes the visible replies as a numbered conversation', () => {
  const result = synthesizeTwitterResult({
    author: 'Alice', screenName: 'alice', text: 'main tweet', likes: 10, retweets: 3, repliesCount: 2, quotes: 1,
    replies: [
      { text: 'reply one', author: 'Bob', screenName: 'bob', likes: 1, retweets: 0 },
      { text: 'reply two', author: 'Carol', screenName: 'carol', likes: 0, retweets: 0 },
    ]
  }, fakeMeta('https://x.com/alice/status/1'));
  assert.match(result.text, /main tweet/);
  assert.match(result.text, /## 回复/);
  assert.match(result.text, /1\. \*\*Bob @bob\*\*: reply one/);
  assert.match(result.text, /2\. \*\*Carol @carol\*\*: reply two/);
});

test('synthesizeTwitterResult: handles old XHR shape without a replies array (stats use data.replies)', () => {
  const result = synthesizeTwitterResult({ author: 'A', screenName: 'a', text: 'old shape', likes: 0, retweets: 0, replies: 7, quotes: 0 }, fakeMeta('https://x.com/a/status/1'));
  assert.match(result.text, /7 回复/);
  assert.doesNotMatch(result.text, /## 回复/);
});

test('synthesizeRedditResult: emits title, meta line, body, and a ## 评论 comment tree with depth', () => {
  const result = synthesizeRedditResult({
    post: { title: 'Big issue', subreddit: 'opencodeCLI', author: 'Meshyai', selftext: 'the body text', score: 120, numComments: 14 },
    comments: [
      { author: 'Alice', score: 5, depth: 0, text: 'top comment' },
      { author: 'Bob', score: 2, depth: 1, text: 'nested reply' },
    ],
  }, fakeMeta('https://www.reddit.com/user/Meshyai/'));
  assert.equal(result.mode, 'reddit');
  assert.match(result.text, /# Big issue/);
  assert.match(result.text, /r\/opencodeCLI · u\/Meshyai · 120 分 · 14 条评论/);
  assert.match(result.text, /the body text/);
  assert.match(result.text, /## 评论/);
  assert.match(result.text, /\*\*Alice\*\* \(5\): top comment/);
  assert.match(result.text, /  \*\*Bob\*\* \(2\): nested reply/, 'depth-1 comment indented');
});

test('synthesizeRedditResult: degrades gracefully when post/comments are missing', () => {
  const result = synthesizeRedditResult({}, fakeMeta('https://www.reddit.com/'));
  assert.equal(result.text, '', 'empty input -> empty text, no throw');
});

test('synthesizeYouTubeResult: sets the structured noTranscript flag when there is no transcript (ASR detection)', () => {
  const noSubs = synthesizeYouTubeResult({ videoId: 'abc', title: 'T', author: 'A', lengthSeconds: 0, shortDescription: '', transcript: null }, fakeMeta('https://www.youtube.com/watch?v=abc'));
  assert.equal(noSubs.noTranscript, true, 'no transcript -> noTranscript=true so ASR detection keys off the structured flag (Jina fallback can rewrite the text marker)');
  const withSubs = synthesizeYouTubeResult({ videoId: 'abc', title: 'T', author: 'A', lengthSeconds: 0, shortDescription: '', transcript: '[00:00] hi' }, fakeMeta('https://www.youtube.com/watch?v=abc'));
  assert.equal(withSubs.noTranscript, false, 'with transcript -> noTranscript=false');
});

test('synthesizeSiteCache: rejects a cache whose source site does not match the current page (cross-tab-navigation staleness)', async () => {
  const { synthesizeSiteCache } = await import('../lib/site-synthesizers.js');
  // Same tab visited Zhihu earlier, then a Bilibili video: the tabId-keyed
  // cache still holds Zhihu data and must NOT be synthesized for the
  // Bilibili page.
  const res = synthesizeSiteCache({ source: 'zhihu', data: { foo: 'bar' } }, { url: 'https://www.bilibili.com/video/BV1x' });
  assert.equal(res, null, 'zhihu cache must not serve a bilibili page');
  const res2 = synthesizeSiteCache({ source: 'bilibili', data: { foo: 'bar' } }, { url: 'https://zhihu.com/question/1' });
  assert.equal(res2, null, 'bilibili cache must not serve a zhihu page');
});

// 小宇宙：节目页从不自带字幕文本——noTranscript 是 background ASR 移交条件的
// 结构化信号（播客恒可转写），与 youtube/bilibili 合成器同一契约。
test('xiaoyuzhou: synthesizes podcast meta and always sets noTranscript', () => {
  const meta = { url: 'https://www.xiaoyuzhoufm.com/episode/abc123', title: 'Ep 42' };
  const r = synthesizeXiaoyuzhouResult({
    podcast: '实验电台', title: '聊聊浏览器扩展', description: '本期聊了……', duration: 3725,
  }, meta);
  assert.equal(r.mode, 'xiaoyuzhou');
  assert.equal(r.articleTitle, '聊聊浏览器扩展');
  assert.ok(r.text.includes('**播客**: 实验电台'));
  assert.ok(r.text.includes('**时长**: 62:05'));
  assert.equal(r.noTranscript, true);
});

// ── 小宇宙 URL 兜底判定（拦截器缺席时 page-extractor 仍能认出节目页）──────────

test('isXiaoyuzhouEpisodeUrl: 节目 URL 判定矩阵（www/裸域、eid 长度、非节目路径、坏 URL）', () => {
  assert.equal(isXiaoyuzhouEpisodeUrl('https://www.xiaoyuzhoufm.com/episode/6a97f287f03e74ee6b03ea5b'), true);
  assert.equal(isXiaoyuzhouEpisodeUrl('https://xiaoyuzhoufm.com/episode/6a97f287f03e74ee6b03ea5b'), true, '裸域也认');
  assert.equal(isXiaoyuzhouEpisodeUrl('https://www.xiaoyuzhoufm.com/episode/abc123'), false, 'eid 过短');
  assert.equal(isXiaoyuzhouEpisodeUrl('https://www.xiaoyuzhoufm.com/episode/6a97f287f03e74ee6b03ea5b/'), false, '带尾斜杠不是节目路径的精确形态');
  assert.equal(isXiaoyuzhouEpisodeUrl('https://www.xiaoyuzhoufm.com/podcast/abc123456789012345678'), false, '播客主页不是单集');
  assert.equal(isXiaoyuzhouEpisodeUrl('https://evil.com/episode/6a97f287f03e74ee6b03ea5b'), false, '白名单外域名拒绝');
  assert.equal(isXiaoyuzhouEpisodeUrl(''), false);
  assert.equal(isXiaoyuzhouEpisodeUrl(null), false);
});

test('synthesizeXiaoyuzhouResult: 拦截器缺席时的最小数据（仅 eid）也产出 noTranscript 交接形态', () => {
  const r = synthesizeXiaoyuzhouResult({ eid: '6a97f287f03e74ee6b03ea5b' }, { url: 'https://www.xiaoyuzhoufm.com/episode/6a97f287f03e74ee6b03ea5b', title: '某期节目' });
  assert.equal(r.mode, 'xiaoyuzhou');
  assert.equal(r.noTranscript, true, '播客恒无字幕 → ASR 移交条件恒成立');
  assert.equal(r.articleTitle, '');
  assert.equal(r.meta?.url, 'https://www.xiaoyuzhoufm.com/episode/6a97f287f03e74ee6b03ea5b', 'meta.url 透传——og:audio 兜底与 xy-<eid> 缓存键靠它');
});

// ── 2026-10-07 批次：B站分P标注 + view_points 章节；推特配图 ─────────────────

import { synthesizeBilibiliResult, synthesizeZhihuResult } from '../lib/site-synthesizers.js';

test('synthesizeBilibiliResult: multi-page video labels the current P and renders view_points chapters', () => {
  const r = synthesizeBilibiliResult({
    bvid: 'BV1', title: '合集', author: 'UP', cid: 22, page: 2, pageCount: 3, part: '下',
    duration: 260, desc: '简介', stat: {},
    viewPoints: ['[01:05] 开场', '[02:10] 正题'],
  }, fakeMeta('https://www.bilibili.com/video/BV1?p=2'));
  assert.ok(r.text.includes('**分P**: P2 下'), 'current page label present');
  assert.ok(r.text.includes('## 章节'), 'view_points render as a 章节 section');
  assert.ok(r.text.includes('[01:05] 开场'));
  // Single-page video: no P label, no empty 章节 section.
  const single = synthesizeBilibiliResult({ bvid: 'BV1', title: 'T', author: 'UP', cid: 1, duration: 60, desc: '', stat: {} }, fakeMeta('https://www.bilibili.com/video/BV1'));
  assert.ok(!single.text.includes('分P'));
  assert.ok(!single.text.includes('章节'));
});

test('synthesizeTwitterResult: URL-only photos render as Markdown images, fetched bytes render as a count', () => {
  const urlOnly = synthesizeTwitterResult({
    author: 'Alice', screenName: 'alice', text: 'hi', photos: ['https://pbs.twimg.com/media/a.jpg', 'https://pbs.twimg.com/media/b.jpg'],
  }, fakeMeta('https://x.com/a/status/1'));
  assert.ok(urlOnly.text.includes('## 配图'));
  assert.ok(urlOnly.text.includes('![配图](https://pbs.twimg.com/media/a.jpg)'));
  assert.ok(urlOnly.text.includes('![配图](https://pbs.twimg.com/media/b.jpg)'));

  const withBytes = synthesizeTwitterResult({
    author: 'Alice', screenName: 'alice', text: 'hi',
    photos: ['https://pbs.twimg.com/media/a.jpg'], imageBase64List: ['data:image/jpeg;base64,xxx'],
  }, fakeMeta('https://x.com/a/status/1'));
  assert.ok(withBytes.text.includes('**配图**: 1 张（图片数据已随消息附上）'));
  assert.ok(!withBytes.text.includes('pbs.twimg.com'), 'URL list suppressed when bytes ride along');
  assert.deepEqual(withBytes.imageBase64List, ['data:image/jpeg;base64,xxx'], 'bytes survive synthesis → ATTACH_PAGE siteImageBytes conversion');
  assert.deepEqual(urlOnly.imageBase64List, [], 'URL-only path carries no byte list');

  const plain = synthesizeTwitterResult({ author: 'A', screenName: 'a', text: 'no photos' }, fakeMeta('https://x.com/a/status/1'));
  assert.ok(!plain.text.includes('配图'));
});

test('回归：synthesizeTwitterResult renders an X Article title/body/photos instead of only the one-line tweet + stats', () => {
  const result = synthesizeTwitterResult({
    author: 'Elad Gil', screenName: 'eladgil',
    text: 'So much is happening in AI. Some random musings, many probably wrong https://x.com/i/article/2133660391771426816',
    likes: 31068, retweets: 4774, repliesCount: 1227, quotes: 1800,
    article: {
      title: 'AI 10X acceleration in 2027',
      text: 'Everything continues to accelerate in AI.\n\n## Ramp into the singularity\n\nNovember 2025 was arguably one of the most important moments.',
      cover: 'https://pbs.twimg.com/media/HZxNAuKaMAAj64X.jpg?name=large',
      photos: ['https://pbs.twimg.com/media/HZxNAuKaMAAj64X.jpg?name=large'],
    },
  }, fakeMeta('https://x.com/eladgil/status/2133665154470683001'));
  assert.equal(result.mode, 'twitter');
  assert.match(result.text, /## 文章：AI 10X acceleration in 2027/);
  assert.match(result.text, /Everything continues to accelerate in AI\./);
  assert.match(result.text, /## Ramp into the singularity/);
  assert.match(result.text, /## 文章：AI 10X acceleration in 2027\n\n!\[封面\]\(https:\/\/pbs\.twimg\.com\/media\/HZxNAuKaMAAj64X\.jpg\?name=large\)/,
    'the cover image sits under the article heading');
  assert.equal(result.articleTitle, 'AI 10X acceleration in 2027', 'the article title names the attached entry');
  assert.equal(result.articleByline, 'Elad Gil');
});

// 2026-12-19 sweep: URL-only photos were emitted as bare `[图N] url` lines the
// model cannot open, and the twitter mode had no inlineImages cap — so a
// photo tweet attached without its photo (v0.45.4's reader path had carried it).
test('回归：URL-only 配图写成 Markdown 图片交给 [图N] 管线；正文已引用的文章配图与封面不重复列', () => {
  assert.equal(modeCaps('twitter').inlineImages, true, 'the twitter mode must hand its Markdown images to the [图N] pipeline');

  const photo = synthesizeTwitterResult({
    author: 'Barack Obama', screenName: 'BarackObama', text: 'Four more years.',
    photos: ['https://pbs.twimg.com/media/A7EiDWcCYAAZT1D.jpg?name=large'],
  }, fakeMeta('https://x.com/BarackObama/status/266031293945503744'));
  assert.ok(photo.text.includes('## 配图\n\n![配图](https://pbs.twimg.com/media/A7EiDWcCYAAZT1D.jpg?name=large)'));
  assert.ok(!/\[图\d+\] https?:/.test(photo.text), 'no bare URL lines the model cannot open');

  // Article figures already sit in the body Markdown, the cover under the
  // heading — neither is listed a second time.
  const article = synthesizeTwitterResult({
    author: 'A', screenName: 'a', text: 't',
    article: {
      title: 'T', cover: 'https://pbs.twimg.com/media/cover.jpg?name=large',
      text: 'Intro.\n\n![图](https://pbs.twimg.com/media/fig1.jpg?name=large)\n\nMore.',
      photos: ['https://pbs.twimg.com/media/cover.jpg?name=large', 'https://pbs.twimg.com/media/fig1.jpg?name=large', 'https://pbs.twimg.com/media/fig2.jpg?name=large'],
    },
    photos: ['https://pbs.twimg.com/media/tweet.jpg?name=large'],
  }, fakeMeta('https://x.com/a/status/1'));
  assert.equal((article.text.match(/cover\.jpg/g) || []).length, 1, 'cover referenced once');
  assert.equal((article.text.match(/fig1\.jpg/g) || []).length, 1, 'in-place figure referenced once');
  const list = article.text.slice(article.text.indexOf('## 配图'));
  assert.match(list, /!\[配图\]\(https:\/\/pbs\.twimg\.com\/media\/tweet\.jpg\?name=large\)/);
  assert.match(list, /!\[配图\]\(https:\/\/pbs\.twimg\.com\/media\/fig2\.jpg\?name=large\)/, 'an unreferenced article figure is still listed');
});

test('回归：twitterArticleIncomplete 识别只带预览/链接的文章推文，完整正文放行', () => {
  assert.equal(twitterArticleIncomplete({ text: 'see https://x.com/i/article/123', article: { title: 'T', text: 'preview', partial: true } }), true,
    'embedded preview article must be treated as incomplete');
  assert.equal(twitterArticleIncomplete({ text: 'see https://x.com/i/article/123' }), true, 'link without an article body is incomplete');
  assert.equal(twitterArticleIncomplete({ text: 'tweet', article: { title: 'T', text: 'full body' } }), false, 'full article body passes');
  assert.equal(twitterArticleIncomplete({ text: 'ordinary tweet https://x.com/someone/status/1' }), false, 'a normal tweet is not an article');
});

test('synthesizeRedditResult: gallery bytes ride the result as imageBase64List (URL-only stays list-only)', () => {
  const withBytes = synthesizeRedditResult({
    post: { title: 'T', subreddit: 'r/x', images: [{ url: 'https://i.redd.it/a.jpg' }] },
    imageBase64List: ['data:image/jpeg;base64,yyy'],
  }, fakeMeta('https://www.reddit.com/r/x/comments/1/t/'));
  assert.ok(withBytes.text.includes('**配图**: 1 张（图片数据已随消息附上）'));
  assert.deepEqual(withBytes.imageBase64List, ['data:image/jpeg;base64,yyy']);

  const urlOnly = synthesizeRedditResult({
    post: { title: 'T', images: [{ url: 'https://i.redd.it/a.jpg' }] },
  }, fakeMeta('https://www.reddit.com/r/x/comments/1/t/'));
  assert.deepEqual(urlOnly.imageBase64List, []);
});

test('synthesizeZhihuResult: single-answer shape (active fallback) renders question as heading with author/text/stats', () => {
  const r = synthesizeZhihuResult({
    type: 'answer', id: '888', title: '如何评价 X？', text: '长答案正文……',
    author: '答主', voteupCount: 120, commentCount: 9,
  }, fakeMeta('https://www.zhihu.com/question/999/answer/888'));
  assert.equal(r.mode, 'zhihu');
  assert.ok(r.text.includes('# 如何评价 X？'));
  assert.ok(r.text.includes('长答案正文……'));
  assert.ok(r.text.includes('👍 120'));
  assert.ok(!r.text.includes('高赞回答'), 'answer shape must not trigger the question-pages answer list');
});

test('synthesizeTwitterResult: quoted tweet renders as an 引用 block; absent quote adds nothing', () => {
  const withQuote = synthesizeTwitterResult({
    author: 'Alice', screenName: 'alice', text: '看看这个',
    quoted: { author: 'Bob', screenName: 'bob', text: '被引用的原推\n第二行' },
  }, fakeMeta('https://x.com/a/status/1'));
  assert.ok(withQuote.text.includes('## 引用'));
  assert.ok(withQuote.text.includes('**Bob @bob**'));
  assert.ok(withQuote.text.includes('> 被引用的原推'));
  assert.ok(withQuote.text.includes('> 第二行'), 'multi-line quote keeps blockquote markers');

  const noQuote = synthesizeTwitterResult({ author: 'A', screenName: 'a', text: 'plain' }, fakeMeta('https://x.com/a/status/1'));
  assert.ok(!noQuote.text.includes('引用'));
});

test('synthesizeRedditResult: gallery images render as [图N] lines, bytes render as a count', () => {
  const urlOnly = synthesizeRedditResult({
    post: { title: 'Gallery', subreddit: 'x', author: 'u', selftext: 'body',
            images: [{ url: 'https://i.redd.it/a.jpg', alt: 'first' }, { url: 'https://i.redd.it/b.jpg', alt: '' }] },
  }, fakeMeta('https://www.reddit.com/r/x/comments/abc/'));
  assert.ok(urlOnly.text.includes('## 配图'));
  assert.ok(urlOnly.text.includes('[图1] https://i.redd.it/a.jpg first'));
  assert.ok(urlOnly.text.includes('[图2] https://i.redd.it/b.jpg'));

  const withBytes = synthesizeRedditResult({
    post: { title: 'T', images: [{ url: 'https://i.redd.it/a.jpg', alt: '' }] },
    imageBase64List: ['data:image/jpeg;base64,xxx'],
  }, fakeMeta('https://www.reddit.com/r/x/comments/abc/'));
  assert.ok(withBytes.text.includes('**配图**: 1 张（图片数据已随消息附上）'));
  assert.ok(!withBytes.text.includes('i.redd.it'), 'URL list suppressed when bytes ride along');

  const plain = synthesizeRedditResult({ post: { title: 'T' } }, fakeMeta('https://www.reddit.com/r/x/comments/abc/'));
  assert.ok(!plain.text.includes('配图'));
});

// ── X syndication 载荷映射（twitterFromSyndication，2026-10-16 登录墙报告）──
// cdn.syndication.twimg.com/tweet-result 的 JSON → synthesizeTwitterResult 的
// 提取形状。真机载荷形状按 2110864391230947496 实测（免鉴权端点）。

test('twitterFromSyndication: display_text_range trims the trailing t.co media link; photos upgrade to name=large', () => {
  const text = '太傻逼了，实在看不下去了。\n\n这就是我为什么说北大清华50%的教授都是大傻逼的根本原因。 https://t.co/3acKIMMgsK';
  const p = {
    __typename: 'Tweet',
    id_str: '2110864391230947496',
    text,
    display_text_range: [0, 44],
    favorite_count: 165,
    conversation_count: 23,
    lang: 'zh',
    created_at: '2026-10-15T22:44:23.000Z',
    user: { name: 'lidang 立党', screen_name: 'lidangzzz' },
    mediaDetails: [
      { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/HUtL-cUWQAAXT-W.jpg' },
      { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/SECOND.jpg' },
    ],
  };
  const t = twitterFromSyndication(p);
  assert.ok(t, 'a well-formed payload must map');
  assert.equal(t.text, '太傻逼了，实在看不下去了。\n\n这就是我为什么说北大清华50%的教授都是大傻逼的根本原因。',
    'display_text_range must cut the trailing t.co link the model cannot open');
  assert.ok(!t.text.includes('t.co'), 'no shortened link may survive the trim');
  assert.equal(t.author, 'lidang 立党');
  assert.equal(t.screenName, 'lidangzzz');
  assert.equal(t.likes, 165);
  assert.equal(t.replies, 23, 'conversation_count rides as the reply count');
  assert.deepEqual(t.photos,
    ['https://pbs.twimg.com/media/HUtL-cUWQAAXT-W.jpg?name=large', 'https://pbs.twimg.com/media/SECOND.jpg?name=large'],
    'photos upgrade to the name=large rendering');
});

// 2026-11-03 第二批审计（content-5）：syndication 照片 URL 加 pbs.twimg.com
// 白名单（与 redditImagesFromJson 的 redd.it 白名单同型）——端点数据虽非页面
// 可控，SW 侧下载仍只认 X 自家图床；不合者跳过，fail-open 只缺一张图。
test('twitterFromSyndication: photo URLs are whitelisted to https://pbs.twimg.com/ before the name=large upgrade', () => {
  const base = { __typename: 'Tweet', id_str: '1', text: '看图', display_text_range: [0, 2], user: {} };
  const t = twitterFromSyndication({
    ...base,
    mediaDetails: [
      { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/OK.jpg' },
      { type: 'photo', media_url_https: 'https://evil.example.com/track.png' },
      { type: 'photo', media_url_https: 'https://pbs.twimg.com.evil.com/spoof.jpg' },
      { type: 'photo', media_url_https: 'http://pbs.twimg.com/media/insecure.jpg' },
      { type: 'photo', media_url_https: 'not a url' },
    ],
  });
  assert.deepEqual(t.photos, ['https://pbs.twimg.com/media/OK.jpg?name=large'],
    'only the genuine https pbs.twimg.com URL survives; lookalike hosts and non-https are skipped');
});

test('twitterFromSyndication: video-only media gets the un-extracted note; garbage payloads return null', () => {
  const base = { __typename: 'Tweet', id_str: '1', text: '看视频', display_text_range: [0, 3], user: {} };
  const video = twitterFromSyndication({
    ...base,
    mediaDetails: [{ type: 'video', media_url_https: 'https://pbs.twimg.com/media/v.jpg' }],
  });
  assert.match(video.text, /此推文含视频\/GIF，画面未提取/);
  assert.deepEqual(video.photos, [], 'video is not a photo — no URL lines');

  assert.equal(twitterFromSyndication(null), null);
  assert.equal(twitterFromSyndication({ __typename: 'Tweet' }), null, 'no id/text → null');
  assert.equal(twitterFromSyndication({ __typename: 'Tweet', id_str: '1', text: '' }), null, 'empty text → null');
  assert.equal(twitterFromSyndication({ __typename: 'Block', id_str: '1', text: 'x' }), null, 'wrong typename → null');
});

test('synthesizeSiteCache xiaoyuzhou: stale eid after SPA episode switch is rejected', () => {
  // The cache is keyed by tabId only. SPA A→B without a fresh API call
  // (bfcache / local cache) left A's mediaUrl behind — attach B would
  // download A's audio and poison B's 30-day Ark cache key (2026-11-05).
  const cache = { source: 'xiaoyuzhou', data: { eid: 'aaaaaaaaaaaaaaaaaaaaaaaa', title: 'Ep A', mediaUrl: 'https://media.xyzcdn.net/a.m4a' } };
  const stale = synthesizeSiteCache(cache, fakeMeta('https://www.xiaoyuzhoufm.com/episode/bbbbbbbbbbbbbbbbbbbbbbbb'));
  assert.equal(stale, null, 'previous episode cache must be rejected');
  const fresh = synthesizeSiteCache(cache, fakeMeta('https://www.xiaoyuzhoufm.com/episode/aaaaaaaaaaaaaaaaaaaaaaaa'));
  assert.ok(fresh, 'same eid synthesizes');
  const legacy = { source: 'xiaoyuzhou', data: { title: 'old format, no eid' } };
  assert.ok(synthesizeSiteCache(legacy, fakeMeta('https://www.xiaoyuzhoufm.com/episode/bbbbbbbbbbbbbbbbbbbbbbbb')),
    'old cache without eid keeps the accept-on-missing behavior');
});
