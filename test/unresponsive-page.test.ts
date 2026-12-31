import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';
import { loadConfig } from '../src/config.js';
import { GatewayError } from '../src/errors.js';
import { HeadlessAdapter } from '../src/headless-adapter.js';
import { Gateway } from '../src/gateway.js';
import { rootId } from '../src/changes.js';
import { Diagnostics } from '../src/diagnostics.js';
import { DocumentWorker } from '../src/document-worker.js';
import { clientContext } from '../src/access.js';

const base = 'https://penpot.example.com';
const fileId = '22222222-2222-4222-8222-222222222222';
const url = base + '/?screen=workspace&team-id=11111111-1111-4111-8111-111111111111&file-id=' + fileId;
// Chromium never answers these calls once a page has crashed or frozen.
const never = () => new Promise<never>(() => {});
const ok = {content: [{type: 'text' as const, text: '{}'}]};
function adapterWith(editor: Record<string, unknown>, diagnostics?: Diagnostics) {
  const adapter = new HeadlessAdapter(loadConfig({}), diagnostics);
  Object.assign(adapter, {client: {callTool: async () => ok, close: async () => {}}, browser: {isConnected: () => true, close: async () => {}},
    context: {close:async()=>{}},
    editor: {target: {fileId, url}, file: {epoch: 0, handles: 1}, ready: true, nativeSave: false, lost: false, lostWrites: false, pending: true, saves: new Set(),
      saveActivity: 0, saveFailed: false, needsSaveCheck: true, ...editor}});
  const {page} = adapter['editor']!;
  page.url ??= () => url;
  return adapter;
}
async function settle(t: test.TestContext, promise: Promise<unknown>, tick = 1000) {
  let done = false; const result = promise.then(value => ({value}), error => ({error})).finally(() => { done = true; });
  for (let i = 0; i < 31 && !done; i++) {
    await new Promise(resolve => setImmediate(resolve));
    if (!done) t.mock.timers.tick(tick);
  }
  await new Promise(resolve => setImmediate(resolve));
  assert(done, 'the call never settled'); return result as Promise<{value?: unknown; error?: unknown}>;
}

test('editor age and closure reasons distinguish stalls from ordinary reclamation', async t => {
  t.mock.method(performance,'now',()=>10_000);
  const events: Record<string,unknown>[] = [];
  const diagnostics = new Diagnostics(event=>events.push(event));
  for (const operation of ['worker_eviction','idle_reclaim','shutdown','execute_code'] as const) {
    const adapter = adapterWith({openedAt:1000,stalled:operation==='execute_code',nativeSave:true,
      pending:false,needsSaveCheck:false,page:{isClosed:()=>false}},diagnostics);
    await diagnostics.run(operation,performance.now(),0,()=>adapter.close());
    const closed = events.find(e=>e.operation===operation && e.event==='browser_closed');
    assert.equal(closed?.ageMs,9000);
    assert.equal(closed?.reason,operation==='execute_code' ? 'slow_start' : operation);
  }
});

test('a crashed page cannot hold a finished call in console cleanup', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  const adapter = adapterWith({page: {isClosed: () => false}, devtools: {send: never}});
  assert.deepEqual((await settle(t, adapter.documentation('high_level_overview', {}))).value, ok);
});

test('live export timing excludes Chromium console cleanup',async t=>{
  let now = 0;
  t.mock.method(performance,'now',()=>now);
  const events: Record<string,unknown>[] = [];
  const diagnostics = new Diagnostics(event=>events.push(event));
  const adapter = adapterWith({pending:false,needsSaveCheck:false,page:{isClosed:()=>false},
    devtools:{send:async()=>{now+=4800;}}},diagnostics);
  adapter.prepareExecution = async()=>{};
  Object.assign(adapter['client']!,{callTool:async()=>{now+=30;return ok;}});
  const target = {url,fileId,pageId:'33333333-3333-4333-8333-333333333333'};
  await diagnostics.run('preview_boards',0,0,()=>adapter.preview(target,[fileId],new AbortController().signal,{scale:1,startedAt:0}));
  const request = events.find(e=>e.event==='request')!;
  assert.deepEqual([request.renderMs,request.cleanupMs,request.upstreamMs,request.totalMs],[30,4800,0,4830]);
});

