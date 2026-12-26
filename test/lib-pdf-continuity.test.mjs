import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
globalThis.chrome = { runtime: { getURL: p => 'chrome-extension://test/' + p } };
const { restoreMarkers, boundaryPages, edgeEvidence, joinPages, sectionIndex } =
  await import('../lib/sidepanel/pdf-continuity.js');
const { normalizePageMarkers, flattenOutline } = await import('../lib/sidepanel/pdf-extractor.js');
const { initSync, processPdf } = await import('../lib/vendor/pdf_inspector_wasm.js');
const read = p => readFileSync(new URL(p,import.meta.url));
initSync({module:read('../lib/vendor/pdf_inspector_wasm_bg.wasm')});
const bytes = new Uint8Array(read('fixtures/pdf/probe.pdf'));
const parse = pages => processPdf(bytes,{profile:'fidelity',includePageMarkers:true,pages});

test('recover missing physical anchors in a real mixed inspector result only with matching text', () => {
  const raw = parse();
  const fixed = normalizePageMarkers(restoreMarkers(raw, n => parse([n]).markdown));
  assert.deepEqual(fixed.match(/^\[Page \d+\]$/gm),[1,2,3,4].map(n=>'[Page '+n+']'));
  assert.match(fixed,/Gamma[^\n]*\n+\[Page 2\]\n+\|Sample/);
  assert.match(fixed,/\[Page 3\]\n+\[Image-only page\]\n+\[Page 4\]/);
  assert.equal(restoreMarkers(raw, ()=>'unrelated'),raw.markdown);
  assert.equal(restoreMarkers(raw, ()=>{throw Error('decode');}),raw.markdown);
  let calls = 0;
  assert.equal(restoreMarkers({...raw,pageCount:800},()=>{ calls++; }),raw.markdown);
  assert.equal(calls,0);
});

const header = '|Sample|Min|Max|\n|---|---|---|';
const a = header+'\n|Alpha|1|2|\n|Beta|3|4|';
const b = header+'\n|Gamma|5|6|\n|Delta|7|8|';
const text = '[Page 1]\n\n'+a+'\n\n[Page 2]\n\n'+b+'\n\nFinal note.';
const run = (str,x,y) => ({str,transform:[10,0,0,10,x,y],width:str.length*5});
const edge = items => edgeEvidence(items,[0,0,600,800]);
function evidence(table,y,delta=0) {
  return edge(table.split('\n').filter((_,i)=>i!==1).flatMap((line,i) =>
    line.slice(1,-1).split('|').map((s,j)=>run(s,50+j*150+delta,y-i*25))));
}
const edges = new Map([[1,evidence(a,120)],[2,evidence(b,720)]]);
test('one table, one header, preserved cells and a source page per row', () => {
  const out = joinPages(text,edges);
  assert.equal(out.match(/Sample/g).length,1);
  assert.match(out,/\|Sample\|Min\|Max\|Source page\|/);
  assert.match(out,/\|Beta\|3\|4\|1\|\n\|Gamma\|5\|6\|2\|/);
  assert.match(out,/\[Page 2\]\n\nFinal note\.$/);
  assert.equal(joinPages(out,edges),out);
});
test('independent tables, notes, incompatible coordinates and skipped pages stay separate', () => {
  for(const input of [text.replace(b,'Table 2. New series\n\n'+b),text.replace(a,a+'\n\nNote: complete.'),
    text.replace('[Page 2]','[Page 3]'),text.replace(b,b.replace('Max','Total')),text.replace(b,a)]) {
    assert.equal(joinPages(input,edges),input);
  }
  for(const second of [evidence(b,720,45),evidence(b,380),undefined]) {
    assert.equal(joinPages(text,new Map([[1,edges.get(1)],[2,second]])),text);
  }
});
test('join physically adjacent wrap with page range, never swallow a new section', () => {
  const left='The instrument recorded the', right='temperature of the room.';
  const source='[Page 1]\n\n'+left+'\n\n[Page 2]\n\n'+right;
  const evidence = new Map([[1,edge([run(left,45,50)])],[2,edge([run(right,45,740)])]]);
  assert.deepEqual([...boundaryPages(source)], [1,2]);
  assert.match(joinPages(source,evidence),/\[pp\. 1–2\] The instrument recorded the temperature of the room\.\n\n\[Page 2\]/);
  for(const s of [source.replace(right,'## Results'),source.replace(left,left+'.'),source.replace(right,'- '+right)]) {
    assert.equal(joinPages(s,evidence),s);
  }
  assert.equal(joinPages(source,new Map()),source);
});
test('numbered section navigation uses physical pages, ignores formulas and code', () => {
  const s='[Page 1]\n### 0 引言\n## x + y\n[Page 2]\n## 1 方法\n### 1.1 数据\n```\n# 2 Fake\n```\n[Page 3]\n## 2 结论';
  assert.deepEqual(sectionIndex(s).map(e=>[e.title,e.page,e.level]),[
    ['0 引言',1,1],['1 方法',2,1],['1.1 数据',2,2],['2 结论',3,1]]);
  assert.deepEqual(sectionIndex(s.replace('[Page 2]','[Page 1]')),[]);
});
test('bookmark destinations support zero-based integers and reject out-of-range refs', async () => {
  const doc={numPages:2,getPageIndex:async()=>-1};
  const list=await flattenOutline(doc,[0,1,2,{}].map((ref,i)=>({title:'Section '+i,dest:[ref]})));
  assert.deepEqual(list.map(e=>e.page),[1,2,null,null]);
});

