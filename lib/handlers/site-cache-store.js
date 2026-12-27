// lib/handlers/site-cache-store.js — 站点结构化数据缓存 registry（C7 外迁）。
//
// 搬家前：这块 registry（缓存表 + 消息表 + session 持久化 + 清理）内联在
// background.js，正是当年判定「ATTACH_PAGE 内联（SITE_CACHES 纠缠）」的纠缠
// 本体；表驱动后 handle() 的 case 体只剩路由。xhsXhrCache 留在 background：
// 它的推送要摸 navPorts（特殊推送逻辑）。

const SITE_CACHES = {
  youtube:    new Map(), // YouTube video data
  juejin:     new Map(), // 掘金 article
  zhihu:      new Map(), // 知乎 article or Q&A
  dedao:      new Map(), // 得到 article
  geektime:   new Map(), // 极客时间 article
  bilibili:   new Map(), // Bilibili video data
  xueqiu:     new Map(), // 雪球 stock/post data
  twitter:    new Map(), // Twitter/X tweet data
  xiaoyuzhou: new Map(), // 小宇宙 podcast episode
};

// Maps each site content script's push-message type to which SITE_CACHES
// entry it writes and which field of the message carries the payload.
// Every entry here follows the exact same shape (SITE_CACHES[site].set(tabId,
// msg[field]); persistSiteCache(tabId, site, msg[field])) — the single
// generic case below in handle() replaces what used to be 9 near-identical
// copy-pasted case blocks. Adding a new site's push message only needs a
// new SITE_CACHES entry (above) plus one line here.
const SITE_MESSAGE_MAP = {
  YOUTUBE_DATA:       { site: 'youtube',    field: 'video' },
  JUEJIN_ARTICLE:     { site: 'juejin',     field: 'article' },
  ZHIHU_CONTENT:      { site: 'zhihu',      field: 'content' },
  DEDAO_ARTICLE:      { site: 'dedao',      field: 'article' },
  GEEKTIME_ARTICLE:   { site: 'geektime',   field: 'article' },
  BILIBILI_VIDEO:     { site: 'bilibili',   field: 'video' },
  XUEQIU_DATA:        { site: 'xueqiu',     field: 'data' },
  TWITTER_TWEET:      { site: 'twitter',    field: 'tweet' },
  XIAOYUZHOU_EPISODE: { site: 'xiaoyuzhou', field: 'episode' },
};


// Site caches above are module-level Maps that are wiped on every SW restart
// (~30s idle). Persist them to chrome.storage.session so they survive SW
// sleep/wake cycles within a browser session.
const SC_PREFIX = 'sc_';
// The service worker shares one lazy restore. Pushes and tab closures that
// arrive during its awaits take precedence over the stored snapshot.
let changedDuringRestore = null;

export function persistSiteCache(tabId, source, data) {
  changedDuringRestore?.add(tabId);
  chrome.storage.session.set({ [`${SC_PREFIX}${tabId}`]: { source, data } }).catch(() => {});
}

export function clearSessionSiteCache(tabId) {
  changedDuringRestore?.add(tabId);
  chrome.storage.session.remove(`${SC_PREFIX}${tabId}`).catch(() => {});
}

export async function restoreSiteCachesFromSession() {
  const changed = new Set();
  changedDuringRestore = changed;
  try {
    const area = chrome.storage.session;
    // Older Chromium builds lack getKeys. Keep the legacy read there.
    const snapshot = area.getKeys ? null : await area.get(null);
    const names = snapshot ? Object.keys(snapshot) : await area.getKeys();
    const keys = names.filter(k => k.startsWith(SC_PREFIX));
    if (!keys.length) return;
    const all = snapshot || await area.get(keys);
    // Liveness validation (2026-09-30 批C): an SW cold start can happen long
    // after tabs closed — restoring dead tabs' caches both leaks their
    // session-storage keys forever and re-populates SITE_CACHES entries that
    // tabs.onRemoved already purged (the purge could run BEFORE this async
    // restore resolved, resurrecting the closed tab's cache — the race that
    // made the unconditional onRemoved listener look necessary). Dead keys
    // are dropped from session storage here instead, so the onRemoved
    // listener only has to exist while tab-scoped state is actually alive.
    let liveIds = null;
    try {
      const tabs = await chrome.tabs.query({});
      liveIds = new Set(tabs.map((t) => t.id));
    } catch (_) { /* no tabs API (bare test envs) — restore unfiltered */ }
    const dead = [];
    for (const key of keys) {
      const val = all[key];
      const tabId = Number(key.slice(SC_PREFIX.length));
      if (changed.has(tabId)) continue;
      if (!Number.isInteger(tabId) || key !== SC_PREFIX + tabId ||
          !Object.hasOwn(SITE_CACHES, val?.source) || !val?.data) {
        dead.push(key);
        continue;
      }
      if (liveIds && !liveIds.has(tabId)) { dead.push(key); continue; }
      SITE_CACHES[val.source].set(tabId, val.data);
    }
    if (dead.length) chrome.storage.session.remove(dead).catch(() => {});
  } catch (e) {
    console.warn('[site-cache] restore failed:', e && e.message);
  } finally {
    changedDuringRestore = null;
  }
}

