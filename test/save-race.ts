import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HeadlessAdapter } from '../src/headless-adapter.js';
import { BackendReader } from '../src/backend-reader.js';
import { parseDocument } from '../src/document.js';
import { loadFixture, data, writeReport } from './support.js';

/**
 * An edit made while an earlier save is in flight sits in Penpot's 3 s buffer
 * when that save completes, and the header already says "saved". Confirming
 * then and closing the editor silently lost the second edit.
 */
const { targets, config } = await loadFixture({ localOnly: true });
const target = parseDocument(targets.files[1].url, targets.base);
const reader = new BackendReader(config);
const rounds = Number(process.env.RACE_ROUNDS || 3);
const results: Record<string, unknown>[] = [];
const saveRoute = /\/api\/(?:main\/methods|rpc\/command)\/update-file(?:\?|$)/;
for (let round = 0; round < rounds; round++) {
  const adapter = new HeadlessAdapter(config), names = ['first', 'second'].map(n => `__race_${n}_${randomUUID()}`);
  const create = (name: string) => `const r=penpot.createRectangle();r.name=${JSON.stringify(name)};return r.id;`;
  try {
    const page = data(await adapter.open(target)).result.pageId as string;
    let release!: () => void, requested!: () => void;
    const gate = new Promise<void>(r => { release = r; }), request = new Promise<void>(r => { requested = r; });
    const context = adapter['page']!.context();
    await context.route(saveRoute, async route => { requested(); await gate; await route.continue(); }, { times: 1 });
    await adapter.execute(target, create(names[0]), 'deferred');
    await request;
    await adapter.execute(target, create(names[1]), 'deferred');
    await new Promise(r => setTimeout(r, 400));
    release();
    const started = Date.now();
    const flushed = data(await adapter.flush(target));
    const flushMs = Date.now() - started;
    await adapter.close(true); // Exactly what a restart does after saved:true.
    const saved = data(await reader.read(target, { view: 'shapes', pageId: page, fields: ['name'], limit: 1000 }));
    const present = names.map(name => saved.shapes.some((s: { name: string }) => s.name === name));
    results.push({ round, claimed: flushed.saved, flushMs, firstSaved: present[0], secondSaved: present[1], revision: saved.file.revision });
    console.log(JSON.stringify(results.at(-1)));
  } finally { await adapter.close(true); }
}
// Remove only this test's shapes.
const cleaner = new HeadlessAdapter(config);
try {
  await cleaner.open(target);
  await cleaner.execute(target, `for(const s of penpot.currentPage.findShapes().filter(s=>s.name.startsWith('__race_')))s.remove();return true;`);
} finally { await cleaner.close(true); }
await writeReport('save-race.json', results);
assert(results.every(r => r.claimed && r.firstSaved && r.secondSaved), 'saved:true was returned for an edit the server does not have');
console.log('PASS every edit confirmed by flush is on the server');