for (const success of [true, false]) test('a pending save keeps the FIFO through late ' + (success ? 'success' : 'failure'), async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']});
  t.mock.method(performance,'now',()=>Date.now());
  const events: Record<string, unknown>[] = [];
  let calls = 0, reads = 0, release!: () => void;
  const gate = new Promise<void>(resolve=>{release = resolve;});
  const adapter = adapterWith({pending:false, needsSaveCheck:false, page:{isClosed:()=>false, evaluate:async()=>{
    await gate;
    if (!success) throw Error('failed probe');
    return {saved:true,buffered:false};
  }}});
  adapter.open = async target => {
    Object.assign(adapter['editor']!, {target,file:adapter['binding'](target).file});
    return ok;
  };
  adapter.prepareExecution = async () => {};
  // The same return value has no special meaning in user code.
  Object.assign(adapter['client']!, {callTool:async()=>{
    calls++;
    t.mock.timers.tick(52_000);
    return {content:[{type:'text',text:'{"result":{"conflict":true}}'}]};
  }});
  const gateway = new Gateway(()=>adapter,base,600_000,new Diagnostics(event=>events.push(event)),1,
    {clear(){},read:async()=>{reads++; return ok;}},undefined,
    success ? {saveReplyMs:57_000} : {queueTimeoutMs:57_000,saveReplyMs:65_000});
  const {documentHandle} = await gateway.open(url);
  let unblock!: () => void;
  adapter.open = () => new Promise(resolve=>{unblock=()=>resolve(ok);});
  const earlier = gateway.inspect(documentHandle!);
  const abort = new AbortController();
  const queueId = '4d3e0710-c784-4116-833e-61e8d64f4444';
  let replied = false;
  const write = assert.rejects(gateway.execute(documentHandle!,'edit','wait',{signal:abort.signal,queueId}),
    {code:'SAVE_PENDING',outcomeUnknown:true}).then(()=>{replied = true;});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,0);
  t.mock.timers.tick(2000);
  unblock();
  await earlier;
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,1);
  t.mock.timers.tick(2999);
  await new Promise(resolve=>setImmediate(resolve));
  assert(!replied);
  t.mock.timers.tick(1);
  await write;
  abort.abort();
  assert.deepEqual(gateway.queued(documentHandle!,queueId,false),{state:'dispatched',ahead:0});
  assert.equal((await gateway.pendingReviews()).count,0);
  const read = gateway.read(url);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(reads,0);
  release();
  const saved = await settle(t,read,50);
  assert.equal((saved.value as {_meta?:{unsavedEdits?:boolean}})._meta?.unsavedEdits,success ? undefined : true);
  assert.equal((await gateway.pendingReviews()).count, success ? 0 : 1);
  assert.deepEqual(gateway.queued(documentHandle!,queueId,false),{state:'absent',ahead:0});
  assert.equal(calls,1);
  assert.equal(events.filter(e=>e.event==='save_pending').length,1);
  assert.equal(events.find(e=>e.event==='request' && e.operation==='execute_code')?.outcome,success ? 'ok' : 'error');
  if (!success) await adapter.close(true);
  assert.deepEqual(await settle(t,gateway.shutdown(),50),{value:undefined});
});

