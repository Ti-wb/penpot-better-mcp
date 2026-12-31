import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/server.js';
import { batchSchema, directChanges, planBatch, pluginCode, rootId, verifyBatch, type Snapshot } from '../src/changes.js';
import { loadConfig } from '../src/config.js';
import { clientContext } from '../src/access.js';
import { Diagnostics } from '../src/diagnostics.js';
import { Gateway } from '../src/gateway.js';
import type { ChangeStore, BatchInput } from '../src/changes.js';
import type { DesignAdapter } from '../src/adapter.js';
import { GatewayError } from '../src/errors.js';
import { RecoveryJournal } from '../src/recovery.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const id = randomUUID(), text = randomUUID(), board = randomUUID();
const before: Snapshot = {
  snapshotId: '1'.repeat(64), fileId: randomUUID(), pageId: randomUUID(), revn: 2, vern: 0, version: 67,
  objects: {
    [rootId]: { id: rootId, type: 'frame', shapes: [id, text, board] },
    [id]: { id, type: 'rect', name: 'orig', parentId: rootId, frameId: rootId },
    [text]: { id: text, type: 'text' }, [board]: { id: board, type: 'frame', layout: 'flex' },
  },
};
const url = 'https://penpot.example.com/';
const create = { type: 'create_rectangle', tempId: '$chip', name: 'New', x: -10, y: 5, width: 80, height: 20, color: '#000000' };
const rename = { type: 'rename', id, name: 'Primary' };
const parse = (operations: unknown[]) => batchSchema.parse({ url, operations });
const plan = (operations: unknown[]) => planBatch(parse(operations), before, false, false);

test('compile temporary references and repeated edits to one change per shape and verify final saved data', () => {
  const batch = plan([create, rename, { ...rename, id: '$chip' },
    { type: 'set_fill', id: '$chip', color: '#2563EB' }, { ...rename, name: 'Final' }]);
  const { changes, tempIdToRealId: ids } = directChanges(batch);
  assert.equal(changes.length, 2);
  const added = changes[0];
  assert(added.type === 'add-obj');
  assert.equal(added.id, ids.$chip);
  assert.equal(added.obj.name, 'Primary');
  assert.equal(added.obj.fills[0].fillColor, '#2563eb');
  assert.equal(added.obj.selrect.x2, 70);
  assert.deepEqual(changes[1], { type: 'mod-obj', id, operations: [{ type: 'set', attr: 'name', val: 'Final' }] });
  const after = structuredClone(before);
  after.revn++;
  after.objects[id].name = 'Final';
  after.objects[added.id] = added.obj;
  (after.objects[rootId].shapes as string[]).push(added.id);
  assert.deepEqual(verifyBatch(before, after, batch, ids), [added.id, id]);
  const mismatches: Record<string, string>[] = [{}, { ...ids, $unexpected: randomUUID() }, { $wrong: added.id }];
  for (const mapping of mismatches)
    assert.throws(() => verifyBatch(before, after, batch, mapping), { code: 'SAVE_UNCONFIRMED' });
  after.objects[id].name = 'wrong';
  assert.throws(() => verifyBatch(before, after, batch, ids), { code: 'SAVE_UNCONFIRMED', outcomeUnknown: true });
});

test('preflight validates all operations and rejects invalid and stale plans', () => {
  for (const ops of [[], [{}], Array(1001).fill(rename), [{ ...rename, unknown: 1 }],
    [{ ...create, width: 0 }], [{ ...create, color: '#bad' }], [{ ...create, tempId: '__proto__' }],
    [{ type: 'set_text', id: text, text: 'two\nlines' }], [{ type: 'raw', payload: {} }]])
    assert(!batchSchema.safeParse({ url, operations: ops }).success);
  for (const op of [{ ...rename, id: rootId }, { ...rename, id: randomUUID() }, { ...rename, id: '$missing' },
    { type: 'set_text', id, text: 'wrong layer' }, { type: 'set_flex_gap', id: board }, { type: 'set_fill', id: text, color: '#ff0000' }])
    assert.throws(() => plan([rename, op]), { code: 'INVALID_CHANGE', outcomeUnknown: false });
  assert.throws(() => plan([create, create]), { code: 'INVALID_CHANGE' });
  assert.throws(() => plan([ { ...rename, id: '$chip' }, create ]), { code: 'INVALID_CHANGE' });
  assert.throws(() => planBatch({ ...parse([rename]), expectedSnapshotId: '2'.repeat(64) }, before, false, false),
    { code: 'WRITE_CONFLICT' });
});

