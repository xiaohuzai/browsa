import { fenceState, splitPages } from './pdf-structure.js';
import { boundaryPages, edgeEvidence, joinPages } from './pdf-continuity.js';
import { needsRuledTable, projectTables, repairRuledTable, repairSplitHeaders, suspectPages } from './pdf-table-repair.js';

// Use page geometry to verify edits to inspector prose. Keep its Markdown,
// page markers and tables as the source of truth.
const han = /\p{Script=Han}/u;
const compact = s => s.replace(/\s/g, '');
const inventory = s => [...compact(s)].sort().join('');
const variable = /(?:^|[^a-zA-Z])([a-zA-Zα-ωΑ-Ω])$/u;

function spelling(prefix, suffix, words) {
  if (/^(?:and|or|nor|to|und|et)$/.test(suffix)) return;
  const joined = prefix+suffix, compound = prefix+'-'+suffix;
  if (words.has(compound.toLowerCase())) return compound;
  if (words.has(joined.toLowerCase()) ||
      (/^pre$/i.test(prefix) && /^(?:sent(?:s|ed|ing|ation)?|dominan(?:t|tly|ce))$/.test(suffix)) ||
      /^(?:tional|tion|tions|tive|ative|ities|culated|ponent|selves|trical|tural|phous|ble|timeter|duction|ing|ingly|ments|ness|fully|plicative|vious|cedes|itudinal)$/.test(suffix)) return joined;
  if (/^(?:real|long|high|low|well|user|self|cross|non|multi|post)$/i.test(prefix)) return compound;
}

