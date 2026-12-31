import test from 'node:test';
import assert from 'node:assert/strict';
import { DocumentWorker } from '../src/document-worker.js';
import { parseDocument, targetPage } from '../src/document.js';
import { GatewayError, publicError } from '../src/errors.js';
import type { DesignAdapter } from '../src/adapter.js';
import { createHttpApp } from '../src/http.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { AddressInfo } from 'node:net';
import { isUpstreamTaskTimeout, normalizeUpstreamResult } from '../src/upstream-result.js';

const base = 'https://penpot.example';
const team = '11111111-1111-4111-8111-111111111111';
const file = '22222222-2222-4222-8222-222222222222';
const page = '33333333-3333-4333-8333-333333333333';
const url = `${base}/#/workspace?team-id=${team}&file-id=${file}&page-id=${page}`;
const ok = { content: [{ type: 'text' as const, text: '{}' }] };
function fake(): DesignAdapter { return { hasResources: false, open: async () => ok, openPage: async () => ok, execute: async () => ok, flush: async () => ok, flushPending: async () => {}, exportShape: async () => ok, documentation: async () => ok, release: () => {}, close: async () => {} }; }

test('page handles keep independent targets and failed page opens release their binding', async () => {
  const adapter = fake(); const seen: (string | undefined)[] = []; let released = 0;
  adapter.execute = async target => { seen.push(target.pageId); return ok; };
  adapter.release = () => { released++; };
  const gateway = new DocumentWorker(adapter, base);
  try {
    const first = await gateway.open(url);
    const second = await gateway.openPage(first.documentHandle!, file);
    assert.notEqual(second.documentHandle, first.documentHandle);
    await gateway.execute(first.documentHandle!, 'read'); await gateway.execute(second.documentHandle!, 'read');
    assert.deepEqual(seen, [page, file]);
    adapter.openPage = async () => { throw new GatewayError('PAGE_NOT_FOUND', 'missing'); };
    await assert.rejects(gateway.openPage(first.documentHandle!, page), /missing/);
    assert.equal(released, 1);
    await assert.rejects(gateway.openPage(first.documentHandle!, 'not-a-uuid'), /UUID/);
  } finally { await gateway.shutdown(); }
});

test('flags official plain-text failures without misclassifying user return values', () => {
  assert.equal(normalizeUpstreamResult({content:[{type:'text',text:'Tool execution failed: Error: connection lost'}]}).isError,true);
  assert(!normalizeUpstreamResult({content:[{type:'text',text:JSON.stringify({result:'Tool execution failed: user data'})}]}).isError);
  const timeout = `Tool execution failed: Error: Task ${file} timed out after 120 seconds`;
  assert(isUpstreamTaskTimeout({content:[{type:'text',text:timeout}]}));
  assert(!isUpstreamTaskTimeout({content:[{type:'text',text:JSON.stringify({result:timeout})}]}));
  assert(!isUpstreamTaskTimeout({content:[{type:'text',text:'Tool execution failed: Error: user timeout'}]}));
  const permission = 'Tool execution failed: Error: Error handling task: Permission user:read is not granted';
  const denied = normalizeUpstreamResult({content:[{type:'text',text:permission}]});
  assert.deepEqual(JSON.parse((denied.content[0] as {text:string}).text).permission, 'user:read');
  assert.equal(JSON.parse((denied.content[0] as {text:string}).text).code, 'PLUGIN_PERMISSION_DENIED');
  const syntax = normalizeUpstreamResult({content:[{type:'text',text:"Tool execution failed: Error: Error handling task: Unexpected token ')'"}]});
  assert.equal(JSON.parse((syntax.content[0] as {text:string}).text).code, 'SCRIPT_SYNTAX_ERROR');
  assert.equal(JSON.parse((syntax.content[0] as {text:string}).text).partialEditsPossible, true);
  assert(JSON.parse((syntax.content[0] as {text:string}).text).details.upstreamMessage.includes("Unexpected token ')'"));
  assert(!normalizeUpstreamResult({content:[{type:'text',text:JSON.stringify({result:permission})}]}).isError);
});

test('releases bindings on failed opens, closed handles and shutdown', async () => {
  const adapter = fake(); const live = new Set<object>(); let failed = false;
  adapter.open = async target => { live.add(target); return failed ? {...ok,isError:true} : ok; };
  adapter.release = target => { live.delete(target); };
  const gateway = new DocumentWorker(adapter, base);
  try {
    failed = true; await gateway.open(url); assert.equal(live.size,0);
    failed = false; const first=await gateway.open(url); await gateway.open(url); assert.equal(live.size,2);
    await gateway.closeDocument(first.documentHandle!); assert.equal(live.size,1);
  } finally {await gateway.shutdown();}
  assert.equal(live.size,0);
});

