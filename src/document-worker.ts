import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { previewBoards, type PreviewCache, type PreviewInput } from './preview.js';
import { conflict, directChanges, planBatch, pluginCode, unconfirmed, verifyBatch,
  type Batch, type IdMap, type Plan, type Snapshot } from './changes.js';
import type { RecoveryJournal } from './recovery.js';
import { currentClient } from './access.js';
import { checkCancelled, FileQueue, QueueWait, type ExecuteOptions, type QueuedEdit, type WriteReply } from './file-queue.js';
import type { SavedDocumentReader } from './backend-reader.js';
import { randomUUID } from 'node:crypto';
import type { DesignAdapter, ExportOptions, SaveMode } from './adapter.js';
import { parseDocument, targetPage, type DocumentTarget } from './document.js';
import { GatewayError } from './errors.js';
import { Diagnostics, type Operation } from './diagnostics.js';
import type { WorkerScheduler } from './worker-pool.js';

// Only the fixed batch script has this envelope. A normal execute_code result
// is opaque, even if the caller also returns a property named conflict.
function batchResponse(response: CallToolResult): {ids?: IdMap; conflict?: boolean; refusal?: string} {
  const item = response.content.find(part => part.type === 'text');
  if (item?.type !== 'text') return {};
  let body;
  try { body = JSON.parse(item.text); } catch { return {}; }
  if (response.isError) {
    if (body?.outcomeUnknown === false && ['BUSY','PLUGIN_UNAVAILABLE','DOCUMENT_CONTEXT_CHANGED'].includes(body.code))
      return {refusal:body.code};
    return {};
  }
  if (body?.result?.conflict) return {conflict:true};
  const ids = body?.result?.ids;
  return ids && typeof ids === 'object' && !Array.isArray(ids) ? {ids} : {};
}

/** A single file's serial execution and persistence boundary. */
export class DocumentWorker {
  private readonly documents = new Map<string, DocumentTarget>();
  private last: Promise<void> = Promise.resolve();
  private pending = 0;
  private idle?: NodeJS.Timeout;
  private stopping = false;
  private recycle?: {state:'pending' | 'reset'; openedAt?:number};
  constructor(private readonly adapter: DesignAdapter, private readonly baseUrl: string, private readonly idleMs = 600_000, private readonly diagnostics = new Diagnostics(), private readonly scheduler?: WorkerScheduler,
    readonly queue = new FileQueue(), private readonly reader?: SavedDocumentReader,
    private readonly recovery?: {journal:RecoveryJournal;fileId:string},
    private readonly onIdleClose?: () => void,
    private readonly publish?: (handle: string) => void,
    private readonly previews: PreviewCache = {}) {
    this.adapter.onInvalidate?.((id, reason) => {
      if (reason === 'save') this.reader?.invalidate?.(id);
      this.clearPreview(reason === 'save' ? id : undefined);
    });
  }
  get documentCount() { return this.documents.size; }

  private clearPreview(changedFile?: string) {
    const batch = this.previews.batch;
    if (!batch || (changedFile ? batch.fileId !== changedFile : !this.documents.has(batch.handle))) return;
    // An in-flight replay can still hold a reference while probing the tab.
    batch.pngs.clear();
    this.previews.batch = undefined;
  }

  private async suspend(error: unknown) {
    if (this.recovery && error instanceof GatewayError && error.outcomeUnknown) {
      const {fileId,journal}=this.recovery;
      this.reader?.invalidate?.(fileId);
      const created = await journal.suspend(fileId,error);
      if (created && error.code === 'SAVE_UNCONFIRMED') this.diagnostics.lifecycle('save_unconfirmed');
    }
  }
  private beforeRescue(reply?: WriteReply) {
    return async (error: GatewayError) => {
      await this.suspend(error);
      reply?.send(error);
    };
  }
  private async protect<T>(task:()=>Promise<T>) {
    try { return await task(); }
    catch (error) {
      await this.suspend(error);
      throw error;
    } finally {
      // A later page loss or saved read can clear the adapter before the
      // next activation. Keep the reason even across failed operations.
      this.rememberStall();
    }
  }
  private rememberStall() {
    if (this.adapter.stalled && this.recycle?.state !== 'pending')
      this.recycle = {state:'pending',openedAt:this.adapter.editorOpenedAt};
  }
  private async saved() {
    if (this.recovery) await this.recovery.journal.confirmed(this.recovery.fileId,this);
    this.queue.saved(this);
  }
  async retire() {
    // Eviction and idle reclamation can win the race with the next editor
    // operation. Remember the reason even if cleanup has to be retried.
    this.rememberStall();
    this.clearPreview();
    await this.protect(async()=>{ await this.adapter.close(); await this.saved(); });
    if (this.recycle?.state === 'pending') {
      this.diagnostics.lifecycle('editor_recycled', {reason:'slow_start', openedAt:this.recycle.openedAt});
      this.recycle.state = 'reset';
    }
  }
  private async closeAdapter() { await this.retire(); this.scheduler?.closed(); }

