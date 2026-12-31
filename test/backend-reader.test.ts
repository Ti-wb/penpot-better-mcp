import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createHttpApp } from '../src/http.js';
import { retryRead, TemporaryReadFailure } from '../src/read-retry.js';
import { BackendReader } from '../src/backend-reader.js';
import { parseDocument } from '../src/document.js';
import { Gateway } from '../src/gateway.js';
import { clientContext } from '../src/access.js';
import type { DesignAdapter } from '../src/adapter.js';
import { Diagnostics } from '../src/diagnostics.js';
import { GatewayError } from '../src/errors.js';
import { data } from './support.js';

const base = 'https://penpot.example.com';
const id = (i: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12,'0')}`;
const url = (i = 1) => `${base}/#/workspace?team-id=${id(0)}&file-id=${id(i)}`;
const pageId = id(2), rootId = '00000000-0000-0000-0000-000000000000';
const target = parseDocument(url(), base);
const cookie = {name:'auth-token', value:'synthetic-session', domain:'penpot.example.com', path:'/', secure:true, expires:-1};
const makeFile = (count = 3, fileId = id(1)) => ({id:fileId,name:'Fixture',revn:1,vern:0,data:{pages:[pageId],pagesIndex:{[pageId]:{id:pageId,name:'Page',objects:Object.fromEntries([
  [rootId, {id:rootId,type:'frame'}], ...Array.from({length:count},(_,i)=>[id(10+i),{id:id(10+i),name:`Shape ${i}`,type:'rect',x:i,content:{text:'hello'}}]),
])}}}});
const response = (file = makeFile(), etag = '"v1"') => new Response(JSON.stringify(file), {headers:{'content-type':'application/json',...(etag?{etag}:{})}});
const code = (expected: string) => (error: unknown) => error instanceof GatewayError && error.code === expected;
async function fixture(fetcher: typeof fetch, baseUrl = base) {
  const dir = await mkdtemp(join(tmpdir(),'penpot-reader-test-')), storageState = join(dir,'session.json');
  const session = (cookies: unknown[]) => writeFile(storageState,JSON.stringify({cookies}),{mode:0o600});
  await session([cookie]);
  const records: Record<string,unknown>[] = [], diagnostics = new Diagnostics(r=>records.push(r));
  const reader = new BackendReader({baseUrl,storageState,timeoutMs:1000},diagnostics,fetcher);
  return {reader,session,storageState,diagnostics,records,close:async()=>{reader.clear();await rm(dir,{recursive:true,force:true});}};
}

test('HTTP-only reads scope cookies, disable redirects, revalidate cached files and never serve denied/stale data',async()=>{
  let calls=0;
  const f=await fixture(async (input, init)=>{
    assert.equal(String(input),base+'/api/rpc/command/get-file');assert.equal(init?.redirect,'error');
    const h=new Headers(init?.headers);assert.equal(h.get('cookie'),'auth-token=synthetic-session');
    assert.deepEqual(JSON.parse(String(init?.body)),{id:id(1)});
    calls++;
    if(calls===1){assert(!h.has('if-none-match'));return response();}
    if(calls===2){assert.equal(h.get('if-none-match'),'"v1"');return new Response(null,{status:304});}
    if(calls===3)return new Response('private upstream failure',{status:403});
    assert(!h.has('if-none-match'));return response();
  });
  try {
    await f.session([cookie,{...cookie,domain:'evil.example',name:'wrong'}, {...cookie,path:'/api/rpc/command/get-files',name:'wrongpath'}, {...cookie,expires:1,name:'expired'}, {...cookie,partitionKey:'https://elsewhere.example',name:'partitioned'}, {...cookie,value:'bad; injection',name:'malformed'}]);
    const first=data(await f.reader.read(target));assert.equal(first.pages[0].shapeCount,3);
    assert.deepEqual(data(await f.reader.read(target)),first);
    await assert.rejects(f.reader.read(target),code('DOCUMENT_UNAVAILABLE'));
    await f.reader.read(target);assert.equal(calls,4);
    await f.session([{...cookie,expires:1}]);await assert.rejects(f.reader.read(target),code('AUTH_REQUIRED'));assert.equal(calls,4);
    if(process.platform!=='win32'){await chmod(f.storageState,0o644);await assert.rejects(f.reader.read(target),code('INSECURE_SESSION'));assert.equal(calls,4);}
  }finally{await f.close();}
});

test('temporary reads revalidate ETags, recover from interrupted streams and evict after exhaustion', async t => {
  const tags: (string | null)[] = [];
  const f = await fixture(async (_, init) => {
    tags.push(new Headers(init?.headers).get('if-none-match'));
    switch (tags.length) {
      case 1: case 8: return response();
      case 2: return new Response('private', { status: 502 });
      case 3: return new Response(new ReadableStream({
        start(c) { c.error(new TypeError('private', { cause: { code: 'UND_ERR_SOCKET' } })); },
      }), { headers: { 'content-type': 'application/json' } });
      case 4: return new Response(null, { status: 304 });
      default: return new Response('private', { status: 504 });
    }
  });
  t.after(f.close);
  const first = data(await f.reader.read(target));
  const next = await f.diagnostics.run('read_document', performance.now(), 0, () => f.reader.read(target));
  assert.deepEqual(data(next), first);
  assert.equal(f.records[0].backendCalls, 3);
  assert.equal(f.records[0].cacheRevalidations, 1);
  await assert.rejects(f.reader.read(target), code('BACKEND_UNAVAILABLE'));
  await f.reader.read(target);
  assert.deepEqual(tags, [null, ...Array(6).fill('"v1"'), null]);
});

