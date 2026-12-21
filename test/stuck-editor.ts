import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { HeadlessAdapter } from '../src/headless-adapter.js';
import { BackendReader } from '../src/backend-reader.js';
import { Gateway } from '../src/gateway.js';
import { GatewayError } from '../src/errors.js';
import { loadFixture, data } from './support.js';

/** Freezes a real editor page with an unsaved edit, as a layout loop does. */
const { targets, config } = await loadFixture({ localOnly: true });
const [stuck, other] = targets.files.map(f => f.url), prefix = `__stuck_${randomUUID()}_`;
const adapters: HeadlessAdapter[] = [];
const gateway = new Gateway(() => { const a = new HeadlessAdapter(config); adapters.push(a); return a; }, config.baseUrl, 600_000, undefined, 2, new BackendReader(config));
const create = (name: string) => `const r=penpot.createRectangle();r.name=${JSON.stringify(prefix + name)};return r.id;`;
const names = async (url: string) => {
  const from = Date.now(), first = data(await gateway.read(url, { view: 'shapes', fields: ['name'], limit: 1000 }));
  return { ms: Date.now() - from, unsavedEdits: first.unsavedEdits, names: first.shapes.map((s: { name: string }) => s.name).filter((n: string) => n.startsWith(prefix)).map((n: string) => n.slice(prefix.length)).sort() };
};
const chromes = () => execFileSync('ps', ['-axo', 'pid=,command=']).toString().split('\n').filter(l => l.includes('.runtime/browsers') && l.includes('--type=renderer')).length;
const log = (label: string, value?: unknown) => console.log('PASS', label, value === undefined ? '' : JSON.stringify(value));
try {
  const before = chromes();
  const a = await gateway.open(stuck), b = await gateway.open(other), handle = a.documentHandle!;
  const during = chromes(); assert(during > before);
  await gateway.execute(handle, create('saved'));
  await gateway.execute(handle, create('lost'), 'deferred');
  void adapters[0]['page']!.evaluate(() => { for (;;) { /* frozen */ } }).catch(() => {});
  const first = await names(stuck), second = await names(stuck);
  assert.deepEqual([first.names, first.unsavedEdits, second.unsavedEdits], [['saved'], true, true]);
  assert(first.ms < 30_000 && second.ms < 10_000);
  log('a frozen editor still allows labelled reads', { firstMs: first.ms, nextMs: second.ms });
  await gateway.execute(b.documentHandle!, create('other'));
  assert.equal((await names(other)).unsavedEdits, undefined);
  log('another file is unaffected');
  const from = Date.now(), result = await gateway.discard(stuck);
  assert.deepEqual([result.editorClosed, result.editsLost], [true, true]);
  log('discard closes the frozen editor and reports the loss', { ms: Date.now() - from });
  await assert.rejects(gateway.execute(handle, create('stale')), (e: unknown) => e instanceof GatewayError && e.code === 'SAVE_UNCONFIRMED');
  const again = (await gateway.open(stuck)).documentHandle!;
  await gateway.execute(again, create('after'));
  assert.deepEqual((({ names, unsavedEdits }) => [names, unsavedEdits])(await names(stuck)), [['after', 'saved'], undefined]);
  log('the old handle is refused; a new one edits and saves');
  await gateway.execute(again, create('rescued'), 'deferred');
  assert.equal((await gateway.discard(stuck)).editsLost, false);
  assert.deepEqual((await names(stuck)).names, ['after', 'rescued', 'saved']);
  log('discarding a healthy editor saves its deferred edit first');
  await gateway.execute(b.documentHandle!, `for(const s of penpot.currentPage.findShapes().filter(s=>s.name.startsWith('__stuck_')))s.remove();return true;`);
  const last = (await gateway.open(stuck)).documentHandle!;
  await gateway.execute(last, `for(const s of penpot.currentPage.findShapes().filter(s=>s.name.startsWith('__stuck_')))s.remove();return true;`);
  await gateway.shutdown();
  await new Promise(r => setTimeout(r, 1000));
  assert.equal(chromes(), before);
  log('no renderer process is left behind', { before, during, after: chromes() });
} finally { await gateway.shutdown().catch(() => {}); for (const a of adapters) await a.close(true).catch(() => {}); }
