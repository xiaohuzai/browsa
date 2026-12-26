// Conservative repairs on inspector Markdown. Never infer a missing number.
// Reuse inspector spelling/markup unless PDF.js provides matching glyphs.
import { cells, fenceState, splitPages } from './pdf-structure.js';
const row = values => '|' + values.join('|') + '|';
const decimal = /^[+−–-]?\d+(?:\. *\d+)?$/;
const separator = /^:?-{3,}:?$/;

function* tables(lines) {
  let fence = '';
  for (let i = 0; i < lines.length; i++) {
    const previousFence = fence;
    fence = fenceState(lines[i],fence);
    if (previousFence || fence) continue;
    if (!lines[i].startsWith('|') || !lines[i].endsWith('|')) continue;
    const start = i;
    while (lines[i+1]?.startsWith('|') && lines[i+1].endsWith('|')) i++;
    if (i - start < 2 || i - start > 200) continue;
    const block = lines.slice(start, i+1);
    if (block.some(line => line.includes('\\|') || line.length > 8192)) continue;
    const [header, rule, ...body] = block.map(cells);
    if (header.length < 3 || header.length > 32 || !rule.every(s => separator.test(s))) continue;
    if ([rule, ...body].some(r => r.length !== header.length)) continue;
    yield { start, end: i+1, header, rule, body };
  }
}

// In a wrapped header the unsplit labels sit halfway between the
// two baselines. A normal data record has no such middle baseline.
function centeredHeader(header, lower, items) {
  const runs = items.filter(t => t.str?.trim() && t.transform && !t.transform[1] && !t.transform[2])
    .map(t => ({text:t.str.trim(), x:t.transform[4]+t.width/2, y:t.transform[5], size:t.height}));
  const anchors = runs.filter(t => t.text === lower[0]);
  if (anchors.length !== 1) return false;
  const anchor = anchors[0], size = anchor.size;
  if (!(size>1)) return false;
  let x = anchor.x, step;
  for (let i=1; i<header.length; i++) {
    const paired = header[i] && lower[i];
    const upper = runs.filter(t => t.text === (header[i] || lower[i]) && t.x > x &&
      Math.abs(t.size-size)<size*.15 && Math.abs(t.y-anchor.y) < size*1.25);
    if (upper.length !== 1) return false;
    const label = upper[0];
    x = label.x;
    if (!paired) {
      if (Math.abs(label.y-anchor.y)>size*.2) return false;
      continue;
    }
    step ??= label.y-anchor.y;
    if (step<size*.4 || Math.abs(label.y-anchor.y-step)>size*.2) return false;
    if (runs.filter(t => t.text === lower[i] && Math.abs(t.x-x)<size*.6 &&
        Math.abs(t.y-anchor.y+step)<size*.2).length !== 1) return false;
  }
  return true;
}

export function repairSplitHeaders(text, items) {
  if (!/\| *\|/.test(text)) return text;
  const lines = text.split('\n');
  for (const { start, end, header, rule, body } of tables(lines)) {
    const [lower, ...data] = body;
    // Empty upper stub, complementary Han fragments and repeated short
    // suffixes distinguish wrapped labels from an ordinary first data row.
    if (header[0] || !lower[0] || data.length < 2) continue;
    if (![...header, ...lower].every(s => /^\p{Script=Han}{0,8}$/u.test(s))) continue;
    const paired = lower.filter((s,i) => header[i] && s);
    if (paired.length < 2 || new Set(paired).size === paired.length) continue;
    // A spanning group (e.g. 年度 above separate 年/季 columns) has
    // non-complementary subheads. Accept only short continuation fragments.
    if (paired.some(s => s.length > 3)) continue;
    const labels = header.map((s,i) => s + lower[i]);
    if (labels.includes('') || new Set(labels).size !== labels.length) continue;
    const numeric = labels.map((_,i) => i > 0 && data.every(r => decimal.test(r[i])));
    if (numeric.filter(Boolean).length < 2 || !centeredHeader(header,lower,items || [])) continue;
    const last = data.at(-1);
    const note = /\s+((?:注|备注|Note)[:：].+)$/u.exec(last[0]);
    if (note) last[0] = last[0].slice(0, note.index);
    const rows = data.map(r => row(r.map((s,i) => numeric[i] ? s.replace(/\. +/, '.') : s)));
    // Keep line indexes stable while scanning subsequent tables.
    lines[start] = row(labels);
    lines[start+1] = row(rule);
    lines[start+2] = rows.join('\n') + (note ? '\n\n' + note[1] : '');
    lines.fill(null, start+3, end);
  }
  return lines.filter(s => s !== null).join('\n');
}


const pageNumber = part => Number(/^\[Page (\d+)\]/.exec(part)?.[1]);
function merged(values) {
  return values.slice(1).some(s => /[·×x]\s*10.*[·×x]\s*10/.test(s));
}

