import { AsyncLocalStorage } from 'node:async_hooks';
import { currentClient } from './access.js';
import { GatewayError } from './errors.js';

// The request signal controls admission only. A dispatched edit, its save and
// its verification must finish even after the MCP transport disappears.
export const requestSignal = new AsyncLocalStorage<AbortSignal>();

// Only the client reply has a soft deadline. Acknowledging a slow save
// must never release the FIFO, clear a write intent or start a second edit.
export class WriteReply {
  pending = false;
  constructor(private readonly deadline: number, readonly send: (error: GatewayError) => void) {}

  async confirming<T>(task: () => Promise<T>): Promise<T> {
    if (this.pending) return task();
    const timer = setTimeout(() => {
      this.pending = true;
      this.send(new GatewayError('SAVE_PENDING',
        'The write was dispatched. Save verification continues. Do not resend. Use read_document to check the saved data and any recovery notice.', true));
    }, Math.max(1, Math.ceil(this.deadline - performance.now())));
    try { return await task(); }
    finally { clearTimeout(timer); }
  }
}

export class QueueWait {
  private readonly controller = new AbortController();
  readonly signal: AbortSignal;
  private readonly deadline: number;
  private readonly timer: NodeJS.Timeout;
  constructor(timeoutMs: number, caller = requestSignal.getStore()) {
    this.signal = caller ? AbortSignal.any([caller, this.controller.signal]) : this.controller.signal;
    this.deadline = performance.now() + timeoutMs;
    this.timer = setTimeout(() => this.controller.abort('timeout'), timeoutMs);
  }
  cancel() { this.controller.abort(); }
  finish() { clearTimeout(this.timer); }
  check() {
    if (this.controller.signal.reason === 'timeout' || performance.now() >= this.deadline)
      throw new GatewayError('QUEUE_TIMEOUT', 'The queue wait expired before dispatch. No requested work ran.');
    if (this.signal.aborted) throw new GatewayError('CANCELLED', 'Cancelled before dispatch.');
  }
  // Only race waits for shared work, never the operation that owns it.
  async until<T>(wait: () => Promise<T>) {
    this.check();
    let abort!: () => void;
    const stop = new Promise<never>((_, reject) => {
      abort = () => {
        try { this.check(); } catch (error) { reject(error); }
      };
      this.signal.addEventListener('abort', abort, {once:true});
    });
    try { return await Promise.race([wait(), stop]); }
    finally { this.signal.removeEventListener('abort', abort); }
  }
}

export interface QueuedEdit {
  wait?: QueueWait;
  state: 'waiting' | 'dispatched' | 'cancelled';
  id?: string;
  owner?: string;
  signal?: AbortSignal;
}

export interface ExecuteOptions {
  expectedSnapshotId?: string;
  queueId?: string;
  scope?: 'file' | 'management';
  signal?: AbortSignal;
}

interface Writer { drainEditor(readDeadline?: number): Promise<void> }

/** Shared by every client editor of one file. Slots are acquired only at the front. */
export class FileQueue {
  constructor(readonly timeoutMs = 120_000) {}
  private dirty?: Writer;
  defer(editor: Writer) {
    this.dirty = editor;
  }
  saved(editor: Writer) {
    if (this.dirty === editor) this.dirty = undefined;
  }
  async switchTo(editor: Writer, readDeadline?: number) {
    if (this.dirty && this.dirty !== editor) await this.dirty.drainEditor(readDeadline);
  }

  private readonly jobs = new Map<QueuedEdit, () => void>();
  private readonly drained = new Set<() => void>();
  get size() {
    return this.jobs.size;
  }
  settled() {
    if (!this.jobs.size) return Promise.resolve();
    return new Promise<void>(resolve => this.drained.add(resolve));
  }

  status(queueId: string) {
    let ahead = 0;
    for (const job of this.jobs.keys()) {
      if (job.id === queueId && job.owner === currentClient()) return { state: job.state, ahead };
      if (job.state !== 'cancelled') ahead++;
    }
    return { state: 'absent', ahead: 0 };
  }

  cancel(queueId: string) {
    for (const job of this.jobs.keys()) {
      if (job.id !== queueId || job.owner !== currentClient()) continue;
      if (job.state === 'dispatched')
        throw new GatewayError(
          'ALREADY_DISPATCHED',
          'The operation has started. Wait for its result. Do not resend it.'
        );
      job.state = 'cancelled';
      job.wait?.cancel();
      return { cancelled: true };
    }
    throw new GatewayError(
      'NOT_QUEUED',
      'This request is no longer queued. Check its result before submitting a new edit.'
    );
  }

  async enqueue<T>(task: () => Promise<T>, job: QueuedEdit = { state: 'waiting' }): Promise<T> {
    let start!: () => void;
    const ready = new Promise<void>(resolve => { start = resolve; });
    this.jobs.set(job, start);
    if (this.jobs.size === 1) start();
    try {
      // A cancelled waiter is unlinked immediately. The next job still waits
      // for the owner to leave, and keeps its own async credential context.
      if (job.wait) await job.wait.until(() => ready);
      else await ready;
      job.wait?.check();
      return await task();
    } finally {
      const first = this.jobs.keys().next().value === job;
      this.jobs.delete(job);
      if (first) this.jobs.values().next().value?.();
      if (!this.jobs.size) {
        for (const resolve of this.drained) resolve();
        this.drained.clear();
      }
    }
  }
}

export function checkCancelled(job: QueuedEdit) {
  if (job.state === 'cancelled' || job.signal?.aborted)
    throw new GatewayError('CANCELLED', 'Cancelled while waiting. The script did not run.');
}
