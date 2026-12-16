// test/storage.test.mjs
// lib/storage.js had zero dedicated test coverage despite being the
// module nearly every feature (chat history, sessions, providers, mask
// rules, conversation IDs) depends on. This mocks chrome.storage.local
// and chrome.storage.session as simple in-memory stores and exercises
// storage.js's exported functions directly.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PAGE_CONTEXT_PREFIX } from '../lib/constants.js';
import { BRIDGE_CARD_LABEL } from '../lib/provider-display.js';
import { makeStorageArea } from './helpers/chrome-mock.mjs';

const localArea = makeStorageArea();
const sessionArea = makeStorageArea();

Object.defineProperty(globalThis, 'chrome', {
  value: { storage: { local: localArea, session: sessionArea } },
  writable: true,
  configurable: true,
});

const storage = await import('../lib/storage.js');

// Each test resets both storage areas so tests don't leak state into each other.
function reset() {
  localArea._reset();
  sessionArea._reset();
}

// --------------- getAll() ----------------------------------------------------

test('getAll() returns full defaults when storage is empty', async () => {
  reset();
  const all = await storage.getAll();
  assert.equal(all.activeProvider, 'hermes');
  assert.deepEqual(all.history, []);
  assert.equal(all.contextMode, 'auto');
  assert.ok(all.providers.hermes, 'default hermes provider must be present');
  assert.equal(all.providers.hermes.alias, 'Hermes Agent', 'the built-in agent provider is named Hermes Agent');
  assert.equal(all.providers.compatible, undefined, 'no OpenAI-compatible preset — LLM providers are user-added');
  assert.equal(all.providers.anthropic, undefined, 'no Anthropic preset — LLM providers are user-added');
  assert.equal(all.providers['llm-1'], undefined, 'no default LLM card — the LLM group starts empty and is filled via Add Provider');
});

test('getAll() migrates the legacy "Agent Bridge" default alias to the shared label', async () => {
  reset();
  localArea.set({ providers: { bridge: { alias: 'Agent Bridge' } } });
  const all = await storage.getAll();
  assert.equal(all.providers.bridge.alias, BRIDGE_CARD_LABEL,
    '旧默认名读时归一——老用户不必重配就看到当前卖点标签');
  assert.equal(all.providers.bridge.isBridge, true, '其余默认字段不受影响');
});

test('getAll() migrates the previous-generation bridge label (pre-pi) to the shared label', async () => {
  reset();
  localArea.set({ providers: { bridge: { alias: 'Agent Bridge (Codex / Claude Code …)' } } });
  const all = await storage.getAll();
  assert.equal(all.providers.bridge.alias, BRIDGE_CARD_LABEL,
    '2026-09-09 那一代默认名同样读时归一，pi 上新后老用户同步看到新标签');
});

test('getAll() never overwrites a user-set bridge alias', async () => {
  reset();
  localArea.set({ providers: { bridge: { alias: 'My Local Bridge' } } });
  const all = await storage.getAll();
  assert.equal(all.providers.bridge.alias, 'My Local Bridge');
});

