import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { Plan } from './changes.js';
import { GatewayError } from './errors.js';

export type Operation = 'create_file' | 'gateway_status' | 'list_documents' | 'read_document' | 'open_document' | 'open_page' | 'inspect_document' | 'apply_changes' | 'execute_code' | 'flush_document' | 'export_shape' | 'preview_boards' | 'export_saved_fill' | 'close_document' | 'high_level_overview' | 'penpot_api_info' | 'idle_reclaim' | 'worker_eviction' | 'shutdown';
type Phase = 'activationMs' | 'upstreamMs' | 'renderMs' | 'saveMs' | 'cleanupMs' | 'workerWaitMs' | 'backendMs';
type Lifecycle = 'browser_started' | 'browser_closed' | 'editor_ready' | 'editor_lost' | 'page_selected' | 'rescue_save_observed' | 'rescue_no_pending' | 'rescue_unconfirmed'
  | 'editor_stalled' | 'slow_script' | 'editor_recycled' | 'save_unconfirmed' | 'save_pending';
type RecordSink = (record: Record<string, unknown>) => void;
type Timing = Record<Phase,number> & { backendCalls: number; backendBytes:number; cacheRevalidations: number; upstreamCalls: number; connectionProbeRetries: number; };
export interface PreviewStats {
  requestedBoards: number;
  returnedBoards: number;
  failedBoards: number;
  scale: 1 | 0.5 | 0.25;
  previewSource: 'none' | 'live' | 'snapshot';
  pngBytes: number;
  imageBytes: number[];
}
interface Scope {
  requestId: string;
  operation: Operation;
  workerId?: string;
  timing: Timing;
  phase?: Phase;
  live: { value: boolean };
  batch?: Pick<Plan, 'route' | 'reason'> & { dryRun: boolean; verified?: boolean };
  preview?: PreviewStats;
}

export interface BrowserClosure {
  forced: boolean;
  reason: 'lost' | 'slow_start' | 'forced' | 'idle_reclaim' | 'worker_eviction' | 'close_document' | 'shutdown' | 'restart';
  openedAt?: number;
}
type LifecycleDetails = Partial<BrowserClosure> & { waitMs?: number; scriptMs?: number };

function toolResult(value: unknown): { isError?: unknown; content?: unknown } | undefined {
  if (!value || typeof value !== 'object') return;
  const object = value as Record<string, unknown>;
  return (object.result && typeof object.result === 'object' ? object.result : object) as ReturnType<typeof toolResult>;
}
function contentBytes(result: ReturnType<typeof toolResult>): number {
  if (!Array.isArray(result?.content)) return 0;
  return result.content.reduce((total, item) => total + (typeof item?.text === 'string' ? Buffer.byteLength(item.text) : typeof item?.data === 'string' ? Buffer.byteLength(item.data) : 0), 0);
}
function resultError(result: ReturnType<typeof toolResult>): string | undefined {
  if (!result?.isError) return;
  const first = Array.isArray(result.content) ? result.content.find(item => item?.type === 'text')?.text : undefined;
  // Never log an upstream error message; it can contain user code or data.
  if (typeof first === 'string' && first.length < 4096) {
    try {
      const { code } = JSON.parse(first);
      if (['DOCUMENT_CONTEXT_CHANGED', 'PLUGIN_PERMISSION_DENIED', 'SCRIPT_SYNTAX_ERROR', 'PREVIEW_FAILED', 'PLUGIN_UNAVAILABLE', 'BUSY'].includes(code)) return code;
    } catch { /* Plain upstream errors have no structured code. */ }
  }
  return 'UPSTREAM_TOOL_ERROR';
}

