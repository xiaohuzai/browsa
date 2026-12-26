import { test } from 'node:test';
import assert from 'node:assert/strict';
globalThis.chrome = { runtime: { getURL: p => 'chrome-extension://test/' + p } };
const { repairSplitHeaders, repairRuledTable, suspectPages } = await import('../lib/sidepanel/pdf-table-repair.js');

const split = [
  '||最小|最大||下四分|上四分|异常值检|',
  '|---|---|---|---|---|---|---|',
  '|特征名称|值|值|均值|位|位|测结果|',
  '|冻结温度/℃|-40|-10|-24. 9|-30|-15|无异常值|',
  '|抗剪强度/kPa 注：保留 1. 5 IQR。|9. 6|232. 2|99. 6|52. 365|130. 395|无异常值|'
].join('\n');

const centered = [['特征名称',0,100],['最小',50,107],['值',50,93],['最大',80,107],
  ['值',80,93],['均值',110,100],['下四分',145,107],['位',145,93],
  ['上四分',185,107],['位',185,93],['异常值检',230,107],['测结果',230,93]]
  .map(([str,x,y])=>({str,width:8,height:8,transform:[8,0,0,8,x,y]}));

test('without centered labels keep the first data row intact',()=>{
  assert.equal(repairSplitHeaders(split),split);
  const rows=centered.map(t=>({...t,transform:[8,0,0,8,t.transform[4],t.transform[5]===100?93:t.transform[5]]}));
  assert.equal(repairSplitHeaders(split,rows),split);
});

test('join complementary Han headers and keep notes out of the numeric grid', () => {
  const fixed = repairSplitHeaders(split,centered);
  assert.equal(fixed, [
    '|特征名称|最小值|最大值|均值|下四分位|上四分位|异常值检测结果|',
    '|---|---|---|---|---|---|---|',
    '|冻结温度/℃|-40|-10|-24.9|-30|-15|无异常值|',
    '|抗剪强度/kPa|9.6|232.2|99.6|52.365|130.395|无异常值|',
    '', '注：保留 1. 5 IQR。'
  ].join('\n'));
  assert.equal(repairSplitHeaders(fixed,centered), fixed);
});

test('reject grouped headers, ragged tables, code, and non-numeric body rows', () => {
  for (const sample of [split.replace('||最小','|项目|最小'), split.replace('|-40|','|'),
    split.replace('|-40|-10|-24. 9|-30|-15|','|a|b|c|d|e|'), '```md\n'+split+'\n```']) {
    assert.equal(repairSplitHeaders(sample,centered), sample);
  }
});

// Coordinates are synthetic. The inspector combined rows by column, swallowed
// prose, and emitted the final column as paragraphs outside the table.
const broken = [
  '[Page 3]', '|State|T₀|N|', '|---|---|---|',
  '|Solid Liquid|5.80 5.69|8.05 × 10<sup>23</sup> 3.81 × 10<sup>26</sup>|',
  '|Body text after the table.||Further discussion.|', '', '*W*, eV', '',
  '1.28 × 10<sup>−4</sup>', '2.72 × 10<sup>−5</sup>', 'Fig. 3 intact'
].join('\n');
function item(str, x, y, height = 10) {
  return { str, transform: [height, 0, 0, height, x, y], height, width: str.length * height * .45 };
}
const items = [item('State', 10, 88), item('T0', 110, 88), item('N', 210, 88), item('W, eV', 310, 88)];
for (const [y, name, t, n, e, w, power] of [[66,'Solid','5.80','8.05','23','1.28','−4'],[46,'Liquid','5.69','3.81','26','2.72','−5']]) {
  items.push(item(name,10,y), item(t,110,y), item(n+' × 10',210,y), item(e,246,y+4,7),
    item(w+' × 10',310,y), item(power,346,y+4,7));
}
const OPS = { constructPath: 91, stroke: 20, transform: 12 };
const path = [
  ...[100,80,35].flatMap(y => [0,0,y,1,400,y]),
  ...[100,200,300].flatMap(x => [0,x,100,1,x,35])
];
const ops = { fnArray: [91], argsArray: [[20, [new Float32Array(path)]]] };
const fix = (text, runs = items, list = ops) => repairRuledTable(text, runs, list, OPS);

