import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { batchSchema, directChanges, planBatch, rootId, verifyBatch, type Snapshot } from '../src/changes.js';
import { loadConfig } from '../src/config.js';
import { clientContext } from '../src/access.js';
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
function gateway(changes: ChangeStore, adapter: Partial<DesignAdapter> = {}, journal?: RecoveryJournal) {
  return new Gateway(() => ({
    hasResources: false, open: unexpected, openPage: unexpected, execute: unexpected, flush: unexpected,
    documentation: unexpected, exportShape: unexpected, flushPending: async () => {}, release() {}, close: async () => {},
    ...adapter,
  }), site, 60000, undefined, 1, { changes, clear() {}, read: async () => ({
    content: [{ type: 'text', text: JSON.stringify({ snapshotId: before.snapshotId }) }],
  }) }, journal);
}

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
  const firstId = randomUUID(), nextId = randomUUID();
  const first = g.apply!({ ...input, queueId: firstId });
  await started;
  assert.throws(() => g.queuedByUrl(link, firstId, true), { code: 'ALREADY_DISPATCHED' });
  const next = g.apply!({ ...input, queueId: nextId });
  assert.deepEqual(g.queuedByUrl(link, nextId, false), { state: 'waiting', ahead: 1 });
  clientContext.run('other', () => {
    assert.deepEqual(g.queuedByUrl(link, nextId, false), { state: 'absent', ahead: 0 });
    assert.throws(() => g.queuedByUrl(link, nextId, true), { code: 'NOT_QUEUED' });
  });
  await assert.rejects(g.apply!({ ...input, queueId: nextId }), { code: 'ALREADY_QUEUED' });
  assert.deepEqual(g.queuedByUrl(link, nextId, true), { cancelled: true });
  const abort = new AbortController();
  const cancelled = g.apply!(input, abort.signal);
  abort.abort();
  const pending = [next, cancelled].map(r => assert.rejects(r, { code: 'CANCELLED' }));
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
    } }, new RecoveryJournal(site, dir));
    const g = make();
    const [first, second] = [g.apply!(input), g.apply!(input)];
    await Promise.all([
      assert.rejects(first, { code: 'SAVE_UNCONFIRMED', outcomeUnknown: true }),
      assert.rejects(second, { code: 'RECOVERY_REQUIRED' }),
    ]);
    await g.shutdown();
    const restarted = make();
    await assert.rejects(restarted.apply!(input), { code: 'RECOVERY_REQUIRED' });
    assert.equal((await restarted.pendingReviews()).count, 1);
    assert((await restarted.read(link))._meta?.recovery);
    assert.equal(scripts, failure === 'plugin' ? 1 : 0);
    assert.equal(submissions + scripts, 1);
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
