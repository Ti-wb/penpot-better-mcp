import { WorkerPool } from '../src/worker-pool.js';
import {clientContext, currentClient} from '../src/access.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import type { DesignAdapter } from '../src/adapter.js';
import type { SavedDocumentReader } from '../src/backend-reader.js';
import { Gateway } from '../src/gateway.js';
import { GatewayError } from '../src/errors.js';
import { Diagnostics } from '../src/diagnostics.js';
import { loadConfig } from '../src/config.js';

const base = 'https://penpot.example';
const id = (i: number) => `abcdefab-1111-4111-8111-${String(i).padStart(12, '0')}`;
const url = (i: number) => `${base}/#/workspace?team-id=${id(0)}&file-id=${id(i)}&page-id=${id(9)}`;
const ok = {content: [{type: 'text' as const, text: '{}'}]};
function gate() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return {promise, resolve}; }

test('cancelling a queued create_file frees management access without stopping an earlier request', async () => {
  const started = gate(), release = gate();
  let calls = 0, creates = 0;
  const g = new Gateway(() => assert.fail('unexpected browser'), base, 60000, undefined, 1, {
    clear() {}, read: async () => ok,
    list: async () => {
      if (++calls === 1) { started.resolve(); await release.promise; }
      return ok;
    },
    createFile: async () => { creates++; return ok; },
  });
  const earlier = g.list!();
  await started.promise;
  const controller = new AbortController();
  const creating = g.createFile!({ teamId: id(1), projectId: id(2), name: 'Test' }, controller.signal);
  const cancelled = assert.rejects(creating, { code: 'CANCELLED' });
  try {
    await assert.rejects(g.list!(), { code: 'BUSY' });
    controller.abort();
    await Promise.race([cancelled, nextTurn().then(() => assert.fail('still blocking all callers'))]);
    await g.list!();
    assert.equal(creates, 0);
  } finally {
    release.resolve();
    await Promise.allSettled([earlier, cancelled]);
    await g.shutdown();
  }
});

function fixture(limit = 2, idleMs = 600_000, queueTimeoutMs?: number, reader?: SavedDocumentReader) {
  const live = new Set<string>(), adapters = new Map<string, DesignAdapter>();
  const counts = new Map<string, number>(), generations = new Map<string, number>(), executions: string[] = [];
  const events: Record<string, unknown>[] = [];
  let peak = 0;
  const gateway = new Gateway(file => {
    assert(file); assert(!live.has(file), 'duplicate live file worker');
    let busy = false, resident = false;
    const activate = () => {
      if (!resident) { resident = true; live.add(file); generations.set(file, (generations.get(file) || 0) + 1); peak = Math.max(peak, live.size); }
      assert(live.size <= limit);
    };
    const adapter: DesignAdapter = {
      get hasResources() { return resident; },
      open: async target => { assert.equal(target.fileId, file); activate(); return ok; },
      openPage: async () => { activate(); return ok; },
      execute: async target => {
        assert.equal(target.fileId, file); activate(); assert(!busy, 'same file executed concurrently'); busy = true;
        const before = counts.get(file) || 0;
        try { executions.push(file); await delay(1); counts.set(file, before + 1); return ok; } finally { busy = false; }
      },
      flush: async () => ok, flushPending: async () => {}, exportShape: async () => ok, documentation: async () => ok,
      release: () => {}, close: async () => { assert(!busy, 'reclaimed active code'); resident = false; live.delete(file); },
    };
    adapters.set(file, adapter); return adapter;
  }, base, idleMs, new Diagnostics(e => events.push(e)), limit, reader, undefined, { queueTimeoutMs });
  return {gateway, live, adapters, counts, generations, executions, events, peak: () => peak};
}

async function stalledFixture(t: test.TestContext, idleMs?: number) {
  const snapshotId = 'a'.repeat(64);
  const f = fixture(1, idleMs, undefined, {clear() {}, read:async()=>({
    content:[{type:'text',text:JSON.stringify({snapshotId})}],
  })});
  const g = f.gateway;
  t.after(() => g.shutdown());
  const a = (await g.open(url(1))).documentHandle!;
  const b = (await g.openPage(a, id(2))).documentHandle!;
  const adapter = f.adapters.get(id(1))!, close = adapter.close, execute = adapter.execute;
  adapter.execute = async (...args) => {
    // The stall happened during preparation, not in the final result.
    Object.assign(adapter,{stalled:true,execute});
    return execute(...args);
  };
  adapter.close = async discard => {
    assert(!discard);
    await close();
    Object.assign(adapter,{stalled:false});
  };
  assert.equal((await g.execute(a,'increment','deferred'))._meta?.editorStalled,true);
  return { ...f, g, a, b, adapter, snapshotId };
}

