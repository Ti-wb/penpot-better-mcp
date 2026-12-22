import { randomUUID } from 'node:crypto';
import type { DesignAdapter, ExportOptions, SaveMode } from './adapter.js';
import { parseDocument, targetPage, type DocumentTarget } from './document.js';
import { GatewayError } from './errors.js';
import { Diagnostics, type Operation } from './diagnostics.js';
import { requestSignal } from './request-context.js';
import type { WorkerScheduler } from './worker-pool.js';
import { normalizeRenderRequest, type RenderRequest } from './board-renderer.js';

/** Leaves time for the read itself within a typical 60 s client timeout. */
const readSaveWaitMs = 20_000;

/** A single file's serial execution and persistence boundary. */
export class DocumentWorker {
  private readonly documents = new Map<string, DocumentTarget>();
  private queue: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private idle?: NodeJS.Timeout;
  private stopping = false;
  constructor(private readonly adapter: DesignAdapter, private readonly baseUrl: string, private readonly idleMs = 600_000, private readonly diagnostics = new Diagnostics(), private readonly scheduler?: WorkerScheduler, private readonly queueTimeoutMs = Infinity) {}
  get documentCount() { return this.documents.size; }

  private async closeAdapter() { await this.adapter.close(); this.scheduler?.closed(); }

  /**
   * Clients stop waiting long before a deep queue drains, then often resend.
   * Running such work late would apply an edit twice, so drop it unstarted.
   */
  private assertWanted(operation: Operation, queuedAt: number) {
    if (operation === 'close_document') return;
    if (requestSignal.getStore()?.aborted) throw new GatewayError('CANCELLED', 'The client disconnected before this call started. Nothing ran.');
    if (performance.now() - queuedAt > this.queueTimeoutMs) throw new GatewayError('QUEUE_TIMEOUT', 'This call waited too long behind other calls for the same file. Nothing ran, so retrying is safe.');
  }
  /** Nobody will receive this handle, so nobody could ever close it. */
  private assertReceivable() {
    if (requestSignal.getStore()?.aborted) throw new GatewayError('CANCELLED', 'The client disconnected before receiving this handle, so it was released.');
  }