export function suspectPages(text, flagged) {
  if (!flagged?.length || !text.includes('|')) return [];
  const candidates = new Set(flagged);
  return splitPages(text).filter(part => candidates.has(pageNumber(part)) && uncertainTable(part)).map(pageNumber);
}

// PDF.js 6 packs stroked straight segments as [move,x,y,line,x,y].
// Only use full-height column boundaries and three spanning rules (top,
// header separator, bottom) drawn together in untransformed page space.
function* grids({ fnArray, argsArray }, OPS) {
  let transformed = false;
  const stack = [];
  for (let i = 0; i < fnArray.length; i++) {
    const op = fnArray[i];
    if (op === OPS.save || op === OPS.paintFormXObjectBegin) stack.push(transformed);
    if (op === OPS.transform || op === OPS.paintFormXObjectBegin) transformed = true;
    if (op === OPS.restore || op === OPS.paintFormXObjectEnd) transformed = stack.pop() ?? true;
    if (transformed || op !== OPS.constructPath) continue;
    const [paint, paths] = argsArray[i];
    if (paint !== OPS.stroke || paths?.length !== 1) continue;
    const path = paths[0];
    if (!path || path.length % 6 || path.length > 204) continue;
    const horizontal = [], vertical = [];
    for (let j = 0; j < path.length; j += 6) {
      if (path[j] !== 0 || path[j+3] !== 1) break;
      const x = path[j+1], y = path[j+2], u = path[j+4], v = path[j+5];
      if (y === v) horizontal.push({ y, left: Math.min(x,u), right: Math.max(x,u) });
      else if (x === u) vertical.push({ x, top: Math.max(y,v), bottom: Math.min(y,v) });
    }
    if (horizontal.length !== 3 || vertical.length < 2 ||
        (horizontal.length + vertical.length)*6 !== path.length) continue;
    horizontal.sort((a,b) => b.y - a.y);
    const [{ left, right, y: top }, { y: mid }, { y: bottom }] = horizontal;
    if (horizontal.some(h => Math.abs(h.left-left) > 1 || Math.abs(h.right-right) > 1)) continue;
    if (vertical.some(v => Math.abs(v.top-top) > 1 || Math.abs(v.bottom-bottom) > 1)) continue;
    const edges = [left, ...vertical.map(v => v.x).filter(x => x > left+1 && x < right-1), right];
    yield { edges: edges.sort((a,b) => a-b), top, mid, bottom };
  }
}

function numberCell(runs, y, size) {
  let value = '';
  for (const run of runs) {
    const offset = (run.y - y) / size;
    if (Math.abs(offset) < .16) value += run.str;
    else if (offset > .2 && offset < .75 && run.size < size*.9 && /^[+−–-]?\d+$/.test(run.str)) {
      value += '<sup>' + run.str + '</sup>';
    } else return null;
  }
  // Spaces between separate numbers must not turn two values into one.
  if (/\d\s+\d/.test(value)) return null;
  value = value.replace(/\s/g, '');
  if (decimal.test(value)) return value;
  const parts = /^([+−–-]?\d+(?:\.\d+)?)([·×x])(10<sup>[+−–-]?\d+<\/sup>)$/.exec(value);
  return parts ? parts.slice(1).join(' ') : null;
}

function matrix(items, { edges, top, mid, bottom }) {
  const columns = edges.slice(1).map(() => ({ title: [], data: [] }));
  for (const { str, transform, width, height } of items) {
    if (!str?.trim()) continue;
    const [a,b,c,d,x,y] = transform;
    if (y <= bottom || y >= top || x < edges[0]-1 || x >= edges.at(-1)) continue;
    const index = edges.findIndex(edge => edge > x + width/2) - 1;
    if (!columns[index] || x < edges[index]-1 || x+width > edges[index+1]+1 ||
        b || c || a <= 0 || d <= 0 || height <= 1 || /[|\r\n]/.test(str)) return null;
    columns[index][y > mid ? 'title' : 'data'].push({ str: str.trim(), x, y, size: height });
  }
  const titles = columns.map(col => col.title.sort((a,b) => a.x-b.x).map(t => t.str).join(''));
  const labels = columns[0].data.sort((a,b) => b.y-a.y);
  if (titles.includes('') || labels.length < 2 || labels.length > 40) return null;
  if (labels.some((l,i) => i && labels[i-1].y - l.y < 1.5 * Math.max(l.size, labels[i-1].size))) return null;
  const rows = labels.map(label => [label.str]);
  for (const col of columns.slice(1)) {
    const groups = labels.map(() => []);
    for (const t of col.data) {
      const i = labels.findIndex(l => Math.abs(l.y - t.y) < l.size * .75);
      if (i < 0) return null;
      groups[i].push(t);
    }
    for (const [i, group] of groups.entries()) {
      const value = numberCell(group.sort((a,b) => a.x-b.x), labels[i].y, labels[i].size);
      if (!value) return null;
      rows[i].push(value);
    }
  }
  return { titles, rows };
}

