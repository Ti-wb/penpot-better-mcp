import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HeadlessAdapter } from '../src/headless-adapter.js';
import { Diagnostics } from '../src/diagnostics.js';
import { parseDocument } from '../src/document.js';
import { loadFixture, data } from './support.js';

/** An old or stalled editor is replaced between calls; unsaved edits and handles survive. */
const { targets, config } = await loadFixture({ localOnly: true });
const target = parseDocument(targets.files[1].url, targets.base), marker = `__recycle_${randomUUID()}`;
const events: Record<string, unknown>[] = [];
const adapter = new HeadlessAdapter({ ...config, editorMaxMs: 1000 }, new Diagnostics(record => events.push(record)));
const count = `return penpot.currentPage.findShapes().filter(s=>s.name===${JSON.stringify(marker)}).length;`;
try {
  await adapter.open(target);
  await adapter.execute(target, `const r=penpot.createRectangle();r.name=${JSON.stringify(marker)};return r.id;`, 'deferred');
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(data(await adapter.execute(target, count, 'deferred')).result, 1);
  assert(events.some(e => e.event === 'editor_recycled' && e.reason === 'age'));
  console.log('PASS an old editor is reloaded with its deferred edit saved and the same handle');
  adapter['editor']!.openedAt = Date.now() + 60_000; adapter['editor']!.stalled = true;
  assert.equal(data(await adapter.execute(target, count, 'deferred')).result, 1);
  assert(events.some(e => e.event === 'editor_recycled' && e.reason === 'stalled'));
  console.log('PASS a stalled editor is reloaded before the next call');
} finally {
  await adapter.execute(target, `for(const s of penpot.currentPage.findShapes().filter(s=>s.name===${JSON.stringify(marker)}))s.remove();return true;`).catch(() => {});
  await adapter.close(true);
}
