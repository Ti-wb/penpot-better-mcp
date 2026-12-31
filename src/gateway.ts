import { maxPreviewBoards, previewSchema, type PreviewCache } from './preview.js';
import { RecoveryJournal } from './recovery.js';
import { currentClient } from './access.js';
import { FileQueue, QueueWait, WriteReply, type ExecuteOptions } from './file-queue.js';
import type { DesignAdapter, ExportOptions, SaveMode } from './adapter.js';
import { DocumentWorker } from './document-worker.js';
import { batchSchema, type BatchInput } from './changes.js';
import { documentPage, parseDocument } from './document.js';
import { Diagnostics, type Operation } from './diagnostics.js';
import { GatewayError } from './errors.js';
import { WorkerPool } from './worker-pool.js';
import { encodeReadOutput, type ListOptions, type ReadOptions, type SavedDocumentReader } from './backend-reader.js';

export type GatewayApi = Pick<DocumentWorker, 'open' | 'openPage' | 'inspect' | 'execute' | 'flush' | 'export' | 'documentation' | 'closeDocument' | 'shutdown'> & {
  read?: (url: string, options?: ReadOptions) => ReturnType<SavedDocumentReader['read']>;
  exportSavedFill?: (url: string, shapeId: string, pageId?: string, snapshotId?: string) => ReturnType<SavedDocumentReader['read']>;
  list?: SavedDocumentReader['list'];
  createFile?: SavedDocumentReader['createFile'];
  preview?: DocumentWorker['preview'];
  apply?: (input: BatchInput, signal?: AbortSignal) => ReturnType<DocumentWorker['applyBatch']>;
  queuedByUrl?: (url: string, queueId: string, cancel: boolean) => unknown;
  queued?: (handle: string, queueId:string, cancel:boolean) => unknown;
  status?: (url?: string) => Promise<Record<string,unknown>>;
};
interface Entry { key:string; fileId: string; adapter: DesignAdapter; worker: DocumentWorker; pending: number; disposing?: Promise<void>; }

interface Handle { entry: Entry; active: number; usedAt: number; }
interface GatewayLimits { handleTtlMs?: number; queueTimeoutMs?: number; saveReplyMs?: number; }
const handleLimit = 128;
const browserCloseFailed = (error: unknown) => error instanceof GatewayError && error.code === 'BROWSER_CLOSE_FAILED';