test('a known batch conflict survives a legacy save check that exceeds the reply budget',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  t.mock.method(performance,'now',()=>Date.now());
  const pageId='33333333-3333-4333-8333-333333333333', id='44444444-4444-4444-8444-444444444444';
  const adapter = adapterWith({pending:false,needsSaveCheck:false,page:{url:()=>url+'&page-id='+pageId,
    isClosed:()=>false,evaluate:async()=>({saved:true,buffered:false})}});
  adapter.prepareExecution = async target => {
    Object.assign(adapter['editor']!,{target,file:adapter['binding'](target).file});
  };
  Object.assign(adapter['client']!,{callTool:async()=>{
    t.mock.timers.tick(400);
    return {content:[{type:'text',text:'{"result":{"conflict":true}}'}]};
  }});
  const gateway = new Gateway(()=>adapter,base,600_000,undefined,1,{
    clear(){},read:async()=>ok,changes:{writeMode:'browser',submit:async()=>assert.fail(),
      snapshot:async()=>({fileId,pageId,snapshotId:'a'.repeat(64),revn:1,vern:0,version:67,objects:{
        [rootId]:{id:rootId,type:'frame',shapes:[id]},[id]:{id,type:'rect',parentId:rootId,frameId:rootId},
      }})},
  },undefined,{saveReplyMs:1000});
  const result = await settle(t,gateway.apply!({url,operations:[{type:'rename',id,name:'Locked'}]}),50);
  assert(result.error instanceof GatewayError);
  assert.equal(result.error.code,'WRITE_CONFLICT');
  assert.equal(result.error.outcomeUnknown,false);
  assert.equal(Date.now(),1150);
  assert.equal((await gateway.pendingReviews()).count,0);
  await gateway.shutdown();
});

test('a frozen page reports an unconfirmed save instead of waiting forever', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  const adapter = adapterWith({page: {isClosed: () => false, evaluate: never}});
  const {error} = await settle(t, adapter.flushPending());
  assert(error instanceof GatewayError); assert.equal(error.code, 'SAVE_UNCONFIRMED');
});

test('a save that predates a failure cannot clear it, but a subsequent retry can', () => {
  for (const networkError of [false,true]) {
    const page = new EventEmitter();
    const adapter = adapterWith({page});
    const editor = adapter['editor']!;
    adapter['observeSaves'](editor);
    const save = () => {
      const request = {url:()=>base+'/api/rpc/command/update-file'};
      page.emit('request',request);
      return (ok:boolean) => {
        if (!ok && networkError) page.emit('requestfailed',request);
        else {
          page.emit('response',{request:()=>request,ok:()=>ok});
          page.emit('requestfinished',request);
        }
      };
    };
    const older = save(), newer = save();
    newer(false);
    older(true);
    assert(editor.saveFailed);
    save()(true);
    assert(!editor.saveFailed && editor.saves.size===0);
  }
});

test('only an explicit legacy save prompts a persistently buffered matching workspace once', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']});
  for (const mode of ['flush','continuous','read','idle','sending','failed','changed','switched','unsent','late','cleared']) {
    const start = Date.now();
    const prompts: number[] = [];
    const pageId='33333333-3333-4333-8333-333333333333';
    const target = {fileId,pageId,url:url+'&page-id='+pageId};
    let resume: (()=>void) | undefined;
    const adapter = adapterWith({target, saves:new Set(mode==='sending' ? [{}] : []), page:{isClosed:()=>false,
      url:()=> mode==='changed' ? target.url.replace(fileId,pageId) :
        mode==='switched' && prompts.length ? target.url.replace(pageId,fileId) : target.url,
      evaluate: async (fn:Function, args:{prompt:boolean})=>{
        const elapsed = Date.now()-start;
        const buffered = mode==='cleared' ? elapsed!==5000 && elapsed<12_000 :
          !['flush','switched','unsent'].includes(mode) || elapsed<6000;
        if (!args.prompt) return {saved:true,buffered};
        if (mode==='late') await new Promise<void>(resolve=>{resume=resolve;});
        return runInNewContext('('+fn+')(args)',{args,Date,Event,location:{href:target.url},
          document:{querySelector:()=>true},window:{onbeforeunload:buffered ? true : null,dispatchEvent:()=>{
            prompts.push(Date.now()-start);
            if (mode!=='unsent') adapter['editor']!.saveActivity++;
          }}});
      }}});
    const editor = adapter['editor']!;
    if (mode==='failed') editor.saveFailed = true;
    const work = mode==='read' ? adapter.flushPending(20_000) : mode==='idle' ? adapter.flushPending() : adapter.flush(target);
    const {error} = await settle(t,work,1000);
    if (mode==='late') { assert(resume); resume(); await new Promise(resolve=>setImmediate(resolve)); }
    assert.deepEqual(prompts,mode==='cleared' ? [11000] : ['flush','continuous','switched','unsent'].includes(mode) ? [5000] : [],mode);
    if (mode==='flush' || mode==='cleared') {
      assert.equal(error,undefined);
      assert(Date.now()-start>=6750);
      assert.equal(editor.pending,false);
    } else {
      assert(error instanceof GatewayError && error.code==='SAVE_UNCONFIRMED',mode);
      assert(editor.pending && adapter.hasResources);
    }
  }
});

