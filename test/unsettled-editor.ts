import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HeadlessAdapter } from '../src/headless-adapter.js';
import { BackendReader } from '../src/backend-reader.js';
import { Diagnostics } from '../src/diagnostics.js';
import { parseDocument } from '../src/document.js';
import { loadFixture, data } from './support.js';

/** Penpot saves after 3 s of rest. Endless component/layout edits never rest. */
const { targets, config } = await loadFixture({ localOnly: true });
const target = parseDocument(targets.files[1].url, targets.base), reader = new BackendReader(config);
const prefix = `__unsettled_${randomUUID()}_`, events: Record<string, unknown>[] = [];
const adapter = new HeadlessAdapter(config, new Diagnostics(e => events.push(e)));
const create = (name: string, loop = true) => `const r=penpot.createRectangle();r.name=${JSON.stringify(prefix + name)};${loop ? 'let i=0;const tick=()=>{r.x=100+(i++%2);if(i<600)setTimeout(tick,200);};tick();' : ''}return r.id;`;
let page = '';
const names = async () => data(await reader.read(target, { view: 'shapes', pageId: page, fields: ['name'], limit: 1000 })).shapes.map((s: { name: string }) => s.name).filter((n: string) => n.startsWith(prefix)).map((n: string) => n.slice(prefix.length)).sort();
const recycled = () => events.filter(e => e.event === 'editor_recycled' && e.reason === 'unsettled').length;
const timed = async <T>(f: () => Promise<T>) => { const from = Date.now(); await f(); return Date.now() - from; };
try {
  page = data(await adapter.open(target)).result.pageId;
  const waitMs = await timed(() => adapter.execute(target, create('wait')));
  assert.deepEqual(await names(), ['wait']); assert.equal(recycled(), 1);
  console.log('PASS save=wait confirms an edit while the editor never rests', { waitMs });
  await adapter.execute(target, create('deferred'), 'deferred');
  const flushMs = await timed(() => adapter.flush(target));
  assert.deepEqual(await names(), ['deferred', 'wait']); assert.equal(recycled(), 2);
  console.log('PASS flush does too, and the same handle keeps working', { flushMs });
  // Real loops also keep the page busy, so each look at it is slow.
  await adapter.execute(target, create('busy'), 'deferred');
  await adapter['page']!.evaluate(() => { setInterval(() => { const until = performance.now() + 2400; while (performance.now() < until) { /* busy */ } }, 2500); });
  const busyMs = await timed(() => adapter.flush(target));
  assert.deepEqual(await names(), ['busy', 'deferred', 'wait']); assert.equal(recycled(), 3);
  assert(busyMs < 20_000, `took ${busyMs} ms`);
  console.log('PASS a busy page does not stretch the wait', { busyMs });
  await adapter.execute(target, create('read'), 'deferred');
  await adapter.flushPending(20_000);
  assert.deepEqual(await names(), ['busy', 'deferred', 'read', 'wait']); assert.equal(recycled(), 4);
  console.log('PASS so do reads');
  await adapter.open(target);
  // The server refusing a save must never be reported as saved.
  await adapter['page']!.context().route(/\/update-file(?:\?|$)/, route => route.fulfill({ status: 503, body: '{}' }));
  await adapter.execute(target, create('refused'), 'deferred');
  await assert.rejects(adapter.flush(target), /not confirmed saving/);
  await adapter.close(true);
  assert.deepEqual(await names(), ['busy', 'deferred', 'read', 'wait']);
  console.log('PASS a refused save stays unconfirmed');
} finally {
  await adapter.close(true);
  const cleaner = new HeadlessAdapter(config);
  try { await cleaner.open(target); await cleaner.execute(target, `for(const s of penpot.currentPage.findShapes().filter(s=>s.name.startsWith('__unsettled_')||s.name.startsWith('__loop_')))s.remove();return true;`); }
  finally { await cleaner.close(true); }
}
