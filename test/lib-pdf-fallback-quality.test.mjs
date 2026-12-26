import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

globalThis.chrome = { runtime: { getURL: p => 'chrome-extension://test/' + p } };
globalThis.Worker = class {
  addEventListener(name, fn) { this[name] = fn; }
  postMessage({ requestId }) {
    this.message({data: {requestId, ok:true, result:{
      pdfType:'TextBased', hasEncodingIssues:true, pageCount:3
    }}});
  }
};
const { extractPdfContent } = await import('../lib/sidepanel/pdf-extractor.js');

test('missing glyphs can leave zero replacement characters: preserve the inspector warning', async () => {
  const r = await extractPdfContent('AQID', {extractOutline:false, _extractText:async()=>({
    text:'[Page 1]\n2024, 10\n[Page 3]\nMore numbers', numPages:3, wasCapped:false
  })});
  assert.ok(r.hasEncodingIssues);
  assert.ok(r.coverage.uncertain);
  assert.match(r.text, /Incomplete page mapping/);
});

test('the entire pinned packed CMap set and notice ship together', () => {
  const source = new URL('../node_modules/pdfjs-dist/cmaps/', import.meta.url);
  const packaged = new URL('../lib/vendor/cmaps/', import.meta.url);
  const files = readdirSync(source).filter(f => f.endsWith('.bcmap') || f === 'LICENSE');
  assert.ok(files.includes('Adobe-GB1-UCS2.bcmap') && files.includes('LICENSE'));
  assert.deepEqual(readdirSync(packaged).sort(), files.sort());
  for (const name of files) assert.deepEqual(readFileSync(new URL(name,packaged)),readFileSync(new URL(name,source)),name);
});

test('replace only heavily damaged, physically isolated pages with CJK gains and intact numbers', async () => {
  const { layoutPlan, repairPages } = await import('../lib/sidepanel/pdf-prose.js');
  const bad = '[Page 1]\n\n'+'�'.repeat(40)+' 12.5';
  const good = '正常中文'.repeat(10)+' 12.5';
  const original = bad+'\n\n[Page 2]\n\nKeep this page';
  const run = (replacement, text=original) => repairPages(text,layoutPlan(text,{},5000,2),
    {numPages:2,getPage:async()=>({getTextContent:async()=>({items:[]}),cleanup(){}})},
    {},new AbortController().signal,{},()=>replacement);
  assert.equal(await run(good),original.replace('�'.repeat(40)+' 12.5',good));
  for (const rejected of ['少字',good.replace('12.5','1.25'),good+'�'.repeat(25)]) {
    assert.equal(await run(rejected),original);
  }
  assert.equal(await run(good,bad),bad);
});

test('truncation and missing page warnings coexist in stored text', async () => {
  const r = await extractPdfContent('AQID', {maxChars:500,extractOutline:false,_extractText:async()=>({
    text:'[Page 1]\n\n'+'x'.repeat(450)+'\n\n[Page 3]\n\ny',numPages:6,wasCapped:true
  })});
  assert.match(r.text,/Incomplete page mapping/);
  assert.match(r.text,/Partial PDF/);
});

test('do not flatten a table or replace a page spanning a gap to correct encoding', async () => {
  const { layoutPlan } = await import('../lib/sidepanel/pdf-prose.js');
  const bad = '[Page 1]\n\n'+'�'.repeat(40);
  for (const text of [bad+'\n\n|A|B|\n|---|---|\n|12|34|',bad+'\n\n[Page 3]\n\nOK']) {
    assert.ok(!layoutPlan(text,{},5000,1).some(p=>p.recover));
  }
});

test('recovery preserves sign, unit, exponent and value ownership', async () => {
  const { layoutPlan, repairPages } = await import('../lib/sidepanel/pdf-prose.js');
  const run = (a,b) => {
    const input='[Page 1]\n\n'+'�'.repeat(48)+'\n'+a;
    return repairPages(input,layoutPlan(input,{},5000,1),{numPages:1,getPage:async()=>({
      getTextContent:async()=>({items:[]}),cleanup(){}})}, {},new AbortController().signal,{},()=>'中文'.repeat(24)+'\n'+b);
  };
  for (const [a,b] of [['A -12.5% B 7','A 12.5% B 7'],['A -12.5% B 7','A -12.5 B 7'],
    ['A 7 B 8','A 8 B 7'], ['A 7 B 8','B 7 A 8'], ['dose 4 mg','dose 4 g'],
    ['scale 2 × 10⁻³','scale 2 × 10³'],['A 10 kPa','A 10 Pa']]) {
    assert.ok((await run(a,b)).includes('�'),b);
  }
  assert.ok(!(await run('A -12.5% B 7','A -12.5% B 7')).includes('�'));
});

test('align index entries to their printed page on the same baseline', async () => {
  const {reconstructPageText}=await import('../lib/sidepanel/pdf-extractor.js');
  const items=['目录','4.3.1','4.3.2','4.3.3','4.3.4'].flatMap((s,i)=>
    (i?[s,'无线通信',String(57+i)]:[s]).map((str,j)=>({str,width:30,height:10,transform:[10,0,0,10,[60,145,500][j],740-i*18]})));
  assert.match(reconstructPageText(items),/4\.3\.2 无线通信 59/);
});