  private get needsRetirement() {
    return this.recycle?.state === 'pending' || this.adapter.retirementPending || this.adapter.stalled;
  }
  // Keep the slot busy through retirement, then check memory before activation.
  private async prepareRestart(wait?: QueueWait) {
    await this.retire();
    this.scheduler?.checkRestart();
    wait?.check();
  }

  // A page selection or an internal save probe may have stalled before
  // the final RPC. Only an execute_code result consumes the reset notice.
  private editorResult(result: CallToolResult, execution = false): CallToolResult {
    const stalled = this.adapter.stalled;
    const reset = execution && this.recycle?.state === 'reset';
    if (!stalled && !reset) return result;
    if (reset) this.recycle = undefined;
    return {...result, _meta:{...result._meta, ...(stalled && {editorStalled:true}), ...(reset && {pluginStorageReset:true})}};
  }

  private async savePending(readDeadline?: number) {
    // An eviction may have been running when we requested the slot. Account
    // for that wait at probe time without interrupting the existing save.
    const remaining = readDeadline === undefined ? undefined : readDeadline - Date.now();
    if (remaining !== undefined && remaining <= 0)
      throw new GatewayError('READ_TIMEOUT', 'The read deadline expired before the next save check. Try reading again.');
    await this.protect(async()=>{ await this.adapter.flushPending(remaining); await this.saved(); });
  }
  async drainEditor(readDeadline?: number) {
    const scheduler = this.scheduler;
    const save = () => this.savePending(readDeadline);
    return scheduler ? this.diagnostics.forWorker(scheduler.id, () => scheduler.run('read_document',save)) : save();
  }

  private async prepareFile(operation: Operation, flush: boolean) {
    const recovery = this.recovery;
    if (recovery && await recovery.journal.lookup(recovery.fileId)) {
      if (operation !== 'read_document' && operation !== 'close_document')
        await recovery.journal.assertReady(recovery.fileId);
      return;
    }
    // Only a saved read may cross a failed save, after the original writer
    // (possibly another client) has suspended the file.
    const deadline = operation === 'read_document' ? Date.now() + 20_000 : undefined;
    try {
      await this.queue.switchTo(this, deadline);
      if (flush) await this.drainEditor(deadline);
    } catch (error) {
      if (operation !== 'read_document' || !(error instanceof GatewayError) ||
          error.code !== 'SAVE_UNCONFIRMED' || !error.outcomeUnknown ||
          this.recovery?.journal.currentBlock(this.recovery.fileId)?.reason !== error.code) throw error;
    }
  }

