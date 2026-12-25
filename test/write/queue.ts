import assert from 'node:assert/strict';
import { FileQueue } from '../../src/file-queue.js';
import type { Change, Snapshot, TestFile } from './fixture.js';

export type Plan = (before: Snapshot) => {
  changes: Change[];
  verify: (after: Snapshot) => void;
};

// Experiment only. Recompute each edit inside the same FIFO as its saved readback.
// A plan based on an earlier read must also supply that version. This is not a
// compare-and-swap against humans, another process or another gateway.
export class WriteTrial {
  private readonly queues = new Map<string, FileQueue>();
  private readonly uncertain = new Set<string>();

  run(file: TestFile, plan: Plan, expected?: Pick<Snapshot, 'vern' | 'revn'>) {
    const { fileId } = file.target;
    let queue = this.queues.get(fileId);
    if (!queue) this.queues.set(fileId, queue = new FileQueue());
    const submitted = performance.now();
    return queue.enqueue(async () => {
      assert(!this.uncertain.has(fileId), 'Unconfirmed write. Stop this trial without replay.');
      const start = performance.now();
      const before = await file.read();
      if (expected && (before.vern !== expected.vern || before.revn !== expected.revn)) {
        throw new Error('Stale plan');
      }
      const { changes, verify } = plan(before);
      assert(changes.length);
      const dispatch = performance.now();
      // Leave the file blocked on lost response, partial rejection or failed verification.
      this.uncertain.add(fileId);
      await file.commit(before, changes);
      const saved = performance.now();
      const after = await file.read();
      assert.equal(after.vern, before.vern);
      assert.equal(after.revn, before.revn + 1);
      assert.equal(after.pageId, before.pageId);
      verify(after);
      this.uncertain.delete(fileId);
      return {
        queueMs: start - submitted, prepareMs: dispatch - start,
        commitMs: saved - dispatch, verifyMs: performance.now() - saved,
      };
    });
  }
}

export function modify(id: string, attrs: Record<string, unknown>): Change {
  return { type: 'mod-obj', id,
    operations: Object.entries(attrs).map(([attr, val]) => ({ type: 'set', attr, val })) };
}
