// test/chat-stateless-dispatch.test.mjs
// Regression coverage for the CHAT handler's stateless LLM dispatch leg.
//
// The 2026-09-20 turn-request refactor (#148) moved the per-kind request
// shapes into `turn` but left a bare `anthropicSystem,` shorthand at the
// dispatchStyleStream call site — an undeclared identifier that threw
// `ReferenceError: anthropicSystem is not defined` on EVERY stateless
// (chat/responses/anthropic) turn, i.e. the main path for regular LLM
// providers. No existing test drove handleChat end-to-end through a
// stateless provider (chat-handler-internals.test.mjs deliberately tests
// only the exported helpers), so the crash shipped silently. This file
// runs the real handleChat with a chat-style provider and a stubbed SSE
// fetch — the ReferenceError class of bug can never slip through again.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeStorageArea } from './helpers/chrome-mock.mjs';
import { sseResponseLike } from './helpers/sse-fixtures.mjs';

// ---- in-memory chrome.storage areas (same pattern as test/storage.test.mjs)

const localArea = makeStorageArea();
const sessionArea = makeStorageArea();

Object.defineProperty(globalThis, 'chrome', {
  value: {
    storage: { local: localArea, session: sessionArea, onChanged: { addListener: () => {} } },
    alarms: { create: () => {}, clear: () => {}, onAlarm: { addListener: () => {} } },
    runtime: { onMessage: { addListener: () => {} }, sendMessage: () => {} },
  },
  writable: true,
  configurable: true,
});

const { handleChat } = await import('../lib/handlers/chat-handler.js');

const sseResponse = (events) => sseResponseLike(events, { headers: { get: () => 'text/event-stream' } });

async function seedChatProvider() {
  localArea._reset();
  sessionArea._reset();
  await localArea.set({
    providers: {
      myllm: { type: 'llm', alias: 'MyLLM', baseUrl: 'https://api.test/v1', apiKey: 'k-test', apiStyle: 'chat' },
    },
    activeProvider: 'myllm',
  });
}