test('a stalled legacy save gets a short recheck until an actual confirmation', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']});
  let frozen = true;
  const adapter = adapterWith({page:{isClosed:()=>false,
    evaluate: async () => frozen ? never() : {saved:true,buffered:false}}});
  async function timeout(expected: number) {
    const start = Date.now();
    const {error} = await settle(t, adapter.flushPending(20_000));
    assert(error instanceof GatewayError && error.code === 'SAVE_UNCONFIRMED' && error.outcomeUnknown);
    assert.equal(Date.now() - start, expected);
    assert(adapter.hasResources);
  }
  await timeout(20_000);
  await timeout(3_000);
  frozen = false;
  assert.deepEqual(await settle(t,adapter.flushPending(), 50), {value:undefined});
  frozen = true;
  await timeout(20_000);
});

test('a clean legacy reader can retry a short leftover budget without clearing a real buffer', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const writer = new HeadlessAdapter(loadConfig({}));
  writer.prepareExecution = async () => {};
  writer.open = writer.execute = async () => ok;
  let writerMs = 20_000;
  writer.flushPending = async () => { t.mock.timers.tick(writerMs); };
  let buffered = false, reads = 0, probeMs = 0, evaluations = 0;
  const reader = adapterWith({pending:false, page:{isClosed:()=>false,
    evaluate:async()=>{
      evaluations++;
      if (probeMs) await new Promise(r=>setTimeout(r,probeMs));
      return {saved:true,buffered};
    }}});
  reader.open = async () => ok;
  const adapters = [reader,writer];
  const gateway = new Gateway(() => adapters.shift()!,base,600_000,undefined,2,{
    clear() {}, read:async()=>{ reads++; return ok; },
  });
  await gateway.open(url);
  const {documentHandle} = await clientContext.run('writer',()=>gateway.open(url));
  const write = () => clientContext.run('writer',()=>gateway.execute(documentHandle!, 'edit', 'deferred'));
  const probe = t.mock.method(reader,'flushPending');
  await write();
  await assert.rejects(gateway.read(url),{code:'READ_TIMEOUT',outcomeUnknown:false});
  assert.equal(probe.mock.callCount(),0);
  // A healthy browser can still take longer than the remaining 3 ms.
  writerMs = 19_997;
  probeMs = 5;
  await write();
  const late = await settle(t,gateway.read(url),5);
  assert(late.error instanceof GatewayError && late.error.code === 'READ_TIMEOUT');
  assert.equal((await gateway.pendingReviews()).count,0);
  probeMs = 0;
  writerMs = 19_500;
  await write();
  const first = await settle(t, gateway.read(url), 50);
  assert(first.error instanceof GatewayError && first.error.code === 'READ_TIMEOUT' && !first.error.outcomeUnknown);
  assert.equal((await gateway.pendingReviews()).count, 0);
  assert.deepEqual(probe.mock.calls.map(call=>call.arguments[0]),[3,500]);
  assert.equal(evaluations,2,'do not poll when the full stable interval cannot fit');
  assert.equal(reads, 0);
  assert(reader['editor']!.needsSaveCheck);
  assert.deepEqual((await settle(t,gateway.read(url),50)).value, ok);
  assert.equal(reads, 1);
  await write();
  buffered = true;
  const next = await settle(t, gateway.read(url), 50);
  assert.equal((next.value as { _meta: {unsavedEdits:boolean} })._meta.unsavedEdits, true);
  assert.equal((await gateway.pendingReviews()).count, 1);
  buffered = false;
  assert.deepEqual(await settle(t,gateway.shutdown(),50), {value:undefined});
});

