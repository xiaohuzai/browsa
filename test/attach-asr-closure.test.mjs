// test/attach-asr-closure.test.mjs — regression guard for the YouTube ASR
// executeScript closure bug (countImages lesson).
//
// chrome.scripting.executeScript serializes the injected `func` via
// Function.prototype.toString() and re-evaluates it in the page realm — closure
// variables from the service worker are NOT available. The original YouTube ASR
// implementation captured `videoId` from the background closure inside the
// injected func, so in a REAL browser the page got `undefined` videoId, the
// fresh /player fetch returned no streams, and buildAsrPendingCtx silently fell
// through to the normal store path (user-visible bug: "优先 ASR 解析字幕" ignored,
// built-in transcript used).
//
// The string-matching mocks in attach-asr.test.mjs never execute the func, so
// they can't catch this class of bug. This file re-evaluates the ACTUAL injected
// func source (extracted from background.js) in a fresh `vm` context with ONLY a
// fake window — exactly what real Chrome does — and asserts the func is
// self-contained (parses videoId from window.location, no closure).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// Extract every injected `func: async () => { ... }` block that contains
// `__browsaFetchFreshYouTubeStreams` from background.js source, balancing
// braces. There are two: the ASR_FRESH_URLS self-heal path and the
// buildAsrPendingCtx attach path — the latter now lives in
// lib/handlers/attach-asr-pending.js (extracted from background.js), so both
// files are searched. Same for the ASR_FRESH_URLS refresh funcs: they moved to
// lib/handlers/attach-confirm-handler.js (2026-09-20 refactor pass).
async function readInjectionSources() {
  const [bg, pending, confirm] = await Promise.all([
    readFile(join(ROOT, 'background.js'), 'utf8'),
    readFile(join(ROOT, 'lib/handlers/attach-asr-pending.js'), 'utf8'),
    readFile(join(ROOT, 'lib/handlers/attach-confirm-handler.js'), 'utf8'),
  ]);
  return bg + '\n' + pending + '\n' + confirm;
}
async function extractYouTubeInjectFuncs() {
  const src = await readInjectionSources();
  const marker = 'window.__browsaFetchFreshYouTubeStreams';
  const out = [];
  let searchFrom = 0;
  for (;;) {
    const idx = src.indexOf(marker, searchFrom);
    if (idx < 0) break;
    searchFrom = idx + marker.length;
    const headerStart = src.lastIndexOf('func: async () =>', idx);
    assert.ok(headerStart > 0, `must find a func: async () => before marker at ${idx}`);
    const openBrace = src.indexOf('{', headerStart);
    let depth = 0;
    let i = openBrace;
    for (; i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}') { depth--; if (depth === 0) break; }
    }
    assert.equal(depth, 0, 'func braces must balance');
    out.push({ body: src.slice(openBrace, i + 1), offset: headerStart });
  }
  assert.ok(out.length === 2, `must find exactly 2 __browsaFetchFreshYouTubeStreams funcs, found ${out.length}`);
  return out;
}

function runInFreshVm(funcSrc, fakeWindow) {
  // Re-evaluate in a fresh vm context with ONLY a fake window — no closure, no
  // test-file globals. This mirrors chrome.scripting.executeScript exactly.
  const ctx = vm.createContext({ window: fakeWindow, URLSearchParams, URL, console });
  return vm.runInContext(`(async () => ${funcSrc})`, ctx);
}

test('YouTube ASR injected funcs are self-contained — parse videoId from window.location, no closure dependency', async () => {
  const funcs = await extractYouTubeInjectFuncs();
  for (const { body } of funcs) {
    const fakeWindow = {
      location: { search: '?v=abc123XYZ' },
      __browsaFetchFreshYouTubeStreams: async (videoId) => {
        if (videoId !== 'abc123XYZ') return { streams: [], videoDurationSec: 0 };
        return {
          streams: [{ type: 'audio', url: 'https://rr.googlevideo.com/videoplayback?pot=aa', bandwidth: 128000, codecs: 'mp4a.40.2' }],
          videoDurationSec: 300,
        };
      },
    };
    const fn = runInFreshVm(body, fakeWindow);
    const res = await fn();
    // Both funcs must have called the fresh fetcher with the parsed videoId and
    // surfaced the streams. buildAsrPendingCtx returns { streams, videoDurationSec };
    // ASR_FRESH_URLS wraps in { ok: true, streams }. Accept either.
    const streams = res?.streams || res?.data?.streams;
    assert.ok(Array.isArray(streams), `func at offset ${body.length} must return streams (got ${JSON.stringify(res)})`);
    assert.equal(streams.length, 1, 'must get streams when window.location has the videoId');
    assert.equal(streams[0].url, 'https://rr.googlevideo.com/videoplayback?pot=aa');
  }
});