/** One FIFO per file. Each authenticated client has its own editor and handles. */
export class Gateway implements GatewayApi {
  private readonly workers = new Map<string, Entry>();
  private readonly previews: PreviewCache = {};
  private readonly handles = new Map<string, Handle>();
  private readonly queueTimeoutMs: number;
  private readonly saveReplyMs: number;
  private readonly sweeper: NodeJS.Timeout;
  private readonly adapters = new WeakSet<DesignAdapter>();
  private readonly pool: WorkerPool;
  private docs?: DocumentWorker;
  private pending = 0;
  private opening = 0;
  private stopping = false;
  private drained?: () => void;
  private closing?: Promise<void>;
  private maintenance?: Promise<unknown>;
  readonly preview?: GatewayApi['preview'];
  readonly apply?: GatewayApi['apply'];
  readonly list?: SavedDocumentReader['list'];
  readonly createFile?: SavedDocumentReader['createFile'];
  constructor(private readonly createAdapter: (fileId?: string) => DesignAdapter, private readonly baseUrl: string,
    private readonly idleMs = 600_000, private readonly diagnostics = new Diagnostics(), maxWorkers = 2,
    private readonly reader?: SavedDocumentReader,
    private readonly journal = reader ? new RecoveryJournal(baseUrl) : undefined,
    limits: GatewayLimits = {}) {
    this.queueTimeoutMs = limits.queueTimeoutMs ?? 120_000;
    this.saveReplyMs = Math.min(limits.saveReplyMs ?? 55_000, this.queueTimeoutMs);
    const ttl = limits.handleTtlMs ?? 3_600_000;
    this.sweeper = setInterval(() => {
      if (this.stopping || this.maintenance) return;
      for (const [handle, held] of this.idleHandles(ttl)) this.forget(handle, held.entry);
    }, Math.min(ttl, 60_000)).unref();
    this.pool = new WorkerPool(maxWorkers, diagnostics);
    if (reader?.changes) {
      this.preview = async (input, signal, stillAuthorized) => {
        const parsed = previewSchema.safeParse(input);
        if (!parsed.success) throw new GatewayError('INVALID_PREVIEW', `Use one handle, 1–${maxPreviewBoards} distinct board UUIDs and scale 1, 0.5 or 0.25.`);
        return this.use('preview_boards', parsed.data.documentHandle, e => e.worker.preview(parsed.data, signal, stillAuthorized));
      };
      this.apply = async (input, signal) => {
        const result = batchSchema.safeParse(input);
        if (!result.success) throw new GatewayError('INVALID_BATCH', 'Check the operations and batch parameters.');
        const batch = result.data;
        const target = documentPage(batch.url, this.baseUrl, batch.pageId);
        const fileId = target.fileId;
        return this.writeReply(reply => this.dispatch('apply_changes', () => this.workers.get(this.key(fileId)) ?? this.create(fileId),
          entry => entry.worker.applyBatch(target, batch, signal, () =>
            [...this.workers.values()].some(e => e.fileId === fileId && e.adapter.hasResources), reply), signal));
      };
    }
    const create = reader?.createFile?.bind(reader);
    if (create) this.createFile = (input, signal) => {
      const run = () => this.diagnostics.run('create_file', performance.now(), 0, () => create(input, signal));
      if (input.dryRun === true) return this.admit('create_file', run);
      // New IDs cannot invalidate existing handles. Serialize management
      // mutations and check outstanding saves without retiring unrelated editors.
      return this.exclusive(async () => { await this.prepareManagement(); return run(); }, signal);
    };
    const list = reader?.list?.bind(reader);
    if (list) {
      this.list = (options: ListOptions = {}) => this.admit('list_documents', () =>
        this.diagnostics.run('list_documents', performance.now(), 0, () => list(options)));
    }
  }
  // Start the clock before admission. The timer is armed only while checking
  // an accepted write. Shutdown and file admission drain the original promise.
  private writeReply<T>(run: (reply: WriteReply) => Promise<T>) {
    return new Promise<T>((resolve, reject) => {
      const reply = new WriteReply(performance.now() + this.saveReplyMs, error => {
        if (error.code === 'SAVE_PENDING') this.diagnostics.lifecycle('save_pending');
        reject(error);
      });
      run(reply).then(resolve,reject);
    });
  }
  private adapter(fileId?: string) {
    const adapter = this.createAdapter(fileId);
    if (this.adapters.has(adapter)) throw new Error('The adapter factory must return a distinct adapter for every worker');
    this.adapters.add(adapter); return adapter;
  }
  private key(fileId:string) { return currentClient() + ':' + fileId; }
  private create(fileId: string): Entry {
    const adapter = this.adapter(fileId);
    const key=this.key(fileId);
    const shared = [...this.workers.values()].find(e=>e.fileId===fileId)?.worker.queue;
    const slot=this.pool.register(()=>worker.retire(),()=>adapter.hasResources);
    const worker:DocumentWorker=new DocumentWorker(adapter,this.baseUrl,this.idleMs,this.diagnostics,slot,shared ?? new FileQueue(this.queueTimeoutMs),this.reader,
      this.journal && {journal:this.journal,fileId}, () => this.forgetEmpty(entry), handle => this.publish(handle, entry), this.previews);
    const entry: Entry = {key,fileId,adapter,pending:0,worker};
    this.workers.set(key,entry);
    return entry;
  }
  private reject<T>(operation: Operation, error: unknown): Promise<T> {
    return this.diagnostics.run(operation, performance.now(), this.pending, () => Promise.reject(error));
  }
  private async admit<T>(operation: Operation, task: () => Promise<T>): Promise<T> {
    if (this.stopping) return this.reject(operation, new GatewayError('SHUTTING_DOWN', 'The gateway is shutting down.'));
    if (this.maintenance) return this.reject(operation,new GatewayError('BUSY','An exclusive management operation is in progress. No new work was accepted.'));
    if (this.pending >= 128) { this.diagnostics.busy(operation, this.pending); throw new GatewayError('BUSY', 'The gateway queue is full; retry later.'); }
    this.pending++;
    try { return await task(); }
    finally { this.pending--; if (!this.pending) { this.drained?.(); this.drained = undefined; } }
  }
  private dispatch<T>(operation: Operation, getEntry: () => Entry, task: (entry: Entry) => Promise<T>,
    signal?: AbortSignal): Promise<T> {
    return this.admit(operation, async () => {
      let entry: Entry;
      // Only cancel the caller's wait. The previous worker must finish saving and closing.
      try {
        entry = getEntry();
        while (entry.disposing) {
          const closing = entry.disposing;
          const wait = new QueueWait(this.queueTimeoutMs, signal);
          try { await wait.until(() => closing); wait.check(); } finally { wait.finish(); }
          entry = getEntry();
        }
      }
      catch (error) { return await this.reject(operation, error); }
      entry.pending++;
      try { return await task(entry); }
      finally { entry.pending--; this.disposeEmpty(entry); }
    });
  }
  private disposeEmpty(entry: Entry) {
    if (entry.pending || entry.worker.documentCount || entry.disposing || this.stopping) return;
    entry.disposing = entry.worker.shutdown().then(() => this.forgetEmpty(entry)).catch(() => {
      // Keep the adapter until the idle retry can confirm saving.
    }).finally(() => { entry.disposing = undefined; });
  }
  private forgetEmpty(entry: Entry) {
    // A new request may already be waiting behind idle reclamation.
    if (!entry.pending && !entry.worker.documentCount && this.workers.get(entry.key) === entry)
      this.workers.delete(entry.key);
  }
  private target(handle: string) {
    const entry = this.handles.get(handle)?.entry;
    if (!entry || this.key(entry.fileId)!==entry.key) throw new GatewayError('UNKNOWN_DOCUMENT',
      'Open the document again to obtain a valid handle. If this handle had edits, inspect saved data before repeating them.');
    return entry;
  }
  // Pin from admission, including time spent behind another client in the FIFO.
  private async use<T>(operation: Operation, handle: string, task: (entry: Entry) => Promise<T>) {
    let entry: Entry;
    try { entry = this.target(handle); }
    catch (error) { return this.reject<T>(operation, error); }
    const held = this.handles.get(handle)!;
    held.active++;
    try { return await this.dispatch(operation, () => entry, task); }
    finally { held.active--; held.usedAt = performance.now(); }
  }
  private idleHandles(age: number) {
    const cutoff = performance.now() - age;
    return [...this.handles].filter(([, h]) => !h.active && h.usedAt <= cutoff)
      .sort(([, a], [, b]) => a.usedAt - b.usedAt);
  }
  private forget(handle: string, entry: Entry) {
    this.handles.delete(handle);
    entry.worker.release(handle);
    this.disposeEmpty(entry);
  }
  // Pick the victim only after a successful open. Invalid, abandoned and
  // rejected requests cannot evict a handle. Recheck eligibility atomically.
  private publish(handle: string, entry: Entry) {
    if (this.handles.size >= handleLimit) {
      const oldest = this.idleHandles(this.idleMs)[0];
      if (!oldest) throw new GatewayError('DOCUMENT_LIMIT', 'Close unused document handles first.');
      this.forget(oldest[0], oldest[1].entry);
    }
    this.handles.set(handle, { entry, active: 0, usedAt: performance.now() });
  }
  private async newHandle<T>(operation: Operation, task: () => Promise<T>) {
    const reserved = this.handles.size + this.opening;
    if (reserved >= handleLimit && reserved - this.idleHandles(this.idleMs).length >= handleLimit)
      return this.reject<T>(operation, new GatewayError('DOCUMENT_LIMIT', 'Close unused document handles first.'));
    this.opening++;
    try { return await task(); } finally { this.opening--; }
  }
  open(url: string, signal?: AbortSignal) {
    let target;
    try { target = parseDocument(url, this.baseUrl); }
    catch (error) { return this.reject<Awaited<ReturnType<DocumentWorker['open']>>>('open_document', error); }
    return this.dispatch('open_document', () => this.workers.get(this.key(target.fileId)) ?? this.create(target.fileId),
      entry => this.newHandle('open_document', () => entry.worker.open(target.url, signal)), signal);
  }
  read(url: string, options: ReadOptions = {}) {
    let target;
    try {
      target = parseDocument(url, this.baseUrl);
      if (!this.reader) throw new GatewayError('READ_UNAVAILABLE', 'The backend reader is not configured.');
    } catch (error) { return this.reject<Awaited<ReturnType<SavedDocumentReader['read']>>>('read_document', error); }
    return this.dispatch('read_document', () => this.workers.get(this.key(target.fileId)) ?? this.create(target.fileId),
      entry => entry.worker.readSaved(async () => {
        const result = await this.reader!.read(target, options);
        const recovery = this.journal?.currentBlock(target.fileId);
        if (!recovery) return result;
        const notice = recovery.reason === 'SAVE_UNCONFIRMED' ? {
          recovery, unsavedEdits: true,
          warning: 'Recent edits may be missing from this saved version. Editing is paused. Review the saved data before resuming.',
        } : { recovery };
        const content = [...result.content];
        const part = content[0];
        if (part?.type === 'text') content[0] = { ...part, text: encodeReadOutput({ ...JSON.parse(part.text), ...notice }) };
        return { ...result, content, _meta: { ...result._meta, ...notice } };
      }));
  }
  async pendingReviews() {
    if (!this.journal) throw new GatewayError('RECOVERY_UNAVAILABLE','No recovery journal is configured.');
    return this.journal.pending();
  }
  async acknowledge(url:string,id:string,snapshotId:string,discard = false) {
    const target=parseDocument(url,this.baseUrl);
    if (!this.reader || !this.journal) throw new GatewayError('READ_UNAVAILABLE','Saved reads are required.');
    return this.exclusive(async()=>{
      const marker=await this.journal!.lookup(target.fileId);
      if (!marker || marker.id!==id) throw new GatewayError('RECOVERY_CHANGED','Check the latest recovery record.');
      const verify = async () => {
        this.reader!.invalidate?.(target.fileId);
        const result=await this.reader!.read(target,{snapshotId});
        const first=result.content[0];
        if (result.isError || first?.type!=='text' || JSON.parse(first.text).snapshotId!==snapshotId)
          throw new GatewayError('SNAPSHOT_CHANGED','Read the file again before resuming.');
      };
      const editors = () => [...this.workers.values()].filter(e=>e.fileId===target.fileId);
      try { await this.releaseEntries(editors()); }
      catch (error) {
        if (!(error instanceof GatewayError) || error.code !== 'SAVE_UNCONFIRMED') throw error;
        if (!discard) throw new GatewayError('UNSAVED_EDITOR',
          'The editor cannot confirm saving. Keep the file paused or explicitly discard unconfirmed in-memory edits after review.',true);
        // A local operator approved discarding only the remaining editors of
        // this file. Check for a late save both before and after closing them.
        await verify();
        await this.releaseEntries(editors(),true);
      }
      await verify();
      await this.journal!.acknowledge(target.fileId,id);
    });
  }
  openPage(handle: string, pageId: string, signal?: AbortSignal) {
    return this.use('open_page', handle, entry =>
      this.newHandle('open_page', () => entry.worker.openPage(handle, pageId, signal)));
  }
  inspect(handle: string) { return this.use('inspect_document', handle, e => e.worker.inspect(handle)); }
  execute(handle: string, code: string, save: SaveMode = 'wait', options: ExecuteOptions = {}) {
    if (options.scope==='management') return this.writeReply(reply => this.exclusive(async()=>{
      const entry=this.target(handle);
      await this.journal?.assertReady(entry.fileId);
      await this.prepareManagement();
      let result;
      try { result = await entry.worker.execute(handle, code, 'wait', options, reply); }
      finally {
        this.reader?.clear();
        try { await this.releaseEntries([...this.workers.values()]); }
        catch (error) {
          // Failed workers own their slots until idle cleanup succeeds, but
          // management invalidates their handles along with everyone else's.
          for (const [id,held] of this.handles) held.entry.worker.release(id);
          this.handles.clear();
          // A cleanup failure must never replace the script's exception or
          // invite a replay of an already completed management operation.
          if (result) {
            if (!browserCloseFailed(error)) throw error;
            result = {...result, _meta:{...result._meta, cleanupError:'BROWSER_CLOSE_FAILED'}};
          }
        }
      }
      return result;
    }, options.signal));
    return this.writeReply(reply => this.use('execute_code', handle, e => e.worker.execute(handle, code, save, options, reply)));
  }
  queuedByUrl(url: string, queueId: string, cancel: boolean) {
    const { fileId } = parseDocument(url, this.baseUrl);
    const queue = this.workers.get(this.key(fileId))?.worker.queue;
    if (!cancel) return queue?.status(queueId) ?? { state: 'absent', ahead: 0 };
    if (!queue) throw new GatewayError('NOT_QUEUED', 'No waiting job. Check the saved result before submitting a new edit.');
    return queue.cancel(queueId);
  }
  queued(handle:string, queueId:string, cancel:boolean) {
    const queue=this.target(handle).worker.queue;
    return cancel ? queue.cancel(queueId) : queue.status(queueId);
  }
  flush(handle: string) { return this.use('flush_document', handle, e => e.worker.flush(handle)); }
  async exportSavedFill(url: string, shapeId: string, pageId?: string, snapshotId?: string) {
    const target = documentPage(url, this.baseUrl, pageId);
    const read = this.reader?.readFill?.bind(this.reader);
    if (!read) throw new GatewayError('READ_UNAVAILABLE', 'The saved image reader is not configured.');
    return this.dispatch('export_saved_fill', () => this.workers.get(this.key(target.fileId)) ?? this.create(target.fileId),
      entry => entry.worker.readSaved(() => read(target, shapeId, snapshotId), 'export_saved_fill'));
  }
  export(handle: string, args: ExportOptions) { return this.use('export_shape', handle, e => e.worker.export(handle, args)); }
  closeDocument(handle: string) {
    return this.use('close_document', handle, async entry => {
      const result = await entry.worker.closeDocument(handle); this.handles.delete(handle);
      return { ...result, remainingFileHandles: [...this.handles.values()].filter(owner=>owner.entry.fileId===entry.fileId).length, remainingHandles: this.handles.size };
    });
  }
  documentation(name: 'high_level_overview' | 'penpot_api_info', args: Record<string, unknown>) {
    return this.admit(name, () => {
      this.docs ??= new DocumentWorker(this.adapter(), this.baseUrl, this.idleMs, this.diagnostics,
        undefined, new FileQueue(this.queueTimeoutMs));
      return this.docs.documentation(name, args);
    });
  }
  status(url?: string) { return this.admit('gateway_status', () => this.checkStatus(url)); }
  private async checkStatus(url?: string) {
    const file = url ? parseDocument(url, this.baseUrl) : undefined;
    const check = async (fn?: () => Promise<unknown>) => {
      if (!fn) return 'unchecked';
      try { await fn(); return 'ok'; }
      catch (error) { return error instanceof GatewayError ? error.code : 'unavailable'; }
    };
    const adapter = this.adapter();
    // The sidecar probe is independent of the signed-in backend checks.
    const upstreamCheck = check(adapter.checkUpstream?.bind(adapter));
    const login = await check(this.reader?.checkLogin?.bind(this.reader));
    const read = login === 'ok' && this.list ? await check(() => this.list!({ limit: 1 })) : 'unchecked';
    let canEdit: boolean | 'unchecked' = 'unchecked';
    const access = file && login === 'ok' ? await check(async () => {
      const result = await this.read(file.url);
      const part = result.content[0];
      if (part?.type === 'text') canEdit = JSON.parse(part.text).canEdit ?? 'unchecked';
    }) : 'unchecked';
    const upstream = await upstreamCheck;
    const worker = file ? this.workers.get(this.key(file.fileId)) : undefined;
    const recovery = file && access === 'ok' ? this.journal?.currentBlock(file.fileId) : undefined;
    return {login, read, upstream, automaticLogin: !!this.reader?.automaticLogin, writeMode: this.reader?.changes?.writeMode, editor: worker?.adapter.editorStatus ?? 'unchecked',
      fileRead: access, fileEdit: canEdit, recovery, browsers: this.pool.residentCount, pending: Math.max(0, this.pending - 1),
      ...(this.reader?.automaticLogin && login !== 'ok' ? {next:'Check automatic login settings, account, network and password file. Do not share credentials.'}
        : login === 'AUTH_REQUIRED' ? {next:'Run ./setup login on the server.'}
        : upstream !== 'ok' && read === 'ok' ? {next:'Saved reads are available. Check ./setup status before using browser tools.'} : {})};
  }
  private async prepareManagement() {
    for (const item of [...this.workers.values()]) {
      await item.disposing;
      if (this.workers.has(item.key)) await item.worker.drainEditor();
    }
    await this.journal?.assertManagementReady();
  }
  private async exclusive<T>(task:()=>Promise<T>, signal?: AbortSignal):Promise<T> {
    if (this.stopping || this.maintenance) throw new GatewayError('BUSY','Wait for the active maintenance operation to finish.');
    const operation = Promise.resolve().then(async()=>{
      if (this.pending) {
        const wait = new QueueWait(this.queueTimeoutMs, signal);
        try { await wait.until(() => new Promise<void>(resolve => { this.drained = resolve; })); }
        finally { wait.finish(); this.drained = undefined; }
      }
      if (signal?.aborted) throw new GatewayError('CANCELLED', 'Request cancelled before dispatch.');
      return task();
    });
    this.maintenance=operation;
    try { return await operation; } finally { this.maintenance=undefined; }
  }
  private async releaseEntries(entries:Entry[], discard = false) {
    const results=await Promise.allSettled(entries.map(async entry=>{
      await entry.disposing;
      if (this.workers.get(entry.key)!==entry) return;
      await entry.worker.shutdown(discard);
      for (const [handle,owner] of this.handles) if (owner.entry===entry) this.handles.delete(handle);
      this.workers.delete(entry.key);
    }));
    // A delayed browser exit must not hide another editor's save failure.
    const failures=results.filter(r=>r.status==='rejected');
    if (failures.length) throw (failures.find(r=>!browserCloseFailed(r.reason)) ?? failures[0]).reason;
  }
  async releaseDisabled(allowed:Set<string>) {
    const disabled=(entry:Entry)=>!allowed.has(entry.key.split(':')[0]);
    if (![...this.workers.values()].some(disabled)) return;
    await this.exclusive(()=>this.releaseEntries([...this.workers.values()].filter(disabled)));
  }
  shutdown(): Promise<void> {
    this.closing ??= this.shutdownWorkers().finally(() => { this.closing = undefined; });
    return this.closing;
  }
  private async shutdownWorkers() {
    this.stopping = true;
    await this.maintenance?.catch(()=>{});
    if (this.pending) await new Promise<void>(resolve => { this.drained = resolve; });
    const results=await Promise.allSettled([
      this.releaseEntries([...this.workers.values()]),
      this.docs?.shutdown().then(()=>{this.docs=undefined;}),
    ]);
    const failure=results.find(r=>r.status==='rejected');
    if (failure?.status==='rejected') {this.stopping=false;throw failure.reason;}
    clearInterval(this.sweeper);
    this.handles.clear(); this.workers.clear(); this.previews.batch = undefined;
    this.reader?.clear();
  }
}
