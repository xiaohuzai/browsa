// The extension only exports finished bitmaps. PDF.js display intent is
// required (print intent changes layer and annotation visibility), but
// streaming draw calls over animation frames changes Chrome's raster
// flush boundaries. Start a static draw once, after the final list and its
// dependencies arrive. Keep PDF.js cancellation and its microtask scheduler.
export function patchPdfStatic(source) {
  const replaceOnce = (needle, replacement) => {
    if (source.split(needle).length !== 2) {
      throw new Error('pdf.js static render patch: expected one ' + needle);
    }
    source = source.replace(needle, replacement);
  };
  replaceOnce('useRequestAnimationFrame: !intentPrint,',
    'useRequestAnimationFrame: !intentPrint && partialFrames,');
  replaceOnce('operatorListChanged() {\n    if (!this.graphicsReady)', `operatorListChanged() {
    if (!this.params.partialFrames && !this.operatorList.lastChunk) return;
    if (!this.graphicsReady)`);
  replaceOnce('this.operatorListIdx = this.gfx.executeOperatorList(', `if (!this.params.partialFrames && this.operatorListIdx === 0) {
        await (${waitForPdfObjects.toString()})(operatorList, OPS.dependency, this.commonObjs, this.objs);
        if (this.cancelled) return;
      }
      this.operatorListIdx = this.gfx.executeOperatorList(`);
  return source;
}

// Inlined at build time. These are the same pools and keys used by
// CanvasGraphics.executeOperatorList, including its error channel.
export async function waitForPdfObjects(list, dependency, shared, local) {
  const pending = new Map();
  for (let i = 0; i < list.fnArray.length; i++) {
    if (list.fnArray[i] !== dependency) continue;
    for (const id of list.argsArray[i]) {
      const pool = id.startsWith('g_') ? shared : local;
      if (!pool.has(id) && !pending.has(id)) {
        pending.set(id, new Promise((resolve, reject) => pool.get(id, resolve, reject)));
      }
    }
  }
  await Promise.all(pending.values());
}
