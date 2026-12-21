import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HeadlessAdapter } from '../src/headless-adapter.js';
import { BackendReader } from '../src/backend-reader.js';
import { GatewayError } from '../src/errors.js';
import { parseDocument } from '../src/document.js';
import { loadFixture, data } from './support.js';

/** A script that outlives its timeout closes the editor. Its edits, and deferred ones before it, must be sent first. */
const { targets, config } = await loadFixture({ localOnly: true });
const target = parseDocument(targets.files[1].url, targets.base), reader = new BackendReader(config), prefix = `__rescue_${randomUUID()}_`;
const create = (name: string) => `const r=penpot.createRectangle();r.name=${JSON.stringify(prefix + name)};`;
const adapter = new HeadlessAdapter({ ...config, timeoutMs: 8000 }), cleaner = new HeadlessAdapter(config);
try {
  const page = data(await adapter.open(target)).result.pageId;
  await adapter.execute(target, `${create('deferred')}let i=0;const tick=()=>{r.x=100+(i++%2);if(i<600)setTimeout(tick,200);};tick();`, 'deferred');
  const from = Date.now();
  await assert.rejects(adapter.execute(target, `${create('partial')}await new Promise(r=>setTimeout(r,30000));`), (e: unknown) => e instanceof GatewayError && e.code === 'EXECUTION_UNKNOWN' && e.outcomeUnknown && /were saved/.test(e.message));
  const ms = Date.now() - from;
  assert(ms < 14_000); assert(!adapter.hasResources);
  const names = data(await reader.read(target, { view: 'shapes', pageId: page, fields: ['name'], limit: 1000 })).shapes.map((s: { name: string }) => s.name).filter((n: string) => n.startsWith(prefix)).map((n: string) => n.slice(prefix.length)).sort();
  assert.deepEqual(names, ['deferred', 'partial']);
  await assert.rejects(adapter.execute(target, 'return 1;'), (e: unknown) => e instanceof GatewayError && e.code === 'SAVE_UNCONFIRMED');
  console.log('PASS edits are saved before a timed-out editor closes, and old handles stay retired', { ms });
} finally {
  await adapter.close(true);
  try { await cleaner.open(target); await cleaner.execute(target, `for(const s of penpot.currentPage.findShapes().filter(s=>s.name.startsWith('__rescue_')))s.remove();return true;`); }
  finally { await cleaner.close(true); }
}