test('read retry observes time limits, server backoff and credential changes, excluding TLS and denials', async t => {
  let calls = 0, status = 0;
  const f = await fixture(async () => {
    calls++;
    if (!status) throw new TypeError('failed', { cause: { code: 'CERT_HAS_EXPIRED' } });
    if (status === 502) await f.session([{ ...cookie, value: 'changed' }]);
    return new Response(null, { status, headers: status === 503 ? { 'Retry-After': '60' } : {} });
  });
  t.after(f.close);
  for (status of [0, 401, 403, 429, 500, 503]) {
    const before = calls;
    await assert.rejects(f.reader.list(), GatewayError);
    assert.equal(calls, before + 1);
  }
  status = 502;
  await assert.rejects(f.reader.list(), code('AUTH_REQUIRED'));
  assert.equal(calls, 7);
  const remaining: number[] = [];
  await assert.rejects(retryRead(500, async (_, ms) => {
    remaining.push(ms);
    throw new TemporaryReadFailure();
  }), code('BACKEND_UNAVAILABLE'));
  assert.equal(remaining.length, 2);
  assert(remaining[1] < remaining[0]);
});

test('closing a pending HTTP MCP read cancels backoff and frees the slot', async t => {
  let calls = 0, entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const f = await fixture(async () => {
    calls++;
    entered();
    return new Response(null, { status: 503 });
  });
  const gateway = new Gateway(() => assert.fail('unexpected editor'), base, 60000, f.diagnostics, 1, f.reader);
  const token = 'a'.repeat(32);
  const server = createHttpApp(gateway, token).listen(0, '127.0.0.1');
  t.after(async () => { server.close(); server.closeAllConnections(); await gateway.shutdown(); await f.close(); });
  await once(server, 'listening');
  const controller = new AbortController();
  const pending = fetch('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/mcp', {
    method: 'POST', signal: controller.signal,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_documents', arguments: {} } }),
  });
  await Promise.race([started, pending.then(r => assert.fail('MCP returned ' + r.status))]);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await gateway.shutdown();
  assert.equal(calls, 1);
  assert.equal(f.records[0].errorCode, 'CANCELLED');
});

test('dashboard discovery uses fresh scoped reads and returns only active names, IDs and same-site file links', async () => {
  const teamId = id(0), projectId = id(3);
  const calls: string[] = [];
  const f = await fixture(async (input, init) => {
    const command = new URL(String(input)).pathname.split('/').at(-1)!;
    calls.push(command);
    assert.equal(init?.redirect, 'error');
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('cookie'), 'auth-token=synthetic-session');
    assert(!headers.has('if-none-match'));
    const params = JSON.parse(String(init?.body));
    const item = {id:teamId, name:'Fixture', permissions:{owner:true}, url:'https://evil.example'};
    if (command === 'get-teams') {
      assert.deepEqual(params, {});
      return Response.json([item]);
    }
    if (command === 'get-projects') {
      assert.deepEqual(params, {teamId});
      return Response.json([{...item, teamId, id:projectId}, {...item, teamId, deletedAt:'yesterday'}]);
    }
    assert.deepEqual(params, {projectId});
    if (calls.length === 6) return new Response('sensitive', {status:403});
    return Response.json([2,1].map(i=>({...item, teamId, projectId, id:id(i)})));
  });
  const gateway = new Gateway(() => assert.fail('must not allocate a worker'),base,600000,f.diagnostics,1,f.reader);
  try {
    const list = gateway.list!;
    await assert.rejects(list({projectId}),code('INVALID_LIST'));
    await assert.rejects(list({limit:201}),code('INVALID_LIST'));
    assert.deepEqual(data(await list()).items, [{id:teamId, name:'Fixture'}]);
    assert.deepEqual(data(await list({teamId})).items, [{id:projectId, name:'Fixture'}]);
    const first = data(await list({teamId,projectId,limit:1}));
    assert.equal(first.total,2);
    assert.equal(first.nextOffset,1);
    assert.deepEqual(first.items,[{id:id(1),name:'Fixture',url:url()}]);
    const second = data(await list({teamId,projectId,offset:first.nextOffset}));
    assert.equal(second.nextOffset,null);
    assert.equal(second.items[0].url,url(2));
    await assert.rejects(list({teamId:id(7),projectId}), code('BACKEND_INCOMPATIBLE'));
    await assert.rejects(list({teamId,projectId}),code('DOCUMENT_UNAVAILABLE'));
    assert.deepEqual(calls,['get-teams','get-projects',...Array(4).fill('get-project-files')]);
    assert(!JSON.stringify(f.records).includes('Fixture'));
  } finally { await gateway.shutdown(); await f.close(); }
});