test('direct, LRU and idle stall retirement notify once and preserve page handles', async t => {
  for (const mode of ['direct','eviction','idle']) {
    const f = await stalledFixture(t, mode === 'idle' ? 20 : undefined);
    const {g,a,b} = f;
    if (mode === 'eviction') await g.open(url(2));
    if (mode === 'idle') {
      for (let i=0; i<100 && f.live.size; i++) await delay(10);
      assert.equal(f.live.size,0);
    }
    await g.inspect(b);
    assert.equal((await g.execute(b,'increment'))._meta?.pluginStorageReset,true);
    assert.equal((await g.execute(a,'increment'))._meta?.pluginStorageReset,undefined);
    assert.equal(f.generations.get(id(1)),2);
    assert.equal(f.peak(),1);
    assert.equal(f.events.filter(e=>e.event==='editor_recycled' && e.reason==='slow_start').length,1);
  }
});

test('failed stall retirement holds the file until review and then invalidates old handles', async t => {
  const f = await stalledFixture(t);
  const {g,a,b,adapter,snapshotId} = f;
  const close = adapter.close;
  adapter.close = async () => { throw new GatewayError('SAVE_UNCONFIRMED','blocked',true); };
  await assert.rejects(g.execute(b, 'not dispatched'), {code:'SAVE_UNCONFIRMED'});
  adapter.close = close;
  await assert.rejects(g.execute(a,'retry'),{code:'RECOVERY_REQUIRED'});
  assert.equal(f.executions.length,1);
  assert(f.live.has(id(1)));
  const read = await g.read(url(1));
  assert.equal(read._meta?.unsavedEdits,true);
  await g.acknowledge(url(1),(read._meta?.recovery as {id:string}).id,snapshotId);
  for (const handle of [a,b]) await assert.rejects(g.inspect(handle),{code:'UNKNOWN_DOCUMENT'});
  assert.equal(f.live.size,0);
});

test('a stalled restart checks memory after retirement and frees an empty slot on refusal', async t => {
  let pressure = false;
  t.mock.method(process,'availableMemory',()=>pressure ? 0 : 1024**3);
  for (const relieved of [false,true]) {
    const f = await stalledFixture(t);
    const {g,adapter,b} = f;
    const close = adapter.close;
    if (!relieved) Object.assign(adapter,{stalled:false}); // Lost after reporting the stall.
    adapter.close = async () => { await close(); if (relieved) pressure = false; };
    pressure = true;
    if (!relieved) {
      await assert.rejects(g.execute(b,'not dispatched'),{code:'MEMORY_PRESSURE'});
      assert.equal(g['pool'].residentCount,0);
      assert.equal(f.executions.length,1);
      assert.equal((await g.pendingReviews()).count,0);
      pressure = false;
    }
    assert.equal((await g.execute(b,'increment'))._meta?.pluginStorageReset,true);
    assert.equal(f.generations.get(id(1)),2);
  }
});

test('distinct files overlap; aliases of one file share one queue, adapter and page handles', {timeout: 5000}, async () => {
  const f = fixture(), g = f.gateway, started = gate(), release = gate();
  try {
    const [a,b] = await Promise.all([g.open(url(1)),g.open(url(2))]);
    const alias = await g.open(url(1).replace(id(0), id(8)));
    const upper = await g.open(url(1).replace(id(1), id(1).toUpperCase()));
    const page = await g.openPage(a.documentHandle!, id(7).toUpperCase());
    assert.equal(upper.fileId,id(1));assert.equal(page.pageId,id(7));
    assert.equal(f.adapters.size,2);
    const adapter = f.adapters.get(id(1))!, execute = adapter.execute;
    adapter.execute = async (...args) => { started.resolve(); await release.promise; return execute(...args); };
    const first = g.execute(a.documentHandle!, 'increment'); await started.promise;
    const queued = g.execute(alias.documentHandle!, 'increment');
    await g.execute(b.documentHandle!, 'increment');
    assert.equal(f.counts.get(id(2)),1); assert.equal(f.counts.get(id(1)),undefined);
    release.resolve(); await Promise.all([first,queued]);
    await Promise.all(Array.from({length:16},(_,i)=>g.execute(i%2 ? alias.documentHandle! : page.documentHandle!, 'increment')));
    assert.equal(f.counts.get(id(1)),18); assert.equal(f.peak(),2);
    assert.equal(new Set(f.events.filter(e=>e.operation==='execute_code').map(e=>e.workerId)).size,2);
  } finally { release.resolve(); await g.shutdown(); }
  assert.equal(f.live.size,0);
});

