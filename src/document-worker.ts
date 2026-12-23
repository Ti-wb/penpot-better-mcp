import type { RecoveryJournal } from './recovery.js';
import { currentClient } from './access.js';
import { checkCancelled, FileQueue, type ExecuteOptions, type QueuedEdit } from './file-queue.js';
import type { SavedDocumentReader } from './backend-reader.js';
import { randomUUID } from 'node:crypto';
import type { DesignAdapter, ExportOptions, SaveMode } from './adapter.js';
import { parseDocument, targetPage, type DocumentTarget } from './document.js';
import { GatewayError } from './errors.js';
import { Diagnostics, type Operation } from './diagnostics.js';
import type { WorkerScheduler } from './worker-pool.js';

/** A single file's serial execution and persistence boundary. */
export class DocumentWorker {
  private readonly documents = new Map<string, DocumentTarget>();
  private last: Promise<void> = Promise.resolve();
  private pending = 0;
  private idle?: NodeJS.Timeout;
  private stopping = false;
  constructor(private readonly adapter: DesignAdapter, private readonly baseUrl: string, private readonly idleMs = 600_000, private readonly diagnostics = new Diagnostics(), private readonly scheduler?: WorkerScheduler,
    readonly queue = new FileQueue(), private readonly reader?: SavedDocumentReader,
    private readonly recovery?: {journal:RecoveryJournal;fileId:string}) {
    this.adapter.onSaveRequest?.(id=>this.reader?.invalidate?.(id));
  }
  get documentCount() { return this.documents.size; }

  private async protect<T>(task:()=>Promise<T>) {
    try { return await task(); }
    catch (error) {
      if (this.recovery && error instanceof GatewayError && error.outcomeUnknown) {
        const {fileId,journal}=this.recovery;
        this.reader?.invalidate?.(fileId);
        await journal.suspend(fileId,error);
      }
      throw error;
    }
  }
  private async saved() {
    if (this.recovery) await this.recovery.journal.confirmed(this.recovery.fileId,this);
    this.queue.saved(this);
  }
  async retire() {
    await this.protect(async()=>{ await this.adapter.close(); await this.saved(); });
  }
  private async closeAdapter() { await this.retire(); this.scheduler?.closed(); }

  private async savePending() {
    await this.protect(async()=>{ await this.adapter.flushPending(); await this.saved(); });
  }
  async drainEditor() {
    if (this.scheduler) await this.scheduler.run('read_document',()=>this.savePending());
    else await this.savePending();
  }