test('one complex operation routes the whole batch and browser-only policy cannot be bypassed', () => {
  for (const op of [{ type: 'set_flex_gap', id: board, columnGap: 0 }, { type: 'set_text', id: text, text: 'ok', fontSize: 18 }])
    assert.equal(plan([create, rename, op]).route, 'browser');
  const batch = parse([rename]);
  for (const extra of [{ parentId: board }, { shapeRef: randomUUID() }, { mainInstance: true }, { rotation: 45 }]) {
    const file = structuredClone(before);
    Object.assign(file.objects[id], extra);
    assert.equal(planBatch(batch, file, false, false).route, 'browser');
  }
  assert.equal(planBatch(batch, { ...before, version: 68 }, false, false).reason, 'file_format');
  assert.equal(planBatch(batch, before, false, true).reason, 'active_editor');
  assert.equal(planBatch(batch, before, true, false).reason, 'server_policy');
  assert.throws(() => planBatch({ ...batch, mode: 'browserless' }, before, true, false), { code: 'BROWSER_REQUIRED' });
  assert.equal(loadConfig({ PENPOT_WRITE_MODE: 'browser' }).writeMode, 'browser');
  assert.throws(() => loadConfig({ PENPOT_WRITE_MODE: 'invalid' }));
});

const site = new URL(url).origin;
const link = site + '/#/workspace?team-id=' + randomUUID() + '&file-id=' + before.fileId;
const input: BatchInput = { url: link, operations: [{ type: 'rename', id, name: 'New' }] };
const unexpected = async (): Promise<never> => assert.fail('Unexpected browser activity');
function gateway(changes: ChangeStore, adapter: Partial<DesignAdapter> = {}, journal?: RecoveryJournal, diagnostics?: Diagnostics) {
  return new Gateway(() => ({
    hasResources: false, open: unexpected, openPage: unexpected, execute: unexpected, flush: unexpected,
    documentation: unexpected, exportShape: unexpected, flushPending: async () => {}, release() {}, close: async () => {},
    ...adapter,
  }), site, 60000, diagnostics, 1, { changes, clear() {}, readFill: unexpected, read: async () => ({
    content: [{ type: 'text', text: JSON.stringify({ snapshotId: before.snapshotId }) }],
  }) }, journal);
}

async function connect(t: test.TestContext, g: Gateway) {
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(g, { name: 'local', role: 'edit' });
  const client = new Client({ name: 'test', version: '1' });
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

test('a pending direct batch retains the write intent until saved readback verifies it', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']});
  t.mock.method(performance,'now',()=>Date.now());
  let submitted = 0, release!: () => void;
  const journal = new RecoveryJournal(site);
  const gate = new Promise<void>(resolve=>{release=resolve;});
  const g = gateway({writeMode:'auto',submit:async()=>{submitted++;},snapshot:async()=>{
    if (submitted) await gate;
    return before; // The backend accepted the call but the saved rename is missing.
  }},{},journal);
  const queueId = randomUUID();
  const write = assert.rejects(g.apply!({...input,queueId}),{code:'SAVE_PENDING',outcomeUnknown:true});
  await nextTurn();
  assert.equal(submitted,1);
  t.mock.timers.tick(55_000);
  await write;
  assert.deepEqual(g.queuedByUrl(link,queueId,false),{state:'dispatched',ahead:0});
  assert.equal((await journal.pending()).count,0);
  await assert.rejects(journal.assertManagementReady(),{code:'RECOVERY_REQUIRED'});
  let closed = false;
  const shutdown = g.shutdown().then(()=>{closed=true;});
  await nextTurn();
  assert(!closed);
  release();
  await shutdown;
  assert.equal((await g.pendingReviews()).count,1);
  assert.equal(submitted,1);
});

