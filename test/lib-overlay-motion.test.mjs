// test/lib-overlay-motion.test.mjs — the open/close motion contract for the
// panel's overlays (2026-12-23): the three native <dialog>s, the two drawers
// and their scrim, the 目录 popover, and the send/stop icon.
//
// jsdom has no style engine and no transitions, so the stylesheet is pinned as
// text (comments stripped) and the JS with stubbed animations. Three legs:
//   1. everything that needs Chrome 117 (@starting-style, allow-discrete,
//      overlay) sits behind @supports — the Chrome 116 floor
//      (manifest minimum_chrome_version) keeps the instant toggle it has;
//   2. the entries that work on every Chrome stay OUTSIDE that guard, and the
//      guard never uses !important, so the global prefers-reduced-motion
//      blanket still wins;
//   3. a <dialog> exit only plays while the node is in the document, so every
//      close path goes through closeAndRemoveDialog() — never close()+remove().

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';

const read = (rel) => readFile(new URL(rel, import.meta.url), 'utf8');
const css = (await read('../sidepanel.css')).replace(/\/\*[\s\S]*?\*\//g, '');

// ─── a little stylesheet reader ─────────────────────────────────────────────
/** Top-level rules of a fragment: [{ prelude, body }], braces balanced. */
function rules(text) {
  const out = [];
  let depth = 0, start = 0, open = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '{') { if (depth === 0) open = i; depth++; }
    else if (c === '}') {
      depth--;
      if (depth === 0) { out.push({ prelude: text.slice(start, open).trim(), body: text.slice(open + 1, i) }); start = i + 1; }
    }
  }
  return out;
}
function declsOf(body) {
  const map = new Map();
  for (const part of body.split(';')) {
    const i = part.indexOf(':');
    if (i > 0) map.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  return map;
}
/** Style rules only, one entry per comma-separated selector. */
const styleRules = (text) => rules(text)
  .filter((r) => !r.prelude.startsWith('@'))
  .flatMap((r) => r.prelude.split(',').map((selector) => ({ selector: selector.trim(), decls: declsOf(r.body) })));
const pick = (list, selector) => {
  const hit = list.find((r) => r.selector === selector);
  assert.ok(hit, `rule "${selector}" not found`);
  return hit.decls;
};
const GUARD = 'transition-behavior: allow-discrete';
const isGuard = (r) => r.prelude.startsWith('@supports') && r.prelude.includes(GUARD);
const top = rules(css);
const guarded = top.filter(isGuard);
const outside = top.filter((r) => !isGuard(r)).map((r) => `${r.prelude} {${r.body}}`).join('\n');
const guardCss = guarded.map((r) => r.body).join('\n');
const G = styleRules(guardCss);
const S = rules(guardCss).filter((r) => r.prelude.startsWith('@starting-style')).flatMap((r) => styleRules(r.body));
/** Properties a `transition` shorthand lists, in order. */
const transitionProps = (decls) => (decls.get('transition') || '').split(',').map((s) => s.trim().split(/\s+/)[0]);
const transitionOf = (decls, prop) => (decls.get('transition') || '').split(',').map((s) => s.trim()).find((s) => s.startsWith(`${prop} `)) || '';

const DIALOGS = ['dialog.panel-modal', 'dialog.crop-modal', 'dialog.lightbox-overlay'];
const DRAWERS = ['.sessions-drawer', '.transcript-drawer'];
const SURFACES = [...DIALOGS, ...DRAWERS, '.sessions-backdrop', '.reply-toc[popover]'];
const OPEN_CLOCK = 'var(--dur-base)';

// ─── the stylesheet ─────────────────────────────────────────────────────────

test('overlay motion: everything that needs Chrome 117 sits behind @supports — the Chrome 116 floor keeps the instant toggle', () => {
  assert.ok(guarded.length >= 3, `expected the guarded blocks (drawers + scrim, popover, dialogs), found ${guarded.length}`);
  for (const g of guarded) {
    assert.match(g.prelude, /^@supports \(.*transition-behavior: allow-discrete.*\)$/, `guard condition: ${g.prelude}`);
  }
  // Outside the guards none of the surfaces declares motion state: on an
  // engine without the guard's features they must look exactly as before.
  const motionOnly = ['transition', 'transition-property', 'transition-behavior', 'transition-duration', 'opacity', 'translate', 'transform', 'pointer-events'];
  for (const r of styleRules(outside)) {
    const surface = SURFACES.find((s) => r.selector === s || r.selector.startsWith(`${s}[`) || r.selector.startsWith(`${s}:`));
    if (!surface) continue;
    for (const name of motionOnly) {
      assert.equal(r.decls.has(name), false, `"${r.selector}" declares ${name} outside the guard — that is motion state the Chrome 116 floor must not get`);
    }
  }
});

test('overlay motion: a guard that moves a top-layer surface requires overlay support; the in-document ones do not', () => {
  assert.ok(guarded.length >= 3, `expected the guarded blocks (drawers + scrim, popover, dialogs), found ${guarded.length}`);
  for (const g of guarded) {
    const topLayer = styleRules(g.body).some((r) => r.selector.startsWith('dialog.') || r.selector === '.reply-toc[popover]');
    assert.equal(g.prelude.includes('(overlay: auto)'), topLayer, `${g.prelude}: its rules ${topLayer ? 'enter' : 'never enter'} the top layer`);
  }
});

test('overlay motion: the three <dialog>s fade in on the base clock and out on the snap clock; only the panel card scales', () => {
  for (const s of DIALOGS) {
    const closed = pick(G, s);
    const open = pick(G, `${s}[open]`);
    assert.deepEqual(transitionProps(closed), ['opacity', 'display', 'overlay'], `${s}: the closed state's transition list`);
    for (const prop of ['display', 'overlay']) assert.ok(transitionOf(closed, prop).endsWith('allow-discrete'), `${s}: ${prop} must be allow-discrete, or the top layer drops the node at once`);
    assert.equal((closed.get('transition').match(/var\(--dur-snap\)/g) || []).length, 3, `${s}: the way out runs on --dur-snap`);
    assert.equal(closed.get('opacity'), '0', `${s}: closed is transparent`);
    assert.equal(closed.get('pointer-events'), 'none', `${s}: a closed dialog must not take the click that follows`);
    assert.equal(open.get('opacity'), '1');
    assert.equal(open.get('pointer-events'), 'auto');
    assert.equal(open.get('transition-duration'), OPEN_CLOCK, `${s}: the way in is longer than the way out`);
    assert.equal(pick(S, `${s}[open]`).get('opacity'), '0', `${s}: the entry starts transparent (@starting-style)`);
    assert.equal(closed.has('transform'), false, `${s}: nothing scales — the lightbox image has its own zoom transform, the crop canvas is measured for dragging`);
  }
  const card = pick(G, 'dialog.panel-modal > *');
  const cardOpen = pick(G, 'dialog.panel-modal[open] > *');
  assert.deepEqual(transitionProps(card), ['transform']);
  assert.equal(card.get('transform'), 'scale(0.96)');
  assert.equal(cardOpen.get('transform'), 'none');
  assert.equal(cardOpen.get('transition-duration'), OPEN_CLOCK);
  assert.equal(pick(S, 'dialog.panel-modal[open] > *').get('transform'), 'scale(0.96)', 'the card scales up from 0.96');
  assert.equal(G.some((r) => /^dialog\.(crop-modal|lightbox-overlay)( |$)/.test(r.selector) && r.decls.has('transform')), false, 'no child of the lightbox or the crop modal scales');
});

test('overlay motion: @starting-style describes entries only — an exit is the transition back to the closed state', () => {
  assert.ok(S.length >= 6, `expected the entry rules, found ${S.length}`);
  for (const r of S) {
    const open = (/\[open\]/.test(r.selector) && !/:not\(\[open\]\)/.test(r.selector))
      || (/:popover-open/.test(r.selector) && !/:not\(:popover-open\)/.test(r.selector))
      || r.selector.endsWith('.active');
    assert.ok(open, `"${r.selector}" is not an open state — @starting-style on a closed state would be an exit that never runs`);
  }
});

test('overlay motion: the drawers and the scrim animate out while `hidden` / the class still land synchronously', () => {
  for (const s of DRAWERS) {
    const hidden = pick(G, `${s}[hidden]`);
    assert.equal(hidden.get('translate'), '100% 0', `${s}: the way out is the slide-in reversed`);
    assert.equal(hidden.get('opacity'), '0');
  }
  const drawers = G.filter((r) => DRAWERS.includes(r.selector));
  assert.equal(drawers.length, 2, 'both drawers share the exit rule');
  for (const r of drawers) {
    assert.deepEqual(transitionProps(r.decls), ['translate', 'opacity', 'display']);
    assert.ok(transitionOf(r.decls, 'display').endsWith('allow-discrete'), `${r.selector}: display must be allow-discrete, or hidden hides at once`);
    assert.equal((r.decls.get('transition').match(/var\(--dur-base\)/g) || []).length, 3, `${r.selector}: the way out runs on --dur-base`);
  }
  // `hidden` is still how they close — the attribute is untouched, only its paint is stretched.
  for (const s of DRAWERS) assert.match(outside, new RegExp(`${s.replace(/[.]/g, '\\.')}\\[hidden\\] \\{ display: none !important; \\}`));
  const scrim = pick(G, '.sessions-backdrop');
  const active = pick(G, '.sessions-backdrop.active');
  assert.deepEqual(transitionProps(scrim), ['opacity', 'display']);
  assert.ok(transitionOf(scrim, 'display').endsWith('allow-discrete'));
  assert.equal(scrim.get('opacity'), '0');
  assert.equal(scrim.get('pointer-events'), 'none', 'an inactive scrim is out of the hit test at once');
  assert.equal(active.get('opacity'), '1');
  assert.equal(active.get('pointer-events'), 'auto');
  assert.equal(pick(S, '.sessions-backdrop.active').get('opacity'), '0', 'the scrim fades in with the drawer');
});

test('overlay motion: the entries that work on every Chrome stay outside the guard', () => {
  const entries = styleRules(outside).filter((r) => DRAWERS.includes(r.selector));
  assert.equal(entries.length, 2);
  for (const r of entries) {
    assert.equal(r.decls.get('animation'), 'slideInRight var(--dur-sheet) var(--ease-swift)', `${r.selector}: the slide-in is the entry on every Chrome`);
  }
  const keyframe = rules(outside).find((r) => r.prelude === '@keyframes slideInRight');
  assert.ok(keyframe, 'slideInRight must stay a keyframe outside the guard');
  const frames = rules(keyframe.body);
  assert.equal(declsOf(frames[0].body).get('translate'), '100% 0', 'the entry animates `translate`, the property the exit transitions: an animation wins over a transition, so a reopen takes the keyframe alone');
  assert.equal(declsOf(frames[0].body).has('transform'), false);
});

test('overlay motion: nothing behind the guard uses !important — the global prefers-reduced-motion blanket must keep winning', () => {
  assert.ok(guardCss.length > 0, 'the guarded blocks are what this is about');
  assert.equal(guardCss.includes('!important'), false);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\*, \*::before, \*::after \{[^}]*transition-duration: \.001ms !important/s, 'the blanket itself');
});

