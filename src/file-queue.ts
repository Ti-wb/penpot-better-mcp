import { GatewayError } from './errors.js';

export interface QueuedEdit {
  state: 'waiting' | 'dispatched' | 'cancelled';
  id?: string;
  signal?: AbortSignal;
}

export interface ExecuteOptions {
  expectedSnapshotId?: string;
  queueId?: string;
  scope?: 'file' | 'management';
  signal?: AbortSignal;
}

/** Shared by every client editor of one file. Slots are acquired only at the front. */
export class FileQueue {
  private tail: Promise<void> = Promise.resolve();
  private readonly jobs = new Set<QueuedEdit>();
  get size() { return this.jobs.size; }

  status(queueId: string) {
    let ahead = 0;
    for (const job of this.jobs) {
      if (job.id === queueId) return { state:job.state, ahead };
      if (job.state !== 'cancelled') ahead++;
    }
    return {state:'absent', ahead:0};
  }

  cancel(queueId: string) {
    for (const job of this.jobs) {
      if (job.id !== queueId) continue;
      if (job.state === 'dispatched') throw new GatewayError('ALREADY_DISPATCHED','The operation has started. Wait for its result. Do not resend it.');
      job.state = 'cancelled';
      return {cancelled:true};
    }
    throw new GatewayError('NOT_QUEUED','This request is no longer queued. Check its result before submitting a new edit.');
  }

  enqueue<T>(task: () => Promise<T>, job: QueuedEdit = {state:'waiting'}): Promise<T> {
    this.jobs.add(job);
    const result = this.tail.then(task).finally(()=>{this.jobs.delete(job);});
    this.tail = result.then(()=>{},()=>{});
    return result;
  }
}

export function checkCancelled(job: QueuedEdit) {
  if (job.state === 'cancelled' || job.signal?.aborted)
    throw new GatewayError('CANCELLED','Cancelled while waiting. The script did not run.');
}