test('a browser batch reports a stall through MCP and a dry run leaves the reset notice for the next script', async t => {
  let saved = before, scripts = 0;
  const g = gateway({writeMode:'browser',snapshot:async()=>saved,submit:unexpected}, {
    open:async()=>({content:[]}),
    async execute() {
      if (++scripts === 1) {
        saved = structuredClone(before);
        saved.objects[id].name = 'New';
        saved.revn++;
        Object.assign(this,{stalled:true});
      }
      return {content:[{type:'text',text:'{"result":{"ids":{}}}'}],_meta:{saveState:'confirmed'}};
    },
    async close() { Object.assign(this,{stalled:false}); },
  });
  t.after(()=>g.shutdown());
  const {documentHandle} = await g.open(link);
  const client = await connect(t,g);
  const apply = (dryRun:boolean) => client.callTool({name:'apply_changes',arguments:{...input,dryRun}});
  const execute = () => client.callTool({name:'execute_code',arguments:{documentHandle,code:'return 1;'}});
  assert.deepEqual((await apply(false))._meta,{saveState:'confirmed',editorStalled:true});
  const plan = await apply(true);
  assert(!plan.isError && !plan._meta);
  assert.equal(scripts,1);
  assert.equal((await execute())._meta?.pluginStorageReset,true);
  assert.equal((await execute())._meta?.pluginStorageReset,undefined);
});

test('open and apply can cancel while the previous file worker is closing', { timeout: 5000 }, async t => {
  let release!: () => void;
  const closing = new Promise<void>(resolve => { release = resolve; });
  const g = gateway({ writeMode: 'auto', snapshot: unexpected, submit: unexpected }, { close: () => closing });
  t.after(async () => { release(); await g.shutdown(); });
  await g.read(link); // No handle remains, so the worker starts closing.
  const caller = new AbortController();
  const cancelled = Promise.all([
    assert.rejects(g.open(link, caller.signal), { code: 'CANCELLED' }),
    assert.rejects(g.apply!(input, caller.signal), { code: 'CANCELLED' }),
  ]);
  caller.abort();
  await Promise.race([cancelled, nextTurn().then(() => assert.fail('cancellation waited for cleanup'))]);
});

test('queue admission, inspection and cancellation by URL stay scoped to the client before dispatch', async t => {
  let release!: () => void, start!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { start = resolve; });
  let submissions = 0;
  const g = gateway({
    writeMode: 'auto',
    snapshot: async () => {
      const value = structuredClone(before);
      if (submissions) { value.objects[id].name = 'New'; value.revn++; }
      return value;
    },
    submit: async () => { submissions++; start(); await hold; },
  });
  t.after(async () => { release(); await g.shutdown(); });
  const firstId = randomUUID(), nextId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const first = g.apply!({ ...input, queueId: firstId });
  await started;
  assert.throws(() => g.queuedByUrl(link, firstId, true), { code: 'ALREADY_DISPATCHED' });
  const next = assert.rejects(g.apply!({ ...input, queueId: nextId.toUpperCase() }), {code:'CANCELLED'});
  assert.deepEqual(g.queuedByUrl(link, nextId, false), { state: 'waiting', ahead: 1 });
  clientContext.run('other', () => {
    assert.deepEqual(g.queuedByUrl(link, nextId, false), { state: 'absent', ahead: 0 });
    assert.throws(() => g.queuedByUrl(link, nextId, true), { code: 'NOT_QUEUED' });
  });
  await assert.rejects(g.apply!({ ...input, queueId: nextId }), { code: 'ALREADY_QUEUED' });
  // Clients can pass the same uppercase UUID they used when submitting the batch.
  const client = await connect(t,g);
  const result = await client.callTool({ name: 'queued_edit',
    arguments: { url: link, queueId: nextId.toUpperCase(), cancel: true } });
  assert.deepEqual(result.content, [{ type: 'text', text: '{"cancelled":true}' }]);
  const abort = new AbortController();
  const cancelled = g.apply!(input, abort.signal);
  abort.abort();
  const pending = [next, assert.rejects(cancelled, { code: 'CANCELLED' })];
  release();
  await Promise.all([first, ...pending]);
  assert.equal(submissions, 1);
  assert.equal((await g.pendingReviews()).count, 0);
});

