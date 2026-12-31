import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { DesignAdapter, PreviewOptions } from './adapter.js';
import type { PreviewStats } from './diagnostics.js';
import { rootId, type ChangeStore, type Snapshot } from './changes.js';
import type { DocumentTarget } from './document.js';
import { GatewayError } from './errors.js';
import { checkPng } from './png.js';
import { readSignal } from './read-retry.js';

export const maxPreviewBoards = 40;
export const previewLayoutMs = 200;
const maxPixels = 16_000_000, maxSide = 16_384, maxBytes = 8 * 1024 * 1024;
const uuid = z.string().uuid().toLowerCase();
export const previewSchema = z.strictObject({
  documentHandle: uuid,
  scale: z.union([z.literal(1),z.literal(0.5),z.literal(0.25)]).optional(),
  reuse: z.literal('snapshot').optional(),
  boardIds: z.array(uuid).min(1).max(maxPreviewBoards).refine(ids => new Set(ids).size === ids.length, 'Use distinct board IDs.'),
  expectedSnapshotId: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
export type PreviewInput = z.input<typeof previewSchema>;
type Item = { id: string; error?: string; image?: number; width?: number; height?: number };

type Capture = {
  handle: string; session: symbol; fileId: string; pageId: string; snapshotId: string;
  scale: PreviewOptions['scale']; capturedAt: string;
  pngs: Map<string, { width: number; height: number; bytes: Buffer }>;
};
// One opt-in batch for the entire gateway. Only verified PNG bytes survive.
export interface PreviewCache { batch?: Capture; }
interface PreviewContext {
  caller?: AbortSignal;
  cache: PreviewCache;
  stats?: PreviewStats;
  stillAuthorized?: () => Promise<boolean>;
}

function area(width: unknown, height: unknown) {
  if (typeof width !== 'number' || typeof height !== 'number' || !(width > 0 && height > 0) ||
      width > maxSide || height > maxSide) return Infinity;
  return Math.ceil(width) * Math.ceil(height);
}

function plan(snapshot: Snapshot, ids: string[]) {
  let pixels = 0;
  return ids.map((id): Item => {
    const shape = snapshot.objects[id];
    if (!shape || shape.id !== id) return {id, error:'BOARD_NOT_FOUND'};
    if (id === rootId || shape.type !== 'frame') return {id, error:'NOT_BOARD'};
    const size = area(shape.width, shape.height);
    if (size > maxPixels) return {id, error:'BOARD_TOO_LARGE'};
    pixels += size;
    if (pixels > maxPixels) throw new GatewayError('PREVIEW_TOO_LARGE', 'Split the batch into groups of at most 16 million pixels.');
    return {id};
  });
}

// Fixed Plugin code. No user JavaScript, external renderer or filesystem output.
// For cold and legacy 1x exports, let the official helper handle layout.
// Other paths wait once for the remaining layout time before exporting.
export function previewCode(ids: string[], pageId: string, concurrency = 1, scale: PreviewOptions['scale'] = 1, waitMs = previewLayoutMs) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) throw new RangeError('Invalid preview concurrency');
  if (![1,0.5,0.25].includes(scale) || !Number.isInteger(waitMs) || waitMs < 0 || waitMs > previewLayoutMs)
    throw new RangeError('Invalid preview scale or delay');
  if (!ids.length) return 'return penpot.currentPage?.id === ' + JSON.stringify(pageId) + ' ? [] : null;';
  return `
const encode = bytes => {
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let s = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = bytes[i] << 16 | bytes[i+1] << 8 | bytes[i+2];
    s += chars[n >> 18] + chars[n >> 12 & 63] +
      (i+1 < bytes.length ? chars[n >> 6 & 63] : '=') + (i+2 < bytes.length ? chars[n & 63] : '=');
  }
  return s;
};
const items = [], page = ${JSON.stringify(pageId)}, ids = ${JSON.stringify(ids)}, limit = ${concurrency};
const scale = ${scale};
let first = ${scale === 1 && waitMs === previewLayoutMs}, total = 0, pixels = 0;
if (!first && ${waitMs} > 0) await new Promise(resolve => setTimeout(resolve, ${waitMs}));
const render = async id => {
  try {
    // The utility walks the shape tree. Page lookup avoids one scan per board.
    const current = penpot.currentPage;
    const shape = typeof current.getShapeById === 'function' ? current.getShapeById(id) : penpotUtils.findShapeById(id);
    if (!shape || shape.id !== id || shape.type !== 'board') return {id,error:'NOT_BOARD'};
    const w = Math.ceil(shape.width), h = Math.ceil(shape.height);
    if (!(w > 0 && h > 0 && w <= ${maxSide} && h <= ${maxSide} && pixels+w*h <= ${maxPixels}))
      return {id,error:'BOARD_TOO_LARGE'};
    // Reserve pixels synchronously in input order, before the first await.
    pixels += w*h;
    const bytes = first ? await penpotUtils.exportImage(shape,'shape',false)
      : await shape.export(scale === 1 ? {type:'png'} : {type:'png',scale});
    first = false;
    if (!bytes?.length || bytes[0] !== 137) return {id,error:'INVALID_IMAGE'};
    if (bytes.length > ${maxBytes}) return {id,error:'RESPONSE_TOO_LARGE'};
    return {id,bytes};
  } catch { return {id,error:'EXPORT_FAILED'}; }
};
for (let start = 0; start < ids.length; start += limit) {
  if (penpot.currentPage?.id !== page) return null;
  // Join the whole group, including failures. Fast exports must not consume
  // the byte budget ahead of earlier boards or change their image indexes.
  const group = await Promise.all(ids.slice(start, start + limit).map(render));
  if (penpot.currentPage?.id !== page) return null;
  for (const item of group) {
    if (item.error) { items.push(item); continue; }
    const {id,bytes} = item;
    if (total + bytes.length > ${maxBytes}) { items.push({id,error:'RESPONSE_TOO_LARGE'}); continue; }
    try {
      items.push({id,data:encode(bytes)});
      total += bytes.length;
    } catch { items.push({id,error:'EXPORT_FAILED'}); }
  }
}
return items;`;
}