test('overlay motion: the 目录 popover opens on the base clock, closes on the snap clock, and arrives from its trigger', () => {
  const closed = pick(G, '.reply-toc[popover]');
  const open = pick(G, '.reply-toc[popover]:popover-open');
  assert.deepEqual(transitionProps(closed), ['opacity', 'transform', 'display', 'overlay']);
  for (const prop of ['display', 'overlay']) assert.ok(transitionOf(closed, prop).endsWith('allow-discrete'));
  assert.equal(closed.get('transform'), 'translateY(var(--toc-from)) scale(0.98)');
  assert.equal(closed.get('--toc-from'), '4px', 'below the chip: the list rises into place');
  assert.equal(pick(G, '.reply-toc[popover][data-side="top"]').get('--toc-from'), '-4px', 'flipped up: it drops into place — from the side the trigger is on');
  assert.equal(open.get('opacity'), '1');
  assert.equal(open.get('transform'), 'none');
  assert.equal(open.get('transition-duration'), OPEN_CLOCK);
  assert.equal(pick(S, '.reply-toc[popover]:popover-open').get('transform'), 'translateY(var(--toc-from)) scale(0.98)', 'the entry starts where the exit ends');
});

test('send/stop icon: a one-shot enter on the swapped <svg>, compositor properties only, landing on the resting style', () => {
  assert.equal(pick(styleRules(outside), '.sendbtn > svg').get('animation'), 'icon-swap-in var(--dur-snap) var(--ease-swift)');
  const keyframe = rules(outside).find((r) => r.prelude === '@keyframes icon-swap-in');
  assert.ok(keyframe, 'icon-swap-in keyframes not found');
  const frames = rules(keyframe.body);
  assert.deepEqual(frames.map((f) => f.prelude), ['from'], 'a `from` only: it lands on the icon\'s own style, never a value of its own');
  assert.deepEqual([...declsOf(frames[0].body).keys()].sort(), ['filter', 'opacity', 'transform']);
});

