// Real inspector output, then the same two normalizers as extractPdfContent.
// Keep these semantic checks independent of styling and line wrapping.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

globalThis.chrome = { runtime: { getURL: name => 'chrome-extension://test/' + name } };
const { initSync, processPdf } = await import('../lib/vendor/pdf_inspector_wasm.js');
const { normalizePageMarkers, stripMarkdownPageFurniture } = await import('../lib/sidepanel/pdf-extractor.js');
const read = path => readFileSync(new URL(path, import.meta.url));
initSync({ module: read('../lib/vendor/pdf_inspector_wasm_bg.wasm') });

function parse(name) {
  const result = processPdf(new Uint8Array(read('./fixtures/pdf/' + name + '.pdf')), {
    profile: 'fidelity', includePageMarkers: true
  });
  const text = normalizePageMarkers(stripMarkdownPageFurniture(result.markdown));
  return { ...result, text };
}

test('independent tables keep title, Chinese header, sign, decimal, exponent and caption', () => {
  const { text, pageCount } = parse('tables');
  assert.equal(pageCount, 3);
  const pages = text.split(/\[Page \d+\]/).slice(1);
  assert.equal(pages.length, 3);
  assert.match(pages[0], /最小值.*最大值/);
  assert.match(pages[0], /8\.05 x 10<sup>23<\/sup>/);
  for (const [i, page] of pages.entries()) {
    assert.ok(page.includes('Table ' + (i + 1) + '. Independent sample ' + (i + 1)));
    assert.ok(page.includes('Fig. ' + (i + 1) + '. Response curve'));
    const rows = page.split('\n').filter(line => /^\|(Alpha|Beta|Gamma)/.test(line));
    assert.deepEqual(rows, ['|Alpha|1.75|2.25|', '|Beta|-2.50|3.60|', '|Gamma|1.23|4.56|']);
    for (const row of rows) assert.doesNotMatch(row, /Fig\.|Journal|footer/);
  }
});

test('mixed PDF preserves both table segments, every column run, scanned page and tail', t => {
  const { text, pdfType, pagesNeedingOcr, layout, pageCount } = parse('probe');
  assert.equal(pdfType, 'Mixed');
  assert.equal(pageCount, 4);
  assert.deepEqual(pagesNeedingOcr, [3]);
  assert.deepEqual(layout.pagesWithTables, [1, 2]);
  for (const side of ['LEFT', 'RIGHT']) {
    assert.deepEqual(text.match(new RegExp(side + '\\d', 'g')), [1,2,3,4,5].map(n => side + n));
  }
  assert.deepEqual(text.split('\n').filter(line => /^\|[A-Z]/.test(line) && !line.startsWith('|Sample')), [
    '|Alpha|1.8|3.6|', '|Beta|0.2|1.5|', '|Gamma|2.8|4.2|',
    '|Delta|8.1|9.2|', '|Eta|2.2|3.3|', '|Theta|4.4|6.6|'
  ]);
  assert.match(text, /\[Page 4\][\s\S]*CODE-9876/);
  // Surface remaining layout limitations without pinning bugs as expected text.
  t.diagnostic(JSON.stringify({
    columnMajor: text.indexOf('LEFT5') < text.indexOf('RIGHT1'),
    page2Marker: text.includes('[Page 2]'),
    singleTableHeader: text.split('|Sample|Min|Max|').length === 2
  }));
});

for (const [name, count] of [['ccitt', 4], ['icc', 1], ['jpx', 1]]) {
  test(name + ': detect all image-only pages for vision fallback', () => {
    const result = parse(name);
    assert.equal(result.pdfType, 'Scanned');
    assert.equal(result.pageCount, count);
    assert.deepEqual(result.pagesNeedingOcr, Array.from({ length: count }, (_, i) => i + 1));
  });
}
