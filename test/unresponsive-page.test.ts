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
  const adapter = adapterWith({page: {isClosed: () => false, locator: () => ({count: never})}});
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
