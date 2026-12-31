import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { BackendReader } from '../src/backend-reader.js';
import { Gateway } from '../src/gateway.js';
import { Diagnostics } from '../src/diagnostics.js';
import { HeadlessAdapter } from '../src/headless-adapter.js';
import { createHttpApp } from '../src/http.js';
import { body, data, loadFixture } from './support.js';

const count = 40;
const {config,targets} = await loadFixture({localOnly:true});
const url = targets.files[0].url, token = randomUUID();
const events: Record<string,unknown>[] = [];
const diagnostics = new Diagnostics(event=>{
  if (event.operation==='preview_boards' && event.event==='request') events.push(event);
});
const gateway = new Gateway(() => new HeadlessAdapter(config,diagnostics), targets.base, 600_000, diagnostics, 1, new BackendReader(config,diagnostics));
const server = createHttpApp(gateway, token).listen(0,'127.0.0.1');
const client = new Client({name:'preview',version:'1'});
const call = async (name: string, args: Record<string, unknown>) =>
  CallToolResultSchema.parse(await client.callTool({name, arguments:args}));
let ids: string[] = [], documentHandle = '';
try {
  await once(server,'listening');
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/mcp'),
    {requestInit:{headers:{Authorization:'Bearer ' + token}}}));
  const tool = (await client.listTools()).tools.find(t => t.name === 'preview_boards');
  assert.equal((tool?.inputSchema.properties?.boardIds as {minItems?:number})?.minItems,1);
  documentHandle = data(await call('open_document',{url})).documentHandle;
  const old = data(await call('read_document',{url})).snapshotId;
  ids = data(await call('execute_code', {documentHandle, save:'deferred', code:`
    return Array.from({length:${count}},(_,i)=>{
      const b=penpot.createBoard(); b.resize(390,844); b.x=i%8*440; b.y=Math.floor(i/8)*900;
      b.fills=i%5===0 ? [] : [{fillColor:i%2?'#663399':'#00AAAA',fillOpacity:1}];
      const r=penpot.createRectangle(); r.resize(100,40);r.x=b.x+10+i;r.y=b.y+50;b.appendChild(r);
      const t=penpot.createText("Preview 預覽 "+i);t.x=b.x+12;t.y=b.y+100;b.appendChild(t);
      return b.id;
    });`})).result;
  assert.equal(ids.length,count);
  const preview = (boardIds:string[], expectedSnapshotId?:string, options:{scale?:1|0.5|0.25; reuse?:'snapshot'} = {}) =>
    call('preview_boards',{documentHandle,boardIds,expectedSnapshotId,...options});
  assert.equal(body(await preview(ids,old)).code,'SNAPSHOT_CHANGED');
  const version = data(await call('read_document',{url})).snapshotId;
  const start = performance.now();
  const batch = await preview(ids,version);
  const batchMs = Math.round(performance.now()-start);
  const live = events.at(-1)!;
  assert(Number(live.renderMs) > 0 && live.previewSource==='live' && live.returnedBoards===count);
  assert.equal(live.pngBytes,batch.content.reduce((sum,b)=>sum+(b.type==='image' ? Buffer.byteLength(b.data,'base64') : 0),0));
  const phases = ['activationMs','renderMs','upstreamMs','saveMs','cleanupMs','backendMs','workerWaitMs','queueMs'];
  assert(phases.reduce((sum,key)=>sum+Number(live[key]),0) <= Number(live.totalMs)+1);
  const {boards,snapshotId} = data(batch);
  assert.equal(snapshotId,version);
  assert.equal(batch.content.length,count+1);
  const seq = performance.now();
  for (const [n,shapeId] of ids.entries()) {
    const single = await call('export_shape',{documentHandle,shapeId,format:'png'});
    assert.deepEqual(boards[n],{id:shapeId,width:390,height:844,image:n+1});
    const image = single.content.find(i => i.type==='image');
    assert(image?.type === 'image');
    assert.deepEqual(batch.content[n+1],image);
  }
  console.log('PASS', count, 'PNGs identical to official exports', {batchMs, sequentialMs: Math.round(performance.now()-seq), concurrency:config.previewConcurrency});
  if (process.argv.includes('--benchmark')) {
    // The same live editor, verified snapshot and official reference for each run.
    const initial = config.previewConcurrency;
    const settings = [...new Set([1,2,4,initial])];
    try {
      for (let round=0; round<settings.length; round++) {
        for (const concurrency of [...settings.slice(round), ...settings.slice(0,round)]) {
          config.previewConcurrency = concurrency;
          const start = performance.now();
          const sample = await preview(ids,version);
          const ms = Math.round(performance.now()-start);
          assert.deepEqual(sample.content,batch.content);
          console.log({round:round+1,concurrency,ms});
        }
      }
    } finally { config.previewConcurrency = initial; }
  }
  const mixed = await preview([ids[1],randomUUID(),ids[0]]);
  assert.equal(data(mixed).boards[1].error,'BOARD_NOT_FOUND');
  assert.deepEqual(mixed.content.slice(1), [batch.content[2],batch.content[1]]);
  console.log('PASS stale versions rejected, missing boards isolated, image order preserved');
  const one = await preview([ids[0]],version,{scale:1});
  assert.deepEqual(data(one).boards,[boards[0]]);
  assert.deepEqual(one.content.slice(1),[batch.content[1]]);
  for (const scale of [0.25,0.5] as const) {
    const start = performance.now();
    const scaled = await preview(ids,version,{scale});
    const ms = Math.round(performance.now()-start);
    const metadata = data(scaled);
    assert.equal(metadata.scale,scale);
    assert.equal(scaled.content.length,count+1);
    const refs = data(await call('execute_code',{documentHandle,code:`
      const images=[];
      for(const id of ${JSON.stringify(ids)}){
        const bytes=await penpot.currentPage.getShapeById(id).export({type:"png",scale:${scale}});
        images.push(bytes.toBase64());
      }
      return images;`})).result;
    for (const [i, id] of ids.entries()) {
      const item = metadata.boards[i];
      assert.deepEqual(item,{id,image:i+1,width:Math.ceil(390*scale),height:Math.ceil(844*scale)});
      assert.deepEqual(scaled.content[i+1],{type:'image',mimeType:'image/png',data:refs[i]});
    }
    console.log('PASS',count,'scaled PNGs identical to native shape exports',{scale,ms});
    const options = {scale,reuse:'snapshot'} as const;
    const single = await preview([ids[0]],version,options);
    assert.equal(data(single).source,'live');
    assert.deepEqual(single.content.slice(1),[scaled.content[1]]);
    const cached = await preview([ids[0]],version,options);
    assert.equal(data(cached).source,'snapshot');
    assert.deepEqual(cached.content.slice(1),[scaled.content[1]]);
  }
  console.log('PASS single board MCP previews match native PNGs at every supported scale');
  const reuse = {reuse:'snapshot'} as const;
  const capture = await preview(ids,version,reuse);
  assert.equal(data(capture).source,'live');
  const replayStart = performance.now();
  const replay = await preview(ids,version,reuse);
  const replayMs = Math.round(performance.now()-replayStart);
  assert.equal(data(replay).source,'snapshot');
  const hit = events.at(-1)!;
  assert.equal(hit.previewSource,'snapshot');
  assert.equal(hit.renderMs,0);
  assert.equal(hit.pngBytes,live.pngBytes);
  assert.equal(data(replay).capturedAt,data(capture).capturedAt);
  assert.deepEqual(replay.content.slice(1),batch.content.slice(1));
  console.log('PASS verified replay of the same saved batch',{replayMs});
  const last = ids[count-1];
  data(await call('execute_code',{documentHandle,code:
    'penpot.currentPage.getShapeById('+JSON.stringify(last)+').fills=[{fillColor:"#EE7044",fillOpacity:1}];return true;'}));
  const edited = await preview([last,ids[0]],undefined,reuse);
  assert.equal(data(edited).source,'live');
  const updated = await call('export_shape',{documentHandle,shapeId:last,format:'png'});
  assert.notDeepEqual(edited.content[1],batch.content[count]);
  assert.deepEqual(edited.content[1],updated.content.find(i=>i.type==='image'));
  assert.deepEqual(edited.content[2],batch.content[1]);
  console.log('PASS immediate preview after editing matches the new official PNG');
} finally {
  try {
    if (ids.length) data(await call('execute_code',{documentHandle,code:
      'for(const id of '+JSON.stringify(ids)+') penpot.currentPage.getShapeById(id)?.remove();return true;'}));
  } finally { await client.close(); server.close(); await gateway.shutdown(); }
}
