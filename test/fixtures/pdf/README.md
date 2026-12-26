# PDF regression corpus

These small PDFs are synthetic. No third-party papers, model weights, or
generator dependencies ship in the extension. The fixtures are the test
inputs, so CI needs no PDF generator.

| File | Construction and expected behavior |
| --- | --- |
| ccitt.pdf | Four 64 × 64 Group 4 strips (Pillow TIFF data embedded with pypdf). The black stripe moves left, center, center, right. Collapse only the identical third page. |
| jpx.pdf | A red stripe on white with lossless JPEG 2000 compression. Check the decoded color on the final JPEG. |
| icc.pdf | RGB pixels with a synthetic sRGB profile whose red and blue colorants are exchanged. The red stripe must render blue. Using DeviceRGB directly fails this test. |
| tables.pdf | Three separately titled ReportLab tables, a Chinese/English multi-line header, signed decimals, a raised exponent and figure captions. Keep data rows separate from surrounding text. |
| probe.pdf | ReportLab two-column runs above a table continued on page 2, an image-only page 3 and a text marker on page 4. Check content, order within each column, row associations, page count and scan routing. |

Run the model-free inspector and loading-task checks with
`node --test test/lib-pdf-*.test.mjs`. The diagnostic on the mixed fixture
tracks three open quality issues in inspector 1.27.2. The default output
interleaves the columns, repeats the continued header and omits the explicit
page 2 marker. Do not require these defects to remain present. Promote each
diagnostic to an assertion when that capability lands.

## Optional Chrome check

From the repository root on macOS with Node, Python 3, unzip, lsof and
Chrome supporting CDP Extensions.loadUnpacked, run the following.
Set CHROME_BIN for another Chrome installation. Playwright is test-only.

```sh
npm run package
work=$(mktemp -d)
npm install --prefix "$work" --ignore-scripts --no-audit --no-fund playwright-core@1.66.1
unzip -q "browsa-v$(node -p "require('./package.json').version").zip" -d "$work/extension"
NODE_PATH="$work/node_modules" bash test/pdf-chrome.sh "$work/extension" > "$work/report.json"
```

The script loads the unpacked package in a temporary Chrome profile, runs
each PDF twice through the real panel extractor, checks for PDF.js worker
accumulation before panel reload, and clicks Attach with the local fixture
open in the active tab. The local server exposes only that one PDF. No
provider is configured. The JSON includes hashes of text and JPEG data URLs
for comparisons between ZIPs using the same Chrome and machine.