test('YouTube ASR injected funcs surface a clear error when window.location has no videoId', async () => {
  const funcs = await extractYouTubeInjectFuncs();
  for (const { body } of funcs) {
    const fakeWindow = {
      location: { search: '' }, // no v= param
      __browsaFetchFreshYouTubeStreams: async () => { throw new Error('should not be called'); },
    };
    const fn = runInFreshVm(body, fakeWindow);
    const res = await fn();
    // buildAsrPendingCtx returns { streams, asrExpiredError }; ASR_FRESH_URLS
    // returns { ok: false, error }. Accept either error signal.
    const err = res?.asrExpiredError || res?.error;
    assert.ok(err, `func must surface a clear error (got ${JSON.stringify(res)})`);
    assert.match(String(err), /videoId/i);
  }
});

test('YouTube ASR injected funcs accept PATH-form videoIds (shorts/live/embed — no ?v=)', async () => {
  // 2026-10-20 widened the extraction gate + youtubeVideoIdFromLocation, but
  // the two ASR injection funcs kept reading only ?v= — a Shorts page has no
  // such param, so ASR silently degraded to plain attach (2026-11-05 audit).
  const funcs = await extractYouTubeInjectFuncs();
  for (const { body } of funcs) {
    const fakeWindow = {
      location: { search: '', pathname: '/shorts/dQw4w9WgXcQ' },
      __browsaFetchFreshYouTubeStreams: async (videoId) => {
        assert.equal(videoId, 'dQw4w9WgXcQ', 'the path-form id must reach the fresh fetcher');
        return {
          streams: [{ type: 'audio', url: 'https://rr.googlevideo.com/videoplayback?pot=aa', bandwidth: 128000, codecs: 'mp4a.40.2' }],
          videoDurationSec: 300,
        };
      },
    };
    const fn = runInFreshVm(body, fakeWindow);
    const res = await fn();
    const streams = res?.streams || res?.data?.streams;
    assert.ok(Array.isArray(streams) && streams.length === 1,
      `Shorts location must yield streams (got ${JSON.stringify(res)})`);
  }
});

test('the injected funcs must NOT reference a closure variable videoId (the countImages trap)', async () => {
  const funcs = await extractYouTubeInjectFuncs();
  for (const { body } of funcs) {
    assert.match(body, /window\.location/, 'func must parse videoId from window.location');
    assert.match(body, /const vid =/, 'func must bind the parsed id to a local (not a closure var)');
    assert.doesNotMatch(body, /fn\(videoId\)|!videoId\b/, 'func must not reference a closure videoId');
  }
});

