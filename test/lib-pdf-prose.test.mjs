import { test } from 'node:test';
import assert from 'node:assert/strict';
globalThis.chrome = { runtime: { getURL: p => 'chrome-extension://test/' + p } };
const { repairProse } = await import('../lib/sidepanel/pdf-prose.js');
const run = (str,x,y,width=200,size=10) => ({ str, width, height:size, transform:[size,0,0,size,x,y] });
const fix = (text, items=[]) => repairProse(text,items,[0,0,600,800],true);

test('two interleaved prose columns are reordered within their band only', () => {
  const l = ['First column begins.', 'More text is here.', 'Last sentence ends.'];
  const r = ['Other column begins.', 'Second sentence here.', 'Final paragraph ends.'];
  const items = l.flatMap((s,i) => [run(s,50,700-i*15),run(r[i],330,700-i*15)]);
  const text = items.map(t => t.str).join(' ');
  const after = l.join(' ')+'\n\n'+r.join(' ');
  const tail = '\n\n|Name|Value|\n|---|---|\n|A|12|';
  assert.equal(fix(text+tail,items),after+tail);
  assert.equal(fix(after,items),after);
  assert.equal(fix(text+' extra',items),text+' extra');
  assert.equal(fix(text,items.slice(1)),text);
  assert.equal(fix(text,items.map(t=>({...t,width:280}))),text);
});

test('fix Han spacing with line evidence and protect names, units and markup', () => {
  const items = [run('采用机器学',50,600),run('习模型预测。',50,585)];
  assert.equal(fix('采用机器学 习模型预测。',items),'采用机器学习模型预测。');
  assert.equal(fix('本 文 提 出 一 种 方 法。测试 AI 传感器 12 个。'),'本文提出一种方法。测试 AI 传感器 12 个。');
  const keep = '## 赵 娜， 王世旺\n\n北京 上海\n\n|本 文 提 出 一 种|\n\n```\n本 文 提 出 一 种\n```';
  assert.equal(fix(keep,items),keep);
});

test('line-end English fragments require evidence and keep real compound hyphens', () => {
  const items = [run('The computa-',40,520),run('tional cost and real-',40,505),run('time data.',40,490)];
  assert.equal(fix('The computa- tional cost and real- time data.',items),'The computational cost and real-time data.');
  assert.equal(fix('The computa- tional cost.'),'The computa- tional cost.');
  assert.equal(fix('The computa- tional cost.', [items[0],run('tional cost.',330,505)]),'The computa- tional cost.');
  const keep = 'state-of-the-art v1.2 A- B https://a-b.org `computa- tional`';
  assert.equal(fix(keep,items),keep);
});

test('recover raised and lowered digits only when adjacent, smaller, and unambiguous', () => {
  const items = [run('Area x',20,100,32),run('12',52,103,8,8),run('Water H',20,80,38),run('2',58,77,4,8)];
  assert.equal(fix('Area x12 and Water H2O.',items),'Area x<sup>12</sup> and Water H<sub>2</sub>O.');
  for (const t of ['x12','Area x12 and Area x12','Area x²','Area x<sup>12</sup>','|Area x12|','Area x123']) assert.equal(fix(t,items),t);
  for (const item of [run('12',75,103,8,8),run('12',52,100,8,8),run('12',52,103,8,10)]) {
    assert.equal(fix('Area x12',[items[0],item]),'Area x12');
  }
});

test('keep the left heading and return a matching right-column continuation to its paragraph', () => {
  const left = ['介绍第一段研究内容，','说明如何分析数据，','最后得到更加精'];
  const right = ['这是下一段的开头，','本段包含多行内容，','这里是最后一句。'];
  const items = [run('研究背景',50,720,50),run('准的结果。',330,720,55),
    ...left.flatMap((s,i) => [run(s,50,705-i*15),run(right[i],330,705-i*15)])];
  const s = '### 研究背景 准的结果。\n\n' + left.flatMap((l,i) => [l,right[i]]).join(' ');
  const after = '### 研究背景\n\n'+left.join('')+'准的结果。\n\n'+right.join('');
  assert.equal(fix(s,items), after);
  assert.equal(fix(after,items), after);
});