test('LRU reclaims only idle files, reopens retained handles, and closing an evicted file needs no slot', {timeout:5000}, async () => {
  const f = fixture(), g = f.gateway, started = gate(), release = gate();
  try {
    const a = (await g.open(url(1))).documentHandle!, b = (await g.open(url(2))).documentHandle!;
    const adapter = f.adapters.get(id(1))!, execute = adapter.execute;
    adapter.execute = async (...args) => { started.resolve(); await release.promise; return execute(...args); };
    const active = g.execute(a,'increment'); await started.promise;
    const c = (await g.open(url(3))).documentHandle!;
    assert.deepEqual([...f.live].sort(),[id(1),id(3)]);
    release.resolve(); await active;
    await g.execute(a,'increment'); // A is now the most recently used worker.
    await g.execute(b,'increment');
    assert.deepEqual([...f.live].sort(),[id(1),id(2)]);
    assert.equal(f.generations.get(id(2)),2);
    const closes = f.events.filter(e=>e.operation==='worker_eviction').length;
    await g.closeDocument(c);
    assert.equal(f.events.filter(e=>e.operation==='worker_eviction').length,closes);
    assert.equal(f.peak(),2);
  } finally { release.resolve(); await g.shutdown(); }
});

test('failed eviction preserves the editor, tries another victim, and never dispatches when all slots are unconfirmed', {timeout:5000}, async () => {
  const f=fixture(),g=f.gateway;
  const refuse=async()=>{throw new GatewayError('SAVE_UNCONFIRMED','unsaved',true);};
  const restore: (()=>void)[]=[];
  try {
    const a=(await g.open(url(1))).documentHandle!,b=(await g.open(url(2))).documentHandle!;
    for(const file of [id(1),id(2)]) { const adapter=f.adapters.get(file)!,close=adapter.close;adapter.close=refuse;restore.push(()=>{adapter.close=close;}); }
    await assert.rejects(g.open(url(3)),e=>e instanceof GatewayError&&e.code==='WORKER_CAPACITY');
    assert.deepEqual([...f.live].sort(),[id(1),id(2)]);
    await g.execute(a,'increment');await g.execute(b,'increment');
    restore[1]();
    // A new file avoids relying on asynchronous disposal of the rejected open.
    const c=(await g.open(url(4))).documentHandle!;
    assert.deepEqual([...f.live].sort(),[id(1),id(4)]);
    await g.execute(c,'increment');
  } finally { restore.forEach(r=>r());await g.shutdown(); }
});

test('a slow eviction does not block a different resident file; requests for the victim wait for its close', {timeout:5000}, async () => {
  const f=fixture(),g=f.gateway,closing=gate(),release=gate();
  try {
    const a=(await g.open(url(1))).documentHandle!,b=(await g.open(url(2))).documentHandle!;
    const adapter=f.adapters.get(id(1))!,close=adapter.close;
    adapter.close=async()=>{closing.resolve();await release.promise;await close();};
    const opening=g.open(url(3));await closing.promise;
    const victim=g.execute(a,'increment');
    await g.execute(b,'increment');assert.equal(f.counts.get(id(2)),1);assert(!f.counts.has(id(1)));
    release.resolve();await opening;await victim;
    assert.equal(f.counts.get(id(1)),1);assert.equal(f.generations.get(id(1)),2);
  } finally { release.resolve();await g.shutdown(); }
});

