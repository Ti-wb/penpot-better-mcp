import type { DesignAdapter, DiscardResult, ExportOptions, SaveMode } from './adapter.js';
import { DocumentWorker } from './document-worker.js';
import { parseDocument } from './document.js';
import { Diagnostics, type Operation } from './diagnostics.js';
import { GatewayError } from './errors.js';
import { WorkerPool } from './worker-pool.js';
import type { ReadOptions, SavedDocumentReader } from './backend-reader.js';
import { normalizeRenderRequest, type RenderRequest } from './board-renderer.js';

export type GatewayApi = Pick<DocumentWorker, 'open' | 'openPage' | 'inspect' | 'execute' | 'flush' | 'export' | 'render' | 'documentation' | 'closeDocument' | 'shutdown'> & {
  read?: (url: string, options?: ReadOptions) => ReturnType<SavedDocumentReader['read']>;
  discard(url: string): Promise<DiscardResult & { fileId: string }>;
};
export interface GatewayLimits { /** Unused handles expire after this. */ handleTtlMs?: number; /** Calls queued longer than this are dropped unstarted. */ queueTimeoutMs?: number; }
interface Entry { fileId: string; worker: DocumentWorker; pending: number; disposing?: Promise<void>; }
interface Handle { entry: Entry; active: number; usedAt: number; }

