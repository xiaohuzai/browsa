// test/site-content-scripts.test.mjs
//
// The 9 site interceptors other than xhs-content-script.js (which already
// has its own test file) export their pure matcher/extractor functions via
// `module.exports` using the exact same pattern — designed to be testable
// under Node, but nobody had written the tests. This file covers all 9:
// bilibili, youtube, twitter, zhihu, dedao, geektime, juejin, xueqiu,
// xiaoyuzhou.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
function loadContentScript(name) {
  return require(fileURLToPath(new URL(`../lib/content-scripts/${name}`, import.meta.url)));
}

// ============================================================================
// bilibili-content-script.js
// ============================================================================
{
  const { isBilibiliViewUrl, isBilibiliPlayerUrl, extractBilibiliVideo, installBilibiliInterceptor, md5, wbiSign, activeFetchBilibiliVideo, bilibiliBvidFromUrl, bilibiliAidFromUrl, bilibiliPageFromUrl } =
    loadContentScript('bilibili-content-script.js');

  test('bilibili: isBilibiliViewUrl matches the video-view endpoint only', () => {
    assert.equal(isBilibiliViewUrl('https://api.bilibili.com/x/web-interface/view?bvid=BV1x'), true);
    assert.equal(isBilibiliViewUrl('https://api.bilibili.com/x/web-interface/view/conclusion/get'), false, 'the AI-summary endpoint must not match the view matcher');
    assert.equal(isBilibiliViewUrl('https://example.com/x/web-interface/view'), false);
    assert.equal(isBilibiliViewUrl(null), false);
    assert.equal(isBilibiliViewUrl('not a url'), false);
  });

  test('bilibili: the video object has exactly ONE mapping (active fetch reuses extractBilibiliVideo)', async () => {
    // 2026-11-03: the active-fetch path carried an inline copy of the whole 16-field
    // mapping; it had already drifted once on `pages[0].cid`, which is how a P1 page
    // ended up with P2's subtitles (lib/content-scripts/AGENTS.md). Pin the single
    // homepage of the mapping: one rawAt stamp, one bvid/id fallback entry point.
    const fs = await import('node:fs/promises');
    const src = await fs.readFile(new URL('../lib/content-scripts/bilibili-content-script.js', import.meta.url), 'utf8');
    assert.equal((src.match(/rawAt: Date\.now\(\)/g) || []).length, 1,
      'exactly one video-object literal — a second copy drifts silently');
    assert.match(src, /fallbackBvid: bvid/,
      'the active fetch passes its URL-derived id into the shared mapping instead of rebuilding the object');
  });

  test('bilibili: isBilibiliPlayerUrl matches both the WBI and legacy player paths', () => {
    assert.equal(isBilibiliPlayerUrl('https://api.bilibili.com/x/player/wbi/v2?bvid=x'), true);
    assert.equal(isBilibiliPlayerUrl('https://api.bilibili.com/x/player/v2?bvid=x'), true);
    assert.equal(isBilibiliPlayerUrl('https://api.bilibili.com/x/player/v3'), false);
  });

  test('bilibili: isBilibiliViewUrl resolves a relative path via location.origin', () => {
    const prev = globalThis.location;
    globalThis.location = { origin: 'https://api.bilibili.com' };
    try {
      assert.equal(isBilibiliViewUrl('/x/web-interface/view?bvid=x'), true);
    } finally {
      if (prev === undefined) delete globalThis.location; else globalThis.location = prev;
    }
  });

  test('bilibili: extractBilibiliVideo maps a real-shaped response and defaults missing stats', () => {
    const video = extractBilibiliVideo({
      data: {
        bvid: 'BV1xx411c7mD', title: ' Title ', desc: ' Desc ',
        owner: { name: 'Author', mid: 42 }, tname: 'Tech', duration: 300,
        pages: [{ cid: 999 }],
        stat: { view: 100, like: 10, coin: 5, favorite: 3, reply: 2 }
      }
    });
    assert.equal(video.bvid, 'BV1xx411c7mD');
    assert.equal(video.title, 'Title');
    assert.equal(video.author, 'Author');
    assert.equal(video.upMid, 42);
    assert.equal(video.cid, 999);
    assert.equal(video.stat.view, 100);
  });

  test('bilibili: extractBilibiliVideo returns null without a bvid, and defaults stat fields to 0', () => {
    assert.equal(extractBilibiliVideo({ data: {} }), null);
    assert.equal(extractBilibiliVideo({}), null);
    const video = extractBilibiliVideo({ data: { bvid: 'BV1' } });
    assert.deepEqual(video.stat, { view: 0, like: 0, coin: 0, favorite: 0, reply: 0 });
  });

  test('bilibili: md5 matches known RFC 1321 test vectors', () => {
    assert.equal(md5(''), 'd41d8cd98f00b204e9800998ecf8427e');
    assert.equal(md5('abc'), '900150983cd24fb0d6963f7d28e17f72');
  });

  test('bilibili: wbiSign produces a query string self-consistent with the exported md5', () => {
    const signed = wbiSign({ bvid: 'BV1', cid: '123' }, 'a'.repeat(32), 'b'.repeat(32));
    assert.match(signed, /&w_rid=[a-f0-9]{32}$/, 'must end with a 32-char hex md5 digest');
    const [query, wRidPart] = signed.split('&w_rid=');
    // Re-derive the mixin key with the same algorithm and confirm the hash matches —
    // this pins the WBI signing algorithm's structure without depending on real bilibili keys.
    assert.equal(query.includes('bvid=BV1'), true);
    assert.equal(query.includes('cid=123'), true);
    assert.equal(query.includes('wts='), true);
    assert.equal(wRidPart.length, 32);
  });

  test('bilibili: wbiSign strips !\'()* from param values before signing (documented WBI quirk)', () => {
    const signed = wbiSign({ q: "a!'()*b" }, 'x'.repeat(32), 'y'.repeat(32));
    const [query] = signed.split('&w_rid=');
    assert.ok(query.includes('q=ab') || decodeURIComponent(query).includes('q=ab'), `special chars must be stripped from the signed query, got: ${query}`);
  });

  test('bilibili: installBilibiliInterceptor is a no-op outside a browser context', () => {
    assert.equal(installBilibiliInterceptor(), false);
  });

  // Regression: activeFetchBilibiliVideo used to require window.__INITIAL_STATE__.videoData
  // and throw when it was absent, silently falling back to a generic DOM extraction that
  // dumped the whole channel feed instead of the video. Fix: take bvid from the URL path
  // and fall back to the view API for meta.
  test('bilibili: activeFetchBilibiliVideo falls back to the view API when __INITIAL_STATE__ is absent', async () => {
    const prevWindow = globalThis.window;
    const prevFetch = globalThis.fetch;
    try {
      globalThis.window = {
        location: { pathname: '/video/BV1D5411f7ch' },
        // __INITIAL_STATE__ deliberately absent — the SSR-restructure regression scenario
      };
      const calls = [];
      globalThis.fetch = async (url) => {
        calls.push(url);
        if (url.includes('/x/web-interface/view')) {
          return {
            ok: true,
            json: async () => ({
              code: 0,
              data: {
                bvid: 'BV1D5411f7ch', title: '革命年代共产党的红军很穷？', desc: 'desc',
                owner: { name: '思维实验室' }, tname: '社科人文', duration: 1062,
                pages: [{ cid: 12345 }], stat: { view: 100, like: 10 },
              },
            }),
          };
        }
        return { ok: false }; // nav / player / conclusion — short-circuit before WBI
      };
      const result = await activeFetchBilibiliVideo();
      assert.ok(result, 'must return a result even without __INITIAL_STATE__');
      assert.equal(result.bvid, 'BV1D5411f7ch');
      assert.equal(result.title, '革命年代共产党的红军很穷？');
      assert.equal(result.author, '思维实验室');
      assert.equal(result.cid, 12345);
      assert.ok(calls.some(u => u.includes('/x/web-interface/view?bvid=BV1D5411f7ch')), 'must fetch the view API');
    } finally {
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
      if (prevFetch === undefined) delete globalThis.fetch; else globalThis.fetch = prevFetch;
    }
  });

  // Regression (user report 2026-10-19): festival/活动页（/festival/jzj2023?bvid=BV…）
  // has no /video/ path segment and its __INITIAL_STATE__ carries no videoData
  // (实测 bvid 字段为 null) — the active fetch threw 'no bvid on page' and attach
  // never saw the video's subtitles. Fix: also read ?bvid= from the query.
  test('bilibili: activeFetchBilibiliVideo reads ?bvid= from festival-page URLs', async () => {
    const prevWindow = globalThis.window;
    const prevFetch = globalThis.fetch;
    try {
      globalThis.window = {
        location: { href: 'https://www.bilibili.com/festival/jzj2023?bvid=BV1zK4y1F7pk&spm_id_from=333.1387.homepage.video_card.click' },
        // festival 页的 __INITIAL_STATE__ 无 videoData — 故意不给
      };
      const calls = [];
      globalThis.fetch = async (url) => {
        calls.push(url);
        if (url.includes('/x/web-interface/view')) {
          return {
            ok: true,
            json: async () => ({
              code: 0,
              data: {
                bvid: 'BV1zK4y1F7pk', title: '【硬核】在诉讼与骂名中崛起的英伟达GPU', desc: 'desc',
                owner: { name: 'up' }, tname: '科技', duration: 1800,
                pages: [{ cid: 456789 }], stat: { view: 1 },
              },
            }),
          };
        }
        return { ok: false };
      };
      const result = await activeFetchBilibiliVideo();
      assert.equal(result.bvid, 'BV1zK4y1F7pk', 'must take bvid from the ?bvid= query param');
      assert.equal(result.cid, 456789);
      assert.ok(calls.some(u => u.includes('/x/web-interface/view?bvid=BV1zK4y1F7pk')), 'must fetch the view API with the festival-page bvid');
    } finally {
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
      if (prevFetch === undefined) delete globalThis.fetch; else globalThis.fetch = prevFetch;
    }
  });

  test('bilibili: bvid/aid/page URL extraction covers watch, festival, player.html', () => {
    // 路径优先（普通播放页）
    assert.equal(bilibiliBvidFromUrl('https://www.bilibili.com/video/BV1zK4y1F7pk/?p=2'), 'BV1zK4y1F7pk');
    // festival/活动页：bvid 在查询参数
    assert.equal(bilibiliBvidFromUrl('https://www.bilibili.com/festival/jzj2023?bvid=BV1zK4y1F7pk&spm_id_from=x'), 'BV1zK4y1F7pk');
    assert.equal(bilibiliBvidFromUrl('https://www.bilibili.com/festival/jzj2023?bvid=not-a-bv'), '');
    // player.html 嵌入页只有 aid
    assert.equal(bilibiliAidFromUrl('https://player.bilibili.com/player.html?aid=873834214&cid=1298613617&page=1'), 873834214);
    assert.equal(bilibiliAidFromUrl('https://player.bilibili.com/player.html?bvid=BV1zK4y1F7pk'), 0);
    assert.equal(bilibiliAidFromUrl('https://player.bilibili.com/player.html?aid=junk'), 0);
    // player.html 的分 P 参数是 ?page=（与 ?p= 等价）
    assert.equal(bilibiliPageFromUrl('https://player.bilibili.com/player.html?bvid=BV1x&page=2'), 2);
    assert.equal(bilibiliPageFromUrl('https://www.bilibili.com/video/BV1x?p=3'), 3);
    assert.equal(bilibiliPageFromUrl('https://www.bilibili.com/video/BV1x'), 1);
    assert.equal(bilibiliBvidFromUrl(''), '');
    assert.equal(bilibiliAidFromUrl(''), 0);
  });

  test('bilibili: activeFetchBilibiliVideo supports ?aid= (player.html 嵌入形态)', async () => {
    const prevWindow = globalThis.window;
    const prevFetch = globalThis.fetch;
    try {
      globalThis.window = {
        location: { href: 'https://player.bilibili.com/player.html?aid=873834214&page=1' },
        // 无 __INITIAL_STATE__ — player.html 嵌入页形态
      };
      const calls = [];
      globalThis.fetch = async (url) => {
        calls.push(url);
        if (url.includes('/x/web-interface/view')) {
          assert.ok(url.includes('aid=873834214'), 'must query the view API by aid');
          return {
            ok: true,
            json: async () => ({
              code: 0,
              data: {
                bvid: 'BV1zK4y1F7pk', title: '英伟达GPU', desc: 'd',
                owner: { name: 'up' }, tname: '科技', duration: 1800,
                pages: [{ cid: 1298613617 }], stat: {},
              },
            }),
          };
        }
        return { ok: false }; // nav / player / conclusion — short-circuit before WBI
      };
      const result = await activeFetchBilibiliVideo();
      assert.equal(result.bvid, 'BV1zK4y1F7pk', 'downstream bvid comes from the view API response');
      assert.equal(result.cid, 1298613617);
    } finally {
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
      if (prevFetch === undefined) delete globalThis.fetch; else globalThis.fetch = prevFetch;
    }
  });

  test('bilibili: activeFetchBilibiliVideo prefers __INITIAL_STATE__ for meta', async () => {
    const prevWindow = globalThis.window;
    const prevFetch = globalThis.fetch;
    try {
      globalThis.window = {
        location: { pathname: '/video/BV1D5411f7ch' },
        __INITIAL_STATE__: {
          videoData: { bvid: 'BV1D5411f7ch', title: 'FromState', owner: { name: 'A' }, cid: 7, pages: [{ cid: 7 }], duration: 60, stat: {} },
        },
      };
      const calls = [];
      globalThis.fetch = async (url) => { calls.push(url); return { ok: false }; };
      const result = await activeFetchBilibiliVideo();
      assert.equal(result.title, 'FromState');
      assert.equal(result.cid, 7);
      assert.ok(!calls.some(u => u.includes('/x/web-interface/view')), 'must NOT fetch view API when __INITIAL_STATE__ has cid');
    } finally {
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
      if (prevFetch === undefined) delete globalThis.fetch; else globalThis.fetch = prevFetch;
    }
  });

  test('bilibili: activeFetchBilibiliVideo throws when no bvid is available anywhere', async () => {
    const prevWindow = globalThis.window;
    const prevFetch = globalThis.fetch;
    try {
      globalThis.window = { location: { pathname: '/video/' } };
      globalThis.fetch = async () => ({ ok: false });
      await assert.rejects(() => activeFetchBilibiliVideo(), /no bvid/);
    } finally {
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
      if (prevFetch === undefined) delete globalThis.fetch; else globalThis.fetch = prevFetch;
    }
  });
}

// bilibili: multi-page (?p=) selection + view_points chapters (2026-10-07 —
// the old `pages?.[0]?.cid || cid` always took P1's cid, feeding P1's
// subtitles to P2+ attaches).
{
  const { extractBilibiliVideo, bilibiliPageFromUrl, pickBilibiliPageCid, extractBilibiliViewPoints } =
    loadContentScript('bilibili-content-script.js');

  test('bilibili: bilibiliPageFromUrl parses ?p= and defaults invalid values to 1', () => {
    assert.equal(bilibiliPageFromUrl('https://www.bilibili.com/video/BV1?p=2'), 2);
    assert.equal(bilibiliPageFromUrl('https://www.bilibili.com/video/BV1'), 1);
    assert.equal(bilibiliPageFromUrl('https://www.bilibili.com/video/BV1?p=0'), 1);
    assert.equal(bilibiliPageFromUrl('https://www.bilibili.com/video/BV1?p=abc'), 1);
    assert.equal(bilibiliPageFromUrl(''), 1);
    assert.equal(bilibiliPageFromUrl(null), 1);
  });

  test('bilibili: pickBilibiliPageCid picks the ?p= page, clamps out-of-range, falls back to meta.cid', () => {
    const meta = { cid: 100, pages: [{ cid: 11, part: 'P1', duration: 60 }, { cid: 22, part: 'P2', duration: 120 }] };
    assert.deepEqual(pickBilibiliPageCid(meta, 2), { p: 2, cid: 22, part: 'P2', duration: 120, pageCount: 2 });
    assert.equal(pickBilibiliPageCid(meta, 1).cid, 11);
    // Out of range clamps to the LAST page.
    assert.equal(pickBilibiliPageCid(meta, 9).cid, 22);
    // No pages array → meta.cid (SSR videoData.cid is the current page's).
    assert.deepEqual(pickBilibiliPageCid({ cid: 7 }, 3), { p: 1, cid: 7, part: '', duration: 0, pageCount: 1 });
    assert.equal(pickBilibiliPageCid(null, 1).cid, 0);
  });

  test('bilibili: extractBilibiliVideo resolves cid/part/page from the page URL', () => {
    const data = {
      data: {
        bvid: 'BV1xx411c7mD', title: 'T', duration: 500,
        pages: [{ cid: 11, part: '上', duration: 240 }, { cid: 22, part: '下', duration: 260 }],
        stat: {}
      }
    };
    const p2 = extractBilibiliVideo(data, 'https://www.bilibili.com/video/BV1xx411c7mD?p=2');
    assert.equal(p2.cid, 22);
    assert.equal(p2.page, 2);
    assert.equal(p2.pageCount, 2);
    assert.equal(p2.part, '下');
    assert.equal(p2.duration, 260, 'duration is the CURRENT page\'s, not the whole-video total');
    // No href (Node call) → page 1, same object as before the fix.
    const p1 = extractBilibiliVideo(data);
    assert.equal(p1.cid, 11);
    assert.equal(p1.duration, 240);
  });

  test('bilibili: extractBilibiliViewPoints normalizes creator chapters, needs >1 entry', () => {
    const vp = extractBilibiliViewPoints([
      { from: 65.4, content: ' 开场 ' },
      { from: 130, content: '正题' },
      { from: 130, content: '正题' }, // dedup by second
      { from: 0, content: '' },       // empty content dropped
    ]);
    assert.deepEqual(vp, ['[01:05] 开场', '[02:10] 正题']);
    assert.equal(extractBilibiliViewPoints([{ from: 1, content: 'only one' }]), null);
    assert.equal(extractBilibiliViewPoints([]), null);
    assert.equal(extractBilibiliViewPoints(null), null);
    assert.equal(extractBilibiliViewPoints('nope'), null);
  });
}

