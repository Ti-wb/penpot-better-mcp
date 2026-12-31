import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { GatewayError } from './errors.js';
import type { DocumentTarget } from './document.js';

/** Report an unknown outcome before bounded rescue. The execution promise
 * still owns its slot, admission and FIFO until the editor has retired. */
export type OnTimeout = (error: GatewayError) => Promise<void>;
/** Observe an accepted result and optionally time its save check. */
export type OnConfirm = (result: CallToolResult) => (() => void) | undefined;
export type OnInvalidate = (fileId: string, reason: 'save' | 'retire') => void;
export interface PreviewOptions { scale: 1 | 0.5 | 0.25; startedAt: number; }
export type SaveMode = 'wait' | 'deferred';
export interface ExportOptions { shapeId: string; format: 'png' | 'svg'; mode?: 'shape' | 'fill'; }

/** Operation boundary for a future backend API adapter. No browser types cross it. */
export interface DesignAdapter {
  /** Resources still owned by this adapter, including after a failed close. */
  readonly hasResources: boolean;
  /** A previous browser must finish closing before this slot can restart. */
  readonly retirementPending?: boolean;
  /** A completed plugin call spent the layout deadline waiting to start. */
  readonly stalled?: boolean;
  readonly editorOpenedAt?: number;
  /** Cache eviction hint only. Every read still checks with the server. */
  onInvalidate?(invalidate: OnInvalidate): void;
  readonly editorStatus?: 'ready' | 'offline' | 'starting' | 'idle';
  checkUpstream?(): Promise<void>;
  open(target: DocumentTarget): Promise<CallToolResult>;
  openPage(source: DocumentTarget, target: DocumentTarget): Promise<CallToolResult>;
  prepareExecution?(target: DocumentTarget): Promise<void>;
  execute(target: DocumentTarget, code: string, save?: SaveMode, onTimeout?: OnTimeout, onConfirm?: OnConfirm): Promise<CallToolResult>;
  flush(target: DocumentTarget): Promise<CallToolResult>;
  /** Confirm active work without activating another target; retire a lost worker. */
  flushPending(limitMs?: number): Promise<void>;
  preview?(target: DocumentTarget, ids: string[], signal: AbortSignal, options: PreviewOptions): Promise<CallToolResult>;
  exportShape(target: DocumentTarget, args: ExportOptions): Promise<CallToolResult>;
  documentation(name: 'high_level_overview' | 'penpot_api_info', args: Record<string, unknown>): Promise<CallToolResult>;
  /** Release bookkeeping after a handle is discarded; does not flush or close. */
  release(target: DocumentTarget): void;
  /** Discard is reserved for explicit local recovery of a reviewed, blocked file. */
  close(discard?: boolean): Promise<void>;
}