test('YouTube ASR injected func prefers captured pot audio streams over the ANDROID fetch', async () => {
  const funcs = await extractYouTubeInjectFuncs();
  // Both the buildAsrPendingCtx func (returns {streams}) and the ASR_FRESH_URLS
  // func (returns {ok, streams}) must prefer __browsaGetPlayerAudioStreams output.
  for (const { body } of funcs) {
    let freshCalled = false;
    const fakeWindow = {
      location: { search: '?v=abc123XYZ' },
      // Captured pot-bearing streams (from the real player response).
      __browsaGetPlayerAudioStreams: () => [
        { type: 'audio', url: 'https://rr.googlevideo.com/videoplayback?pot=CAPTURED', bandwidth: 128000, hasPot: true, codecs: 'mp4a.40.2', id: 140 },
        { type: 'audio', url: 'https://rr.googlevideo.com/videoplayback?pot=CAPTURED2', bandwidth: 70000, hasPot: true, codecs: 'opus', id: 251 },
      ],
      __browsaPlayerDurationCache: { abc123XYZ: 300 },
      __browsaFetchFreshYouTubeStreams: async () => {
        freshCalled = true; // must NOT be called when pot capture exists
        return { streams: [{ type: 'audio', url: 'https://rr.googlevideo.com/videoplayback?c=ANDROID&sig=x' }], videoDurationSec: 300 };
      },
    };
    const ctx = vm.createContext({ window: fakeWindow, URLSearchParams, URL, console });
    const fn = vm.runInContext(`(async () => ${body})`, ctx);
    const res = await fn();
    const streams = res?.streams || res?.data?.streams;
    assert.ok(Array.isArray(streams), 'must return streams');
    assert.ok(streams.length > 0, 'must get the captured pot streams');
    assert.equal(streams[0].url, 'https://rr.googlevideo.com/videoplayback?pot=CAPTURED', 'must prefer the captured pot stream');
    // The pot path must NOT hardcode duration 0 — that disables the 90%
    // truncation guards downstream (2026-11-05 audit). The page caches the
    // real player's lengthSeconds alongside the streams.
    if ('videoDurationSec' in (res || {})) {
      assert.equal(res.videoDurationSec, 300, 'pot path carries the cached video duration');
    }
    assert.equal(freshCalled, false, 'must NOT fall back to the pot-less ANDROID fetch when pot capture exists');
  }
});

test('YouTube ASR injected func falls back to the ANDROID fetch when no pot capture exists', async () => {
  const funcs = await extractYouTubeInjectFuncs();
  for (const { body } of funcs) {
    const fakeWindow = {
      location: { search: '?v=abc123XYZ' },
      __browsaGetPlayerAudioStreams: () => [], // no pot capture
      __browsaFetchFreshYouTubeStreams: async () => ({
        streams: [{ type: 'audio', url: 'https://rr.googlevideo.com/videoplayback?c=ANDROID&sig=x', codecs: 'mp4a.40.2', id: 140 }],
        videoDurationSec: 300,
      }),
    };
    const ctx = vm.createContext({ window: fakeWindow, URLSearchParams, URL, console });
    const fn = vm.runInContext(`(async () => ${body})`, ctx);
    const res = await fn();
    const streams = res?.streams || res?.data?.streams;
    assert.ok(Array.isArray(streams) && streams.length > 0, 'must fall back to the ANDROID fetch result');
    assert.match(streams[0].url, /c=ANDROID/, 'fallback is the ANDROID pot-less fetch');
  }
});

// ─── Bilibili 同源缺陷回归（真实故障 2026-08-29）─────────────────────────────
// __playinfo__（playurl 响应）没有 bvid 字段，旧代码 pi?.bvid 恒为空串 →
// 「缓存流过期 → 自动刷新」永远被 !bvid 拦死，用户被要求白刷新页面。
// 修复后 bvid 必须从 window.location.pathname 读（与字幕提取的
// activeFetchBilibiliVideo 同策略），__INITIAL_STATE__.videoData 兜底。

async function extractBilibiliInjectFuncs() {
  const src = await readInjectionSources();
  const marker = 'window.__browsaFetchFreshBilibiliStreams';
  const out = [];
  let searchFrom = 0;
  for (;;) {
    const idx = src.indexOf(marker, searchFrom);
    if (idx < 0) break;
    searchFrom = idx + marker.length;
    const headerStart = src.lastIndexOf('func: async () =>', idx);
    assert.ok(headerStart > 0, `must find a func: async () => before marker at ${idx}`);
    const openBrace = src.indexOf('{', headerStart);
    let depth = 0;
    let i = openBrace;
    for (; i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}') { depth--; if (depth === 0) break; }
    }
    assert.equal(depth, 0, 'func braces must balance');
    out.push({ body: src.slice(openBrace, i + 1), offset: headerStart });
  }
  assert.ok(out.length === 2, `must find exactly 2 __browsaFetchFreshBilibiliStreams funcs, found ${out.length}`);
  return out;
}