test('handleChat completes a chat-style (stateless) turn end-to-end', async () => {
  await seedChatProvider();
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) });
    return sseResponse([
      'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":" world"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n',
      'data: [DONE]\n\n',
    ]);
  };
  try {
    const result = await handleChat(
      { tabId: 42, userText: 'hi there' },
      'capability-hint-text', // capabilityHints
      ''                      // choiceRequestHint
    );
    assert.equal(result.full, 'Hello world', 'the streamed reply must come back');
    assert.equal(calls.length, 1, 'exactly one completions request');
    assert.match(calls[0].url, /api\.test.*chat\/completions$/);
    // The request must carry the user turn + system prompt (proves the whole
    // turn.prepare() → buildMessages path ran, not just the fetch).
    const roles = calls[0].body.messages.map((m) => m.role);
    assert.ok(roles.includes('user'), 'user turn must be in the request');
    assert.ok(roles.includes('system'), 'system prompt must be in the request');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('handleChat uses turn.anthropicSystem for anthropic-style providers (no bare identifier)', async () => {
  // Same seam, anthropic style: the dispatch used to reference a bare
  // `anthropicSystem` identifier here (ReferenceError). Driving the real
  // handler through an anthropic-style provider pins the fix.
  localArea._reset();
  sessionArea._reset();
  await localArea.set({
    providers: {
      antic: { type: 'llm', alias: 'Anti', baseUrl: 'https://anti.test', apiKey: 'k', apiStyle: 'anthropic' },
    },
    activeProvider: 'antic',
  });
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, body: opts.body ? JSON.parse(opts.body) : null });
    return sseResponse([
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
      'data: [DONE]\n\n',
    ]);
  };
  try {
    const result = await handleChat({ tabId: 43, userText: 'ping' }, 'sys-hint', '');
    assert.equal(result.full, 'ok');
    assert.equal(calls.length, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

for (const scenario of ['success','abort','undo','failure','session change']) {
  test('PDF summary and immediate CHAT — '+scenario, async t=>{
    await seedChatProvider();
    const { storeAttachment }=await import('../lib/handlers/attach-store.js');
    const { chatControllers }=await import('../lib/state.js');
    const storage=await import('../lib/storage.js');
    await localArea.set({summarizeThresholdChars:10});
    const original='DO_NOT_DUPLICATE_THE_PDF';
    const gate=Promise.withResolvers();
    const calls=[];
    const real=globalThis.fetch;
    t.after(()=>{gate.resolve();globalThis.fetch=real;});
    globalThis.fetch=async(url,opts)=>{
      const prompt=JSON.stringify(JSON.parse(opts.body).messages);
      calls.push(prompt);
      if (calls.length===1) {
        await gate.promise;
        if (scenario==='failure') throw new Error('summary failed');
      }
      return sseResponse(['data: {"choices":[{"delta":{"content":"BRIEF"},"finish_reason":"stop"}]}\n\n','data: [DONE]\n\n']);
    };
    const {attachId}=await storeAttachment({
      pageContext:{mode:'pdf',meta:{title:'example'},text:original},
      contentFrom:text=>[{type:'text',text},{type:'image_url',image_url:{url:'data:image/png;base64,YQ=='}}]
    });
    const chat=handleChat({tabId:91,userText:'what?'},'','');
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(calls.length,1);
    assert.ok(calls[0].includes(original));
    if (scenario==='abort') {
      chatControllers.get(91).abort('user-cancel');
      assert.equal((await chat).cancelled,true);
      gate.resolve();
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal((await storage.getHistory())[0].summarized,true);
    } else if (scenario==='undo'||scenario==='session change') {
      await storage.setHistory(scenario==='undo'?[]:[{role:'user',content:'other',attachId:'different'}]);
      gate.resolve();
      await assert.rejects(chat,{name:'HistoryChangedError'});
      assert.ok(!(await storage.getHistory()).some(m=>m.attachId===attachId));
    } else {
      gate.resolve();
      await chat;
      assert.equal(calls.length,2);
      assert.equal(calls[1].includes(original),scenario==='failure');
      assert.equal(calls[1].includes('BRIEF'),scenario==='success');
      assert.ok(calls[1].includes('data:image/png'));
    }
    assert.ok(!chatControllers.has(91));
  });
}

test('recovered PDF is condensed once, with the same figure index and order across three turns', async t=>{
  await seedChatProvider();
  const {storeAttachment}=await import('../lib/handlers/attach-store.js');
  const real=globalThis.fetch;
  t.after(()=>{globalThis.fetch=real;});
  const index='\n\n## Figures\n1. Calibration\n2. Offset';
  const images=['first','second'].map(id=>({type:'image_url',image_url:{url:'data:image/png;base64,'+id}}));
  const requests=[];
  globalThis.fetch=async(url,opts)=>{
    const messages=JSON.parse(opts.body).messages;
    requests.push(messages);
    return sseResponse(['data: {"choices":[{"delta":{"content":"BRIEF [图2]"},"finish_reason":"stop"}]}\n\n','data: [DONE]\n\n']);
  };
  await storeAttachment({
    pageContext:{mode:'pdf',meta:{title:'Manual'},recoveryCharsSaved:60000,
      text:'原始数值内容的简短说明。\n'.repeat(4200)+index,figureIndex:index},
    contentFrom:text=>[{type:'text',text},...images]
  });
  for(let i=1;i<=3;i++)await handleChat({tabId:92,userText:'QUESTION '+i},'','');
  const start=requests.findIndex(m=>m.at(-1).content==='QUESTION 1');
  assert.ok(start>1);
  assert.equal(requests.length,start+3);
  assert.equal(requests.slice(0,start).filter(m=>m.at(-1).content.includes('[Segment 2]')).length,1);
  assert.equal(requests.slice(0,start).some(m=>JSON.stringify(m).includes('## Figures')),false);
  const contexts=requests.slice(start).map(m=>m.find(x=>Array.isArray(x.content)).content);
  assert.ok(contexts[0][0].text.endsWith('BRIEF [图2]'+index));
  assert.deepEqual(contexts[0].slice(1),images);
  assert.deepEqual(contexts[1],contexts[0]);
  assert.deepEqual(contexts[2],contexts[0]);
  assert.ok(!JSON.stringify(requests.slice(start)).includes('原始数值'));
});
