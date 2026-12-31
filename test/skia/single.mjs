// Diagnostics only. Keep the editor's synchronous readPixels and original PNGs.
// A preceding read lets us time the same surface after queued draws have completed.
import assert from 'node:assert/strict';

function watchReadback(control) {
  const gl = document.querySelector('canvas#render[data-testid=canvas-wasm-shapes]')?.getContext('webgl2');
  if (!gl || gl.isContextLost() || Object.hasOwn(gl, 'readPixels')) throw Error('Expected a native WebGL2 canvas');
  const read = gl.readPixels.bind(gl);
  const pixel = new Uint8Array(4);
  let count = 0, first = 0, full = 0;
  gl.readPixels = function (...args) {
    const [x, y, w, h, format, type, dest] = args;
    if (w !== 390 || h !== 844 || format !== gl.RGBA || type !== gl.UNSIGNED_BYTE || !(dest instanceof Uint8Array))
      return read(...args);
    const t = performance.now();
    if (control === 'pixel') read(x, y, 1, 1, format, type, pixel);
    if (control === 'repeat') read(...args);
    const split = performance.now();
    const result = read(...args);
    full += performance.now() - split;
    first += split - t;
    count++;
    return result;
  };
  return () => {
    delete gl.readPixels;
    return { count, firstMs: Math.round(first), fullMs: Math.round(full) };
  };
}

export async function inspectSingleEditor(page, ids, edit, measure, report, check) {
  // Time the call before awaiting its Promise. This includes native PNG
  // encoding. Base64 conversion and MCP transport happen outside this timer.
  report.dispatch = [];
  for (const width of [report.concurrency, ids.length]) {
    const result = await edit(`
      const ids = ${JSON.stringify(ids)}, images = [], started = Date.now();
      let syncMs = 0;
      for (let i = 0; i < ids.length; i += ${width}) {
        const jobs = ids.slice(i, i + ${width}).map(id => {
          const shape = penpot.currentPage.getShapeById(id);
          const before = Date.now();
          const job = shape.export({type: 'png'});
          syncMs += Date.now() - before;
          return job;
        });
        images.push(...(await Promise.all(jobs)));
      }
      const elapsedMs = Date.now() - started;
      return {syncMs, elapsedMs, pngs: images.map(bytes => bytes.toBase64())};`);
    assert.equal(result.pngs.length, ids.length);
    result.pngs.forEach(check);
    report.dispatch.push({ width, syncMs: result.syncMs, elapsedMs: result.elapsedMs, matched: ids.length });
  }

  const controls = ['native', 'pixel', 'repeat'];
  for (let round = 0; round < controls.length; round++) {
    for (const control of [...controls.slice(round), ...controls.slice(0, round)]) {
      const stop = await page.evaluateHandle(watchReadback, control);
      let result;
      try {
        await measure(control, '1native');
      } finally {
        try {
          result = await stop.evaluate((finish) => finish());
        } finally {
          await stop.dispose();
        }
      }
      assert.equal(result.count, ids.length);
      Object.assign(report.samples.at(-1), { readbacks: result.count, firstMs: result.firstMs, fullMs: result.fullMs });
    }
  }
}