test('three-page table checks both seams, leaves all anchors and row origins intact', () => {
  const middle = edge([
    run('Sample',50,720),run('Min',200,720),run('Max',350,720),
    run('Gamma',50,695),run('5',200,695),run('6',350,695),
    run('Delta',50,60),run('7',200,60),run('8',350,60)
  ]);
  const c = header+'\n|Eta|9|10|\n|Theta|11|12|';
  const input = text.replace('Final note.', '[Page 3]\n\n'+c);
  const out = joinPages(input,new Map([[1,edges.get(1)],[2,middle],[3,evidence(c,720)]]));
  assert.equal(out.match(/Sample/g).length,1);
  assert.match(out,/\|Delta\|7\|8\|2\|\n\|Eta\|9\|10\|3\|/);
  assert.deepEqual(out.match(/^\[Page \d+\]$/gm),['[Page 1]','[Page 2]','[Page 3]']);
});

test('only the continuation sentence moves and bibliography entries remain independent', () => {
  const prev = '这项研究为实际应用开辟了一条新的';
  const next = '可行路径。此外还需更多实验。';
  const input = '[Page 1]\n\n'+prev+'\n\n[Page 2]\n\n'+next;
  const geo = new Map([[1,edge([run(prev,50,60)])],[2,edge([run(next,50,720)])]]);
  assert.equal(joinPages(input,geo),'[Page 1]\n\n[pp. 1–2] '+prev+'可行路径。\n\n[Page 2]\n\n此外还需更多实验。');
  assert.equal(boundaryPages('[Page 1]\n［19］ Authors and title\n[Page 2]\ncontinued reference').size,0);
  assert.equal(boundaryPages('```\n'+input+'\n```').size,0);
});

test('Chinese chapter numbering works without bookmarks and navigation requires several pages', () => {
  const input = '[Page 1]\n# 第一章 概述\n[Page 2]\n## 第二章 实验\n[Page 3]\n# 第三章 结论';
  assert.deepEqual(sectionIndex(input).map(e=>e.page),[1,2,3]);
  assert.deepEqual(sectionIndex(input.replace('[Page 2]','[Page 4]')),[]);
  assert.deepEqual(sectionIndex(input.replace(/\[Page [23]\]/g,'')),[]);
});

test('furniture votes preserve repeated headers, numeric rows and scan placeholders', async () => {
  const { stripMarkdownPageFurniture } = await import('../lib/sidepanel/pdf-extractor.js');
  const raw = [1,2,3,4].map(n=>'<!-- Page '+n+' -->\n'+header+'\n|Sensor '+n+'|1|2|\n').join('');
  assert.equal(stripMarkdownPageFurniture(raw),raw);
  const scans = [1,2,3,4].map(n=>'<!-- Page '+n+' -->\n[Image-only page]\n').join('');
  assert.equal(stripMarkdownPageFurniture(scans),scans);
});

test('incomplete page evidence never creates an index, nested bookmarks share a global cap', async () => {
  const input = '[Page 1]\n# 1 Intro\n[Page 2]\n# 2 Review\n[Page 3]\n# 3 Discussion';
  assert.deepEqual(sectionIndex(input,4),[]);
  const many = Array.from({length:140},(_,i)=>({title:'Section '+i, dest:[0]}));
  assert.equal((await flattenOutline({numPages:1},[{title:'Root',items:many}])).length,120);
});

test('a matching left-column tail is not the last reading region if right-column prose remains', () => {
  const a='This increasing of', b='over the most recent frames.';
  const input='[Page 4]\n\n'+a+'\n\n[Page 5]\n\n'+b;
  const geo = new Map([[4,edge([run(a,50,60),run('the running average of the cost',325,60)])],[5,edge([run(b,50,740)])]]);
  assert.equal(joinPages(input,geo),input);
  for (const t of ['translates to','if h then return h(func, unpack(arg)) else']) {
    const code = '[Page 1]\n'+t+'\n[Page 2]\nlocal f; f = function () ... end';
    assert.equal(boundaryPages(code).size,0);
  }
});

test('coverage distinguishes a trailing empty marker, a gap and a partial last page', async () => {
  const { pageCoverage } = await import('../lib/sidepanel/pdf-continuity.js');
  assert.deepEqual(pageCoverage('[Page 1]\ntext\n[Page 3]\nfragment\n[Page 4]\n\n[... truncated at 500 chars ...]',9,true),
    { first:1, last:3, marked:2, uncertain:true, truncated:true });
  assert.equal(pageCoverage('[Page 1]\ntext\n[Page 2]\nmore',2,false).uncertain,false);
  assert.equal(pageCoverage('unmapped',8,false).last,null);
});

