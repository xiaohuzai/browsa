// test/attach-pdf-confirm.test.mjs — end-to-end wiring test for client-side
// PDF text extraction (Feature A from firecrawl research) through the real
// background.js ATTACH_PAGE / ATTACH_PDF_CONFIRM cases. pdf.js itself (real
// Worker + binary parsing) can't be meaningfully exercised in this Node test
// environment -- see test/lib-pdf-extractor.test.mjs for structural coverage
// of lib/sidepanel/pdf-extractor.js, and the AGENTS.md/plan notes for the
// required manual browser sanity check. This file only covers the
// background.js message wiring: tryPdfExtraction's in-tab byte fetch +
// fallback, and ATTACH_PDF_CONFIRM's history-storage path.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeStorageArea } from './helpers/chrome-mock.mjs';
import { sseChatContent } from './helpers/sse-fixtures.mjs';

const localArea = makeStorageArea({
  activeProvider: 'compatible',
  providers: { compatible: { type: 'llm', baseUrl: 'http://localhost:9999', apiKey: '', model: 'test-model' } },
});
const sessionArea = makeStorageArea();

// Mutable per-test so different tests can control what the in-tab
// _fetchPdfBytesInPageWorld executeScript call "returns".
let executeScriptImpl = async () => [{ result: { error: 'not configured for this test' } }];

const chromeMock = {
  runtime: {
    onMessage: { addListener: () => {} },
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
    query: async () => [{ id: 1, url: 'https://example.com/doc.pdf', title: 'A Document' }],
    get: async () => ({ id: 1, url: 'https://example.com/doc.pdf', title: 'A Document', favIconUrl: '' }),
  },
  sidePanel: {
    setOptions: () => {},
    setPanelBehavior: async () => {},
  },
  webNavigation: {
    onHistoryStateUpdated: { addListener: () => {} },
    onCommitted: { addListener: () => {} },
    onBeforeNavigate: { addListener: () => {} },
  },
  scripting: {
    executeScript: (...args) => executeScriptImpl(...args),
  },
  storage: {
    onChanged: { addListener: () => {} },
    local: localArea,
    session: sessionArea,
  },
  alarms: {
    create: () => {},
    onAlarm: { addListener: () => {} },
  },
  contextMenus: {
    create: () => {},
    onClicked: { addListener: () => {} },
  },
};

Object.defineProperty(globalThis, 'chrome', {
  value: chromeMock,
  writable: true,
  configurable: true,
});

const bg = await import('../background.js');
const { handle } = bg;
const { parseFigureLabels } = await import('../lib/message-builder.js');

let nextTabId = 400;

test('ATTACH_PAGE on a PDF URL: successful byte fetch returns pdf-pending WITHOUT storing to history', async () => {
  executeScriptImpl = async () => [{ result: { base64: 'ZmFrZS1wZGYtYnl0ZXM=', byteLength: 15 } }];
  const tabId = nextTabId++;
  const res = await handle({ type: 'ATTACH_PAGE', tabId, mode: 'dom' }, { tab: { id: tabId } });
  assert.equal(res.ok, true);
  assert.equal(res.ctx.mode, 'pdf-pending');
  assert.equal(res.ctx.pdfBase64, 'ZmFrZS1wZGYtYnl0ZXM=');
  const history = await localArea.get('history');
  assert.equal((history.history || []).length, 0, 'pdf-pending must not be stored to history yet');
});

test('ATTACH_PAGE on a PDF URL: byte fetch failure falls back to the placeholder text unchanged', async () => {
  executeScriptImpl = async () => [{ result: { error: 'pdf too large: 99999999' } }];
  const tabId = nextTabId++;
  const res = await handle({ type: 'ATTACH_PAGE', tabId, mode: 'dom' }, { tab: { id: tabId } });
  assert.equal(res.ok, true);
  assert.equal(res.ctx.mode, 'pdf-url');
  assert.match(res.ctx.text, /agent should fetch and read directly/);
  const history = await localArea.get('history');
  const entry = history.history[history.history.length - 1];
  assert.match(entry.content, /agent should fetch and read directly/, 'placeholder must still be stored to history like before this feature existed');
});