Optional trailing PDF paths extend both passes. Use distinct basenames.
The [DocVortex demo set](https://github.com/myhloli/DocVortex/tree/f59451b728e62c96212e8726c7740963aa0c751f/demo/pdfs)
includes 2407.00079v4_origi-10.pdf, mixed_elements_pages_03_06.pdf, 中文论文.pdf
and small_ocr.pdf. The last name activates the eight-page nonblank test
and selects that file for the Attach check. On the pre-fix ZIP the report
is written before assertions and the test should exit nonzero.

## Scientific table regression

Pass the two original demo files named `中文论文.pdf` (or `zh.pdf`) and
`mixed_elements_pages_03_06.pdf` to the Chrome check to exercise the real
inspector → PDF.js → repaired Markdown path. These reserved names enable
exact page 3 table assertions and include the table rows in the JSON, so
use these names only for the public demo files. Other pages get a separate
digest for before/after checks. The Chinese table should have seven complete
headings and five data rows with the note below. The materials table should
have two rows and six columns including W, with signed exponents preserved.
The Node tests in lib-pdf-table-repair.test.mjs use synthetic runs and paths
to cover ambiguous and conflicting evidence without those external PDFs.

## Prose and layout

The synthetic ReportLab fixture `layout.pdf` uses 12 pt prose, 9 pt scripts
already recognized by the inspector and 10 pt scripts shifted by ±3 pt.
Check both the existing markup and the repaired R and T digits. The real
Chrome gate also requires column-major order for `probe.pdf`. Its raw
inspector diagnostic in Node intentionally measures the upstream result
before the browser's coordinate-aware repair.

With the optional demo papers the gate checks Chinese heading continuity,
a short two-column band, spacing, author names, line breaks and English
compounds. Compare the `markers`, `tables` and `images` fields independently
when prose changes. No model or external document service is involved.

## Cross-page continuity

The synthetic four-page ReportLab file `chapters.pdf` has three bold numbered
sections without bookmarks. An English sentence continues at the top of page
2. The index must point to physical pages 1, 3 and 4 and leave the next sentence
on page 2. The optional Chinese paper checks nine numbered headings and three
continuations, with a negative check for bibliography items.

In `probe.pdf` the raw inspector omits markers for pages 2 and 3. The Chrome
test now requires all four markers, the scan placeholder and one six-row table
with source pages per row. `tables.pdf` must keep its three independent tables.
The Node tests cover conflicting text, coordinate mismatches, an additional
third continuation page, missing destinations and character-preserving fallback.

## Release audit probes

The optional Chrome runner also recognizes the audit filenames below. Keep
the original PDF bytes and use these names only for the public samples.

- DocVortex demo PDFs at the revision above: rename 中文论文3/4 to zh3/zh4,
  retain demo2, demo3, demo4 and mixed_elements_pages_11_15. These exercise
  packed CMaps, column seams, compounds and borderless records.
- arxiv1706.03762.pdf checks the training-cost powers, lua.pdf checks code
  boundaries, rfc9114.pdf checks bounded marker recovery.
- gitbook.pdf, cpp.pdf and postgres.pdf check the truncation indicator against
  the last marker with content. Use the 501, 2134 and 3237 page editions.

The Chrome report intentionally omits elapsed times from its equality check.
The extractor returns diagnostics (inspector, marker, layout and total time,
plus page counts and budget flags). Use fresh profiles for peak memory
comparisons. Compare changes to whole paragraphs, not just character counts.

For an additional deterministic software-render check on Chrome installations
that vary JPEG output across GPU/CPU paths, set `PDF_SOFTWARE_CANVAS=1` before
the command. Keep the default run as a separate check. Both modes enforce
identical hashes between repetitions.

Additional optional phase 7 checks use the original arXiv IDs prefixed by
`paper` (2303.08774, 2106.09685, 2305.10403, 2402.03300), IRS i1040,
booktabs, GCC, TI lm358 and Chinese ESP32 / ESP32-S3 datasheets (esp and
esp32s3). The synthetic case-baseline file contains four tables with a
categorical baseline row, three or five columns, with and without rules.
The related unit test exercises the same rows without a font dependency.
Use these filenames only for the matching revisions and layouts.

The two-page ReportLab fixture independent-units.pdf has identically aligned
tables for temperature (caption above) and pressure (caption below). Keep them
separate while still merging the probe.pdf continuation. The optional
esp32-c6.pdf checks printed section/page pairs on the Chinese contents page.
The optional sqlite.pdf (SQLite Wrocław 2009 slides) checks repeated logo
crops do not consume the budget for later table pages.

The optional Chinese Espressif PDFs esp32-c6-wroom-1,
esp32-s3-wroom-1_wroom-1u and esp32-c61 cover 15 WROOM pages plus one
C61 page. Check the original block survives beside the partial transcript.
Use the same revisions as the stage 8 audit, since page numbers vary.

## Chrome 159 pre-merge benchmark

[Per-document results](benchmark-201.csv) cover 173 previous documents and 28 held-out
documents. The source links can change. Verify SHA-256 before comparing a rerun.
Third-party PDFs are not bundled. The CSV is a measurement record, not input
to the synthetic tests above.

The runs used Chrome 159.0.8154.113 on macOS with the unpacked distribution,
one extraction at a time, figures enabled, a fresh panel per file and up to
18 files per browser profile. The columns compare main at `3a57dc6`, the
phase 10 snapshot and the final phase 11 runtime. Each row records the first
run. `ms` measures extraction including figures, excluding input transport,
storage and hashing. `peak` is sampled Chrome process-tree RSS in MiB.
Sampling can double-count shared pages or miss short peaks. Run order and
caches affect timing.

For each PDFium line in the first 100 pages, normalize Unicode (NFKC), drop
formatting tags, lowercase, and ignore punctuation and whitespace. Keep
the central 22 characters when the line has at least 22 characters and 12
letters. Discard repeated windows within each document. `hits` counts these
`probes` found in the normalized document body. This measures coverage, not
semantic correctness, table associations or reading order. The 11 capped
PDFs are included. The six windows from main missing in both dev versions
belong to the capped p550 document.
