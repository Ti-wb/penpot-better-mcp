import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { DesignAdapter } from '../src/adapter.js';
import { Gateway } from '../src/gateway.js';
import { createHttpApp } from '../src/http.js';
import { clientContext } from '../src/access.js';
import { GatewayError } from '../src/errors.js';
import { rootId, type Snapshot } from '../src/changes.js';
import { previewCode, previewSchema } from '../src/preview.js';
import { body, data } from './support.js';

const site = 'https://test.example', fileId = randomUUID(), pageId = randomUUID();
const url = site + '/#/workspace?team-id=' + randomUUID() + '&file-id=' + fileId + '&page-id=' + pageId;
const ids = [randomUUID(),randomUUID()];
const png = 'iVBORw0KGgoAAAANSUhEUgAAAEAAAAAkCAYAAAA5DDySAAAABHNCSVQICAgIfAhkiAAAAGVJREFUaIHt0EERwCAAwDDAGQ4wjqYhI481Cnqd9+xv/NjSAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA3QAVoDdID2AKFiAqXzylbmAAAAAElFTkSuQmCC';
const ok = async () => ({content:[]});
const reply = (result:unknown) => ({content:[{type:'text' as const,text:JSON.stringify({result})}]});
async function fixture(t:test.TestContext) {
  const log:string[] = [];
  const snapshot:Snapshot = {fileId,pageId,snapshotId:'a'.repeat(64),revn:1,vern:0,version:67,
    objects:Object.fromEntries(ids.map(id => [id,{id,type:'frame',width:64,height:36}]))};
  const adapter:DesignAdapter = {
    hasResources:false, open:ok, openPage:ok, execute:async () => assert.fail('no user scripts'),
    flush:ok, flushPending:async () => { log.push('flush'); }, documentation:ok,
    exportShape:async () => assert.fail('no fallback'), release() {}, close:async () => {},
    preview:async (_, boards) => { log.push('preview'); return reply(boards.map(id => ({id,data:png}))); },
  };
  let allowed = true;
  const gateway = new Gateway(() => adapter, site, 600000, undefined, 1, {
    clear() {}, read:ok, changes:{writeMode:'auto', submit:async () => assert.fail('no writes'), snapshot:async () => {
      log.push('read');
      if (!allowed) throw new GatewayError('EDIT_DENIED','Revoked');
      return structuredClone(snapshot);
    }},
  });
  t.after(() => gateway.shutdown());
  const documentHandle = (await gateway.open(url)).documentHandle!;
  const input = {documentHandle,boardIds:ids};
  return {adapter, gateway, input, snapshot, log, revoke:() => {allowed=false;}};
}

test('preview validates IDs and pixel budgets before dispatch and respects credential isolation',async t => {
  const {gateway:g,input,snapshot,log} = await fixture(t);
  for (const boardIds of [ids.slice(1),[ids[0],ids[0].toUpperCase()],Array.from({length:11},()=>randomUUID())])
    await assert.rejects(g.preview!({...input,boardIds}), {code:'INVALID_PREVIEW'});
  assert(!previewSchema.safeParse({...input,scale:3}).success);
  await assert.rejects(clientContext.run('other',()=>g.preview!(input)), {code:'UNKNOWN_DOCUMENT'});
  assert.equal(log.length,0);
  await assert.rejects(g.preview!({...input,expectedSnapshotId:'b'.repeat(64)}), {code:'SNAPSHOT_CHANGED'});
  for (const shape of Object.values(snapshot.objects)) Object.assign(shape,{width:3000,height:3000});
  await assert.rejects(g.preview!(input), {code:'PREVIEW_TOO_LARGE'});
  snapshot.objects[rootId] = {id:rootId,type:'frame'};
  snapshot.objects[ids[0]].height = 17000;
  snapshot.objects[ids[1]].type = 'rect';
  const invalid = await g.preview!({...input,boardIds:[...ids,rootId,randomUUID()]});
  assert.equal(invalid.isError,true);
  assert.deepEqual(body(invalid).boards.map((b:{error:string})=>b.error),['BOARD_TOO_LARGE','NOT_BOARD','NOT_BOARD','BOARD_NOT_FOUND']);
  assert(!log.includes('preview'));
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

test('fixed plugin script bounds actual bytes, isolates failures and waits once',async () => {
  const run = new Function('penpot','penpotUtils','return (async()=>{'+previewCode(ids,pageId)+'})()');
  let waits = 0;
  const utils = {
    findShapeById:(id:string) => ({id,type:'board',width:64,height:36,export:async()=>{throw Error('unavailable');}}),
    exportImage:async () => { waits++; const bytes = new Uint8Array(8*1024*1024+1); bytes[0]=137; return bytes; },
  };
  const items = await run({currentPage:{id:pageId}},utils);
  assert.deepEqual(items,[{id:ids[0],error:'RESPONSE_TOO_LARGE'},{id:ids[1],error:'EXPORT_FAILED'}]);
  assert.equal(waits,1);
});

test('revoking gateway edit access during rendering withholds all images',async t => {
  const {gateway,input,adapter} = await fixture(t);
  let edit = true;
  const render = adapter.preview!;
  adapter.preview = async (...args) => {edit=false;return render(...args);};
  const server = createHttpApp(gateway, async () => ({name:'local', role:edit?'edit':'read'})).listen(0,'127.0.0.1');
  t.after(()=>{server.close();server.closeAllConnections();});
  await once(server,'listening');
  const result = await fetch('http://127.0.0.1:'+(server.address() as AddressInfo).port+'/mcp',{
    method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
    body:JSON.stringify({id:1,jsonrpc:'2.0',method:'tools/call',params:{name:'preview_boards',arguments:input}}),
  });
  const response = await result.json();
  assert.equal(body(response.result).code,'EDIT_DENIED');
  assert.equal(response.result.content.length,1);
  assert(!JSON.stringify(response).includes(png));
});