// Compare every column in source order, including signs, units and exponents.
// Keep inspector's richer header markup. Never invent a lost column unless
// its heading AND each of its values are present in adjacent paragraphs.
function key(s) {
  return s.normalize('NFKC').replace(/<\/?(?:sub|sup)>|[\s*]/g, '');
}

function replacement(lines, { header, body, end }, { titles, rows }) {
  const [combined, ...spill] = body;
  if (!header.every((s,i) => key(s) === key(titles[i]))) return null;
  if (combined[0] !== rows.map(r => r[0]).join(' ')) return null;
  // Keep row boundaries when comparing numbers: 1 23 and 12 3 differ.
  for (let i = 1; i < header.length; i++) {
    const source = combined[i].replace(/<\/?sup>/g, '').replace(/\s+/g, ' ');
    const expected = rows.map(r => r[i].replace(/<\/?sup>/g, '')).join(' ');
    if (source !== expected) return null;
  }
  let stop = end;
  const names = [...header];
  if (titles.length === header.length+1) {
    while (lines[stop] === '') stop++;
    if (!lines[stop] || key(lines[stop]) !== key(titles.at(-1))) return null;
    names.push(lines[stop++]);
    for (const r of rows) {
      while (lines[stop] === '') stop++;
      if (!lines[stop] || key(lines[stop++]) !== key(r.at(-1))) return null;
    }
  }
  // A ragged paragraph accidentally absorbed below the bottom rule is
  // retained verbatim inside each nonempty cell. Never discard extra data rows.
  if (spill.some(r => (!r.includes('') && !r.some(s => s.length > 120)) ||
      r.some(s => decimal.test(s) || /^[+−–-]?\d.*[·×x]\s*10.*<\/sup>$/.test(s)))) return null;
  const output = [row(names), row(names.map(() => '---')), ...rows.map(row)];
  for (const r of spill) output.push('', r.filter(Boolean).join(' '));
  if (lines[stop]) output.push('');
  return { stop, output };
}

// Other tables on this page may already have been repaired. Only request
// drawing operators for a remaining, unambiguous reconstruction candidate.
function ruledCandidate(lines) {
  const candidates = [...tables(lines)].filter(t => merged(t.body[0]));
  return candidates.length === 1 ? candidates[0] : null;
}

export function needsRuledTable(text) {
  return !!ruledCandidate(text.split('\n'));
}

export function repairRuledTable(part, items, ops, OPS) {
  const lines = part.split('\n');
  const table = ruledCandidate(lines);
  if (!table) return part;
  let match;
  let checked = 0;
  for (const grid of grids(ops, OPS)) {
    const extra = grid.edges.length-1-table.header.length;
    if (extra < 0 || extra > 1) continue;
    if (++checked > 16) return part;
    const data = matrix(items, grid);
    const patch = data && replacement(lines, table, data);
    if (!patch) continue;
    if (match) return part;
    match = patch;
  }
  if (!match) return part;
  lines.splice(table.start, match.stop-table.start, ...match.output);
  return lines.join('\n');
}

// Borderless tables have no dependable grid. Only project tokens already
// present in Markdown, requiring a unique geometric match for every value.
const powerBase = /^[+−–-]?\d+(?:\.\d+)?\s*[·×x]\s*10$/;
const squeeze = s => s.replace(/\s/g, '');
function collapsed({body}) {
  return body.length === 1 && body[0][0].length >= 18 &&
    body[0].slice(1).filter(s => (s.match(/\d+(?:\.\d+)?/g) || []).length >= 4).length >= 2;
}

function loosePowers({body,end}, lines) {
  if (!body.some(r => r.some(s => powerBase.test(s)))) return null;
  let i = end;
  while (lines[i] === '') i++;
  const strip = lines[i];
  if (!strip || strip.length > 4096 || !/^(?:<sup>[+−–-]?\d+<\/sup> *)+$/.test(strip)) return null;
  return { i, powers: strip.trim().split(/ +/) };
}

export function uncertainTable(text) {
  if (!text.includes('|')) return false;
  const lines = text.split('\n');
  for (const table of tables(lines)) {
    if (collapsed(table) || loosePowers(table, lines) || merged(table.body[0])) return true;
  }
  return false;
}

