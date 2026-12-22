import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HeadlessAdapter } from '../src/headless-adapter.js';
import { BackendReader } from '../src/backend-reader.js';
import { Diagnostics } from '../src/diagnostics.js';
import { Gateway } from '../src/gateway.js';
import { GatewayError } from '../src/errors.js';
import { loadFixture, data } from './support.js';

/** A script that outlives its timeout closes the editor. Edits must be sent first, even from a busy page. */
const { targets, config } = await loadFixture({ localOnly: true });
const url = targets.files[1].url, prefix = `__rescue_${randomUUID()}_`, events: string[] = [];
const create = (name: string) => `const r=penpot.createRectangle();r.name=${JSON.stringify(prefix + name)};`;
const diagnostics = new Diagnostics(e => events.push(String(e.event)));
let adapter!: HeadlessAdapter;
const gateway = new Gateway(() => adapter = new HeadlessAdapter({ ...config, timeoutMs: 8000 }, diagnostics), config.baseUrl, 600_000, diagnostics, 2, new BackendReader(config));
const code = (wanted: string) => (e: unknown) => e instanceof GatewayError && e.code === wanted;
try {
  const handle = (await gateway.open(url)).documentHandle!;
  await gateway.execute(handle, `${create('deferred')}let i=0;const tick=()=>{r.x=100+(i++%2);if(i<600)setTimeout(tick,200);};tick();`, 'deferred');
  // Block the page across the timeout, as heavy layout work does.
  void adapter['page']!.evaluate(() => { setTimeout(() => { const until = performance.now() + 9000; while (performance.now() < until) { /* busy */ } }, 5000); });
  const from = Date.now();
  await assert.rejects(gateway.execute(handle, `${create('partial')}await new Promise(r=>setTimeout(r,60000));`), code('EXECUTION_UNKNOWN'));
  const answeredMs = Date.now() - from;
  assert(answeredMs < 9500, `answered after ${answeredMs} ms`);
  // The next call waits for the save, then sees both edits.
  const saved = data(await gateway.read(url, { view: 'shapes', fields: ['name'], limit: 1000 }));
  const names = saved.shapes.map((s: { name: string }) => s.name).filter((n: string) => n.startsWith(prefix)).map((n: string) => n.slice(prefix.length)).sort();
  assert.deepEqual(names, ['deferred', 'partial']); assert(events.includes('edits_rescued')); assert(!adapter.hasResources);
  await assert.rejects(gateway.execute(handle, 'return 1;'), code('SAVE_UNCONFIRMED'));
  console.log('PASS a busy, timed-out editor saves its edits before closing, without delaying the answer', { answeredMs, savedMs: Date.now() - from });
  const again = (await gateway.open(url)).documentHandle!;
  assert.equal(data(await gateway.execute(again, `const all=penpot.currentPage.findShapes().filter(s=>s.name.startsWith('__rescue_'));for(const s of all)s.remove();return all.length>=2;`)).result, true);
  console.log('PASS the file reopens and edits normally');
} finally { await gateway.shutdown().catch(() => {}); await adapter?.close(true); }