test('bare identifiers do not consume unit-bearing values, and directory rows stay paired',async()=>{
  const {layoutPlan,repairPages}=await import('../lib/sidepanel/pdf-prose.js');
  const attempt=async (old,next)=>{
    const text='[Page 1]\n\n'+'�'.repeat(40)+'\n'+old;
    const doc={numPages:1,getPage:async()=>({getTextContent:async()=>({items:[]}),cleanup(){}})};
    return repairPages(text,layoutPlan(text,{},5000,1),doc,{},new AbortController().signal,{},()=> '中文'.repeat(25)+'\n'+next);
  };
  assert.ok(!(await attempt('Device32\nClock 32 kHz','Clock 32 kHz\nDevice32')).includes('�'));
  assert.ok((await attempt('4.2 温度 57\n4.3 电流 58','4.2 温度 58\n4.3 电流 57')).includes('�'));
  assert.ok((await attempt('A 1 B 2 �','A 2 B 1')).includes('�'));
});

async function recoverRegion(source, candidate, limit=5000) {
  const {layoutPlan,repairPages}=await import('../lib/sidepanel/pdf-prose.js');
  const input='[Page 1]\n\n'+source+'\n\n[Page 2]\n\nKeep this page';
  const doc={numPages:2,getPage:async()=>({getTextContent:async()=>({items:[]}),cleanup(){}})};
  const progress={};
  const output=await repairPages(input,layoutPlan(input,{},limit,2),doc,{},new AbortController().signal,progress,()=>candidate);
  return {input,output,stats:progress.stats};
}

test('quarantine a value conflict without discarding independently decoded Chinese prose',async()=>{
  const prose='芯片上电后需要等待电源轨稳定。复位引脚应保持低电平。';
  for (const wrong of ['A 12.5% B 7','A -12.5 B 7','A 7 B -12.5%','B -12.5% A 7','A -12.5% B 70']) {
    const source='�'.repeat(40)+'\nA -12.5% B 7';
    const {output,stats}=await recoverRegion(source,prose+'\n测量结果 '+wrong);
    assert.ok(output.includes(prose));
    assert.ok(output.includes(source));
    assert.ok(!output.includes('测量结果 '+wrong));
    assert.equal(stats.partial,1);
    assert.ok(output.endsWith('[Page 2]\n\nKeep this page'));
  }
});

test('do not import unsupported numbers, page anchors, markup or detached diagram values',async()=>{
  const source='�'.repeat(42)+'\nA -10 mV';
  const prose='模块与外围电路的连接方式如下。请参考引脚说明。';
  const r=await recoverRegion(source,[prose,'引脚 88','规格 -10 V','数据 0x1234','|表格|数值|','裸值 90%'].join('\n'));
  assert.ok(r.output.includes(prose));
  assert.doesNotMatch(r.output,/88|-10 V|1234|表格|90%/);
  for(const bad of [prose+'\n[Page 77]\n危险',prose+'\n�','A -10 V']){
    const {input,output}=await recoverRegion(source,bad);
    assert.equal(output,input);
  }
  const capped=await recoverRegion(source,prose+'\nA -10 V',95);
  assert.equal(capped.input,capped.output);
});

test('recovered directory entries keep the section and printed page together',async()=>{
  const source='�'.repeat(40)+'\n4.1 �� 57\n4.2 �� 58\nA -12.5%';
  const candidate='通信模块技术手册的目录和引用页码。\n4.1 接收器的工作模式 57\n4.2 发射器特性 57\nA 12.5%';
  const {output}=await recoverRegion(source,candidate);
  assert.match(output,/4\.1 接收器的工作模式 57/);
  assert.doesNotMatch(output,/发射器特性 57/);
});

test('supplemental excerpts keep exact device identifiers and mask ambiguous quantities and unsupported units',async()=>{
  const source='�'.repeat(54)+'\nMCU32-X 42\nDensity 12 ppm\n10 MHz\n10 MHz';
  const prose='模块可配置多个工作模式。电源应保持稳定。';
  const candidate=prose+'\nMCU32-X 系列芯片采用外部时钟 88 MHz\nMCU32-Y 模组的供电范围为 300 mV\n参考浓度为标准值 Density 12 ppb\n当前采样速率为 10 MHz';
  const {output}=await recoverRegion(source,candidate);
  const body=output.split('source.]').at(-1);
  assert.ok(body.includes(prose));
  assert.match(body,/MCU32-X/);
  assert.doesNotMatch(body,/88|MCU32-Y|300|ppb|10 MHz/);
  assert.ok(output.includes(source));
});

test('partial recovery never reaches over a gap, a fence or an original Markdown table',async()=>{
  const source='�'.repeat(45)+'\nA -12.5%';
  const text='正常的中文段落应该保留在原来页面。\nA 12.5%';
  for(const part of [source+'\n|a|b|\n|---|---|\n|1|2|',source+'\n~~~\nA B C\n~~~']){
    const {input,output}=await recoverRegion(part,text);
    assert.equal(input,output);
  }
});