// ============================================================================
// youtube-content-script.js
// ============================================================================
{
  const { isYouTubePlayerUrl, extractVideoMeta, fetchTranscript, readYouTubeRichMeta, extractYouTubeChapters, activeYouTubeFetch, innertubeCaptionTracks, fetchInnertubeTranscript, triggerCaptionTranscript, installYouTubeInterceptor, isTimedtextUrl, extractVideoIdFromTimedtextUrl, parseTimedtextJson, parseTimedtextXml, normalizeSubtitleText, youtubeVideoIdFromLocation } =
    loadContentScript('youtube-content-script.js');

  test('youtube: isYouTubePlayerUrl matches both apex and www hosts, prefix-matches the path', () => {
    assert.equal(isYouTubePlayerUrl('https://www.youtube.com/youtubei/v1/player?key=x'), true);
    assert.equal(isYouTubePlayerUrl('https://youtube.com/youtubei/v1/player'), true);
    assert.equal(isYouTubePlayerUrl('https://www.youtube.com/youtubei/v1/next'), false);
    assert.equal(isYouTubePlayerUrl('https://example.com/youtubei/v1/player'), false);
  });

  test('youtube: extractVideoMeta maps videoDetails and preserves full shortDescription', () => {
    const longDesc = 'x'.repeat(1000);
    const meta = extractVideoMeta({
      videoDetails: { videoId: 'abc123', title: ' T ', author: ' A ', lengthSeconds: '125', shortDescription: longDesc },
      captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ languageCode: 'en' }] } }
    });
    assert.equal(meta.videoId, 'abc123');
    assert.equal(meta.title, 'T');
    assert.equal(meta.lengthSeconds, 125);
    assert.equal(meta.shortDescription.length, 1000, 'shortDescription must not be truncated');
    assert.equal(meta.captionTracks.length, 1);
  });

  test('youtube: extractVideoMeta returns null when videoId is missing, defaults captionTracks to []', () => {
    assert.equal(extractVideoMeta({ videoDetails: {} }), null);
    const meta = extractVideoMeta({ videoDetails: { videoId: 'x' } });
    assert.deepEqual(meta.captionTracks, []);
  });

  test('youtube: fetchTranscript prefers manual English over auto (asr) English', async () => {
    globalThis.fetch = async (url) => {
      assert.ok(url.startsWith('manual-en'), `must fetch the manual English track, got ${url}`);
      return { ok: true, text: async () => JSON.stringify({ events: [{ tStartMs: 1000, segs: [{ utf8: 'hello' }] }] }) };
    };
    const transcript = await fetchTranscript([
      { languageCode: 'en', kind: 'asr', baseUrl: 'auto-en' },
      { languageCode: 'en', baseUrl: 'manual-en' },
      { languageCode: 'fr', baseUrl: 'manual-fr' },
    ]);
    assert.equal(transcript, '[00:01] hello');
  });

  // triggerCaptionTranscript (stage 2c): CC-off videos never let the player
  // request timedtext, so every POT-less direct fetch is empty; the helper
  // drives the player's own caption module so its authorized request flows
  // through the interceptor, then restores the user's CC state.
  function withPlayerDom(player, windowExtras, fn) {
    const savedDoc = globalThis.document;
    const savedWin = globalThis.window;
    globalThis.document = { getElementById: (id) => (id === 'movie_player' ? player : null) };
    globalThis.window = { __browsaTranscriptCache: {}, ...windowExtras };
    return Promise.resolve()
      .then(fn)
      .finally(() => {
        if (savedDoc === undefined) delete globalThis.document; else globalThis.document = savedDoc;
        if (savedWin === undefined) delete globalThis.window; else globalThis.window = savedWin;
      });
  }

  test('youtube: triggerCaptionTranscript no-ops without a DOM', async () => {
    assert.equal(await triggerCaptionTranscript('abc123'), null);
  });

  test('youtube: trigger drives the caption module, captures via the cache, restores CC-off state', async () => {
    const lines = [{ tStartMs: 0, segs: [{ utf8: 'hi' }] }];
    const calls = [];
    const track = { languageCode: 'en' };
    const player = {
      getOption(_m, k) {
        if (k === 'tracklist') return [track];
        if (k === 'track') return this._track || null;
        return null;
      },
      loadModule(m) { calls.push(`load:${m}`); },
      unloadModule(m) { calls.push(`unload:${m}`); },
      setOption(_m, k, v) {
        if (k !== 'track') return;
        this._track = v;
        calls.push(`set:${v ? v.languageCode : 'off'}`);
        if (v) setTimeout(() => { globalThis.window.__browsaTranscriptCache.abc123 = lines; }, 15);
      }
    };
    await withPlayerDom(player, {}, async () => {
      const out = await triggerCaptionTranscript('abc123', 1500, 500);
      assert.deepEqual(out, lines, 'must return the captured transcript lines');
      assert.deepEqual(calls, ['load:captions', 'set:en', 'set:off', 'unload:captions'],
        'must restore CC-off state (track null + unloadModule) right after capture');
    });
  });

  test('youtube: trigger gives up within the timeout and still restores state', async () => {
    const calls = [];
    const player = {
      getOption(_m, k) {
        if (k === 'tracklist') return [{ languageCode: 'zh' }];
        if (k === 'track') return null;
        return null;
      },
      loadModule(m) { calls.push(`load:${m}`); },
      unloadModule(m) { calls.push(`unload:${m}`); },
      setOption(_m, k, v) { if (k === 'track') calls.push(`set:${v ? v.languageCode : 'off'}`); }
    };
    await withPlayerDom(player, {}, async () => {
      const out = await triggerCaptionTranscript('abc123', 130, 60);
      assert.equal(out, null, 'no capture within the timeout must yield null');
      assert.deepEqual(calls, ['load:captions', 'set:zh', 'set:off', 'unload:captions'],
        'give-up path must also restore CC-off state');
    });
  });

  test('youtube: empty tracklist on an initialized player negative-caches the videoId', async () => {
    const calls = [];
    const player = {
      getOption(_m, k) { return k === 'tracklist' ? [] : null; },
      getVideoData() { return { video_id: 'xyz' }; },
      loadModule(m) { calls.push(`load:${m}`); },
      unloadModule(m) { calls.push(`unload:${m}`); },
      setOption(_m, k, v) { if (k === 'track') calls.push('set'); }
    };
    await withPlayerDom(player, {}, async () => {
      assert.equal(await triggerCaptionTranscript('xyz', 130, 60), null);
      assert.equal(globalThis.window.__browsaCaptionTriggerEmpty.xyz, true, 'empty tracklist + matching videoData must mark the negative cache');
      const callsAfterFirst = calls.length;
      assert.equal(await triggerCaptionTranscript('xyz', 130, 60), null);
      assert.equal(calls.length, callsAfterFirst, 'second trigger must bail on the negative cache without touching the player');
    });
  });

  test('youtube: empty tracklist on an UNinitialized player must not poison the negative cache', async () => {
    const player = {
      getOption(_m, k) { return k === 'tracklist' ? [] : null; },
      getVideoData() { return { video_id: 'other-video' }; },
      loadModule() {}, unloadModule() {}, setOption() {}
    };
    await withPlayerDom(player, {}, async () => {
      assert.equal(await triggerCaptionTranscript('xyz', 130, 60), null);
      assert.equal(globalThis.window.__browsaCaptionTriggerEmpty, undefined,
        'a player still holding a previous video must not mark this videoId captionless');
    });
  });

  test('youtube: fetchTranscript falls back to auto English, then any manual, then first available', async () => {
    // fetchTranscript now uses baseUrl as-is (no fmt= modification) to preserve URL signatures
    let urlSeen;
    globalThis.fetch = async (url) => { urlSeen = url; return { ok: true, text: async () => JSON.stringify({ events: [] }) }; };
    await fetchTranscript([{ languageCode: 'en', kind: 'asr', baseUrl: 'auto-en' }]);
    assert.equal(urlSeen, 'auto-en');

    await fetchTranscript([{ languageCode: 'fr', baseUrl: 'manual-fr' }]);
    assert.equal(urlSeen, 'manual-fr', 'no English at all — falls back to any non-asr track');

    await fetchTranscript([{ languageCode: 'ja', kind: 'asr', baseUrl: 'only-track' }]);
    assert.equal(urlSeen, 'only-track', 'no English and no manual track — falls back to the first track');
  });

  test('youtube: fetchTranscript returns null for empty/missing caption tracks', async () => {
    assert.equal(await fetchTranscript([]), null);
    assert.equal(await fetchTranscript(null), null);
  });

  test('youtube: readYouTubeRichMeta reads views/likes/subs from ytInitialData safely', () => {
    const prevWindow = globalThis.window;
    const primaryInfoEntry = {
      videoPrimaryInfoRenderer: { viewCount: { videoViewCountRenderer: { viewCount: { simpleText: '1,000 views' } } } }
    };
    const secondaryInfoEntry = {
      videoSecondaryInfoRenderer: { owner: { videoOwnerRenderer: { subscriberCountText: { simpleText: '10K subscribers' } } } }
    };
    globalThis.window = {
      ytInitialPlayerResponse: {
        microformat: { playerMicroformatRenderer: { publishDate: '2024-01-01', category: 'Tech' } },
        videoDetails: { keywords: ['a', 'b'] }
      },
      ytInitialData: {
        contents: { twoColumnWatchNextResults: { results: { results: {
          contents: [primaryInfoEntry, secondaryInfoEntry]
        } } } }
      }
    };
    try {
      const meta = readYouTubeRichMeta();
      assert.equal(meta.viewsText, '1,000 views');
      assert.equal(meta.subsText, '10K subscribers');
      assert.equal(meta.publishDate, '2024-01-01');
      assert.equal(meta.category, 'Tech');
    } finally {
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
    }
  });

  test('readYouTubeRichMeta degrades to empty-string fields (not a throw) when window data is absent', () => {
    const prevWindow = globalThis.window;
    globalThis.window = {};
    try {
      const meta = readYouTubeRichMeta();
      assert.deepEqual(meta, { viewsText: '', likesText: '', subsText: '', publishDate: '', category: '', keywords: [] });
    } finally {
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
    }
  });

  test('youtube: extractYouTubeChapters reads the primary markersMap location', () => {
    const prevWindow = globalThis.window;
    globalThis.window = {
      ytInitialData: {
        playerOverlays: { playerOverlayRenderer: { decoratedPlayerBarRenderer: { multiMarkersPlayerBarRenderer: { markersMap: [
          { value: { chapters: [
            { chapterRenderer: { timeRangeStartMillis: 0, title: { simpleText: 'Intro' } } },
            { chapterRenderer: { timeRangeStartMillis: 65000, title: { simpleText: 'Main' } } },
          ] } }
        ] } } } }
      }
    };
    try {
      const chapters = extractYouTubeChapters();
      assert.deepEqual(chapters, ['[00:00] Intro', '[01:05] Main']);
    } finally {
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
    }
  });

  test('youtube: extractYouTubeChapters returns null when there are no chapters', () => {
    const prevWindow = globalThis.window;
    globalThis.window = { ytInitialData: {} };
    try {
      assert.equal(extractYouTubeChapters(), null);
    } finally {
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
    }
  });

  // Regression: ytInitialPlayerResponse was removed from window by YouTube in mid-2026.
  // activeYouTubeFetch used to bail out with `return null` when that global was absent,
  // meaning the whole active-fallback path silently produced no data. Fix: fall through
  // to Stage 3 (POST /youtubei/v1/player) using the videoId from the URL instead.
  // Regression: ytInitialPlayerResponse was removed from window by YouTube in mid-2026.
  // activeYouTubeFetch used to bail out with `return null` when that global was absent,
  // meaning the whole active-fallback path silently produced no data. Fix: fall through
  // to Stage 3 (POST /youtubei/v1/player) using the videoId from the URL instead.
  test('youtube: activeYouTubeFetch falls through to Stage 3 when ytInitialPlayerResponse is absent', async () => {
    const prevWindow = globalThis.window;
    const prevPerf = globalThis.performance;
    const prevFetch = globalThis.fetch;
    const prevDocument = globalThis.document;
    try {
      // activeYouTubeFetch reads window.location.search, window.ytInitialPlayerResponse,
      // window.ytInitialData, window.ytcfg — all need to be on the same `window` object.
      globalThis.window = {
        location: { search: '?v=TEST123' },
        ytInitialData: {},
        ytcfg: { get: (k) => k === 'INNERTUBE_CONTEXT' ? { client: { clientName: 'WEB' } } : undefined }
        // ytInitialPlayerResponse deliberately absent — this is the regression scenario
      };
      globalThis.document = { getElementById: () => null };
      globalThis.performance = { getEntriesByType: () => [] }; // no cached timedtext entries — must fall through to Stage 3

      // Two fetch calls happen: (1) POST /youtubei/v1/player, (2) caption track fetch
      const calls = [];
      globalThis.fetch = async (url, opts) => {
        calls.push(url);
        if (typeof url === 'string' && url.includes('/youtubei/v1/player')) {
          const body = JSON.parse(opts.body);
          assert.equal(body.videoId, 'TEST123');
          return {
            ok: true,
            json: async () => ({
              videoDetails: { videoId: 'TEST123', title: 'Test Video', author: 'Author', lengthSeconds: '120', shortDescription: 'desc' },
              captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ languageCode: 'en', baseUrl: 'https://example.com/timedtext' }] } }
            })
          };
        }
        // caption track fetch — fetchTranscript now uses res.text() + JSON.parse
        return { ok: true, text: async () => JSON.stringify({ events: [{ tStartMs: 5000, segs: [{ utf8: 'hello world' }] }] }) };
      };

      const result = await activeYouTubeFetch();
      assert.ok(result, 'must return a result even without ytInitialPlayerResponse');
      assert.equal(result.videoId, 'TEST123');
      assert.equal(result.title, 'Test Video');
      assert.ok(result.transcript?.includes('[00:05] hello world'), `transcript must contain timestamped line, got: ${result.transcript}`);
    } finally {
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
      if (prevPerf === undefined) delete globalThis.performance; else globalThis.performance = prevPerf;
      if (prevFetch === undefined) delete globalThis.fetch; else globalThis.fetch = prevFetch;
      if (prevDocument === undefined) delete globalThis.document; else globalThis.document = prevDocument;
    }
  });

  // 2026-11-03 第二批审计（content-2）：SPA 导航后 ytInitialPlayerResponse 的
  // videoDetails 又是 stale 的，但曾经过 globalsAreFresh 只丢 richMeta/chapters，
  // title/author/lengthSeconds/shortDescription 直接混入新视频结果——正确性
  // 全靠 Stage 3 POST 成功覆盖。修复：videoDetails 过独立 videoId 门（勿并入
  // globalsAreFresh——ytInitialData 与 playerResponse 的新鲜度互相独立）。
  test('youtube: stale videoDetails (videoId mismatch) is discarded even when Stage 3 fails', async () => {
    const prevWindow = globalThis.window;
    const prevPerf = globalThis.performance;
    const prevFetch = globalThis.fetch;
    const prevDocument = globalThis.document;
    try {
      // 两种情形：ytInitialData 新（playerResponse 单独 stale）/ 两者都旧。
      for (const idDataVideoId of ['NEW123', 'OLD456']) {
        globalThis.window = {
          location: { search: '?v=NEW123', pathname: '/watch' },
          ytInitialPlayerResponse: {
            videoDetails: { videoId: 'OLD456', title: 'OLD VIDEO TITLE', author: 'Old Author', lengthSeconds: '999', shortDescription: 'previous video description' },
          },
          ytInitialData: { currentVideoEndpoint: { watchEndpoint: { videoId: idDataVideoId } } },
          ytcfg: { get: () => undefined },
        };
        globalThis.document = { getElementById: () => null };
        globalThis.performance = { getEntriesByType: () => [] };
        globalThis.fetch = async () => { throw new Error('network down'); };
        const result = await activeYouTubeFetch();
        assert.ok(result, 'must still return metadata shell when everything fails');
        assert.equal(result.videoId, 'NEW123', 'videoId always comes from the URL');
        assert.equal(result.title, '', `stale title must not ride (ytInitialData=${idDataVideoId})`);
        assert.equal(result.author, '', 'stale author must not ride');
        assert.equal(result.lengthSeconds, 0, 'stale duration must not ride');
        assert.equal(result.shortDescription, '', 'stale description must not ride');
      }
    } finally {
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
      if (prevPerf === undefined) delete globalThis.performance; else globalThis.performance = prevPerf;
      if (prevFetch === undefined) delete globalThis.fetch; else globalThis.fetch = prevFetch;
      if (prevDocument === undefined) delete globalThis.document; else globalThis.document = prevDocument;
    }
  });

  test('youtube: videoDetails without a videoId is discarded (宁缺勿错)', async () => {
    const prevWindow = globalThis.window;
    const prevPerf = globalThis.performance;
    const prevFetch = globalThis.fetch;
    const prevDocument = globalThis.document;
    try {
      globalThis.window = {
        location: { search: '?v=NEW123', pathname: '/watch' },
        ytInitialPlayerResponse: { videoDetails: { title: 'UNVERIFIABLE', author: 'X', lengthSeconds: '5', shortDescription: 'd' } },
        ytInitialData: {},
        ytcfg: { get: () => undefined },
      };
      globalThis.document = { getElementById: () => null };
      globalThis.performance = { getEntriesByType: () => [] };
      globalThis.fetch = async () => { throw new Error('network down'); };
      const result = await activeYouTubeFetch();
      assert.equal(result.title, '', 'details lacking videoId cannot be verified fresh — discard');
      assert.equal(result.lengthSeconds, 0);
    } finally {
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
      if (prevPerf === undefined) delete globalThis.performance; else globalThis.performance = prevPerf;
      if (prevFetch === undefined) delete globalThis.fetch; else globalThis.fetch = prevFetch;
      if (prevDocument === undefined) delete globalThis.document; else globalThis.document = prevDocument;
    }
  });

  test('youtube: fresh videoDetails (videoId matches URL) is still adopted on first load', async () => {
    const prevWindow = globalThis.window;
    const prevPerf = globalThis.performance;
    const prevFetch = globalThis.fetch;
    const prevDocument = globalThis.document;
    try {
      globalThis.window = {
        location: { search: '?v=NEW123', pathname: '/watch' },
        ytInitialPlayerResponse: {
          videoDetails: { videoId: 'NEW123', title: ' Fresh Title ', author: 'Fresh Author', lengthSeconds: '120', shortDescription: 'fresh desc' },
        },
        ytInitialData: {},
        ytcfg: { get: () => undefined },
      };
      globalThis.document = { getElementById: () => null };
      globalThis.performance = { getEntriesByType: () => [] };
      globalThis.fetch = async () => { throw new Error('network down'); };
      const result = await activeYouTubeFetch();
      assert.equal(result.videoId, 'NEW123');
      assert.equal(result.title, 'Fresh Title', 'the freshness gate must not kill the normal first-load path');
      assert.equal(result.author, 'Fresh Author');
      assert.equal(result.lengthSeconds, 120);
      assert.equal(result.shortDescription, 'fresh desc');
    } finally {
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
      if (prevPerf === undefined) delete globalThis.performance; else globalThis.performance = prevPerf;
      if (prevFetch === undefined) delete globalThis.fetch; else globalThis.fetch = prevFetch;
      if (prevDocument === undefined) delete globalThis.document; else globalThis.document = prevDocument;
    }
  });

  test('youtube: activeYouTubeFetch returns null when videoId is not in the URL and player has no video', async () => {
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevPerf = globalThis.performance;
    try {
      globalThis.window = { location: { search: '' } };
      globalThis.document = { getElementById: () => null };
      globalThis.performance = { getEntriesByType: () => [] };
      const result = await activeYouTubeFetch();
      assert.equal(result, null);
    } finally {
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
      if (prevDocument === undefined) delete globalThis.document; else globalThis.document = prevDocument;
      if (prevPerf === undefined) delete globalThis.performance; else globalThis.performance = prevPerf;
    }
  });

  // Regression (user question 2026-10-20): videoId used to come only from ?v= —
  // /shorts/、/live/、/embed/ 页在 activeYouTubeFetch 第一步就 return null。
  test('youtube: youtubeVideoIdFromLocation covers watch/shorts/live/embed, rejects videoseries', () => {
    assert.equal(youtubeVideoIdFromLocation({ search: '?v=ABC123', pathname: '/watch' }), 'ABC123');
    assert.equal(youtubeVideoIdFromLocation({ pathname: '/shorts/dQw4w9WgXcQ' }), 'dQw4w9WgXcQ');
    assert.equal(youtubeVideoIdFromLocation({ pathname: '/live/dQw4w9WgXcQ' }), 'dQw4w9WgXcQ');
    assert.equal(youtubeVideoIdFromLocation({ pathname: '/embed/dQw4w9WgXcQ' }), 'dQw4w9WgXcQ');
    assert.equal(youtubeVideoIdFromLocation({ pathname: '/v/dQw4w9WgXcQ' }), 'dQw4w9WgXcQ');
    assert.equal(youtubeVideoIdFromLocation({ pathname: '/embed/videoseries?list=PL123' }), '', 'embed playlist is not a video');
    assert.equal(youtubeVideoIdFromLocation({ pathname: '/feed/subscriptions' }), '');
    assert.equal(youtubeVideoIdFromLocation({ search: '?v=', pathname: '/' }), '');
    assert.equal(youtubeVideoIdFromLocation({}), '');
  });

  test('youtube: activeYouTubeFetch reads videoId from a /shorts/ path (no ?v=)', async () => {
    const prevWindow = globalThis.window;
    const prevPerf = globalThis.performance;
    const prevFetch = globalThis.fetch;
    const prevDocument = globalThis.document;
    try {
      globalThis.window = {
        location: { pathname: '/shorts/dQw4w9WgXcQ' },
        ytInitialData: {},
        ytcfg: { get: (k) => k === 'INNERTUBE_CONTEXT' ? { client: { clientName: 'WEB' } } : undefined }
        // ytInitialPlayerResponse absent — falls through to Stage 3, which must
        // receive the Shorts videoId from the path
      };
      globalThis.document = { getElementById: () => null };
      globalThis.performance = { getEntriesByType: () => [] };
      globalThis.fetch = async (url, opts) => {
        if (typeof url === 'string' && url.includes('/youtubei/v1/player')) {
          const body = JSON.parse(opts.body);
          assert.equal(body.videoId, 'dQw4w9WgXcQ', 'Stage 3 must use the Shorts videoId from the path');
          return {
            ok: true,
            json: async () => ({
              videoDetails: { videoId: 'dQw4w9WgXcQ', title: 'Short', author: 'A', lengthSeconds: '30', shortDescription: 'd' },
              captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ languageCode: 'en', baseUrl: 'https://example.com/timedtext' }] } }
            })
          };
        }
        return { ok: true, text: async () => JSON.stringify({ events: [{ tStartMs: 1000, segs: [{ utf8: 'hi' }] }] }) };
      };
      const result = await activeYouTubeFetch();
      assert.ok(result, 'must return a result for a Shorts page');
      assert.equal(result.videoId, 'dQw4w9WgXcQ');
      assert.equal(result.title, 'Short');
    } finally {
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
      if (prevPerf === undefined) delete globalThis.performance; else globalThis.performance = prevPerf;
      if (prevFetch === undefined) delete globalThis.fetch; else globalThis.fetch = prevFetch;
      if (prevDocument === undefined) delete globalThis.document; else globalThis.document = prevDocument;
    }
  });

  test('youtube: activeYouTubeFetch uses window.location (not getVideoData) for videoId — URL updates before player state', async () => {
    // Empirically confirmed: when the user clicks a new video, window.location
    // updates immediately via history.pushState, while getVideoData().video_id
    // still returns the previous video's ID. So URL is the correct source.
    const prevWindow = globalThis.window;
    const prevFetch = globalThis.fetch;
    const prevDocument = globalThis.document;
    // perf stub MUST be restored here too — jsdom's Window constructor calls
    // performance.now(), so a leaked stub breaks every later JSDOM test in
    // this file (real recurrence: the zhihu htmlToArticleText tests).
    const prevPerf = globalThis.performance;
    try {
      globalThis.window = {
        location: { search: '?v=NEW_VIDEO_ID' }, // URL already updated
        ytInitialData: {},
        ytcfg: { get: (k) => k === 'INNERTUBE_CONTEXT' ? { client: { clientName: 'WEB' } } : undefined }
      };
      // Player getVideoData() still has the OLD video_id (confirmed behavior)
      globalThis.document = { getElementById: () => null };
      // performance buffer has a timedtext URL for NEW_VIDEO_ID
      globalThis.performance = { getEntriesByType: () => [
        { name: 'https://www.youtube.com/api/timedtext?v=NEW_VIDEO_ID&fmt=json3&lang=en' }
      ] };
      globalThis.fetch = async () => ({
        ok: true, json: async () => ({ events: [{ tStartMs: 0, segs: [{ utf8: 'new caption' }] }] })
      });
      const result = await activeYouTubeFetch();
      assert.ok(result, 'must return a result');
      assert.equal(result.videoId, 'NEW_VIDEO_ID', 'videoId must come from URL (window.location), not stale getVideoData()');
    } finally {
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
      if (prevFetch === undefined) delete globalThis.fetch; else globalThis.fetch = prevFetch;
      if (prevDocument === undefined) delete globalThis.document; else globalThis.document = prevDocument;
      if (prevPerf === undefined) delete globalThis.performance; else globalThis.performance = prevPerf;
    }
  });

  test('youtube: installYouTubeInterceptor is a no-op outside a browser context', () => {
    assert.equal(installYouTubeInterceptor(), false);
  });

  test('youtube: isTimedtextUrl matches /api/timedtext URLs only', () => {
    assert.equal(isTimedtextUrl('https://www.youtube.com/api/timedtext?v=abc&fmt=json3'), true);
    assert.equal(isTimedtextUrl('https://www.youtube.com/youtubei/v1/player'), false);
    assert.equal(isTimedtextUrl(null), false);
  });

  test('youtube: extractVideoIdFromTimedtextUrl extracts v= param', () => {
    assert.equal(extractVideoIdFromTimedtextUrl('https://www.youtube.com/api/timedtext?v=abc123&fmt=json3'), 'abc123');
    assert.equal(extractVideoIdFromTimedtextUrl('https://www.youtube.com/api/timedtext?fmt=json3'), null);
    assert.equal(extractVideoIdFromTimedtextUrl('not-a-url'), null);
  });

  test('youtube: parseTimedtextJson parses json3 events into timestamped lines', () => {
    const json = JSON.stringify({ events: [
      { tStartMs: 1000, segs: [{ utf8: 'hello' }] },
      { tStartMs: 61500, segs: [{ utf8: 'world' }] },
      { segs: [{ utf8: 'no time — skipped' }] },  // missing tStartMs is 0 but has segs
    ]});
    const result = parseTimedtextJson(json);
    assert.ok(result?.includes('[00:01] hello'), `expected [00:01] hello, got: ${result}`);
    assert.ok(result?.includes('[01:01] world'), `expected [01:01] world, got: ${result}`);
  });

  test('youtube: parseTimedtextXml parses srv3/ttml XML into timestamped lines', () => {
    const xml = `<?xml version="1.0"?><timedtext><body><p t="1000">hello world</p><p t="61500">second line</p></body></timedtext>`;
    const result = parseTimedtextJson(xml) || parseTimedtextXml(xml);
    assert.ok(result?.includes('[00:01] hello world'), `expected [00:01] hello world, got: ${result}`);
    assert.ok(result?.includes('[01:01] second line'), `expected [01:01] second line, got: ${result}`);
  });

  test('youtube: parseTimedtextJson returns null for empty/invalid input', () => {
    assert.equal(parseTimedtextJson(''), null);
    assert.equal(parseTimedtextJson('not json'), null);
    assert.equal(parseTimedtextJson(JSON.stringify({ events: [] })), null);
  });

  test('youtube: normalizeSubtitleText strips inline markup, escaped or raw', () => {
    // Raw tags (creator-uploaded captions / caption-editor bold+italic).
    assert.equal(normalizeSubtitleText('a <b>bold</b> and <i>italic</i> word'), 'a bold and italic word');
    // Entity-escaped markup: decoded first, then stripped — this is the shape
    // that used to reach the UI as a literal "<b>" (it survived the old parser
    // because [^<]* matched it, and the entity decode then produced the tag).
    assert.equal(normalizeSubtitleText('&lt;b&gt;strong&lt;/b&gt; text'), 'strong text');
    // Double-escaped markup needs the second decode+strip round.
    assert.equal(normalizeSubtitleText('&amp;lt;b&amp;gt;deep&amp;lt;/b&amp;gt;'), 'deep');
    // <br> and newlines collapse to a single space.
    assert.equal(normalizeSubtitleText('line one<br/>line two\nline three'), 'line one line two line three');
    // Numeric entities (decimal + hex), and "&amp;" decoding to a literal "&".
    assert.equal(normalizeSubtitleText('caf&#233; &#x2014; done'), 'café — done');
    assert.equal(normalizeSubtitleText('A&amp;B'), 'A&B');
    // A malformed entity must not throw (which would null the whole transcript)
    // and must not smuggle a lone surrogate through.
    assert.equal(normalizeSubtitleText('ok &#99999999999; and &#xD800; fine'), 'ok and fine');
    // Real prose with angle brackets survives (its "<" was entity-encoded).
    assert.equal(normalizeSubtitleText('x &lt; 5 and y &gt; 3'), 'x < 5 and y > 3');
    // Whitespace-only runs (json3 ASR continuation events) normalize to empty.
    assert.equal(normalizeSubtitleText('\n'), '');
    assert.equal(normalizeSubtitleText('   '), '');
  });

  test('youtube: normalizeSubtitleText never eats prose that merely looks taggish', () => {
    // Mistaking prose for a tag is the one way cleanup could lose subtitle
    // text, so pin down the cases where it must not.
    assert.equal(normalizeSubtitleText('x &lt; 5 and y &gt; 3'), 'x < 5 and y > 3');
    assert.equal(normalizeSubtitleText('if a&lt;b then c&gt;d'), 'if a<b then c>d');
    assert.equal(normalizeSubtitleText('I &lt;3 this'), 'I <3 this');
    assert.equal(normalizeSubtitleText('use &lt;div&gt; here'), 'use <div> here');
    assert.equal(normalizeSubtitleText('5 &lt; 6 &gt; 4 &lt; 7'), '5 < 6 > 4 < 7');
    // A matched pair IS markup — that is the bug the user reported. The words
    // survive; only the surrounding tags go.
    assert.equal(normalizeSubtitleText('&lt;b&gt;bold&lt;/b&gt; as literal text'), 'bold as literal text');
  });

  test('youtube: parseTimedtextJson drops no caption line (CJK/emoji/entities round-trip)', () => {
    // Guard against cleanup turning a real caption into an empty string, which
    // the parsers skip — that would silently delete the line.
    const texts = [
      '这是一条中文字幕，包含标点。',
      'Mixed 中文 and English — with dashes',
      '50% &amp; 30% = 80%',
      'emoji 🎧 and ♪ music note ♪',
      'A &lt; B &gt; C',
    ];
    const json = JSON.stringify({ events: texts.map((utf8, i) => ({ tStartMs: i * 1000, segs: [{ utf8 }] })) });
    const out = parseTimedtextJson(json).split('\n');
    assert.equal(out.length, texts.length, 'no caption line may be dropped');
    assert.deepEqual(out, [
      '[00:00] 这是一条中文字幕，包含标点。',
      '[00:01] Mixed 中文 and English — with dashes',
      '[00:02] 50% & 30% = 80%',
      '[00:03] emoji 🎧 and ♪ music note ♪',
      '[00:04] A < B > C',
    ]);
  });

  test('youtube: parseTimedtextJson strips tags out of json3 segments', () => {
    const json = JSON.stringify({ events: [
      { tStartMs: 1000, segs: [{ utf8: '<b>Never</b> gonna give' }, { utf8: ' you up' }] },
      { tStartMs: 61500, segs: [{ utf8: '\n' }] },   // ASR continuation — empty, skipped
      { tStartMs: 70000, segs: [{ utf8: 'plain line' }] },
    ]});
    const result = parseTimedtextJson(json);
    assert.equal(result, '[00:01] Never gonna give you up\n[01:10] plain line', `got: ${result}`);
  });

  test('youtube: parseTimedtextXml keeps word-timed ASR runs inside <p>', () => {
    // The real srv3 shape for an auto-generated track: every word is its own
    // <s> tag. The old [^<]* capture matched nothing here, so all speech lines
    // were dropped and only the untagged ones ([Music] etc.) survived.
    const xml = '<?xml version="1.0" encoding="utf-8" ?><timedtext format="3"><body>'
      + '<p t="320" d="14260" w="1">[Music]</p>'
      + '<p t="18790" w="1" a="1">\n</p>'
      + '<p t="18800" d="7160" w="1"><s ac="0">We&#39;re</s><s t="239" ac="0"> no</s><s t="559" ac="0"> strangers</s></p>'
      + '</body></timedtext>';
    const result = parseTimedtextXml(xml);
    assert.equal(result, "[00:00] [Music]\n[00:18] We're no strangers", `got: ${result}`);
  });

  test('youtube: parseTimedtextXml strips inline markup from <p> content', () => {
    const xml = '<timedtext><body><p t="1000" d="2000">hello <b>world</b></p><p t="61500" d="2000">and &lt;i&gt;more&lt;/i&gt;</p></body></timedtext>';
    const result = parseTimedtextXml(xml);
    assert.equal(result, '[00:01] hello world\n[01:01] and more', `got: ${result}`);
  });

  test('youtube: parseTimedtextXml handles srv1 <text start> and TTML <p begin>', () => {
    const srv1 = '<?xml version="1.0"?><transcript><text start="18.64" dur="3.24">classic format</text><text start="61.5" dur="1">second</text></transcript>';
    assert.equal(parseTimedtextXml(srv1), '[00:18] classic format\n[01:01] second');
    const ttml = '<?xml version="1.0"?><tt><body><div><p begin="00:00:18.640" end="00:00:21.880" style="s2">ttml line &amp; more</p></div></body></tt>';
    assert.equal(parseTimedtextXml(ttml), '[00:18] ttml line & more');
  });

  test('youtube: installYouTubeInterceptor clones timedtext response body and caches the parsed transcript', async () => {
    const prevWindow = globalThis.window;
    const prevChrome = globalThis.chrome;
    try {
      const transcriptJson = JSON.stringify({ events: [{ tStartMs: 2000, segs: [{ utf8: 'cached line' }] }] });
      const fakeWindow = {
        __browsaYouTubeInterceptorInstalled: false,
        fetch: async (url) => {
          // The player's own timedtext fetch — clone() returns parseable JSON transcript
          return {
            ok: true,
            clone: () => ({ json: async () => ({}), text: async () => transcriptJson }),
            text: async () => transcriptJson,
          };
        },
        location: { origin: 'https://www.youtube.com' },
        XMLHttpRequest: undefined,
      };
      globalThis.window = fakeWindow;
      globalThis.chrome = { runtime: { sendMessage: () => {} } };

      const installed = installYouTubeInterceptor();
      assert.equal(installed, true);

      // Simulate the player's own timedtext fetch
      await fakeWindow.fetch('https://www.youtube.com/api/timedtext?v=TEST999&fmt=srv3&expire=999');
      // Clone + parse runs asynchronously — flush microtasks
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));

      assert.ok(fakeWindow.__browsaTranscriptCache?.['TEST999']?.includes('[00:02] cached line'),
        `cache should contain the parsed transcript, got: ${JSON.stringify(fakeWindow.__browsaTranscriptCache)}`);
    } finally {
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
      if (prevChrome === undefined) delete globalThis.chrome; else globalThis.chrome = prevChrome;
    }
  });

  // ---- InnerTube mobile-client caption route (stage 2b2) ----
  // WEB-client caption URLs are PO-token-gated (empty bodies); the MOBILE
  // clients' /player responses carry URLs that serve real bodies to plain
  // fetches. Three clients are tried in order; exp=xpe token-gated tracks are
  // filtered; an OK response with zero tracks is the authoritative
  // "no captions" verdict (a refusal is not).

  function innertubeFetchMock(responsesByClient, calls) {
    return async (url, init) => {
      calls.push({ url: String(url), client: JSON.parse(init?.body || '{}')?.context?.client?.clientName || '' });
      const client = JSON.parse(init?.body || '{}')?.context?.client?.clientName || '';
      const spec = responsesByClient[client];
      if (!spec) return { ok: false, status: 500 };
      return { ok: true, status: 200, json: async () => spec };
    };
  }

  test('youtube: innertubeCaptionTracks tries clients in order, filters exp=xpe tracks', async () => {
    const prevWindow = globalThis.window, prevFetch = globalThis.fetch;
    globalThis.window = { ytcfg: { get: (k) => (k === 'INNERTUBE_API_KEY' ? 'test-key' : undefined) } };
    const calls = [];
    globalThis.fetch = innertubeFetchMock({
      ANDROID: { playabilityStatus: { status: 'OK' }, captions: { playerCaptionsTracklistRenderer: { captionTracks: [
        { baseUrl: 'https://www.youtube.com/api/timedtext?exp=xpe&sig=1', languageCode: 'en', kind: 'asr' },
      ] } } },
      ANDROID_VR: { playabilityStatus: { status: 'OK' }, captions: { playerCaptionsTracklistRenderer: { captionTracks: [
        { baseUrl: 'https://www.youtube.com/api/timedtext?v=abc&lang=en', languageCode: 'en', kind: 'asr' },
      ] } } },
    }, calls);
    try {
      const r = await innertubeCaptionTracks('abc123');
      assert.equal(r.noCaptions, false);
      assert.equal(r.tracks.length, 1, 'the exp=xpe gated track must be filtered out');
      assert.equal(r.tracks[0].baseUrl, 'https://www.youtube.com/api/timedtext?v=abc&lang=en');
      assert.equal(calls[0].client, 'ANDROID');
      assert.equal(calls[1].client, 'ANDROID_VR', 'ANDROID yielded no usable track -> fall through to the next client');
      assert.ok(calls[0].url.includes('/youtubei/v1/player?prettyPrint=false&key=test-key'), `got ${calls[0].url}`);
    } finally {
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
      if (prevFetch === undefined) delete globalThis.fetch; else globalThis.fetch = prevFetch;
    }
  });

  test('youtube: innertubeCaptionTracks noCaptions verdict — OK with zero tracks yes, refusal no', async () => {
    const prevWindow = globalThis.window, prevFetch = globalThis.fetch;
    globalThis.window = { ytcfg: { get: () => undefined } };
    try {
      const calls1 = [];
      globalThis.fetch = innertubeFetchMock({
        ANDROID: { playabilityStatus: { status: 'OK' } },
        ANDROID_VR: { playabilityStatus: { status: 'OK' } },
        IOS: { playabilityStatus: { status: 'OK' } },
      }, calls1);
      const okEmpty = await innertubeCaptionTracks('abc123');
      assert.deepEqual(okEmpty, { tracks: null, noCaptions: true }, 'an OK player response with no caption tracks is the authoritative no-captions verdict');

      const calls2 = [];
      globalThis.fetch = innertubeFetchMock({
        ANDROID: { playabilityStatus: { status: 'LOGIN_REQUIRED' } },
        ANDROID_VR: { playabilityStatus: { status: 'LOGIN_REQUIRED' } },
        IOS: { playabilityStatus: { status: 'LOGIN_REQUIRED' } },
      }, calls2);
      const refused = await innertubeCaptionTracks('abc123');
      assert.deepEqual(refused, { tracks: null, noCaptions: false }, 'a refusal is NOT the no-captions verdict — the caller must still try other stages');
    } finally {
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
      if (prevFetch === undefined) delete globalThis.fetch; else globalThis.fetch = prevFetch;
    }
  });

  test('youtube: fetchInnertubeTranscript prefers manual en, tries fmt=json3 before the plain baseUrl', async () => {
    const prevFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url) => {
      calls.push(String(url));
      if (String(url) === 'https://www.youtube.com/api/timedtext?v=abc&lang=en&fmt=json3') {
        return { ok: true, text: async () => 'not json at all' };
      }
      if (String(url) === 'https://www.youtube.com/api/timedtext?v=abc&lang=en') {
        return { ok: true, text: async () => JSON.stringify({ events: [{ tStartMs: 2000, segs: [{ utf8: 'inner tube' }] }] }) };
      }
      return { ok: false, status: 404, text: async () => '' };
    };
    try {
      const lines = await fetchInnertubeTranscript([
        { baseUrl: 'https://www.youtube.com/api/timedtext?v=abc&lang=fr', languageCode: 'fr', kind: 'asr' },
        { baseUrl: 'https://www.youtube.com/api/timedtext?v=abc&lang=en&fmt=srv3', languageCode: 'en', kind: 'asr' },
        { baseUrl: 'https://www.youtube.com/api/timedtext?v=abc&lang=en', languageCode: 'en' },
      ]);
      assert.equal(lines, '[00:02] inner tube');
      assert.deepEqual(calls, [
        'https://www.youtube.com/api/timedtext?v=abc&lang=en&fmt=json3',
        'https://www.youtube.com/api/timedtext?v=abc&lang=en',
      ], 'manual en track wins over asr en; fmt=json3 is stripped-and-appended first, plain baseUrl second; the fr track is never fetched');
    } finally {
      if (prevFetch === undefined) delete globalThis.fetch; else globalThis.fetch = prevFetch;
    }
  });

  test('youtube: fetchTranscript never picks an exp=xpe (token-gated) track', async () => {
    const prevFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url) => {
      calls.push(String(url));
      return { ok: true, text: async () => JSON.stringify({ events: [{ tStartMs: 1000, segs: [{ utf8: 'hello' }] }] }) };
    };
    try {
      const transcript = await fetchTranscript([
        { languageCode: 'en', baseUrl: 'https://www.youtube.com/api/timedtext?exp=xpe&v=1' },
        { languageCode: 'fr', baseUrl: 'https://www.youtube.com/api/timedtext?lang=fr&v=2' },
      ]);
      assert.equal(transcript, '[00:01] hello');
      assert.deepEqual(calls, ['https://www.youtube.com/api/timedtext?lang=fr&v=2'],
        'the gated English track must be skipped in favor of the ungated French one');
      assert.equal(await fetchTranscript([{ languageCode: 'en', baseUrl: 'https://www.youtube.com/api/timedtext?exp=xpe&v=1' }]), null,
        'all-gated track lists fetch nothing at all');
    } finally {
      if (prevFetch === undefined) delete globalThis.fetch; else globalThis.fetch = prevFetch;
    }
  });
}

