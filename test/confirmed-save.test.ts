import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { loadConfig } from '../src/config.js';
import { GatewayError } from '../src/errors.js';
import { HeadlessAdapter } from '../src/headless-adapter.js';

const target = {url: 'https://penpot.example/#/workspace', fileId: 'file'};
const text = (value: unknown) => ({content: [{type: 'text' as const, text: JSON.stringify(value)}]});
/** `state` is what the page shows: the header indicator and Penpot's leave-page guard. */
function setup(state: () => Promise<{saved: boolean; unsaved: boolean}>, editor: Record<string, unknown> = {}, config = {}) {
  const page = Object.assign(new EventEmitter(), {isClosed: () => false, evaluate: state, close: async () => {}});
  const live = {target, file: {epoch: 0, handles: 1}, page, ready: true, lost: false, lostWrites: false, pending: true,
    saves: new Set(), saveActivity: 0, saveFailed: false, needsSaveCheck: true, openedAt: Date.now(), stalled: false, ...editor};
  const closed = {browser: 0};
  const adapter = new HeadlessAdapter({...loadConfig({}), ...config});
  Object.assign(adapter, {editor: live, files: new Map([['file', live.file]]), context: {close: async () => {}},
    client: {callTool: async () => text({result: 1}), close: async () => {}},
    browser: {isConnected: () => true, close: async () => { closed.browser++; }}});
  return {adapter, live, closed};
}
const code = (expected: string) => (error: unknown) => error instanceof GatewayError && error.code === expected;

test('a "saved" indicator does not confirm edits that Penpot still buffers', async () => {
  const from = Date.now();
  const {adapter} = setup(async () => ({saved: true, unsaved: Date.now() - from < 1500}));
  await adapter.flush(target);
  assert(Date.now() - from >= 1500 + 700, 'flush confirmed while edits were buffered');
});

test('edits that never leave the buffer are reported, never confirmed', async () => {
  const {adapter, live} = setup(async () => ({saved: true, unsaved: true}), {}, {timeoutMs: 1000});
  await assert.rejects(adapter.execute(target, 'edit', 'wait'), code('SAVE_UNCONFIRMED'));
  assert.equal(live.pending, true);
});

test('late edits after a confirmation are noticed by the next flush', async () => {
  const from = Date.now();
  const {adapter} = setup(async () => ({saved: true, unsaved: Date.now() - from < 600}), {needsSaveCheck: false, pending: false});
  await adapter.flush(target);
  assert(Date.now() - from >= 1300);
});

test('time while the page is frozen does not count as stable', async () => {
  let polls = 0;
  const {adapter} = setup(async () => { if (++polls === 2) await new Promise(r => setTimeout(r, 900)); return {saved: true, unsaved: polls === 3}; });
  await adapter.flush(target);
  assert(polls > 8, `confirmed after ${polls} looks`);
});

test('flushing an open editor makes no plugin call', async () => {
  const {adapter} = setup(async () => ({saved: true, unsaved: false}));
  Object.assign(adapter, {client: {callTool: () => assert.fail('plugin call'), close: async () => {}}});
  assert.match(JSON.stringify(await adapter.flush(target)), /saved\\":true/);
});

for (const [name, editor] of [['stalled', {stalled: true}], ['old', {openedAt: Date.now() - 7_200_000}]] as const) {
  test(`a ${name} editor is replaced only once its edits are saved`, async () => {
    const relaunch = new Error('relaunched');
    let unsaved = true;
    const {adapter, live, closed} = setup(async () => ({saved: true, unsaved}), {...editor});
    Object.assign(adapter, {launch: async () => { throw relaunch; }});
    const running = adapter.open(target);
    running.catch(() => {});
    await new Promise(r => setTimeout(r, 300));
    assert.equal(closed.browser, 0); unsaved = false;
    await assert.rejects(running, relaunch);
    assert.equal(closed.browser, 1); assert.equal(live.lostWrites, false); assert.equal(live.file.epoch, 0);
  });
}

test('only the wait before a script marks the editor as stalled, not a long script or export', async t => {
  t.mock.timers.enable({apis: ['Date']});
  const {adapter, live} = setup(async () => ({saved: true, unsaved: false}));
  let wait = 0;
  // Runs the dispatched script like the plugin does: layout wait first.
  const callTool = async ({name, arguments: args}: {name: string; arguments: {code: string}}) => {
    t.mock.timers.tick(wait);
    if (name !== 'execute_code') return text({result: 1});
    const run = new Function('penpot', 'tick', `return (async()=>{${args.code}})()`);
    return text({result: await run({currentFile: {id: 'file'}}, (ms: number) => t.mock.timers.tick(ms)), log: 'kept'});
  };
  Object.assign(adapter, {client: {callTool, close: async () => {}}});
  await adapter.execute(target, 'tick(40000);return 1', 'deferred'); assert.equal(live.stalled, false);
  wait = 40_000;
  await adapter.exportShape(target, {shapeId: 'page', format: 'svg'} as never); assert.equal(live.stalled, false);
  wait = 30_050;
  const result = await adapter.execute(target, 'return {a:1}', 'deferred');
  assert.equal(live.stalled, true);
  assert.deepEqual(JSON.parse((result.content[0] as {text: string}).text), {result: {a: 1}, log: 'kept'});
});

test('reads wait less once saving is known to be stuck', async () => {
  const {adapter} = setup(async () => ({saved: true, unsaved: true}));
  await assert.rejects(adapter.flushPending(200), code('SAVE_UNCONFIRMED'));
  const from = Date.now();
  await assert.rejects(adapter.flushPending(20_000), code('SAVE_UNCONFIRMED'));
  assert(Date.now() - from < 5000);
});

test('discarding saves what can be saved, and otherwise reports the loss and retires old handles', async () => {
  const healthy = setup(async () => ({saved: true, unsaved: false}));
  assert.deepEqual(await healthy.adapter.discard(), {editorClosed: true, editsLost: false});
  assert.equal(healthy.live.file.epoch, 0); assert.equal(healthy.closed.browser, 1);
  const stuck = setup(async () => ({saved: true, unsaved: true}), {saveStuck: true});
  await assert.rejects(stuck.adapter.flushPending(100), code('SAVE_UNCONFIRMED'));
  assert.deepEqual(await stuck.adapter.discard(), {editorClosed: true, editsLost: true});
  assert.equal(stuck.live.file.epoch, 1); assert.equal(stuck.closed.browser, 1);
});

test('a script does not run on top of edits that are still unsaved', async () => {
  const {adapter, live} = setup(async () => ({saved: true, unsaved: true}), {saveStuck: true});
  let calls = 0; adapter['call'] = async () => { calls++; return {content: []}; };
  adapter['waitForSave'] = async () => { throw new GatewayError('SAVE_UNCONFIRMED', 'stuck', true); };
  await assert.rejects(adapter.execute(live.target, 'return 1;'), (e: unknown) => e instanceof GatewayError && e.code === 'SAVE_UNCONFIRMED' && /did not run/.test(e.message));
  assert.equal(calls, 0); assert.equal(live.saveStuck, true);
});