test('waiting for an active eviction does not grant another full read save budget', async t => {
  const closing = gate(), release = gate();
  let now = 1000;
  t.mock.method(Date,'now',()=>now);
  t.mock.method(performance,'now',()=>now);
  const f = fixture(1,600_000,undefined,{clear() {}, read:async()=>ok});
  const g = f.gateway;
  t.after(async()=>{ release.resolve(); await g.shutdown(); });
  const a = (await g.open(url(1))).documentHandle!;
  await g.execute(a,'edit','deferred');
  const adapter = f.adapters.get(id(1))!, close = adapter.close;
  adapter.close = async () => { closing.resolve(); await release.promise; await close(); };
  const budgets: (number | undefined)[] = [];
  adapter.flushPending = async ms => { budgets.push(ms); };
  const other = g.open(url(2));
  await closing.promise;
  const read = g.read(url(1));
  await nextTurn();
  now += 15_000;
  release.resolve();
  await Promise.all([other,read]);
  assert.deepEqual(budgets,[5000]);
  const timing = f.events.find(e=>e.operation==='read_document' && e.event==='request');
  assert.equal(timing?.workerWaitMs,15_000);
  assert.equal(timing?.totalMs,15_000);
  assert.equal((await g.pendingReviews()).count,0);
});

test('single-slot pool serializes different files and per-file last close leaves other files usable', {timeout:5000}, async () => {
  const f=fixture(1),g=f.gateway;
  try {
    const a=(await g.open(url(1))).documentHandle!,alias=(await g.open(url(1))).documentHandle!,b=(await g.open(url(2))).documentHandle!;
    await Promise.all([g.execute(a,'a'),g.execute(b,'b'),g.execute(alias,'a'),g.execute(b,'b')]);
    assert.equal(f.counts.get(id(1)),2);assert.equal(f.counts.get(id(2)),2);
    const first=await g.closeDocument(a);assert.equal(first.browserReleased,false);assert.equal(first.remainingFileHandles,1);assert.equal(first.remainingHandles,2);
    const last=await g.closeDocument(alias);assert.equal(last.browserReleased,true);assert.equal(last.remainingFileHandles,0);assert.equal(last.remainingHandles,1);
    await g.execute(b,'b');assert.equal(f.counts.get(id(2)),3);assert.equal(f.peak(),1);
  } finally { await g.shutdown(); }
});

test('shutdown is idempotent, drains accepted requests and cancels idle reclamation', {timeout:5000}, async () => {
  const f=fixture(1,20),g=f.gateway,started=gate(),release=gate();
  const a=(await g.open(url(1))).documentHandle!;
  const adapter=f.adapters.get(id(1))!,execute=adapter.execute;
  adapter.execute=async(...args)=>{started.resolve();await release.promise;return execute(...args);};
  const active=g.execute(a,'increment');await started.promise;
  const queued=g.open(url(2));
  const shutdown=g.shutdown();assert.equal(g.shutdown(),shutdown);
  await assert.rejects(g.execute(a,'rejected'),e=>e instanceof GatewayError&&e.code==='SHUTTING_DOWN');
  release.resolve();await Promise.all([active,queued,shutdown]);
  assert.equal(f.live.size,0);
  const events=f.events.length;await delay(50);assert.equal(f.events.length,events);
});

test('handle reservations and both queue bounds reject overload without leaking capacity', {timeout:5000}, async () => {
  const f=fixture(),g=f.gateway;
  try {
    const first=(await g.open(url(1))).documentHandle!;
    for(let i=0;i<124;i++)await g.open(url(1));
    const opens=await Promise.allSettled(Array.from({length:4},()=>g.open(url(1))));
    assert.equal(opens.filter(r=>r.status==='fulfilled').length,3);
    const rejected=opens.find(r=>r.status==='rejected');assert(rejected?.status==='rejected');assert.equal(rejected.reason.code,'DOCUMENT_LIMIT');
    await g.closeDocument(first);await g.open(url(2));
  } finally {await g.shutdown();}
  const h=fixture(1),release=gate();
  try {
    const handles:string[]=[];for(let i=1;i<=4;i++)handles.push((await h.gateway.open(url(i))).documentHandle!);
    for(const adapter of h.adapters.values()){const execute=adapter.execute;adapter.execute=async(...args)=>{await release.promise;return execute(...args);};}
    const accepted=Array.from({length:32},()=>h.gateway.execute(handles[0],'increment'));
    await assert.rejects(h.gateway.execute(handles[0],'overload'),e=>e instanceof GatewayError&&e.code==='BUSY');
    for(let i=1;i<4;i++)for(let j=0;j<32;j++)accepted.push(h.gateway.execute(handles[i],'increment'));
    await assert.rejects(h.gateway.inspect(handles[1]),e=>e instanceof GatewayError&&e.code==='BUSY');
    release.resolve();await Promise.all(accepted);
    assert.equal(h.executions.length,128);
  } finally {release.resolve();await h.gateway.shutdown();}
});