function bindPowers({body}, strip, runs) {
  const output = [];
  let k = 0;
  for (const values of body) {
    const bases = values.filter(v => powerBase.test(v));
    if (!bases.length) { output.push(row(values)); continue; }
    const labels = runs.filter(r => r.str === values[0]);
    if (labels.length !== 1) return;
    const label = labels[0];
    const line = runs.filter(r => r.x >= label.end-1 && Math.abs(r.y-label.y)<label.size*.75)
      .sort((a,b) => a.x-b.x);
    const found = [];
    for (const [j, exponent] of line.entries()) {
      const prev = line[j-1];
      if (!prev || !prev.str.endsWith('10') || Math.abs(exponent.x-prev.end) > label.size*.22 ||
          exponent.size >= label.size*.9 || exponent.y < label.y+label.size*.2 ||
          !/^[+−–-]?\d+$/.test(exponent.str)) continue;
      if (line[j+1] && Math.abs(line[j+1].x-exponent.x) < 1) return;
      // Find the complete mantissa on this baseline, never just a suffix.
      let start = j-1;
      while (start && line[start].x-line[start-1].end < label.size*.48 &&
          Math.abs(line[start-1].y-label.y) < label.size*.16) start--;
      const base = squeeze(line.slice(start,j).map(t=>t.str).join(''));
      if (powerBase.test(base)) found.push({base, tag:'<sup>'+exponent.str+'</sup>'});
    }
    if (found.length !== bases.length) return;
    let pos = 0;
    const copy = [...values];
    for (const [i,v] of values.entries()) {
      if (!powerBase.test(v)) continue;
      const token = found[pos++];
      if (token.base !== squeeze(v) || token.tag !== strip.powers[k++]) return;
      copy[i] += token.tag;
    }
    output.push(row(copy));
  }
  if (k === strip.powers.length) return output;
}

function unstack(values, runs) {
  // Group by repeated left edge. Search for a contiguous series of labels
  // matching the complete first cell, then match every other column at those y's.
  const tracks = [];
  for (const run of runs.slice().sort((a,b) => a.x-b.x)) {
    if (!tracks.length || run.x-tracks.at(-1).x > 1) tracks.push({x:run.x, items:[]});
    tracks.at(-1).items.push(run);
  }
  if (tracks.length > 200) return;
  const candidates = [];
  for (const track of tracks) {
    const sorted = track.items.sort((a,b) => b.y-a.y);
    for (const [i, first] of sorted.entries()) {
      if (!values[0].startsWith(first.str)) continue;
      const labels = [];
      for (const label of sorted.slice(i,i+100)) {
        if (labels.length && (labels.at(-1).y-label.y < .8*first.size ||
            labels.at(-1).y-label.y > 2.2*first.size)) break;
        labels.push(label);
        const names = labels.map(t=>t.str).join(' ');
        if (!values[0].startsWith(names)) break;
        if (names === values[0] && labels.length >= 4) candidates.push(labels);
      }
    }
  }
  if (candidates.length !== 1) return;
  const labels = candidates[0];
  const rows = labels.map(label => [label.str]);
  const aligned = labels.map(l => runs.filter(t => Math.abs(t.y-l.y)<l.size*.2).sort((a,b)=>a.x-b.x));
  let minX = Math.max(...labels.map(t=>t.end));
  for (const source of values.slice(1)) {
    if (!source) return;
    const matches = [];
    for (const track of tracks) {
      if (track.x < minX-1) continue;
      const column = labels.map(l => track.items.filter(t => Math.abs(t.y-l.y)<l.size*.2));
      if (column.some(group => group.length>1)) continue;
      const firsts = column.flat();
      if (firsts.length < 3) continue;
      const strings = column.map((group,i) => {
        if (!group.length) return '';
        const start = group[0];
        const rest = aligned[i].filter(t => t.x > start.x+1);
        let cell = start.str, end = start.end;
        for (const t of rest) {
          if (t.x-end > start.size*.65) break;
          cell += ' '+t.str;
          end = t.end;
        }
        return cell;
      });
      if (strings.filter(Boolean).join(' ') === source) matches.push({strings, x:track.x});
    }
    if (matches.length !== 1) return;
    minX = matches[0].x+2;
    rows.forEach((r,i)=>r.push(matches[0].strings[i]));
  }
  return rows.map(row);
}

export function projectTables(text, items) {
  if (items.length > 4000 || !uncertainTable(text)) return text;
  const runs = [];
  for (const {str,transform,width} of items) {
    if (!str?.trim() || !transform || !width || /[|\r\n]/.test(str)) continue;
    const [a,b,c,size,x,y] = transform;
    if (a<=0 || b || c || size<=1) continue;
    runs.push({str:str.trim(), x, y, size, end:x+width});
  }
  const lines = text.split('\n');
  for (const table of [...tables(lines)].reverse()) {
    const strip = loosePowers(table, lines);
    const patched = strip ? bindPowers(table,strip,runs)
      : collapsed(table) ? unstack(table.body[0],runs) : null;
    if (!patched) continue;
    const end = strip ? strip.i+1 : table.end;
    lines.splice(table.start+2,end-table.start-2,...patched);
  }
  return lines.join('\n');
}
