// Optional real-browser gate. See fixtures/pdf/README.md for setup.
// CDP installs the unpacked ZIP in the isolated profile before opening
// its own sidepanel page. No replacement chrome APIs, routes or mock workers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright-core');
const { PROFILE, CHROME_BIN } = process.env;
assert.match(PROFILE || '', /^\/tmp\/browsa-pdf-\w+$/, 'run via pdf-chrome.sh');
const context = await chromium.launchPersistentContext(PROFILE, {
  executablePath: CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ignoreDefaultArgs: ['--disable-extensions'],
  // The optional software path makes pixel hashes reproducible on machines
  // where Chrome changes Canvas backends between renders. Keep exact asserts.
  args: ['--enable-unsafe-extension-debugging', '--remote-debugging-port=9286',
    ...(process.env.PDF_SOFTWARE_CANVAS === '1' ? ['--disable-accelerated-2d-canvas', '--disable-gpu'] : [])],
  headless: true
});

async function inspect({ data, name }) {
  const { extractPdfContent } = await import('/lib/sidepanel/pdf-extractor.js');
  const pdf = await extractPdfContent(data, { extractFigures: true });
  async function digest(text) {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
  }
  const images = [];
  for (const { page, url } of pdf.figureImages) {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(image, 0, 0);
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let dark = 0;
    for (let i = 0; i < pixels.length; i += 4) if (pixels[i] < 120) dark++;
    const ink = dark / (canvas.width * canvas.height);
    const [red, green, blue] = ctx.getImageData(canvas.width * 0.16, canvas.height * 0.4, 1, 1).data;
    images.push({ page, ink, red, green, blue, hash: await digest(url) });
  }
  const report = { pages: pdf.numPages, text: await digest(pdf.text), wasm: pdf.viaWasm, images };
  // Only inspect the designated public demo files. Never include body text
  // from arbitrary user-provided documents in the report.
  const chinese = name === 'zh.pdf' || name === '中文论文.pdf';
  if (chinese || name === 'mixed_elements_pages_03_06.pdf') {
    const parts = pdf.text.split(/(?=^\[Page \d+\]$)/m);
    const target = parts.find(s => s.startsWith('[Page 3]'));
    const lines = target?.split('\n') || [];
    const start = lines.findIndex(line => line.startsWith(chinese ? '|特征名称|' : '|Microstructure|'));
    report.table = lines.slice(start, start + (chinese ? 7 : 4));
    report.otherPages = await digest(parts.filter(s => s !== target).join(''));
    report.hasNote = chinese ? target?.includes('\n\n注：异常值采用') : target?.includes('\n\nmaterial (at T');
  }
  const text = pdf.text;
  report.tables = await digest(text.split('\n').filter(s => s.startsWith('|')).join('\n'));
  report.markers = text.match(/^\[Page \d+\]$/gm) || [];
  if (chinese) report.prose = {
    columns: text.includes('### 0 引言\n\n冻土作为') && text.includes('精准的预测方法。\n\n随着机器学习'),
    shortBand: text.includes('图中黑色点表示真实值') && text.includes('学习能力较强'),
    spacing: text.includes('Boosting 模型、Bagging 模型') && text.includes('四大集成学习模型'),
    names: text.includes('赵 娜， 王世旺')
  };
  if (name === 'mixed_elements_pages_03_06.pdf') report.prose = {
    breaks: ['manifest themselves','are calculated','a metastable','metallic component','negative temperature']
      .every(s => text.includes(s)),
    compounds: text.includes('rare-earth') && text.includes('thin-film')
  };
  if (name === 'probe.pdf') report.prose = {
    columns: [...text.matchAll(/(?:LEFT|RIGHT)\d/g)].map(m => m[0]).join(',') ===
      'LEFT1,LEFT2,LEFT3,LEFT4,LEFT5,RIGHT1,RIGHT2,RIGHT3,RIGHT4,RIGHT5'
  };
  if (name === 'layout.pdf') report.prose = {
    raised: text.includes('R<sup>12</sup>'), lowered: text.includes('T<sub>3</sub>'),
    existing: ['x²','H₂','m²³','V₁₂','p<sup>n</sup>','A<sub>ref</sub>','real-time','state-of-the-art']
      .every(s => text.includes(s))
  };
  if (name === 'probe.pdf') {
    report.continuity = {
      pages: report.markers.join(',') === '[Page 1],[Page 2],[Page 3],[Page 4]',
      scan: text.includes('[Page 3]\n\n[Image-only page]\n\n[Page 4]'),
      rows: text.includes([
        '|Sample|Min|Max|Source page|', '|---|---|---|---|',
        '|Alpha|1.8|3.6|1|', '|Beta|0.2|1.5|1|', '|Gamma|2.8|4.2|1|',
        '|Delta|8.1|9.2|2|', '|Eta|2.2|3.3|2|', '|Theta|4.4|6.6|2|'
      ].join('\n')) && text.split('|Sample|').length === 2,
      tail: text.includes('CODE-9876')
    };
  }
  if (name === 'tables.pdf') report.continuity = {
    independent: !text.includes('Source page') && text.split('|Alpha|1.75|2.25|').length === 4
  };
  if (name === 'chapters.pdf') report.continuity = {
    paragraph: text.includes('[pp. 1–2] The measurement interval was selected to capture the complete response of every sensor in the study.'),
    next: text.includes('[Page 2]\n\n## An independent sentence follows.'),
    chapters: pdf.outline?.map(s => s.page).join(',') === '1,3,4' && text.includes('- 2 Validation — p.3')
  };
  if (chinese) report.continuity = {
    chapters: pdf.outline?.map(s => s.page).join(',') === '1,2,3,4,4,5,5,8,8' &&
      text.includes('- 0 引言 — p.1') && text.includes('- 8 结论 — p.8'),
    sentences: ['按权重组合成最终的强学习器','预测区间宽度与训练集相近','开辟了一条切实可行的新路径。']
      .every(s => text.includes(s)),
    boundary: text.includes('[Page 9]\n\n此外，通过特征重要性') && !text.includes('[pp. 9–10]')
  };
  // The external audit corpus is optional. Only record pass/fail for its
  // probes so arbitrary attachments are never written into the test log.
  if (name === 'zh3.pdf' || name === 'zh4.pdf') report.quality = {
    characters: (text.match(/[一-鿿]/g) || []).length > 3500,
    fallback: !pdf.viaWasm && pdf.hasEncodingIssues === true,
    mapping: report.markers.length === pdf.numPages
  };
  if (name === 'arxiv1706.03762.pdf') report.quality = {
    word: text.includes('multiplicative') && !text.includes('multi-plicative'),
    seam: text.includes('when the sequence length'),
    exponents: (text.match(/[·×] 10<sup>\d+<\/sup>/g) || []).length >= 14 &&
      text.includes('3.3 · 10<sup>18</sup>') && text.includes('2.3 · 10<sup>19</sup>')
  };
  if (name === 'demo2.pdf') report.quality = {
    columns: !text.includes('increasing of over the most recent'),
    seam: text.includes('approximate the matching cost')
  };
  if (name === 'demo3.pdf') report.quality = { word: text.includes('previous SOTA') && !text.includes('pre-vious') };
  if (name === 'demo4.pdf') report.quality = {
    suspended: !text.includes('pre-and post-treatment') && text.includes('pre- and post-treatment PET graphs'),
    rows: text.includes('|Cisplatin|15|44.1|\n|Carboplatin|18|52.9|\n|None|1|2.9|')
  };
  if (name === 'mixed_elements_pages_11_15.pdf') report.quality = { word: text.includes('precedes the formation') };
  if (name === 'lua.pdf') report.quality = {
    code: !text.includes('[pp. 18–19]') && !text.includes('[pp. 25–26]'),
    paragraph: text.includes('[pp. 56–57]')
  };
  if (name === 'rfc9114.pdf') report.quality = {
    gaps: pdf.coverage?.uncertain === true, bounded: !pdf.diagnostics?.markers?.reads
  };
  if (['gitbook.pdf','cpp.pdf','postgres.pdf'].includes(name)) report.quality = {
    capped: pdf.wasCapped && pdf.coverage?.truncated && pdf.coverage.last < pdf.numPages &&
      text.includes('last retained page marker ' + pdf.coverage.last)
  };
  if (name === 'case-baseline.pdf') report.quality = {
    records: (text.match(/^\|基线\|无\|无\|/gm) || []).length === 4 && !text.includes('甲组无')
  };
  if (name === 'paper2303.08774.pdf') report.quality = {
    footnote: !text.includes('@openai.com from experience') && text.includes('[Page 2]\n\nfrom experience')
  };
  if (name === 'paper2106.09685.pdf') report.quality = {
    question: /performance\?\n\n\[Page 10\]\n\n2\)/.test(text)
  };
  if (name === 'i1040.pdf') report.quality = { columns: !text.includes('[pp. 66–67]') };
  if (name === 'paper2305.10403.pdf') report.quality = { explanation: text.includes('梅花扑鼻香 这个') };
  if (name === 'booktabs.pdf') report.quality = { word: text.includes('clearly presented') };
  if (name === 'paper2402.03300.pdf') report.quality = { word: text.includes('predominantly featuring') };
  if (name === 'esp32s3.pdf' || name === 'esp.pdf') report.quality = {
    recovered: pdf.diagnostics?.layout?.recovered > 0,
    labels: !/普通模式低功耗|电源域电源/.test(text)
  };
  if (name === 'lm358.pdf') report.quality = {
    budget: images.length === 30 && [4,51,54,60,65].every(n=>images.some(f=>f.page===n))
  };
  if (name === 'gcc.pdf') report.quality = {
    warnings: text.includes('Incomplete page mapping') && text.includes('Partial PDF')
  };
  if (name === 'paper2103.00020.pdf') report.quality = {
    footnote: !text.includes('bi-grams balance the results') && text.includes('[Page 4]\n\nbalance the results')
  };
  if (name === 'arxiv2005.14165.pdf') report.quality = {
    distinct: images.filter(image=>image.page===66).length===2
  };
  const targets = {
    'esp32-c6-wroom-1.pdf':[3,6,7,8,9,16,39],
    'esp32-s3-wroom-1_wroom-1u.pdf':[1,5,6,8,17,20,21,44],
    'esp32-c61.pdf':[25]
  }[name];
  if (targets) report.quality = {
    partial: targets.every(n=>{
      const page = text.split('[Page '+n+']')[1]?.split('[Page ')[0];
      const excerpt = page?.split('[Partial text recovery:')[1];
      return page?.includes('�') && (excerpt?.match(/\p{Script=Han}/gu)?.length || 0)>=12;
    })
  };
  if (name === 'sqlite.pdf') report.quality = {
    logos: [106,120,121,122].every(page=>images.some(image=>image.page===page))
  };
  if (name === 'independent-units.pdf') report.quality = {
    separate: !text.includes('Source page') && text.indexOf('[Page 2]') < text.indexOf('|Delta|8.1|9.2|') &&
      text.includes('Temperature in degrees C') && text.includes('Pressure in kPa')
  };
  if (name === 'esp32-c6.pdf') report.quality = {
    directory: /4\.3\.2 Wi-Fi +57/.test(text) && /5\.3 VDD_SPI 输出特性 +63/.test(text)
  };
  return report;
}

