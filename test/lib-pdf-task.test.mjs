import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

globalThis.chrome = { runtime: { getURL: path => 'chrome-extension://test/' + path } };
const { withPdfDocument, raceWithTimeout } = await import('../lib/sidepanel/pdf-task.js');

test('PDF.js codec binaries and attribution match the installed distribution', () => {
  for (const file of ['jbig2.wasm', 'openjpeg.wasm', 'qcms_bg.wasm',
    ...['JBIG2','OPENJPEG','QCMS'].flatMap(name => ['LICENSE_' + name, 'LICENSE_PDFJS_' + name])]) {
    const read = path => readFileSync(new URL('../' + path + file, import.meta.url));
    assert.deepEqual(read('lib/vendor/'), read('node_modules/pdfjs-dist/wasm/'), file);
  }
});

function setup(promise = Promise.resolve({ numPages: 2 })) {
  const counts = { opened: 0, closed: 0 };
  const lib = { getDocument({ data, wasmUrl, useWorkerFetch, cMapUrl, cMapPacked, canvasMaxAreaInBytes, maxImageSize }) {
    assert.equal(canvasMaxAreaInBytes,128 * 1024 * 1024);
    assert.equal(maxImageSize,undefined, 'resize oversize rasters rather than discarding them');
    assert.equal(cMapUrl, "chrome-extension://test/lib/vendor/cmaps/");
    assert.equal(cMapPacked, true);
    assert.equal(useWorkerFetch, true);
    assert.equal(wasmUrl, 'chrome-extension://test/lib/vendor/');
    assert.ok(data instanceof Uint8Array);
    counts.opened++;
    return { promise, async destroy() { counts.closed++; } };
  } };
  return { counts, run: (fn, signal) => withPdfDocument(lib, new Uint8Array(3), signal, fn) };
}

test('release the loading task on success, rejected load and failed page read', async () => {
  const a = setup();
  assert.equal(await a.run(doc => doc.numPages), 2);
  await assert.rejects(a.run(() => { throw Error('page'); }), /page/);
  assert.deepEqual(a.counts, { opened: 2, closed: 2 });
  const b = setup(Promise.reject(Error('broken PDF')));
  await assert.rejects(b.run(() => 0), /broken PDF/);
  assert.equal(b.counts.closed, 1);
});

test('deadline tears down even a stalled load and ignores late success', async () => {
  let resolve;
  const a = setup(new Promise(r => { resolve = r; }));
  let reads = 0;
  assert.equal(await raceWithTimeout(signal => a.run(() => ++reads, signal), 5, 'skip'), 'skip');
  assert.equal(a.counts.closed, 1);
  resolve({});
  await new Promise(r => setImmediate(r));
  assert.equal(reads, 0);
  assert.equal(a.counts.closed, 1);
});

test('outer cancellation closes active passes once and prevents opening late passes', async () => {
  const a = setup();
  const controller = new AbortController();
  const { signal } = controller;
  const pending = raceWithTimeout(s => a.run(() => new Promise(() => {}), s), 60000, [], signal);
  await Promise.resolve();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(a.run(() => 0, signal), { name: 'AbortError' });
  assert.deepEqual(a.counts, { opened: 1, closed: 1 });
});

test('PDF static rendering waits for both resource pools once, propagating failed loads',async()=>{
  const {waitForPdfObjects}=await import('../build/pdf-static.mjs');
  const calls=[];
  const pool=name=>({has:id=>id==='ready',get(id,resolve,reject){calls.push({name,id,resolve,reject});}});
  const list={fnArray:[0,1,1],argsArray:[null,['g_font','local','ready'],['local']]};
  let done=false;
  const work=waitForPdfObjects(list,1,pool('common'),pool('page')).then(()=>{done=true;});
  assert.deepEqual(calls.map(c=>[c.name,c.id]),[['common','g_font'],['page','local']]);
  calls[1].resolve();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(done,false);
  calls[0].resolve();
  await work;
  assert.equal(done,true);
  const failed=waitForPdfObjects(list,1,pool('common'),pool('page'));
  calls[2].reject(new Error('font disposed'));
  await assert.rejects(failed,/font disposed/);
});

test('pinned PDF.js static export keeps display layers and fails closed on source drift',async()=>{
  const {patchPdfStatic}=await import('../build/pdf-static.mjs');
  const source=readFileSync(new URL('../node_modules/pdfjs-dist/build/pdf.mjs',import.meta.url),'utf8');
  const patched=patchPdfStatic(source);
  assert.match(patched,/!this\.operatorList\.lastChunk\) return/);
  assert.match(patched,/useRequestAnimationFrame: !intentPrint && partialFrames/);
  assert.match(patched,/intent = "display"/);
  assert.throws(()=>patchPdfStatic(patched),/expected one/);
  assert.throws(()=>patchPdfStatic(source+source),/expected one/);
});

test('white PDF export requests an opaque readback canvas before PDF.js takes ownership',()=>{
  const code=readFileSync(new URL('../lib/sidepanel/pdf-extractor.js',import.meta.url),'utf8');
  const render=code.split('async function renderPageCanvas(page) {')[1].split('async function renderTablePages')[0];
  assert.match(render,/canvas\.getContext\('2d', \{ alpha: false, willReadFrequently: true \}\)/);
  assert.ok(render.indexOf('canvas.getContext') < render.indexOf('page.render('));
  assert.match(render,/ctx\.fillStyle = '#ffffff'/);
});