// ============================================================================
// twitter-content-script.js
// ============================================================================
{
  const { twitterGraphqlOp, isTwitterTweetUrl, extractTweetFromResult, extractTwitterTweet, installTwitterInterceptor, activeXFetch, extractTweetFromDom, extractTweetsFromInitState, extractTwitterArticle, articleTextFromContentState, extractArticleFromDom } =
    loadContentScript('twitter-content-script.js');

  test('twitter: isTwitterTweetUrl matches both twitter.com and x.com for TweetDetail/TweetResultByRestId', () => {
    assert.equal(isTwitterTweetUrl('https://twitter.com/i/api/graphql/abc123/TweetDetail'), true);
    assert.equal(isTwitterTweetUrl('https://x.com/i/api/graphql/abc123/TweetResultByRestId'), true);
    assert.equal(isTwitterTweetUrl('https://x.com/i/api/graphql/abc123/UserTweets'), false);
    assert.equal(isTwitterTweetUrl('https://example.com/i/api/graphql/abc123/TweetDetail'), false);
  });

  test('twitter: extractTweetFromResult unwraps TweetWithVisibilityResults and maps legacy fields', () => {
    const wrapped = {
      __typename: 'TweetWithVisibilityResults',
      tweet: {
        legacy: { id_str: '123', full_text: 'hello world', favorite_count: 5, retweet_count: 2, reply_count: 1, quote_count: 0, lang: 'en', created_at: 'now' },
        core: { user_results: { result: { legacy: { name: 'Alice', screen_name: 'alice' } } } }
      }
    };
    const tweet = extractTweetFromResult(wrapped);
    assert.equal(tweet.tweetId, '123');
    assert.equal(tweet.text, 'hello world');
    assert.equal(tweet.author, 'Alice');
    assert.equal(tweet.screenName, 'alice');
    assert.equal(tweet.likes, 5);
  });

  test('twitter: extractTweetFromResult returns null without a plain (non-wrapped) result missing legacy.id_str', () => {
    assert.equal(extractTweetFromResult({ legacy: {} }), null);
    assert.equal(extractTweetFromResult(null), null);
  });

  test('twitter: extractTwitterTweet handles TweetResultByRestId shape', () => {
    const data = { data: { tweetResult: { result: { legacy: { id_str: '1', full_text: 'a' } } } } };
    const tweet = extractTwitterTweet(data);
    assert.equal(tweet.tweetId, '1');
  });

  test('twitter: extractTwitterTweet walks TweetDetail conversation instructions to find the first tweet', () => {
    const data = {
      data: {
        threaded_conversation_with_injections_v2: {
          instructions: [
            { type: 'TimelineClearCache' },
            { type: 'TimelineAddEntries', entries: [
              { content: { itemContent: { itemType: 'TimelineTimelineCursor' } } },
              { content: { itemContent: { itemType: 'TimelineTweet', tweet_results: { result: { legacy: { id_str: '99', full_text: 'thread root' } } } } } },
            ] }
          ]
        }
      }
    };
    const tweet = extractTwitterTweet(data);
    assert.equal(tweet.tweetId, '99');
    assert.equal(tweet.text, 'thread root');
  });

  test('twitter: extractTwitterTweet fails closed (null, no throw) on garbage input', () => {
    assert.equal(extractTwitterTweet(null), null);
    assert.equal(extractTwitterTweet({}), null);
    assert.equal(extractTwitterTweet({ data: { threaded_conversation_with_injections_v2: { instructions: 'not-an-array' } } }), null);
  });

  test('twitter: installTwitterInterceptor is a no-op outside a browser context', () => {
    assert.equal(installTwitterInterceptor(), false);
  });

  test('twitter: extractTweetsFromInitState maps entities.tweets/users into the compact shape', () => {
    const state = {
      entities: {
        tweets: {
          '111': { id_str: '111', full_text: 'main tweet', favorite_count: 5, retweet_count: 2, reply_count: 1, quote_count: 0, lang: 'en', created_at: 'now', user_id_str: 'u1' },
          '222': { id_str: '222', full_text: 'a reply', favorite_count: 1, retweet_count: 0, reply_count: 0, quote_count: 0, user_id_str: 'u2' },
        },
        users: {
          u1: { id_str: 'u1', name: 'Alice', screen_name: 'alice' },
          u2: { id_str: 'u2', name: 'Bob', screen_name: 'bob' },
        }
      }
    };
    const tweets = extractTweetsFromInitState(state);
    assert.equal(tweets.length, 2);
    const main = tweets.find((t) => t.tweetId === '111');
    assert.equal(main.text, 'main tweet');
    assert.equal(main.author, 'Alice');
    assert.equal(main.screenName, 'alice');
    assert.equal(main.likes, 5);
    const reply = tweets.find((t) => t.tweetId === '222');
    assert.equal(reply.author, 'Bob');
    assert.equal(reply.screenName, 'bob');
  });

  test('twitter: extractTweetsFromInitState returns [] on empty/garbage state (no throw)', () => {
    assert.deepEqual(extractTweetsFromInitState(null), []);
    assert.deepEqual(extractTweetsFromInitState({}), []);
    assert.deepEqual(extractTweetsFromInitState({ entities: { tweets: { bad: { noId: 1 } } } }), []);
  });

  test('twitter: extractTweetFromDom reads data-testid="tweet" containers with author/body', () => {
    const mkTweet = (authorLine, text, datetime) => ({
      querySelector: (sel) => {
        if (sel === '[data-testid="tweetText"]') return { textContent: text };
        if (sel === '[data-testid="User-Name"]') return { textContent: authorLine };
        if (sel === 'time') return datetime ? { getAttribute: (a) => (a === 'datetime' ? datetime : null) } : null;
        return null;
      },
    });
    const root = { querySelectorAll: () => [
      mkTweet('Alice\n@alice', 'hello world', '2026-08-21T00:00:00Z'),
      mkTweet('Bob\n@bob', 'reply one', null),
    ] };
    const tweets = extractTweetFromDom(root);
    assert.equal(tweets.length, 2);
    assert.equal(tweets[0].author, 'Alice');
    assert.equal(tweets[0].screenName, 'alice');
    assert.equal(tweets[0].text, 'hello world');
    assert.equal(tweets[0].createdAt, '2026-08-21T00:00:00Z');
    assert.equal(tweets[1].screenName, 'bob');
  });

  test('twitter: extractTweetFromDom dedupes identical tweets and returns [] on empty doc', () => {
    const mkTweet = (authorLine, text) => ({
      querySelector: (sel) => {
        if (sel === '[data-testid="tweetText"]') return { textContent: text };
        if (sel === '[data-testid="User-Name"]') return { textContent: authorLine };
        return null;
      },
    });
    const root = { querySelectorAll: () => [
      mkTweet('A\n@a', 'dup'),
      mkTweet('A\n@a', 'dup'),
      mkTweet('B\n@b', 'unique'),
    ] };
    const tweets = extractTweetFromDom(root);
    assert.equal(tweets.length, 2, 'identical tweet must be deduped, distinct kept');
    assert.deepEqual(extractTweetFromDom({ querySelectorAll: () => [] }), []);
  });

  test('twitter: activeXFetch prefers __INITIAL_STATE__ and orders main tweet first by URL status id', async () => {
    const prev = globalThis.window;
    globalThis.window = {
      location: { pathname: '/jayair/status/111' },
      __INITIAL_STATE__: {
        entities: {
          tweets: {
            '222': { id_str: '222', full_text: 'a reply', user_id_str: 'u2' },
            '111': { id_str: '111', full_text: 'the main tweet', favorite_count: 3, user_id_str: 'u1' },
          },
          users: {
            u1: { id_str: 'u1', name: 'Alice', screen_name: 'alice' },
            u2: { id_str: 'u2', name: 'Bob', screen_name: 'bob' },
          }
        }
      }
    };
    try {
      const result = await activeXFetch();
      assert.equal(result.tweetId, '111');
      assert.equal(result.text, 'the main tweet');
      assert.equal(result.likes, 3);
      assert.equal(result.replies.length, 1);
      assert.equal(result.replies[0].text, 'a reply');
      assert.equal(result.replies[0].screenName, 'bob');
    } finally {
      if (prev === undefined) delete globalThis.window; else globalThis.window = prev;
    }
  });

  test('twitter: activeXFetch falls back to DOM when __INITIAL_STATE__ is absent', async () => {
    const prev = globalThis.window;
    const mkTweet = (authorLine, text) => ({
      querySelector: (sel) => {
        if (sel === '[data-testid="tweetText"]') return { textContent: text };
        if (sel === '[data-testid="User-Name"]') return { textContent: authorLine };
        return null;
      },
    });
    globalThis.window = {
      location: { pathname: '/jayair/status/111' },
      __INITIAL_STATE__: undefined,
      document: { querySelectorAll: () => [
        mkTweet('Alice\n@alice', 'main from dom'),
        mkTweet('Bob\n@bob', 'reply from dom'),
      ] },
    };
    try {
      const result = await activeXFetch();
      assert.equal(result.text, 'main from dom');
      assert.equal(result.replies.length, 1);
      assert.equal(result.replies[0].text, 'reply from dom');
    } finally {
      if (prev === undefined) delete globalThis.window; else globalThis.window = prev;
    }
  });

  test('twitter: activeXFetch excludes the main tweet from replies after adopting longer DOM text (identity regression)', async () => {
    // 2026-11-03 审计：采纳 DOM 长文本会用 Object.assign 把 main 换成新对象，原对象
    // 仍在 tweets 里；按 `t !== main` 过滤会把主推文当成自己的第一条回复。必须按
    // tweets 内的原始引用排除。
    const prev = globalThis.window;
    const domMainEl = {
      querySelector: (sel) => {
        if (sel === '[data-testid="tweetText"]') return { textContent: 'the main tweet expanded long note_tweet body' };
        if (sel === '[data-testid="User-Name"]') return { textContent: 'Alice\n@alice' };
        if (sel === 'time') return { closest: () => ({ getAttribute: () => '/jayair/status/111' }), getAttribute: () => '' };
        return null;
      },
      querySelectorAll: () => [],
    };
    globalThis.window = {
      location: { pathname: '/jayair/status/111' },
      __INITIAL_STATE__: {
        entities: {
          tweets: {
            '222': { id_str: '222', full_text: 'a reply', user_id_str: 'u2' },
            '111': { id_str: '111', full_text: 'main short', user_id_str: 'u1' },
          },
          users: {
            u1: { id_str: 'u1', name: 'Alice', screen_name: 'alice' },
            u2: { id_str: 'u2', name: 'Bob', screen_name: 'bob' },
          },
        },
      },
      document: { querySelectorAll: (sel) => (sel === '[data-testid="tweet"]' ? [domMainEl] : []) },
    };
    try {
      const result = await activeXFetch();
      assert.equal(result.tweetId, '111');
      assert.equal(result.text, 'the main tweet expanded long note_tweet body', 'adopts the longer DOM text');
      assert.equal(result.replies.length, 1, 'main tweet must not appear as its own reply');
      assert.equal(result.replies[0].text, 'a reply');
    } finally {
      if (prev === undefined) delete globalThis.window; else globalThis.window = prev;
    }
  });

  test('twitter: activeXFetch returns null (no throw) when nothing extractable', async () => {
    const prev = globalThis.window;
    globalThis.window = { location: { pathname: '/explore' }, __INITIAL_STATE__: undefined };
    try {
      assert.equal(await activeXFetch(), null);
    } finally {
      if (prev === undefined) delete globalThis.window; else globalThis.window = prev;
    }
  });

  // Long tweets + photos (2026-10-07): legacy.full_text truncates note_tweet
  // bodies, and extendedEntities.media was never read.
  {
    const { tweetPhotosFromLegacy, upgradeTweetPhotoUrl } = loadContentScript('twitter-content-script.js');

    test('twitter: extractTweetFromResult prefers note_tweet text and extracts photos', () => {
      const tweet = extractTweetFromResult({
        legacy: {
          id_str: '555', full_text: 'short prefix… https://t.co/abc',
          favorite_count: 1, retweet_count: 0, reply_count: 0, quote_count: 0,
          extendedEntities: { media: [
            { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/aaa.jpg' },
            { type: 'video', media_url_https: 'https://pbs.twimg.com/media/vid.jpg' },
            { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/bbb.jpg' },
          ] },
        },
        note_tweet: { note_tweet_results: { result: { text: 'the full long-form body of the tweet' } } },
      });
      assert.equal(tweet.text, 'the full long-form body of the tweet', 'note_tweet body must win over truncated full_text');
      assert.deepEqual(tweet.photos, ['https://pbs.twimg.com/media/aaa.jpg', 'https://pbs.twimg.com/media/bbb.jpg'], 'videos skipped, photos in order');
    });

    test('twitter: extractTweetFromResult falls back to full_text and defaults photos to []', () => {
      const tweet = extractTweetFromResult({ legacy: { id_str: '1', full_text: 'plain' } });
      assert.equal(tweet.text, 'plain');
      assert.deepEqual(tweet.photos, []);
    });

    test('twitter: tweetPhotosFromLegacy caps at 4 and dedupes', () => {
      const media = Array.from({ length: 6 }, (_, i) => ({ type: 'photo', media_url_https: `https://pbs.twimg.com/media/p${i}.jpg` }));
      media.push({ type: 'photo', media_url_https: 'https://pbs.twimg.com/media/p0.jpg' });
      const photos = tweetPhotosFromLegacy({ extendedEntities: { media } });
      assert.equal(photos.length, 4);
      assert.deepEqual(photos, media.slice(0, 4).map((m) => m.media_url_https));
      assert.deepEqual(tweetPhotosFromLegacy(null), []);
    });

    test('twitter: upgradeTweetPhotoUrl lifts placeholder sizes to medium', () => {
      assert.equal(upgradeTweetPhotoUrl('https://pbs.twimg.com/media/x?format=jpg&name=small'), 'https://pbs.twimg.com/media/x?format=jpg&name=medium');
      assert.equal(upgradeTweetPhotoUrl('https://pbs.twimg.com/media/x.jpg:small'), 'https://pbs.twimg.com/media/x.jpg?name=medium');
      assert.equal(upgradeTweetPhotoUrl('https://pbs.twimg.com/media/x?format=jpg&name=large'), 'https://pbs.twimg.com/media/x?format=jpg&name=large', 'non-small sizes untouched');
      assert.equal(upgradeTweetPhotoUrl(''), '');
    });

    test('twitter: quotedTweetFromArticle picks the tweetText inside the quote card', () => {
      const { quotedTweetFromArticle } = loadContentScript('twitter-content-script.js');
      const mainNode = { textContent: 'main body', closest: () => null };
      const card = { querySelector: (sel) => (sel === '[data-testid="User-Name"]' ? { textContent: 'Bob\n@bob\n·\n2h' } : null) };
      const quotedNode = { textContent: 'quoted body', closest: (sel) => (sel === '[role="link"]' ? card : null) };
      const el = { querySelectorAll: (sel) => (sel === '[data-testid="tweetText"]' ? [mainNode, quotedNode] : []) };
      assert.deepEqual(quotedTweetFromArticle(el), { author: 'Bob', screenName: 'bob', text: 'quoted body' });
      // No quote card → null; guarded against mock/odd DOM shapes.
      assert.equal(quotedTweetFromArticle({ querySelectorAll: (sel) => (sel === '[data-testid="tweetText"]' ? [mainNode] : []) }), null);
      assert.equal(quotedTweetFromArticle({}), null);
    });

    test('twitter: activeXFetch carries the quoted tweet through to the result', async () => {
      const prev = globalThis.window;
      const card = { querySelector: (sel) => (sel === '[data-testid="User-Name"]' ? { textContent: 'Bob\n@bob' } : null) };
      const mkArticle = (authorLine, text, statusHref) => ({
        querySelector: (sel) => {
          if (sel === '[data-testid="tweetText"]') return { textContent: text };
          if (sel === '[data-testid="User-Name"]') return { textContent: authorLine };
          if (sel === 'time') return { closest: () => ({ getAttribute: () => statusHref }) };
          return null;
        },
        querySelectorAll: (sel) => (sel === '[data-testid="tweetText"]'
          ? [{ textContent: text, closest: () => null }, { textContent: 'quoted body', closest: (s) => (s === '[role="link"]' ? card : null) }]
          : []),
      });
      globalThis.window = {
        location: { pathname: '/alice/status/111' },
        __INITIAL_STATE__: {
          entities: {
            tweets: { '111': { id_str: '111', full_text: 'main + t.co/quote-link', user_id_str: 'u1' } },
            users: { u1: { id_str: 'u1', name: 'Alice', screen_name: 'alice' } },
          }
        },
        document: { querySelectorAll: () => [mkArticle('Alice\n@alice', 'main + t.co/quote-link', '/alice/status/111')] },
      };
      try {
        const result = await activeXFetch();
        assert.deepEqual(result.quoted, { author: 'Bob', screenName: 'bob', text: 'quoted body' });
      } finally {
        if (prev === undefined) delete globalThis.window; else globalThis.window = prev;
      }
    });

    test('twitter: activeXFetch adopts the longer DOM rendering of the main tweet (note_tweet case)', async () => {
      const prev = globalThis.window;
      const mkTweet = (authorLine, text, statusHref) => ({
        querySelector: (sel) => {
          if (sel === '[data-testid="tweetText"]') return { textContent: text };
          if (sel === '[data-testid="User-Name"]') return { textContent: authorLine };
          if (sel === 'time') return { closest: () => ({ getAttribute: () => statusHref }) };
          return null;
        },
        querySelectorAll: () => [],
      });
      globalThis.window = {
        location: { pathname: '/alice/status/111' },
        __INITIAL_STATE__: {
          entities: {
            tweets: { '111': { id_str: '111', full_text: 'truncated… https://t.co/x', user_id_str: 'u1' } },
            users: { u1: { id_str: 'u1', name: 'Alice', screen_name: 'alice' } },
          }
        },
        document: { querySelectorAll: () => [
          mkTweet('Alice\n@alice', 'the full long-form body rendered by the DOM', '/alice/status/111'),
        ] },
      };
      try {
        const result = await activeXFetch();
        assert.equal(result.text, 'the full long-form body rendered by the DOM', 'DOM text longer than the state entity wins');
      } finally {
        if (prev === undefined) delete globalThis.window; else globalThis.window = prev;
      }
    });
  }

  // X Articles (2026-12-19 user report: an article tweet attached as just the
  // one-line tweet text + stats). New 2026 payloads split the tweet from the
  // article: TweetResultByRestId/TweetDetail carries details.full_text and a
  // preview-only article; ArticleByTweetId carries content_state (the body).
  {
    test('twitter: graphql op matcher accepts api.x.com and ArticleByTweetId (new client host)', () => {
      assert.equal(twitterGraphqlOp('https://api.x.com/graphql/crh53lQpIWmyLnuFHbQZBA/TweetResultByRestId?variables=%7B%7D'), 'TweetResultByRestId');
      assert.equal(twitterGraphqlOp('https://api.x.com/graphql/iWMJEy_rWIJ0kgAUcIY2Og/TweetDetail?variables=%7B%7D'), 'TweetDetail');
      assert.equal(twitterGraphqlOp('https://api.x.com/graphql/cdlQRFp3jA0rkHZOQqZM7Q/ArticleByTweetId?variables=%7B%7D'), 'ArticleByTweetId');
      assert.equal(twitterGraphqlOp('https://x.com/i/api/graphql/hash/ArticleByTweetId'), 'ArticleByTweetId');
      assert.equal(twitterGraphqlOp('https://api.x.com/graphql/hash/UserTweets'), '');
      assert.equal(isTwitterTweetUrl('https://api.x.com/graphql/hash/ArticleByTweetId?variables=x'), true);
    });

    test('回归：extractTweetFromResult reads the new tweet payload (rest_id, details.full_text, core user, counts, expanded t.co)', () => {
      const tweet = extractTweetFromResult({
        __typename: 'Tweet',
        rest_id: '2133665154470683001',
        legacy: { lang: 'en', entities: { urls: [{ expanded_url: 'https://x.com/i/article/2133660391771426816' }] } },
        details: { full_text: 'So much is happening in AI. Some random musings, many probably wrong https://t.co/gwmKv0RS2r', created_at_ms: 1797540389000 },
        url_entities: [{ url: 'https://t.co/gwmKv0RS2r', expanded_url: 'https://x.com/i/article/2133660391771426816' }],
        core: { user_results: { result: { __typename: 'User', core: { name: 'Elad Gil', screen_name: 'eladgil' } } } },
        counts: { favorite_count: 31068, retweet_count: 4774, reply_count: 1227, quote_count: 1800 },
      });
      assert.ok(tweet, 'new-shape tweet must not be dropped just because legacy.id_str/full_text are absent');
      assert.equal(tweet.tweetId, '2133665154470683001');
      assert.equal(tweet.author, 'Elad Gil');
      assert.equal(tweet.screenName, 'eladgil');
      assert.match(tweet.text, /So much is happening in AI\./);
      assert.match(tweet.text, /https:\/\/x\.com\/i\/article\/2133660391771426816/, 'the t.co link must expand to the article URL');
      assert.ok(!tweet.text.includes('https://t.co/'), 't.co short link must be replaced');
      assert.equal(tweet.likes, 31068);
      assert.equal(tweet.retweets, 4774);
      assert.equal(tweet.replies, 1227);
      assert.equal(tweet.quotes, 1800);
      assert.equal(tweet.createdAt, '2026-12-17T20:46:29.000Z');
    });

    test('回归：extractTwitterTweet finds a TweetResultByRestId payload under data.tweet_result_by_rest_id', () => {
      const data = { data: { tweet_result_by_rest_id: { rest_id: '77', result: {
        __typename: 'Tweet', rest_id: '77',
        legacy: { lang: 'en' }, details: { full_text: 'hello new shape' },
        core: { user_results: { result: { core: { name: 'Alice', screen_name: 'alice' } } } },
        counts: {},
      } } } };
      const tweet = extractTwitterTweet(data);
      assert.ok(tweet);
      assert.equal(tweet.tweetId, '77');
      assert.equal(tweet.text, 'hello new shape');
      assert.equal(tweet.author, 'Alice');
    });

    test('回归：extractTwitterArticle parses ArticleByTweetId content_state into Markdown and keeps pbs media only', () => {
      const articleData = {
        data: {
          tweet_result_by_rest_id: {
            rest_id: '99',
            result: { article: { article_results: { result: {
              title: 'AI 10X acceleration in 2027 ',
              content_state: { blocks: [
                { type: 'unstyled', text: 'Everything continues to accelerate in AI.' },
                { type: 'header-two', text: 'Ramp into the singularity' },
                { type: 'atomic', text: ' ' },
                { type: 'unordered-list-item', text: 'Compute scale to train smaller' },
                { type: 'unordered-list-item', text: 'Time to build faster' },
                { type: 'ordered-list-item', text: 'Step one' },
                { type: 'ordered-list-item', text: 'Step two' },
                { type: 'block-quote', text: 'Quoted line' },
              ] },
              media_entities: [
                { media_info: { __typename: 'ApiImage', original_img_url: 'https://pbs.twimg.com/media/HZxJ19GbcAAAbQT.jpg' } },
                { media_info: { __typename: 'ApiVideo', original_img_url: 'https://pbs.twimg.com/media/vid.jpg' } },
                { media_info: { __typename: 'ApiImage', original_img_url: 'https://evil.example/x.jpg' } },
              ],
              cover_media_results: { result: { media_info: { original_img_url: 'https://pbs.twimg.com/media/HZxNAuKaMAAj64X.jpg' } } },
            } } } },
          },
        },
      };
      const article = extractTwitterArticle(articleData);
      assert.ok(article, 'the article response must yield an article');
      assert.equal(article.tweetId, '99');
      assert.equal(article.title, 'AI 10X acceleration in 2027');
      assert.equal(article.text, [
        'Everything continues to accelerate in AI.',
        '## Ramp into the singularity',
        '- Compute scale to train smaller\n- Time to build faster',
        '1. Step one\n2. Step two',
        '> Quoted line',
      ].join('\n\n'), 'content_state blocks must render headings/lists/quotes, skipping atomic media anchors');
      assert.deepEqual(article.photos, [
        'https://pbs.twimg.com/media/HZxNAuKaMAAj64X.jpg?name=large',
        'https://pbs.twimg.com/media/HZxJ19GbcAAAbQT.jpg?name=large',
      ], 'cover first, then image media entities; videos and non-pbs hosts dropped');
      // plain_text fallback when content_state is absent (partial payloads)
      const fallback = extractTwitterArticle({ data: { tweet_result_by_rest_id: { rest_id: '9', result: { article: { article_results: { result: { title: 'T', plain_text: 'Plain body' } } } } } } });
      assert.equal(fallback.text, 'Plain body');
    });

    test('回归：被动拦截器把 TweetDetail 与 ArticleByTweetId 合并成同一条推文（两种到达顺序）', async () => {
      const tweetUrl = 'https://api.x.com/graphql/hash/TweetDetail?variables=x';
      const articleUrl = 'https://api.x.com/graphql/hash/ArticleByTweetId?variables=x';
      const tweetPayload = { data: { threaded_conversation_with_injections_v2: { instructions: [{
        type: 'TimelineAddEntries',
        entries: [{ content: { itemContent: { itemType: 'TimelineTweet', tweet_results: { result: {
          __typename: 'Tweet', rest_id: '99', legacy: { lang: 'en' },
          details: { full_text: 'short https://t.co/abc' },
          url_entities: [{ url: 'https://t.co/abc', expanded_url: 'https://x.com/i/article/1' }],
          core: { user_results: { result: { core: { name: 'Elad Gil', screen_name: 'eladgil' } } } },
          counts: { favorite_count: 31068 },
        } } } } }],
      }] } } };
      const articlePayload = { data: { tweet_result_by_rest_id: { rest_id: '99', result: { article: { article_results: { result: {
        title: 'AI 10X acceleration in 2027',
        content_state: { blocks: [{ type: 'unstyled', text: 'Full article body.' }] },
      } } } } } } };
      const prev = globalThis.window;
      const runOrder = async (first, second) => {
        const sent = [];
        const responses = new Map([[tweetUrl, tweetPayload], [articleUrl, articlePayload]]);
        const fakeWindow = {
          __browsaRelayToHost: (msg) => sent.push(msg),
          location: { origin: 'https://x.com', pathname: '/eladgil/status/99' },
          fetch: (url) => Promise.resolve({ clone: () => ({ json: async () => responses.get(url) }) }),
        };
        globalThis.window = fakeWindow;
        assert.equal(installTwitterInterceptor(), true);
        await fakeWindow.fetch(first);
        await fakeWindow.fetch(second);
        await new Promise((r) => setTimeout(r, 0));
        return sent.map((m) => m.tweet);
      };
      try {
        for (const [a, b] of [[tweetUrl, articleUrl], [articleUrl, tweetUrl]]) {
          const tweets = await runOrder(a, b);
          assert.ok(tweets.length >= 1, 'interceptor must publish');
          const last = tweets[tweets.length - 1];
          assert.equal(last.tweetId, '99');
          assert.equal(last.author, 'Elad Gil');
          assert.match(last.text, /short https:\/\/x\.com\/i\/article\/1/);
          assert.equal(last.article.title, 'AI 10X acceleration in 2027');
          assert.match(last.article.text, /Full article body\./);
        }
      } finally {
        if (prev === undefined) delete globalThis.window; else globalThis.window = prev;
      }
    });

    test('回归：extractArticleFromDom 读取 2026 X 文章 DOM（data-article-part 标记）', () => {
      const { JSDOM } = require('jsdom');
      const dom = new JSDOM(`<!doctype html><html><body><article>
        <h1 data-article-part="title">AI 10X acceleration in 2027</h1>
        <div data-article-part="body"><div data-article-body-html>
          <p>Everything continues to accelerate in AI.</p>
          <h3>Ramp into the singularity</h3>
          <ul><li>First bullet</li><li>Second bullet</li></ul>
          <p>Second <span>paragraph</span>.</p>
          <img src="https://pbs.twimg.com/media/HZxJ19GbcAAAbQT.jpg?name=small">
          <img src="https://pbs.twimg.com/profile_images/avatar.jpg">
        </div></div>
      </article></body></html>`);
      const article = extractArticleFromDom(dom.window.document);
      assert.ok(article, 'the article DOM markers must yield an article');
      assert.equal(article.title, 'AI 10X acceleration in 2027');
      assert.match(article.text, /Everything continues to accelerate in AI\./);
      assert.match(article.text, /### Ramp into the singularity/);
      assert.match(article.text, /- First bullet/);
      assert.match(article.text, /Second paragraph\./);
      assert.deepEqual(article.photos, ['https://pbs.twimg.com/media/HZxJ19GbcAAAbQT.jpg?name=medium'], 'rendered article images only, placeholder size upgraded');
    });

    test('回归：activeXFetch 在 state 与 tweet 测试 id 都缺失时从文章 DOM 兜底', async () => {
      const { JSDOM } = require('jsdom');
      const dom = new JSDOM(`<!doctype html><html><body><article>
        <h1 data-article-part="title">AI 10X acceleration in 2027</h1>
        <div data-article-part="body"><div data-article-body-html>
          <p>Everything continues to accelerate in AI.</p>
        </div></div>
      </article></body></html>`);
      const prev = globalThis.window;
      globalThis.window = {
        location: { pathname: '/eladgil/status/2133665154470683001' },
        __INITIAL_STATE__: undefined,
        document: dom.window.document,
      };
      try {
        const result = await activeXFetch();
        assert.ok(result, 'article DOM must be a usable extraction even without tweet state');
        assert.equal(result.tweetId, '2133665154470683001');
        assert.equal(result.screenName, 'eladgil');
        assert.equal(result.text, '');
        assert.equal(result.article.title, 'AI 10X acceleration in 2027');
        assert.match(result.article.text, /Everything continues to accelerate in AI\./);
      } finally {
        if (prev === undefined) delete globalThis.window; else globalThis.window = prev;
      }
    });

    // 2026-12-19 sweep: a photo tweet on the live new-shape payload attached as
    // "Four more years. http://t.co/bAJE6Vom" with no photo — media moved to
    // media_entities2 (legacy.entities.media is just {expanded_url} there) and
    // the media short link stayed in the text.
    test('回归：配图推文——media_entities2 的图片进 photos，媒体短链不残留（真实载荷形状）', () => {
      const photoTweet = extractTweetFromResult({
        __typename: 'Tweet', rest_id: '266031293945503744',
        legacy: { lang: 'en', entities: { media: [{ expanded_url: 'https://x.com/BarackObama/status/266031293945503744/photo/1' }] } },
        details: { full_text: 'Four more years. http://t.co/bAJE6Vom', created_at_ms: 1352261778000 },
        url_entities: [],
        media_entities2: [{
          __typename: 'ApiMediaEntity', type: 'photo',
          expanded_url: 'https://x.com/BarackObama/status/266031293945503744/photo/1',
          indices: [17, 37], media_url_https: 'https://pbs.twimg.com/media/A7EiDWcCYAAZT1D.jpg',
        }],
        core: { user_results: { result: { core: { name: 'Barack Obama', screen_name: 'BarackObama' } } } },
        counts: { favorite_count: 453575 },
      });
      assert.equal(photoTweet.text, 'Four more years.', 'the media t.co link goes once the photo itself is attached');
      assert.deepEqual(photoTweet.photos, ['https://pbs.twimg.com/media/A7EiDWcCYAAZT1D.jpg?name=large']);

      // A described link is expanded and survives next to a photo; only the media token goes.
      const linkTweet = extractTweetFromResult({
        __typename: 'Tweet', rest_id: '2', legacy: { lang: 'en' },
        details: { full_text: 'Read this https://t.co/aaaa1111 https://t.co/bbbb2222' },
        url_entities: [{ url: 'https://t.co/aaaa1111', expanded_url: 'https://example.com/post' }],
        media_entities2: [{ type: 'photo', media_url_https: 'https://pbs.twimg.com/media/b.jpg' }],
      });
      assert.equal(linkTweet.text, 'Read this https://example.com/post');

      // Video: nothing to attach, the media token still goes.
      const videoTweet = extractTweetFromResult({
        __typename: 'Tweet', rest_id: '3', legacy: { lang: 'en' },
        details: { full_text: 'clip https://t.co/vvvv3333' }, url_entities: [],
        media_entities2: [{ type: 'video', media_url_https: 'https://pbs.twimg.com/media/cover.jpg' }],
      });
      assert.equal(videoTweet.text, 'clip');
      assert.deepEqual(videoTweet.photos, [], 'only photos attach');

      // Legacy shape: extended_entities.media is the media list there.
      const legacyTweet = extractTweetFromResult({
        __typename: 'Tweet',
        legacy: { id_str: '5', full_text: 'Old shape pic https://t.co/old1', extended_entities: { media: [{ type: 'photo', media_url_https: 'https://pbs.twimg.com/media/old.jpg' }] } },
      });
      assert.equal(legacyTweet.text, 'Old shape pic');
      assert.deepEqual(legacyTweet.photos, ['https://pbs.twimg.com/media/old.jpg']);

      // No media in the payload: an undescribed t.co stays — it is the only trace of the link.
      const bareTweet = extractTweetFromResult({
        __typename: 'Tweet', rest_id: '4', legacy: { lang: 'en' },
        details: { full_text: 'link https://t.co/zzzz4444' }, url_entities: [], media_entities2: [],
      });
      assert.equal(bareTweet.text, 'link https://t.co/zzzz4444');
    });

    // 2026-12-19 sweep: the live ArticleByTweetId payload carried 32 LINK
    // entities, 12 in-place figures and Bold spans — all dropped by a
    // text-only block conversion (v0.45.4's reader path had kept the links as
    // footnotes).
    test('回归：X 长文——链接、加粗、原位图片按 Draft.js 实体还原进 Markdown', () => {
      const text = articleTextFromContentState({
        title: 'T',
        media_entities: [
          { media_id: '111', media_info: { __typename: 'ApiImage', original_img_url: 'https://pbs.twimg.com/media/AAA.jpg' } },
          { media_id: '222', media_info: { __typename: 'ApiVideo', original_img_url: 'https://pbs.twimg.com/media/vid.jpg' } },
        ],
        content_state: {
          blocks: [
            { type: 'unstyled', text: 'See the launch post and the docs.', entity_ranges: [{ key: 0, offset: 8, length: 11 }, { key: 1, offset: 24, length: 8 }] },
            { type: 'atomic', text: ' ', entity_ranges: [{ key: 2, offset: 0, length: 1 }] },
            { type: 'atomic', text: ' ', entity_ranges: [{ key: 3, offset: 0, length: 1 }] },
            { type: 'atomic', text: ' ' },
            { type: 'ordered-list-item', text: 'Understanding gap. The world is behind.', inline_style_ranges: [{ offset: 0, length: 18, style: 'Bold' }] },
            { type: 'unstyled', text: 'Label with an undescribed key', entity_ranges: [{ key: 9, offset: 0, length: 5 }] },
          ],
          entity_map: [
            { key: '0', value: { type: 'LINK', data: { url: 'https://openai.com/index/chatgpt/' } } },
            { key: '1', value: { type: 'LINK', data: { url: 'https://x.com/eladgil' } } },
            { key: '2', value: { type: 'MEDIA', data: { media_items: [{ media_category: 'DraftTweetImage', media_id: '111' }] } } },
            { key: '3', value: { type: 'MEDIA', data: { media_items: [{ media_category: 'DraftTweetImage', media_id: '222' }] } } },
          ],
        },
      });
      assert.equal(text, [
        'See the [launch post](https://openai.com/index/chatgpt/) and [the docs](https://x.com/eladgil).',
        '![图](https://pbs.twimg.com/media/AAA.jpg?name=large)',
        '[图片]',
        '1. **Understanding gap.** The world is behind.',
        'Label with an undescribed key',
      ].join('\n\n'));
    });

    test('回归：TweetDetail 2026-12 形状（__typename 代替 type/itemType）取到主推文', () => {
      const tweet = extractTwitterTweet({ data: { threaded_conversation_with_injections_v2: { instructions: [
        { __typename: 'TimelineClearCache' },
        { __typename: 'TimelineAddEntries', entries: [
          { entry_id: 'tweet-20', content: { __typename: 'TimelineTimelineItem', itemContent: { __typename: 'TimelineTweet', tweet_results: { result: {
            __typename: 'Tweet', rest_id: '20', legacy: { lang: 'en' },
            details: { full_text: 'just setting up my twttr' },
            core: { user_results: { result: { core: { name: 'jack', screen_name: 'jack' } } } },
          } } } } },
          { entry_id: 'conversationthread-1', content: { __typename: 'TimelineTimelineModule', items: [{ item: { itemContent: { __typename: 'TimelineTweet', tweet_results: { result: { __typename: 'Tweet', rest_id: '177', details: { full_text: 'a reply' } } } } } }] } },
        ] },
        { __typename: 'TimelineTerminateTimeline', direction: 'Top' },
      ] } } });
      assert.ok(tweet, 'the new instruction/entry shape must be recognised (no TweetResultByRestId to lean on)');
      assert.equal(tweet.tweetId, '20', 'the focused tweet is the direct entry, not a reply inside a module');
      assert.equal(tweet.text, 'just setting up my twttr');
    });
  }
}

// ============================================================================
// reddit-content-script.js
// ============================================================================
{
  const { activeRedditFetch, postFromState, postFromDom, postFromGenericDom, commentsFromState, commentsFromDom, stripSmlNoise,
          postFromRedditJson, commentsFromRedditJson, redditPostIdFromUrl, redditImagesFromJson } =
    loadContentScript('reddit-content-script.js');

  test('reddit: stripSmlNoise removes the SML.load([...]) module-loader leak from comment summaries', () => {
    assert.equal(stripSmlNoise('EndlessZone123 • 9天前 SML.load(["BcN0R7ekQu","Bd0cV"])'), 'EndlessZone123 • 9天前');
    assert.equal(stripSmlNoise('CoolHeadeGamer • 8天前 SML.load(["x","y"])'), 'CoolHeadeGamer • 8天前');
    assert.equal(stripSmlNoise('plain text'), 'plain text');
  });

  test('reddit: postFromState maps a post from INITIAL_STATE.posts.posts', () => {
    const p = postFromState({
      post: { id: 'abc123', title: ' Big issue ', subreddit: 'opencodeCLI', author: 'Meshyai', selftext: 'Hi, so I am working', score: 120, upvote_ratio: 0.91, num_comments: 14, permalink: '/r/x/comments/abc/' }
    });
    assert.equal(p.postId, 'abc123');
    assert.equal(p.title, 'Big issue');
    assert.equal(p.subreddit, 'opencodeCLI');
    assert.equal(p.author, 'Meshyai');
    assert.equal(p.selftext, 'Hi, so I am working');
    assert.equal(p.score, 120);
  });

  test('reddit: postFromState returns null for empty/garbage (no throw)', () => {
    assert.equal(postFromState({}), null);
    assert.equal(postFromState(null), null);
    assert.equal(postFromState({ post: { no_title: 1 } }), null);
  });

  test('reddit: commentsFromState flattens a nested comment tree in depth-first order with depth', () => {
    const tree = [
      { data: { author: 'Alice', body: 'first comment', score: 5 }, children: [
        { data: { author: 'Bob', body: 'reply to Alice', score: 2 }, children: [
          { data: { author: 'Carol', body: 'nested reply', score: 1 }, children: [] },
        ] },
      ] },
      { data: { author: 'Dave', body: 'second top-level', score: 3 }, children: [] },
    ];
    const out = commentsFromState(tree);
    assert.equal(out.length, 4);
    assert.deepEqual(out.map((c) => c.author), ['Alice', 'Bob', 'Carol', 'Dave']);
    assert.deepEqual(out.map((c) => c.depth), [0, 1, 2, 0]);
    assert.equal(out[0].text, 'first comment');
  });

  test('reddit: commentsFromState returns [] on empty/garbage', () => {
    assert.deepEqual(commentsFromState(null), []);
    assert.deepEqual(commentsFromState([]), []);
    assert.deepEqual(commentsFromState([{ noData: 1 }]), []);
  });

  test('reddit: postFromDom reads a shreddit-post web component (title/author/score attributes)', () => {
    const el = {
      getAttribute: (name) => ({
        'post-title': 'T', 'subreddit': 'opencodeCLI', 'author': 'Meshyai',
        'score': '42', 'comment-count': '7', 'id': 't3_abc', 'created-timestamp': '123',
      }[name] ?? null),
      querySelector: (sel) => (sel.includes('text-body') ? { textContent: 'the body text' } : null),
    };
    const doc = { querySelector: (sel) => (sel === 'shreddit-post' ? el : null) };
    const p = postFromDom(doc);
    assert.equal(p.title, 'T');
    assert.equal(p.author, 'Meshyai');
    assert.equal(p.score, 42);
    assert.equal(p.numComments, 7);
    assert.equal(p.selftext, 'the body text');
  });

  test('reddit: postFromDom returns null when no shreddit-post exists', () => {
    assert.equal(postFromDom({ querySelector: () => null }), null);
  });

  test('reddit: postFromGenericDom finds an h1 title and its surrounding body text', () => {
    const h1 = { textContent: 'Big issue with new post training' };
    const section = { textContent: 'Big issue with new post training Hi, so I am working on my own set of custom tools.' };
    const container = { querySelector: (sel) => (sel.startsWith(':scope') ? section : null) };
    const doc = {
      querySelector: (sel) => (sel === 'h1' ? h1 : (sel === 'shreddit-post' ? null : null)),
    };
    // postFromGenericDom walks up from h1 via parentElement; simulate by
    // passing a doc whose h1.parentElement chain is minimal.
    h1.parentElement = container;
    container.parentElement = null;
    const p = postFromGenericDom(doc);
    assert.equal(p.title, 'Big issue with new post training');
    assert.ok(p.selftext.includes('custom tools'), 'body text captured and title stripped');
    assert.ok(!p.selftext.includes('Big issue'), 'title not duplicated in selftext');
  });

  test('reddit: commentsFromDom reads shreddit-comment web components with author/score/depth', () => {
    const mk = (author, score, depth, text) => ({
      getAttribute: (n) => ({ author, score: String(score), depth: String(depth) }[n] ?? null),
      querySelector: (sel) => (sel.includes('slot') ? { textContent: text } : null),
    });
    const doc = { querySelectorAll: (sel) => (sel === 'shreddit-comment'
      ? [mk('Alice', 5, 0, 'first'), mk('Bob', 2, 1, 'reply')]
      : []) };
    const out = commentsFromDom(doc);
    assert.equal(out.length, 2);
    assert.equal(out[0].author, 'Alice');
    assert.equal(out[0].score, 5);
    assert.equal(out[1].depth, 1);
  });

  test('reddit: commentsFromDom falls back to <details>/<summary> structure when no shreddit-comment exists', () => {
    const mkDetails = (sumText, bodyText) => ({
      textContent: sumText + ' ' + bodyText,
      querySelector: (sel) => (sel === ':scope > summary' ? { textContent: sumText } : null),
    });
    const doc = { querySelectorAll: (sel) => (sel === 'shreddit-comment' ? []
      : (sel === 'details' ? [mkDetails('Alice • 9天前', 'hello there'), mkDetails('Bob • 8天前', 'hi bob')] : [])) };
    const out = commentsFromDom(doc);
    assert.equal(out.length, 2);
    assert.equal(out[0].author, 'Alice');
    assert.equal(out[0].text, 'hello there');
  });

  test('reddit: activeRedditFetch returns null off-site / on unrecognizable pages (no throw)', async () => {
    const prev = globalThis.window;
    globalThis.window = { location: { hostname: 'example.com' }, __INITIAL_STATE__: {} };
    try {
      assert.equal(await activeRedditFetch(), null);
    } finally {
      if (prev === undefined) delete globalThis.window; else globalThis.window = prev;
    }
  });

  test('reddit: activeRedditFetch reads post+comments from __INITIAL_STATE__ on a reddit host', async () => {
    const prev = globalThis.window;
    globalThis.window = {
      location: { hostname: 'www.reddit.com' },
      __INITIAL_STATE__: {
        posts: { posts: {
          'abc123': {
            post: { id: 'abc123', title: 'Big issue', subreddit: 'opencodeCLI', author: 'Meshyai', selftext: 'the body', score: 5, num_comments: 2 },
            comments: [{ data: { author: 'Alice', body: 'c1', score: 1 }, children: [] }],
          },
        } },
      },
    };
    try {
      const r = await activeRedditFetch();
      assert.equal(r.post.title, 'Big issue');
      assert.equal(r.post.subreddit, 'opencodeCLI');
      assert.equal(r.comments.length, 1);
      assert.equal(r.comments[0].author, 'Alice');
    } finally {
      if (prev === undefined) delete globalThis.window; else globalThis.window = prev;
    }
  });

  // Public JSON API first (2026-10-07, ported from EdgeEver): canonical data
  // that survives UI redesigns; state/DOM stay as fallbacks.
  test('reddit: redditPostIdFromUrl pulls the base36 id from comments URLs', () => {
    assert.equal(redditPostIdFromUrl('https://www.reddit.com/r/x/comments/abc123/title/'), 'abc123');
    assert.equal(redditPostIdFromUrl('https://old.reddit.com/r/x/comments/abc123'), 'abc123');
    assert.equal(redditPostIdFromUrl('https://www.reddit.com/r/x/'), '');
    assert.equal(redditPostIdFromUrl(''), '');
    assert.equal(redditPostIdFromUrl(null), '');
  });

  test('reddit: postFromRedditJson / commentsFromRedditJson map the public JSON shape', () => {
    const json = [
      { data: { children: [
        { kind: 't3', data: { id: 'abc123', title: ' Big issue ', subreddit: 'opencodeCLI', author: 'Meshyai', selftext: 'the body', score: 9, num_comments: 2, permalink: '/r/x/comments/abc123/', created_utc: 100 } },
      ] } },
      { data: { children: [
        { kind: 't1', data: { author: 'Alice', body: 'top comment', score: 3, created_utc: 101, replies: { data: { children: [
          { kind: 't1', data: { author: 'Bob', body: 'nested reply', score: 1, created_utc: 102 } },
        ] } } } },
        { kind: 'more', data: { children: ['zzz'] } },
      ] } },
    ];
    const post = postFromRedditJson(json);
    assert.equal(post.postId, 'abc123');
    assert.equal(post.title, 'Big issue');
    assert.equal(post.subreddit, 'opencodeCLI');
    assert.equal(post.numComments, 2);
    const comments = commentsFromRedditJson(json);
    assert.deepEqual(comments.map((c) => [c.author, c.depth]), [['Alice', 0], ['Bob', 1]], 'nested replies flatten with depth; `more` nodes skipped');
    assert.deepEqual(postFromRedditJson([]), null);
    assert.deepEqual(commentsFromRedditJson(null), []);
    assert.deepEqual(commentsFromRedditJson([{}, { data: {} }]), []);
  });

  test('reddit: activeRedditFetch prefers the JSON API and falls back to state on failure', async () => {
    const prev = globalThis.window;
    const prevFetch = globalThis.fetch;
    const json = [
      { data: { children: [
        { kind: 't3', data: { id: 'abc123', title: 'From JSON API', subreddit: 'x', author: 'u', selftext: 'b', score: 1, num_comments: 1 } },
      ] } },
      { data: { children: [{ kind: 't1', data: { author: 'A', body: 'c', score: 1 } }] } },
    ];
    globalThis.window = {
      location: { hostname: 'www.reddit.com', protocol: 'https:', href: 'https://www.reddit.com/r/x/comments/abc123/post/' },
      __INITIAL_STATE__: { posts: { posts: { abc123: { post: { id: 'abc123', title: 'From STATE', author: 'u' } } } } },
    };
    try {
      globalThis.fetch = async () => ({ ok: true, json: async () => json });
      const viaApi = await activeRedditFetch();
      assert.equal(viaApi.via, 'json-api');
      assert.equal(viaApi.post.title, 'From JSON API', 'API result wins over the SSR state');
      assert.equal(viaApi.comments[0].author, 'A');
      globalThis.fetch = async () => { throw new Error('network down'); };
      const viaState = await activeRedditFetch();
      assert.equal(viaState.post.title, 'From STATE', 'fetch failure falls through to the state path');
      assert.ok(!viaState.via, 'state path sets no via marker');
    } finally {
      if (prevFetch === undefined) delete globalThis.fetch; else globalThis.fetch = prevFetch;
      if (prev === undefined) delete globalThis.window; else globalThis.window = prev;
    }
  });
}

// ============================================================================
// zhihu-content-script.js
// ============================================================================
{
  const { isZhihuArticleUrl, isZhihuAnswersUrl, extractZhihuArticle, extractZhihuAnswers, installZhihuInterceptor, zhihuTargetFromUrl, htmlToArticleText } =
    loadContentScript('zhihu-content-script.js');
  const identityToText = (html) => (html || '').replace(/<[^>]+>/g, ''); // stand-in for the real DOM-based htmlToText

  // Active fallback URL targeting (2026-10-07): single-answer and zhuanlan
  // pages are SSR-rendered and often fire no interceptable XHR.
  test('zhihu: zhihuTargetFromUrl names the article / single answer a page URL points at', () => {
    assert.deepEqual(zhihuTargetFromUrl('https://zhuanlan.zhihu.com/p/123456'), { kind: 'article', id: '123456' });
    assert.deepEqual(zhihuTargetFromUrl('https://www.zhihu.com/question/999/answer/888'), { kind: 'answer', id: '888', questionId: '999' });
    assert.deepEqual(zhihuTargetFromUrl('https://www.zhihu.com/answer/777'), { kind: 'answer', id: '777' });
    // Question page WITHOUT an answer id: nothing for the active path to fetch.
    assert.equal(zhihuTargetFromUrl('https://www.zhihu.com/question/999'), null);
    assert.equal(zhihuTargetFromUrl('https://www.zhihu.com/feed'), null);
    assert.equal(zhihuTargetFromUrl('https://example.com/question/1/answer/2'), null);
    assert.equal(zhihuTargetFromUrl(''), null);
    assert.equal(zhihuTargetFromUrl(null), null);
  });

  test('zhihu: isZhihuArticleUrl / isZhihuAnswersUrl match their respective numeric-id paths', () => {
    assert.equal(isZhihuArticleUrl('https://www.zhihu.com/api/v4/articles/12345'), true);
    assert.equal(isZhihuArticleUrl('https://www.zhihu.com/api/v4/articles/abc'), false, 'non-numeric id must not match');
    assert.equal(isZhihuAnswersUrl('https://www.zhihu.com/api/v4/questions/999/answers?limit=5'), true);
    assert.equal(isZhihuAnswersUrl('https://www.zhihu.com/api/v4/questions/999/comments'), false);
  });

  test('zhihu: extractZhihuArticle maps fields and applies the injected toText', () => {
    const article = extractZhihuArticle({
      id: 1, title: ' T ', content: '<p>hi</p>', author: { name: 'A' }, voteup_count: 3, comment_count: 1
    }, identityToText);
    assert.equal(article.id, '1');
    assert.equal(article.title, 'T');
    assert.equal(article.text, 'hi');
    assert.equal(article.author, 'A');
  });

  test('zhihu: extractZhihuArticle returns null without an id or title', () => {
    assert.equal(extractZhihuArticle({ id: 1 }, identityToText), null);
    assert.equal(extractZhihuArticle({ title: 't' }, identityToText), null);
  });

  test('zhihu: extractZhihuAnswers takes the top 10, filters empty-text answers, and reads question meta from the first answer', () => {
    const answers = Array.from({ length: 15 }, (_, i) => ({
      id: i, content: i === 3 ? '' : `<p>answer ${i}</p>`, author: { name: `user${i}` }, voteup_count: i,
      question: { id: 500, title: 'The Question' }
    }));
    const result = extractZhihuAnswers({ data: answers }, identityToText);
    assert.equal(result.type, 'question');
    assert.equal(result.id, '500');
    assert.equal(result.title, 'The Question');
    assert.equal(result.answers.length, 9, '10 sliced minus 1 filtered-empty (index 3) = 9');
    assert.ok(!result.answers.some(a => a.text === ''));
  });

  test('zhihu: extractZhihuAnswers returns null for an empty or non-array answer list', () => {
    assert.equal(extractZhihuAnswers({ data: [] }, identityToText), null);
    assert.equal(extractZhihuAnswers({}, identityToText), null);
  });

  test('zhihu: installZhihuInterceptor is a no-op outside a browser context', () => {
    assert.equal(installZhihuInterceptor(), false);
  });

  // htmlToArticleText (2026-10-15 回归修复): the converter feeding BOTH the
  // passive interceptor and activeZhihuFetch must keep article figures as
  // markdown image syntax at their in-document position — plain textContent
  // stripping here is what made zhihu attaches text-only.
  {
    const { JSDOM } = require('jsdom');
    const withDom = (fn) => {
      const dom = new JSDOM('<!doctype html><html><body></body></html>');
      const prev = globalThis.document;
      globalThis.document = dom.window.document;
      try { return fn(); } finally { globalThis.document = prev; }
    };

    test('zhihu: htmlToArticleText keeps figures in place, prefers data-actualsrc, dedupes the <noscript> twin', () => withDom(() => {
      const html = '<p>正文开头。</p>'
        + '<figure data-size="normal">'
        + '<noscript><img src="https://picx.zhimg.com/v2-orig_r.jpg?source=1"></noscript>'
        + '<img width="720" src="https://picx.zhimg.com/v2-orig_720w.jpg?source=1" '
        + 'data-actualsrc="https://picx.zhimg.com/v2-orig_r.jpg?source=1" data-original="https://picx.zhimg.com/v2-orig_r.jpg?source=1">'
        + '<figcaption>图注文字</figcaption></figure>'
        + '<p>正文结尾。</p>';
      const text = htmlToArticleText(html);
      const imgs = text.match(/!\[[^\]]*\]\([^)]*\)/g) || [];
      assert.equal(imgs.length, 1, 'noscript twin must not duplicate the figure');
      assert.equal(imgs[0], '![](https://picx.zhimg.com/v2-orig_r.jpg?source=1)', 'data-actualsrc (the rendered original) wins over the 720w src variant');
      assert.ok(text.indexOf('正文开头。') < text.indexOf('!['), 'figure stays at its in-document position');
      assert.ok(text.indexOf('图注文字') > text.indexOf('!['), 'figcaption rides after the figure');
      assert.ok(text.includes('正文结尾。'));
    }));

    test('zhihu: htmlToArticleText skips data:/blob: lazy placeholders, falls back to bare src', () => withDom(() => {
      const lazy = htmlToArticleText('<p>a</p><img src="data:image/svg+xml;base64,PHN2Zy8+" data-actualsrc="https://pic1.zhimg.com/v2-x.jpg">');
      assert.match(lazy, /!\[\]\(https:\/\/pic1\.zhimg\.com\/v2-x\.jpg\)/, 'placeholder src never qualifies');
      const bare = htmlToArticleText('<img src="https://pic4.zhimg.com/v2-y.jpg">');
      assert.match(bare, /!\[\]\(https:\/\/pic4\.zhimg\.com\/v2-y\.jpg\)/, 'plain src is the last fallback');
      assert.equal(htmlToArticleText('<img src="blob:https://zhihu.com/x">').trim(), '', 'blob: only → no image syntax');
    }));

    test('zhihu: htmlToArticleText keeps paragraphs apart and sanitizes markdown-breaking alt text', () => withDom(() => {
      const text = htmlToArticleText('<p>第一段</p><p>第二段</p>');
      assert.match(text, /^第一段\n\n第二段$/);
      const alt = htmlToArticleText('<img alt="a[b](c)" src="https://picx.zhimg.com/v2-z.jpg">');
      assert.match(alt, /!\[a b c\]\(https:\/\/picx\.zhimg\.com\/v2-z\.jpg\)/, 'brackets/parens in alt are stripped so the [图N] regex can pair the markdown');
    }));
  }
}

// ============================================================================
// dedao-content-script.js
// ============================================================================
{
  const { isDedaoContentUrl, probeDedaoContent, extractDedaoArticle, installDedaoInterceptor } =
    loadContentScript('dedao-content-script.js');

  test('dedao: isDedaoContentUrl matches any dedao.cn subdomain with a content/article detail path', () => {
    assert.equal(isDedaoContentUrl('https://www.dedao.cn/pc/v2/content/detail?id=1'), true);
    assert.equal(isDedaoContentUrl('https://api.dedao.cn/pc-college/v1/content/article/details'), true);
    assert.equal(isDedaoContentUrl('https://www.dedao.cn/pc/v2/article/detail?id=1'), true);
    assert.equal(isDedaoContentUrl('https://www.dedao.cn/pc/v2/content/list'), false);
  });

  test('dedao: isDedaoContentUrl hostname check is a plain endsWith, not a subdomain-boundary match (documents current, loose, behavior)', () => {
    // hostname.endsWith('dedao.cn') matches "notdedao.cn" too, since there's no
    // '.' boundary check. Low practical risk today because this content script
    // only ever runs on pages matching manifest.json's www.dedao.cn content_scripts
    // entry, so it only ever sees same-page-initiated fetch/XHR calls — but this
    // pins the current (loose) behavior so a future tightening is a visible diff.
    assert.equal(isDedaoContentUrl('https://notdedao.cn/content/detail'), true);
  });

  test('dedao: probeDedaoContent unwraps the {data:{...}} envelope and tries field fallbacks in order', () => {
    const found = probeDedaoContent({ data: { article_title: 'T', article_content: 'x'.repeat(60), nickname: 'Author' } });
    assert.equal(found.title, 'T');
    assert.equal(found.author, 'Author');
  });

  test('dedao: probeDedaoContent also accepts an un-enveloped object directly', () => {
    const found = probeDedaoContent({ title: 'T2', content: 'y'.repeat(60) });
    assert.equal(found.title, 'T2');
  });

  test('dedao: probeDedaoContent rejects content shorter than 50 chars (probably not real article body)', () => {
    assert.equal(probeDedaoContent({ data: { title: 'T', content: 'too short' } }), null);
  });

  test('dedao: probeDedaoContent returns null for non-object input', () => {
    assert.equal(probeDedaoContent(null), null);
    assert.equal(probeDedaoContent('a string'), null);
  });

  test('dedao: extractDedaoArticle attaches sourceUrl on a valid probe, or null through', () => {
    const article = extractDedaoArticle('https://dedao.cn/x', { data: { title: 'T', content: 'z'.repeat(60) } });
    assert.equal(article.sourceUrl, 'https://dedao.cn/x');
    assert.equal(extractDedaoArticle('https://dedao.cn/x', { data: {} }), null);
  });

  test('dedao: installDedaoInterceptor is a no-op outside a browser context', () => {
    assert.equal(installDedaoInterceptor(), false);
  });
}

// ============================================================================
// geektime-content-script.js
// ============================================================================
{
  const { isGeektimeArticleUrl, isValidGeektimeResponse, extractGeektimeArticle, maybeExtractGeektime, installGeektimeInterceptor, htmlToArticleText } =
    loadContentScript('geektime-content-script.js');
  const identityToText = (html) => (html || '').replace(/<[^>]+>/g, '');

  test('geektime: isGeektimeArticleUrl matches only the exact article endpoint', () => {
    assert.equal(isGeektimeArticleUrl('https://time.geekbang.org/serv/v1/article'), true);
    assert.equal(isGeektimeArticleUrl('https://time.geekbang.org/serv/v1/articles'), false);
    assert.equal(isGeektimeArticleUrl('https://example.com/serv/v1/article'), false);
  });

  test('geektime: isValidGeektimeResponse requires code 0 and non-empty article_content', () => {
    assert.equal(isValidGeektimeResponse({ code: 0, data: { article_info: { article_content: '<p>x</p>' } } }), true);
    assert.equal(isValidGeektimeResponse({ code: 1, data: { article_info: { article_content: '<p>x</p>' } } }), false);
    assert.equal(isValidGeektimeResponse({ code: 0, data: { article_info: { article_content: '' } } }), false);
  });

  test('geektime: extractGeektimeArticle maps fields through the injected toText', () => {
    const article = extractGeektimeArticle({
      data: { article_info: { article_id: 1, article_title: ' T ', article_content: '<p>hi</p>', article_summary: 'sum', author_name: 'A' } }
    }, identityToText);
    assert.equal(article.articleId, '1');
    assert.equal(article.title, 'T');
    assert.equal(article.text, 'hi');
    assert.equal(article.summary, 'sum');
  });

  test('geektime: maybeExtractGeektime gates on both URL and response validity', () => {
    const validData = { code: 0, data: { article_info: { article_id: 1, article_content: '<p>hi</p>' } } };
    assert.equal(maybeExtractGeektime('https://time.geekbang.org/serv/v1/article', validData, identityToText)?.articleId, '1');
    assert.equal(maybeExtractGeektime('https://example.com/serv/v1/article', validData, identityToText), null, 'wrong URL must gate out even valid data');
    assert.equal(maybeExtractGeektime('https://time.geekbang.org/serv/v1/article', { code: 1 }, identityToText), null, 'invalid response must gate out');
  });

  // htmlToArticleText (2026-10-15 姊妹批，zhihu 同款): article_content 的课程
  // 配图（//static001.geekbang.org 协议相对 URL）必须保序保留成 markdown，
  // 纯 textContent 剥离正是知乎回归的形状。
  {
    const { JSDOM } = require('jsdom');
    const withDom = (fn) => {
      const dom = new JSDOM('<!doctype html><html><body></body></html>');
      const prev = globalThis.document;
      globalThis.document = dom.window.document;
      try { return fn(); } finally { globalThis.document = prev; }
    };
    test('geektime: htmlToArticleText keeps course figures (protocol-relative src kept verbatim)', () => withDom(() => {
      const text = htmlToArticleText('<p>正文。</p>'
        + '<img src="//static001.geekbang.org/resource/image/51/5d/abc.jpg" alt="">'
        + '<p>续文。</p>');
      assert.match(text, /!\[\]\(\/\/static001\.geekbang\.org\/resource\/image\/51\/5d\/abc\.jpg\)/,
        '协议相对 URL 原样保留——page-images 按 baseUrl 绝对化');
      assert.ok(text.indexOf('正文。') < text.indexOf('![') && text.indexOf('![') < text.indexOf('续文。'),
        '图在文档原位');
      assert.equal(htmlToArticleText('<p>纯文本</p>'), '纯文本');
    }));
    test('geektime: production binding pins the image-preserving converter (source lockstep)', () => {
      const fs = require('node:fs');
      const csSrc = fs.readFileSync(
        fileURLToPath(new URL('../lib/content-scripts/geektime-content-script.js', import.meta.url)), 'utf8');
      assert.equal(csSrc.includes('htmlToText'), false,
        '纯文本剥离版不得残留——toText 绑定必须是 htmlToArticleText');
      assert.match(csSrc, /maybeExtractGeektime\(url, data, htmlToArticleText\)/);
      assert.match(csSrc, /maybeExtractGeektime\(this\.__browsaUrl, data, htmlToArticleText\)/,
        'fetch 与 XHR 两条拦截路径都要绑保图转换器');
    });
  }

  test('geektime: installGeektimeInterceptor is a no-op outside a browser context', () => {
    assert.equal(installGeektimeInterceptor(), false);
  });
}

// ============================================================================
// juejin-content-script.js
// ============================================================================
{
  const { isJuejinArticleUrl, isValidJuejinResponse, extractJuejinArticle, maybeExtractJuejin, installJuejinInterceptor } =
    loadContentScript('juejin-content-script.js');

  test('juejin: isJuejinArticleUrl matches only api.juejin.cn article-detail', () => {
    assert.equal(isJuejinArticleUrl('https://api.juejin.cn/content_api/v1/article/detail'), true);
    assert.equal(isJuejinArticleUrl('https://juejin.cn/content_api/v1/article/detail'), false, 'wrong host (juejin.cn, not api.juejin.cn) must not match');
    assert.equal(isJuejinArticleUrl('https://api.juejin.cn/content_api/v1/article/list'), false);
  });

  test('juejin: isValidJuejinResponse requires err_no 0 and a non-empty mark_content string', () => {
    assert.equal(isValidJuejinResponse({ err_no: 0, data: { article_info: { mark_content: '# hi' } } }), true);
    assert.equal(isValidJuejinResponse({ err_no: 1, data: { article_info: { mark_content: '# hi' } } }), false);
    assert.equal(isValidJuejinResponse({ err_no: 0, data: { article_info: { mark_content: '' } } }), false);
    assert.equal(isValidJuejinResponse({ err_no: 0, data: { article_info: { mark_content: 123 } } }), false, 'non-string mark_content must be rejected');
  });

  test('juejin: extractJuejinArticle maps markdown content, tags, and stats', () => {
    const article = extractJuejinArticle({
      data: {
        article_info: { article_id: 'a1', title: ' T ', mark_content: '# md', view_count: 10, digg_count: 5, comment_count: 2, collect_count: 1 },
        author_user_info: { user_name: 'Author' },
        tags: [{ tag_name: ' JS ' }, { tag_name: '' }, { tag_name: 'Node' }]
      }
    });
    assert.equal(article.title, 'T');
    assert.equal(article.markContent, '# md');
    assert.deepEqual(article.tags, ['JS', 'Node'], 'empty tag names must be filtered out');
    assert.equal(article.viewCount, 10);
  });

  test('juejin: maybeExtractJuejin gates on both URL and response validity', () => {
    const validData = { err_no: 0, data: { article_info: { article_id: 1, mark_content: '# hi' }, author_user_info: {}, tags: [] } };
    assert.ok(maybeExtractJuejin('https://api.juejin.cn/content_api/v1/article/detail', validData));
    assert.equal(maybeExtractJuejin('https://example.com/content_api/v1/article/detail', validData), null);
    assert.equal(maybeExtractJuejin('https://api.juejin.cn/content_api/v1/article/detail', { err_no: 1 }), null);
  });

  test('juejin: installJuejinInterceptor is a no-op outside a browser context', () => {
    assert.equal(installJuejinInterceptor(), false);
  });
}

// ============================================================================
// xueqiu-content-script.js
// ============================================================================
{
  const { isXueqiuStockUrl, isXueqiuPostUrl, extractXueqiuStock, extractXueqiuPost, xueqiuPostText, installXueqiuInterceptor } =
    loadContentScript('xueqiu-content-script.js');

  test('xueqiu: isXueqiuStockUrl / isXueqiuPostUrl match distinct hosts and paths', () => {
    assert.equal(isXueqiuStockUrl('https://stock.xueqiu.com/v5/stock/quote.json?symbol=SH600000'), true);
    assert.equal(isXueqiuStockUrl('https://xueqiu.com/v5/stock/quote.json'), false, 'stock quotes must come from the stock. subdomain');
    assert.equal(isXueqiuPostUrl('https://xueqiu.com/v4/statuses/show.json?id=1'), true);
    assert.equal(isXueqiuPostUrl('https://www.xueqiu.com/v4/user/statuses/show.json'), true);
    assert.equal(isXueqiuPostUrl('https://stock.xueqiu.com/v4/statuses/show.json'), false, 'posts must come from the apex/www host, not stock.');
  });

  test('xueqiu: extractXueqiuStock maps quote fields and returns null without a symbol', () => {
    const stock = extractXueqiuStock({ data: { quote: { symbol: 'SH600000', name: ' Bank ', current: 10, percent: 1.5, exchange: 'SH' } } });
    assert.equal(stock.type, 'stock');
    assert.equal(stock.symbol, 'SH600000');
    assert.equal(stock.name, 'Bank');
    assert.equal(extractXueqiuStock({ data: { quote: {} } }), null);
    assert.equal(extractXueqiuStock({}), null);
  });

  test('xueqiu: extractXueqiuPost strips HTML tags and &nbsp; entities from text', () => {
    const post = extractXueqiuPost({ status: { id: 1, title: 'T', text: '<p>hello&nbsp;world</p>', user: { screen_name: 'u' }, like_count: 3 } });
    assert.equal(post.text, 'hello world');
    assert.equal(post.type, 'post');
    assert.equal(post.likes, 3);
  });

  test('xueqiu: extractXueqiuPost falls back to description when text is absent, and returns null without an id', () => {
    const post = extractXueqiuPost({ status: { id: 2, description: 'from desc' } });
    assert.equal(post.text, 'from desc');
    assert.equal(extractXueqiuPost({ status: {} }), null);
    assert.equal(extractXueqiuPost({}), null);
  });

  test('xueqiu: installXueqiuInterceptor is a no-op outside a browser context', () => {
    assert.equal(installXueqiuInterceptor(), false);
  });

  // xueqiuPostText (2026-10-15 姊妹批): 帖子图的两个来源都要保住——内联 <img>
  // 原位转 markdown、image_info_list[].filename（RSSHub 同字段）追加成行；
  // 正则剥标签正是知乎回归的形状。
  test('xueqiu: post text keeps inline <img> as markdown in place and appends image_info_list pics', () => {
    const text = xueqiuPostText({
      text: '<p>观点 A</p><img src=\"//xqimg.imedao.com/abc.png\"><p>观点 B</p>',
      image_info_list: [{ filename: '17abcd1234.png' }, { filename: '' }],
    });
    assert.match(text, /观点 A\n\n!\[\]\(\/\/xqimg\.imedao\.com\/abc\.png\)\n\n观点 B/,
      '内联图原位转 markdown，其余标签照常剥');
    assert.match(text, /!\[\]\(https:\/\/xqimg\.imedao\.com\/17abcd1234\.png\)/,
      'image_info_list 进正文（空 filename 跳过）');
  });
  test('xueqiu: post text without images is unchanged plain text (and data:/blob: placeholders drop)', () => {
    assert.equal(xueqiuPostText({ text: '<p>hello&nbsp;world</p>' }), 'hello world');
    assert.equal(xueqiuPostText({ text: 'a<img src="data:image/svg+xml;base64,x">b', image_info_list: [] }), 'ab');
    assert.equal(xueqiuPostText({ description: '<b>desc</b>' }), 'desc');
  });
}

// ============================================================================
// xiaoyuzhou-content-script.js
// ============================================================================
{
  const { isXiaoyuzhouApiUrl, extractXiaoyuzhouEpisode, installXiaoyuzhouInterceptor } =
    loadContentScript('xiaoyuzhou-content-script.js');

  test('xiaoyuzhou: isXiaoyuzhouApiUrl matches the API host and the OSS audio-clip host', () => {
    assert.equal(isXiaoyuzhouApiUrl('https://api.xiaoyuzhoufm.com/v1/episode/get'), true);
    assert.equal(isXiaoyuzhouApiUrl('https://audioclip.oss-cn-shanghai.aliyuncs.com/foo.m4a'), true);
    assert.equal(isXiaoyuzhouApiUrl('https://xiaoyuzhoufm.com/episode/123'), false, 'the page host itself (not api.) must not match');
  });

  test('xiaoyuzhou: extractXiaoyuzhouEpisode reads from nested data.episode, top-level episode, or a direct eid object', () => {
    const fromNested = extractXiaoyuzhouEpisode({ data: { episode: { eid: '1', title: 'T1' } } });
    assert.equal(fromNested.eid, '1');
    const fromTopLevel = extractXiaoyuzhouEpisode({ episode: { eid: '2', title: 'T2' } });
    assert.equal(fromTopLevel.eid, '2');
    const fromDirect = extractXiaoyuzhouEpisode({ eid: '3', title: 'T3' });
    assert.equal(fromDirect.eid, '3');
  });

  test('xiaoyuzhou: extractXiaoyuzhouEpisode falls back across podcast/description/mediaUrl field aliases', () => {
    const ep = extractXiaoyuzhouEpisode({ eid: '1', title: 'T', podcastTitle: 'P', shownotes: 'notes', mediaUrl: 'http://x' });
    assert.equal(ep.podcast, 'P');
    assert.equal(ep.description, 'notes');
    assert.equal(ep.mediaUrl, 'http://x');
  });

  test('xiaoyuzhou: extractXiaoyuzhouEpisode returns null without an eid or title', () => {
    assert.equal(extractXiaoyuzhouEpisode({}), null);
    assert.equal(extractXiaoyuzhouEpisode({ data: {} }), null);
  });

  test('xiaoyuzhou: installXiaoyuzhouInterceptor is a no-op outside a browser context', () => {
    assert.equal(installXiaoyuzhouInterceptor(), false);
  });
}

// Reddit gallery images (2026-10-07, ported from EdgeEver's reddit clip —
// gallery_data/media_metadata + url_overridden_by_dest + preview ladder).
// Own block: sits after the file's site sections, loads the script itself.
{
  const { redditImagesFromJson, postFromRedditJson } = loadContentScript('reddit-content-script.js');

  test('reddit: redditImagesFromJson walks gallery_data → url_overridden_by_dest → preview', () => {
    const galleryJson = [
      { data: { children: [{ data: {
        id: 'abc123', title: 'Gallery post',
        gallery_data: { items: [{ media_id: 'm1', caption: ' first pic ' }, { media_id: 'm2' }, { media_id: 'missing' }] },
        media_metadata: {
          m1: { s: { u: 'https://preview.redd.it/one.jpg?width=108&amp;crop=smart' } },
          m2: { s: { u: 'https://i.redd.it/two.webp' } },
        },
      } }] } },
      { data: { children: [] } },
    ];
    const images = redditImagesFromJson(galleryJson);
    assert.deepEqual(images, [
      { url: 'https://preview.redd.it/one.jpg?width=108&crop=smart', alt: 'first pic' },
      { url: 'https://i.redd.it/two.webp', alt: '' },
    ], 'HTML-escaped URLs decoded, captions kept, missing ids skipped');
    // Single image post: url_overridden_by_dest, alt from title.
    const single = redditImagesFromJson([
      { data: { children: [{ data: { id: 'x', title: 'Cat pic', url_overridden_by_dest: 'https://i.redd.it/cat.jpg' } }] } },
      { data: { children: [] } },
    ]);
    assert.deepEqual(single, [{ url: 'https://i.redd.it/cat.jpg', alt: 'Cat pic' }]);
    // No images at all → [].
    assert.deepEqual(redditImagesFromJson(null), []);
    assert.deepEqual(redditImagesFromJson([{}, {}]), []);
    // Foreign hosts / non-https rejected.
    const foreign = redditImagesFromJson([
      { data: { children: [{ data: { id: 'x', url_overridden_by_dest: 'https://evil.com/a.jpg' } }] } },
      { data: { children: [] } },
    ]);
    assert.deepEqual(foreign, []);
  });

  test('reddit: postFromRedditJson attaches the images array to the post', () => {
    const post = postFromRedditJson([
      { data: { children: [{ data: { id: 'abc123', title: 'T', url_overridden_by_dest: 'https://i.redd.it/p.jpg', score: 1 } }] } },
      { data: { children: [] } },
    ]);
    assert.deepEqual(post.images, [{ url: 'https://i.redd.it/p.jpg', alt: 'T' }]);
  });
}

// ─── site-common.js injection ordering (2026-10-17) ─────────────────────────
// relayToHost's wire shape now lives ONLY in site-common.js. Each site script
// resolves it lazily from the shared global, so the manifest MUST list the
// common script first — otherwise every interceptor throws on its first push
// (the failure mode that already killed this channel once in the v0.19.1
// MAIN-world migration).
test('manifest injects site-common.js before every MAIN-world site script', async () => {
  const { readFile } = await import('node:fs/promises');
  const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
  const siteScripts = manifest.content_scripts.filter((cs) =>
    (cs.js || []).some((f) => /-content-script\.js$/.test(f)) && cs.world === 'MAIN');
  assert.ok(siteScripts.length >= 10, 'all ten site interceptors must be declared MAIN-world');
  for (const cs of siteScripts) {
    const idx = cs.js.indexOf('lib/content-scripts/site-common.js');
    const siteIdx = cs.js.findIndex((f) => /-content-script\.js$/.test(f));
    assert.notEqual(idx, -1, `${cs.js.join(',')} must include site-common.js`);
    assert.ok(idx < siteIdx, `site-common.js must load BEFORE ${cs.js[siteIdx]}`);
    assert.equal(idx, 0, 'site-common.js is the first entry');
  }
});

test('no site content script still carries its own postMessage relay shape', async () => {
  const { readFile, readdir } = await import('node:fs/promises');
  const dir = new URL('../lib/content-scripts/', import.meta.url);
  for (const f of await readdir(dir)) {
    if (!/-content-script\.js$/.test(f)) continue;
    const src = await readFile(new URL(f, dir), 'utf8');
    assert.doesNotMatch(src, /__browsaRelay: true/,
      `${f} must delegate to site-common.js instead of re-implementing the wire shape`);
  }
});

// ─── relay-missing diagnostic (2026-10-17) ──────────────────────────────────
// Every site script's relayToHost forwards to window.__browsaRelayToHost
// (installed by site-common.js). If that global is missing the forward throws
// a TypeError into each caller's fail-open catch, so the site's whole data
// channel dies with NO diagnostic. Each wrapper must warn once instead.
test('every site script warns when site-common.js did not load', async () => {
  const { readFile, readdir } = await import('node:fs/promises');
  const dir = new URL('../lib/content-scripts/', import.meta.url);
  let checked = 0;
  for (const f of await readdir(dir)) {
    if (!/-content-script\.js$/.test(f)) continue;
    const src = await readFile(new URL(f, dir), 'utf8');
    // reddit has no relay at all (it is read through the active-fetch path in
    // page-extractor, not a page interceptor), so it has nothing to forward.
    if (!src.includes('relayToHost')) continue;
    const m = src.match(/function relayToHost\(msg\) \{[\s\S]*?\n\}/);
    assert.ok(m, `${f}: relayToHost wrapper not found`);
    assert.match(m[0], /typeof forward !== 'function'/, `${f}: must detect a missing site-common global`);
    assert.match(m[0], /browsa: site-common\.js did not load/, `${f}: must emit the diagnostic`);
    assert.match(m[0], /__browsaRelayMissing/, `${f}: the warning must fire once per page, not per event`);
    checked++;
  }
  assert.ok(checked >= 9, `expected every relaying site interceptor, checked ${checked}`);
});

// ─── re-injection var invariant (SITES.md; 2026-11-05 audit) ─────────────────
// runActiveFallback re-injects via files: on EVERY attach. A module-level
// const/let binding throws "already declared" on the second injection, killing
// the whole script (Bilibili's WBI table paid for this rule). Four scripts
// bound siteCommon with const — same trap.
test('module-level bindings in re-injected site scripts use var, never const/let', async () => {
  const { readFile, readdir } = await import('node:fs/promises');
  const dir = new URL('../lib/content-scripts/', import.meta.url);
  for (const f of await readdir(dir)) {
    if (!/-content-script\.js$/.test(f)) continue;
    const src = await readFile(new URL(f, dir), 'utf8');
    // Top-level = column 0. Inside functions/IIFEs the lines are indented.
    const bad = src.split('\n').filter((l) => /^(const|let)\s/.test(l));
    assert.deepEqual(bad, [], `${f}: top-level const/let breaks files: re-injection — use var`);
  }
});