  private serial<T>(operation: Operation, task: () => Promise<T>): Promise<T> {
    if (this.stopping) return Promise.reject(new GatewayError('SHUTTING_DOWN', 'The worker is shutting down.'));
    if (this.pending >= 32) { this.diagnostics.busy(operation, this.pending); return Promise.reject(new GatewayError('BUSY', 'The worker queue is full; retry later.')); }
    const queuedAt = performance.now(), queuedAhead = this.pending;
    clearTimeout(this.idle); this.pending++;
    let answerEarly!: (error: unknown) => void;
    const early = new Promise<never>((_, reject) => { answerEarly = reject; });
    early.catch(() => {});
    // The caller gets the error at once; the queue and the browser slot stay
    // taken until the failed editor has saved what it can and closed.
    const guarded = async () => {
      try { return await task(); }
      catch (error) {
        if (this.adapter.retiring) { answerEarly(error); await this.adapter.retiring; }
        throw error;
      }
    };
    const result = this.queue.then(async () => {
      try { return await this.diagnostics.run(operation, queuedAt, queuedAhead, async () => {
        this.assertWanted(operation, queuedAt);
        return this.scheduler ? this.scheduler.run(operation, guarded) : guarded();
      }, this.scheduler?.id); }
      finally {
        this.pending--;
        this.scheduleIdle();
      }
    });
    // Do not retain the last potentially large response in every idle worker.
    this.queue = result.then(() => {}, () => {});
    return Promise.race([result, early]);
  }
  private scheduleIdle() {
    if (this.pending || this.stopping) return;
    clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      this.idle = undefined;
      this.queue = this.queue.then(() => this.diagnostics.run('idle_reclaim', performance.now(), 0,
        () => this.scheduler ? this.scheduler.close(() => this.closeAdapter()) : this.closeAdapter(), this.scheduler?.id))
        .catch(() => {
          // A live editor with unconfirmed saves stays open. Recheck next idle
          // interval instead of leaving it resident forever after one failure.
          this.scheduleIdle();
        });
    }, this.idleMs).unref();
  }
  private target(handle: string) { const doc = this.documents.get(handle); if (!doc) throw new GatewayError('UNKNOWN_DOCUMENT', 'Open the document again to obtain a valid handle. If this handle had edits, inspect saved data before repeating them.'); return doc; }
  open(url: string) {
    return this.serial('open_document', async () => {
      if (this.documents.size >= 128) throw new GatewayError('DOCUMENT_LIMIT', 'Close unused document handles first.');
      const target = parseDocument(url, this.baseUrl);
      try {
        const result = await this.adapter.open(target);
        if (result.isError) { this.adapter.release(target); return { result }; }
        this.assertReceivable();
        const documentHandle = randomUUID(); this.documents.set(documentHandle, target);
        return { documentHandle, fileId: target.fileId, pageId: target.pageId, result };
      } catch (error) { this.adapter.release(target); throw error; }
    });
  }
  inspect(handle: string) { return this.serial('inspect_document', () => this.adapter.open(this.target(handle))); }
  /** A stuck editor must not hide saved data. The reader labels what may be missing. */
  readSaved<T>(task: (unsavedEdits: boolean) => Promise<T>) {
    return this.serial('read_document', async () => {
      let unsavedEdits = false;
      try { await this.adapter.flushPending(readSaveWaitMs); }
      catch (error) {
        if (!(error instanceof GatewayError) || error.code !== 'SAVE_UNCONFIRMED') throw error;
        unsavedEdits = true;
      }
      return task(unsavedEdits);
    });
  }
  /** Drops the editor and, if saving is stuck, its unsaved edits. */
  discard() { return this.serial('discard_editor', () => this.adapter.discard()); }
  openPage(handle: string, pageId: string) {
    return this.serial('open_page', async () => {
      if (this.documents.size >= 128) throw new GatewayError('DOCUMENT_LIMIT', 'Close unused document handles first.');
      const source = this.target(handle); const target = targetPage(source, pageId);
      try {
        const result = await this.adapter.openPage(source, target);
        if (result.isError) { this.adapter.release(target); return { result }; }
        this.assertReceivable();
        const documentHandle = randomUUID(); this.documents.set(documentHandle, target);
        return { documentHandle, fileId: target.fileId, pageId: target.pageId, result };
      } catch (error) { this.adapter.release(target); throw error; }
    });
  }
  execute(handle: string, code: string, save: SaveMode = 'wait') { return this.serial('execute_code', () => this.adapter.execute(this.target(handle), code, save)); }
  flush(handle: string) { return this.serial('flush_document', () => this.adapter.flush(this.target(handle))); }
  export(handle: string, args: ExportOptions) { return this.serial('export_shape', () => this.adapter.exportShape(this.target(handle), args)); }
  /** Needs no handle; waits for this file's earlier writes because rendering reads saved data. */
  render(input: RenderRequest) {
    return this.serial('render_boards', async () => {
      const request = normalizeRenderRequest(input);
      await this.adapter.flushPending();
      return this.adapter.renderBoards(request);
    });
  }
  documentation(name: 'high_level_overview' | 'penpot_api_info', args: Record<string, unknown>) { return this.serial(name, () => this.adapter.documentation(name, args)); }
  /** Forgets an idle handle; pending saves stay with the open editor. */
  release(handle: string) {
    const target = this.documents.get(handle);
    if (target) { this.adapter.release(target); this.documents.delete(handle); }
  }
  closeDocument(handle: string) {
    return this.serial('close_document', async () => {
      this.target(handle);
      const browserReleased = this.documents.size === 1;
      if (browserReleased) await this.closeAdapter();
      else await this.adapter.flushPending();
      this.release(handle);
      return { closed: true, browserReleased, remainingHandles: this.documents.size };
    });
  }
  async shutdown() {
    this.stopping = true;
    clearTimeout(this.idle); await this.queue; clearTimeout(this.idle);
    try {
      await this.diagnostics.run('shutdown', performance.now(), 0,
        () => this.scheduler ? this.scheduler.close(() => this.closeAdapter()) : this.closeAdapter(), this.scheduler?.id);
    } catch (error) { this.stopping = false; this.scheduleIdle(); throw error; }
    for (const target of this.documents.values()) this.adapter.release(target);
    this.documents.clear();
  }
}