test('recover rows, detached column and signed raised exponents without losing prose', () => {
  assert.deepEqual(suspectPages(broken, [2,3]), [3]);
  const fixed = fix(broken);
  assert.equal(fixed, [
    '[Page 3]', '|State|T₀|N|*W*, eV|', '|---|---|---|---|',
    '|Solid|5.80|8.05 × 10<sup>23</sup>|1.28 × 10<sup>−4</sup>|',
    '|Liquid|5.69|3.81 × 10<sup>26</sup>|2.72 × 10<sup>−5</sup>|',
    '', 'Body text after the table. Further discussion.', '', 'Fig. 3 intact'
  ].join('\n'));
  assert.equal(fix(fixed), fixed);
  assert.equal(fix(broken.replace('10<sup>23</sup>','1023')), fixed);
});

test('abstain on ambiguous, missing or contradictory evidence', () => {
  for (const text of [broken.replace('5.80','5.81'), broken.replace('−4','4'),
    broken.replace('W','X'), broken.replace('Solid','Other'), broken.replace('23','24')]) {
    assert.equal(fix(text), text);
  }
  assert.equal(fix(broken, items.slice(0,-1)), broken);
  assert.equal(fix(broken, items, { fnArray: [], argsArray: [] }), broken);
  assert.equal(fix(broken, items.map(t => t.str === '23' ? item('23',246,66) : t)), broken);
  assert.deepEqual(suspectPages(broken, [2]), []);
});

test('reject duplicate grids, transformed coordinates and misaligned rows', () => {
  const duplicate = { fnArray: [91, 91], argsArray: [...ops.argsArray, ...ops.argsArray] };
  assert.equal(fix(broken, items, duplicate), broken);
  const moved = { fnArray: [12,91], argsArray: [[1,0,0,1,53,20], ...ops.argsArray] };
  assert.equal(fix(broken, items, moved), broken);
  assert.equal(fix(broken, items.map(t => t.str === '5.69' ? item('5.69',110,66) : t)), broken);
  const ambiguous = broken.replace('5.80 5.69','1 23');
  const runs = items.map(t => t.str === '5.80' ? item('12',110,66) : t.str === '5.69' ? item('3',110,46) : t);
  assert.equal(fix(ambiguous, runs), ambiguous);
});

test('repair two split tables independently while preserving surrounding text', () => {
  const normal = '|Name|Min|Max|\n|---|---|---|\n|Version 2. 0|3|4|';
  const fixed = repairSplitHeaders(split,centered);
  assert.equal(repairSplitHeaders([split,normal,split].join('\n\n'),centered), [fixed,normal,fixed].join('\n\n'));
  assert.deepEqual(suspectPages(normal, [1]), []);
});

test('a repeated categorical value is a record, with or without extra groups', () => {
  for (const columns of [2,4]) {
    const input = [['',...'甲乙丙丁'.slice(0,columns).split('').map(s=>s+'组')],
      Array(columns+1).fill('---'),['基线',...Array(columns).fill('无')],
      ['复查',...Array(columns).fill('12')],['终点',...Array(columns).fill('15')]]
      .map(r=>'|'+r.join('|')+'|').join('\n');
    assert.equal(repairSplitHeaders(input),input);
  }
});

test('a repaired header does not suppress a different ruled table on the same page',async()=>{
  const {layoutPlan,repairPages}=await import('../lib/sidepanel/pdf-prose.js');
  const above=centered.map(t=>({...t,transform:[8,0,0,8,t.transform[4],t.transform[5]+200]}));
  const text=broken.replace('[Page 3]', '[Page 3]\n'+split+'\n\nText between tables.');
  const selected=layoutPlan(text,{pagesWithTables:[3]},5000,3);
  const doc={numPages:3,getPage:async()=>({
    view:[0,0,400,500],getTextContent:async()=>({items:[...above,...items]}),getOperatorList:async()=>ops,cleanup(){}
  })};
  const progress={};
  const output=await repairPages(text,selected,doc,OPS,new AbortController().signal,progress);
  assert.equal(progress.stats.failed,0);
  assert.equal(output,fix(broken).replace('[Page 3]','[Page 3]\n'+repairSplitHeaders(split,above)+'\n\nText between tables.'));
});