test('a real legacy probe failure or lost editor never becomes a clean read timeout', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']});
  for (const lost of [false,true]) {
    let closed = false;
    const adapter = adapterWith({pending:false,page:{isClosed:()=>closed,evaluate:async()=>{
      if (!lost) throw Error('CDP failed');
      closed = true;
      return never();
    }}});
    const {error} = await settle(t,adapter.flushPending(10),10);
    assert(error instanceof GatewayError && error.code === 'SAVE_UNCONFIRMED' && error.outcomeUnknown);
  }
});

test('an explicit session lost before dispatch cannot certify readiness or create a write hold', async () => {
  const adapter = adapterWith({nativeSave:true, pending:false, page:{isClosed:()=>false},
    devtools:{send:async()=>{adapter['session'] = undefined;}}});
  let calls = 0;
  Object.assign(adapter, {sessionRequired:true, session:{id:'fixture'}, client:{
    close:async()=>{}, callTool:async()=>{
      calls++;
      return {content:[{type:'text', text:JSON.stringify({result:{fileId,ready:true,version:'2.20.0',nativeSave:true}})}]};
    },
  }});
  assert.equal(await adapter['matches']({fileId,url}),false);
  const gateway = new Gateway(()=>adapter,base,600_000,undefined,1,{clear(){},read:async()=>ok});
  adapter.open = async () => ok;
  // Disconnect between the last preparation step and the actual dispatch.
  adapter.prepareExecution = async () => {};
  const {documentHandle} = await gateway.open(url);
  await assert.rejects(gateway.execute(documentHandle!,'edit'),{code:'PLUGIN_UNAVAILABLE',outcomeUnknown:false});
  assert.equal(calls,1,'only the initial identity probe ran');
  assert.equal(adapter['editor']!.pending,false);
  assert.equal((await gateway.pendingReviews()).count,0);
  await gateway.shutdown();
});

test('losing an explicit session during a save probe keeps reviewed discard available', async () => {
  const adapter = adapterWith({nativeSave:true, pending:false, page:{isClosed:()=>false}});
  const snapshotId = 'a'.repeat(64);
  const gateway = new Gateway(()=>adapter,base,600_000,undefined,1,{
    clear() {}, read:async()=>({content:[{type:'text', text:JSON.stringify({snapshotId})}]}),
  });
  adapter.open = async target => {
    Object.assign(adapter['editor']!, {target,file:adapter['binding'](target).file});
    return ok;
  };
  const calls: string[] = [];
  Object.assign(adapter, {sessionRequired:true,session:{id:'fixture'},
    client:{close:async()=>{},callTool:async ({arguments:args}:{arguments:{code:string}})=>{
      calls.push(args.code);
      if (calls.length === 1) return {content:[{type:'text',text:'Tool execution failed: PluginTaskError: Error handling task: script threw'}]};
      adapter['session'] = undefined;
      return {content:[{type:'text',text:'Tool execution failed: Error: The plugin connection closed before the task finished.'}]};
    }}});
  const {documentHandle} = await gateway.open(url);
  await assert.rejects(gateway.execute(documentHandle!,'throw Error("sentinel")'),{code:'SAVE_UNCONFIRMED'});
  const review = (await gateway.read(url))._meta?.recovery as {id:string};
  await assert.rejects(gateway.acknowledge(url,review.id,snapshotId),{code:'UNSAVED_EDITOR'});
  await assert.rejects(gateway.acknowledge(url,review.id,'b'.repeat(64),true),{code:'SNAPSHOT_CHANGED'});
  assert(adapter.hasResources);
  await gateway.acknowledge(url,review.id,snapshotId,true);
  assert(!adapter.hasResources);
  assert.equal((await gateway.pendingReviews()).count,0);
  assert.equal(calls.length,2);
  assert(!calls[1].includes('sentinel') && calls[1].includes('return true;'));
  await gateway.shutdown();
});

