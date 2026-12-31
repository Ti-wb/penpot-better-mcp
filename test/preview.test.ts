import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { getEventListeners, once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { DesignAdapter, OnInvalidate } from '../src/adapter.js';
import { Gateway } from '../src/gateway.js';
import { HeadlessAdapter } from '../src/headless-adapter.js';
import { createHttpApp } from '../src/http.js';
import { clientContext } from '../src/access.js';
import { loadConfig } from '../src/config.js';
import { GatewayError } from '../src/errors.js';
import { Diagnostics } from '../src/diagnostics.js';
import { rootId, type Snapshot } from '../src/changes.js';
import { previewCode, previewSchema } from '../src/preview.js';
import { body, data } from './support.js';

const site = 'https://test.example', fileId = randomUUID(), pageId = randomUUID();
const url = site + '/#/workspace?team-id=' + randomUUID() + '&file-id=' + fileId + '&page-id=' + pageId;
const ids = [randomUUID(),randomUUID()];
const png = 'iVBORw0KGgoAAAANSUhEUgAAAEAAAAAkCAYAAAA5DDySAAAABHNCSVQICAgIfAhkiAAAAGVJREFUaIHt0EERwCAAwDDAGQ4wjqYhI481Cnqd9+xv/NjSAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA3QAVoDdID2AKFiAqXzylbmAAAAAElFTkSuQmCC';
const ok = async () => ({content:[]});
const reply = (result:unknown) => ({content:[{type:'text' as const,text:JSON.stringify({result})}]});
async function fixture(t:test.TestContext, diagnostics?: Diagnostics) {
  const log:string[] = [];
  let invalidate!: OnInvalidate;
  const snapshot:Snapshot = {fileId,pageId,session:Symbol(),snapshotId:'a'.repeat(64),revn:1,vern:0,version:67,
    objects:Object.fromEntries(ids.map(id => [id,{id,type:'frame',width:64,height:36}]))};
  const adapter:DesignAdapter = {
    onInvalidate(callback) { invalidate = callback; },
    hasResources:false, open:ok, openPage:ok, execute:async () => assert.fail('no user scripts'),
    flush:ok, flushPending:async () => { log.push('flush'); }, documentation:ok,
    exportShape:async () => assert.fail('no fallback'), release() {}, close:async () => {},
    preview:async (_, boards) => { log.push('preview'); return reply(boards.map(id => ({id,data:png}))); },
  };
  let allowed = true;
  const gateway = new Gateway(() => adapter, site, 600000, diagnostics, 1, {
    clear() {}, read:ok, changes:{writeMode:'auto', submit:async () => assert.fail('no writes'), snapshot:async () => {
      log.push('read');
      if (!allowed) throw new GatewayError('EDIT_DENIED','Revoked');
      return {...snapshot, objects:structuredClone(snapshot.objects)};
    }},
  });
  t.after(() => gateway.shutdown());
  const documentHandle = (await gateway.open(url)).documentHandle!;
  const input = {documentHandle,boardIds:ids};
  return {adapter, gateway, input, snapshot, log, invalidate, revoke:() => {allowed=false;}};
}

test('preview validates IDs and pixel budgets before dispatch and respects credential isolation',async t => {
  const {gateway:g,input,snapshot,log} = await fixture(t);
  for (const boardIds of [[],[ids[0],ids[0].toUpperCase()],Array.from({length:41},()=>randomUUID())])
    await assert.rejects(g.preview!({...input,boardIds}), {code:'INVALID_PREVIEW'});
  for (const scale of [3,0,0.75,-1,'0.5',null]) assert(!previewSchema.safeParse({...input,scale}).success);
  for (const reuse of [true,'always','live',null]) assert(!previewSchema.safeParse({...input,reuse}).success);
  await assert.rejects(clientContext.run('other',()=>g.preview!(input)), {code:'UNKNOWN_DOCUMENT'});
  assert.equal(log.length,0);
  await assert.rejects(g.preview!({...input,expectedSnapshotId:'b'.repeat(64)}), {code:'SNAPSHOT_CHANGED'});
  for (const shape of Object.values(snapshot.objects)) Object.assign(shape,{width:3000,height:3000});
  await assert.rejects(g.preview!(input), {code:'PREVIEW_TOO_LARGE'});
  await assert.rejects(g.preview!({...input,scale:0.25}), {code:'PREVIEW_TOO_LARGE'});
  snapshot.objects[rootId] = {id:rootId,type:'frame'};
  snapshot.objects[ids[0]].height = 17000;
  snapshot.objects[ids[1]].type = 'rect';
  const invalid = await g.preview!({...input,boardIds:[...ids,rootId,randomUUID()]});
  assert.equal(invalid.isError,true);
  assert.deepEqual(body(invalid).boards.map((b:{error:string})=>b.error),['BOARD_TOO_LARGE','NOT_BOARD','NOT_BOARD','BOARD_NOT_FOUND']);
  assert(!log.includes('preview'));
});

test('one-board thumbnails preserve ordering, failure details, snapshot checks and access checks',async t=>{
  const {gateway:g,input,adapter,snapshot,revoke} = await fixture(t);
  const request = {...input,boardIds:[ids[1]],scale:0.25 as const,reuse:'snapshot' as const};
  const render = adapter.preview!;
  const calls: string[][] = [];
  adapter.preview = async (...args)=>{
    calls.push(args[1]);
    assert.equal(args[3].scale,0.25);
    return render(...args);
  };
  const live = await g.preview!(request);
  assert.equal(data(live).source,'live');
  assert.deepEqual(data(live).boards,[{id:ids[1],width:64,height:36,image:1}]);
  assert.deepEqual(live.content.slice(1),[{type:'image',mimeType:'image/png',data:png}]);
  assert.equal(data(await g.preview!(request)).source,'snapshot');
  assert.deepEqual(calls,[[ids[1]],[]]);
  const previous = snapshot.snapshotId;
  snapshot.snapshotId='b'.repeat(64);
  await assert.rejects(g.preview!({...request,expectedSnapshotId:previous}),{code:'SNAPSHOT_CHANGED'});
  const missing = randomUUID();
  const invalid = await g.preview!({...request,boardIds:[missing]});
  assert(invalid.isError);
  assert.deepEqual(body(invalid).boards,[{id:missing,error:'BOARD_NOT_FOUND'}]);
  assert.equal(invalid.content.length,1);
  assert.equal(data(await g.preview!(request)).source,'live');
  adapter.preview = async (...args)=>{assert.deepEqual(args[1],[]);revoke();return render(...args);};
  await assert.rejects(g.preview!(request),{code:'EDIT_DENIED'});
});

test('diagnostics count only released PNGs, including partial batches and snapshot hits', async t => {
  const events: Record<string,unknown>[] = [];
  const {gateway:g,input,adapter,revoke} = await fixture(t,new Diagnostics(event=>events.push(event)));
  const options = {...input,scale:0.5,reuse:'snapshot'} as const;
  await g.preview!(options);
  await g.preview!(options);
  await g.preview!({...input,boardIds:[ids[1],randomUUID()]});
  const render = adapter.preview!;
  adapter.preview = async (...args)=>{revoke();return render(...args);};
  await assert.rejects(g.preview!(input),{code:'EDIT_DENIED'});
  const requests = events.filter(e=>e.operation==='preview_boards' && e.event==='request');
  const n = Buffer.from(png,'base64').length;
  assert.deepEqual(requests.map(e=>[e.previewSource,e.scale,e.requestedBoards,e.returnedBoards,e.failedBoards,e.pngBytes,e.imageBytes]),[
    ['live',0.5,2,2,0,n*2,[n,n]], ['snapshot',0.5,2,2,0,n*2,[n,n]], ['live',1,2,1,1,n,[n]], ['none',1,2,0,2,0,[]],
  ]);
  const logs = JSON.stringify(events);
  for (const secret of [site,fileId,pageId,input.documentHandle,...ids,png,'a'.repeat(64)]) assert(!logs.includes(secret));
});

test('preview checks the saved version and permission on both sides of one plugin task', async t => {
  const {gateway:g, input, adapter, log, revoke, snapshot} = await fixture(t);
  const result = await g.preview!(input);
  assert.deepEqual(log,['flush','read','preview','read']);
  assert.equal(result.content.length,3);
  const render = adapter.preview!;
  adapter.preview = async (...args) => {snapshot.snapshotId='b'.repeat(64);return render(...args);};
  await assert.rejects(g.preview!(input),{code:'SNAPSHOT_CHANGED'});
  adapter.preview = async (...args) => {revoke();return render(...args);};
  await assert.rejects(g.preview!(input),{code:'EDIT_DENIED'});
  assert.equal((await g.pendingReviews()).count,0);
});

test('preview never mislabels corrupt or reordered images and drops cancelled output', async t => {
  const {gateway:g, input, adapter} = await fixture(t);
  adapter.preview = async () => reply([{id:ids[0],data:'xxxx'},{id:ids[1],data:png}]);
  const partial = await g.preview!(input);
  assert.equal(data(partial).boards[0].error,'INVALID_IMAGE');
  assert.equal(data(partial).boards[1].image,1);
  adapter.preview = async () => reply(ids.map(id=>({id,data:png})).reverse());
  await assert.rejects(g.preview!(input),{code:'PREVIEW_FAILED'});
  const controller = new AbortController();
  adapter.preview = async () => {controller.abort();return reply(ids.map(id=>({id,data:png})));};
  await assert.rejects(g.preview!(input,controller.signal),{code:'CANCELLED'});
});

test('only an in-flight preview forwards cancellation to the upstream SDK', async () => {
  for (const outcome of ['complete', 'failed', 'cancelled', 'already aborted']) {
    const adapter = new HeadlessAdapter(loadConfig({}));
    const caller = new AbortController();
    const cancellations: unknown[] = [];
    let calls = 0;
    Object.assign(adapter, {prepareExecution:ok, client:{
      close:async () => {},
      callTool:async (_request:unknown, _schema:unknown, {signal}:{signal:AbortSignal}) => {
        calls++;
        // Like the SDK, keep the listener even after resolving the request.
        signal.addEventListener('abort', () => cancellations.push(signal.reason));
        if (outcome === 'cancelled') caller.abort('during export');
        signal.throwIfAborted();
        if (outcome === 'failed') throw Error('upstream timeout');
        return reply([]);
      },
    }});
    if (outcome === 'already aborted') caller.abort('before export');
    const pending = adapter.preview({url,fileId,pageId}, ids, caller.signal, {scale:1,startedAt:performance.now()});
    if (outcome === 'complete') await pending;
    else await assert.rejects(pending, {code:outcome === 'already aborted' ? 'CANCELLED' : 'PREVIEW_TIMEOUT'});
    assert.equal(getEventListeners(caller.signal,'abort').length,0);
    caller.abort('after export');
    assert.deepEqual(cancellations, outcome === 'cancelled' ? ['during export'] : []);
    assert.equal(calls, outcome === 'already aborted' ? 0 : 1);
  }
});

test('preview concurrency is bounded independently of the number of browser workers', () => {
  const auto = loadConfig({}).previewConcurrency;
  assert(auto >= 1 && auto <= 4);
  assert(loadConfig({PENPOT_MAX_WORKERS:'16'}).previewConcurrency <= auto);
  for (const n of [1,2,3,4])
    assert.equal(loadConfig({PENPOT_PREVIEW_CONCURRENCY:String(n)}).previewConcurrency,n);
  for (const value of ['0','-1','5','2.5','NaN','unlimited'])
    assert.throws(() => loadConfig({PENPOT_PREVIEW_CONCURRENCY:value}), /PREVIEW_CONCURRENCY/);
});

function plugin(boards:string[], concurrency:number) {
  return new Function('penpot','penpotUtils','return (async()=>{'+previewCode(boards,pageId,concurrency)+'})()');
}

test('40 boards share one task with bounded parallel exports, ordered partial results and one layout wait per first-group board',async () => {
  const boards:string[] = Array.from({length:40},()=>randomUUID());
  assert(previewSchema.safeParse({documentHandle:randomUUID(),boardIds:boards}).success);
  let active = 0, peak = 0, waits = 0, lookups = 0;
  const currentPage = {id:pageId,getShapeById(id:string) {
    lookups++;
    const i = boards.indexOf(id);
    return {id,type:'board',width:40,height:30,export:async () => {
      active++;
      peak = Math.max(active,peak);
      if (i%4 === 0) await new Promise(resolve=>setImmediate(resolve));
      else await Promise.resolve();
      active--;
      if (i === 2) throw Error('one failed export');
      return Uint8Array.of(137,i);
    }};
  }};
  const items = await plugin(boards,4)({currentPage},{
    exportImage:(s:{export:()=>Promise<Uint8Array>}) => { waits++; return s.export(); },
  });
  assert.deepEqual({active,peak,waits,lookups},{active:0,peak:4,waits:4,lookups:40});
  assert.deepEqual(items, boards.map((id,i) => i===2 ? {id,error:'EXPORT_FAILED'} : {id,data:Buffer.from([137,i]).toString('base64')}));
});

test('warm previews wait only the remaining layout time and use native options for every group',async () => {
  for (const scale of [1,0.5,0.25] as const) {
    const calls:unknown[] = [];
    const currentPage = {id:pageId, getShapeById:(id:string)=>({id,type:'board',width:64,height:36,
      export:(options:unknown)=>{ calls.push(options); return Uint8Array.of(137); },
    })};
    const run = new Function('penpot','setTimeout','return (async()=>{'+previewCode(ids,pageId,1,scale,42)+'})()');
    const items = await run({currentPage},(resolve:()=>void,ms:number)=>{calls.push(ms);resolve();});
    assert.deepEqual(calls,[42,...ids.map(()=>scale===1 ? {type:'png'} : {type:'png',scale})]);
    assert.deepEqual(items,ids.map(id=>({id,data:'iQ=='})));
  }
});

test('snapshot replay probes the page without performing an export',async () => {
  const run = plugin([],1);
  assert.deepEqual(await run({currentPage:{id:pageId}}),[]);
  assert.equal(await run({currentPage:{id:randomUUID()}}),null);
  assert.equal(await run({}),null);
});

test('a faster later board cannot consume the earlier PNG byte budget',async () => {
  const run = plugin(ids,2);
  const first = Object.assign(new Uint8Array(8*1024*1024),{toBase64:()=>png});
  first[0]=137;
  const result = await run({currentPage:{id:pageId}},{
    findShapeById:(id:string)=>({id,type:'board',width:64,height:36}),
    exportImage:async ({id}:{id:string})=>{
      if (id !== ids[0]) return Uint8Array.of(137,4);
      await new Promise(resolve=>setImmediate(resolve));
      return first;
    },
  });
  assert.deepEqual(result,[{id:ids[0],data:png},{id:ids[1],error:'RESPONSE_TOO_LARGE'}]);
});

test('a page switch drains the active group and prevents further exports',async () => {
  const currentPage = {id:pageId};
  let finished = 0;
  const result = await plugin([...ids,randomUUID()],2)({currentPage},{
    findShapeById:(id:string)=>({id,type:'board',width:64,height:36}),
    exportImage:async ({id}:{id:string})=>{
      if (id === ids[0]) {
        await Promise.resolve();
        currentPage.id = randomUUID();
      } else await new Promise(resolve=>setImmediate(resolve));
      finished++;
      return Uint8Array.of(137,4);
    },
  });
  assert.equal(result,null);
  assert.equal(finished,2);
});

test('fixed plugin script bounds actual bytes, isolates failures and waits once',async () => {
  const run = plugin(ids,1);
  let waits = 0;
  const utils = {
    findShapeById:(id:string) => ({id,type:'board',width:64,height:36,export:async()=>{throw Error('unavailable');}}),
    exportImage:async () => { waits++; const bytes = new Uint8Array(8*1024*1024+1); bytes[0]=137; return bytes; },
  };
  const items = await run({currentPage:{id:pageId}},utils);
  assert.deepEqual(items,[{id:ids[0],error:'RESPONSE_TOO_LARGE'},{id:ids[1],error:'EXPORT_FAILED'}]);
  assert.equal(waits,1);
});

test('revoking gateway edit access withholds live and cached PNGs from the response, cache and statistics',async t => {
  const events: Record<string,unknown>[] = [];
  const {gateway,input,adapter} = await fixture(t,new Diagnostics(event=>events.push(event)));
  const request = {...input,boardIds:[ids[0]],reuse:'snapshot' as const};
  let edit = true, revoke = true;
  const render = adapter.preview!;
  const work: number[] = [];
  adapter.preview = async (...args) => {
    work.push(args[1].length);
    if (revoke) edit = false;
    return render(...args);
  };
  const server = createHttpApp(gateway, async () => ({name:'local', role:edit?'edit':'read'})).listen(0,'127.0.0.1');
  t.after(()=>{server.close();server.closeAllConnections();});
  await once(server,'listening');
  for (revoke of [true,false,true,false]) {
    edit = true;
    const result = await fetch('http://127.0.0.1:'+(server.address() as AddressInfo).port+'/mcp',{
      method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
      body:JSON.stringify({id:1,jsonrpc:'2.0',method:'tools/call',params:{name:'preview_boards',arguments:request}}),
    });
    const response = await result.json();
    if (!revoke) { assert.equal(data(response.result).source,'live'); continue; }
    assert.equal(body(response.result).code,'EDIT_DENIED');
    assert.equal(response.result.content.length,1);
    assert(!JSON.stringify(response).includes(png));
    const record = events.at(-1)!;
    assert.equal(record.errorCode,'EDIT_DENIED');
    assert.equal(record.returnedBoards,0);
    assert.equal(record.pngBytes,0);
    assert.deepEqual(record.imageBytes,[]);
  }
  assert.deepEqual(work,[1,1,0,1]);
});

test('retirement during saved reads or during a replay invalidates the cached editor',async t=>{
  const {gateway:g,input,adapter,invalidate} = await fixture(t);
  const request = {...input,reuse:'snapshot' as const};
  await g.preview!(request);
  const flush = adapter.flushPending;
  adapter.flushPending = async ()=>{invalidate(fileId,'retire');adapter.flushPending=flush;};
  await g.read(url);
  assert.equal(data(await g.preview!(request)).source,'live');
  const render = adapter.preview!;
  adapter.preview = async (...args)=>{
    assert.deepEqual(args[1],[]);
    invalidate(fileId,'retire');
    return render(...args);
  };
  await assert.rejects(g.preview!(request),{code:'SNAPSHOT_CHANGED'});
});

test('snapshot preview explicitly replays verified subsets, and keeps only one batch per gateway', async t => {
  const {gateway:g,adapter,input,snapshot,log} = await fixture(t);
  const third = randomUUID();
  snapshot.objects[third] = {...snapshot.objects[ids[0]], id:third};
  const calls:string[][] = [], render = adapter.preview!;
  adapter.preview = async (...args) => { calls.push(args[1]); return render(...args); };
  const request = {...input, reuse:'snapshot' as const, boardIds:[...ids,third]};
  const first = await g.preview!(request);
  assert.equal(data(first).source,'live');
  const capture = data(first).capturedAt;
  assert(Number.isFinite(Date.parse(capture)));
  first.content[1] = {type:'image',mimeType:'image/png',data:'corrupt'};
  log.length = 0;
  const missing = randomUUID();
  const replay = await g.preview!({...request,boardIds:[third,missing,ids[0]]});
  assert.deepEqual(log,['flush','read','preview','read']);
  assert.equal(data(replay).source,'snapshot');
  assert.equal(data(replay).capturedAt,capture);
  assert.deepEqual(data(replay).boards,[
    {id:third,image:1,width:64,height:36},{id:missing,error:'BOARD_NOT_FOUND'},{id:ids[0],image:2,width:64,height:36},
  ]);
  assert.deepEqual(replay.content.slice(1),[first.content[3],first.content[2]]);
  const other = (await g.open(url)).documentHandle!;
  assert.equal(data(await g.preview!({...request,documentHandle:other})).source,'live');
  assert.equal(data(await g.preview!(request)).source,'live');
  assert.equal(data(await g.preview!(input)).source,undefined);
  assert.equal(data(await g.preview!(request)).source,'live');
  assert.deepEqual(calls,[request.boardIds,[],request.boardIds,request.boardIds,ids,request.boardIds]);
});

test('a stalled preview announces retirement, invalidates the capture and preserves the reset notice', async t => {
  const {adapter, gateway:g, input} = await fixture(t);
  const request = {...input,reuse:'snapshot' as const};
  const render = adapter.preview!;
  adapter.preview = async (...args) => {
    Object.assign(adapter,{stalled:true,preview:render});
    return render(...args);
  };
  adapter.close = async () => { Object.assign(adapter,{stalled:false}); };
  adapter.execute = async () => reply(true);
  const first = await g.preview!(request);
  assert.equal(first._meta?.editorStalled,true);
  assert.equal(data(first).source,'live');
  // A clean page loss and intervening saved read can remove all adapter
  // state before the next browser operation.
  Object.assign(adapter,{stalled:false});
  await g.read(url);
  assert.equal(data(await g.preview!(request)).source,'live');
  assert.equal(data(await g.preview!(request)).source,'snapshot');
  assert.equal((await g.execute(input.documentHandle,'return true;'))._meta?.pluginStorageReset,true);
  assert.equal((await g.execute(input.documentHandle,'return true;'))._meta?.pluginStorageReset,undefined);
});

test('snapshot reuse isolates scales and ignores incomplete captures', async t => {
  const {gateway:g,input,adapter,snapshot} = await fixture(t);
  const request = {...input,reuse:'snapshot' as const};
  const render = adapter.preview!;
  const third = randomUUID();
  snapshot.objects[third] = {...snapshot.objects[ids[0]], id:third};
  adapter.preview = async () => reply([...ids.map(id=>({id,data:png})),{id:third,error:'EXPORT_FAILED'}]);
  const partial = await g.preview!({...request,boardIds:[...ids,third]});
  assert.equal(data(partial).boards[2].error,'EXPORT_FAILED');
  // A subset of a partial capture must still render once.
  const scales:number[] = [];
  adapter.preview = async (...args) => { if (args[1].length) scales.push(args[3].scale); return render(...args); };
  for (const scale of [1,0.25,0.5,1] as const) {
    const fresh = data(await g.preview!({...request,scale}));
    assert.equal(fresh.source,'live');
    assert.equal(fresh.scale,scale);
    assert.equal(data(await g.preview!({...request,scale})).source,'snapshot');
  }
  assert.deepEqual(scales,[1,0.25,0.5,1]);
});

test('snapshot replay rechecks plugin context, login, version and permissions after the probe', async t => {
  const {gateway:g,input,adapter,snapshot,revoke} = await fixture(t);
  const request = {...input,reuse:'snapshot' as const};
  const capture = async () => assert.equal(data(await g.preview!(request)).source,'live');
  await capture();
  snapshot.session = Symbol();
  await capture();
  snapshot.snapshotId = 'b'.repeat(64);
  await capture();
  const render = adapter.preview!;
  adapter.preview = async () => reply(null);
  await assert.rejects(g.preview!(request),{code:'PREVIEW_FAILED'});
  adapter.preview = render;
  await capture();
  for (const [change,code] of [
    [() => {snapshot.session=Symbol();}, 'AUTH_REQUIRED'],
    [() => {snapshot.snapshotId='c'.repeat(64);}, 'SNAPSHOT_CHANGED'],
    [revoke, 'EDIT_DENIED'],
  ] as const) {
    adapter.preview = async (...args) => { assert.deepEqual(args[1],[]); change(); return render(...args); };
    await assert.rejects(g.preview!(request),{code});
    adapter.preview = render;
    if (code !== 'EDIT_DENIED') await capture();
  }
});