test('team search filters unavailable projects before paging and builds only the selected paths and links', async t => {
  const teamId = id(0), projectId = id(3);
  const f = await fixture(async (input, init) => {
    const command = new URL(String(input)).pathname.split('/').at(-1);
    if (command === 'get-teams') return Response.json([{ id: teamId, name: 'Design' }]);
    if (command === 'get-projects') return Response.json([
      { id: projectId, teamId, name: 'UI' },
      { id: id(4), teamId, name: 'Old', deletedAt: 'yesterday' },
      { id: id(5), teamId: id(8), name: 'Other' },
    ]);
    assert.equal(command, 'search-files');
    assert.deepEqual(JSON.parse(String(init?.body)), { teamId, searchTerm: 'Library' });
    return Response.json([3, 4, 5, 3, 3].map((project, i) => ({
      id: id(5 - i), name: 'Library', projectId: id(project), deletedAt: i === 3, url: 'https://evil.example',
    })));
  });
  t.after(f.close);
  const options = { searchFiles: true, teamId, query: 'Library', limit: 1 };
  const first = data(await f.reader.list(options));
  assert.equal(first.total, 2);
  assert.equal(first.nextOffset, 1);
  assert.deepEqual(first.items, [{ id: id(1), name: 'Library', projectId, path: ['Design', 'UI', 'Library'], url: url() }]);
  const second = data(await f.reader.list({ ...options, offset: first.nextOffset }));
  assert.equal(second.nextOffset, null);
  assert.equal(second.items[0].url, url(5));
  await assert.rejects(f.reader.list({ ...options, teamId: id(8) }), code('DOCUMENT_UNAVAILABLE'));
});

test('credential rotation, missing ETags, errors and the four-file LRU invalidate cached authorization',async()=>{
  const seen:{id:string;conditional:boolean}[]=[];let etag=true,fail=false;
  const f=await fixture(async(_input,init)=>{
    if(fail)throw new Error('private network failure');
    const fileId=JSON.parse(String(init?.body)).id;
    seen.push({id:fileId,conditional:new Headers(init?.headers).has('if-none-match')});
    return response(makeFile(3,fileId),etag?'"v1"':'');
  });
  try {
    await f.reader.read(target);await f.reader.read(target);assert(seen.at(-1)!.conditional);
    await f.session([{...cookie,value:'replacement-session'}]);await f.reader.read(target);assert(!seen.at(-1)!.conditional);
    etag=false;await f.reader.read(target);await f.reader.read(target);assert(!seen.at(-1)!.conditional);
    etag=true;for(let n=1;n<=5;n++)await f.reader.read(parseDocument(url(n),base));
    await f.reader.read(target);assert(!seen.at(-1)!.conditional);
    fail=true;await assert.rejects(f.reader.read(target),code('BACKEND_UNAVAILABLE'));fail=false;
    await f.reader.read(target);assert(!seen.at(-1)!.conditional);
  }finally{await f.close();}
});

test('a save during a full or conditional download prevents the late response from refilling the cache', async t => {
  const tags: (string | null)[] = [];
  const f = await fixture(async (_input, init) => {
    const tag = new Headers(init?.headers).get('if-none-match');
    tags.push(tag);
    if (tags.length === 1 || tags.length === 3) f.reader.invalidate(target.fileId);
    return tag ? new Response(null, { status: 304 }) : response();
  });
  t.after(f.close);
  for (let i = 0; i < 4; i++) await f.reader.read(target);
  assert.deepEqual(tags, [null, null, '"v1"', null]);
});

test('304 reuses a read index while each projection, refresh and invalidation stays independent', async t => {
  let count = 3;
  const f = await fixture(async (_input, init) => {
    const tag = '"' + count + '"';
    if (new Headers(init?.headers).get('if-none-match') === tag) return new Response(null, { status: 304 });
    return response(makeFile(count, JSON.parse(String(init?.body)).id), tag);
  });
  t.after(f.close);
  const cache = f.reader['cache'];
  const first = data(await f.reader.read(target, { view: 'shapes', fields: ['name'], limit: 1 }));
  const index = cache.get(id(1))!.index;
  assert(index);
  const second = data(await f.reader.read(target, {
    view: 'shapes', fields: ['x'], offset: 1, snapshotId: first.snapshotId,
  }));
  assert.equal(cache.get(id(1))!.index, index);
  assert.deepEqual(second.shapes, [{ id: id(11), x: 1 }, { id: id(12), x: 2 }]);
  const subset = data(await f.reader.read(target, { view: 'shapes', shapeIds: [id(12), id(12), id(99)] }));
  assert.equal(subset.total, 1);
  assert.deepEqual(subset.missingShapeIds, [id(99)]);
  await f.reader.read(parseDocument(url(5), base));
  assert.equal(cache.get(id(1))!.index, index);
  assert.deepEqual(data(await f.reader.read(target, { view: 'shapes', fields: ['name'], limit: 1 })), first);
  count++;
  await assert.rejects(f.reader.read(target, { snapshotId: first.snapshotId }), code('SNAPSHOT_CHANGED'));
  assert.equal(data(await f.reader.read(target)).pages[0].shapeCount, count);
  f.reader.invalidate(target.fileId);
  assert(!cache.has(target.fileId));
});

test('a rotating workload keeps smaller indices within 16 MiB independently of the serialized LRU', async t => {
  const f = await fixture(async (_input, init) => {
    if (new Headers(init?.headers).has('if-none-match')) return new Response(null, { status: 304 });
    const fileId = JSON.parse(String(init?.body)).id;
    const padding = 'x'.repeat((fileId === id(2) ? 7 : 5) * 1024 * 1024);
    return Response.json({ ...makeFile(1, fileId), padding }, { headers: { etag: '"v1"' } });
  });
  t.after(f.close);
  const cache = f.reader['cache'];
  const read = (i: number) => f.reader.read(parseDocument(url(i), base));
  await read(1);
  await read(2);
  await read(3);
  assert(cache.get(id(1))!.index && cache.get(id(3))!.index);
  assert.equal(cache.get(id(2))!.index, undefined);
  assert.equal(data(await read(2)).pages[0].shapeCount, 1);
  assert.equal(cache.get(id(2))!.index, undefined);
  assert(cache.get(id(1))!.index && cache.get(id(3))!.index);
  f.reader.invalidate(id(1));
  await f.reader.read(parseDocument(url(2), base), { view: 'shapes' });
  assert(cache.get(id(2))!.index);
  assert(cache.get(id(3))!.index);

  // Four equal files fit the raw cache, but only three indices fit.
  f.reader.clear();
  for (const i of [1, 3, 4, 5, 1, 3, 4, 5]) {
    await f.reader.read(parseDocument(url(i), base), { view: 'shapes' });
    assert.equal(!!cache.get(id(i))!.index, i !== 5);
  }
});