test('invalid worker capacity fails configuration before opening resources',()=>{
  for(const value of ['0','17','1.5','bad'])assert.throws(()=>loadConfig({PENPOT_MAX_WORKERS:value}),/WORKERS/);
  assert.equal(loadConfig({}).maxWorkers,2);assert.equal(loadConfig({PENPOT_MAX_WORKERS:'1'}).maxWorkers,1);
});

test('retired browser releases capacity even when its earlier save remains unknown', {timeout:5000}, async()=>{
  const f=fixture(1),g=f.gateway;
  let restore=()=>{};
  try {
    const first=(await g.open(url(1))).documentHandle!;
    const adapter=f.adapters.get(id(1))!,close=adapter.close;restore=()=>{adapter.close=close;};
    adapter.close=async()=>{await close();throw new GatewayError('SAVE_UNCONFIRMED','browser already lost',true);};
    const next=await g.open(url(2));
    assert(next.documentHandle);assert.deepEqual([...f.live],[id(2)]);
    adapter.close=close;
    await g.closeDocument(first);
  } finally {restore();await g.shutdown();}
});

test('a slow eviction does not block another queued file from using a released slot', {timeout:5000}, async()=>{
  const f=fixture(),g=f.gateway,closing=gate(),releaseClose=gate(),working=gate(),releaseWork=gate();
  const requests:Promise<unknown>[]=[];
  try {
    await g.open(url(1));const b=(await g.open(url(2))).documentHandle!;
    const first=f.adapters.get(id(1))!,close=first.close;
    first.close=async()=>{closing.resolve();await releaseClose.promise;await close();};
    const second=f.adapters.get(id(2))!,execute=second.execute;
    second.execute=async(...args)=>{working.resolve();await releaseWork.promise;return execute(...args);};
    const busy=g.execute(b,'increment');requests.push(busy);await working.promise;
    const cold=g.open(url(3));requests.push(cold);await closing.promise;
    releaseWork.resolve();await busy;
    await delay(0);
    assert(f.live.has(id(2)),'one waiting file caused unnecessary eviction of a second warm browser');
    requests.push(g.open(url(4)));
    assert(await Promise.race([cold.then(()=>true),delay(200).then(()=>false)]),'available capacity waited behind unrelated slow eviction');
  } finally {releaseWork.resolve();releaseClose.resolve();await Promise.allSettled(requests);await g.shutdown();}
});

test('shutdown drains an accepted reopen waiting for empty-worker disposal', {timeout:5000}, async()=>{
  const f=fixture(),g=f.gateway,disposing=gate(),release=gate();
  const a=(await g.open(url(1))).documentHandle!;
  const adapter=f.adapters.get(id(1))!,close=adapter.close;
  let closes=0;
  adapter.close=async()=>{if(++closes===2){disposing.resolve();await release.promise;}await close();};
  await g.closeDocument(a);await disposing.promise;
  const opened=g.open(url(1)),shutdown=g.shutdown();
  release.resolve();await opened;await shutdown;
  assert.equal(f.live.size,0);assert.notEqual(f.adapters.get(id(1)),adapter);
});

test('failed shutdown keeps the unsaved file recoverable and discards successfully closed workers', {timeout:5000},async()=>{
  const f=fixture(),g=f.gateway;
  const a=(await g.open(url(1))).documentHandle!,b=(await g.open(url(2))).documentHandle!;
  const adapter=f.adapters.get(id(1))!,close=adapter.close;
  adapter.close=async()=>{throw new GatewayError('SAVE_UNCONFIRMED','unsaved',true);};
  await assert.rejects(g.shutdown(),e=>e instanceof GatewayError&&e.code==='SAVE_UNCONFIRMED');
  await assert.rejects(g.execute(b,'closed'),e=>e instanceof GatewayError&&e.code==='UNKNOWN_DOCUMENT');
  await g.execute(a,'recover');await g.open(url(2));
  adapter.close=close;await g.shutdown();assert.equal(f.live.size,0);
});