function check(name, result) {
  const { images, pages } = result;
  const [first] = images;
  for (const [key, ok] of Object.entries(result.quality || {})) assert.ok(ok, name + ' ' + key);
  for (const [key, ok] of Object.entries(result.prose || {})) assert.ok(ok, name + ' ' + key);
  for (const [key, ok] of Object.entries(result.continuity || {})) assert.ok(ok, name + ' ' + key);
  if (name === 'zh.pdf' || name === '中文论文.pdf') {
    assert.deepEqual(result.table, [
      '|特征名称|最小值|最大值|均值|下四分位|上四分位|异常值检测结果|',
      '|---|---|---|---|---|---|---|',
      '|冻结温度/℃|-40|-10|-24.9|-30|-15|无异常值|',
      '|冻结时间/h|2|24|13.0|8|19|无异常值|',
      '|含水率/%|7.36|36.85|22.1|17.1|31.9|无异常值|',
      '|轴向压力/kPa|50|400|189.6|100|300|无异常值|',
      '|抗剪强度/kPa|9.6|232.2|99.6|52.365|130.395|无异常值|'
    ]);
    assert.ok(result.hasNote, 'preserve footnote outside the table');
  } else if (name === 'mixed_elements_pages_03_06.pdf') {
    assert.deepEqual(result.table, [
      '|Microstructure|T₀, K|σ₀, S K<sup>1/2</sup>/cm|N (E<sub>F</sub>), eV<sup>–1</sup>cm<sup>–3</sup>|R, Å|*W*, eV|',
      '|---|---|---|---|---|---|',
      '|Amorphous|5.80|9.2 × 10<sup>3</sup>|8.05 × 10<sup>23</sup>|10.5|1.28 × 10<sup>–4</sup>|',
      '|Microcrystalline (annealing at 500–520 K for 15 min)|5.69|7.2 × 10<sup>4</sup>|3.81 × 10<sup>26</sup>|2.3|2.72 × 10<sup>–5</sup>|'
    ]);
    assert.ok(result.hasNote, 'retain prose following the bottom rule');
  } else if (name === 'ccitt.pdf') {
    assert.equal(pages, 4);
    assert.deepEqual(images.map(i => i.page), [1, 2, 4], 'only duplicate page 3 is removed');
    assert.ok(images.every(i => i.ink > 0.1 && i.ink < 0.3), 'visible black stripes');
  } else if (name === 'jpx.pdf') {
    assert.ok(first.red > 180 && first.blue < 50, 'JPEG 2000 red stripe');
  } else if (name === 'icc.pdf') {
    assert.ok(first.blue > 180 && first.red < 50, 'embedded ICC swaps red and blue');
  } else if (name === 'small_ocr.pdf') {
    assert.deepEqual(images.map(i => i.page), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.ok(images.every(i => i.ink > 0.005));
  } else if (name === 'probe.pdf' || name === 'tables.pdf') {
    assert.ok(result.wasm);
    assert.deepEqual(images.map(i => i.page), [1, 2, 3]);
  }
}

// The panel binds its source tab at initialization. Reload it in the
// background while Chrome's PDF viewer is the active tab.
async function attach(panel, file) {
  const data = readFileSync(file);
  const server = createServer((req, res) => {
    if (req.url !== '/sample.pdf') {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': data.length });
    res.end(data);
  });
  const tab = await context.newPage();
  try {
    await new Promise((done, fail) => {
      server.once('error', fail);
      server.listen(0, '127.0.0.1', done);
    });
    const url = 'http://127.0.0.1:' + server.address().port + '/sample.pdf';
    await tab.goto(url, { waitUntil: 'commit' });
    await tab.bringToFront();
    await panel.reload();
    await panel.waitForFunction(() => document.body.innerText.includes('sample.pdf'));
    await panel.evaluate(() => document.querySelector('#attach').click());
    await panel.waitForFunction(() => !document.querySelector('#attach').disabled);
    return await panel.evaluate(async () => {
      const { history } = await chrome.storage.local.get('history');
      return (JSON.stringify(history || []).match(/data:image\//g) || []).length;
    });
  } finally {
    server.close();
    await tab.close();
  }
}

try {
  const browser = context.browser();
  const cdp = await browser.newBrowserCDPSession();
  const { id } = await cdp.send('Extensions.loadUnpacked', { path: resolve(process.argv[2]) });
  const panel = await context.newPage();
  await panel.goto('chrome-extension://' + id + '/sidepanel.html');
  assert.equal(await panel.evaluate(() => chrome.runtime.id), id);
  const files = ['ccitt', 'jpx', 'icc', 'probe', 'tables', 'layout', 'chapters', 'independent-units'].map(name =>
    fileURLToPath(new URL('./fixtures/pdf/' + name + '.pdf', import.meta.url)));
  files.push(...process.argv.slice(3));
  const results = {};
  const workerCounts = [];
  const liveWorkers = () => panel.workers().filter(w => w.url().endsWith('/pdf.worker.bundle.js')).length;
  for (let pass = 0; pass < 2; pass++) {
    for (const file of files) {
      const name = basename(file);
      const result = await panel.evaluate(inspect, { name, data: readFileSync(file, 'base64') });
      check(name,result);
      if (pass === 0) results[name] = result;
      else assert.deepEqual(result, results[name], 'repeatability: ' + name);
      workerCounts.push(liveWorkers());
    }
  }
  // CDP can deliver workerDestroyed just after the page promise resolves.
  // Sample before reloading the panel, which would also tear down leaked workers.
  for (let i = 0; i < 50 && liveWorkers(); i++) await new Promise(r => setTimeout(r, 20));
  const lingering = liveWorkers();
  const scan = files.find(f => basename(f) === 'small_ocr.pdf');
  const storedImages = await attach(panel, scan || files[0]);
  console.log(JSON.stringify({ chrome: browser.version(), id, workerCounts, lingering, storedImages, results }, null, 2));
  assert.equal(storedImages, scan ? 8 : 3, 'attachment reaches history with expected images');
  assert.equal(lingering, 0, 'lingering PDF.js workers after repeated extraction');
} finally {
  await context.close();
}