/** One queue/adapter per file, sharing a bounded warm-browser pool. */
export class Gateway implements GatewayApi {
  private readonly workers = new Map<string, Entry>();
  private readonly handles = new Map<string, Handle>();
  private readonly adapters = new WeakSet<DesignAdapter>();
  private readonly pool: WorkerPool;
  private docs?: DocumentWorker;
  private pending = 0;
  private opening = 0;
  private stopping = false;
  private drained?: () => void;
  private closing?: Promise<void>;
  private sweeper?: NodeJS.Timeout;
  constructor(private readonly createAdapter: (fileId?: string) => DesignAdapter, private readonly baseUrl: string,
    private readonly idleMs = 600_000, private readonly diagnostics = new Diagnostics(), maxWorkers = 2,
    private readonly reader?: SavedDocumentReader, private readonly limits: GatewayLimits = {}) {
    this.pool = new WorkerPool(maxWorkers, diagnostics);
    this.startSweeper();
  }
  private adapter(fileId?: string) {
    const adapter = this.createAdapter(fileId);
    if (this.adapters.has(adapter)) throw new Error('The adapter factory must return a distinct adapter for every worker');
    this.adapters.add(adapter); return adapter;
  }
  private create(fileId: string): Entry {
    const adapter = this.adapter(fileId);
    const entry = { fileId, pending: 0, worker: new DocumentWorker(adapter, this.baseUrl, this.idleMs, this.diagnostics,
      this.pool.register(() => adapter.close(), () => adapter.hasResources), this.limits.queueTimeoutMs) };
    this.workers.set(fileId, entry); return entry;
  }
  private reject<T>(operation: Operation, error: unknown): Promise<T> {
    return this.diagnostics.run(operation, performance.now(), this.pending, () => Promise.reject(error));
  }
  private async admit<T>(operation: Operation, task: () => Promise<T>): Promise<T> {
    if (this.stopping) return this.reject(operation, new GatewayError('SHUTTING_DOWN', 'The gateway is shutting down.'));
    if (this.pending >= 128) { this.diagnostics.busy(operation, this.pending); throw new GatewayError('BUSY', 'The gateway queue is full; retry later.'); }
    this.pending++;
    try { return await task(); }
    finally { this.pending--; if (!this.pending) { this.drained?.(); this.drained = undefined; } }
  }
  private dispatch<T>(operation: Operation, getEntry: () => Entry, task: (entry: Entry) => Promise<T>): Promise<T> {
    return this.admit(operation, async () => {
      let entry: Entry;
      // An open waits for empty-worker disposal before reusing the file key.
      try { entry = getEntry(); while (entry.disposing) { await entry.disposing; entry = getEntry(); } }
      catch (error) { return await this.reject(operation, error); }
      entry.pending++;
      try { return await task(entry); }
      finally { entry.pending--; this.disposeEmpty(entry); }
    });
  }
  private disposeEmpty(entry: Entry) {
    if (entry.pending || entry.worker.documentCount || entry.disposing || this.stopping) return;
    entry.disposing = entry.worker.shutdown().then(() => {
      if (this.workers.get(entry.fileId) === entry) this.workers.delete(entry.fileId);
    }).catch(() => {
      // Keep the adapter if it refuses to confirm saving. No forced eviction.
    }).finally(() => { entry.disposing = undefined; });
  }
  private target(handle: string) {
    const held = this.handles.get(handle);
    if (!held) throw new GatewayError('UNKNOWN_DOCUMENT', 'Open the document again to obtain a valid handle. If this handle had edits, inspect saved data before repeating them.');
    return held.entry;
  }
  private remember(handle: string, entry: Entry) { this.handles.set(handle, { entry, active: 0, usedAt: performance.now() }); }
  /** Keeps a handle in use from acceptance until its operation settles. */
  private async using<T>(handle: string, task: () => Promise<T>): Promise<T> {
    const held = this.handles.get(handle);
    if (held) held.active++;
    try { return await task(); }
    finally { if (held) { held.active--; held.usedAt = performance.now(); } }
  }
  private use<T>(operation: Operation, handle: string, task: (entry: Entry) => Promise<T>) {
    return this.using(handle, () => this.dispatch(operation, () => this.target(handle), task));
  }
  /** Clients can disappear without closing handles, or before receiving one. */
  private releaseIdleHandle() {
    if (this.stopping || this.pending >= 128) return;
    let oldest: [string, Handle] | undefined;
    for (const item of this.handles) if (!item[1].active && (!oldest || item[1].usedAt < oldest[1].usedAt)) oldest = item;
    if (!oldest || performance.now() - oldest[1].usedAt < this.idleMs) return;
    this.forget(oldest[0], oldest[1].entry);
  }
  private forget(handle: string, entry: Entry) {
    this.handles.delete(handle); entry.worker.release(handle);
    // An emptied worker still confirms its saves before closing its browser.
    this.disposeEmpty(entry);
  }
  private startSweeper() {
    const ttl = this.limits.handleTtlMs;
    if (!ttl || !Number.isFinite(ttl)) return;
    this.sweeper = setInterval(() => {
      if (this.stopping) return;
      for (const [handle, held] of [...this.handles]) {
        if (!held.active && performance.now() - held.usedAt >= ttl) this.forget(handle, held.entry);
      }
    }, Math.min(ttl, 60_000)).unref();
  }
  private async newHandle<T extends {documentHandle?: string}>(operation: Operation, task: () => Promise<T>, source?: string) {
    if (this.handles.size + this.opening >= 128 && (source === undefined || this.handles.has(source))) this.releaseIdleHandle();
    if (this.handles.size + this.opening >= 128) return this.reject<T>(operation, new GatewayError('DOCUMENT_LIMIT', 'Close unused document handles first.'));
    this.opening++;
    try { return await task(); } finally { this.opening--; }
  }
  open(url: string) {
    let target;
    try { target = parseDocument(url, this.baseUrl); }
    catch (error) { return this.reject<Awaited<ReturnType<DocumentWorker['open']>>>('open_document', error); }
    return this.newHandle('open_document', () => this.dispatch('open_document', () => this.workers.get(target.fileId) ?? this.create(target.fileId), async entry => {
      const result = await entry.worker.open(target.url);
      if (result.documentHandle) this.remember(result.documentHandle, entry);
      return result;
    }));
  }
  read(url: string, options: ReadOptions = {}) {
    let target;
    try {
      target = parseDocument(url, this.baseUrl);
      if (!this.reader) throw new GatewayError('READ_UNAVAILABLE', 'The backend reader is not configured.');
    } catch (error) { return this.reject<Awaited<ReturnType<SavedDocumentReader['read']>>>('read_document', error); }
    return this.dispatch('read_document', () => this.workers.get(target.fileId) ?? this.create(target.fileId),
      entry => entry.worker.readSaved(unsavedEdits => this.reader!.read(target, options, unsavedEdits)));
  }
  /** By URL, because a stuck file can no longer hand out handles. */
  async discard(url: string) {
    let target: ReturnType<typeof parseDocument>;
    try { target = parseDocument(url, this.baseUrl); }
    catch (error) { return this.reject<DiscardResult & { fileId: string }>('discard_editor', error); }
    const { fileId } = target;
    if (!this.workers.has(fileId)) return { fileId, editorClosed: false, editsLost: false };
    const result = await this.dispatch('discard_editor', () => this.workers.get(fileId) ?? this.create(fileId), entry => entry.worker.discard());
    return { fileId, ...result };
  }
  /** Routed by fileId, so renders queue behind that file's edits and share its browser slot. */
  render(input: RenderRequest) {
    let request: RenderRequest;
    try { request = normalizeRenderRequest(input); }
    catch (error) { return this.reject<Awaited<ReturnType<DocumentWorker['render']>>>('render_boards', error); }
    return this.dispatch('render_boards', () => this.workers.get(request.fileId) ?? this.create(request.fileId), entry => entry.worker.render(request));
  }
  openPage(handle: string, pageId: string) {
    return this.using(handle, () => this.newHandle('open_page', () => this.dispatch('open_page', () => this.target(handle), async entry => {
      const result = await entry.worker.openPage(handle, pageId);
      if (result.documentHandle) this.remember(result.documentHandle, entry);
      return result;
    }), handle));
  }
  inspect(handle: string) { return this.use('inspect_document', handle, e => e.worker.inspect(handle)); }
  execute(handle: string, code: string, save: SaveMode = 'wait') { return this.use('execute_code', handle, e => e.worker.execute(handle, code, save)); }
  flush(handle: string) { return this.use('flush_document', handle, e => e.worker.flush(handle)); }
  export(handle: string, args: ExportOptions) { return this.use('export_shape', handle, e => e.worker.export(handle, args)); }
  closeDocument(handle: string) {
    return this.use('close_document', handle, async entry => {
      const result = await entry.worker.closeDocument(handle); this.handles.delete(handle);
      return { ...result, remainingFileHandles: result.remainingHandles, remainingHandles: this.handles.size };
    });
  }
  documentation(name: 'high_level_overview' | 'penpot_api_info', args: Record<string, unknown>) {
    return this.admit(name, () => {
      this.docs ??= new DocumentWorker(this.adapter(), this.baseUrl, this.idleMs, this.diagnostics);
      return this.docs.documentation(name, args);
    });
  }
  shutdown(): Promise<void> {
    this.closing ??= this.shutdownWorkers().finally(() => { this.closing = undefined; });
    return this.closing;
  }
  private async shutdownWorkers() {
    this.stopping = true;
    if (this.pending) await new Promise<void>(resolve => { this.drained = resolve; });
    const entries = [...this.workers.values()];
    const results = await Promise.allSettled([
      ...entries.map(async entry => { await entry.disposing; await entry.worker.shutdown(); }),
      ...(this.docs ? [this.docs.shutdown()] : []),
    ]);
    entries.forEach((entry, index) => {
      if (results[index].status !== 'fulfilled') return;
      for (const [handle, owner] of this.handles) if (owner.entry === entry) this.handles.delete(handle);
      this.workers.delete(entry.fileId);
    });
    if (this.docs && results[entries.length].status === 'fulfilled') this.docs = undefined;
    const failure = results.find(result => result.status === 'rejected');
    if (failure?.status === 'rejected') { this.stopping = false; throw failure.reason; }
    clearInterval(this.sweeper);
    this.handles.clear(); this.workers.clear();
    this.reader?.clear();
  }
}