test('whole and partial recovery bind each visible Chinese field to its value and unit',async()=>{
  const prose='模块上电后应等待供电稳定。以下是测量结果的详细说明和操作注意事项。';
  for(const [a,b] of [
    ['上限 12 下限 7','下限 12 上限 7'],
    ['甲组 30 乙组 20','乙组 30 甲组 20'],
    ['温度 20 摄氏度','温度 20 华氏度'],
    ['负载 5 毫克','负载 5 千克'],
    ['浓度 2 毫克/升','浓度 2 毫克/毫升'],
    ['电压 3 电压 5','电压 3 电流 5'],
    ['上限 5 下限 5','下限 5 上限 5'],
    ['上限 12\n下限 7','上限 7\n下限 12'],
    ['上限\n12\n下限\n7','下限\n12\n上限\n7'],
  ]) for (const partial of [false,true]) {
    const source='�'.repeat(48)+'\n'+a+(partial?'\nB -9%':'');
    const {output}=await recoverRegion(source,prose+'\n'+b+(partial?'\nB 9%':''));
    assert.ok(output.includes(a),a);
    assert.ok(!output.includes(b),b);
    assert.ok(output.includes(prose));
  }
  const good=await recoverRegion('�'.repeat(40)+'\n上限：12 毫克 下限：7 毫克',prose+'\n上限: 12 毫克 下限: 7 毫克');
  assert.equal(good.stats.recovered,1);
});

test('context compaction preserves every readable character and structural region',async()=>{
  const { compactRecoveryContext }=await import('../lib/sidepanel/pdf-prose.js');
  const grid='|乱码���|值|\n|---|---|\n|���|7.2|';
  const code='~~~\n���\n[Page 2]\n���\n~~~\n`���`';
  const raw='[Page 1]\n��� -1.2 × 10⁻³ mV �� 7%\n'+grid+'\n'+code+'\n����温度 12';
  const result=compactRecoveryContext(raw);
  assert.equal(result,'[Page 1]\n� -1.2 × 10⁻³ mV � 7%\n'+grid+'\n'+code+'\n�温度 12');
  assert.equal(compactRecoveryContext(result),result);
});

test('distinct partial pages share one explanation and retain separate warnings',async()=>{
  const {layoutPlan,repairPages}=await import('../lib/sidepanel/pdf-prose.js');
  const raw=[1,2].map(n=>'[Page '+n+']\n'+'�'.repeat(36)+'\nA -7%\n\n').join('');
  const doc={numPages:2,getPage:async()=>({getTextContent:async()=>({items:[]}),cleanup(){}})};
  const prose='模块上电后应等待供电稳定。以下是测量结果和完整的操作说明。';
  const output=await repairPages(raw,layoutPlan(raw,{},5000,2),doc,{},new AbortController().signal,{},()=>prose+'\nA 7%');
  assert.equal(output.match(/Partial text recovery:/g)?.length,2);
  assert.equal(output.match(/omitted spans/g)?.length,1);
  assert.equal(output.match(/A -7%/g)?.length,2);
  assert.doesNotMatch(output,/A 7%/);
});

test('whole-page recovery cannot erase a readable warning, heading or condition',async()=>{
  const prose='本设备在正常使用过程中应保持良好通风状态';
  const candidate=prose+'\n电压 12 V';
  for(const warning of ['严禁带电操作','Disconnect power before servicing.','## 操作限制','仅限室内使用','Do not start','不可']) {
    for(const gap of ['\n',' ']) {
      const source=warning+gap+'�'.repeat(20)+'\n电压 12 V';
      const {output,stats}=await recoverRegion(source,candidate);
      assert.ok(output.includes(source),warning);
      assert.equal(stats.recovered||0,0);
      assert.ok(output.includes(prose));
      assert.ok(output.endsWith('[Page 2]\n\nKeep this page'));
    }
  }
});

test('count repeated warnings and tolerate line wraps and formatting when nothing is lost',async()=>{
  const prose='本设备在正常使用过程中应保持良好通风状态';
  const warning='断开电源后操作';
  const source=warning+'\n'+'�'.repeat(20)+'\n'+warning;
  const r=await recoverRegion(source,warning+'\n'+prose);
  assert.ok(r.output.includes(source));
  const good=await recoverRegion('## '+warning+'\n**Indoor use only**\n'+'�'.repeat(20),
    '断开 电源后操作\nIndoor use\nonly\n'+prose);
  assert.equal(good.stats.recovered,1);
  assert.ok(!good.output.includes('�'));
});

test('a label inside a longer word is not a replacement for a standalone warning',async()=>{
  const source='STOP\n'+'�'.repeat(20);
  const {output}=await recoverRegion(source,'STOPPER\n模块上电后请等待稳定，再打开外部开关。');
  assert.ok(output.includes(source));
});

test('when a warning would disappear and no spare budget remains preserve the original pages',async()=>{
  const source='禁止操作\n'+'�'.repeat(24);
  const {input,output}=await recoverRegion(source,'设备在使用时请保证通风良好，避免高温环境。',64);
  assert.equal(output,input);
});
