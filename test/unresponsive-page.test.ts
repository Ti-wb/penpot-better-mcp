import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import { GatewayError } from '../src/errors.js';
import { HeadlessAdapter } from '../src/headless-adapter.js';

// Chromium never answers these calls once a page has crashed or frozen.
const never = () => new Promise<never>(() => {});
const ok = {content: [{type: 'text' as const, text: '{}'}]};
function adapterWith(editor: Record<string, unknown>) {
  const adapter = new HeadlessAdapter(loadConfig({}));
  Object.assign(adapter, {client: {callTool: async () => ok, close: async () => {}}, browser: {isConnected: () => true, close: async () => {}},
    editor: {target: {fileId: 'file'}, file: {epoch: 0, handles: 1}, ready: true, nativeSave: false, lost: false, lostWrites: false, pending: true, saves: new Set(),
      saveActivity: 0, saveFailed: false, needsSaveCheck: true, ...editor}});
  return adapter;
}
async function settle(t: test.TestContext, promise: Promise<unknown>) {
  let done = false; const result = promise.then(value => ({value}), error => ({error})).finally(() => { done = true; });
  for (let second = 0; second < 31 && !done; second++) { for (let i = 0; i < 20; i++) await Promise.resolve(); t.mock.timers.tick(1000); await new Promise(resolve => setImmediate(resolve)); }
  assert(done, 'the call never settled'); return result as Promise<{value?: unknown; error?: unknown}>;
}

test('a crashed page cannot hold a finished call in console cleanup', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  const adapter = adapterWith({page: {isClosed: () => false}, devtools: {send: never}});
  assert.deepEqual((await settle(t, adapter.documentation('high_level_overview', {}))).value, ok);
});

test('a frozen page reports an unconfirmed save instead of waiting forever', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  const adapter = adapterWith({page: {isClosed: () => false, evaluate: never}});
  const {error} = await settle(t, adapter.flushPending());
  assert(error instanceof GatewayError); assert.equal(error.code, 'SAVE_UNCONFIRMED');
});

test('a stalled context does not prevent forced browser and client cleanup', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  const adapter = adapterWith({page: {isClosed: () => false}});
  const closed: string[] = [];
  Object.assign(adapter, {
    context: {close: never},
    browser: {close: async () => { closed.push('browser'); }},
    client: {close: async () => { closed.push('client'); }},
  });
  assert.deepEqual(await settle(t, adapter.close(true)), {value: undefined});
  assert.deepEqual(closed, ['browser', 'client']);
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
  assert.deepEqual(await settle(t,flush),{value:undefined});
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
  const fileId = '22222222-2222-4222-8222-222222222222';
  const url = 'https://penpot.example.com/?screen=workspace&team-id=11111111-1111-4111-8111-111111111111&file-id=' + fileId;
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