test('a lost native save probe keeps the original editor and limits retries without replaying edits', async () => {
  const limits: number[] = [];
  const adapter = adapterWith({nativeSave:true,page:{isClosed:()=>false}});
  const original = adapter['editor']!;
  let stuck = true;
  Object.assign(adapter, {client:{callTool: async (req: any, _: unknown, options: {timeout:number}) => {
    limits.push(options.timeout);
    assert.match(req.arguments.code,/return true;/);
    if (stuck) throw Error('timeout');
    return ok;
  }}});
  for (const budget of [20_000, 3000]) {
    await assert.rejects(adapter.flushPending(20_000), {code:'SAVE_UNCONFIRMED',outcomeUnknown:true});
    assert.equal(adapter['editor'], original);
    assert(original.pending);
    assert(limits.at(-1)! > 0 && limits.at(-1)! <= budget);
  }
  stuck = false;
  await adapter.flushPending();
  assert(!original.pending);
  original.needsSaveCheck = true;
  await adapter.flushPending();
  assert.equal(limits.length,4);
  assert(limits[3] > 3000);
});

test('a stalled context does not prevent saved or forced browser and client cleanup', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  for (const force of [false,true]) {
    const adapter = adapterWith({nativeSave:true,stalled:true,pending:false,needsSaveCheck:false,page:{isClosed:()=>false}});
    const closed: string[] = [];
    Object.assign(adapter, {
      context: {close: never},
      browser: {isConnected:()=>true,close:async () => { closed.push('browser'); }},
      client: {close:async () => { closed.push('client'); }},
    });
    assert.deepEqual(await settle(t, adapter.close(force)), {value: undefined});
    assert.deepEqual(closed, ['browser', 'client']);
    assert(!adapter.hasResources);
  }
});

test('a browser still connected after cleanup timeout remains owned until close succeeds', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']});
  t.mock.method(performance,'now',()=>Date.now()+30_000);
  for (const disconnected of [false,true]) {
    const events: Record<string,unknown>[] = [];
    const diagnostics = new Diagnostics(event=>events.push(event));
    const adapter = adapterWith({openedAt:Date.now(),nativeSave:true,stalled:true,pending:false,
      needsSaveCheck:false,page:{isClosed:()=>false}},diagnostics);
    const worker = new DocumentWorker(adapter,base,600_000,diagnostics);
    Object.assign(adapter,{browser:{isConnected:()=>true,close:never}});
    const {error} = await settle(t,diagnostics.run('worker_eviction',performance.now(),0,()=>worker.retire()));
    assert(error instanceof GatewayError && error.code === 'BROWSER_CLOSE_FAILED');
    assert(adapter.hasResources);
    const retry = t.mock.fn(async () => {});
    Object.assign(adapter['browser']!,{isConnected:()=>!disconnected,close:retry});
    await diagnostics.run('execute_code',performance.now(),0,()=>worker.retire());
    assert.equal(retry.mock.callCount(),disconnected ? 0 : 1);
    assert(!adapter.hasResources);
    assert.deepEqual(events.filter(e=>e.event!=='request').map(e=>[e.event,e.reason,e.ageMs]),[
      ['browser_closed','slow_start',40_000],['editor_recycled','slow_start',40_000],
    ]);
  }
});