test('deferred writes and their flush remain in order, with waiting the default', async () => {
  const adapter=fake(); const seen:string[]=[];
  adapter.execute=async (_target,_code,save)=>{seen.push(save!);return ok;};
  adapter.flush=async()=>{seen.push('flush');return ok;};
  const gateway=new DocumentWorker(adapter,base);
  try {
    const opened=await gateway.open(url);assert(opened.documentHandle);
    await Promise.all([gateway.execute(opened.documentHandle,'write','deferred'),gateway.flush(opened.documentHandle),gateway.execute(opened.documentHandle,'write')]);
    assert.deepEqual(seen,['deferred','flush','wait']);
  } finally {await gateway.shutdown();}
});

test('normalizes accepted workspace URLs without forwarding arbitrary parameters', () => {
  const target = parseDocument(url + '&plugin=untrusted', base);
  assert.equal(target.fileId, file); assert.equal(target.pageId, page); assert(!target.url.includes('plugin'));
  const queryLink=parseDocument(`${base}/?screen=workspace&team-id=${team}&file-id=${file}`, base);
  assert.equal(queryLink.fileId,file);assert(queryLink.url.includes('/#/workspace?'));
  assert.deepEqual(targetPage(queryLink, page), target);
  assert.deepEqual(targetPage(targetPage(target, file), page), target);
  assert.deepEqual(parseDocument(`${base}/#/workspace?page-id=${page}&file-id=${file}&team-id=${team}`, base), target);
  assert.equal(parseDocument(`${base}/#/workspace/${team}/${file}`, base).fileId, file);
});
test('rejects cross-site, share-link and conflicting file references before opening a browser', () => {
  for (const bad of [url.replace('penpot.example','evil.example'), url + '&share-id=' + file, url.replace(file,'not-a-uuid'), `${base}/?file-id=${page}#/workspace?team-id=${team}&file-id=${file}`, `https://secret@penpot.example/#/workspace?team-id=${team}&file-id=${file}`]) assert.throws(() => parseDocument(bad, base), GatewayError);
});
test('serializes concurrent requests, preserves bound targets, and continues after a failure', async () => {
  const adapter = fake(); const seen: string[] = []; let running = 0;
  adapter.execute = async (target, code) => {
    assert.equal(++running, 1); seen.push(target.fileId + ':' + code);
    await new Promise(r => setTimeout(r, 10)); running--;
    if (code === 'fail') throw new Error('failure'); return ok;
  };
  const gateway = new DocumentWorker(adapter, base);
  try {
    const a = await gateway.open(url); const other = '44444444-4444-4444-8444-444444444444'; const b = await gateway.open(url.replace(file,other));
    assert(a.documentHandle && b.documentHandle);
    const results = await Promise.allSettled([gateway.execute(a.documentHandle,'fail'),gateway.execute(b.documentHandle,'read'),gateway.execute(a.documentHandle,'again')]);
    assert.deepEqual(results.map(r=>r.status),['rejected','fulfilled','fulfilled']);
    assert.deepEqual(seen,[file+':fail',other+':read',file+':again']);
    await gateway.closeDocument(a.documentHandle); await assert.rejects(gateway.inspect(a.documentHandle), /valid handle/);
  } finally { await gateway.shutdown(); }
});
test('does not retry an uncertain write and does not expose raw exception credentials', async () => {
  const adapter = fake(); let calls = 0;
  adapter.execute = async () => { calls++; throw new GatewayError('EXECUTION_UNKNOWN','Inspect before retrying',true); };
  const gateway = new DocumentWorker(adapter, base);
  try { const doc = await gateway.open(url); await assert.rejects(gateway.execute(doc.documentHandle!,'write'), /Inspect/); assert.equal(calls,1); }
  finally { await gateway.shutdown(); }
  assert(!JSON.stringify(publicError(new Error('userToken=private-secret'))).includes('private-secret'));
});
test('HTTP requires bearer auth, rejects browser origins and serves a real MCP client', async () => {
  const adapter = fake(); const gateway = new DocumentWorker(adapter,base); const token = 't'.repeat(40);
  const server = createHttpApp(gateway,token).listen(0,'127.0.0.1');
  await new Promise<void>(r=>server.once('listening',r));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  const client = new Client({name:'test',version:'1'});
  try {
    assert.equal((await fetch(endpoint,{method:'POST'})).status,401);
    assert.equal((await fetch(endpoint,{method:'POST',headers:{Authorization:`Bearer ${token}`,Origin:'https://evil.example'}})).status,403);
    await client.connect(new StreamableHTTPClientTransport(new URL(endpoint),{requestInit:{headers:{Authorization:`Bearer ${token}`}}}));
    const instructions = client.getInstructions()!;
    for (const term of ['open_page', 'NEW handle', 'user:read', 'flush_document', 'Await all async work']) assert(instructions.includes(term));
    const overview = await client.callTool({name:'high_level_overview',arguments:{}});
    assert.equal((overview.content as {text:string}[])[0].text, instructions);
    assert((await client.listTools()).tools.some(t=>t.name==='open_document'));
    assert((await client.listTools()).tools.some(t=>t.name==='open_page'));
    const result = await client.callTool({name:'open_document',arguments:{url}});
    assert(!result.isError);
    const opened = JSON.parse((result.content as {text: string}[])[0].text);
    adapter.openPage = async () => { Object.assign(adapter,{stalled:true}); return ok; };
    adapter.close = async () => { Object.assign(adapter,{stalled:false}); };
    const selected = await client.callTool({name:'open_page',arguments:{documentHandle:opened.documentHandle,pageId:page}});
    assert(!selected.isError);
    assert.deepEqual(selected._meta,{editorStalled:true});
    const next = await client.callTool({name:'execute_code',arguments:{documentHandle:opened.documentHandle,code:'return true;'}});
    assert.deepEqual(next._meta,{pluginStorageReset:true});
    adapter.open = async () => ({...ok,isError:true});
    const failed = await client.callTool({name:'open_document',arguments:{url}});
    assert.equal(failed.isError,true);
  } finally { await client.close(); await gateway.shutdown(); server.closeAllConnections(); await new Promise<void>(r=>server.close(()=>r())); }
});

