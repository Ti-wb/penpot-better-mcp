import assert from 'node:assert/strict';
import { clientContext, currentClient } from '../../src/access.js';
import { isolatedTeam, root, type TestFile } from './fixture.js';
import { modify, WriteTrial, type Plan } from './queue.js';
import { addBoxes, fill, red } from './rectangles.js';
import { writeReport } from '../support.js';

// Concurrent agent tasks share one Penpot account and one in-process scheduler.
const team = await isolatedTeam();
const writer = new WriteTrial();
const run = (agent: string, file: TestFile, plan: Plan) =>
  clientContext.run(agent, () => writer.run(file, plan));
const append: Plan = ({ objects }) => {
  const id = objects[root].shapes![0];
  const name = objects[id].name + '/' + currentClient();
  return {
    changes: [modify(id, { name })],
    verify: after => assert.equal(after.objects[id].name, name),
  };
};

try {
  const a = await team.createFile(), b = await team.createFile();
  // Both first reads must start before either is released. A global lock would time out.
  let release!: () => void;
  let timeout: NodeJS.Timeout;
  const barrier = new Promise<void>((resolve, reject) => {
    release = resolve;
    timeout = setTimeout(() => reject(Error('Independent files blocked')), 5000);
  });
  let readers = 0;
  const gate = (file: TestFile) => ({
    ...file,
    async read() {
      if (++readers === 2) release();
      await barrier;
      return file.read();
    },
  });
  try {
    await Promise.all([run('A', gate(a), addBoxes(1)), run('B', gate(b), addBoxes(1))]);
  } finally {
    clearTimeout(timeout!);
  }
  const stale = await a.read();
  const id = stale.objects[root].shapes![0];
  const agents = Array.from({ length: 24 }, (_, i) => 'agent' + (i % 8));
  const start = performance.now();
  const jobs = agents.map(agent => run(agent, a, append));
  const other = run('color', a, () => ({
    changes: [modify(id, { fills: fill(red) })],
    verify: after => assert.deepEqual(after.objects[id].fills, fill(red)),
  }));
  const outdated = writer.run(a, () => assert.fail('A stale plan ran'), stale);
  const staleCheck = assert.rejects(outdated, /Stale plan/);
  const last = run('final', a, append);
  await Promise.all([...jobs, other, staleCheck, last]);
  const elapsedMs = Math.round(performance.now() - start);
  const saved = await a.read();
  assert.equal(saved.revn, stale.revn + 26);
  assert.equal(saved.objects[id].name, ['Box 0', ...agents, 'final'].join('/'));
  assert.deepEqual(saved.objects[id].fills, fill(red));

  // Lose the response AFTER the real write. No retries or later edits on this file.
  const lost = run('lost', {
    ...a,
    async commit(before, changes) {
      await a.commit(before, changes);
      throw Error('Lost acknowledgement');
    },
  }, append);
  const blocked = run('next', a, append);
  await Promise.all([
    assert.rejects(lost, /Lost acknowledgement/),
    assert.rejects(blocked, /Unconfirmed write/),
    run('independent', b, append),
  ]);
  const recovered = await a.read();
  assert.equal(recovered.objects[id].name, saved.objects[id].name + '/lost');
  assert.equal(recovered.revn, saved.revn + 1);
  const second = await b.read();
  assert.equal(second.objects[second.objects[root].shapes![0]].name, 'Box 0/independent');
  const report = { at: new Date().toISOString(), sameFile: { agents: 8, appends: 24, verifiedWrites: 26,
    staleRejected: 1, elapsedMs }, parallelFiles: 2, lostAckWrites: 1, blockedAfterLostAck: 1 };
  await writeReport('write-agents.json', report);
  console.log('PASS', report);
} finally {
  await team.cleanup();
}