test('uncertain backend, missing verification or partial plugin results pause later work across restart without replay', async t => {
  for (const failure of ['lost', 'readback', 'plugin']) {
    const dir = await mkdtemp(join(tmpdir(), 'penpot-change-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    let submissions = 0, scripts = 0;
    const records: Record<string, unknown>[] = [];
    const make = () => gateway({
      writeMode: failure === 'plugin' ? 'browser' : 'auto',
      snapshot: async () => before,
      submit: async () => {
        submissions++;
        if (failure === 'lost') throw new Error('lost');
      },
    }, { execute: async () => {
      scripts++;
      return { isError: true, content: [{ type: 'text', text: 'Partial script failure' }] };
    } }, new RecoveryJournal(site, dir), new Diagnostics(record => records.push(record)));
    const g = make();
    const [first, second] = [g.apply!(input), g.apply!(input)];
    await Promise.all([
      assert.rejects(first, { code: 'SAVE_UNCONFIRMED', outcomeUnknown: true }),
      assert.rejects(second, { code: 'RECOVERY_REQUIRED' }),
    ]);
    await g.shutdown();
    const restarted = make();
    await assert.rejects(restarted.apply!(input), { code: 'RECOVERY_REQUIRED' });
    await assert.rejects(restarted.exportSavedFill(link, id), { code: 'RECOVERY_REQUIRED' });
    assert.equal((await restarted.pendingReviews()).count, 1);
    assert((await restarted.read(link))._meta?.recovery);
    assert.equal(scripts, failure === 'plugin' ? 1 : 0);
    assert.equal(submissions + scripts, 1);
    const trace = records.find(r => r.errorCode === 'SAVE_UNCONFIRMED')!;
    assert.equal(trace.route, failure === 'plugin' ? 'browser' : 'browserless');
    assert.equal(trace.verified, failure === 'readback' ? false : undefined);
    assert(!JSON.stringify(records).includes(id));
    await restarted.shutdown();
  }
});

test('known refusals do not block a later plan, and activation races do not dispatch a script', async () => {
  let snapshots = 0;
  const g = gateway({
    writeMode: 'auto',
    snapshot: async () => ++snapshots === 3 ? { ...before, snapshotId: '9'.repeat(64) } : before,
    submit: async () => { throw new GatewayError('EDIT_DENIED', 'Denied'); },
  });
  try {
    await assert.rejects(g.apply!({ ...input, url: 'https://other.example/' }), { code: 'SITE_NOT_ALLOWED' });
    await assert.rejects(g.apply!({ ...input, url: link + '&page-id=' + before.pageId, pageId: randomUUID() }), { code: 'INVALID_PAGE' });
    await assert.rejects(g.apply!(input), { code: 'EDIT_DENIED' });
    await assert.rejects(g.apply!({ ...input, mode: 'browser' }), { code: 'WRITE_CONFLICT' });
    assert((await g.apply!({ ...input, dryRun: true })).dryRun);
    assert.equal((await g.pendingReviews()).count, 0);
  } finally { await g.shutdown(); }
});

test('batch references require an earlier board and a local main component, with browser-only layout', () => {
  const row = { ...create, type: 'create_board', tempId: '$row', direction: 'row' };
  const title = { type: 'create_text', tempId: '$label', name: 'Title', text: 'Welcome', fontSize: 18,
    x: 0, y: 0, parentId: '$row' };
  const group = plan([row, title, { type: 'set_text', id: '$label', text: 'Updated' },
    { type: 'set_flex_gap', id: '$row', columnGap: 16 }]);
  assert.equal(group.route, 'browser');
  assert.equal(group.patches[0].columnGap, 16);
  assert.equal(group.patches[1].text, 'Updated');
  assert.throws(() => directChanges(group));
  for (const ops of [[title, row], [create, { ...title, parentId: '$chip' }],
    [row, title, { type: 'set_fill', id: '$label', color: '#000000' }],
    [{ ...row, direction: undefined }, { type: 'set_flex_gap', id: '$row', rowGap: 10 }]])
    assert.throws(() => plan(ops), { code: 'INVALID_CHANGE' });
  const instance = { type: 'create_instance', x: 10, y: 0, name: 'Copy', tempId: '$copy', mainId: board };
  assert.throws(() => plan([instance]), { code: 'INVALID_CHANGE' });
  const file = structuredClone(before);
  Object.assign(file.objects[board], { mainInstance: true, componentId: randomUUID(), componentFile: file.fileId });
  assert.equal(planBatch(parse([instance]), file, false, false).route, 'browser');
  file.objects[board].componentFile = randomUUID();
  assert.throws(() => planBatch(parse([instance]), file, false, false), { code: 'INVALID_CHANGE' });
});

function propertyPage() {
  const state = structuredClone(before);
  const paint = [{ fillColor: '#123456', fillOpacity: 1 }];
  state.objects[rootId].shapes = [board];
  state.objects[board] = { id: board, type: 'frame', name: 'Row', fills: paint, parentId: rootId,
    frameId: rootId, shapes: [text, id], layout: 'flex', layoutGap: { columnGap: 8, rowGap: 0 } };
  state.objects[id] = { id, name: 'Icon', type: 'circle', fills: paint, parentId: board,
    frameId: board, constraintsH: 'left', constraintsV: 'top', x: 12, y: 4 };
  state.objects[text] = { id: text, type: 'text', name: 'Caption', parentId: board, frameId: board,
    positionData: [{ text: 'Content', width: 50 }] };
  return state;
}

const paint = { type: 'set_fill', id, color: '#55BB22' };
const properties = parse([rename, paint, { ...rename, id: text }, { ...paint, id: board }, { ...rename, name: 'Icon 2' }]);

test('property edits preserve geometry, text data, sibling order and all unrequested fields', () => {
  const initial = propertyPage();
  const batch = planBatch(properties, initial, false, false);
  assert.equal(batch.route, 'browserless');
  assert.equal(batch.reason, 'layer_properties');
  const { changes } = directChanges(batch);
  assert.equal(changes.length, 3);
  const after = structuredClone(initial);
  after.revn++;
  for (const item of changes) {
    assert(item.type === 'mod-obj');
    for (const op of item.operations) after.objects[item.id][op.attr] = op.val;
  }
  assert.equal(after.objects[id].name, 'Icon 2');
  assert.equal(after.objects[text].name, rename.name);
  assert.deepEqual(after.objects[board].fills, [{ fillColor: '#55bb22', fillOpacity: 1 }]);
  assert.deepEqual(verifyBatch(initial, after, batch, {}), [id, text, board]);
  for (const [key, change] of [[board, { shapes: [id, text] }], [board, { layout: 'grid' }], [id, { x: 9 }],
    [id, { fills: [{ fillColor: '#55bb22', fillOpacity: 1, fillColorRefId: id }] }],
    [text, { positionData: [] }], [rootId, { shapes: [] }]] as const) {
    const damaged = structuredClone(after);
    Object.assign(damaged.objects[key], change);
    assert.throws(() => verifyBatch(initial, damaged, batch, {}), { code: 'SAVE_UNCONFIRMED' });
  }
});

test('direct property updates require a verified root or one ordinary board and a plain paint', () => {
  for (const layout of [undefined, 'flex']) for (const type of ['rect', 'path', 'circle']) {
    const state = propertyPage();
    state.objects[board].layout = layout;
    state.objects[id].type = type;
    assert.equal(planBatch(properties, state, false, false).route, 'browserless');
    state.objects[id].parentId = state.objects[id].frameId = rootId;
    state.objects[id].constraintsH = state.objects[id].constraintsV = undefined;
    state.objects[board].shapes = [text];
    state.objects[rootId].shapes = [board, id];
    assert.equal(planBatch(properties, state, false, false).route, 'browserless');
  }
  const fallback = (key: string, extra: object) => {
    const state = propertyPage();
    Object.assign(state.objects[key], extra);
    const children = parse([paint, { ...rename, id: text }]);
    assert.equal(planBatch(children, state, false, false).route, 'browser');
    assert.throws(() => planBatch({ ...children, mode: 'browserless' }, state, false, false),
      { code: 'BROWSER_REQUIRED', outcomeUnknown: false });
  };
  for (const key of [id, board]) {
    for (const field of ['componentId', 'componentFile', 'mainInstance', 'shapeRef', 'componentRoot', 'appliedTokens',
      'remoteSynced', 'touched', 'maskedGroup', 'variantId', 'variantContainer', 'flipX', 'rotation'])
      fallback(key, { [field]: true });
  }
  for (const extra of [{ type: 'group' }, { layout: 'grid' }, { parentId: id }, { blocked: true },
    { shapes: [id] }, { shapes: [id, id, text] }]) fallback(board, extra);
  for (const fills of [[], [{ fillColor: '#123456', fillColorRefId: board }], [{ fillImage: {} }],
    [{ fillColorGradient: {} }], [{ fillColor: '#123456' }, { fillColor: '#123456' }]]) fallback(id, { fills });
  fallback(rootId, { shapes: [] });
  fallback(id, { frameId: rootId });
  for (const edit of [{ type: 'set_text', id: text, text: 'Other' }, { type: 'set_flex_gap', id: board, columnGap: 1 }])
    assert.equal(planBatch(parse([...properties.operations, edit]), propertyPage(), false, false).route, 'browser');
});

test('plugin preflight uses one lookup per target, supports older pages and stops before writing if missing', () => {
  const run = new Function('penpot', 'penpotUtils', pluginCode(plan([rename, { ...rename, id: text }])));
  for (const native of [true, false]) {
    const shapes = new Map<string, {id: string; name: string}>([[id, { id, name: 'old' }], [text, { id: text, name: 'old' }]]);
    const calls: string[] = [];
    const lookup = (key: string) => { calls.push(key); return shapes.get(key); };
    const plugin = { currentPage: native ? { getShapeById: lookup } : {} };
    const utils = { findShapeById: native ? () => assert.fail('unexpected scan') : lookup };
    assert.deepEqual(run(plugin, utils), { ids: {} });
    assert.deepEqual(calls, [id, text]);
    assert.equal(shapes.get(text)?.name, rename.name);
    shapes.delete(text);
    shapes.get(id)!.name = 'unchanged';
    assert.deepEqual(run(plugin, utils), { conflict: true });
    assert.equal(shapes.get(id)?.name, 'unchanged');
  }
});

const panel = { ...create, type: 'create_board', tempId: '$panel', x: 720, y: 90, width: 96, height: 580 };
const child = { ...create, parentId: '$panel' };
function simulateAdds(initial: Snapshot, batch: ReturnType<typeof plan>) {
  const { changes, tempIdToRealId: ids } = directChanges(batch);
  const after = structuredClone(initial);
  after.revn++;
  for (const change of changes) {
    if (change.type === 'add-obj') {
      const { obj, id, parentId, frameId } = change;
      assert.equal(parentId, obj.parentId);
      assert.equal(frameId, obj.frameId);
      after.objects[id] = structuredClone(obj);
      (after.objects[parentId].shapes as string[]).push(id);
    } else {
      for (const op of change.operations) after.objects[change.id][op.attr] = op.val;
    }
  }
  return { after, ids };
}

test('fixed boards preserve plugin bounds, parent links, sibling order and final coalesced fields', () => {
  const initial = propertyPage();
  delete initial.objects[board].layout;
  delete initial.objects[board].layoutGap;
  const batch = planBatch(parse([panel, child, { ...create, tempId: '$badge', parentId: board },
    { ...child, tempId: '$extra', x: -19.25, width: 303.5 }, { ...rename, id: board },
    { ...paint, id: '$panel' }, { ...rename, id: '$chip' }]), initial, false, false);
  assert.equal(batch.reason, 'fixed_boards');
  const { after, ids } = simulateAdds(initial, batch);
  const frame = after.objects[ids.$panel], box = after.objects[ids.$chip];
  assert.equal(frame.type, 'frame');
  assert.equal(frame.hideFillOnExport, false);
  assert.equal(frame.height, 580.0000190734863);
  assert.deepEqual(frame.shapes, [ids.$chip, ids.$extra]);
  assert.deepEqual(after.objects[board].shapes, [text, id, ids.$badge]);
  assert.equal(box.constraintsH, 'left');
  assert.equal(box.constraintsV, 'top');
  assert.equal(box.name, rename.name);
  assert.deepEqual(verifyBatch(initial, after, batch, ids), [ids.$panel, ids.$chip, ids.$badge, ids.$extra, board]);
  for (const [target, diff] of [[ids.$panel, { shapes: [ids.$extra, ids.$chip] }], [ids.$panel, { hideFillOnExport: true }],
    [board, { shapes: [text, id, ids.$badge, ids.$badge] }], [ids.$chip, { frameId: board }], [ids.$chip, { constraintsH: 'right' }],
    [ids.$extra, { points: [] }], [ids.$extra, { selrect: {} }], [rootId, { shapes: [ids.$panel, board] }]] as const) {
    const bad = structuredClone(after);
    Object.assign(bad.objects[target], diff);
    assert.throws(() => verifyBatch(initial, bad, batch, ids), { code: 'SAVE_UNCONFIRMED' });
  }
});

test('fixed placement rejects ambiguous resize and dependent existing boards before dispatch', () => {
  for (const extra of [{ layout: 'flex' }, { rotation: 30 }, { flipY: true }, { appliedTokens: {} },
    { transform: { a: 2 } }, { maskedGroup: true }, { shapes: [text, text] }, { frameId: id }]) {
    const file = propertyPage();
    Object.assign(file.objects[board], { layout: undefined }, extra);
    const batch = parse([panel, { ...child, parentId: board }]);
    assert.equal(planBatch(batch, file, false, false).route, 'browser');
    assert.throws(() => planBatch({ ...batch, mode: 'browserless' }, file, false, false), { code: 'BROWSER_REQUIRED' });
  }
  for (const bad of [{ width: 100.005 }, { width: 99999, x: 412543 }])
    assert.equal(plan([{ ...panel, ...bad }, child]).route, 'browser');
  assert.equal(plan([{ ...panel, width: 100, height: 100 }]).route, 'browserless');
});

test('fresh row and column place children in forward order while persisting each paint stack in reverse', () => {
  const row = { ...panel, tempId: '$row', width: 260, height: 64, direction: 'row' };
  const col = { ...panel, tempId: '$col', direction: 'column' };
  const gap = { type: 'set_flex_gap', id: '$row', columnGap: 3 };
  const batch = plan([row, gap, { ...create, parentId: '$row' }, col,
    { ...create, parentId: '$col', tempId: '$a' }, { ...create, parentId: '$row', tempId: '$second' },
    { ...create, parentId: '$col', tempId: '$b' }, { ...gap, columnGap: 12 }, { ...gap, id: '$col', rowGap: 9 }]);
  assert.equal(batch.reason, 'new_flex_boards');
  const { after, ids } = simulateAdds(before, batch);
  const { $row, $col, $chip, $second, $a, $b } = ids;
  assert.deepEqual(verifyBatch(before, after, batch, ids), [$row, $chip, $col, $a, $second, $b]);
  assert.deepEqual(after.objects[$row].shapes, [$second, $chip]);
  assert.deepEqual(after.objects[$col].shapes, [$b, $a]);
  assert.deepEqual(after.objects[$row].layoutGap, { columnGap: 12, rowGap: 0 });
  for (const [key, x, y] of [[$chip, 720, 90], [$second, 812, 90], [$a, 720, 90], [$b, 720, 119]] as const) {
    const obj = after.objects[key];
    assert(Math.abs(Number(obj.x) - x) < .001 && Math.abs(Number(obj.y) - y) < .001);
    assert.deepEqual((obj.points as object[])[0], { x: obj.x, y: obj.y });
  }
  for (const [key, diff] of [[$row, { shapes: [$chip, $second] }], [$col, { layoutPadding: {} }],
    [$chip, { x: 722 }], [$b, { y: 90 }], [$b, { points: [] }]] as const) {
    const bad = structuredClone(after);
    Object.assign(bad.objects[key], diff);
    assert.throws(() => verifyBatch(before, bad, batch, ids), { code: 'SAVE_UNCONFIRMED' });
  }
  const empty = plan([row]);
  const saved = simulateAdds(before, empty);
  assert.deepEqual(saved.after.objects[saved.ids.$row].layoutGap, { rowGap: 0, columnGap: 0 });
  verifyBatch(before, saved.after, empty, saved.ids);
});

test('Flex refuses overflow, large translations, existing layout writes and mixed unsupported children', () => {
  const row = { ...panel, direction: 'row' };
  for (const ops of [[row, child, { ...child, tempId: '$second' }], [row, { ...child, height: 600 }],
    [{ ...row, x: 5000 }, child], [row, { ...child, x: -5000 }],
    [row, { ...child, parentId: board }], [row, { type: 'set_flex_gap', id: board, columnGap: 3 }],
    [row, { type: 'create_text', tempId: '$text', name: 'Title', x: 1, y: 2, text: 'T', fontSize: 20, parentId: '$panel' }]]) {
    const file = propertyPage(), batch = parse(ops);
    assert.equal(planBatch(batch, file, false, false).route, 'browser');
    assert.throws(() => planBatch({ ...batch, mode: 'browserless' }, file, false, false), { code: 'BROWSER_REQUIRED' });
  }
});

test('float32 projections and anchor advances reproduce a distant column through the last child', () => {
  const col = { ...panel, x: 1600, y: -3420, width: 160, height: 610, direction: 'column' };
  const cells = Array.from({ length: 12 }, (_, i) => ({ ...child, tempId: '$r' + i,
    x: 0, y: 530, width: 16 + (i % 6) * 4, height: 16 + (i % 5) * 6 }));
  const gap = { type: 'set_flex_gap', id: '$panel', rowGap: 4 };
  const batch = plan([col, gap, ...cells]);
  assert.equal(batch.route, 'browserless');
  const { after, ids } = simulateAdds(before, batch);
  // Coordinates captured from the 2.20.0 plugin. Summing requested heights
  // misses the last Y by 0.001953125 px even though the PNGs are identical.
  assert.equal(after.objects[ids.$r0].y, -3419.9995014071465);
  assert.equal(after.objects[ids.$r11].y, -3079.9978094697);
  verifyBatch(before, after, batch, ids);
});

test('fractional resize preserves both transformed corners and the independently centered selection rectangle', () => {
  const batch = plan([panel, { ...child, x: 1.1, y: 20.9, width: 105.2, height: 30.1 }]);
  const { after, ids } = simulateAdds(before, batch);
  const box = after.objects[ids.$chip];
  assert.deepEqual((box.points as object[])[0], { x: 1.1000000506639482, y: 20.900000321865082 });
  assert.equal(box.x, 1.100000050663951);
  assert.equal(box.y, 20.900000321865086);
  assert.equal(box.width, 105.2000045776367);
  assert.equal(box.height, 30.099999904632572);
  verifyBatch(before, after, batch, ids);
});