test('do not join across a horizontal gutter or a full-width heading', () => {
  const text = '第一行内容 右侧第一行 下一行内容 右侧下一行';
  const items = [run('第一行内容',50,700),run('右侧第一行',330,700),
    run('下一行内容',50,685),run('右侧下一行',330,685)];
  assert.equal(fix(text,items), text);
  assert.equal(fix('英文标识 ABC 版本 1.2.3，型号 H2。'), '英文标识 ABC 版本 1.2.3，型号 H2。');
});

test('prefer attested spellings and preserve ambiguous hyphens', () => {
  const repair = (words) => repairProse('See co- operate now.', [
    run('See co-',40,500),run('operate now.',40,485)
  ], [0,0,600,800],false,new Set(words));
  assert.equal(repair([]),'See co- operate now.');
  assert.equal(repair(['cooperate']),'See cooperate now.');
  assert.equal(repair(['co-operate','cooperate']),'See co-operate now.');
});

test('do not read duplicate page markers, ordinary prose or pages over the cap', async () => {
  const { layoutPlan } = await import('../lib/sidepanel/pdf-prose.js');
  const text = '[Page 1]\nPlain text\n[Page 2]\nR12\n[Page 2]\nR12\n[Page 3]\nArea x12\n[Page 4]\nAnother page';
  const plan = layoutPlan(text, {pagesWithColumns:[3,4]},text.indexOf('[Page 4]'));
  assert.deepEqual(plan.map(p=>p.n),[3]);
});

test('one broken page does not discard other repairs or strand a page', async () => {
  const { layoutPlan, repairPages } = await import('../lib/sidepanel/pdf-prose.js');
  const text = '[Page 1]\nArea x12\n[Page 2]\nArea x12';
  const closed = [];
  const doc = { numPages: 2, async getPage(n) {
    return {
      view:[0,0,600,800],
      async getTextContent() {
        if (n === 1) throw Error('unreadable');
        return {items: [run('Area x',20,100,32),run('12',52,103,8,8)]};
      },
      cleanup() { closed.push(n); }
    };
  } };
  const plan = layoutPlan(text, {}, 5000);
  const result = await repairPages(text, plan, doc, {}, new AbortController().signal);
  assert.equal(result, '[Page 1]\nArea x12\n[Page 2]\nArea x<sup>12</sup>');
  assert.deepEqual(closed,[1,2]);
});

test('preserve links, math, ambiguous variables and prose containing a table cell', () => {
  const items = [run('Area x',20,100,32),run('12',52,103,8,8)];
  for (const s of ['[Area x12](ref)', '$Area x12$', 'Area x12 | t', '> Area x12']) {
    assert.equal(fix(s,items),s);
  }
});

test('line breaks cannot turn a word into an invented compound or swallow a conjunction', () => {
  for (const [a,b,expected] of [
    ['multi','plicative','multiplicative'], ['pre','vious','previous'],
    ['pre','cedes','precedes'], ['pre','and','pre- and'], ['pre','or','pre- or'],
    ['well','known','well-known'], ['long','itudinal','longitudinal']
  ]) {
    const runs = [run('Text '+a+'-',40,500),run(b+' sample',40,485)];
    assert.equal(fix('Text '+a+'- '+b+' sample',runs),'Text '+expected+' sample');
  }
});

test('skip hexadecimal constants and table-only column hints before opening PDF.js', async () => {
  const {layoutPlan} = await import('../lib/sidepanel/pdf-prose.js');
  const input = '[Page 1]\n0x80 0x20 0x12\n[Page 2]\n|x|y|\n|---|---|\n|A|B|';
  assert.deepEqual(layoutPlan(input,{pagesWithColumns:[2],pagesWithTables:[2]},5000),[]);
});