test('site roots preserve deployment paths and reject ambiguous workspace targets', async () => {
  const { loadConfig } = await import('../src/config.js');
  const config = loadConfig({PENPOT_BASE_URL: base + '/design/penpot'});
  assert.equal(config.baseUrl, base + '/design/penpot/');
  assert.equal(config.pluginWsPath, '/design/penpot/mcp/ws');
  const scoped = url.replace(base, base + '/design/penpot');
  assert.equal(parseDocument(scoped, config.baseUrl).url.split('#')[0], config.baseUrl);
  for (const invalid of [url,scoped.replace('penpot/', 'penpot-other/'), scoped + '&file-id=' + page,
    scoped.replace('#/workspace?', '?file-id=' + page + '&'), scoped.replace('#/workspace?', '#/workspace/' + team + '/' + page + '?'),
    scoped.replace('workspace','view'),scoped + '&page-id=', scoped.replace('penpot/', 'penpot/../')])
    assert.throws(() => parseDocument(invalid, config.baseUrl), GatewayError);
  for (const invalid of ['http://other.test','https://other.test/root%2F','https://user@other.test','https://other.test?q=x'])
    assert.throws(()=>loadConfig({PENPOT_BASE_URL:invalid}));
});

test('HTTP disconnect during open releases the binding and does not publish a handle', {timeout: 3000}, async () => {
  const adapter = fake();
  let started!: () => void, finish!: () => void, disconnected!: () => void, releases = 0;
  const active = new Promise<void>(r => {started = r;});
  const hold = new Promise<void>(r => {finish = r;});
  const gone = new Promise<void>(r => {disconnected = r;});
  adapter.open = async () => { started(); await hold; return ok; };
  adapter.release = () => { releases++; };
  const worker = new DocumentWorker(adapter, base);
  const server = createHttpApp(worker, 'x'.repeat(32)).listen(0, '127.0.0.1');
  server.on('request', (_, res) => res.once('close', disconnected));
  try {
    await new Promise<void>(r => server.once('listening', r));
    const controller = new AbortController();
    const pending = fetch('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/mcp', {
      method: 'POST', signal: controller.signal,
      headers: {Authorization: 'Bearer ' + 'x'.repeat(32), 'Content-Type':'application/json', Accept:'application/json, text/event-stream'},
      body: JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'open_document',arguments:{url}}}),
    });
    await active;
    controller.abort();
    await assert.rejects(pending, {name:'AbortError'});
    await gone;
    finish();
    await worker.queue.settled();
    assert.equal(worker.documentCount, 0);
    assert.equal(releases, 1);
  } finally { finish(); server.close(); server.closeAllConnections(); await worker.shutdown(); }
});