test('large shape reads paginate deterministically, project fields and detect changed snapshots',async()=>{
  let file=makeFile(3000);
  const f=await fixture(async()=>response(file));
  try {
    const first=data(await f.reader.read(target,{view:'shapes',limit:1000,fields:['name','content']}));
    assert.equal(first.total,3000);assert.equal(first.nextOffset,1000);assert.equal(first.shapes.length,1000);
    assert.deepEqual(Object.keys(first.shapes[0]),['id','name','content']);assert.equal(first.shapes[0].content.text,'hello');
    const second=data(await f.reader.read(target,{view:'shapes',offset:1000,limit:1000,snapshotId:first.snapshotId}));
    assert.equal(new Set([...first.shapes,...second.shapes].map(s=>s.id)).size,2000);
    const last=data(await f.reader.read(target,{view:'shapes',offset:2000,limit:1000,snapshotId:first.snapshotId}));assert.equal(last.nextOffset,null);
    const selected=data(await f.reader.read(target,{view:'shapes',shapeIds:[id(10),id(9000)]}));assert.equal(selected.total,1);assert.deepEqual(selected.missingShapeIds,[id(9000)]);
    await assert.rejects(f.reader.read(target,{pageId:id(99)}),code('INVALID_PAGE'));
    await assert.rejects(f.reader.read(target,{limit:1001}),code('INVALID_READ'));
    file={...file,revn:2};await assert.rejects(f.reader.read(target,{snapshotId:first.snapshotId}),code('SNAPSHOT_CHANGED'));
  }finally{await f.close();}
});

test('incompatible responses, backend limits, auth, timeouts and response/output sizes fail explicitly',async()=>{
  let reply:()=>Promise<Response>=async()=>response();
  const f=await fixture(()=>reply());
  try {
    for(const [status,expected] of [[401,'AUTH_REQUIRED'],[404,'DOCUMENT_UNAVAILABLE'],[429,'BACKEND_BUSY'],[500,'BACKEND_READ_FAILED'],[304,'BACKEND_READ_FAILED']] as const){
      reply=async()=>new Response(null,{status});await assert.rejects(f.reader.read(target),code(expected));
    }
    reply=async()=>new Response('<html>login</html>',{headers:{'content-type':'text/html'}});await assert.rejects(f.reader.read(target),code('BACKEND_INCOMPATIBLE'));
    reply=async()=>response({...makeFile(),data:{pages:[pageId],pagesIndex:{}}});await assert.rejects(f.reader.read(target),code('BACKEND_INCOMPATIBLE'));
    reply=async()=>new Response('{}',{headers:{'content-type':'application/json','content-length':String(33*1024*1024)}});await assert.rejects(f.reader.read(target),code('READ_TOO_LARGE'));
    let canceled=false;
    reply=async()=>new Response(new ReadableStream({pull(c){c.enqueue(new Uint8Array(1024*1024));},cancel(){canceled=true;}}),{headers:{'content-type':'application/json'}});
    await assert.rejects(f.reader.read(target),code('READ_TOO_LARGE'));assert(canceled);
    reply=async()=>{throw new DOMException('private endpoint','TimeoutError');};await assert.rejects(f.reader.read(target),code('READ_TIMEOUT'));
  }finally{await f.close();}
});

test('oversized files revalidate small summaries without retaining shapes or skipping page checks', async t => {
  const file = makeFile();
  file.data.pagesIndex[pageId].objects[id(10)].content.text = 'x'.repeat(16 * 1024 * 1024);
  const f = await fixture(async (_input, init) => {
    const tag = '"' + file.revn + '"';
    return new Headers(init?.headers).get('if-none-match') === tag
      ? new Response(null, { status: 304 }) : response(file, tag);
  });
  t.after(f.close);
  const cached = () => f.reader['cache'].get(target.fileId)!;
  const first = data(await f.reader.read(target));
  assert.equal(cached().index, undefined);
  const summary = cached().summary;
  assert(summary && !('byPage' in summary));
  assert.deepEqual(data(await f.reader.read(target, { pageId, snapshotId: first.snapshotId })), first);
  assert.equal(cached().summary, summary);
  await assert.rejects(f.reader.read(target, { pageId: id(99) }), code('INVALID_PAGE'));
  await assert.rejects(f.reader.read(target, { view: 'shapes', fields: ['content'] }), code('READ_OUTPUT_TOO_LARGE'));
  assert.equal(data(await f.reader.read(target, { view: 'shapes', fields: ['name'] })).shapes.length, 3);
  file.revn++;
  file.name = '字'.repeat(24000);
  await assert.rejects(f.reader.read(target, { snapshotId: first.snapshotId }), code('SNAPSHOT_CHANGED'));
  assert.equal(cached().summary, undefined);
  assert.equal(data(await f.reader.read(target)).file.name, file.name);
});