test('queued edits can be inspected and cancelled but dispatched scripts stay live',async()=>{
  const f=fixture(),g=f.gateway,started=gate(),release=gate();
  const a=(await g.open(url(1))).documentHandle!;
  const adapter=f.adapters.get(id(1))!,exec=adapter.execute;
  adapter.execute=async(...args)=>{started.resolve();await release.promise;return exec(...args);};
  try {
    const first=g.execute(a,'a','wait',{queueId:id(1)});
    await started.promise;
    const second=g.execute(a,'b','wait',{queueId:id(2)});
    assert.deepEqual(g.queued(a,id(2),false),{state:'waiting',ahead:1});
    assert.throws(()=>g.queued(a,id(1),true),{code:'ALREADY_DISPATCHED'});
    await assert.rejects(g.execute(a,'b','wait',{queueId:id(2)}),{code:'ALREADY_QUEUED'});
    assert.deepEqual(g.queued(a,id(2),true),{cancelled:true});
    await Promise.race([assert.rejects(second,{code:'CANCELLED'}), nextTurn().then(() => assert.fail('not cancelled promptly'))]);
    release.resolve();await first;
    assert.deepEqual(g.queued(a,id(2),false),{state:'absent',ahead:0});
    assert.equal(f.executions.length,1);
  }finally{release.resolve();await g.shutdown();}
});

test('saved reads do not keep an editor resident',async()=>{
  const f=fixture(1,40),g=f.gateway;
  const handle=(await g.open(url(1))).documentHandle!;
  try{
    const worker=g['workers'].values().next().value!.worker;
    for(let i=0;i<20 && f.live.size;i++){
      await delay(10);
      await worker.readSaved(async()=>true);
    }
    assert.equal(f.live.size,0);
    await g.execute(handle,'after idle');
    assert.equal(f.live.size,1);
  }finally{await g.shutdown();}
});

test('slow saved reads release browser capacity after flushing but retain the file queue', { timeout: 5000 }, async () => {
  const started = gate(), release = gate();
  const f = fixture(1);
  const g = f.gateway;
  const handle = (await g.open(url(1))).documentHandle!;
  const worker = g['workers'].values().next().value!.worker;
  let flushed = false;
  f.adapters.get(id(1))!.flushPending = async () => { flushed = true; };
  try {
    const read = worker.readSaved(async () => {
      started.resolve();
      await release.promise;
    });
    await started.promise;
    assert(flushed);
    const edit = g.execute(handle, 'after read');
    const opening = g.open(url(2));
    assert(await Promise.race([opening, delay(1000, false, { ref: false })]), 'a backend read held the only browser slot');
    assert.deepEqual([...f.live], [id(2)]);
    assert.equal(f.executions.length, 0);
    release.resolve();
    await Promise.all([read, edit, opening]);
    assert.deepEqual(f.executions, [id(1)]);
  } finally { release.resolve(); await g.shutdown(); }
});

test('version checks run inside the file queue after the previous save, including for different handles',async()=>{
  let version='a'.repeat(64),writes=0,saved=false;
  const adapter:DesignAdapter={hasResources:false,open:async()=>ok,openPage:async()=>ok,
    execute:async()=>{writes++;saved=false;return ok;},flushPending:async()=>{if(writes){saved=true;version='b'.repeat(64);}},
    flush:async()=>ok,exportShape:async()=>ok,documentation:async()=>ok,release(){},close:async()=>{}};
  const g=new Gateway(()=>adapter,base,600000,undefined,1,{
    clear(){},read:async(_target,opts)=>{
      if(writes)assert(saved);
      if(opts?.snapshotId!==version)throw new GatewayError('SNAPSHOT_CHANGED','stale');
      return {content:[{type:'text',text:JSON.stringify({snapshotId:version})}]};
    }
  });
  try{
    const a=(await g.open(url(1))).documentHandle!,b=(await g.open(url(1))).documentHandle!;
    const options={expectedSnapshotId:version};
    const first=g.execute(a,'a','deferred',options),second=g.execute(b,'b','wait',options);
    await first;await assert.rejects(second,{code:'WRITE_CONFLICT',outcomeUnknown:false});
    assert.equal(writes,1);
  }finally{await g.shutdown();}
});