/**
 * Read-only view of the three per-site tables, for the registry-consistency test.
 *
 * They must name the same nine sites: a site that joins SITE_CACHES but not
 * SITE_HOSTS stops being selected by URL (getSiteCache falls back to "first
 * registry hit wins", which is the 2026-10-17 stale-shadow bug), and one missing
 * from SITE_MESSAGE_MAP never caches at all. Nothing in production reads this; it
 * exists so a new site cannot be half-registered without a red test.
 */
export function siteRegistrySummary() {
  return {
    cacheKeys: Object.keys(SITE_CACHES),
    messageKeys: Object.keys(SITE_MESSAGE_MAP),
    messageSites: Object.values(SITE_MESSAGE_MAP).map((entry) => entry.site),
    messageFields: Object.fromEntries(Object.entries(SITE_MESSAGE_MAP).map(([type, entry]) => [type, entry.field])),
    hostKeys: Object.keys(SITE_HOSTS),
  };
}

/** Total in-memory site-cache entries — the tab-purge listener's gate reads
 * this to know whether any SITE_CACHES state exists worth purging. */
export function siteCacheCount() {
  let n = 0;
  for (const cache of Object.values(SITE_CACHES)) n += cache.size;
  return n;
}

// Host → cache source, mirrored from lib/site-synthesizers.js's SOURCE_HOSTS.
// Kept here too so cache SELECTION can be host-aware without importing the
// synthesizer (which pulls in the whole extraction stack).
const SITE_HOSTS = {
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

function sourceForUrl(url) {
  if (!url) return null;
  let host = '';
  try { host = new URL(url).hostname.replace(/^www\./, ''); } catch (_) { return null; }
  for (const [source, hosts] of Object.entries(SITE_HOSTS)) {
    if (hosts.some((h) => host === h || host.endsWith('.' + h))) return source;
  }
  return null;
}

/**
 * Return cached site data for a tab, regardless of which site it came from.
 *
 * HOST-AWARE selection (2026-10-17): the entry is keyed by tabId alone and
 * every site's push lands in the same tab, so "first registry hit wins" made
 * a stale YouTube entry shadow the live Zhihu one after an in-tab navigation
 * (the synthesizer's host guard then rejected it and the attach silently fell
 * back to an active fetch). When `url` is supplied, the source matching that
 * host wins and mismatched entries for THIS tab are dropped as stale.
 */
export function getSiteCache(tabId, url = '') {
  const want = sourceForUrl(url);
  if (want && SITE_CACHES[want]?.has(tabId)) {
    return { source: want, data: SITE_CACHES[want].get(tabId) };
  }
  for (const [source, cache] of Object.entries(SITE_CACHES)) {
    if (!cache.has(tabId)) continue;
    // With a known current host, a cache from a different site is stale.
    if (want && source !== want) { cache.delete(tabId); continue; }
    return { source, data: cache.get(tabId) };
  }
  return null;
}

/** 站点推送消息落缓存（9 个 SITE_MESSAGE_MAP case 的唯一实现）。 */
export function recordSiteMessage(msg, tabId) {
  if (tabId == null) return;
  const entry = SITE_MESSAGE_MAP[msg.type];
  if (!entry) return;
  const data = msg[entry.field];
  SITE_CACHES[entry.site].set(tabId, data);
  persistSiteCache(tabId, entry.site, data);
}

/** tab 关闭时清掉该 tab 的全部站点缓存（内存表 + session 持久化）。 */
export function purgeTab(tabId) {
  for (const cache of Object.values(SITE_CACHES)) cache.delete(tabId);
  clearSessionSiteCache(tabId);
}