test('backend concurrency is bounded independently of browser capacity and diagnostics omit design/session data',async()=>{
  const release=gate(),started=gate();let active=0,peak=0,calls=0;
  const f=await fixture(async()=>{active++;peak=Math.max(peak,active);if(++calls===2)started.resolve();await release.promise;active--;return response();});
  try {
    const pending=Array.from({length:8},()=>f.diagnostics.run('read_document',performance.now(),0,()=>f.reader.read(target)));
    await started.promise;assert.equal(calls,2);release.resolve();await Promise.all(pending);assert.equal(peak,2);
    await f.diagnostics.run('read_document',performance.now(),0,()=>f.reader.read(target));
    assert(f.records.every(r=>r.backendCalls===1&&r.upstreamCalls===0));
    const logs=JSON.stringify(f.records);for(const secret of [base,id(1),'synthetic-session','Fixture','Shape 0'])assert(!logs.includes(secret));
  }finally{release.resolve();await f.close();}
});

const ok={content:[{type:'text' as const,text:'{}'}]};
function gate(){let resolve!:()=>void;const promise=new Promise<void>(r=>{resolve=r;});return{promise,resolve};}
function adapter():DesignAdapter{return{hasResources:false,open:async()=>ok,openPage:async()=>ok,execute:async()=>ok,flush:async()=>ok,flushPending:async()=>{},exportShape:async()=>ok,documentation:async()=>ok,release:()=>{},close:async()=>{}};}

test('saved reads launch no browser, share the write/save queue and allow other files through a full browser pool',async()=>{
  const started=gate(),release=gate(),adapters=new Map<string,DesignAdapter>(),seen:string[]=[];
  const reader={readFill:async()=>{seen.push('fill');return ok;},read:async(t:typeof target)=>{seen.push('read:'+t.fileId);return ok;},clear:()=>{}};
  const g=new Gateway(file=>{const a=adapter();let resident=false;Object.defineProperty(a,'hasResources',{get:()=>resident});
    a.open=async()=>{resident=true;return ok;};a.close=async()=>{resident=false;};
    a.execute=async()=>{started.resolve();await release.promise;seen.push('write');return ok;};
    a.flushPending=async()=>{seen.push('flush:'+file);};adapters.set(file!,a);return a;
  },base,600000,undefined,1,reader);
  try {
    await g.read(url());assert(!adapters.get(id(1))!.hasResources);
    const h=(await g.open(url())).documentHandle!;
    const write=g.execute(h,'write','deferred');await started.promise;
    const read=g.read(url()), fill=g.exportSavedFill(url(),id(10));
    await g.read(url(3));assert(seen.includes('read:'+id(3)));assert(!seen.includes('write'));
    release.resolve();await Promise.all([write,read,fill]);
    assert.deepEqual(seen.slice(-5),['write','flush:'+id(1),'read:'+id(1),'flush:'+id(1),'fill']);
    const reads=seen.length;adapters.get(id(1))!.flushPending=async()=>{throw new GatewayError('AUTH_REQUIRED','login');};
    await assert.rejects(g.read(url()),code('AUTH_REQUIRED'));assert.equal(seen.length,reads);
    await assert.rejects(g.read(url().replace(base,'https://evil.example')),code('SITE_NOT_ALLOWED'));
  }finally{release.resolve();await g.shutdown();}
});

test('the first read across a failed save returns labelled saved data and keeps writes paused', async t => {
  for (const crossClient of [false, true]) {
    let flushes = 0, reads = 0, denied = false;
    const events: Record<string,unknown>[] = [];
    const g = new Gateway(() => {
      let dirty = false;
      return { ...adapter(), execute: async () => { dirty = true; return ok; }, flushPending: async limitMs => {
        if (!dirty) return;
        assert(limitMs && limitMs > 0 && limitMs <= 20_000);
        flushes++;
        throw new GatewayError('SAVE_UNCONFIRMED', 'uncertain', true);
      } };
    }, base, 60000, new Diagnostics(record => events.push(record)), 2, {
      clear() {}, readFill: async () => assert.fail('a saved fill must stay blocked'),
      read: async () => {
        if (denied) throw new GatewayError('DOCUMENT_UNAVAILABLE', 'no access');
        reads++;
        return { content: [{ type:'text', text: JSON.stringify({consistency:'saved', snapshotId:'a'.repeat(64)}) }] };
      },
    });
    t.after(() => g.shutdown());
    const handle = (await g.open(url())).documentHandle!;
    await g.execute(handle, 'edit', 'deferred');
    const first = await (crossClient ? clientContext.run('reader', () => g.read(url())) : g.read(url()));
    const body = data(first);
    assert.equal(body.consistency, 'saved');
    assert.equal(body.unsavedEdits, true);
    assert.match(body.warning, /may be missing/i);
    assert.equal(body.recovery.reason, 'SAVE_UNCONFIRMED');
    assert.deepEqual(first._meta?.recovery, body.recovery);
    assert.equal(first._meta?.unsavedEdits, true);
    assert.deepEqual(data(await g.read(url())), body);
    const holds = events.filter(e => e.event === 'save_unconfirmed');
    assert.equal(holds.length, 1);
    const trigger = events.find(e => e.event === 'request' && e.requestId === holds[0].requestId);
    assert.equal(trigger?.operation,'read_document');
    assert.equal(trigger.outcome,'ok');
    for (const secret of [id(1),body.recovery.id,'uncertain']) assert(!JSON.stringify(holds).includes(secret));
    assert.equal(flushes, 1);
    assert.equal(reads, 2);
    await assert.rejects(g.execute(handle, 'more'), code('RECOVERY_REQUIRED'));
    await assert.rejects(g.exportSavedFill(url(), id(10)), code('RECOVERY_REQUIRED'));
    assert.equal(data(await g.read(url(3))).unsavedEdits, undefined);
    denied = true;
    await assert.rejects(g.read(url()), code('DOCUMENT_UNAVAILABLE'));
  }
});