test('overlay motion: no close path cuts a <dialog> off with close() then remove()', async () => {
  const sources = await Promise.all(['../sidepanel.js', '../lib/sidepanel/ui-utils.js'].map(read));
  for (const src of sources) {
    assert.doesNotMatch(src, /\.close\?\.\(\)[^\n]*\n\s*[\w.]+\.remove\(\)/, 'a <dialog> is removed through closeAndRemoveDialog, after its exit');
    assert.doesNotMatch(src, /\.close\(\); \} [\w.]+\.remove\(\)/);
    // Esc is the native cancel → close event: a listener that removes the node
    // there cuts the exit on that path.
    assert.doesNotMatch(src, /addEventListener\('close',[^\n]*\.remove\(\)/, "a dialog's close event must go through closeAndRemoveDialog too");
  }
  // crop modal and lightbox: the dismiss path and the dialog's own close event, each.
  for (const site of [
    'function closeCrop() { closeAndRemoveDialog(modal); }',
    "modal.addEventListener('close', () => closeAndRemoveDialog(modal));",
    'const dismiss = () => closeAndRemoveDialog(dlg);',
    "dlg.addEventListener('close', () => closeAndRemoveDialog(dlg));",
  ]) {
    assert.ok(sources[0].includes(site), `sidepanel.js must route this close path through the helper: ${site}`);
  }
  assert.match(sources[1], /resolveResult\(value\);\s*closeAndRemoveDialog\(dialog\);/, 'openPanelDialog.close() settles, then lets the node out through the helper');
});