/** Fixed, non-sensitive fields only. Disabled instances bypass ALS and clocks. */
export class Diagnostics {
  private readonly context = new AsyncLocalStorage<Scope>();
  constructor(private readonly sink?: RecordSink) {}
  private emit(record: Record<string, unknown>) {
    try { this.sink?.({ eventVersion: 1, at: new Date().toISOString(), ...record }); } catch { /* Logging must not change tool outcomes. */ }
  }
  async run<T>(operation: Operation, queuedAt: number, queuedAhead: number, task: () => Promise<T>, workerId?: string): Promise<T> {
    if (!this.sink) return task();
    const started = performance.now();
    const scope: Scope = { requestId: randomUUID(), operation, workerId, live: { value: true }, timing: { activationMs: 0, upstreamMs: 0, renderMs: 0, saveMs: 0, cleanupMs: 0, workerWaitMs: 0, backendMs: 0, backendCalls: 0, backendBytes:0, cacheRevalidations: 0, upstreamCalls: 0, connectionProbeRetries: 0 } };
    return this.context.run(scope, async () => {
      let value: T | undefined, errorCode: string | undefined;
      try { value = await task(); errorCode = resultError(toolResult(value)); return value; }
      catch (error) { errorCode = error instanceof GatewayError ? error.code : 'OPERATION_FAILED'; throw error; }
      finally {
        scope.live.value = false;
        const timing = Object.fromEntries(Object.entries(scope.timing).map(([key, value]) => [key, Math.round(Math.max(0, value) * 100) / 100]));
        this.emit({ event: 'request', requestId: scope.requestId, ...(workerId ? {workerId} : {}), operation, outcome: errorCode ? 'error' : 'ok', ...(errorCode ? { errorCode } : {}),
          queuedAhead, queueMs: Math.round((started - queuedAt) * 100) / 100, totalMs: Math.round((performance.now() - queuedAt) * 100) / 100,
          ...scope.batch, ...scope.preview, ...timing, responseContentBytes: contentBytes(toolResult(value)) });
      }
    });
  }
  preview(requestedBoards: number, scale: PreviewStats['scale'] = 1) {
    const scope = this.sink ? this.context.getStore() : undefined;
    if (scope?.operation !== 'preview_boards') return;
    scope.preview = {requestedBoards, scale, returnedBoards:0, failedBoards:requestedBoards, previewSource:'none', pngBytes:0, imageBytes:[]};
    return scope.preview;
  }
  batch({ route, reason }: Pick<Plan, 'route' | 'reason'>, dryRun: boolean) {
    const scope = this.context.getStore();
    if (scope?.operation === 'apply_changes') scope.batch = { route, reason, dryRun };
  }
  verified(ok: boolean) {
    const batch = this.context.getStore()?.batch;
    if (batch) batch.verified = ok;
  }
  busy(operation: Operation, queuedAhead: number) {
    this.emit({ event: 'request', requestId: randomUUID(), operation, outcome: 'rejected', errorCode: 'BUSY', queuedAhead, queueMs: 0, totalMs: 0 });
  }
  // A request can first drain another credential's editor in the same file.
  // Keep the request and its phase accounting, but identify the actual worker.
  forWorker<T>(workerId: string, task: () => Promise<T>): Promise<T> {
    const scope = this.sink ? this.context.getStore() : undefined;
    if (!scope?.live.value || scope.workerId === workerId) return task();
    return this.context.run({...scope, workerId}, task);
  }
  async span<T>(phase: Phase, task: () => Promise<T>): Promise<T> {
    const scope = this.sink ? this.context.getStore() : undefined;
    if (!scope?.live.value) return task();
    const start = performance.now();
    try { return await this.context.run({ ...scope, phase }, task); }
    finally {
      const duration = performance.now() - start;
      scope.timing[phase] += duration;
      // Phases are exclusive, so setup/teardown do not double-count nested RPCs or saving.
      if (scope.phase) scope.timing[scope.phase] -= duration;
    }
  }
  bytes(length:number) {
    const scope = this.sink ? this.context.getStore() : undefined;
    if (scope?.live.value) scope.timing.backendBytes+=length;
  }
  count(name: 'upstreamCalls' | 'connectionProbeRetries' | 'backendCalls' | 'cacheRevalidations') {
    const scope = this.sink ? this.context.getStore() : undefined;
    if (scope?.live.value) scope.timing[name]++;
  }
  browserClosure(forced: boolean, editor?: {openedAt:number; lost:boolean; stalled?:boolean}): BrowserClosure | undefined {
    if (!this.sink) return;
    const scope = this.context.getStore();
    const operation = scope?.live.value ? scope.operation : undefined;
    let reason: BrowserClosure['reason'] = 'restart';
    if (editor?.lost) reason = 'lost';
    else if (editor?.stalled) reason = 'slow_start';
    else if (forced) reason = 'forced';
    else if (operation === 'idle_reclaim' || operation === 'worker_eviction' ||
             operation === 'close_document' || operation === 'shutdown') reason = operation;
    return {forced, reason, openedAt:editor?.openedAt};
  }
  lifecycle(event: Lifecycle, details?: LifecycleDetails) {
    if (!this.sink) return;
    const scope = this.context.getStore();
    const {forced=false, openedAt, reason, waitMs, scriptMs} = details ?? {};
    this.emit({ event, ...(scope?.live.value ? { requestId: scope.requestId, operation:scope.operation, ...(scope.workerId ? {workerId:scope.workerId} : {}) } : {}),
      forced, ...(reason && {reason}), ...(waitMs !== undefined && {waitMs,scriptMs}),
      ...(openedAt !== undefined && {ageMs:Math.max(0,Math.round(performance.now()-openedAt))}),
      nodeRssBytes: process.memoryUsage().rss });
  }
}
