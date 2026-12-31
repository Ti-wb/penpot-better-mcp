import assert from 'node:assert/strict';
import test from 'node:test';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { loadConfig } from '../src/config.js';
import { HeadlessAdapter } from '../src/headless-adapter.js';
import { GatewayError } from '../src/errors.js';
import { Diagnostics } from '../src/diagnostics.js';
import { lostTask, normalizeUpstreamResult, persistenceError } from '../src/upstream-result.js';

const text = (value: string): CallToolResult => ({content: [{ type: 'text', text: value }]});
const failure = (reason: string) => text('Tool execution failed: ' + reason);
const plugin = (message: string) => failure('PluginTaskError: Error handling task: ' + message);
const notice = 'WARNING: CHANGES WERE ROLLED BACK. Since your previous Penpot tool call, the Penpot backend rejected some changes.\nShapes: example';

test('classifies modern plugin errors and keeps user-returned text separate', () => {
  for (const [result, code] of [
    [plugin('Permission user:read is not granted'), 'PLUGIN_PERMISSION_DENIED'],
    [plugin("Unexpected token ')'"), 'SCRIPT_SYNTAX_ERROR'],
    [failure('PluginTaskError: Request denied, it did not run: this Penpot tab is already running another MCP request.'), 'BUSY'],
    [failure('Error: Penpot session "example" is not connected for this user.'), 'PLUGIN_UNAVAILABLE'],
    [failure('Error: The Penpot plugin tab appears to be suspended by the browser (no heartbeat for 40s).'), 'PLUGIN_UNAVAILABLE'],
  ] as const) {
    const normalized = normalizeUpstreamResult(result);
    assert(normalized.isError);
    const item = normalized.content[0];
    assert(item.type === 'text');
    assert.equal(JSON.parse(item.text).code, code);
  }
  for (const message of ['The plugin connection closed before the task finished.', 'MCP server is shutting down.',
    'Plugin bridge is shutting down; task outcome may be unknown']) {
    assert(lostTask(failure('Error: ' + message)));
    assert(!lostTask(plugin(message)));
  }
  for (const message of ['Changes could not be saved', 'Changes could not be saved yet: saves are failing',
    'Timed out waiting for changes to be saved (type: persistence, code: save-timeout)']) {
    assert.equal(persistenceError(plugin(message))?.code, 'SAVE_UNCONFIRMED');
  }
  assert.equal(persistenceError(plugin('Changes were rolled back'))?.code, 'CHANGES_ROLLED_BACK');
  assert(!persistenceError(text(JSON.stringify({ result: notice }))));
});

test('a rollback on an internal identity probe surfaces once and invalidates every old handle', async () => {
  const adapter = new HeadlessAdapter(loadConfig({}));
  const target = {fileId: 'file', url: 'https://penpot.example'};
  const alias = {...target};
  const {file} = adapter['binding'](target);
  adapter['binding'](alias);
  let calls = 0;
  adapter['editor'] = {file, page: { isClosed: () => false }} as any;
  adapter['browser'] = {isConnected: () => true} as any;
  adapter['client'] = {callTool: async () => {
    calls++;
    return {content: [...text(notice).content, ...text(JSON.stringify({result: {fileId: 'file', ready: true}})).content]};
  }} as any;
  await assert.rejects(adapter['matches'](target), e => e instanceof GatewayError &&
    e.code === 'CHANGES_ROLLED_BACK' && e.outcomeUnknown && e.details?.notice === notice);
  await assert.rejects(adapter.execute(alias,'return 1;'), {code:'SAVE_UNCONFIRMED'});
  await assert.rejects(adapter.flush(target), {code:'SAVE_UNCONFIRMED'});
  assert.equal(calls, 1);
});