test('management preserves the dispatched outcome and expires all handles when a browser cannot close', async () => {
  for (const failure of ['cleanup','script','save']) {
    let clears = 0, scripts = 0;
    const f = fixture(2,600_000,undefined,{clear(){ clears++; },read:async()=>ok});
    const g = f.gateway;
    const a = (await g.open(url(1))).documentHandle!;
    const b = (await g.open(url(2))).documentHandle!;
    const adapter = f.adapters.get(id(1))!, other = f.adapters.get(id(2))!;
    const close = adapter.close, closeOther = other.close;
    adapter.close = async()=>{ throw new GatewayError('BROWSER_CLOSE_FAILED','still connected'); };
    if (failure === 'save') other.close = async()=>{ throw new GatewayError('SAVE_UNCONFIRMED','late edit',true); };
    adapter.execute = async()=>{
      scripts++;
      if (failure === 'script') throw new GatewayError('EXECUTION_UNKNOWN','lost',true);
      return {...ok,_meta:{saveState:'confirmed'}};
    };
    try {
      const run = g.execute(a,'management','wait',{scope:'management'});
      if (failure === 'script') await assert.rejects(run,{code:'EXECUTION_UNKNOWN',outcomeUnknown:true});
      else if (failure === 'save') await assert.rejects(run,{code:'SAVE_UNCONFIRMED',outcomeUnknown:true});
      else assert.deepEqual(await run,{...ok,_meta:{saveState:'confirmed',cleanupError:'BROWSER_CLOSE_FAILED'}});
      assert.equal(scripts,1);
      assert.equal(clears,1);
      assert.equal((await g.pendingReviews()).count,failure === 'cleanup' ? 0 : 1);
      assert.equal(g['pool'].residentCount,failure === 'save' ? 2 : 1);
      for (const handle of [a,b]) await assert.rejects(g.inspect(handle),{code:'UNKNOWN_DOCUMENT'});
    } finally {
      adapter.close = close;
      other.close = closeOther;
      await g.shutdown();
    }
    assert.equal(f.live.size,0);
  }
});

test('credential boundaries protect handles and queue cancellation, not concurrent writes to one file', {timeout:5000}, async()=>{
  const log:string[]=[],started=gate(),release=gate();
  const events: Record<string,unknown>[] = [];
  const diagnostics = new Diagnostics(event=>events.push(event));
  const asA=<T>(fn:()=>T)=>clientContext.run('a',fn);
  const asB=<T>(fn:()=>T)=>clientContext.run('b',fn);
  const g=new Gateway(()=>{
    const name=currentClient();
    return {hasResources:true,open:async()=>ok,openPage:async()=>ok,flush:async()=>ok,
      exportShape:async()=>ok,release(){},close:async()=>{},documentation:async()=>ok,
      flushPending:async()=>{log.push(name+'-flush');diagnostics.lifecycle('slow_script');},
      execute:async(_,code)=>{log.push(name+'-'+code);if(code==='first'){started.resolve();await release.promise;}return ok;}};
  },base,600_000,diagnostics);
  try{
    const a=(await asA(()=>g.open(url(1)))).documentHandle!,b=(await asB(()=>g.open(url(1)))).documentHandle!;
    await assert.rejects(asA(()=>g.execute(b,'foreign')),{code:'UNKNOWN_DOCUMENT'});
    const first=asA(()=>g.execute(a,'first','deferred',{queueId:id(1)}));
    await started.promise;
    const second=asB(()=>g.execute(b,'second','wait',{queueId:id(1)}));
    assert.throws(()=>asA(()=>g.queued(a,id(1),true)),{code:'ALREADY_DISPATCHED'});
    assert.deepEqual(asB(()=>g.queued(b,id(1),false)),{state:'waiting',ahead:1});
    const management=asA(()=>g.execute(a,'mgmt','wait',{scope:'management'}));
    await assert.rejects(asB(()=>g.open(url(2))),{code:'BUSY'});
    assert.deepEqual(log,['a-first']);
    release.resolve();await Promise.all([first,second,management]);
    assert.deepEqual(log,['a-first','a-flush','b-second','a-flush','b-flush','a-mgmt']);
    const [writer,reader] = events.filter(e=>e.event==='request' && e.operation==='execute_code' && e.outcome==='ok');
    const drain = events.find(e=>e.event==='slow_script')!;
    assert.notEqual(writer.workerId,reader.workerId);
    assert.equal(drain.workerId,writer.workerId);
    assert.equal(drain.requestId,reader.requestId);
    await assert.rejects(asB(()=>g.inspect(b)),{code:'UNKNOWN_DOCUMENT'});
  }finally{release.resolve();await g.shutdown();}
});