test('a subpath scopes RPC calls, path cookies and generated links together', async()=>{
  const root=base+'/penpot/';
  const f=await fixture(async(input,init)=>{
    assert.equal(String(input),root+'api/rpc/command/get-project-files');
    assert.equal(new Headers(init?.headers).get('cookie'),'auth-token=synthetic-session');
    return Response.json([{id:id(1),name:'Demo',teamId:id(0),projectId:id(2)}]);
  });
  try {
    await f.session([{...cookie,path:'/penpot/'},{...cookie,path:'/other/',name:'unrelated'}]);
    const reader=new BackendReader({baseUrl:root,storageState:f.storageState,timeoutMs:1000},f.diagnostics,f.reader['fetcher']);
    assert.equal(data(await reader.list({teamId:id(0),projectId:id(2)})).items[0].url,url().replace(base+'/',root));
  }finally{await f.close();}
});

test('selective reads are scoped, fresh and cannot masquerade as snapshots',async()=>{
  const log:string[]=[];
  const fileId=target.fileId,objectId=id(10);
  const f=await fixture(async(input,init)=>{
    const command=new URL(String(input)).pathname.split('/').at(-1)!;
    const args=JSON.parse(String(init?.body));
    assert(!new Headers(init?.headers).has('if-none-match'));
    log.push(command);
    if(command==='get-file')return response();
    if(command==='get-file-stats'){
      assert.deepEqual(args,{id:fileId});
      return Response.json({fileId,pageCount:1,shapeCounts:{rect:3}});
    }
    if(command==='get-file-tokens'){
      assert.deepEqual(args,{fileId});
      return log.length===2?new Response(null,{status:204}):Response.json({palette:{red:{$value:'#f00'}}});
    }
    assert.equal(command,'get-page');
    assert.deepEqual(args,{fileId,pageId,objectId});
    if(log.length===6)return new Response(null,{status:403});
    return Response.json({id:pageId,name:'Page',objects:{[objectId]:{id:objectId,type:'text'}}});
  });
  try{
    const stats=data(await f.reader.read(target,{view:'stats'}));
    assert.equal(stats.stats.pageCount,1);assert(!('snapshotId' in stats));
    assert.equal(data(await f.reader.read(target,{view:'tokens'})).tokens,null);
    assert.equal(data(await f.reader.read(target,{view:'tokens'})).tokens.palette.red.$value,'#f00');
    const subtree={view:'subtree' as const,pageId,objectId};
    const one=data(await f.reader.read(target,subtree));
    assert.equal(one.page.objects[objectId].type,'text');
    const {snapshotId}=data(await f.reader.read(target));
    await assert.rejects(f.reader.read(target,{...subtree,snapshotId}),code('INVALID_READ'));
    await assert.rejects(f.reader.read(target,{view:'tokens',offset:1}),code('INVALID_READ'));
    await assert.rejects(f.reader.read(target,{view:'subtree',objectId}),code('INVALID_READ'));
    await assert.rejects(f.reader.read(target,subtree),code('DOCUMENT_UNAVAILABLE'));
    await f.reader.read(target); // An access failure also drops the cached full file.
    assert.equal(log.length,7);
  }finally{await f.close();}
});

test('saved snapshots carry a local identity that rotates with login or reader reset',async t => {
  const f = await fixture(async()=>Response.json({...makeFile(),permissions:{canEdit:true},teamId:id(0)}));
  t.after(f.close);
  const read = () => f.reader.changes.snapshot(target);
  const first = await read();
  assert.equal(typeof first.session,'symbol');
  assert.equal((await read()).session,first.session);
  assert(!JSON.stringify(first).includes('session'));
  await f.session([{...cookie,value:'another-login'}]);
  const changed = await read();
  assert.equal(first.snapshotId,changed.snapshotId);
  assert.notEqual(first.session,changed.session);
  f.reader.clear();
  assert.notEqual(changed.session,(await read()).session);
});

