import type { QueueWait } from './file-queue.js';
import { randomUUID } from 'node:crypto';
import { Diagnostics, type Operation } from './diagnostics.js';
import { GatewayError } from './errors.js';

export interface WorkerScheduler {
  readonly id: string;
  run<T>(operation: Operation, task: () => Promise<T>, wait?: QueueWait): Promise<T>;
  checkRestart(): void;
  close(task: () => Promise<void>): Promise<void>;
  closed(): void;
}
interface Slot { id: string; busy: boolean; used: number; close: () => Promise<void>; hasResources: () => boolean; closing?: Promise<void>; }
interface Waiter { slot: Slot; resolve: () => void; reject: (error: unknown) => void; failed: Set<Slot>; }

// Node reports process memory headroom, including supported container limits.
// Probe only for cold admissions. This is a guardrail, not an allocation estimate.
function lowMemory() {
  const available=process.availableMemory();
  return available < 512 * 1024 * 1024;
}
function memoryPressure() {
  return new GatewayError('MEMORY_PRESSURE','Insufficient memory to start an editor. Saved reads remain available. Close idle editors or free memory before retrying.');
}

/** Bounds resident browsers, not logical handles. Busy workers are never evicted. */
export class WorkerPool {
  private readonly resident = new Set<Slot>();
  private readonly waiters: Waiter[] = [];
  private pumping = false;
  private repump = false;
  constructor(private readonly limit: number, private readonly diagnostics: Diagnostics, private readonly pressure = lowMemory) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 16) throw new Error('Worker limit must be an integer from 1 to 16');
  }
  get residentCount() { return this.resident.size; }
  register(close: () => Promise<void>, hasResources: () => boolean): WorkerScheduler {
    const slot: Slot = { id: randomUUID(), busy: false, used: 0, close, hasResources };
    return {
      id: slot.id,
      // An in-place restart keeps the slot busy. Never wait to reacquire it.
      checkRestart: () => { if (this.pressure()) throw memoryPressure(); },
      run: async <T>(operation: Operation, task: () => Promise<T>, wait?: QueueWait) => {
        // Saved reads and closing evicted handles need no new browser slot.
        // Resident workers still acquire their slot to exclude concurrent eviction.
        if (operation === 'close_document' || operation === 'read_document') {
          const closing = slot.closing;
          if (closing) await this.diagnostics.span('workerWaitMs', () => closing);
          if (!this.resident.has(slot)) return task();
        }
        await this.diagnostics.span('workerWaitMs', () => this.acquire(slot, wait));
        try { wait?.check(); return await task(); }
        finally {
          slot.busy = false; slot.used = performance.now();
          if (!slot.hasResources()) this.resident.delete(slot);
          this.pump();
        }
      },
      close: task => this.retire(slot, task),
      closed: () => { this.resident.delete(slot); this.pump(); },
    };
  }
  private acquire(slot: Slot, wait?: QueueWait): Promise<void> {
    wait?.check();
    if (this.resident.has(slot) && !slot.closing && !slot.busy) {
      slot.busy = true; return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const signal = wait?.signal;
      const detach = () => signal?.removeEventListener('abort', abort);
      const waiter: Waiter = {slot, failed: new Set(),
        resolve: () => { detach(); resolve(); }, reject: error => { detach(); reject(error); }};
      const abort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index < 0) return;
        this.waiters.splice(index, 1);
        try { wait!.check(); } catch (error) { reject(error); }
        this.pump();
      };
      signal?.addEventListener('abort', abort, {once:true});
      this.waiters.push(waiter);
      this.pump();
    });
  }
  private retire(slot: Slot, close: () => Promise<void>): Promise<void> {
    if (slot.closing) return slot.closing;
    if (slot.busy) return Promise.reject(new Error('Cannot reclaim a busy worker'));
    slot.closing = Promise.resolve().then(close).then(() => { this.resident.delete(slot); }).catch(error => {
      // Every waiting caller observed this attempt. Mark failure before pumping
      // again, avoiding repeated save waits for the same unavailable resource.
      for (const waiter of this.waiters) waiter.failed.add(slot);
      throw error;
    }).finally(() => {
      // A lost browser can be fully retired while close still reports unknown
      // saving. Keep that uncertainty in the adapter, not as occupied capacity.
      if (!slot.hasResources()) this.resident.delete(slot);
      slot.closing = undefined; this.pump();
    });
    return slot.closing;
  }
  private pump() {
    if (this.pumping) { this.repump = true; return; }
    this.pumping = true;
    try { this.drain(); } finally {
      this.pumping = false;
      if (this.repump) { this.repump = false; this.pump(); }
    }
  }
  private drain() {
    // Reclamation runs outside this pump: one slow save must not hold every
    // other file behind it when another slot becomes available.
    if (!this.waiters.length) return;
    const underPressure=this.pressure();
    for (let i = 0; i < this.waiters.length;) {
      const waiter = this.waiters[i], slot = waiter.slot;
      if (slot.closing || slot.busy) { i++; continue; }
      if (this.resident.has(slot) || (!underPressure && this.resident.size < this.limit)) {
        this.waiters.splice(i, 1); this.resident.add(slot); slot.busy = true; waiter.resolve();
      } else { i++; }
    }
    const waiting = this.waiters.filter(w => !w.slot.busy && (!this.resident.has(w.slot) || w.slot.closing));
    let needed = waiting.length - [...this.resident].filter(s => s.closing).length;
    const candidates = [...this.resident].filter(s => !s.busy && !s.closing).sort((a,b) => a.used-b.used);
    for (const victim of candidates) {
      if (needed <= 0) break;
      if (!waiting.some(w => !w.failed.has(victim))) continue;
      needed--;
      void this.retire(victim, () => this.diagnostics.run('worker_eviction', performance.now(), 0, victim.close, victim.id)).catch(() => {});
    }
    for (let i = 0; i < this.waiters.length;) {
      const waiter = this.waiters[i];
      if (waiter.slot.busy || waiter.slot.closing || this.resident.has(waiter.slot) || (!underPressure && this.resident.size < this.limit)
        || [...this.resident].some(s => s.busy || s.closing || !waiter.failed.has(s))) {
        i++; continue;
      }
      this.waiters.splice(i, 1);
      if (underPressure) {
        waiter.reject(memoryPressure());
        continue;
      }
      waiter.reject(new GatewayError('WORKER_CAPACITY', 'No editor can be reclaimed. Wait for browser cleanup or resolve unconfirmed saves before opening another file.'));
    }
  }
}