  private serial<T>(operation: Operation, task: () => Promise<T>, job?: QueuedEdit): Promise<T> {
    if (this.stopping) return Promise.reject(new GatewayError('SHUTTING_DOWN', 'The worker is shutting down.'));
    if (this.queue.size >= 32) { this.diagnostics.busy(operation, this.queue.size); return Promise.reject(new GatewayError('BUSY', 'The worker queue is full; retry later.')); }
    if (job?.id && this.queue.status(job.id).state !== 'absent')
      return Promise.reject(new GatewayError('ALREADY_QUEUED','Choose a unique queueId. This ID is already active for the file.'));
    const queuedAt = performance.now(), queuedAhead = this.queue.size;
    const usesEditor = operation !== 'read_document' && operation !== 'export_saved_fill';
    if (usesEditor) { clearTimeout(this.idle); this.pending++; }
    const waiting: QueuedEdit = job ?? {state:'waiting'};
    const wait = operation === 'close_document' ? undefined : new QueueWait(this.queue.timeoutMs, job?.signal);
    waiting.wait = wait;
    let started = false;
    const run = async () => {
      wait?.check();
      if (usesEditor && operation !== 'apply_changes' && operation !== 'close_document' && this.needsRetirement)
        await this.prepareRestart(wait);
      if (operation !== 'apply_changes') wait?.finish();
      return task();
    };
    const result = this.queue.enqueue(() => {
      started = true;
      return this.diagnostics.run(operation, queuedAt, queuedAhead, async () => {
        if (job) checkCancelled(job);
        const flush = !usesEditor || operation === 'apply_changes';
        await this.prepareFile(operation, flush);
        if (flush) return this.protect(run);
        return this.protect(() => this.scheduler ? this.scheduler.run(operation, run, wait) : run());
      }, this.scheduler?.id);
    }, waiting).catch(error => {
      if (started) throw error;
      return this.diagnostics.run<T>(operation, queuedAt, queuedAhead, () => Promise.reject(error), this.scheduler?.id);
    }).finally(() => {
      wait?.finish();
      if (usesEditor) { this.pending--; this.scheduleIdle(); }
    });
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
        .then(this.onIdleClose, () => {
          // A live editor with unconfirmed saves stays open. Recheck next idle
          // interval instead of leaving it resident forever after one failure.
          this.scheduleIdle();
        });
    }, this.idleMs).unref();
  }
  private target(handle: string) { const doc = this.documents.get(handle); if (!doc) throw new GatewayError('UNKNOWN_DOCUMENT', 'Open the document again to obtain a valid handle. If this handle had edits, inspect saved data before repeating them.'); return doc; }
  private checkOpen(signal?: AbortSignal) {
    if (signal?.aborted) throw new GatewayError('CANCELLED', 'The open was cancelled. No handle was issued.');
    if (!this.publish && this.documents.size >= 128) throw new GatewayError('DOCUMENT_LIMIT', 'Close unused document handles first.');
  }
  open(url: string, signal?: AbortSignal) {
    return this.serial('open_document', async () => {
      this.checkOpen(signal);
      const target = parseDocument(url, this.baseUrl);
      try {
        const result = this.editorResult(await this.adapter.open(target));
        if (result.isError) { this.adapter.release(target); return { result }; }
        this.checkOpen(signal);
        const documentHandle = randomUUID();
        this.publish?.(documentHandle);
        this.documents.set(documentHandle, target);
        return { documentHandle, fileId: target.fileId, pageId: target.pageId, result };
      } catch (error) { this.adapter.release(target); throw error; }
    }, {state:'waiting', signal});
  }
  inspect(handle: string) { return this.serial('inspect_document', async () => this.editorResult(await this.adapter.open(this.target(handle)))); }
  readSaved<T>(task: () => Promise<T>, operation: 'read_document' | 'export_saved_fill' = 'read_document') {
    return this.serial(operation, task);
  }
  openPage(handle: string, pageId: string, signal?: AbortSignal) {
    return this.serial('open_page', async () => {
      this.checkOpen(signal);
      const source = this.target(handle); const target = targetPage(source, pageId);
      try {
        const result = this.editorResult(await this.adapter.openPage(source, target));
        if (result.isError) { this.adapter.release(target); return { result }; }
        this.checkOpen(signal);
        const documentHandle = randomUUID();
        this.publish?.(documentHandle);
        this.documents.set(documentHandle, target);
        return { documentHandle, fileId: target.fileId, pageId: target.pageId, result };
      } catch (error) { this.adapter.release(target); throw error; }
    }, {state:'waiting', signal});
  }
  applyBatch(target: DocumentTarget, batch: Batch, signal: AbortSignal | undefined, liveEditor: () => boolean, reply?: WriteReply) {
    const job: QueuedEdit = { state: 'waiting', owner: currentClient(), id: batch.queueId, signal };
    return this.serial('apply_changes', async () => {
      const store = this.reader!.changes!;
      checkCancelled(job);
      const before = await store.snapshot(target);
      const plan = planBatch(batch, before, store.writeMode === 'browser', liveEditor());
      this.diagnostics.batch(plan, batch.dryRun);
      checkCancelled(job);
      const info = {
        fileId: before.fileId, pageId: before.pageId, route: plan.route, reason: plan.reason,
        operationCount: batch.operations.length, targetCount: plan.patches.length,
      };
      if (batch.dryRun) return { ...info, dryRun: true as const, snapshotId: before.snapshotId };
      const page = targetPage(target, before.pageId);
      const dispatch = async () => {
        const verified = await this.commitBatch(page, before, plan, job, reply);
        return { ...info, ...verified, dryRun: false as const, saveState: 'confirmed' as const,
          ...(plan.route === 'browser' && this.adapter.stalled && {editorStalled:true}) };
      };
      if (plan.route === 'browserless') { job.wait?.check(); job.wait?.finish(); return dispatch(); }
      const browser = async () => {
        job.wait?.check();
        checkCancelled(job);
        if (this.needsRetirement) await this.prepareRestart(job.wait);
        job.wait?.finish();
        try {
          await this.adapter.prepareExecution?.(page);
          // A cold launch can take seconds. Recheck after activation and before the first setter.
          const current = await store.snapshot(page);
          if (current.snapshotId !== before.snapshotId) throw conflict();
          return await dispatch();
        } finally { this.adapter.release(page); }
      };
      return this.scheduler ? this.scheduler.run('apply_changes', browser, job.wait) : browser();
    }, job);
  }

  private async commitBatch(page: DocumentTarget, before: Snapshot, plan: Plan, job: QueuedEdit, reply?: WriteReply) {
    const store = this.reader!.changes!;
    const direct = plan.route === 'browserless' ? directChanges(plan) : undefined;
    const code = direct ? undefined : pluginCode(plan);
    checkCancelled(job);
    await this.recovery?.journal.begin(page.fileId, this);
    let ids: IdMap;
    try {
      checkCancelled(job);
      job.state = 'dispatched';
      if (direct) {
        await store.submit(before, direct.changes);
        ids = direct.tempIdToRealId;
      } else {
        this.queue.defer(this);
        let body: ReturnType<typeof batchResponse> | undefined;
        const result = await this.adapter.execute(page, code!, 'wait', this.beforeRescue(reply), response => {
          body = batchResponse(response);
          return body.ids ? reply?.startConfirmation() : undefined;
        });
        body ??= batchResponse(result);
        if (body.refusal) throw new GatewayError(body.refusal, 'The plugin could not start this batch. No changes ran.');
        if (result.isError || result._meta?.saveState !== 'confirmed') throw unconfirmed();
        if (body.conflict) throw conflict();
        if (!body.ids) throw unconfirmed();
        ids = body.ids;
      }
    } catch (error) {
      if (!(error instanceof GatewayError)) throw unconfirmed();
      if (!error.outcomeUnknown) await this.saved();
      throw error;
    } finally {
      this.reader!.invalidate?.(page.fileId);
    }
    let after: Snapshot, shapeIds: string[];
    const stop = reply?.startConfirmation();
    try {
      after = await store.snapshot(page);
      shapeIds = verifyBatch(before, after, plan, ids);
      this.diagnostics.verified(true);
    } catch {
      this.diagnostics.verified(false);
      throw unconfirmed();
    } finally { stop?.(); }
    await this.saved();
    return { snapshotId: after.snapshotId, revision: after.revn, tempIdToRealId: ids, shapeIds };
  }

  execute(handle: string, code: string, save: SaveMode = 'wait', options: ExecuteOptions = {}, reply?: WriteReply) {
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
      if (!this.adapter.onInvalidate) this.reader?.invalidate?.(target.fileId);
      // Keep an intent through deferred edits, until this editor confirms saving.
      this.queue.defer(this);
      try {
        checkCancelled(job);
        job.state='dispatched';
        const result=await this.adapter.execute(target,code,save,this.beforeRescue(reply),reply?.startConfirmation);
        if (save==='wait' && result.isError) await this.savePending();
        else if (save==='wait' || result._meta?.saveState==='confirmed') await this.saved();
        return this.editorResult(result, !reply?.pending);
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
    return this.editorResult(result);
  }); }
  preview(input: PreviewInput, signal?: AbortSignal, stillAuthorized?: () => Promise<boolean>) {
    return this.serial('preview_boards', async () => {
      const stats = this.diagnostics.preview(input.boardIds.length,input.scale);
      const target = this.target(input.documentHandle);
      if (!target.pageId || !this.reader?.changes || !this.adapter.preview)
        throw new GatewayError('PREVIEW_UNAVAILABLE', 'Open a page with an edit connection and saved reads enabled.');
      await this.savePending();
      return this.editorResult(await previewBoards(target, input, this.reader.changes, this.adapter.preview.bind(this.adapter),
        {caller:signal, cache:this.previews, stats, stillAuthorized}));
    }, {state:'waiting',signal});
  }
  export(handle: string, args: ExportOptions) { return this.serial('export_shape', async () => this.editorResult(await this.adapter.exportShape(this.target(handle), args))); }
  documentation(name: 'high_level_overview' | 'penpot_api_info', args: Record<string, unknown>) { return this.serial(name, () => this.adapter.documentation(name, args)); }
  /** Only the gateway can retire an unused handle without a client close. */
  release(handle: string) {
    if (this.previews.batch?.handle === handle) this.previews.batch = undefined;
    const target = this.documents.get(handle);
    if (target) { this.adapter.release(target); this.documents.delete(handle); }
  }
  closeDocument(handle: string) {
    return this.serial('close_document', async () => {
      this.target(handle);
      const browserReleased = this.documents.size === 1;
      if (browserReleased) await this.closeAdapter();
      else await this.savePending();
      this.release(handle);
      return { closed: true, browserReleased, remainingHandles: this.documents.size };
    });
  }
  async shutdown(discard = false) {
    this.stopping = true;
    clearTimeout(this.idle);
    // A cancelled tail can settle before an older job in a standalone worker.
    if (this.pending) await this.queue.settled();
    await this.last; clearTimeout(this.idle);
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
    for (const handle of this.documents.keys()) this.release(handle);
  }
}