test('write snapshots check team and edit access, submit once and require an unambiguous acknowledgement', async () => {
  let editable = false, posts = 0;
  const f = await fixture(async (input, init) => {
    assert.equal(init?.redirect, 'error');
    const h = new Headers(init?.headers);
    assert.equal(h.get('cookie'), 'auth-token=synthetic-session');
    assert(!h.has('if-none-match'));
    if (String(input).endsWith('/get-file'))
      return Response.json({ ...makeFile(), version: 67, permissions: { canEdit: editable }, teamId: id(0) }, { headers: { ETag: 'test' } });
    assert.equal(String(input), base + '/api/rpc/command/update-file');
    const req = JSON.parse(String(init?.body));
    assert.equal(req.id, id(1));
    assert.equal(req.changes[0].pageId, pageId);
    assert.equal(req.vern, 0);
    assert.equal(req.revn, 1);
    const ack = { fileId: req.id, sessionId: req.sessionId, revn: 2 };
    switch (++posts) {
      case 1: return Response.json({ revn: 1, lagged: [ack] });
      case 2: return Response.json({ revn: 1, lagged: [ack], rejected: { error: 'sensitive' } });
      case 3: return Response.json({ revn: 1, lagged: [{ ...ack, sessionId: id(9) }] });
      case 4: return Response.json({ revn: 1, lagged: [ack, ack] });
      case 5: return new Response('private', { status: 403 });
      case 6: return new Response('private', { status: 503 });
      default: throw Error('lost response');
    }
  });
  try {
    const store = f.reader.changes;
    await assert.rejects(store.snapshot(target), code('EDIT_DENIED'));
    editable = true;
    await assert.rejects(store.snapshot(parseDocument(url().replace(id(0), id(9)), base)), code('DOCUMENT_UNAVAILABLE'));
    await assert.rejects(store.snapshot({ ...target, pageId: id(42) }), code('INVALID_PAGE'));
    const before = await store.snapshot(target);
    const commit = () => store.submit(before, [{ type: 'mod-obj', id: id(10), operations: [{ type: 'set', attr: 'name', val: 'X' }] }]);
    await commit();
    for (const reason of ['SAVE_UNCONFIRMED', 'SAVE_UNCONFIRMED', 'SAVE_UNCONFIRMED', 'EDIT_DENIED', 'SAVE_UNCONFIRMED', 'SAVE_UNCONFIRMED'])
      await assert.rejects(commit, code(reason));
    assert.equal(posts, 7);
  } finally { await f.close(); }
});

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAAAkCAYAAAA5DDySAAAABHNCSVQICAgIfAhkiAAAAGVJREFUaIHt0EERwCAAwDDAGQ4wjqYhI481Cnqd9+xv/NjSAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA3QAVoDdID2AKFiAqXzylbmAAAAAElFTkSuQmCC', 'base64');
const media = { id: id(25), mtype: 'image/png', width: 64, height: 36 };
const pngResponse = (body: BodyInit = png) => new Response(body, { headers: { 'content-type': 'image/png' } });
function filled(fills: unknown[] = [{ fillImage: media }]) {
  const file = { ...makeFile(), teamId: id(0) };
  file.data.pagesIndex[pageId].objects[id(10)].fills = fills;
  return file;
}

test('saved fill selects one scoped asset and checks the snapshot again before returning original bytes', async t => {
  const site = base + '/design/';
  const scoped = parseDocument(url().replace(base + '/', site), site);
  const file = filled();
  let calls = 0;
  const f = await fixture(async (input, init) => {
    const headers = new Headers(init?.headers);
    assert.equal(init?.redirect, 'error');
    if (++calls === 3) return new Response(null, { status: 503 });
    if (calls === 4) {
      assert.equal(String(input), site + 'assets/by-file-media-id/' + media.id);
      assert.equal(init?.method, 'GET');
      assert.equal(headers.get('cookie'), 'auth-token=synthetic-session');
      return pngResponse();
    }
    assert.equal(String(input), site + 'api/rpc/command/get-file');
    assert.equal(headers.get('cookie'), 'rpc=synthetic-session; auth-token=synthetic-session');
    if (calls === 1) return response(file);
    assert.equal(headers.get('if-none-match'), '"v1"');
    return new Response(null, { status: 304 });
  });
  t.after(f.close);
  await f.session([{ ...cookie, path: '/design/' }, { ...cookie, path: '/design/api/', name: 'rpc' }]);
  const reader = new BackendReader({ baseUrl: site, storageState: f.storageState, timeoutMs: 1000 }, f.diagnostics, f.reader['fetcher']);
  const { snapshotId } = data(await reader.read(scoped));
  const result = await reader.readFill(scoped, id(10).toUpperCase(), snapshotId);
  assert.equal(calls, 5);
  assert.equal(result._meta?.snapshotId, snapshotId);
  assert.equal(result._meta?.pageId, pageId);
  assert.deepEqual(result.content, [{ type: 'image', data: png.toString('base64'), mimeType: 'image/png' }]);
});

test('saved fill rejects stale, ambiguous or mismatched targets before downloading any asset', async t => {
  let file = filled(), downloads = 0;
  const f = await fixture(async (input) => {
    if (!String(input).endsWith('/get-file')) downloads++;
    return response(file);
  });
  t.after(f.close);
  const read = (doc = target, shapeId = id(10), snapshot?: string) => f.reader.readFill(doc, shapeId, snapshot);
  await assert.rejects(read(target, rootId), code('INVALID_EXPORT'));
  await assert.rejects(read(target, 'https://outside.example/'), code('INVALID_EXPORT'));
  await assert.rejects(read(target, id(10), '0'.repeat(64)), code('SNAPSHOT_CHANGED'));
  await assert.rejects(read(parseDocument(url().replace(id(0), id(3)), base)), code('DOCUMENT_UNAVAILABLE'));
  await assert.rejects(read({ ...target, pageId: id(3) }), code('INVALID_PAGE'));
  await assert.rejects(read(target, media.id), code('OBJECT_NOT_FOUND'));
  for (const fills of [[], [{ fillImage: media }, {}], [{ fillImage: { ...media, mtype: 'image/jpeg' } }],
    [{ fillImage: { ...media, id: '../other' } }]]) {
    file = filled(fills);
    await assert.rejects(read(), code('BROWSER_REQUIRED'));
  }
  assert.equal(downloads, 0);
});