test('Bilibili ASR injected funcs parse bvid from window.location.pathname (playinfo has no bvid field)', async () => {
  const funcs = await extractBilibiliInjectFuncs();
  for (const { body } of funcs) {
    const calls = [];
    const fakeWindow = {
      location: { pathname: '/video/BV1TestBvid/' },
      // 无 bvid 字段 —— 旧代码在这里死掉（pi?.bvid 恒空）
      __playinfo__: { cid: 4242, dash: {} },
      __browsaFetchFreshBilibiliStreams: async (bvid, cid) => {
        calls.push({ bvid, cid });
        return [{ type: 'audio', url: 'https://upos.example/aud.m4s?deadline=9999999999', bandwidth: 128000 }];
      },
    };
    const fn = runInFreshVm(body, fakeWindow);
    const res = await fn();
    assert.equal(calls.length, 1, 'must call the fresh fetcher exactly once');
    assert.equal(calls[0].bvid, 'BV1TestBvid', 'bvid must come from the URL path');
    assert.equal(calls[0].cid, 4242, 'cid comes from playinfo');
    assert.ok(Array.isArray(res?.streams) && res.streams.length > 0,
      `func must surface fresh streams (got ${JSON.stringify(res)})`);
    assert.ok(!res?.asrExpiredError, 'no expired error when the refresh succeeds');
  }
});

test('Bilibili ASR injected funcs fall back to __INITIAL_STATE__.videoData when the path has no BV', async () => {
  const funcs = await extractBilibiliInjectFuncs();
  for (const { body } of funcs) {
    const calls = [];
    const fakeWindow = {
      location: { pathname: '/blackboard/x' }, // 无 BV
      __playinfo__: { cid: 0 },
      __INITIAL_STATE__: { videoData: { bvid: 'BV1Fallback', cid: 777 } },
      __browsaFetchFreshBilibiliStreams: async (bvid, cid) => {
        calls.push({ bvid, cid });
        return [{ type: 'audio', url: 'https://upos.example/aud.m4s?deadline=9999999999' }];
      },
    };
    const fn = runInFreshVm(body, fakeWindow);
    await fn();
    assert.deepEqual(calls, [{ bvid: 'BV1Fallback', cid: 777 }]);
  }
});

test('Bilibili ASR injected funcs surface a clear error when neither path nor INITIAL_STATE has bvid', async () => {
  const funcs = await extractBilibiliInjectFuncs();
  for (const { body } of funcs) {
    const fakeWindow = {
      location: { pathname: '/blackboard/x' },
      __playinfo__: { cid: 1 },
      __browsaFetchFreshBilibiliStreams: async () => { throw new Error('should not be called'); },
    };
    const fn = runInFreshVm(body, fakeWindow);
    const res = await fn();
    const err = res?.asrExpiredError || res?.error;
    assert.ok(err, `func must surface a clear error (got ${JSON.stringify(res)})`);
    assert.match(String(err), /bvid/);
  }
});

test('YouTube attach and 403 refresh reject another video after SPA navigation', async (t) => {
  const window = {
    location: { pathname: '/shorts/current' },
    __browsaFetchFreshYouTubeStreams: async id => ({ streams: [{ type: 'audio', url: 'https://example.org/' + id }] }),
  };
  const original = globalThis.chrome;
  t.after(() => { globalThis.chrome = original; });
  globalThis.chrome = {
    cookies: { getAll: async () => [] },
    scripting: { executeScript: async ({ func, args = [] }) => func
      ? [{ result: await vm.runInNewContext('(' + func + ')(...args)', { window, URLSearchParams, args }) }]
      : [] },
  };
  const { buildAsrPendingCtx } = await import('../lib/handlers/attach-asr-pending.js');
  const { handleAttachConfirm } = await import('../lib/handlers/attach-confirm-handler.js');
  for (const captured of [false, true]) {
    window.__browsaGetPlayerAudioStreams = id => captured
      ? [{ type: 'audio', hasPot: true, url: 'https://example.org/' + id }] : [];
    for (const id of ['current', 'previous']) {
      const videoUrl = 'https://www.youtube.com/watch?v=' + id;
      const ctx = await buildAsrPendingCtx(1, { mode: 'youtube', meta: { url: videoUrl } },
        { asr: { enabled: true, apiKey: 'mock' } }, { skipJobLookup: true });
      const fresh = await handleAttachConfirm({ type: 'ASR_FRESH_URLS', platform: 'youtube', tabId: 1, videoUrl });
      assert.equal(ctx?.audioUrl, id === 'current' ? 'https://example.org/current' : undefined);
      assert.equal(fresh.ok, id === 'current');
      if (!fresh.ok) assert.equal(fresh.streams, undefined);
    }
  }
});