// ─── closeAndRemoveDialog (lib/sidepanel/ui-utils.js) ───────────────────────

const dom = new JSDOM('<!doctype html><html><body><button id="invoker">open</button></body></html>', { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
// Node 21+ defines a read-only `navigator` global — redefine it instead of assigning.
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, writable: true, configurable: true });
globalThis.Node = dom.window.Node;
globalThis.chrome = { runtime: { sendMessage: (msg, cb) => cb({ ok: true, data: {} }), lastError: undefined } };

const { openPanelDialog, closeAndRemoveDialog } = await import('../lib/sidepanel/ui-utils.js');

const tick = () => new Promise((r) => setTimeout(r, 0));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** A dialog that stands in for Chrome's: close() drops the open attribute. */
const makeDialog = () => {
  const d = document.createElement('dialog');
  d.setAttribute('open', '');
  let closed = 0;
  d.close = () => { closed++; d.removeAttribute('open'); };
  document.body.appendChild(d);
  return { d, closes: () => closed };
};
/**
 * A stubbed exit: one running CSSTransition on `opacity`, finished on demand.
 * Honors the `subtree` option the way Chrome does — the transitions are on the
 * dialog and its descendants (the panel modal scales a child), so a caller
 * that does not ask for the subtree gets nothing and drops the node at once.
 */