test('getAll() normalizes an ASR config saved for an uninstalled provider back to the default provider (qwen) defaults', async () => {
  // 'qwen' 已于 2026-10-06 回归注册表——已卸载样本改用 qianwenai（2026-08-31 移除）。
  reset();
  localArea.set({ asr: {
    enabled: true, provider: 'qianwenai', apiKey: 'sk-qianwenai-old',
    baseUrl: 'https://maas.qianwenaiapi.com/compatible-mode/v1',
    model: 'qwen-audio-3.0-asr-flash-filetrans', videoModel: 'qwen3.8-flash',
    language: 'zh', timeoutMs: 150000, subtitleSource: 'asr',
  } });
  const all = await storage.getAll();
  assert.equal(all.asr.provider, 'qwen', '已卸载供应商回落当前默认（百炼）');
  assert.equal(all.asr.baseUrl, 'https://dashscope.aliyuncs.com/compatible-mode/v1', '连接字段归一到默认供应商端点');
  assert.equal(all.asr.model, 'qwen-audio-3.1-asr-flash-filetrans');
  assert.equal(all.asr.videoModel, 'qwen3.8-omni-flash');
  assert.equal(all.asr.apiKey, '', '别家 key 不保留');
  assert.equal(all.asr.enabled, true, '开关与偏好保留');
  assert.equal(all.asr.language, 'zh');
  assert.equal(all.asr.subtitleSource, 'asr');

  reset();
  localArea.set({ asr: { enabled: true, provider: 'ark', apiKey: 'ark-key', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seed-2-1-lite-260915', videoModel: '', language: 'zh', timeoutMs: 150000, subtitleSource: 'original' } });
  const untouched = await storage.getAll();
  assert.equal(untouched.asr.apiKey, 'ark-key', '合法配置原样透传');
});

test('getAll() delivers every options-page chat preference (GET_ALL_KEYS lockstep)', async () => {
  // 回归：approvalChime 曾是 options 写、cfg 读、却不在 GET_ALL_KEYS 的断线键
  // ——用户关掉提示音后重开设置页，getAll 送不到 false，界面恒谎报「开」。
  reset();
  const prefs = { fontSize: 15, fontFamily: 'serif', sendShortcut: 'ctrl-enter', thoughtAutoCollapse: false, approvalChime: false };
  await localArea.set(prefs);
  const all = await storage.getAll();
  for (const [k, v] of Object.entries(prefs)) {
    assert.equal(all[k], v, `getAll() must deliver the stored ${k}`);
  }
  // Lockstep：options.js 每个 saveChatPref({ key: … }) 单键写入都必须被
  // getAll 送达——未来新增开关自动进这张契约网，不再靠人肉记得改键表。
  const ojs = await readFile(new URL('../options.js', import.meta.url), 'utf8');
  const keys = [...ojs.matchAll(/saveChatPref\(\{ (\w+):/g)].map((m) => m[1]);
  assert.ok(keys.length >= 5, `expected the five known chat prefs in options.js, found ${keys.length}`);
  for (const k of keys) {
    reset();
    await localArea.set({ [k]: 'lockstep-probe' });
    assert.equal((await storage.getAll())[k], 'lockstep-probe', `saveChatPref key "${k}" must ride getAll()`);
  }
});

test('mutatePingStates 串行化并发读改写（两个 mutator 的效果都在）', async () => {
  reset();
  await localArea.set({ pingStates: { base: 'reachable' } });
  await Promise.all([
    storage.mutatePingStates((s) => { s.a = 'reachable'; return s; }),
    storage.mutatePingStates((s) => { delete s.base; s.b = 'unreachable'; return s; }),
  ]);
  assert.deepEqual(await storage.get('pingStates'), { a: 'reachable', b: 'unreachable' },
    '链锁下后写者基于先写者的结果，不得用过期快照整表覆盖');
  // mutator 返回 null = 不写；错误向上抛且链不断。
  const unchanged = await storage.mutatePingStates(() => null);
  assert.deepEqual(unchanged, { a: 'reachable', b: 'unreachable' });
  await assert.rejects(storage.mutatePingStates(() => { throw new Error('boom'); }), /boom/);
  const after = await storage.mutatePingStates((s) => { s.c = 'reachable'; return s; });
  assert.equal(after.c, 'reachable', '前一个 mutator 抛错不得卡死链');
});

test('getAll() does not resurrect a deleted LLM provider (empty LLM group stays empty)', async () => {
  reset();
  // Simulate a user who deleted every LLM card: storage holds only hermes.
  await localArea.set({ providers: { hermes: { baseUrl: 'http://h' } } });
  const all = await storage.getAll();
  const llmNames = Object.entries(all.providers).filter(([, p]) => (p.type || 'llm') === 'llm').map(([k]) => k);
  assert.deepEqual(llmNames, [], 'deleted LLM providers must stay deleted across reloads');
});

test('getAll() deep-merges a stored provider with defaults (new fields survive old saved configs)', async () => {
  reset();
  // Simulate a provider saved before `temperature`/`maxTokens` existed.
  await localArea.set({ providers: { hermes: { baseUrl: 'http://custom:1234', apiKey: 'sk-x' } } });
  const all = await storage.getAll();
  assert.equal(all.providers.hermes.baseUrl, 'http://custom:1234', 'stored override must win');
  assert.equal(all.providers.hermes.apiKey, 'sk-x');
  assert.equal(all.providers.hermes.type, 'agent', 'default field missing from stored object must survive the merge');
  assert.equal(all.providers.hermes.maxTokens, 0, 'default maxTokens must survive since stored config predates it');
});

test('getAll() preserves a user-added provider not present in DEFAULTS', async () => {
  reset();
  await localArea.set({ providers: { myLocalLlm: { type: 'llm', baseUrl: 'http://localhost:11434' } } });
  const all = await storage.getAll();
  assert.ok(all.providers.myLocalLlm, 'custom provider must not be dropped by the merge');
  assert.equal(all.providers.myLocalLlm.baseUrl, 'http://localhost:11434');
  // Built-in defaults must still be present alongside the custom one.
  assert.ok(all.providers.hermes);
});

// --------------- history: get / set / append / trim --------------------------

test('setHistory trims to the most recent MAX_HISTORY (60) entries', async () => {
  reset();
  const messages = Array.from({ length: 70 }, (_, i) => ({ role: 'user', content: `msg${i}` }));
  await storage.setHistory(messages);
  const history = await storage.getHistory();
  assert.equal(history.length, 60);
  assert.equal(history[0].content, 'msg10', 'the oldest 10 of 70 must be dropped');
  assert.equal(history[59].content, 'msg69');
});

test('setHistory trims oldest-first once the char budget is exceeded', async () => {
  reset();
  const big = 'x'.repeat(150_000);
  const messages = [
    { role: 'user', content: big },
    { role: 'assistant', content: big },
    { role: 'user', content: big }, // total 450_000 > 300_000 budget
  ];
  await storage.setHistory(messages);
  const history = await storage.getHistory();
  assert.equal(history.length, 2, 'oldest message must be dropped to fit under MAX_TOTAL_CHARS');
  assert.equal(history[0].content, big);
  assert.equal(history[1].content, big);
});

test('setHistory never drops below 1 entry even if a single message exceeds the char budget', async () => {
  reset();
  const huge = 'x'.repeat(400_000);
  await storage.setHistory([{ role: 'user', content: huge }]);
  const history = await storage.getHistory();
  assert.equal(history.length, 1, 'a lone oversized message must be kept, not dropped to zero');
});

test('setHistory only counts text parts of multimodal content, not image data', async () => {
  reset();
  const messages = [{
    role: 'user',
    content: [
      { type: 'text', text: 'hi' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(200_000) } }
    ]
  }];
  await storage.setHistory(messages);
  const history = await storage.getHistory();
  assert.equal(history.length, 1, 'image payload must not count toward the char budget and cause eviction');
});

test('appendToHistory pushes onto existing history (sequential calls)', async () => {
  reset();
  await storage.appendToHistory({ role: 'user', content: 'first' });
  await storage.appendToHistory({ role: 'assistant', content: 'second' });
  const history = await storage.getHistory();
  assert.equal(history.length, 2);
  assert.equal(history[0].content, 'first');
  assert.equal(history[1].content, 'second');
});

test('clearHistory empties the history array', async () => {
  reset();
  await storage.appendToHistory({ role: 'user', content: 'x' });
  await storage.clearHistory();
  assert.deepEqual(await storage.getHistory(), []);
});

test('getHistory returns [] when the stored value is missing or malformed', async () => {
  reset();
  assert.deepEqual(await storage.getHistory(), []);
  await localArea.set({ history: 'not-an-array' });
  assert.deepEqual(await storage.getHistory(), [], 'a corrupted non-array history value must fail safe to []');
});

test('removeHistoryEntryByIndex removes exactly one entry and rejects out-of-range indices', async () => {
  reset();
  await storage.setHistory([{ role: 'user', content: 'a' }, { role: 'user', content: 'b' }, { role: 'user', content: 'c' }]);
  const ok = await storage.removeHistoryEntryByIndex(1);
  assert.equal(ok, true);
  assert.deepEqual((await storage.getHistory()).map(m => m.content), ['a', 'c']);

  assert.equal(await storage.removeHistoryEntryByIndex(-1), false);
  assert.equal(await storage.removeHistoryEntryByIndex(99), false);
});

test('truncateHistoryFromIndex drops everything from index onward (inclusive)', async () => {
  reset();
  await storage.setHistory([{ role: 'user', content: 'a' }, { role: 'user', content: 'b' }, { role: 'user', content: 'c' }]);
  const ok = await storage.truncateHistoryFromIndex(1);
  assert.equal(ok, true);
  assert.deepEqual((await storage.getHistory()).map(m => m.content), ['a']);
  assert.equal(await storage.truncateHistoryFromIndex(-1), false);
});

test('removeLastPageContext removes the most recent page-context message and returns its index', async () => {
  reset();
  await storage.setHistory([
    { role: 'user', content: `${PAGE_CONTEXT_PREFIX}\nold page` },
    { role: 'assistant', content: 'reply' },
    { role: 'user', content: `${PAGE_CONTEXT_PREFIX}\nnew page` },
  ]);
  const removedIdx = await storage.removeLastPageContext();
  assert.equal(removedIdx, 2, 'must remove the LAST matching page-context message, not the first');
  const history = await storage.getHistory();
  assert.equal(history.length, 2);
  assert.ok(!history.some(m => m.content.includes('new page')));
  assert.ok(history.some(m => m.content.includes('old page')), 'earlier page-context message must be left alone');
});

test('removeLastPageContext returns -1 when there is no page-context message', async () => {
  reset();
  await storage.setHistory([{ role: 'user', content: 'just a normal message' }]);
  assert.equal(await storage.removeLastPageContext(), -1);
});

test('removeHistoryEntryByAttachId removes the entry carrying that id — not the last one', async () => {
  reset();
  await storage.setHistory([
    { role: 'user', attachId: 'id-A', content: `${PAGE_CONTEXT_PREFIX}\npage A` },
    { role: 'user', attachId: 'id-B', content: `${PAGE_CONTEXT_PREFIX}\npage B` },
  ]);
  // The whole point of the id-based removal: undoing the OLDER attach (A)
  // must remove A even though a newer page-context (B) exists — the legacy
  // removeLastPageContext path removed B instead (2026-09-03 bug).
  const removedIdx = await storage.removeHistoryEntryByAttachId('id-A');
  assert.equal(removedIdx, 0);
  const history = await storage.getHistory();
  assert.equal(history.length, 1);
  assert.equal(history[0].attachId, 'id-B', 'the newer attachment must survive');
  assert.ok(history[0].content.includes('page B'));
});

test('removeHistoryEntryByAttachId returns -1 for unknown/missing id and leaves history untouched', async () => {
  reset();
  await storage.setHistory([{ role: 'user', attachId: 'id-A', content: `${PAGE_CONTEXT_PREFIX}\npage A` }]);
  assert.equal(await storage.removeHistoryEntryByAttachId('nope'), -1);
  assert.equal(await storage.removeHistoryEntryByAttachId(undefined), -1);
  assert.equal((await storage.getHistory()).length, 1, 'history must be unchanged on miss');
});

// --------------- Hermes session identity (chrome.storage.session) -----------

test('getOrCreateHermesSessionId creates once and returns the same id on subsequent calls', async () => {
  reset();
  const id1 = await storage.getOrCreateHermesSessionId('hermes');
  const id2 = await storage.getOrCreateHermesSessionId('hermes');
  assert.equal(id1, id2, 'session id must persist across calls (survives SW restart via storage.session)');
  const idOther = await storage.getOrCreateHermesSessionId('compatible');
  assert.notEqual(id1, idOther, 'different providers must get independent session ids');
});

test('resetHermesSessionId always issues a fresh id, replacing the stored one', async () => {
  reset();
  const before = await storage.getOrCreateHermesSessionId('hermes');
  const after = await storage.resetHermesSessionId('hermes');
  assert.notEqual(before, after);
  const fetchedAfterReset = await storage.getOrCreateHermesSessionId('hermes');
  assert.equal(fetchedAfterReset, after, 'the reset id must be the one persisted going forward');
});

// --------------- saved sessions -----------------------------------------------

test('saveCurrentSession returns null when there is no history to save', async () => {
  reset();
  assert.equal(await storage.saveCurrentSession('name'), null);
});

test('saveCurrentSession auto-names from the first non-page-context user message', async () => {
  reset();
  await storage.setHistory([
    { role: 'user', content: `${PAGE_CONTEXT_PREFIX}\nsome page dump` },
    { role: 'user', content: 'What is the capital of France?' },
  ]);
  const session = await storage.saveCurrentSession();
  assert.ok(session);
  assert.equal(session.name, 'What is the capital of France?');
  assert.equal(session.history.length, 2, 'saved session must snapshot the full history, including page context');
});

test('saveCurrentSession truncates an explicit name to 80 chars', async () => {
  reset();
  await storage.setHistory([{ role: 'user', content: 'x' }]);
  const longName = 'y'.repeat(200);
  const session = await storage.saveCurrentSession(longName);
  assert.equal(session.name.length, 80);
});

test('getSavedSessions returns metadata only (no history payload), newest first', async () => {
  reset();
  await storage.setHistory([{ role: 'user', content: 'first conversation' }]);
  const s1 = await storage.saveCurrentSession('First');
  await storage.setHistory([{ role: 'user', content: 'second conversation' }]);
  const s2 = await storage.saveCurrentSession('Second');

  const list = await storage.getSavedSessions();
  assert.equal(list.length, 2);
  assert.equal(list[0].id, s2.id, 'newest session must come first');
  assert.equal(list[1].id, s1.id);
  assert.ok(!('history' in list[0]), 'list entries must not include the full history payload');
});

test('pinSession toggles a session and pinned sessions float above unpinned ones', async () => {
  reset();
  await storage.setHistory([{ role: 'user', content: 'one' }]);
  const s1 = await storage.saveCurrentSession('One');
  await storage.setHistory([{ role: 'user', content: 'two' }]);
  const s2 = await storage.saveCurrentSession('Two');

  // Pin the OLDER session; it must surface above the newer one.
  await storage.pinSession(s1.id, true);
  let list = await storage.getSavedSessions();
  assert.deepEqual(list.map(s => s.id), [s1.id, s2.id]);
  assert.equal(list[0].pinned, true);
  assert.equal(list[1].pinned, false);

  // Unpinning restores plain recency order.
  await storage.pinSession(s1.id, false);
  list = await storage.getSavedSessions();
  assert.deepEqual(list.map(s => s.id), [s2.id, s1.id]);
});

test('getSavedSessions(q) matches names AND message content, flagging content-only hits', async () => {
  reset();
  await storage.setHistory([
    { role: 'user', content: 'how do I parse JSON safely?' },
    { role: 'assistant', content: 'Use JSON.parse inside try/catch.' },
  ]);
  const sA = await storage.saveCurrentSession('json parsing');
  await storage.setHistory([{ role: 'user', content: 'hello there' }]);
  const sB = await storage.saveCurrentSession('greeting');

  // Name hit on its own.
  let hits = await storage.getSavedSessions('greeting');
  assert.deepEqual(hits.map(s => s.id), [sB.id]);
  assert.equal(hits[0].contentMatch, false);

  // Content-only hit: matched text lives in a message, not the title.
  hits = await storage.getSavedSessions('JSON.parse');
  assert.deepEqual(hits.map(s => s.id), [sA.id]);
  assert.equal(hits[0].contentMatch, true);

  // No match at all → empty result. Query is case-insensitive.
  assert.deepEqual(await storage.getSavedSessions('quantum blockchain'), []);
  assert.equal((await storage.getSavedSessions('GREETING')).length, 1);
});

test('loadSession restores a saved session into the live history and returns its length', async () => {
  reset();
  await storage.setHistory([{ role: 'user', content: 'a' }, { role: 'user', content: 'b' }]);
  const session = await storage.saveCurrentSession('saved');
  await storage.clearHistory();
  assert.deepEqual(await storage.getHistory(), []);

  const len = await storage.loadSession(session.id);
  assert.equal(len, 2);
  assert.deepEqual((await storage.getHistory()).map(m => m.content), ['a', 'b']);
});

test('switching saved conversations restores their own agent threads, including each bridge endpoint', async () => {
  reset();
  await storage.setHistory([{ role: 'user', content: 'conversation A' }]);
  const hermesA = await storage.getOrCreateHermesSessionId('hermes');
  await storage.setOpencodeSessionId('opencode', 'opencode-A');
  await storage.setSquillaSessionKey('squilla', 'squilla-A');
  await storage.setBridgeSessionId('bridge', 'codex-A', 'http://localhost:3948');
  await storage.setBridgeSessionId('bridge', 'claude-A', 'http://localhost:3949');
  const a = await storage.saveCurrentSession('A');
  await storage.clearHistory();
  await storage.clearAllAgentSessions({ hermes: { isHermes: true }, opencode: { isOpencode: true }, squilla: { isSquilla: true }, bridge: { isBridge: true } });
  await storage.setHistory([{ role: 'user', content: 'conversation B' }]);
  const hermesB = await storage.getOrCreateHermesSessionId('hermes');
  await storage.setOpencodeSessionId('opencode', 'opencode-B');
  await storage.setSquillaSessionKey('squilla', 'squilla-B');
  await storage.setBridgeSessionId('bridge', 'codex-B', 'http://localhost:3948');
  const b = await storage.saveCurrentSession('B');
  assert.notEqual(hermesA, hermesB);

  await storage.loadSession(a.id);
  assert.equal(await storage.getOrCreateHermesSessionId('hermes'), hermesA);
  assert.equal(await storage.getOpencodeSessionId('opencode'), 'opencode-A');
  assert.equal(await storage.getSquillaSessionKey('squilla'), 'squilla-A');
  assert.deepEqual(await storage.getAgentSessionInfo('bridge', { isBridge: true, activeModel: 'http://localhost:3948' }), { id: 'codex-A' });
  assert.equal(await storage.getBridgeSessionId('bridge', 'http://localhost:3949'), 'claude-A');

  await storage.loadSession(b.id);
  assert.equal(await storage.getOrCreateHermesSessionId('hermes'), hermesB);
  assert.equal(await storage.getBridgeSessionId('bridge', 'http://localhost:3948'), 'codex-B');
  assert.equal(await storage.getBridgeSessionId('bridge', 'http://localhost:3949'), null, 'B must not inherit A\'s Claude thread');
});

test('loading a legacy snapshot cannot reuse the agent thread of the conversation being left', async () => {
  reset();
  await localArea.set({ savedSessions: [{ id: 'legacy', name: 'Legacy', createdAt: 1, history: [{ role: 'user', content: 'old' }] }] });
  await storage.setBridgeSessionId('bridge', 'unrelated-current-thread', 'http://localhost:3948');
  await sessionArea.set({ unrelatedPreference: 'keep' });
  await storage.loadSession('legacy');
  assert.equal(await storage.getBridgeSessionId('bridge', 'http://localhost:3948'), null);
  assert.equal(sessionArea._dump().unrelatedPreference, 'keep');
});

test('a late bridge session ID belongs to its archived conversation, not the newly loaded conversation', async () => {
  reset();
  await storage.setHistory([{ role: 'user', content: 'A still starting' }]);
  const contextA = await storage.getAgentSessionContextId();
  const a = await storage.saveCurrentSession('A');
  await storage.clearHistory();
  await storage.setHistory([{ role: 'user', content: 'B' }]);
  await storage.setBridgeSessionId('bridge', 'thread-B', 'http://localhost:3948');
  const b = await storage.saveCurrentSession('B');
  await storage.setBridgeSessionId('bridge', 'late-thread-A', 'http://localhost:3948', contextA);
  assert.equal(await storage.getBridgeSessionId('bridge', 'http://localhost:3948'), 'thread-B');
  await storage.loadSession(a.id);
  assert.equal(await storage.getBridgeSessionId('bridge', 'http://localhost:3948'), 'late-thread-A');
  await storage.loadSession(b.id);
  assert.equal(await storage.getBridgeSessionId('bridge', 'http://localhost:3948'), 'thread-B');
});

test('loadSession returns -1 for an unknown session id and does not touch history (B5)', async () => {
  // -1 ≠ 0（0 是合法的空会话长度）——handleSession 的 ok: len >= 0 靠这个区分。
  reset();
  await storage.setHistory([{ role: 'user', content: 'untouched' }]);
  const len = await storage.loadSession('does-not-exist');
  assert.equal(len, -1);
  assert.deepEqual((await storage.getHistory()).map(m => m.content), ['untouched']);
});

// --------------- 会话归属（activeSessionId）-----------------------------------

test('loadSession 返回时归属指针已指向新会话（与 history 同批落锁）', async () => {
  // 回归：指针曾由面板在 LOAD_SESSION 响应之后补写——窗口内 history 已是 B
  // 的、指针还指着 A，SAVE_SESSION(A) 会把 B 的 history 灌进 A 的快照。
  reset();
  await storage.setHistory([{ role: 'user', content: 'A' }]);
  const a = await storage.saveCurrentSession('A');
  await storage.clearHistory();
  await storage.setHistory([{ role: 'user', content: 'B' }]);
  const b = await storage.saveCurrentSession('B');
  await storage.setActiveSessionId(a.id);
  const len = await storage.loadSession(b.id);
  assert.equal(len, 1);
  assert.equal(await storage.getActiveSessionId(), b.id, 'loadSession 落锁即落指针，不等面板补写');
});

test('loadSession 未命中（-1）不动归属指针', async () => {
  reset();
  await storage.setHistory([{ role: 'user', content: 'x' }]);
  await storage.setActiveSessionId('s-current');
  assert.equal(await storage.loadSession('does-not-exist'), -1);
  assert.equal(await storage.getActiveSessionId(), 's-current');
});

test('saveCurrentSession 归档即落归属指针（后续写回原地，不 fork）', async () => {
  reset();
  await storage.setHistory([{ role: 'user', content: 'x' }]);
  const s = await storage.saveCurrentSession('archived');
  assert.equal(await storage.getActiveSessionId(), s.id,
    '归档后活对话即归属该会话——SAVE_SESSION 的原地写回校验以此为准');
});

test('updateSessionHistory 拒写非当前归属的 id（在途 SAVE_SESSION 不得跨会话覆盖）', async () => {
  // click2 读到 A 后 click1 的 LOAD_SESSION(B) 才落锁：click2 的
  // SAVE_SESSION(A) 携带过时 id——锁内校验归属，不匹配返回 null（handler
  // 回落 saveCurrentSession），绝不把 B 的 history/agent 身份灌进 A。
  reset();
  await storage.setHistory([{ role: 'user', content: 'A saved' }]);
  const a = await storage.saveCurrentSession('A');
  await storage.clearHistory();
  await storage.setHistory([{ role: 'user', content: 'B live' }]);
  const b = await storage.saveCurrentSession('B');
  await storage.loadSession(b.id); // 指针与 history 都已是 B
  assert.equal(await storage.updateSessionHistory(a.id), null, '过时 id 必须被拒');
  const fullA = await storage.getSessionFull(a.id);
  assert.deepEqual(fullA.history.map(m => m.content), ['A saved'], 'A 的快照原样不动');
  // 当前归属的 id 正常原地写回。
  await storage.setHistory([{ role: 'user', content: 'B live' }, { role: 'assistant', content: 'B2' }]);
  const updated = await storage.updateSessionHistory(b.id);
  assert.ok(updated, '当前归属 id 正常写回');
  assert.deepEqual((await storage.getSessionFull(b.id)).history.map(m => m.content), ['B live', 'B2']);
});

test('activeSessionId defaults to empty and round-trips through set/get', async () => {
  reset();
  assert.equal(await storage.getActiveSessionId(), '');
  await storage.setActiveSessionId('s1');
  assert.equal(await storage.getActiveSessionId(), 's1');
  await storage.setActiveSessionId('');
  assert.equal(await storage.getActiveSessionId(), '');
});

test('updateSessionHistory writes the live history back in place (no new entry, metadata untouched)', async () => {
  reset();
  await storage.setHistory([{ role: 'user', content: 'v1' }]);
  const session = await storage.saveCurrentSession('My session');
  await storage.pinSession(session.id, true);

  // Conversation continues after being loaded, then gets written back.
  await storage.setHistory([{ role: 'user', content: 'v1' }, { role: 'assistant', content: 'v2' }]);
  const updated = await storage.updateSessionHistory(session.id);
  assert.ok(updated, 'must return the updated session');
  assert.equal(updated.id, session.id);

  const list = await storage.getSavedSessions();
  assert.equal(list.length, 1, 'write-back must NOT fork a new entry');
  assert.equal(list[0].pinned, true, 'pin flag survives the write-back');
  const full = await storage.getSessionFull(session.id);
  assert.equal(full.name, 'My session', 'name survives the write-back');
  assert.equal(full.createdAt, session.createdAt, 'createdAt survives the write-back');
  assert.deepEqual(full.history.map(m => m.content), ['v1', 'v2'], 'history snapshot is the latest live one');
});

test('updateSessionHistory returns null for an unknown id or empty live history (caller falls back to create)', async () => {
  reset();
  await storage.setHistory([{ role: 'user', content: 'x' }]);
  assert.equal(await storage.updateSessionHistory('does-not-exist'), null);
  assert.equal(await storage.updateSessionHistory(''), null);

  // Session exists but live history is empty: write-back must be refused,
  // the stored snapshot stays intact.
  await storage.setHistory([{ role: 'user', content: 'snapshot' }]);
  const session = await storage.saveCurrentSession('has snapshot');
  await storage.setHistory([]);
  assert.equal(await storage.updateSessionHistory(session.id), null);
  const full = await storage.getSessionFull(session.id);
  assert.deepEqual(full.history.map(m => m.content), ['snapshot']);
});

test('emptying history clears the session-identity pointer (all setHistory paths)', async () => {
  reset();
  await storage.setHistory([{ role: 'user', content: 'x' }]);
  await storage.setActiveSessionId('s1');
  // Multiselect delete-all / undo-attach / truncate-to-0 all funnel into setHistory([]).
  await storage.setHistory([]);
  assert.equal(await storage.getActiveSessionId(), '', 'setHistory([]) must drop the pointer');

  await storage.setHistory([{ role: 'user', content: 'y' }]);
  await storage.setActiveSessionId('s2');
  await storage.clearHistory();
  assert.equal(await storage.getActiveSessionId(), '', 'clearHistory must drop the pointer');

  // A non-empty setHistory must NOT touch the pointer.
  await storage.setActiveSessionId('s3');
  await storage.setHistory([{ role: 'user', content: 'z' }]);
  assert.equal(await storage.getActiveSessionId(), 's3');
});

test('deleteSession removes only the targeted session', async () => {
  reset();
  await storage.setHistory([{ role: 'user', content: 'one' }]);
  const s1 = await storage.saveCurrentSession('One');
  await storage.setHistory([{ role: 'user', content: 'two' }]);
  const s2 = await storage.saveCurrentSession('Two');

  await storage.deleteSession(s1.id);
  const list = await storage.getSavedSessions();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, s2.id);
});

test('renameSession updates the name and truncates to 80 chars', async () => {
  reset();
  await storage.setHistory([{ role: 'user', content: 'x' }]);
  const session = await storage.saveCurrentSession('Old name');
  await storage.renameSession(session.id, 'New name');
  const full = await storage.getSessionFull(session.id);
  assert.equal(full.name, 'New name');

  await storage.renameSession(session.id, 'z'.repeat(200));
  const full2 = await storage.getSessionFull(session.id);
  assert.equal(full2.name.length, 80);
});

test('clearAllSessions empties the saved-sessions list', async () => {
  reset();
  await storage.setHistory([{ role: 'user', content: 'x' }]);
  await storage.saveCurrentSession('One');
  await storage.clearAllSessions();
  assert.deepEqual(await storage.getSavedSessions(), []);
});

test('cap eviction skips pinned sessions: oldest unpinned are evicted first', async () => {
  reset();
  for (let i = 0; i < 49; i++) {
    await storage.setHistory([{ role: 'user', content: `conversation ${i}` }]);
    await storage.saveCurrentSession(`Session ${i}`);
  }
  // Pin the OLDEST session, then push two more through the cap.
  await storage.pinSession((await storage.getSavedSessions()).find(s => s.name === 'Session 0').id, true);
  for (let i = 49; i < 51; i++) {
    await storage.setHistory([{ role: 'user', content: `conversation ${i}` }]);
    await storage.saveCurrentSession(`Session ${i}`);
  }
  const list = await storage.getSavedSessions();
  assert.equal(list.length, 50, 'cap still holds when an unpinned candidate is available');
  assert.ok(list.some(s => s.name === 'Session 0'), 'the pinned oldest session must survive');
  assert.ok(!list.some(s => s.name === 'Session 1'), 'the oldest UNPINNED session is evicted first');
  assert.ok(list.some(s => s.name === 'Session 50'), 'the newest session must be present');
});

test('an all-pinned cap must never evict the session being saved', async () => {
  // Regression (2026-10-21 release audit): with MAX_SESSIONS pinned entries,
  // `excess` is still 1; the old loop walked to the newly appended unpinned
  // entry, wrote its body, then removed it in the same call — a silent loss
  // that left the drawer with no row to click.
  reset();
  for (let i = 0; i < 50; i++) {
    await storage.setHistory([{ role: 'user', content: `pinned conversation ${i}` }]);
    const s = await storage.saveCurrentSession(`Pinned ${i}`);
    await storage.pinSession(s.id, true);
  }
  await storage.setHistory([{ role: 'user', content: 'the newest conversation' }]);
  const newest = await storage.saveCurrentSession('Newest');
  const list = await storage.getSavedSessions();
  assert.ok(list.some((s) => s.id === newest.id), 'the new session must be listed');
  const full = await storage.getSessionFull(newest.id);
  assert.ok(full, 'the new session body must survive');
});

test('a rescued turn does not borrow the LIVE conversation\'s agent identity', async () => {
  // The origin session was deleted; the live agentSessionState belongs to the
  // conversation the user switched to. Copying it made the recovered session
  // continue another conversation's server-side Hermes/bridge thread. With no
  // id, loadSession assigns a fresh context (and backfills its text).
  reset();
  localArea.agentSessionState = {
    contextId: 'live-context',
    ids: { hermesSessionId_hermes: 'live-server-session' },
  };
  const rescued = await storage.rescueOrphanedTurn('deleted-origin', {
    role: 'assistant', content: 'partial reply from the deleted conversation',
  });
  assert.ok(rescued, 'the turn is rescued');
  const list = await storage.getSavedSessions();
  const meta = list.find((s) => s.id === 'deleted-origin');
  assert.ok(meta, 'the recovered session is listed');
  assert.equal(meta.agentContextId, undefined, 'must not copy the live context id');
  assert.equal(meta.agentSessions, undefined, 'must not copy the live server session ids');
});

test('getSessionFull returns null for an unknown id', async () => {
  reset();
  assert.equal(await storage.getSessionFull('nope'), null);
});

test('saveCurrentSession evicts the oldest session once MAX_SESSIONS (50) is exceeded', async () => {
  reset();
  for (let i = 0; i < 51; i++) {
    await storage.setHistory([{ role: 'user', content: `conversation ${i}` }]);
    await storage.saveCurrentSession(`Session ${i}`);
  }
  const list = await storage.getSavedSessions();
  assert.equal(list.length, 50, 'only the newest 50 sessions must be retained');
  assert.ok(!list.some(s => s.name === 'Session 0'), 'the oldest session (0) must have been evicted');
  assert.ok(list.some(s => s.name === 'Session 50'), 'the newest session must be present');
});

// --------------- bridge session identity (per-endpoint keys) -----------------

test('bridge session ids are keyed PER ENDPOINT and isolated across agents', async () => {
  reset();
  await storage.setBridgeSessionId('bridge', 'thread-codex', 'http://127.0.0.1:3948');
  await storage.setBridgeSessionId('bridge', 'thread-claude', 'http://127.0.0.1:3949');
  assert.equal(await storage.getBridgeSessionId('bridge', 'http://127.0.0.1:3948'), 'thread-codex');
  assert.equal(await storage.getBridgeSessionId('bridge', 'http://127.0.0.1:3949'), 'thread-claude');
  // scheme-normalized lookup: https vs http host forms hit the same key
  assert.equal(await storage.getBridgeSessionId('bridge', 'https://127.0.0.1:3948'), 'thread-codex');
  // unknown endpoint → null (fresh thread on first turn)
  assert.equal(await storage.getBridgeSessionId('bridge', 'http://127.0.0.1:4000'), null);
  // endpoint-less calls fall back to the legacy single key shape
  await storage.setBridgeSessionId('bridge', 'thread-legacy');
  assert.equal(await storage.getBridgeSessionId('bridge'), 'thread-legacy');
});

test('clearBridgeSessionId(provider) wipes the legacy key AND every endpoint key', async () => {
  reset();
  await storage.setBridgeSessionId('bridge', 'legacy');
  await storage.setBridgeSessionId('bridge', 't1', 'http://127.0.0.1:3948');
  await storage.setBridgeSessionId('bridge', 't2', 'http://127.0.0.1:3949');
  await storage.setBridgeSessionId('opencode-x', 'unrelated'); // other provider untouched
  await storage.clearBridgeSessionId('bridge');
  assert.equal(await storage.getBridgeSessionId('bridge'), null);
  assert.equal(await storage.getBridgeSessionId('bridge', 'http://127.0.0.1:3948'), null);
  assert.equal(await storage.getBridgeSessionId('bridge', 'http://127.0.0.1:3949'), null);
  assert.equal(await storage.getBridgeSessionId('opencode-x'), 'unrelated');
});

// --------------- saved sessions: split-key layout (2026-09-30 批E) -------------
// `savedSessions` 是轻量索引 [{id,name,createdAt,pinned,textDigest}]，每个会话
// 的 history 逐字住进自己的 `session_<id>` 键——列表/置顶/改名只碰索引，搜索
// 只碰 textDigest，任何路径都不再为一次小操作反序列化/重写全部会话的图片字节。

test('批E: save writes a light index entry + a per-session body key (no history in the index)', async () => {
  reset();
  await storage.setHistory([{ role: 'user', content: 'split layout probe' }]);
  const s = await storage.saveCurrentSession('Split');
  const dump = localArea._dump();
  const index = dump.savedSessions;
  assert.equal(index.length, 1);
  assert.ok(!('history' in index[0]), 'index entries must NOT carry the history payload');
  assert.ok(typeof index[0].textDigest === 'string' && index[0].textDigest.includes('split layout probe'),
    'the index carries a searchable text digest');
  assert.deepEqual(dump[`session_${s.id}`], [{ role: 'user', content: 'split layout probe' }],
    'the body key holds the snapshot verbatim');
});

test('批E: legacy single-key snapshots migrate on first access (bodies split out, index rewritten, data intact)', async () => {
  reset();
  const legacy = [
    { id: 'old-1', name: 'Legacy One', createdAt: 111, history: [{ role: 'user', content: 'legacy content A' }] },
    { id: 'old-2', name: 'Legacy Two', createdAt: 222, pinned: true, history: [{ role: 'assistant', content: [{ type: 'text', text: 'legacy B' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,PIXELS' } }] }] },
  ];
  await chrome.storage.local.set({ savedSessions: legacy });

  const list = await storage.getSavedSessions();
  assert.equal(list.length, 2, 'both legacy sessions survive the migration');
  const dump = localArea._dump();
  assert.ok(!dump.savedSessions.some(s => 'history' in s), 'the index no longer carries bodies');
  assert.deepEqual(dump['session_old-1'], legacy[0].history, 'body migrated verbatim');
  assert.deepEqual(dump['session_old-2'], legacy[1].history, 'image pixels migrate VERBATIM (pixel-fidelity decision untouched)');

  // Search + full read + load all work post-migration:
  assert.equal((await storage.getSavedSessions('legacy content A')).length, 1);
  assert.equal((await storage.getSavedSessions('legacy b')).length, 1, 'digest lowercases (content match is case-insensitive)');
  const full = await storage.getSessionFull('old-2');
  assert.equal(full.pinned, true, 'pinned flag survives');
  assert.deepEqual(full.history, legacy[1].history);
  assert.equal(await storage.loadSession('old-1'), 1);
  assert.deepEqual(await storage.getHistory(), legacy[0].history);
});

test('批E: pin and rename are index-only writes — the body key is never touched', async () => {
  reset();
  await storage.setHistory([{ role: 'user', content: 'body stays put' }]);
  const s = await storage.saveCurrentSession('Before');
  const bodyBefore = localArea._dump()[`session_${s.id}`];
  await storage.pinSession(s.id, true);
  await storage.renameSession(s.id, 'After');
  const dump = localArea._dump();
  assert.deepEqual(dump[`session_${s.id}`], bodyBefore, 'body key byte-identical after pin+rename');
  const meta = dump.savedSessions[0];
  assert.equal(meta.pinned, true);
  assert.equal(meta.name, 'After');
});

test('批E: delete and clear-all remove the body keys too (no orphaned snapshots)', async () => {
  reset();
  await storage.setHistory([{ role: 'user', content: 'one' }]);
  const s1 = await storage.saveCurrentSession('One');
  await storage.setHistory([{ role: 'user', content: 'two' }]);
  const s2 = await storage.saveCurrentSession('Two');
  await storage.deleteSession(s1.id);
  assert.ok(!(`session_${s1.id}` in localArea._dump()), 'deleted session body key is gone');
  assert.ok(`session_${s2.id}` in localArea._dump(), 'the other body is untouched');
  await storage.clearAllSessions();
  const dump = localArea._dump();
  assert.deepEqual(dump.savedSessions, []);
  assert.ok(!(`session_${s2.id}` in dump), 'clear-all removes every body key');
});

test('批E: cap eviction deletes the evicted bodies and never evicts pinned ones', async () => {
  reset();
  const ids = [];
  for (let i = 0; i < 51; i++) {
    await storage.setHistory([{ role: 'user', content: `conv ${i}` }]);
    const s = await storage.saveCurrentSession(`S${i}`);
    ids.push(s.id);
    if (i === 0) await storage.pinSession(s.id, true); // oldest but pinned — must survive
  }
  const dump = localArea._dump();
  assert.equal(dump.savedSessions.length, 50, 'cap holds at MAX_SESSIONS');
  assert.ok(`session_${ids[0]}` in dump, 'the pinned oldest session survives with its body');
  assert.ok(!(`session_${ids[1]}` in dump), 'the evicted unpinned oldest body key is deleted');
});

test('批E: getSessionFull returns the snapshot with image pixels intact (pixel fidelity)', async () => {
  reset();
  const history = [{ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }];
  await storage.setHistory(history);
  const s = await storage.saveCurrentSession();
  const full = await storage.getSessionFull(s.id);
  assert.deepEqual(full.history, history, 'bytes in, bytes out — the split changes WHERE they live, never WHAT they are');
});

test('simultaneous first agent turns share one conversation identity', async () => {
  reset();
  const [a, b] = await Promise.all([storage.getAgentSessionContextId(), storage.getAgentSessionContextId()]);
  assert.equal(a, b);
  const [h1, h2] = await Promise.all([storage.getOrCreateHermesSessionId('hermes'), storage.getOrCreateHermesSessionId('hermes')]);
  assert.equal(h1, h2);
});

test('an archived turn reads its own IDs and title stamps after the visible conversation changes', async () => {
  reset();
  await storage.setHistory([{ role: 'user', content: 'A' }]);
  const origin = await storage.getAgentSessionContextId();
  await storage.setBridgeSessionId('bridge', 'A', 'http://localhost:3948');
  await storage.setAgentSessionTitleStamp('bridge', 'A');
  await storage.saveCurrentSession('A');
  await storage.clearHistory();
  await storage.setBridgeSessionId('bridge', 'B', 'http://localhost:3948');
  await storage.setAgentSessionTitleStamp('bridge', 'B');
  assert.equal(await storage.getBridgeSessionId('bridge', 'http://localhost:3948', origin), 'A');
  assert.equal(await storage.getAgentSessionTitleStamp('bridge', origin), 'A');
});

test('browser restart preserves active agent IDs and clearing an endpoint removes its durable copy', async () => {
  reset();
  await storage.setBridgeSessionId('bridge', 'A', 'http://localhost:3948');
  sessionArea._reset();
  assert.equal(await storage.getBridgeSessionId('bridge', 'http://localhost:3948'), 'A');
  await storage.clearBridgeSessionId('bridge');
  assert.equal(await storage.getBridgeSessionId('bridge', 'http://localhost:3948'), null);
});

test('saving a continued conversation preserves its newly used endpoint and late archived title', async () => {
  reset();
  await storage.setHistory([{ role: 'user', content: 'A' }]);
  const origin = await storage.getAgentSessionContextId();
  await storage.setBridgeSessionId('bridge', 'A-codex', 'http://localhost:3948');
  const a = await storage.saveCurrentSession('A');
  await storage.setBridgeSessionId('bridge', 'A-claude', 'http://localhost:3949');
  await storage.updateSessionHistory(a.id);
  await storage.clearHistory();
  await storage.setAgentSessionTitleStamp('bridge', 'A-codex', origin);
  await storage.loadSession(a.id);
  assert.equal(await storage.getBridgeSessionId('bridge', 'http://localhost:3949'), 'A-claude');
  assert.equal(await storage.getAgentSessionTitleStamp('bridge'), 'A-codex');
});

test('an ID arriving between switch-away save and load is retained in the saved origin', async () => {
  reset();
  await storage.setHistory([{ role: 'user', content: 'B' }]);
  const b = await storage.saveCurrentSession('B');
  await storage.clearHistory();
  await storage.setHistory([{ role: 'user', content: 'A' }]);
  const origin = await storage.getAgentSessionContextId();
  const a = await storage.saveCurrentSession('A');
  await storage.setBridgeSessionId('bridge', 'A-late', 'http://localhost:3948', origin);
  await storage.loadSession(b.id);
  await storage.loadSession(a.id);
  assert.equal(await storage.getBridgeSessionId('bridge', 'http://localhost:3948'), 'A-late');
});

test('the sidepanel reading an Agent ID cannot initialize or replace the worker conversation identity', async () => {
  reset();
  const panelStorage = await import('../lib/storage.js?panel-read-test');
  await sessionArea.set({ bridgeSessionId_bridge__localhost_3948: 'existing' });
  const [workerContext, info] = await Promise.all([
    storage.getAgentSessionContextId(),
    panelStorage.getAgentSessionInfo('bridge', { isBridge: true, activeModel: 'http://localhost:3948' }),
  ]);
  assert.equal(info.id, 'existing');
  assert.equal(await storage.getAgentSessionContextId(), workerContext);
  assert.equal(await storage.appendToHistory({ role: 'user', content: 'valid turn' }, workerContext), 1);
});

// --------------- reasoning-rejection memory (storage.session) ----------------
// Unit B: a provider+model that rejected the reasoning/thinking body fields
// is remembered for the rest of the BROWSER session (chrome.storage.session
// dies with it) and is never persisted to storage.local. All three helpers
// must degrade quietly — a session-store miss may not fail a chat turn.

test('getReasoningRejected: false on a failed session read', async () => {
  reset();
  const original = sessionArea.get;
  sessionArea.get = async () => { throw new Error('session read failed'); };
  try {
    assert.equal(await storage.getReasoningRejected('llm1', 'm1'), false);
  } finally {
    sessionArea.get = original;
  }
});

test('setReasoningRejected: a failed session write is swallowed', async () => {
  reset();
  const original = sessionArea.set;
  sessionArea.set = async () => { throw new Error('session write failed'); };
  try {
    await storage.setReasoningRejected('llm1', 'm1');
  } finally {
    sessionArea.set = original;
  }
  assert.equal(sessionArea._dump()['browsa.reasoningRejected'], undefined,
    'nothing landed, and the caller saw no rejection');
});

test('clearReasoningRejected(provider) removes only that provider\'s keys', async () => {
  reset();
  const key = (p, m) => `${p}\u0000${m}`;
  sessionArea.set({ 'browsa.reasoningRejected': {
    [key('llm1', 'm1')]: 1,
    [key('llm1', 'm2')]: 1,
    [key('llm2', 'm1')]: 1,
    [key('llm10', 'm1')]: 1,
  } });
  await storage.clearReasoningRejected('llm1');
  assert.deepEqual(sessionArea._dump()['browsa.reasoningRejected'], {
    [key('llm2', 'm1')]: 1,
    [key('llm10', 'm1')]: 1,
  }, 'the provider prefix is llm1\\u0000 — sibling names like llm10 stay');
});

test('reasoning-rejection helpers survive a missing chrome.storage.session', async () => {
  reset();
  const saved = chrome.storage.session;
  delete chrome.storage.session;
  try {
    assert.equal(await storage.getReasoningRejected('llm1', 'm1'), false);
    await storage.setReasoningRejected('llm1', 'm1');
    await storage.clearReasoningRejected('llm1');
  } finally {
    chrome.storage.session = saved;
  }
});

test('setReasoningRejected keys by provider+model and caps the map at 64 entries', async () => {
  reset();
  await storage.setReasoningRejected('llm1', 'm1');
  assert.equal(await storage.getReasoningRejected('llm1', 'm1'), true);
  assert.equal(await storage.getReasoningRejected('llm1', 'm2'), false, 'the model is part of the key');
  assert.equal(await storage.getReasoningRejected('llm2', 'm1'), false, 'the provider is part of the key');
  // Empty inputs are no-ops (no provider-wide fallback — one model's verdict
  // must never poison the whole card).
  await storage.setReasoningRejected('', 'm1');
  await storage.setReasoningRejected('llm1', '');
  assert.equal(Object.keys(sessionArea._dump()['browsa.reasoningRejected']).length, 1);
  for (let i = 0; i < 70; i++) await storage.setReasoningRejected('llm1', `m${i}`);
  const map = sessionArea._dump()['browsa.reasoningRejected'];
  assert.equal(Object.keys(map).length, 64, 'bounded session-store footprint');
  assert.equal(await storage.getReasoningRejected('llm1', 'm69'), true, 'newest entry kept');
  assert.equal(await storage.getReasoningRejected('llm1', 'm2'), false, 'oldest entries evicted first');
});

// --------------- model catalog (targeted-read key) ---------------------------
// Unit E: the imported models.dev catalog is a ~200KB blob read only by the
// options page and by the stateless request path. It is a TARGETED-READ key —
// it must never enter GET_ALL_KEYS, or every chat turn would deserialize it
// just to delete it again. The three helpers degrade quietly: a miss costs a
// request without a catalog, never a turn.

const catalogFixture = () => ({
  version: 1,
  fetchedAt: 1760000000000,
  models: { 'mystery-llm': ['low', 'medium', 'high'] },
});

test('getModelCatalog: null on a failed storage read', async () => {
  reset();
  const original = localArea.get;
  localArea.get = async () => { throw new Error('storage read failed'); };
  try {
    assert.equal(await storage.getModelCatalog(), null);
  } finally {
    localArea.get = original;
  }
});

test('getModelCatalog: null when the key is absent', async () => {
  reset();
  assert.equal(await storage.getModelCatalog(), null);
});

test('getModelCatalog: null when the stored value is not a catalog shape', async () => {
  reset();
  localArea._set({ modelCatalog: { nope: true } });
  assert.equal(await storage.getModelCatalog(), null, '坏值不得流进请求路径');
  localArea._set({ modelCatalog: [] });
  assert.equal(await storage.getModelCatalog(), null);
});

test('setModelCatalog writes a targeted-read key: getAll() never surfaces it', async () => {
  reset();
  await storage.setModelCatalog(catalogFixture());
  assert.deepEqual(localArea._dump().modelCatalog, catalogFixture(), '落在 chrome.storage.local');
  assert.deepEqual(await storage.getModelCatalog(), catalogFixture(), '定向读回原值');
  assert.equal((await storage.getAll()).modelCatalog, undefined,
    '目录不参与 getAll 的固定键表（每回合反序列化 ~200KB 是明确的效率回退）');
});

test('setModelCatalog / clearModelCatalog swallow storage failures', async () => {
  reset();
  const originalSet = localArea.set;
  const originalRemove = localArea.remove;
  localArea.set = async () => { throw new Error('write failed'); };
  localArea.remove = async () => { throw new Error('remove failed'); };
  try {
    await storage.setModelCatalog(catalogFixture());
    await storage.clearModelCatalog();
  } finally {
    localArea.set = originalSet;
    localArea.remove = originalRemove;
  }
  assert.equal(localArea._dump().modelCatalog, undefined, 'nothing landed, and the caller saw no rejection');
});

test('clearModelCatalog removes the key', async () => {
  reset();
  await storage.setModelCatalog(catalogFixture());
  await storage.clearModelCatalog();
  assert.equal(localArea._dump().modelCatalog, undefined);
  assert.equal(await storage.getModelCatalog(), null);
});

test('load and export distinguish missing or malformed bodies from saved empty sessions', async () => {
  for (const body of [undefined, 'bad', []]) {
    reset();
    await localArea.set({
      savedSessions: [{ id: 'target' }],
      ...(body === undefined ? {} : { session_target: body }),
      activeSessionId: 'original', historyGeneration: 'old', agentContextId: 'agent',
      history: [{ role: 'user', content: 'keep' }],
    });
    const before = await localArea.get(null);
    if (Array.isArray(body)) {
      assert.equal(await storage.loadSession('target'), 0);
      assert.deepEqual((await storage.getSessionFull('target')).history, []);
    } else {
      assert.equal(await storage.loadSession('target'), -1);
      assert.deepEqual(await localArea.get(null), before);
      assert.equal(await storage.getSessionFull('target'), null);
    }
  }
});