test('a session-aware sidecar cannot silently dispatch without the managed session', async () => {
  const adapter = new HeadlessAdapter(loadConfig({}));
  const calls: unknown[] = [];
  adapter['client'] = {callTool: async (request: unknown) => { calls.push(request); return text('ok'); }} as any;
  adapter['sessionRequired'] = true;
  await assert.rejects(adapter['call']('execute_code', {code: 'return 1;'}), {code:'PLUGIN_UNAVAILABLE'});
  assert.equal(calls.length, 0);
  adapter['session'] = { id: 'managed', socket: {} as any };
  await adapter['call']('execute_code', { code: 'return 1;' });
  await adapter['call']('export_shape', { shapeId: 'page' });
  await adapter['call']('penpot_api_info', {type: 'Penpot'});
  adapter['sessionRequired'] = false;
  await adapter['call']('execute_code', {code: 'legacy'});
  assert.deepEqual(calls, [
    {name: 'execute_code', arguments: {code:'return 1;', sessionId:'managed'}},
    {name: 'export_shape', arguments: {shapeId:'page', sessionId:'managed'}},
    {name: 'penpot_api_info', arguments: {type:'Penpot'}},
    {name: 'execute_code', arguments: {code:'legacy'}},
  ]);
});

test('only a clean native success clears the pending save barrier', async () => {
  const target = {fileId:'file', url:'https://penpot.example'};
  for (const scenario of ['legacy', 'modern', 'failed-request', 'in-flight', 'script-failure']) {
    const adapter = new HeadlessAdapter(loadConfig({}));
    const binding = adapter['binding'](target);
    adapter['browser'] = {isConnected: () => true} as any;
    adapter['context'] = {} as any;
    adapter['editor'] = {file:binding.file, target, ready:true, page:{isClosed:()=>false},
      nativeSave:scenario !== 'legacy', saveFailed:scenario === 'failed-request',
      saves: new Set(scenario==='in-flight' ? [{}] : [])} as any;
    adapter['client'] = {callTool:async () => scenario === 'script-failure' ? plugin('threw after edit') : text('{"result":1}')} as any;
    if (scenario==='script-failure') {
      await assert.rejects(adapter.execute(target,'return 1;', 'deferred'),{code:'SAVE_UNCONFIRMED',outcomeUnknown:true});
      assert.equal(adapter['editor']!.pending,true);
      continue;
    }
    const result = await adapter.execute(target,'return 1;', 'deferred');
    assert.equal(result._meta?.saveState, scenario === 'modern' ? 'confirmed' : 'not_confirmed', scenario);
    assert.equal(adapter['editor']!.pending, scenario !== 'modern', scenario);
  }
});

test('native fallback after a thrown script only probes the original workspace and never polls the DOM',async()=>{
  const target={fileId:'file',url:'https://penpot.example'};
  const adapter=new HeadlessAdapter(loadConfig({PENPOT_MCP_ROUTING:'paired'}));
  adapter['sessionRequired']=true;
  const binding=adapter['binding'](target);
  const calls:string[]=[];
  adapter['browser']={isConnected:()=>true} as any;adapter['context']={} as any;
  adapter['editor']={file:binding.file,target,ready:true,nativeSave:true,page:{isClosed:()=>false},saves:new Set()} as any;
  adapter['client']={callTool:async ({arguments:args}:any)=>{
    assert(!args.sessionId);
    calls.push(args.code);
    return calls.length===1?plugin('threw after edit'):text('{"result":true}');
  }} as any;
  const result=await adapter.execute(target,'throw Error("sentinel")');
  assert(result.isError);
  assert.equal(calls.length,2);
  assert(!calls[1].includes('sentinel'));assert(calls[1].includes('penpot.currentFile'));
  assert.equal(adapter['editor']!.pending,false);
});

