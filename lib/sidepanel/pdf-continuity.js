import { cells, compatibleCaptions, fenceState, splitPages } from './pdf-structure.js';

// Inspector can omit boundaries for table-only and image-only pages.
// Re-read just the ambiguous spans. Never assign a page by counting blocks.
export function restoreMarkers(result, readPage, stats = {}, budgetMs = 180) {
  const deadline = performance.now() + budgetMs;
  Object.assign(stats, { reads: 0, recovered: 0, skipped: 0 });
  const { markdown, pageCount } = result;
  if (!markdown || pageCount < 2 || !Number.isInteger(pageCount)) return markdown;
  const markers = [...markdown.matchAll(/^<!-- Page (\d+) -->$/gm)];
  if (markers.length >= pageCount || pageCount - markers.length > 6) return markdown;
  const starts = markers.map(m => ({ n: Number(m[1]), index: m.index }));
  if (starts.some(({n},i) => n < 1 || n > pageCount || (i && n <= starts[i-1].n))) return markdown;
  if (starts[0]?.n !== 1) starts.unshift({n: 0, index: 0});
  starts.push({n: pageCount+1, index: markdown.length});
  const scans = new Set(result.ocrReasonsByPage?.filter(p => p.reasons.includes('scanned')).map(p => p.page));
  let fixed = markdown;
  // One synchronous WASM read cannot be interrupted. Limit both launches
  // and elapsed time, and keep earlier verified spans if a later one fails.
  gaps: for (let i = starts.length-2; i >= 0; i--) {
    const {n,index} = starts[i], next = starts[i+1];
    if (next.n === n+1) continue;
    const source = markdown.slice(index,next.index).trim();
    const pages = [], bodies = [];
    for (let p = Math.max(1,n); p < next.n; p++) {
      if (stats.reads >= 6 || performance.now() >= deadline) {
        stats.limited = true;
        break gaps;
      }
      const marker = '<!-- Page ' + p + ' -->';
      let raw;
      stats.reads++;
      try { raw = readPage(p)?.trim(); } catch { /* retain this original span */ }
      if (raw == null) { stats.skipped++; continue gaps; }
      const body = raw.startsWith(marker) ? raw.slice(marker.length).trim() : raw;
      if (body.includes('<!-- Page ') || (!body && !scans.has(p))) {
        stats.skipped++;
        continue gaps;
      }
      if (body) bodies.push(body);
      pages.push(marker+'\n\n'+(body || '[Image-only page]'));
    }
    const existing = n ? source.slice(('<!-- Page '+n+' -->').length).trim() : source;
    if (bodies.join('\n\n') !== existing) { stats.skipped++; continue; }
    fixed = fixed.slice(0,index)+pages.join('\n\n')+'\n\n'+fixed.slice(next.index);
    stats.recovered += next.n-n-1;
  }
  return fixed;
}

const pageStart = /^\[Page (\d+)\]$/gm;
const compact = s => s.replace(/\s/g,'');


// Keep only edge evidence. Coordinates are fractions of the physical page.
export function edgeEvidence(items, [x0,y0,x1,y1]) {
  const edges = [];
  for (const {str, transform, width} of items) {
    if (!str?.trim() || !transform) continue;
    const [a,b,c,size,x,y] = transform;
    const pos = (y-y0)/(y1-y0);
    if (a <= 0 || b || c || size <= 1 || (pos > .22 && pos < .78)) continue;
    edges.push({ text: compact(str), x:(x-x0)/(x1-x0), end:(x-x0+(width||0))/(x1-x0), y:pos, size });
    if (edges.length > 500) return [];
  }
  return edges;
}