test('saved fill fails closed on corrupt, oversized, redirected or revoked responses and concurrent edits', async t => {
  const corrupt = Buffer.from(png);
  corrupt[55] ^= 1;
  let file = filled(), downloaded = false, reply = () => pngResponse(), confirm = () => response(file);
  const f = await fixture(async (input) => {
    if (String(input).endsWith('/get-file')) return downloaded ? confirm() : response(file);
    downloaded = true;
    return reply();
  });
  t.after(f.close);
  const fails = async (reason: string, asset = () => pngResponse()) => {
    downloaded = false;
    reply = asset;
    await assert.rejects(f.reader.readFill(target, id(10)), code(reason));
    assert(downloaded);
  };
  for (const bytes of [png.subarray(0, -1), corrupt, Buffer.from('bad'), Buffer.concat([png, png])])
    await fails('INVALID_IMAGE', () => pngResponse(bytes));
  await fails('INVALID_IMAGE', () => new Response(png));
  await fails('READ_OUTPUT_TOO_LARGE', () => pngResponse(new Uint8Array(3 * 1024 * 1024)));
  await fails('READ_OUTPUT_TOO_LARGE', () => new Response(null, { headers: { 'content-type': 'image/png', 'content-length': '4000000' } }));
  await fails('IMAGE_UNAVAILABLE', () => Response.redirect('https://outside.example/'));
  await fails('AUTH_REQUIRED', () => new Response(null, { status: 401 }));
  file = filled([{ fillImage: { ...media, width: 63 } }]);
  await fails('INVALID_IMAGE');
  file = filled();
  confirm = () => response({ ...file, revn: 2 });
  await fails('SNAPSHOT_CHANGED');
  confirm = () => new Response(null, { status: 403 });
  await fails('DOCUMENT_UNAVAILABLE');
});

test('cancellation stops project read retries, but never interrupts verification of a dispatched creation', async t => {
  const input = { teamId: id(0), projectId: id(3), name: 'Fixture' };
  let controller = new AbortController(), preflight = true;
  const calls: string[] = [];
  const f = await fixture(async inputUrl => {
    const command = new URL(String(inputUrl)).pathname.split('/').pop()!;
    calls.push(command);
    if (preflight) {
      controller.abort();
      return new Response(null, { status: 503 });
    }
    if (command === 'get-project') return Response.json({ ...input, id: input.projectId });
    if (command === 'create-file') controller.abort();
    return Response.json({ ...makeFile(0), ...input });
  });
  t.after(f.close);
  await assert.rejects(f.reader.createFile(input, controller.signal), code('CANCELLED'));
  assert.deepEqual(calls, ['get-project']);
  controller = new AbortController();
  preflight = false;
  assert.equal(data(await f.reader.createFile(input, controller.signal)).fileId, id(1));
  assert.deepEqual(calls.slice(1), ['get-project', 'create-file', 'get-file']);
});

test('blank file creation checks the destination, previews duplicates and verifies the saved file without a browser', async t => {
  const teamId = id(0), projectId = id(3), input = { teamId, projectId, name: ' Fixture ' };
  const file = { ...makeFile(0), teamId, projectId };
  const writes: unknown[] = [];
  let readbacks = 0;
  let mode = '';
  const f = await fixture(async (input, init) => {
    const path = new URL(String(input)).pathname;
    assert(path.startsWith('/design/api/rpc/command/'));
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).get('cookie'), 'auth-token=synthetic-session');
    const args = JSON.parse(String(init?.body));
    switch (path.split('/').pop()) {
      case 'get-project':
        assert.deepEqual(args, { id: projectId });
        return Response.json({ teamId, id: projectId, name: 'Project' });
      case 'get-project-files': return Response.json([file, { ...file, deletedAt: 'old' }]);
      case 'create-file':
        writes.push(args);
        if (mode === 'denied') return new Response(null, { status: 403 });
        if (mode === 'lost') throw Error('private transport details');
        if (mode === 'offline') return new Response(null, { status: 503 });
        return Response.json(mode === 'bad ack' ? { ...file, projectId: id(9) } : file);
      case 'get-file':
        assert.deepEqual(args, { id: file.id });
        if (++readbacks === 1) return new Response(null, { status: 503 });
        return Response.json(mode === 'bad readback' ? { ...file, teamId: id(7) } : file);
      default: assert.fail(path);
    }
  }, base + '/design/');
  const reader = f.reader;
  const gateway = new Gateway(() => assert.fail('must not allocate a browser'), base + '/design/', 60000, f.diagnostics, 1, reader);
  t.after(async () => { await gateway.shutdown(); await f.close(); });
  const create = gateway.createFile!;
  await assert.rejects(create({ ...input, name: ' ' }), code('INVALID_FILE'));
  await assert.rejects(create({ ...input, teamId: id(9) }), code('PROJECT_MISMATCH'));
  await assert.rejects(create(input, AbortSignal.abort()), code('CANCELLED'));
  assert.equal(data(await create({ ...input, dryRun: true })).sameNameCount, 1);
  assert.equal(writes.length, 0);
  const result = data(await create(input));
  assert.equal(result.url, url().replace('/#', '/design/#'));
  assert.equal(result.pageId, pageId);
  assert.match(result.snapshotId, /^[a-f0-9]{64}$/);
  assert.equal(readbacks, 2, 'retry the verification read only');
  assert.deepEqual(writes, [{ projectId, name: 'Fixture' }]);
  mode = 'denied';
  await assert.rejects(create(input), code('EDIT_DENIED'));
  for (mode of ['bad ack', 'bad readback', 'lost', 'offline']) {
    await assert.rejects(create(input), { code: 'CREATE_UNCONFIRMED', outcomeUnknown: true });
  }
  assert.equal(writes.length, 6);
  assert(!JSON.stringify(f.records).includes('Fixture'));
});
