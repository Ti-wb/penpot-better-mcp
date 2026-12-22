import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { DocumentTarget } from './document.js';
import type { RenderRequest } from './board-renderer.js';

export type SaveMode = 'wait' | 'deferred';
export interface ExportOptions { shapeId: string; format: 'png' | 'svg'; mode?: 'shape' | 'fill'; }

export interface DiscardResult { editorClosed: boolean; editsLost: boolean; }

/** Operation boundary for a future backend API adapter. No browser types cross it. */
export interface DesignAdapter {
  /** Resources still owned by this adapter, including after a failed close. */
  readonly hasResources: boolean;
  /** Set while a timed-out editor is still saving and closing. Never rejects. */
  readonly retiring?: Promise<void>;
  open(target: DocumentTarget): Promise<CallToolResult>;
  openPage(source: DocumentTarget, target: DocumentTarget): Promise<CallToolResult>;
  execute(target: DocumentTarget, code: string, save?: SaveMode): Promise<CallToolResult>;
  flush(target: DocumentTarget): Promise<CallToolResult>;
  /** Confirm active work without activating another target; retire a lost worker. */
  flushPending(limitMs?: number): Promise<void>;
  exportShape(target: DocumentTarget, args: ExportOptions): Promise<CallToolResult>;
  /** Render boards from saved data as PNGs, outside the editor page. */
  renderBoards(request: RenderRequest): Promise<CallToolResult>;
  documentation(name: 'high_level_overview' | 'penpot_api_info', args: Record<string, unknown>): Promise<CallToolResult>;
  /** Release bookkeeping after a handle is discarded; does not flush or close. */
  release(target: DocumentTarget): void;
  close(): Promise<void>;
  /** Save if still possible, then close even when that drops unsaved edits. */
  discard(): Promise<DiscardResult>;
}
