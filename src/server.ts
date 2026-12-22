import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { GatewayApi } from './gateway.js';
import { GatewayError, publicError } from './errors.js';
import { gatewayInstructions } from './instructions.js';
import { requestSignal } from './request-context.js';
import { readOptionsSchema } from './backend-reader.js';
import { RENDER_MAX_BOARDS, RENDER_MAX_SCALE, RENDER_MIN_SCALE } from './board-renderer.js';

function json(value: unknown): CallToolResult { return { content: [{ type: 'text', text: JSON.stringify(value) }] }; }
export function createMcpServer(gateway: GatewayApi) {
  const server = new McpServer({ name: 'penpot-better-mcp', version: '0.1.0' }, {
    instructions: gatewayInstructions,
  });
  const safe = <T>(fn: (args: T) => Promise<CallToolResult>) => async (args: T, extra?: { signal: AbortSignal }) => {
    try { return await (extra ? requestSignal.run(extra.signal, () => fn(args)) : fn(args)); } catch (error) { return { ...json(publicError(error)), isError: true }; }
  };
  const handle = { documentHandle: z.string().uuid() };
  if (gateway.read) server.registerTool('read_document', {
    description: 'Read saved Penpot data directly over HTTP without opening a browser or document handle. Use summary for file/pages/counts, or shapes for paginated raw backend fields (camelCase; frame means Plugin board). pageId defaults to the URL page or first page. Select fields such as content, fills, strokes or layout; id is always included. Reuse snapshotId while paging to detect edits. Waits for earlier writes in this gateway; if they cannot be confirmed, returns the last saved version with unsavedEdits=true. Other editors\' unsaved changes are unavailable. Every call revalidates access with Penpot. SVG/PNG, layout computation and Plugin JavaScript still need browser tools.',
    inputSchema: { url: z.string().max(4096), ...readOptionsSchema.shape },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, safe(({url, ...options}) => gateway.read!(url, options)));
  server.registerTool('open_document', { description: 'Open an editor file URL in a managed headless browser. Returns a handle bound to the file and to page-id when the URL specifies it. Use open_page to select another page with a new handle.', inputSchema: { url: z.string().max(4096) }, annotations: { readOnlyHint: true, openWorldHint: true } }, safe(async args => {
    const opened = await gateway.open(args.url);
    return { ...json(opened), ...(opened.result.isError ? { isError: true } : {}) };
  }));
  server.registerTool('inspect_document', { description: 'Read current file identity and page list.', inputSchema: handle, annotations: { readOnlyHint: true } }, safe(args => gateway.inspect(args.documentHandle)));
  server.registerTool('open_page', { description: 'Select a page in the same file and return a NEW page-bound documentHandle. Flushes prior edits and reuses the editor. Old handles keep their original target. Use this after createPage; avoid navigating with penpot.openPage inside execute_code.', inputSchema: { ...handle, pageId: z.string().uuid() }, annotations: { readOnlyHint: true } }, safe(async args => {
    const opened = await gateway.openPage(args.documentHandle, args.pageId);
    return { ...json(opened), ...(opened.result.isError ? { isError: true } : {}) };
  }));
  server.registerTool('execute_code', { description: 'Execute official Penpot Plugin API JavaScript in the specified file. May edit designs. Default save=wait confirms persistence. For frequent reads or batched writes, use save=deferred to return immediately after execution, then flush_document after the write batch. Deferred success does not confirm persistence. Never retry uncertain edits blindly.', inputSchema: { ...handle, code: z.string().min(1).max(100_000), save: z.enum(['wait','deferred']).default('wait') }, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false } }, safe(args => gateway.execute(args.documentHandle, args.code, args.save)));
  server.registerTool('flush_document', { description: 'Wait for prior deferred edits to finish saving before reporting a batch complete. Page switching, worker eviction and normal close also flush automatically.', inputSchema: handle }, safe(args => gateway.flush(args.documentHandle)));
  server.registerTool('export_shape', { description: 'Export a shape, selection or page through the official MCP tool. mode=fill returns the original image fill (PNG only); shape is the default. SVG is returned as text.', inputSchema: { ...handle, shapeId: z.union([z.string().uuid(),z.enum(['page','selection'])]), format: z.enum(['png', 'svg']).default('png'), mode: z.enum(['shape','fill']).default('shape') }, annotations: { readOnlyHint: true } }, safe(args => {
    if(args.mode==='fill' && args.format!=='png')throw new GatewayError('INVALID_EXPORT','Image fill export supports PNG only.');
    return gateway.export(args.documentHandle, { shapeId: args.shapeId, format: args.format, mode: args.mode });
  }));
  server.registerTool('render_boards', { description: `Render up to ${RENDER_MAX_BOARDS} boards (or other shapes) of one page as PNGs in a single call, much faster than export_shape per board. Needs no documentHandle. Uses Penpot's own render page with saved data, after earlier writes in this gateway are saved; other editors' unsaved changes are not shown. scale is the pixel ratio (${RENDER_MIN_SCALE}-${RENDER_MAX_SCALE}, default 1). Returns a JSON summary first; each board lists its image (content index), width and height, or its own error. Split larger sets into several calls.`,
    inputSchema: { fileId: z.string().uuid(), pageId: z.string().uuid(), boardIds: z.array(z.string().uuid()).min(1).max(RENDER_MAX_BOARDS), scale: z.number().min(RENDER_MIN_SCALE).max(RENDER_MAX_SCALE).default(1) },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } }, safe(args => gateway.render(args)));
  server.registerTool('close_document', { description: 'Confirm active pending saves and release this handle. Keeps this file\'s editor while its other handles remain; closes only this file\'s browser when its last handle is released. Returns browserReleased, remainingFileHandles and global remainingHandles. Idle reclamation also closes the browser after saving.', inputSchema: handle }, safe(async args => json(await gateway.closeDocument(args.documentHandle))));
  server.registerTool('discard_editor', { description: 'Last resort for a file whose saving is stuck (flush_document keeps returning SAVE_UNCONFIRMED). Closes the file\'s editor for ALL clients. Saves first if that still works; otherwise PERMANENTLY drops the unsaved edits and reports editsLost=true. Ask the user before calling. Takes the file URL because no handle is needed. Afterwards call open_document again and check saved data; other files are not affected.', inputSchema: { url: z.string().max(4096), discardUnsavedEdits: z.literal(true) }, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true } }, safe(async args => json(await gateway.discard(args.url))));
  server.registerTool('high_level_overview', { description: 'Read the upstream Penpot Plugin API overview with managed-browser instructions.', inputSchema: {}, annotations: { readOnlyHint: true } }, safe(async () => {
    const result = await gateway.documentation('high_level_overview', {});
    return { ...result, content: [
      { type: 'text', text: gatewayInstructions },
      ...result.content,
    ] };
  }));
  server.registerTool('penpot_api_info', { description: 'Read the upstream API documentation for a type or member.', inputSchema: { type: z.string(), member: z.string().optional() }, annotations: { readOnlyHint: true } }, safe(args => gateway.documentation('penpot_api_info', args)));
  return server;
}