test('ATTACH_PAGE on a PDF URL: executeScript throwing also falls back to the placeholder', async () => {
  executeScriptImpl = async () => { throw new Error('scripting API unavailable'); };
  const tabId = nextTabId++;
  const res = await handle({ type: 'ATTACH_PAGE', tabId, mode: 'dom' }, { tab: { id: tabId } });
  assert.equal(res.ok, true);
  assert.equal(res.ctx.mode, 'pdf-url');
});

test('ATTACH_PDF_CONFIRM: stores the given text to history via buildPageContextText', async () => {
  const res = await handle({
    type: 'ATTACH_PDF_CONFIRM',
    text: 'Extracted PDF body text here.',
    metaUrl: 'https://example.com/doc.pdf',
    metaTitle: 'A Document',
    numPages: 3
  }, {});
  assert.equal(res.ok, true);
  const history = await localArea.get('history');
  const entry = history.history[history.history.length - 1];
  assert.match(entry.content, /Extracted PDF body text here\./);
  assert.match(entry.content, /Mode: pdf/);
  assert.match(entry.content, /3 pages/);
});

test('ATTACH_PDF_CONFIRM: figureImages with captions become a caption-anchored multimodal entry', async () => {
  const res = await handle({
    type: 'ATTACH_PDF_CONFIRM',
    text: 'PDF body with figures referenced.',
    metaUrl: 'https://example.com/doc.pdf',
    metaTitle: 'Figured Doc',
    numPages: 5,
    figureImages: [
      { url: 'data:image/jpeg;base64,AAA', caption: 'Figure 1: a diagram', page: 3 },
      { url: 'data:image/jpeg;base64,BBB', caption: null, page: 7 }
    ]
  }, {});
  assert.equal(res.ok, true);
  const history = await localArea.get('history');
  const entry = history.history[history.history.length - 1];
  assert.ok(Array.isArray(entry.content), 'figures present -> content is a multimodal array');
  assert.equal(entry.content[0].type, 'text');
  assert.match(entry.content[0].text, /PDF body with figures referenced\./);
  assert.match(entry.content[0].text, /Mode: pdf/);
  // The Figures section lists captions in order as the positional anchor the
  // model matches to the prose's "Figure N" reference.
  assert.match(entry.content[0].text, /## Figures/);
  assert.match(entry.content[0].text, /1\. Figure 1: a diagram/);
  assert.match(entry.content[0].text, /2\. Figure on page 7/, 'no-caption figure falls back to a page label');
  assert.match(entry.content[0].text, /refer to them as \[图N\]/,
    'PDF figures keep the same [图N] citation contract as blog images');
  const imgs = entry.content.filter((b) => b.type === 'image_url');
  assert.equal(imgs.length, 2, 'both figure JPEGs stored as image_url blocks');
  assert.equal(imgs[0].image_url.url, 'data:image/jpeg;base64,AAA');
  assert.equal(imgs[1].image_url.url, 'data:image/jpeg;base64,BBB');
});

test('ATTACH_PDF_CONFIRM: bare-string figureImages still work (normalized to {url}, page-label anchors)', async () => {
  const res = await handle({
    type: 'ATTACH_PDF_CONFIRM',
    text: 'PDF body.',
    metaUrl: 'https://example.com/doc.pdf',
    metaTitle: 'Figured Doc',
    numPages: 5,
    figureImages: ['data:image/jpeg;base64,AAA', 'data:image/jpeg;base64,BBB']
  }, {});
  assert.equal(res.ok, true);
  const history = await localArea.get('history');
  const entry = history.history[history.history.length - 1];
  assert.ok(Array.isArray(entry.content));
  assert.match(entry.content[0].text, /1\. Figure on page \?/, 'bare strings have no caption/page -> page-label fallback');
  assert.equal(entry.content.filter((b) => b.type === 'image_url').length, 2);
});

test('parseFigureLabels still reads legacy and transitional PDF sections', () => {
  assert.deepEqual(
    parseFigureLabels("body\n\n## Figures\nThe attached images are the document's figures in document order — refer to them as [图N]:\n1. Figure 3: training pipeline\n2. Figure on page 7"),
    ['Figure 3: training pipeline', 'Figure on page 7'],
  );
  assert.deepEqual(
    parseFigureLabels('body\n\n## Attached PDF figures (visual context only)\n- Figure 1: a diagram\n- Figure on page 2'),
    ['Figure 1: a diagram', 'Figure on page 2'],
  );
});

test('ATTACH_PDF_CONFIRM: empty figureImages keeps the plain-string content shape', async () => {
  const res = await handle({
    type: 'ATTACH_PDF_CONFIRM',
    text: 'Text-only PDF, no figures.',
    metaUrl: 'https://example.com/doc.pdf',
    metaTitle: 'Text Doc',
    figureImages: []
  }, {});
  assert.equal(res.ok, true);
  const history = await localArea.get('history');
  const entry = history.history[history.history.length - 1];
  assert.equal(typeof entry.content, 'string', 'no figures -> plain-string content, history stays uniform');
  assert.match(entry.content, /Text-only PDF, no figures\./);
});

test('ATTACH_PDF_CONFIRM: missing text is a no-op error, not a crash', async () => {
  const res = await handle({ type: 'ATTACH_PDF_CONFIRM', metaUrl: 'https://example.com/doc.pdf' }, {});
  assert.equal(res.ok, false);
});

// Same asymmetry test as test/attach-page-summarize.test.mjs, but through
// ATTACH_PDF_CONFIRM -- this is a regression test for a real gap: PDF
// attachments used to bypass the auto-summarize feature entirely (no
// attachId stamp, no shouldSummarize check), unlike same-sized page
// attachments via ATTACH_PAGE.

const sseFor = (text) => sseChatContent(text);

async function flush() {
  await new Promise((r) => setTimeout(r, 20));
}

test('ATTACH_PDF_CONFIRM: below-threshold PDF text gets an attachId (undo identity) but no summarize call', async () => {
  let fetchCalled = false;
  globalThis.fetch = async () => { fetchCalled = true; return { ok: true, status: 200, body: sseFor('x'), text: async () => '' }; };

  const res = await handle({
    type: 'ATTACH_PDF_CONFIRM',
    text: 'short pdf text well under the threshold',
    metaUrl: 'https://example.com/doc.pdf',
    metaTitle: 'A Document'
  }, {});
  await flush();

  assert.equal(res.ok, true);
  const history = await localArea.get('history');
  const entry = history.history[history.history.length - 1];
  // attachId is stamped on EVERY attach entry — the panel's 撤销 button
  // removes the entry by this id (UNDO_ATTACH). Only the summarize
  // pipeline stays threshold-gated.
  assert.ok(entry.attachId, 'every PDF attachment gets an attachId (undo identity)');
  assert.equal(typeof res.attachId, 'string', 'response carries the attachId');
  assert.equal(fetchCalled, false, 'no summarization call should happen for short content');
});

test('ATTACH_PDF_CONFIRM: above-threshold PDF text gets an attachId and is auto-summarized like a page attachment', async () => {
  localArea._set({ summarizeThresholdChars: 100 }); // low threshold so a short test string still triggers it
  globalThis.fetch = async () => ({ ok: true, status: 200, body: sseFor('CONDENSED PDF'), text: async () => '' });

  const longText = 'p'.repeat(500);
  const res = await handle({
    type: 'ATTACH_PDF_CONFIRM',
    text: longText,
    metaUrl: 'https://example.com/doc.pdf',
    metaTitle: 'A Long Document',
    numPages: 80
  }, {});

  assert.equal(res.ok, true);
  const historyRightAfter = await localArea.get('history');
  const entry = historyRightAfter.history[historyRightAfter.history.length - 1];
  assert.ok(entry.attachId, 'above-threshold PDF attachment must be stamped with an attachId immediately');
  assert.match(entry.content, /p{500}/);

  await flush();

  const historyAfterFlush = await localArea.get('history');
  const updated = historyAfterFlush.history.find((m) => m.attachId === entry.attachId);
  assert.match(updated.content, /CONDENSED PDF/, 'the entry content must be replaced with the summarized text once the background pipeline completes');
  assert.equal(updated.summarized, true);
  assert.match(updated.content, /Mode: pdf/, 'summarized entry must still be rebuilt via buildPageContextText with mode:pdf');

  localArea._set({ summarizeThresholdChars: undefined });
});

test('ATTACH_PDF_CONFIRM: figures survive auto-summarize (image_url blocks preserved alongside condensed text)', async () => {
  localArea._set({ summarizeThresholdChars: 100 });
  const sent=[];
  globalThis.fetch = async (url,opts) => {
    sent.push(JSON.parse(opts.body).messages.at(-1).content);
    return { ok:true, status:200, body:sseFor('CONDENSED FIGURED PDF [图2]'), text:async()=>'' };
  };

  const longText = 'p'.repeat(500);
  const res = await handle({
    type: 'ATTACH_PDF_CONFIRM',
    text: longText,
    metaUrl: 'https://example.com/doc.pdf',
    metaTitle: 'Long Figured Doc',
    numPages: 80,
    figureImages: [
      { url: 'data:image/jpeg;base64,FIG1', caption: 'Figure 1: arch', page: 4 },
      { url: 'data:image/jpeg;base64,FIG2', caption: 'Figure 2: plot', page: 9 }
    ]
  }, {});
  assert.equal(res.ok, true);

  const historyRightAfter = await localArea.get('history');
  const entry = historyRightAfter.history[historyRightAfter.history.length - 1];
  assert.ok(entry.attachId, 'above-threshold -> attachId stamped');
  assert.ok(Array.isArray(entry.content), 'figures present -> content starts as a multimodal array');
  assert.equal(entry.content.filter((b) => b.type === 'image_url').length, 2);

  await flush();

  const historyAfterFlush = await localArea.get('history');
  const updated = historyAfterFlush.history.find((m) => m.attachId === entry.attachId);
  assert.ok(Array.isArray(updated.content), 'content must STAY a multimodal array after summarize, not collapse to a string');
  assert.equal(updated.content[0].type, 'text');
  assert.match(updated.content[0].text, /CONDENSED FIGURED PDF/, 'text block holds the condensed text');
  assert.deepEqual(sent,[longText], 'generated figure index must not be summarized');
  assert.match(updated.content[0].text,/## Figures[\s\S]*1\. Figure 1: arch\n2\. Figure 2: plot/);
  const imgs = updated.content.filter((b) => b.type === 'image_url');
  assert.equal(imgs.length, 2, 'both figure blocks preserved through the summarize rewrite');
  assert.equal(imgs[0].image_url.url, 'data:image/jpeg;base64,FIG1');
  assert.equal(updated.summarized, true);

  localArea._set({ summarizeThresholdChars: undefined });
});

test('compacted PDF keeps the default summary budget only for large recovered content',async t=>{
  const real=globalThis.fetch;
  t.after(()=>{globalThis.fetch=real;localArea._set({summarizeThresholdChars:0,autoSummarizeAttachments:true});});
  const text='模块说明和字段内容。\n'.repeat(4400);
  const calls=[];
  globalThis.fetch=async(url,options)=>{
    calls.push(JSON.parse(options.body).messages.at(-1).content);
    return {ok:true,status:200,body:sseFor('SHORT'),text:async()=>''};
  };
  async function attach(saved,body=text) {
    calls.length=0;
    const result=await handle({type:'ATTACH_PDF_CONFIRM',text:body,recoveryCharsSaved:saved,
      figureImages:[{page:1,url:'data:image/png;base64,AA=='}]}, {});
    await flush();
    const entry=(await localArea.get('history')).history.find(m=>m.attachId===result.attachId);
    assert.equal(entry.content[1].image_url.url,'data:image/png;base64,AA==');
    return entry;
  }
  localArea._set({summarizeThresholdChars:0,autoSummarizeAttachments:true});
  assert.ok((await attach(60000)).summarized);
  assert.ok(calls.length>1);
  assert.ok(!calls.join('').includes('�'));
  for (const saved of [0,undefined,-10,Infinity,1]) {
    assert.ok(!(await attach(saved)).summarized);
    assert.equal(calls.length,0);
  }
  assert.ok(!(await attach(60000,'a'.repeat(60000))).summarized);
  localArea._set({summarizeThresholdChars:100000});
  assert.ok(!(await attach(60000)).summarized);
  localArea._set({summarizeThresholdChars:0,autoSummarizeAttachments:false});
  assert.ok(!(await attach(60000)).summarized);
  assert.equal(calls.length,0);
});