test('narrow CJK gutters in ordered fallback text do not splice unrelated columns', async () => {
  const {reconstructPageText} = await import('../lib/sidepanel/pdf-extractor.js');
  const body = [run('文献题目',190,740,180)];
  for (const [x,side] of [[55,'左'],[308,'右']]) {
    for (let n=1;n<=7;n++) body.push(run(side+'栏第'+n+'行文 字内容',x,600-n*15,232));
  }
  const text = reconstructPageText(body);
  assert.ok(text.startsWith('文献题目'));
  assert.match(text,/左栏第7行文字内容\n右栏第1行文字内容/);
});

test('do not join labels, separate examples, headings or ambiguous prefix breaks', () => {
  for (const [a,b] of [['普通模式','低功耗模块'],['电源域','电源子域'],['交易','输入'],
    ['## 情中情因情感妹妹','错里错以错劝哥哥'],['例子结束的题','第一道题'],
    ['are pre-','selected'],['can pre-','process']]) {
    const s = a+' '+b;
    assert.equal(fix(s,[run(a,40,520),run(b,40,505)]),s);
  }
  for (const b of ['sented','dominantly']) {
    assert.equal(fix('Text pre- '+b,[run('Text pre-',40,520),run(b,40,505)]),'Text pre'+b);
  }
  assert.equal(fix('吉 祥 止 止 虚室生白'),'吉 祥 止 止 虚室生白');
});

test('code fences spanning page markers protect the following page', async () => {
  const {layoutPlan} = await import('../lib/sidepanel/pdf-prose.js');
  const fence = String.fromCharCode(96).repeat(3);
  const text = '[Page 1]\n'+fence+'txt\n[Page 2]\n甲 乙 丙 丁 戊\n'+fence+'\n[Page 3]\nArea x12';
  assert.deepEqual(layoutPlan(text,{},5000).map(p=>p.n),[3]);
});

test('keep the boundary between an example and its separate explanation', () => {
  const a='不经一番寒彻骨，怎得梅花扑鼻香',b='这个谚语的意思是要坚持。';
  assert.equal(fix(a+' '+b,[run(a,40,520),run(b,40,505)]),a+' '+b);
});

test('medium document gap requires a unique matching line, never split a row', async () => {
  const {layoutPlan,repairPages} = await import('../lib/sidepanel/pdf-prose.js');
  const page = 'Here begins another physical page of the original document.';
  const prev = 'The previous physical page ends here.';
  const doc = {numPages:48,getPage:async n=>({getTextContent:async()=>({items:[run(n===11?page:prev,20,680)]}),cleanup(){}})};
  const fix = text => repairPages(text,layoutPlan(text,{},5000,48),doc,{},new AbortController().signal);
  const input = '[Page 10]\n\n'+prev+'\n\n'+page+'\n\n[Page 12]\n\nend';
  assert.equal(await fix(input),input.replace(page,'[Page 11]\n\n'+page));
  for (const s of [input.replace(page,'|'+page+'|'),input.replace(page,page+'\n'+page),input.replace(prev,'something else')]) {
    assert.equal(await fix(s),s);
  }
});

test('inspector can append prose to a closing fence without starting a new block', async()=>{
  const {layoutPlan}=await import('../lib/sidepanel/pdf-prose.js');
  const fence = String.fromCharCode(96).repeat(3);
  const text = '[Page 1]\n'+fence+'\ncode\n'+fence+' Next paragraph.\n[Page 2]\nconstraints use cross- row checks.';
  assert.deepEqual(layoutPlan(text,{},5000).map(x=>x.n),[2]);
});

test('protect TeX control sequences while repairing separate English prose', () => {
  const items = [run('for black-',40,520),run('board bold.',40,505)];
  const words = new Set(['blackboard']);
  const repair = s => repairProse(s,items,[0,0,600,800],false,words);
  assert.equal(repair('Use \\mathbb for black- board bold.'),'Use \\mathbb for blackboard bold.');
  assert.equal(repair('Use \\black- board bold.'),'Use \\black- board bold.');
  assert.equal(fix('A short- cut.',[run('A short-',40,520),run('cut.',40,505)]),'A short- cut.');
});