test('bounded rereads preserve separately verified gaps and stop before starting an over-budget page', () => {
  const input = {pageCount:5,markdown:'<!-- Page 1 -->\n\nA\n\nB\n\n<!-- Page 3 -->\n\nC\n\nD\n\n<!-- Page 5 -->\n\nE'};
  let calls = 0;
  const stats = {};
  const out = restoreMarkers(input,n=>{calls++;return n===1?'wrong':String.fromCharCode(64+n);},stats);
  assert.equal(calls,4);
  assert.match(out,/Page 4/);
  assert.doesNotMatch(out,/Page 2/);
  assert.equal(stats.recovered,1);
  calls=0;
  assert.equal(restoreMarkers(input,()=>{calls++;},{},0),input.markdown);
  assert.equal(calls,0);
});

test('exclude footnotes, stop before numbered questions and preserve abbreviations', () => {
  const seam = (a,b) => {
    const s='[Page 1]\n\n'+a+'\n\n[Page 2]\n\n'+b;
    return joinPages(s,new Map([[1,edge([run(a,45,50)])],[2,edge([run(b,45,740)])]]));
  };
  assert.doesNotMatch(seam('Correspondence to author@example.com','from experience.'),/\[pp\./);
  assert.match(seam('Which weights do we adapt','to maximize performance? 2) Is it optimal?'),/performance\?\n\n\[Page 2\]\n\n2\)/);
  assert.match(seam('We collect data for','each test (e.g. English words). Next.'),/English words\).\n\n\[Page 2\]/);
  assert.deepEqual(sectionIndex('[Page 1]\n## 第三章 甲\n[Page 2]\n## 第二章 乙\n[Page 3]\n## 第一章 丙',3),[]);
});

test('small gaps in medium documents can be verified without a full reread', () => {
  const markdown = Array.from({length:48},(_,i)=> (i===33?'':'<!-- Page '+(i+1)+' -->\n\n')+'Body '+(i+1)).join('\n\n');
  const r = {markdown,pageCount:48};
  const calls=[];
  const out=restoreMarkers(r,n=>{calls.push(n);return 'Body '+n;});
  assert.deepEqual(calls,[33,34]);
  assert.match(out,/Page 34 -->\n\nBody 34/);
});

test('adjacent inline runs are not a neighboring column',()=>{
  const a = 'The generator returns a pseudo-random', b='real number in the range. When called with a number.';
  const s = '[Page 1]\n\n'+a+'\n\n[Page 2]\n\n'+b;
  const seam = x => joinPages(s,new Map([[1,edge([run(a,45,45)])],
    [2,edge([run('real number in the range.',45,740),run('When called with a number.',x,740)])]]));
  assert.match(seam(175),/pseudo-random real number/);
  assert.equal(seam(320),s);
});

test('a caption or unit outside the grid can veto a geometrically valid seam', () => {
  for (const [first,last] of [
    ['Table 1. Temperature in degrees C','Table 2. Pressure in kPa'],
    ['表 1 温度','表 2 压力'],['Unit: kg','Unit: g'],['','Table 3. Pressure'],
    ['Table 1. Temperature','Table 1. Pressure']
  ]) {
    const input=text.replace(a,first+'\n\n'+a).replace('Final note.',last);
    assert.equal(joinPages(input,edges),input);
  }
  const continued=text.replace(a,'Table 1. Data\n\n'+a).replace('Final note.','Table 1. Data (continued)');
  assert.match(joinPages(continued,edges),/Source page/);
});

test('a fenced example blocks its own seam but not unrelated later pages',()=>{
  const marker=String.fromCharCode(96).repeat(3);
  const content='[Page 1]\n'+marker+'\n'+a+'\n\n[Page 2]\n'+b+'\n'+marker+'\n\n[Page 3]\n\n'+a+'\n\n[Page 4]\n\n'+b;
  assert.deepEqual([...boundaryPages(content)],[3,4]);
});

test('numbered table captions survive the repeated furniture filter',async()=>{
  const {stripMarkdownPageFurniture}=await import('../lib/sidepanel/pdf-extractor.js');
  const content=[1,2,3,4].map(n=>'<!-- Page '+n+' -->\nTable '+n+'. Pressure\n'+a+'\n').join('');
  assert.equal(stripMarkdownPageFurniture(content),content);
});

test('Unicode footnote prefixes do not attach to the next page of body text',()=>{
  for (const prefix of ['¹','²','³','⁴','⁰','†','‡','※','①']) {
    const input='[Page 3]\n\n'+prefix+'A note about n-grams\n\n[Page 4]\n\nbalance the results.';
    assert.equal(boundaryPages(input).size,0);
  }
});