function needsProse(text, columns, words) {
  // A table's column hint alone is not evidence of interleaved prose.
  // Do not schedule a document read for hex literals, code or URLs.
  return text.split('\n').some(line => {
    if (!line || /^(?:\s{4}|[|>\t])|[`$|]|https?:\/\//.test(line)) return false;
    if (line.startsWith('#') && line.length < 40) return false;
    if (!/\\[a-zA-Z]+/.test(line) && ((columns && line.length >= 80 && !/[*<>]/.test(line) && /[.,。；]/u.test(line)) ||
        /\p{Script=Han} +\p{Script=Han}|(?:^|[ (])[A-Za-zα-ωΑ-Ω][−+–-]?\d{1,3}\b/u.test(line))) return true;
    for (const [,prefix,suffix] of line.matchAll(/\b([a-zA-Z]{2,32})- ([a-z]{2,})\b/g)) {
      if (spelling(prefix,suffix,words())) return true;
    }
    return false;
  });
}

function runsOf(items) {
  const runs = [];
  for (const { str, transform, width } of items) {
    if (!str?.trim() || !transform || !(width > 0)) continue;
    const [a,b,c,size,x,y] = transform;
    if (b || c || a <= 0 || size <= 1) continue;
    runs.push({ str:str.trim(), x, y, end:x+width, size });
  }
  return runs;
}

// A baseline is owned by the body font, not by the smaller raised references.
// Split left/right before grouping so staggered columns need not share y.
function linesOf(runs) {
  const lines = [];
  for (const run of runs.slice().sort((a,b) => b.y-a.y || a.x-b.x)) {
    let line = lines.at(-1);
    if (!line || line.y-run.y > Math.max(line.size,run.size)*.52) {
      line = { y:run.y, size:run.size, runs:[] };
      lines.push(line);
    }
    if (line.size < run.size) { line.size = run.size; line.y = run.y; }
    line.runs.push(run);
  }
  for (const line of lines) {
    line.runs.sort((a,b) => a.x-b.x);
    line.x = line.runs[0].x;
    line.end = line.runs.at(-1).end;
    line.anchor = line.runs.map(r => compact(r.str)).reduce((a,b) => a.length >= b.length ? a : b);
    let prev;
    line.text = '';
    for (const r of line.runs) {
      if (prev) {
        const gap = r.x - prev.end;
        const boundary = prev.str.at(-1) + r.str[0];
        const mixed = /\p{Script=Han}[A-Za-z0-9]|[A-Za-z0-9%]\p{Script=Han}/u.test(boundary);
        if (mixed || (gap > line.size*.18 && !/^\p{Script=Han}{2}$/u.test(boundary))) line.text += ' ';
        if (gap > line.size * 1.2) line.wideGap = true;
      }
      line.text += r.str;
      prev = r;
    }
  }
  return lines;
}

function joinLines(lines) {
  return lines.reduce((s,l) => s + (s && !(/[\p{Script=Han}，、。]/u.test(s.at(-1)) &&
    han.test(l.text[0])) ? ' ' : '') + l.text, '');
}

// Require a whole matching paragraph, repeated alternation, a stable gutter,
// and no missing/added glyphs. An incomplete match must never reorder a page.
function reorder(text, sides, lines, index) {
  if (text.length < (han.test(text) ? 45 : 80) || text.length > 8000 || /[|*`<>$]/.test(text)) return text;
  const original = compact(text);
  const matched = [], order = [];
  for (const [side, group] of sides.entries()) {
    const band = [];
    for (const l of group) {
      const anchor = l.anchor;
      if (anchor.length < (han.test(anchor) ? 4 : 8)) continue;
      const offset = original.indexOf(anchor);
      if (offset < 0 || original.lastIndexOf(anchor) !== offset) continue;
      if (band.length) {
        const prev = band.at(-1);
        if (offset < prev.index || prev.y-l.y > l.size*2.6 || Math.abs(l.x-prev.x) > l.size*2.6) return text;
      }
      band.push({ ...l, index: offset });
      order.push({ side, index: offset });
    }
    if (band.length < 3 || band.some(l => l.wideGap)) return text;
    // Avoid treating a borderless two-column list of labels as prose.
    if (!band.some(l => /[。，、,.!?；;]|[a-z]{2,} [a-z]{2,} [a-z]{2,}/i.test(l.text))) return text;
    matched.push(band);
  }
  order.sort((a,b) => a.index-b.index);
  if (order.filter((r,i) => i && r.side !== order[i-1].side).length < 3) return text;
  const [left, right] = matched;
  if (Math.min(left[0].y,right[0].y) <= Math.max(left.at(-1).y,right.at(-1).y)) return text;
  if (Math.min(...right.map(l=>l.x))-Math.max(...left.map(l=>l.end)) < left[0].size) return text;
  const [first, second] = matched.map(joinLines);
  if (inventory(first + second) !== inventory(text)) return text;
  // A short continuation at the top of the right column can be appended
  // to a left-column heading. Move it only if both physical lines agree.
  const heading = lines[index-2];
  if (lines[index-1] === '' && /^#{1,6} /.test(heading)) {
    const tail = sides[1][sides[1].findIndex(l => l.y === right[0].y)-1];
    if (tail && /。$/.test(tail.text) && heading.endsWith(' '+tail.text) &&
        tail.y - right[0].y < 2*tail.size && han.test(first.at(-1))) {
      const title = heading.slice(0,-tail.text.length-1);
      if (sides[0].some(l => Math.abs(l.y-tail.y)<tail.size*.5 &&
          compact(l.text) === compact(title.replace(/^#+ /,'')))) {
        lines[index-2] = title;
        return first+tail.text+'\n\n'+second;
      }
    }
  }
  return first+'\n\n'+second;
}

function uniqueReplace(text, from, to) {
  const i = text.indexOf(from);
  return i < 0 || i !== text.lastIndexOf(from) ? text : text.slice(0,i)+to+text.slice(i+from.length);
}

function lineBreaks(lines, edits) {
  for (let i=1; i<lines.length; i++) {
    const a = lines[i-1], b = lines[i];
    if (a.wideGap || b.wideGap || a.y-b.y > a.size*2.3 || Math.abs(a.x-b.x) > a.size*2.5 || Math.abs(a.size-b.size) > 1) continue;
    const left = a.text, right = b.text;
    if (han.test(left.at(-1)) && han.test(right[0]) &&
        left.length >= 5 && (right.length >= 4 || left.length >= 12) && !/^第[一二三四五六七八九十0-9]/u.test(right) && !/[\\{}]/.test(left+right) && !/^这(?:个|一|里|句|段|种).{0,10}(?:意思|含义|解释|表示)/u.test(right)) {
      const tail = left.slice(-2), head = right.slice(0,2);
      edits.set(tail+' '+head, tail+head);
    }
    const prefix = /\b([a-zA-Z]{2,32})-$/u.exec(left)?.[1];
    const suffix = /^([a-z]{2,})\b/.exec(right)?.[1];
    if (prefix && suffix) edits.set(prefix+'- '+suffix, { prefix, suffix });
  }
}

function scripts(runs, edits) {
  for (let i=1; i<runs.length; i++) {
    const a = runs[i-1], b = runs[i];
    if (!variable.test(a.str) || !/^[−+–-]?\d{1,3}$/.test(b.str)) continue;
    const shift = (b.y-a.y)/a.size;
    if (b.size/a.size > .86 || b.size/a.size < .5 || Math.abs(shift)<.2 || Math.abs(shift)>.55 ||
        Math.abs(b.x-a.end) > a.size*.17) continue;
    const label = a.str.slice(-16);
    if (label.length < 2) continue;
    const tag = shift > 0 ? 'sup' : 'sub';
    const from = label+b.str;
    const to = label+'<'+tag+'>'+b.str+'</'+tag+'>';
    if (edits.has(from) && edits.get(from) !== to) edits.set(from,null);
    else edits.set(from,to);
  }
}

export function repairProse(text, items, view, columns, words = new Set()) {
  if (!text || text.length > 60000 || items.length > 6000) return text;
  const runs = runsOf(items);
  const mid = (view[0]+view[2])/2;
  // A binding margin can shift the gutter away from the media-box centre.
  // Even pages not tagged as multi-column can have a short two-column band.
  const left = linesOf(runs.filter(r => r.end <= mid));
  const right = linesOf(runs.filter(r => r.x >= mid-r.size*.5));
  const sides = [left,right];
  const full = linesOf(runs);
  const edits = new Map();
  for (const group of sides) lineBreaks(group,edits);
  // A line assembled across a gutter must never join the next row's left edge.
  lineBreaks(full, edits);
  scripts(runs,edits);
  let fence = '';
  const lines = text.split('\n');
  for (let i=0; i<lines.length; i++) {
    const s = lines[i];
    const previousFence = fence;
    fence = fenceState(s,fence);
    if (previousFence || fence) continue;
    // Inline code, math, URLs, Markdown links, quoted text and tables are opaque.
    if (!s.trim() || /^(?: {4}|\[Page |[>\t])/.test(s) ||
        /[|`$]|https?:\/\/|\]\(/.test(s)) continue;
    const tex = /\\[a-zA-Z]+/.test(s);
    let out = s;
    if (!tex && (columns || han.test(s)) && !s.startsWith('#')) out = reorder(s,sides,lines,i);
    // Avoid connecting a spaced label to the first glyph of the next
    // column. Do not run geometry-derived edits inside TeX examples.
    if (s.startsWith('#') && s.length < 40) continue;
    if (!tex) out = out.replace(/(?:\p{Script=Han} ){4,}\p{Script=Han}(?!\p{Script=Han})/gu,compact);
    for (const [from, edit] of edits) {
      if (!edit || !out.includes(from) || text.indexOf(from)!==text.lastIndexOf(from)) continue;
      if (tex && typeof edit !== 'object') continue;
      let replacement = edit;
      if (typeof edit === 'object') {
        const pos = out.indexOf(from);
        if (/[a-zA-Z0-9_\\{\-]/.test(out[pos-1] || '') || /[a-zA-Z0-9_-]/.test(out[pos+from.length] || '')) continue;
        const {prefix,suffix} = edit;
        replacement = spelling(prefix,suffix,words);
        if (!replacement) continue;
      } else if (edit.includes('<')) {
        if (/\d/.test(out[out.indexOf(from)+from.length])) continue;
      }
      out = uniqueReplace(out,from,replacement);
    }
    lines[i] = out;
  }
  return lines.join('\n');
}

// Reuse the table pass and its deadline. Skip pages beyond the context
// budget, repeated markers and ambiguous page numbers.

function damaged(part) {
  if (!part.includes('�')) return false;
  const lost = part.match(/�/g).length;
  return lost >= 16 && lost >= part.length * .08;
}

// Preserve the ordered, readable Chinese fields on a numeric row as a
// unit. Matching labels independently permits 上限 12 下限 7 → 下限 12 上限 7.
// Consume each candidate row once, including repeated fields. Missing
// glyphs are not evidence for a label; retain the existing numeric gates.
function bindsFields(source, candidate) {
  if (!han.test(source)) return true;
  // A standalone field heading may be followed by the value on the
  // next baseline. Join it before comparing, never across a blank line.
  const rows = text => text.normalize('NFKC').replace(/\*\*/g,'')
    .replace(/^[ \t]*(\p{Script=Han}{1,16}:?)[ \t]*\n(?=[ \t]*[+−-]?\d)/gmu,'$1 ')
    .split('\n').map(compact);
  const fields = rows(source).filter(line => han.test(line) && /\p{N}/u.test(line));
  if (!fields.length) return true;
  const available = new Map();
  for (const row of rows(candidate)) {
    available.set(row, (available.get(row) || 0) + 1);
  }
  for (const row of fields) {
    if (!available.get(row)) return false;
    available.set(row, available.get(row) - 1);
  }
  return true;
}

// A bag of unsigned digits accepts e.g. -12% -> 12 and A/B swaps.
// Match complete quantities with signs, scales and units. Check their order
// within a row, allowing additional recovered page numbers and footers.
function preservesValues(source, candidate) {
  const clean = s => s.replace(/<\/?(?:sup|sub|u)>|\*/g,'').normalize('NFKC').replace(/[−–]/g,'-')
    .replace(/\bV[ \t]+(OH|OL|IH|IL)\b/g,'V$1');
  const quantities = /([+-]?\d+(?:\.\d+)?(?:[Ee][+-]?\d+|[ \t]*[×·][ \t]*10[+-]?\d+)?)[ \t]*(%|‰|°[CF]|(?:[kKMGmunμp]?(?:Pa|Hz|V|A|W|g|s|m|F|Ω|B|bps)|dBm?)\b)?/g;
  const output = clean(candidate);
  const labels = compact(output).replace(/[:=]/g,'');
  // Addresses are atomic labels, not several independent measurements.
  const address = /\b0x[\da-f_]+\b/gi;
  const hex = s => (s.match(address)||[]).sort().join(' ');
  if (hex(source) !== hex(candidate)) return false;
  const values = [...output.replace(address,' ').matchAll(quantities)];
  if (values.length > 1000) return false;
  const used = new Set();
  for (const line of clean(source).replace(address,'@').split('\n')) {
    const broken = line.includes('�');
    const pairs = [...line.matchAll(/(?:^|\s)([A-Za-z][\w.-]*)[ \t]*[:=]?[ \t]+([+-]?\d+(?:\.\d+)?%?)(?![\d.-])/g)];
    // A directory row has two identifiers. Embedded digits in garbled
    // words are not intermediate measurements on that row.
    const entry = /^(\d+(?:\.\d+)+)\s+.+?\s+(\d{1,4})$/.exec(line);
    if (entry && !output.split('\n').some(row => row.startsWith(entry[1]+' ') && row.endsWith(' '+entry[2]))) return false;
    const fields = !broken || /(?:^|\s)[A-Za-z] +[+-]?\d+(?:\.\d+)?%? +(?![xX] )[A-Za-z] +[+-]?\d/.test(line);
    const repeated = pairs.length > 1 && pairs.every(m=>m[1]===pairs[0][1]);
    let offset = 0;
    for (const match of line.matchAll(quantities)) {
      const token = compact(match[1]);
      // Only a missing glyph directly before the number may mask a sign.
      const masked = line[match.index-1] === '�';
      // Match bare values to bare candidates first, reserving measured
      // quantities for explicit units even if an identifier repeats.
      const locate = exact => values.findIndex((v,i) => {
        if (exact && !match[2] && v[2]) return false;
        if ((i<offset && (fields || match[2])) || used.has(i) || (match[2] && v[2]!==match[2])) return false;
        const value = compact(v[1]);
        return value===token || (masked && value.replace(/^[+-]/,'')===token);
      });
      const exact = locate(true);
      const pos = exact < 0 && !match[2] ? locate(false) : exact;
      if (pos<0) return false;
      used.add(pos);
      if ((!entry && fields && !repeated) || match[2] || /^[+-]/.test(token)) offset = pos+1;
    }
    for (const [,label,value] of pairs) {
      if (!fields || labels.includes(label+value)) continue;
      // A diagram heading can put its measurement before the label.
      if (/^#+ /.test(line) && values.some(m => m[2] && m[1]===value &&
          output.slice(m.index+m[0].length).trimStart().startsWith(label))) continue;
      return false;
    }
  }
  return true;
}

// A failed whole-page check must never authorize a weaker replacement.
// Keep the inspector block verbatim and separate independently verified
// lines from it. Blank lines break context at rejected regions.
function localTranscript(source, candidate) {
  if (source.length > 16000 || candidate.length > 16000 ||
      /```|~~~|^ *\|/m.test(source)) return;
  const original = source.split('\n').map(s=>s.trim()).filter(Boolean);
  const lines = candidate.split('\n');
  if (original.length > 400 || lines.length < 2 || lines.length > 400) return;
  const intact = new Set(original.filter(line => !line.includes('�')));
  // Include Latin labels and units outside the standard unit dictionary.
  const signature = s => /\p{N}/u.test(s)
    ? (s.normalize('NFKC').match(/[A-Za-zμΩ]+|[+−–-]?\d+(?:\.\d+)?|[%‰°×]/g)||[]).join(' ')
    : '';
  const rows = new Map();
  for (const line of original) {
    const key = signature(line);
    if (key) rows.set(key,rows.has(key) ? null : line);
  }
  const ambiguous = new Set();
  const seen = new Set();
  for (const line of lines) {
    const key = signature(line);
    if (key && seen.has(key)) ambiguous.add(key);
    seen.add(key);
  }
  // Keep an exact product identifier found in the source, never a
  // number with a unit, a signed quantity, or a substring of a model.
  const identifier = /(?<![\w.])[A-Za-z]{2,}\d[\w]*(?:-[\w]+)*(?![\w.-])/g;
  const ids = new Set(source.match(identifier));
  const fragments = [];
  let gap = false;
  for (const raw of lines) {
    let line = raw.trim();
    if (!line || intact.has(line) || !han.test(line) || /[|`<$]|^[#>\[]|https?:\/\//.test(line)) {
      gap = true;
      continue;
    }
    const key = signature(line);
    if (key || /\p{N}/u.test(line)) {
      const row = rows.get(key);
      // Require a single source row, the same ordered digits and the
      // existing numeric checks in both directions (including units).
      if (!row || ambiguous.has(key) || !bindsFields(row,line) ||
          !preservesValues(row,line) || !preservesValues(line,row)) {
        // For conflicting rows keep only prose. Elide the entire adjacent
        // non-Han span, including the unit, sign, label or exponent.
        line = line.replace(/[^\p{Script=Han}，。；：、！？]+/gu, span => {
          const other = span.replace(identifier,id=>ids.has(id) ? '' : id);
          return /\p{N}/u.test(other) ? '[…]' : span;
        });
        if ((line.match(/\p{Script=Han}/gu)?.length || 0)<5) {
          gap = true;
          continue;
        }
      } else rows.delete(key);
    }
    if (gap && fragments.length) fragments.push('');
    fragments.push(line);
    gap = false;
  }
  const transcript = fragments.join('\n');
  if ((transcript.match(/\p{Script=Han}/gu)?.length || 0) < 12) return;
  return transcript;
}

// A larger Han count does not prove that a warning survived. Count
// occurrences independently of line wrapping and Markdown emphasis.
function preservesReadableText(source, candidate) {
  const plain = s => s.normalize('NFKC').replace(/<\/?(?:sub|sup|u)>|\*\*|^#{1,6} +/gm,'');
  // Record word edges before removing spaces (STOP must not match STOPPER).
  const key = s => compact(s.replace(/\b/g,'\0'));
  const output = key(plain(candidate));
  const offsets = new Map();
  for (const span of plain(source).split(/[�\r\n]+/)) {
    const text = key(span);
    if (!/\p{L}/u.test(text)) continue;
    const at = output.indexOf(text, offsets.get(text) || 0);
    if (at < 0) return false;
    offsets.set(text, at + text.length);
  }
  return true;
}

function recoveredText(part, candidate, extras, index) {
  if (!candidate || candidate.includes('�') || /^\[Page \d+\]$/m.test(candidate)) return;
  const source = part.slice(part.indexOf('\n'));
  const count = s => s.match(/\p{Script=Han}/gu)?.length || 0;
  if (count(candidate) - count(source) < source.match(/�/g).length*.5) return;
  const valuesSafe = bindsFields(source,candidate) && preservesValues(source,candidate);
  if (valuesSafe && preservesReadableText(source,candidate)) return candidate.trim();
  if (!extras) return;
  // Keep the original when prose is missing. A numerically verified
  // transcript can still be shown separately within the spare budget.
  const transcript = valuesSafe ? candidate.trim() : localTranscript(source,candidate);
  if (!transcript) return;
  extras.set(index,transcript);
}

// Only after layout, coverage and encoding checks. One replacement mark
// denotes an unreadable span; never fuse numbers or touch grids and code.
export function compactRecoveryContext(text) {
  let fence = '';
  return text.split('\n').map(line => {
    const inside = fence;
    fence = fenceState(line, fence);
    if (inside || fence || !line.includes('��') || /[|`]/.test(line) || /^(?:    |\t)/.test(line)) return line;
    return line.replace(/�{2,}/g,'�');
  }).join('\n');
}

export function layoutPlan(text, layout, maxChars, pageCount) {
  let dictionary;
  const words = () => dictionary ??= wordList(text);
  const boundaries = boundaryPages(text);
  const tables = new Set(suspectPages(text, layout?.pagesWithTables));
  const columns = new Set(layout?.pagesWithColumns);
  const selected = [], seen = new Set(), duplicates = new Set();
  let offset = 0, gaps = 0, fence = '';
  const parts = splitPages(text);
  for (const [i, part] of parts.entries()) {
    // Fence state belongs to the document. A closing fence at the top
    // of a page must not be reinterpreted as a fresh opening delimiter.
    const continuation = !!fence;
    fence = fenceState(part,fence);
    const n = Number(/^\[Page (\d+)\]/.exec(part)?.[1]);
    if (seen.has(n)) duplicates.add(n);
    seen.add(n);
    // The flat fallback cannot reproduce a Markdown grid. Keep those
    // pages for the table-specific passes even when their labels are bad.
    const recover = damaged(part) && !/^\|.*\|$/m.test(part) && !fence && (parts[i+1]?.startsWith('[Page '+(n+1)+']') ||
      (i === parts.length-1 && n === pageCount));
    const gap = pageCount > 32 && !fence && !continuation && n && gaps < 3 &&
      n+2 <= pageCount && parts[i+1]?.startsWith('[Page '+(n+2)+']') &&
      part.length < 24000 && !part.includes('|') && !part.includes('```');
    if (gap) gaps++;
    const header = /^\| *\| *\p{Script=Han}/mu.test(part);
    if (!continuation && n && offset < maxChars && (header || gap || recover || boundaries.has(n) || tables.has(n) || needsProse(part, columns.has(n), words))) {
      selected.push({ i, n, maxChars, recover, gap, header, edge: boundaries.has(n), table: tables.has(n), columns: columns.has(n) });
    }
    offset += part.length;
  }
  return selected.filter(p => !duplicates.has(p.n));
}

const wordList = text => new Set(text.slice(0,500000).toLowerCase().match(/[a-z]+(?:-[a-z]+)*/g));

// Verify both sides of a missing boundary in the existing PDF.js pass.
// Only insert an anchor at a line break. Never rewrite the original glyphs.
async function splitGap(part, n, items, doc, signal) {
  const keys = items => compact(items.map(t => t.str || '').join(''));
  const end = keys(items).slice(-32);
  const plain = compact(part);
  if (end.length < 32 || !plain.includes(end) || plain.indexOf(end)!==plain.lastIndexOf(end)) return;
  const page = await doc.getPage(n+1);
  try {
    const head = keys((await page.getTextContent()).items).slice(0,32);
    signal.throwIfAborted();
    if (head.length < 32 || plain.indexOf(head)!==plain.lastIndexOf(head) || !plain.includes(end+head)) return;
    let offset = 0;
    for (const line of part.split('\n')) {
      if (compact(line).startsWith(head)) return part.slice(0,offset)+'[Page '+(n+1)+']\n\n'+part.slice(offset);
      offset += line.length+1;
    }
  } finally { page.cleanup(); }
}

export async function repairPages(text, selected, doc, OPS, signal, progress = {}, reconstruct) {
  const stats = progress.stats = { selected: selected.length, read: 0, changed: 0, failed: 0, tables: 0 };
  const deadline = performance.now() + 3500;
  const parts = splitPages(text);
  const words = wordList(text);
  const evidence = new Map();
  progress.snapshot = () => parts.join('');
  const limit = selected[0]?.maxChars ?? 0;
  const extras = text.length < limit ? new Map() : null;
  for (const {i,n,table,columns,edge,recover,gap,header} of selected) {
    signal.throwIfAborted();
    if (performance.now() >= deadline) { stats.limited = true; break; }
    if (n > doc.numPages) continue;
    let page;
    try {
      page = await doc.getPage(n);
      const { items } = await page.getTextContent();
      signal.throwIfAborted();
      stats.read++;
      const before = parts[i];
      if (gap) {
        const split = await splitGap(before,n,items,doc,signal);
        if (split) {
          parts[i] = split;
          stats.gaps = (stats.gaps || 0)+1;
          stats.changed++;
          continue;
        }
      }
      if (recover && reconstruct && !page.rotate) {
        const candidate = recoveredText(before, reconstruct(items),extras,i);
        if (candidate) {
          parts[i] = '[Page '+n+']\n\n'+candidate+'\n\n';
          stats.recovered = (stats.recovered || 0)+1;
          stats.changed++;
          continue;
        }
        // Do not further normalize a page with unreliable character data.
        continue;
      }
      if (edge && !page.rotate) evidence.set(n, edgeEvidence(items, page.view));
      if (header && !page.rotate) parts[i] = repairSplitHeaders(parts[i],items);
      if (table && !page.rotate) {
        parts[i] = projectTables(parts[i], items);
        if (needsRuledTable(parts[i])) {
          parts[i] = repairRuledTable(parts[i], items, await page.getOperatorList(), OPS);
        }
      }
      if (before !== parts[i]) stats.tables++;
      if (!page.rotate) parts[i] = repairProse(parts[i], items, page.view, columns, words);
      if (before !== parts[i]) stats.changed++;
    } catch (error) {
      signal.throwIfAborted();
      stats.failed++;
      console.warn('browsa: skipped PDF layout repair on page', n, error);
    } finally {
      page?.cleanup();
    }
  }
  const body = parts.join('');
  const result = evidence.size ? joinPages(body, evidence) : body;
  if (!extras?.size) return result;
  // Only use spare capacity after normal repairs and joins. An excerpt
  // must never push later pages out of the attachment or become a seam.
  let remaining = limit-result.length;
  const additions = new Map();
  for (const [index,transcript] of extras) {
    const note = additions.size ? 'verify source.' :
      'separate excerpts, not new records. […] marks omitted spans. Verify values against the source.';
    const extra = '\n\n[Partial text recovery: '+note+']\n'+transcript+'\n\n';
    if (extra.length+2 > remaining) continue;
    additions.set(parts[index].split('\n',1)[0],extra);
    remaining -= extra.length+2;
  }
  stats.partial = additions.size;
  if (!additions.size) return result;
  return splitPages(result).map(part=>{
    const extra = additions.get(part.split('\n',1)[0]);
    return extra ? part+extra : part;
  }).join('');
}
