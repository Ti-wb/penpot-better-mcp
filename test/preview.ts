import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { BackendReader } from '../src/backend-reader.js';
import { Gateway } from '../src/gateway.js';
import { HeadlessAdapter } from '../src/headless-adapter.js';
import { createHttpApp } from '../src/http.js';
import { body, data, loadFixture } from './support.js';

const {config,targets} = await loadFixture({localOnly:true});
const url = targets.files[0].url, token = randomUUID();
const gateway = new Gateway(() => new HeadlessAdapter(config), targets.base, 600_000, undefined, 1, new BackendReader(config));
const server = createHttpApp(gateway, token).listen(0,'127.0.0.1');
const client = new Client({name:'preview',version:'1'});
const call = async (name: string, args: Record<string, unknown>) =>
  CallToolResultSchema.parse(await client.callTool({name, arguments:args}));
let ids: string[] = [], documentHandle = '';
try {
  await once(server,'listening');
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/mcp'),
    {requestInit:{headers:{Authorization:'Bearer ' + token}}}));
  assert((await client.listTools()).tools.some(t => t.name === 'preview_boards'));
  documentHandle = data(await call('open_document',{url})).documentHandle;
  const old = data(await call('read_document',{url})).snapshotId;
  ids = data(await call('execute_code', {documentHandle, save:'deferred', code:`
    return Array.from({length:10},(_,i)=>{
      const b=penpot.createBoard(); b.resize(390,844); b.x=i*440;
      b.fills=[{fillColor:i%2?'#663399':'#00AAAA',fillOpacity:1}];
      const r=penpot.createRectangle(); r.resize(100,40);r.x=b.x+10+i;r.y=50;b.appendChild(r);
      return b.id;
    });`})).result;
  assert.equal(ids.length,10);
  const preview = (boardIds:string[], expectedSnapshotId?:string) => call('preview_boards',{documentHandle,boardIds,expectedSnapshotId});
  assert.equal(body(await preview(ids,old)).code,'SNAPSHOT_CHANGED');
  const version = data(await call('read_document',{url})).snapshotId;
  const start = performance.now();
  const batch = await preview(ids,version);
  const batchMs = Math.round(performance.now()-start);
  const {boards,snapshotId} = data(batch);
  assert.equal(snapshotId,version);
  assert.equal(batch.content.length,11);
  const seq = performance.now();
  for (const [n,shapeId] of ids.entries()) {
    const single = await call('export_shape',{documentHandle,shapeId,format:'png'});
    assert.deepEqual(boards[n],{id:shapeId,width:390,height:844,image:n+1});
    const image = single.content.find(i => i.type==='image');
    assert(image?.type === 'image');
    assert.deepEqual(batch.content[n+1],image);
  }
  console.log('PASS 10 PNGs identical to official exports', {batchMs, sequentialMs: Math.round(performance.now()-seq)});
  const mixed = await preview([ids[1],randomUUID(),ids[0]]);
  assert.equal(data(mixed).boards[1].error,'BOARD_NOT_FOUND');
  assert.deepEqual(mixed.content.slice(1), [batch.content[2],batch.content[1]]);
  console.log('PASS stale versions rejected, missing boards isolated, image order preserved');
} finally {
  try {
    if (ids.length) data(await call('execute_code',{documentHandle,code:
      'for(const id of '+JSON.stringify(ids)+') penpotUtils.findShapeById(id)?.remove();return true;'}));
  } finally { await client.close(); server.close(); await gateway.shutdown(); }
}
