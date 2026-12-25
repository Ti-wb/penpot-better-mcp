import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { batchSchema, directChanges, planBatch, rootId, verifyBatch, type Snapshot } from '../src/changes.js';
import { loadConfig } from '../src/config.js';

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