const stubExit = (d) => {
  let finish;
  d.getAnimations = ({ subtree } = {}) => (subtree ? [{ transitionProperty: 'opacity', finished: new Promise((r) => { finish = r; }) }] : []);
  return () => finish();
};

test('closeAndRemoveDialog: no exit transition (jsdom, the Chrome 116 floor, reduced motion) → the node goes at once', () => {
  const { d, closes } = makeDialog();
  closeAndRemoveDialog(d);
  assert.equal(closes(), 1);
  assert.equal(d.isConnected, false, 'without a transition there is nothing to wait for');
});

test('closeAndRemoveDialog: a running exit transition keeps the node in the document until it has played', async () => {
  const { d, closes } = makeDialog();
  const finish = stubExit(d);
  closeAndRemoveDialog(d);
  assert.equal(closes(), 1);
  assert.ok(d.isConnected, 'still rendered while its exit plays');
  finish();
  await tick(); await tick();
  assert.equal(d.isConnected, false, 'dropped once the transition finished');
});

test('closeAndRemoveDialog: a looping keyframe inside the dialog never holds the node', () => {
  const { d } = makeDialog();
  d.getAnimations = () => [{ animationName: 'spin', finished: new Promise(() => {}) }];
  closeAndRemoveDialog(d);
  assert.equal(d.isConnected, false, 'only transitions are waited for');
});

test('closeAndRemoveDialog: an exit running on a child counts too — the panel modal scales its card, not the dialog', async () => {
  const { d } = makeDialog();
  d.appendChild(document.createElement('div'));
  let finish;
  // Nothing runs on the dialog itself here; the card is still scaling down.
  d.getAnimations = ({ subtree } = {}) => (subtree ? [{ transitionProperty: 'transform', finished: new Promise((r) => { finish = r; }) }] : []);
  closeAndRemoveDialog(d);
  assert.ok(d.isConnected, 'the card has not finished: the node stays');
  finish();
  await tick(); await tick();
  assert.equal(d.isConnected, false);
});

test('closeAndRemoveDialog: an exit that never reports an end still drops the node (bounded wait)', async () => {
  const { d } = makeDialog();
  d.getAnimations = () => [{ transitionProperty: 'opacity', finished: new Promise(() => {}) }];
  closeAndRemoveDialog(d);
  assert.ok(d.isConnected, 'waiting at first');
  await wait(700);
  assert.equal(d.isConnected, false, 'the wait is bounded');
});

test('closeAndRemoveDialog: calling it again from the dialog\'s own close event is harmless', async () => {
  const { d, closes } = makeDialog();
  const finish = stubExit(d);
  closeAndRemoveDialog(d);
  closeAndRemoveDialog(d);
  assert.equal(closes(), 2, 'close() is idempotent on a closed dialog in the browser too');
  finish();
  await tick(); await tick();
  assert.equal(d.isConnected, false);
});

test('openPanelDialog: close() settles at once and returns focus; the node leaves after its exit', async () => {
  const invoker = document.getElementById('invoker');
  invoker.focus();
  const body = document.createElement('div');
  body.textContent = 'card';
  const { dialog, close, result } = openPanelDialog({ body });
  const finish = stubExit(dialog);
  close(true);
  assert.equal(await result, true, 'the caller is not held up by the exit');
  assert.equal(document.activeElement, invoker, 'focus goes back at once');
  assert.ok(dialog.isConnected, 'the node stays for its exit');
  finish();
  await tick(); await tick();
  assert.equal(dialog.isConnected, false, 'and is gone once the exit played');
  assert.equal(document.querySelector('dialog.panel-modal'), null);
});
