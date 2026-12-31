import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { HeadlessAdapter } from '../src/headless-adapter.js';
import { BackendReader } from '../src/backend-reader.js';
import { Diagnostics } from '../src/diagnostics.js';
import { Gateway } from '../src/gateway.js';
import { data, loadFixture } from './support.js';
import { saveRace } from './save-race.js';
import { delayedStart, disconnectedProbe, frozenDispatch } from './stalled-editor.js';

const {config,targets} = await loadFixture({localOnly:true});
const url = targets.files[1].url;
await saveRace(config,url);
await disconnectedProbe(config,url);
await frozenDispatch(config,url);
await delayedStart(config,url);
const events: unknown[] = [], diagnostics = new Diagnostics(record => events.push(record.event));
const marker = '__rescue_' + randomUUID();
let adapter: HeadlessAdapter;
const gateway = new Gateway(() => adapter = new HeadlessAdapter({...config,timeoutMs:2000},diagnostics),
  targets.base,600_000,diagnostics,1,new BackendReader(config));
let release!: () => void;
const gate = new Promise<void>(r => {release=r;});
try {
  const handle = (await gateway.open(url)).documentHandle!;
  const editor = adapter!['page']!;
  let requests = 0;
  await editor.context().route(/\/api\/(?:main\/methods|rpc\/command)\/update-file(?:\?|$)/,async route => {
    requests++; await gate; await route.continue().catch(()=>{});
  });
  const start = performance.now();
  await assert.rejects(gateway.execute(handle,
    'const r=penpot.createRectangle();r.name='+JSON.stringify(marker)+';await new Promise(r=>setTimeout(r,60000));return r.id;'),
    {code:'EXECUTION_UNKNOWN', outcomeUnknown:true});
  const replyMs = Math.round(performance.now()-start);
  assert(replyMs < 5500);
  assert.equal((await gateway.pendingReviews()).count,1);
  let readFinished = false;
  const read = gateway.read(url,{view:'shapes',fields:['name'],limit:1000}).then(r=>{readFinished=true;return data(r);});
  const next = assert.rejects(gateway.execute(handle,'throw Error("must not run")'), {code:'RECOVERY_REQUIRED'});
  await delay(500);
  assert.equal(requests,1,'a buffered edit should flush immediately on timeout');
  assert.equal(readFinished,false);
  assert(adapter!.hasResources);
  release();
  const saved = await read;
  await next;
  assert.equal(saved.recovery.reason,'EXECUTION_UNKNOWN');
  assert.equal(saved.shapes.filter((s:{name:string})=>s.name===marker).length,1);
  assert.equal(requests,1);
  assert(events.includes('rescue_save_observed'));
  assert(!adapter!.hasResources);
  await gateway.acknowledge(url,saved.recovery.id,saved.snapshotId);
  await assert.rejects(gateway.inspect(handle),{code:'UNKNOWN_DOCUMENT'});
  console.log('PASS early timeout, outstanding save holds FIFO and slot, partial edit stored once and review still required', {replyMs});
} finally {
  release();
  await gateway.shutdown();
  const cleaner = new Gateway(()=>new HeadlessAdapter(config),targets.base);
  try {
    const handle = (await cleaner.open(url)).documentHandle!;
    data(await cleaner.execute(handle,'for(const s of penpotUtils.findShapes(s=>s.name==='+JSON.stringify(marker)+'))s.remove();return true;'));
  } finally { await cleaner.shutdown(); }
}