test('only a slow start marks an editor for recycling, preserving script results and logs', async t => {
  let now = 1000, startup = 0, runtime = 0, skew = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(performance, 'now', () => now);
  const events: Record<string, unknown>[] = [];
  const adapter = new HeadlessAdapter(loadConfig({}), new Diagnostics(e => events.push(e)));
  const target = {fileId:'file', pageId:'page', url:'https://penpot.example'};
  const penpot = {currentFile:{id:target.fileId}, currentPage:{id:target.pageId}};
  Object.assign(adapter, {
    editor:{target,ready:true, nativeSave:true, saves:new Set(), page:{isClosed:()=>false}},
    browser:{isConnected:()=>true}, context:{},
    client:{callTool: async ({arguments:args}: {arguments:{code:string}}) => {
      now += startup;
      const run = new Function('penpot','Date','work','return (async()=>{'+args.code+'})()');
      const value = await run(penpot, {now:()=>now+skew}, () => {now += runtime;});
      if (value instanceof Uint8Array) return {content:[{type:'image',mimeType:'image/png',data:'AQ=='}]};
      return text(JSON.stringify({result:value,log:['private log']}));
    }},
  });
  const execute = async () => {
    const result = await adapter.execute(target,'work();return {privateValue:42};');
    assert.deepEqual(result.content,text(JSON.stringify({result:{privateValue:42},log:['private log']})).content);
    assert.equal(result._meta?.saveState, 'confirmed');
    return result._meta;
  };
  startup = 10; runtime = 30_000;
  await execute();
  assert.equal(events.at(-1)?.event, 'slow_script');
  assert(!adapter.stalled);
  runtime = 0; skew = 60_000;
  await execute();
  assert(!adapter.stalled, 'a wall clock jump must not retire the editor');
  skew = 0; startup = 29_500;
  assert.equal((await adapter.execute(target,'return new Uint8Array([1])')).content[0].type,'image');
  runtime = 23;
  assert.equal((await execute())?.editorStalled, true);
  assert(adapter.stalled);
  const event = events.at(-1);
  assert.equal(event?.event, 'editor_stalled');
  assert.equal(event?.waitMs, startup);
  assert.equal(event?.scriptMs, runtime);
  assert(!JSON.stringify(events).includes('private'));
});

test('missing save support on modern releases cannot select the legacy UI heuristic',async()=>{
  const target={fileId:'file',url:'https://penpot.example'};
  const adapter=new HeadlessAdapter(loadConfig({}));
  adapter['client']={callTool:async()=>text(JSON.stringify({result:{fileId:'file',version:'2.20.0',ready:true,nativeSave:false}}))} as any;
  await assert.rejects(adapter['matches'](target),{code:'PLUGIN_INCOMPATIBLE'});
});

test('warm inspection checks identity and native saving in one metadata call before confirming edits', async () => {
  const adapter = new HeadlessAdapter(loadConfig({ PENPOT_MCP_ROUTING: 'explicit' }));
  const target = { fileId: 'file', pageId: 'page', url: 'https://penpot.example' };
  const info = { ...target, version: '2.20.0', capabilities: { waitForSave: true } };
  adapter['sessionRequired'] = true;
  adapter['session'] = { id: 'managed', socket: {} as any };
  adapter['browser'] = { isConnected: () => true } as any;
  adapter['context'] = {} as any;
  adapter['editor'] = { target, ready: true, page: { isClosed: () => false }, saves: new Set(), pending: true } as any;
  const scripts: string[] = [];
  adapter['client'] = { callTool: async ({ arguments: args }: any) => {
    scripts.push(args.code);
    return text(JSON.stringify({ result: info }));
  }} as any;
  assert(!(await adapter.open(target)).isError);
  assert.equal(scripts.length, 1);
  assert.match(scripts[0], /penpot\.currentPage\?\.id!=="page"/);
  assert.equal(adapter['editor']!.pending, false);
  adapter['editor']!.pending = true;
  info.pageId = 'other';
  await assert.rejects(adapter.open(target), { code: 'CONTEXT_MISMATCH' });
  info.pageId = target.pageId;
  info.capabilities.waitForSave = false;
  await assert.rejects(adapter.open(target), { code: 'PLUGIN_INCOMPATIBLE' });
  assert.equal(adapter['editor']!.pending, true);
  assert.equal(scripts.length, 3);
});