function paragraphJoin(a,b) {
  if (/\S@\S|^(?:<sup>|[⁰¹²³⁴⁵⁶⁷⁸⁹†‡※①-⑳])|^(?:correspondence|contact|e-mail)\b/i.test(a)) return null;
  if (/^(?:local |function |return |const |let |var |else\b|error\()|[{}]|;\s*\w+\s*=|\b(?:then|else|end)$/.test(b) ||
      /[{}]|;\s*\w+\s*=|\b(?:then|else|end)$/.test(a)) return null;
  if (a.length < 12 || b.length < 8 || a.length > 5000 || b.length > 5000 ||
      /^(?:［\d+］|Table\s+\d|Fig\.\s*\d|图\s*\d|表\s*\d)/i.test(a) || /[|`$]|https?:\/\//.test(a+b) ||
      /^(?:\s|[#>*+\[－-]|\d+[.)])/.test(a) || /^(?:图|表|注[:：]|参考文献)/.test(b)) return null;
  if (/\p{Script=Han}$/u.test(a) && /^\p{Script=Han}/u.test(b)) return '';
  if (/[a-z]$/.test(a) && /^[a-z]/.test(b) && !/^(?:figure|table|chapter)\b/i.test(b)) return ' ';
  return null;
}

function boundaries(text) {
  const pages = [...text.matchAll(pageStart)];
  if (pages.length < 2) return [];
  let open = fenceState(text.slice(0,pages[0].index));
  if (pages.some((m,i) => i && +m[1] <= +pages[i-1][1])) return [];
  return pages.slice(1).flatMap((m,i) => {
    const n = +m[1];
    const left = text.slice(pages[i].index+pages[i][0].length,m.index).trimEnd();
    open = fenceState(left,open);
    if (open || n !== +pages[i][1]+1) return [];
    const right = text.slice(m.index+m[0].length,pages[i+2]?.index).trimStart();
    const a = left.slice(left.lastIndexOf('\n')+1);
    const b = right.split('\n',1)[0];
    if (a.startsWith('|') && b.startsWith('|')) return [{ n, table:true }];
    const space = paragraphJoin(a,b);
    return space === null ? [] : [{ n, space }];
  });
}

export function boundaryPages(text) {
  return new Set(boundaries(text).flatMap(({n}) => [n-1,n]));
}

function alignedParagraph(a,b,prev,next) {
  const end = compact(a), start = compact(b);
  const left = prev.filter(t => t.y <= .16 && end.endsWith(t.text) &&
    (t.text.length >= 3 || (t.x > .75 && /^\p{Script=Han}{2}$/u.test(t.text))));
  const right = next.filter(t => t.y >= .84 && t.x <= .23 && t.text.length >= 3 && start.startsWith(t.text));
  if (left.length !== 1 || right.length !== 1 || Math.abs(left[0].size/right[0].size-1) >= .1) return false;
  // A left-column tail is not the end of the reading order when another
  // body column still has text. Ignore short page numbers and running labels.
  // Reject continuations already interleaved with a neighboring column.
  const head = right[0];
  const line = next.filter(t => t.x >= head.x && Math.abs(t.y-head.y)<.005)
    .sort((a,b) => a.x-b.x);
  for (let i=1; i<line.length; i++) {
    if (line[i].x-(line[i-1].end ?? line[i-1].x) < .032) continue;
    // A column can start with several short, separately positioned words.
    const key = line.slice(i).map(t => t.text).join('').slice(0,12);
    if (key.length >= 8 && start.slice(head.text.length,head.text.length+48).includes(key)) return false;
  }
  const tail = left[0];
  return !prev.some(t => t !== tail && tail.x < .5 && t.x > .5 && t.x > tail.x+.18 &&
    t.y <= tail.y+.005 && t.text.length >= 10 && Math.abs(t.size/tail.size-1)<.1);
}

function tableBlock(block) {
  const rows = block.split('\n');
  if (rows.length < 4 || rows.length > 250 || rows.some(s => !/^\|.*\|$/.test(s) || s.includes('\\|'))) return;
  const [header, rule, ...data] = rows.map(cells);
  if (header.length < 3 || header.length > 24 || header.includes('') || header.includes('Source page') ||
      rule.some(s => !/^:?-{3,}:?$/.test(s)) || [rule,...data].some(r => r.length !== header.length)) return;
  return { header, rule, data, rows };
}

// A repeated header alone is weak evidence. Require both physical margins,
// matching column starts, numeric column types, and distinct records.
function mergeTable(a,b,prev,next,n,extending) {
  const first = tableBlock(a), second = tableBlock(b);
  if (!first || !second || first.rows[0] !== second.rows[0] || first.rows[1] !== second.rows[1]) return;
  if (first.rows.some((s,i) => i >= 2 && second.rows.includes(s))) return;
  const tail = first.data.at(-1);
  const numeric = v => /^[+−-]?\d+(?:\.\d+)?%?$/.test(v);
  if (!tail.some(numeric) || tail.some((v,i) => numeric(v) !== numeric(second.data[0][i]))) return;
  let lastX = -1, headerY, nextY, tailY, headY;
  for (const [i,label] of first.header.entries()) {
    const l = prev.filter(t => (extending ? t.y >= .84 : t.y <= .22) && t.text === compact(label));
    const r = next.filter(t => t.y >= .84 && t.text === compact(label));
    if (l.length !== 1 || r.length !== 1 || l[0].x <= lastX ||
        Math.abs(l[0].x-r[0].x) > .015 || Math.abs(l[0].size-r[0].size) > 1) return;
    headerY ??= l[0].y;
    nextY ??= r[0].y;
    if (Math.abs(l[0].y-headerY) > .008 || Math.abs(r[0].y-nextY) > .008) return;
    lastX = l[0].x;
    const head = next.filter(t => t.y < nextY && t.text === compact(second.data[0][i]) &&
        Math.abs(t.x-lastX) < .04);
    const foot = prev.filter(t => t.y < .13 && t.y < headerY && t.text === compact(tail[i]) &&
        Math.abs(t.x-lastX) < .04);
    if (head.length !== 1 || foot.length !== 1) return;
    headY ??= head[0].y;
    tailY ??= foot[0].y;
    if (Math.abs(head[0].y-headY) > .008 || Math.abs(foot[0].y-tailY) > .008) return;
  }
  return [first.rows[0]+'Source page|',first.rows[1]+'---|',
    ...first.rows.slice(2).map(s => s+(n-1)+'|'), ...second.rows.slice(2).map(s => s+n+'|')].join('\n');
}

// Keep standalone [Page N] anchors for citation and summarization. A joined
// block carries its own range or per-row sources before the next page resumes.
export function joinPages(text, evidence) {
  const parts = splitPages(text);
  const index = new Map(parts.map((part,i) => [Number(/^\[Page (\d+)\]/.exec(part)?.[1]),i]));
  let chain;
  for (const { n, table, space } of boundaries(text)) {
    const prev = evidence.get(n-1), next = evidence.get(n);
    if (!prev?.length || !next?.length) continue;
    const i = index.get(n);
    if (!i) continue;
    const left = parts[i-1].trimEnd(), marker = '[Page '+n+']';
    const right = parts[i].slice(marker.length).trimStart();
    const sep = table ? '\n\n' : '\n';
    const start = left.lastIndexOf(sep)+sep.length;
    const a = left.slice(start), b = right.split(sep,1)[0];
    let joined, consumed = b.length;
    if (table) {
      // A middle page consisting entirely of the continued table has
      // already been consumed. Validate this seam against its original rows.
      const extending = chain?.page === n-1 && left === '[Page '+(n-1)+']';
      const before = extending ? chain.before : left.slice(0,start);
      if (!compatibleCaptions(before,right.slice(b.length))) continue;
      joined = mergeTable(extending ? chain.block : a,b,prev,next,n,extending);
      if (!joined) continue;
      if (extending) {
        const extra = joined.split('\n').slice(chain.block.split('\n').length);
        parts[chain.origin] = parts[chain.origin].trimEnd()+'\n'+extra.join('\n')+'\n\n';
      } else {
        parts[i-1] = left.slice(0,start)+joined+'\n\n';
      }
      chain = { page:n, block:b, before, origin:extending ? chain.origin : i-1 };
    } else {
      if (paragraphJoin(a,b) !== space || !alignedParagraph(a,b,prev,next)) continue;
      // Leave subsequent sentences on the page where they actually start.
      const stop = /[。！？]|[!?](?=\s|$)|(?<!\b(?:e\.g|i\.e|Dr|Mr|Ms|Fig|Eq))\.(?=\s+(?:[A-Z]|\d+[.)])|$)|(?<=[a-z])\.(?=[A-Z][a-z])/u.exec(b);
      if (stop) consumed = stop.index+1;
      joined = '[pp. '+(n-1)+'–'+n+'] '+a+space+b.slice(0,consumed);
      parts[i-1] = left.slice(0,start)+joined+'\n\n';
    }
    parts[i] = marker+'\n\n'+right.slice(consumed).trimStart();
  }
  return parts.join('').trimEnd();
}

// Derive navigation only from an ordered series of numbered headings.
// Exclude equations, running titles, authors, captions and fenced examples.
function chapterNumber(label) {
  const digits = label.match(/^第(.+?)[章篇节]/u)?.[1];
  if (/^\d+$/.test(digits)) return Number(digits);
  let n = 0, unit = 0;
  for (const c of digits || '') {
    const power = { 十:10, 百:100 }[c];
    if (power) { n += (unit || 1)*power; unit = 0; }
    else unit = unit*10 + '零一二三四五六七八九'.indexOf(c.replace('〇','零').replace('两','二'));
  }
  return n+unit;
}

export function sectionIndex(text, pageCount) {
  let lastChapter = -1;
  const sections = [];
  let page = 0, fence = '', previous = -1;
  for (const line of text.split('\n')) {
    const previousFence = fence;
    fence = fenceState(line,fence);
    if (previousFence || fence) continue;
    const anchor = /^\[Page (\d+)\]$/.exec(line);
    if (anchor) {
      if (+anchor[1] !== page+1) return [];
      page = +anchor[1];
      continue;
    }
    if (sections.length >= 120) continue;
    const chapter = /^#{1,6} +(第[一二三四五六七八九十百零〇两\d]{1,6}[章篇节] *\p{L}[^<>|]{0,100})$/u.exec(line);
    if (page && chapter) {
      const number = chapterNumber(chapter[1]);
      if (number <= lastChapter) return [];
      lastChapter = number;
      sections.push({ title:chapter[1], level:1, page });
      continue;
    }
    const heading = /^#{1,6} +((\d{1,3}(?:\.\d{1,3}){0,4})[.、]? +\p{L}[^<>|]{0,105})$/u.exec(line);
    if (!page || !heading) continue;
    const numbers = heading[2].split('.');
    if (numbers.length === 1) {
      if (+numbers[0] <= previous) return [];
      previous = +numbers[0];
    } else if (+numbers[0] !== previous) continue;
    sections.push({ title:heading[1], level:numbers.length, page });
  }
  return (!pageCount || page === pageCount) && sections.length >= 3 && sections[0].page !== sections.at(-1).page ? sections : [];
}

// A page count describes the file, not the excerpt. Do not count an empty
// trailing marker left by the Markdown truncation point as readable content.
export function pageCoverage(text, total, truncated) {
  const body = text.replace(/\s*\[\.\.\. truncated at \d+ chars \.\.\.\]\s*$/, '');
  const matches = [...body.matchAll(pageStart)];
  let first = null, last = null, marked = 0, uncertain = false;
  for (const [i, match] of matches.entries()) {
    const n = Number(match[1]);
    const content = body.slice(match.index + match[0].length, matches[i+1]?.index).trim();
    if (!content && truncated && i === matches.length-1) break;
    if (n !== (last || 0)+1 || n > total) uncertain = true;
    if (!n || n > total) continue;
    first ??= n;
    last = n;
    marked++;
  }
  uncertain ||= !marked || (!truncated && last !== total);
  return { first, last, marked, uncertain, truncated: !!truncated };
}
