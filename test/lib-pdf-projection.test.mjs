import { test } from 'node:test';
import assert from 'node:assert/strict';
globalThis.chrome = { runtime: {getURL: p => p} };
const {projectTables, uncertainTable} = await import('../lib/sidepanel/pdf-table-repair.js');
const item=(str,x,y,height=10)=>({str,transform:[height,0,0,height,x,y],height,width:str.length*height*.5});
const text = '|Name|Score|Cost|\n|---|---|---|\n|First|18|2.3 · 10|\n|Second|19|4.5 × 10|\n\n<sup>18</sup> <sup>−2</sup>\n\nFootnote';
const glyphs = [
  item('First',10,90),item('18',100,90),item('2.3 · 10',150,90),item('18',190,94,7),
  item('Second',10,75),item('19',100,75),item('4.5 × 10',150,75),item('−2',190,79,7)
];
test('recover detached powers by baseline, horizontal adjacency and exact ordered exponents',()=>{
  const out=projectTables(text,glyphs);
  assert.equal(out,'|Name|Score|Cost|\n|---|---|---|\n|First|18|2.3 · 10<sup>18</sup>|\n|Second|19|4.5 × 10<sup>−2</sup>|\n\nFootnote');
  assert.ok(uncertainTable(text));
  assert.ok(!uncertainTable(out));
  assert.equal(projectTables(out,glyphs),out);
});
test('missing, conflicting, detached or ambiguous geometry keeps original data with warning',()=>{
  for(const runs of [glyphs.slice(0,-1),[...glyphs,item('18',190,94,7)],
    [...glyphs.slice(0,-1),item('2',190,79,7)],[...glyphs.slice(0,-1),item('−2',230,79,7)]]) {
    assert.equal(projectTables(text,runs),text);
  }
  const code = '```\n'+text+'\n```';
  assert.equal(projectTables(code,glyphs),code);
});
const flat = '||Count|Rate|\n|---|---|---|\n|Group Alpha Beta Gamma Delta|1 2 3 4|1.2 3.4 5.6 7.8|';
const rows = [item('Group',30,180),...['Alpha','Beta','Gamma','Delta'].flatMap((s,i)=>[
  item(s,30,165-i*15),item(String(i+1),140,165-i*15),item(['1.2','3.4','5.6','7.8'][i],230,165-i*15)
])];
test('split collapsed borderless columns while preserving empty cells and independent surrounding text',()=>{
  const result=projectTables(flat,rows);
  assert.equal(result,'||Count|Rate|\n|---|---|---|\n|Group|||\n|Alpha|1|1.2|\n|Beta|2|3.4|\n|Gamma|3|5.6|\n|Delta|4|7.8|');
  assert.ok(uncertainTable(flat));
  assert.ok(!uncertainTable(result));
  assert.equal(projectTables(flat,rows.slice(1)),flat);
  assert.equal(projectTables(flat,[...rows,item('Beta',30,150)]),flat);
  assert.equal(projectTables(flat.replace('3.4','3.5'),rows),flat.replace('3.4','3.5'));
});