  private serial<T>(operation: Operation, task: () => Promise<T>, job?: QueuedEdit): Promise<T> {
    if (this.stopping) return Promise.reject(new GatewayError('SHUTTING_DOWN', 'The worker is shutting down.'));
    if (this.queue.size >= 32) { this.diagnostics.busy(operation, this.queue.size); return Promise.reject(new GatewayError('BUSY', 'The worker queue is full; retry later.')); }
    if (job?.id && this.queue.status(job.id).state !== 'absent')
      return Promise.reject(new GatewayError('ALREADY_QUEUED','Choose a unique queueId. This ID is already active for the file.'));
    const queuedAt = performance.now(), queuedAhead = this.queue.size;
    const usesEditor = operation !== 'read_document';
    if (usesEditor) { clearTimeout(this.idle); this.pending++; }
    const result = this.queue.enqueue(async () => {
      try {
        if (job) checkCancelled(job);
        const blocked=this.recovery && await this.recovery.journal.lookup(this.recovery.fileId);
        if (!blocked) await this.queue.switchTo(this);
        else if (operation!=='read_document' && operation!=='close_document')
          await this.recovery!.journal.assertReady(this.recovery!.fileId);
        return await this.diagnostics.run(operation, queuedAt, queuedAhead,
          () => this.protect(()=>this.scheduler ? this.scheduler.run(operation, task) : task()), this.scheduler?.id);
      }
      finally {
        if (usesEditor) { this.pending--; this.scheduleIdle(); }
      }
    },job);
    // Do not retain the last potentially large response in every idle worker.
    this.last = result.then(() => {}, () => {});
    return result;
  }
  private scheduleIdle() {
    if (this.pending || this.stopping) return;
    clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      this.idle = undefined;
      this.last = this.queue.enqueue(() => this.diagnostics.run('idle_reclaim', performance.now(), 0,
        () => this.scheduler ? this.scheduler.close(() => this.closeAdapter()) : this.closeAdapter(), this.scheduler?.id))
        .catch(() => {
          // A live editor with unconfirmed saves stays open. Recheck next idle
          // interval instead of leaving it resident forever after one failure.
          this.scheduleIdle();
        });
    }, this.idleMs).unref();
  }
  private target(handle: string) { const doc = this.documents.get(handle); if (!doc) throw new GatewayError('UNKNOWN_DOCUMENT', 'Open the document again to obtain a valid handle.'); return doc; }
  open(url: string) {
    return this.serial('open_document', async () => {
      if (this.documents.size >= 128) throw new GatewayError('DOCUMENT_LIMIT', 'Close unused document handles first.');
      const target = parseDocument(url, this.baseUrl);
      try {
        const result = await this.adapter.open(target);
        if (result.isError) { this.adapter.release(target); return { result }; }
        const documentHandle = randomUUID(); this.documents.set(documentHandle, target);
        return { documentHandle, fileId: target.fileId, pageId: target.pageId, result };
      } catch (error) { this.adapter.release(target); throw error; }
    });
  }
  inspect(handle: string) { return this.serial('inspect_document', () => this.adapter.open(this.target(handle))); }
  readSaved<T>(task: () => Promise<T>) {
    return this.serial('read_document', async () => {
      if (!this.recovery || !await this.recovery.journal.lookup(this.recovery.fileId)) await this.savePending();
      return task();
    });
  }
  openPage(handle: string, pageId: string) {
    return this.serial('open_page', async () => {
      if (this.documents.size >= 128) throw new GatewayError('DOCUMENT_LIMIT', 'Close unused document handles first.');
      const source = this.target(handle); const target = targetPage(source, pageId);
      try {
        const result = await this.adapter.openPage(source, target);
        if (result.isError) { this.adapter.release(target); return { result }; }
        const documentHandle = randomUUID(); this.documents.set(documentHandle, target);
        return { documentHandle, fileId: target.fileId, pageId: target.pageId, result };
      } catch (error) { this.adapter.release(target); throw error; }
    });
  }
  execute(handle: string, code: string, save: SaveMode = 'wait', options: ExecuteOptions = {}) {
    const job: QueuedEdit = {state:'waiting',owner:currentClient(),id:options.queueId,signal:options.signal};
    return this.serial('execute_code', async () => {
      const target = this.target(handle);
      checkCancelled(job);
      if (options.expectedSnapshotId === undefined) await this.adapter.prepareExecution?.(target);
      else {
        if (!this.reader) throw new GatewayError('READ_UNAVAILABLE','Cannot verify the saved version. No script ran.');
        await this.savePending();
        // Load the correct page before the final version check, even after eviction.
        await this.adapter.prepareExecution?.(target);
        try {
          const result = await this.reader.read(target,{snapshotId:options.expectedSnapshotId});
          const first = result.content[0];
          if (result.isError || first?.type !== 'text' || JSON.parse(first.text).snapshotId !== options.expectedSnapshotId)
            throw new GatewayError('SNAPSHOT_CHANGED','Unable to verify the saved snapshot.');
        } catch (error) {
          if (error instanceof GatewayError && error.code==='SNAPSHOT_CHANGED')
            throw new GatewayError('WRITE_CONFLICT','The saved design changed. No script ran. Read the affected objects again and compare before editing.');
          throw error;
        }
      }
      checkCancelled(job);
      await this.recovery?.journal.begin(target.fileId,this);
      // For unobserved edits the next request still requires Penpot to
      // reauthorize and accept the ETag. There is no offline cache hit.
      if (!this.adapter.onSaveRequest) this.reader?.invalidate?.(target.fileId);
      // Keep an intent through deferred edits, until this editor confirms saving.
      this.queue.defer(this,()=>this.drainEditor());
      try {
        checkCancelled(job);
        job.state='dispatched';
        const result=await this.adapter.execute(target,code,save);
        if (save==='wait' && result.isError) await this.savePending();
        else if (save==='wait' || result._meta?.saveState==='confirmed') await this.saved();
        return result;
      } catch (error) {
        if (!(error instanceof GatewayError)) throw new GatewayError('EXECUTION_UNKNOWN','The result was lost. Read saved data before continuing.',true);
        if (!error.outcomeUnknown) await this.savePending();
        throw error;
      }
    },job);
  }
  flush(handle: string) { return this.serial('flush_document', async () => {
    const result=await this.adapter.flush(this.target(handle));
    if (!result.isError) await this.saved();
    return result;
  }); }
  export(handle: string, args: ExportOptions) { return this.serial('export_shape', () => this.adapter.exportShape(this.target(handle), args)); }
  documentation(name: 'high_level_overview' | 'penpot_api_info', args: Record<string, unknown>) { return this.serial(name, () => this.adapter.documentation(name, args)); }
  closeDocument(handle: string) {
    return this.serial('close_document', async () => {
      const target = this.target(handle), browserReleased = this.documents.size === 1;
      if (browserReleased) await this.closeAdapter();
      else await this.savePending();
      this.adapter.release(target); this.documents.delete(handle);
      return { closed: true, browserReleased, remainingHandles: this.documents.size };
    });
  }
  async shutdown(discard = false) {
    this.stopping = true;
    clearTimeout(this.idle); await this.last; clearTimeout(this.idle);
    try {
      const close = async () => {
        if (!discard) return this.closeAdapter();
        await this.adapter.close(true);
        this.queue.saved(this);
        this.scheduler?.closed();
      };
      await this.diagnostics.run('shutdown', performance.now(), 0,
        () => this.scheduler ? this.scheduler.close(close) : close(), this.scheduler?.id);
    } catch (error) { this.stopping = false; this.scheduleIdle(); throw error; }
    for (const target of this.documents.values()) this.adapter.release(target);
    this.documents.clear();
  }
}