test('low memory reclaims idle editors before admitting a browser and still permits saved reads',async()=>{
  let pressure=false,closed=0,opened=0;
  const pool=new WorkerPool(3,new Diagnostics(),()=>pressure);
  const a=pool.register(async()=>{closed++;pressure=false;},()=>true);
  const b=pool.register(async()=>{throw new GatewayError('SAVE_UNCONFIRMED','unsaved',true);},()=>true);
  const c=pool.register(async()=>{},()=>false);
  const open=async()=>{opened++;};
  await a.run('open_document',open);
  pressure=true;
  await b.run('open_document',open);
  assert.equal(closed,1);assert.equal(opened,2);assert.equal(pool.residentCount,1);
  pressure=true;
  await assert.rejects(c.run('open_document',open),{code:'MEMORY_PRESSURE'});
  assert.equal(opened,2);assert.equal(pool.residentCount,1);
  await b.run('flush_document',async()=>true);
  assert(await c.run('read_document',async()=>true));
  await b.close(async()=>{});
  await assert.rejects(c.run('open_document',open),{code:'MEMORY_PRESSURE'});
});

test('deauthorizing a client closes only its handles after pending work drains',async()=>{
  const f=fixture(),g=f.gateway;
  try{
    const first=(await clientContext.run('one',()=>g.open(url(1)))).documentHandle!;
    const second=(await clientContext.run('two',()=>g.open(url(2)))).documentHandle!;
    const active=clientContext.run('one',()=>g.execute(first,'edit'));
    await Promise.all([active,g.releaseDisabled(new Set(['two']))]);
    assert.equal(f.counts.get(id(1)),1);
    assert(!f.live.has(id(1)));
    await assert.rejects(clientContext.run('one',()=>g.inspect(first)),{code:'UNKNOWN_DOCUMENT'});
    await clientContext.run('two',()=>g.execute(second,'edit'));
    assert.equal(f.counts.get(id(2)),1);
  }finally{await g.shutdown();}
});

test('deadlines unlink both file and browser waiters without dropping the owner or close', {timeout: 3000}, async () => {
  const f = fixture(1, 600_000, 100), g = f.gateway, started = gate(), release = gate();
  try {
    const h = (await g.open(url(1))).documentHandle!;
    const adapter = f.adapters.get(id(1))!;
    adapter.execute = async () => { started.resolve(); await release.promise; return ok; };
    const owner = g.execute(h, 'busy');
    await started.promise;
    const waits = [g.execute(h, 'late', 'wait', {queueId:id(2)}), g.open(url(2)), g.inspect(h)];
    const timedOut = waits.map(p => assert.rejects(p, {code:'QUEUE_TIMEOUT'}));
    const close = g.closeDocument(h);
    await Promise.all(timedOut);
    assert.deepEqual(g.queued(h, id(2), false), {state:'absent',ahead:0});
    assert(!f.generations.has(id(2)));
    assert(f.live.has(id(1)));
    release.resolve();
    await owner;
    assert.equal((await close).closed, true);
    assert(!f.generations.has(id(2)));
    assert((await g.open(url(2))).documentHandle);
  } finally { release.resolve(); await g.shutdown(); }
});

test('aborted queued work cannot let the next client overtake a running edit', async () => {
  const f = fixture(), g = f.gateway, started = gate(), release = gate();
  try {
    const h = (await g.open(url(1))).documentHandle!;
    const adapter = f.adapters.get(id(1))!, calls: string[] = [];
    adapter.execute = async (_, code) => { calls.push(code); started.resolve(); await release.promise; return ok; };
    const controller = new AbortController();
    const owner = g.execute(h, 'first', 'wait', {signal:controller.signal});
    await started.promise;
    const next = g.openPage(h,id(8),controller.signal);
    const tail = g.execute(h,'last');
    controller.abort();
    await assert.rejects(next, {code:'CANCELLED'});
    assert.deepEqual(calls,['first']);
    release.resolve();
    await Promise.all([owner,tail]);
    assert.deepEqual(calls,['first','last']);
  } finally { release.resolve(); await g.shutdown(); }
});