const exported = z.array(z.union([
  z.strictObject({id:uuid, error:z.enum(['NOT_BOARD','BOARD_TOO_LARGE','INVALID_IMAGE','RESPONSE_TOO_LARGE','EXPORT_FAILED'])}),
  z.strictObject({id:uuid, data:z.string().min(4).max(4 * Math.ceil(maxBytes / 3))}),
])).max(maxPreviewBoards);

function images(result: CallToolResult, requested: Item[], capture?: Capture, sizes?: number[]) {
  const failed = () => new GatewayError('PREVIEW_FAILED', 'The plugin did not return the requested boards. Check the active page and exporter. Split large batches.');
  const part = result.content.find(item => item.type === 'text');
  if (result.isError || part?.type !== 'text' || part.text.length > 12 * 1024 * 1024) throw failed();
  let payload: unknown;
  try { payload = JSON.parse(part.text)?.result; } catch { throw failed(); }
  const parsed = exported.safeParse(payload);
  if (!parsed.success || parsed.data.length !== requested.length) throw failed();
  const blocks: CallToolResult['content'] = [];
  let total = 0, pixels = 0;
  for (const [index, item] of parsed.data.entries()) {
    const board = requested[index];
    if (board.id !== item.id) throw failed();
    if ('error' in item) { board.error = item.error; continue; }
    const bytes = Buffer.from(item.data, 'base64');
    if (bytes.length < 24 || bytes.toString('base64') !== item.data) { board.error = 'INVALID_IMAGE'; continue; }
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    try { checkPng(bytes, width, height); } catch { board.error = 'INVALID_IMAGE'; continue; }
    pixels += area(width, height);
    total += bytes.length;
    if (total > maxBytes || pixels > maxPixels)
      throw new GatewayError('PREVIEW_TOO_LARGE', 'The actual images exceed the batch limit. Request fewer or smaller boards.');
    capture?.pngs.set(item.id, {width, height, bytes});
    sizes?.push(bytes.length);
    blocks.push({type:'image', mimeType:'image/png', data:item.data});
    Object.assign(board, {width, height, image:blocks.length});
  }
  return blocks;
}

