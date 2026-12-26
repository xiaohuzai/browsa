// Structural markers shared by the inspector post-processors.
export const splitPages = text => text.split(/(?=^\[Page \d+\]$)/m);
export const cells = line => line.slice(1,-1).split('|').map(s=>s.trim());

function plain(line) {
  return line.replace(/<\/?(?:u|b|i)>|[*_#]/gi,'').trim();
}

export function tableLabel(line) {
  return /^(?:table\s+(?:[A-Z]?\d|[IVXLCDM]+\b)|[续續]?表\s*[一二三四五六七八九十\d]|units?\b|单位|單位)/i.test(plain(line));
}

// The caption may be below the grid. Do not consume it as page furniture
// or transfer rows under another caption. A lone title is ambiguous.
export function compatibleCaptions(before, after) {
  const previous = before.trimEnd().split('\n').at(-1);
  const next = after.trimStart().split('\n',1)[0];
  const left = tableLabel(previous), right = tableLabel(next);
  if (!left && !right) return true;
  if (!left || !right) return false;
  const key = s => plain(s).replace(/\s*\(continued\)$/i,'').replace(/^[续續]表/,'表');
  return key(previous) === key(next);
}

// A closing fence can share its line with prose in inspector Markdown.
export function fenceState(text, open = '') {
  if (!text.includes("```") && !text.includes("~~~")) return open;
  for (const [,mark] of text.matchAll(/^ {0,3}(`{3,}|~{3,})/gm)) {
    if (!open) open = mark;
    else if (mark.startsWith(open)) open = '';
  }
  return open;
}