test('a retained browser must finish closing and pass the memory check before a same-file restart', async t => {
  let pressure = false, closes = 0;
  t.mock.method(process,'availableMemory',()=>pressure ? 0 : 1024**3);
  const adapter = new HeadlessAdapter(loadConfig({}));
  Object.assign(adapter,{
    context:{close:async()=>{}},
    browser:{isConnected:()=>true,close:async()=>{ if (++closes === 1) throw Error('still connected'); }},
  });
  const gateway = new Gateway(()=>adapter,base,600_000,undefined,1);
  t.after(()=>gateway.shutdown());
  adapter.open = async()=>ok;
  const {documentHandle} = await gateway.open(url);
  assert.equal(closes,0,'a ready context without a first page still belongs to this open');
  await assert.rejects(gateway.closeDocument(documentHandle!),{code:'BROWSER_CLOSE_FAILED'});
  assert.equal(gateway['pool'].residentCount,1);
  pressure = true;
  adapter.open = async()=>assert.fail('activation before restart check');
  await assert.rejects(gateway.inspect(documentHandle!),{code:'MEMORY_PRESSURE'});
  assert.equal(closes,2);
  assert.equal(gateway['pool'].residentCount,0);
  pressure = false;
  adapter.prepareExecution = async()=>{};
  adapter.execute = async()=>ok;
  assert.equal((await gateway.execute(documentHandle!,'return 1;'))._meta?.pluginStorageReset,undefined);
});

test('legacy save checks notice late buffers even after a clean flush and ignore time spent frozen', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']});
  let probes = 0, buffered = false;
  const adapter = adapterWith({pending:false,needsSaveCheck:false,
    page:{isClosed:()=>false,evaluate:async()=>{probes++;return {saved:true,buffered};}}});
  await adapter.flushPending();
  assert.equal(probes,1);
  buffered = true;
  const flush = adapter.flushPending();
  await new Promise(resolve=>setImmediate(resolve));
  assert(adapter['editor']!.pending);
  buffered = false;
  t.mock.timers.tick(5000);
  await new Promise(resolve=>setImmediate(resolve));
  assert(adapter['editor']!.pending,'one response after a long stall is not stable');
  const cleanAt = Date.now();
  assert.deepEqual(await settle(t,flush,50),{value:undefined});
  assert.equal(Date.now()-cleanAt,750);
  assert(!adapter['editor']!.pending);
  assert(probes >= 10);
});

test('a previous saved indicator never acknowledges unsent or rejected edits',async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']});
  for (const saveFailed of [true,false]) {
    const adapter = adapterWith({saveFailed,page:{
      isClosed:()=>false, evaluate:async()=>({saved:true,buffered:!saveFailed})}});
    const {error} = await settle(t,adapter.flushPending());
    assert(error instanceof GatewayError && error.code==='SAVE_UNCONFIRMED' && error.outcomeUnknown);
    assert(adapter['editor']!.pending);
  }
});

test('suspended page caps rescue at 45 seconds and does not replay or rehabilitate old handles',async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const adapter=adapterWith({target:{fileId,url},page:{url:()=>url,isClosed:()=>false,evaluate:never}});
  const target = adapter['editor']!.target;
  adapter['editor']!.file = adapter['binding'](target).file;
  let dispatches = 0, notified = false;
  Object.assign(adapter,{client:{callTool:async()=>{dispatches++;throw Error('timeout');},close:async()=>{}}});
  const pending = assert.rejects(adapter['call']('execute_code', {}, {onTimeout: async e=>{
    assert.equal(e.code,'EXECUTION_UNKNOWN');
    notified = true;
  }}), {code:'EXECUTION_UNKNOWN',outcomeUnknown:true});
  await new Promise(resolve=>setImmediate(resolve));
  assert(notified && adapter.hasResources);
  t.mock.timers.tick(44_999);
  await new Promise(resolve=>setImmediate(resolve));
  assert(adapter.hasResources);
  t.mock.timers.tick(1);
  await pending;
  assert(!adapter.hasResources);
  await assert.rejects(adapter.flush(target),{code:'SAVE_UNCONFIRMED'});
  assert.equal(dispatches,1);
});
