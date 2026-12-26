// PDF.js 6 owns its worker on the loading task, including before a document
// exists. A timed-out pass must stop that worker even if its read never settles.
export async function withPdfDocument(lib, data, signal, read) {
  signal?.throwIfAborted();
  // PDF.js otherwise disables ICC conversion on extension URLs. Only
  // packaged decoders are used (no remote code or model downloads).
  const task = lib.getDocument({
    // Let PDF.js downsample very large source images before compositing.
    // 32 megapixels at RGBA8 still exceeds the exported page resolution.
    // maxImageSize would drop them outright. This is not a process limit.
    canvasMaxAreaInBytes: 128 * 1024 * 1024,
    data, useWorkerFetch: true, wasmUrl: chrome.runtime.getURL('lib/vendor/'),
    cMapUrl: chrome.runtime.getURL('lib/vendor/cmaps/'), cMapPacked: true
  });
  let onAbort;
  try {
    const work = task.promise.then(doc => {
      signal?.throwIfAborted();
      return read(doc);
    });
    if (!signal) return await work;
    return await Promise.race([work, new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    })]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    try { await task.destroy(); }
    catch (error) { console.warn('browsa: PDF worker cleanup failed', error); }
  }
}

// Keep each optional pass's deadline independent of the whole attachment.
export async function raceWithTimeout(start, ms, fallback, parent) {
  const deadline = new AbortController();
  const signal = parent ? AbortSignal.any([parent, deadline.signal]) : deadline.signal;
  let timer;
  try {
    return await Promise.race([
      start(signal),
      new Promise(resolve => {
        timer = setTimeout(() => {
          resolve(fallback);
          deadline.abort();
        }, ms);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}