export async function previewBoards(target: DocumentTarget, input: PreviewInput, store: ChangeStore,
  render: NonNullable<DesignAdapter['preview']>, {caller,cache,stats,stillAuthorized}: PreviewContext): Promise<CallToolResult> {
  const deadline = AbortSignal.timeout(45_000);
  const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
  const check = () => {
    if (caller?.aborted) throw new GatewayError('CANCELLED', 'The preview was cancelled.');
    if (deadline.aborted) throw new GatewayError('PREVIEW_TIMEOUT', 'Preview timed out. Check the exporter, reduce the scale or split large batches.');
  };
  const snapshot = async (expected?: string) => {
    check();
    const current = await readSignal.run(signal, () => store.snapshot(target));
    check();
    if (current.fileId !== target.fileId || current.pageId !== target.pageId || (expected && current.snapshotId !== expected))
      throw new GatewayError('SNAPSHOT_CHANGED', 'The saved page changed. Read it again before previewing.');
    return current;
  };
  try {
    const startedAt = performance.now();
    const {documentHandle:handle, reuse, scale = 1} = input;
    // The full page can be collected while Chromium renders the boards.
    const {session, snapshotId, fileId, pageId, boards} = await snapshot(input.expectedSnapshotId).then(s => ({
      session:s.session, snapshotId:s.snapshotId, fileId:s.fileId, pageId:s.pageId, boards:plan(s, input.boardIds),
    }));
    const requested = boards.filter(item => !item.error);
    const old = cache.batch;
    const hit = reuse && old && requested.length > 0 && old.handle === handle && old.session === session &&
      old.fileId === fileId && old.pageId === pageId && old.snapshotId === snapshotId && old.scale === scale &&
      requested.every(item => old.pngs.has(item.id));
    if (!hit && old?.handle === handle) cache.batch = undefined;
    const capturedAt = reuse && (hit ? old.capturedAt : new Date().toISOString());
    const fresh: Capture | undefined = capturedAt && session && !hit ? {
      handle, session, snapshotId, fileId, pageId, scale, capturedAt, pngs:new Map(),
    } : undefined;
    // Keep the editor's normal context checks, even when no exports are needed.
    const work = hit ? [] : requested;
    const sizes: number[] | undefined = stats && [];
    const blocks = requested.length ? images(await render(target, work.map(item => item.id), signal, {scale, startedAt}), work, fresh, sizes) : [];
    // Recheck both the Penpot session and the gateway credential before
    // retaining output or allocating base64 strings for a replay.
    if (requested.length && (await snapshot(snapshotId)).session !== session)
      throw new GatewayError('AUTH_REQUIRED', 'Penpot login changed during preview. Try again.');
    if (stillAuthorized && !await stillAuthorized())
      throw new GatewayError('EDIT_DENIED', 'The edit connection has changed.');
    check();
    if (hit) for (const board of requested) {
      const png = old.pngs.get(board.id);
      if (!png) throw new GatewayError('SNAPSHOT_CHANGED', 'The editor changed during preview. Request a fresh preview.');
      const {width, height, bytes} = png;
      sizes?.push(bytes.length);
      blocks.push({type:'image', mimeType:'image/png', data:bytes.toString('base64')});
      Object.assign(board, {width, height, image:blocks.length});
    }
    check();
    if (fresh && blocks.length === boards.length) cache.batch = fresh;
    if (stats && sizes?.length) {
      stats.imageBytes = sizes;
      stats.pngBytes = sizes.reduce((sum,n)=>sum+n,0);
      stats.returnedBoards = blocks.length;
      stats.failedBoards = boards.length - blocks.length;
      stats.previewSource = hit ? 'snapshot' : 'live';
    }
    const text = JSON.stringify({fileId, pageId, snapshotId, ...(input.scale !== undefined && {scale}),
      ...(capturedAt && blocks.length && {source:hit ? 'snapshot' : 'live', capturedAt}),
      boards, ...(!blocks.length && {code:'PREVIEW_FAILED'})});
    return {content:[{type:'text', text}, ...blocks], ...(!blocks.length && {isError:true})};
  } catch (error) {
    if (cache.batch?.handle === input.documentHandle) cache.batch = undefined;
    if (!(error instanceof GatewayError && error.outcomeUnknown)) check();
    throw error;
  }
}
