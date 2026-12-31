import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { DesignAdapter } from './adapter.js';
import { rootId, type ChangeStore, type Snapshot } from './changes.js';
import type { DocumentTarget } from './document.js';
import { GatewayError } from './errors.js';
import { checkPng } from './png.js';
import { readSignal } from './read-retry.js';

const maxPixels = 16_000_000, maxSide = 16_384, maxBytes = 8 * 1024 * 1024;
const uuid = z.string().uuid().toLowerCase();
export const previewSchema = z.strictObject({
  documentHandle: uuid,
  boardIds: z.array(uuid).min(2).max(10).refine(ids => new Set(ids).size === ids.length, 'Use distinct board IDs.'),
  expectedSnapshotId: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
export type PreviewInput = z.input<typeof previewSchema>;
type Item = { id: string; error?: string; image?: number; width?: number; height?: number };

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
// The sandbox lacks btoa. Encode here so the relay carries compact strings
// instead of a JSON number for each byte. Wait for layout once per batch.
export function previewCode(ids: string[], pageId: string) {
  return `
const encode = bytes => {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let s = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = bytes[i] << 16 | bytes[i+1] << 8 | bytes[i+2];
    s += chars[n >> 18] + chars[n >> 12 & 63] +
      (i+1 < bytes.length ? chars[n >> 6 & 63] : '=') + (i+2 < bytes.length ? chars[n & 63] : '=');
  }
  return s;
};
const items = [], page = ${JSON.stringify(pageId)};
let first = true, total = 0, pixels = 0;
for (const id of ${JSON.stringify(ids)}) {
  if (penpot.currentPage?.id !== page) return null;
  try {
    const shape = penpotUtils.findShapeById(id);
    if (!shape || shape.id !== id || shape.type !== 'board') { items.push({id,error:'NOT_BOARD'}); continue; }
    const w = Math.ceil(shape.width), h = Math.ceil(shape.height);
    if (!(w > 0 && h > 0 && w <= ${maxSide} && h <= ${maxSide} && pixels+w*h <= ${maxPixels})) {
      items.push({id,error:'BOARD_TOO_LARGE'}); continue;
    }
    pixels += w*h;
    const bytes = first ? await penpotUtils.exportImage(shape,'shape',false) : await shape.export({type:'png'});
    first = false;
    if (!bytes?.length || bytes[0] !== 137) { items.push({id,error:'INVALID_IMAGE'}); continue; }
    if (total + bytes.length > ${maxBytes}) { items.push({id,error:'RESPONSE_TOO_LARGE'}); continue; }
    total += bytes.length;
    items.push({id,data:encode(bytes)});
  } catch { items.push({id,error:'EXPORT_FAILED'}); }
}
return penpot.currentPage?.id === page ? items : null;`;
}

const exported = z.array(z.union([
  z.strictObject({id:uuid, error:z.enum(['NOT_BOARD','BOARD_TOO_LARGE','INVALID_IMAGE','RESPONSE_TOO_LARGE','EXPORT_FAILED'])}),
  z.strictObject({id:uuid, data:z.string().min(4).max(4 * Math.ceil(maxBytes / 3))}),
])).max(10);

function images(result: CallToolResult, requested: Item[]) {
  const failed = () => new GatewayError('PREVIEW_FAILED', 'The plugin did not return the requested boards. Check the active page and try a smaller batch.');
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
    blocks.push({type:'image', mimeType:'image/png', data:item.data});
    Object.assign(board, {width, height, image:blocks.length});
  }
  return blocks;
}

export async function previewBoards(target: DocumentTarget, input: PreviewInput, store: ChangeStore,
  render: NonNullable<DesignAdapter['preview']>, caller?: AbortSignal): Promise<CallToolResult> {
  const deadline = AbortSignal.timeout(45_000);
  const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
  const check = () => {
    if (caller?.aborted) throw new GatewayError('CANCELLED', 'The preview was cancelled.');
    if (deadline.aborted) throw new GatewayError('PREVIEW_TIMEOUT', 'Preview timed out. Try fewer boards.');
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
    const before = await snapshot(input.expectedSnapshotId);
    const boards = plan(before, input.boardIds);
    const requested = boards.filter(item => !item.error);
    const blocks = requested.length ? images(await render(target, requested.map(item => item.id), signal), requested) : [];
    // A fresh snapshot also rechecks Penpot edit access. Never release stale
    // images after revocation, a concurrent save, a page switch or cancellation.
    if (requested.length) await snapshot(before.snapshotId);
    check();
    const text = JSON.stringify({fileId:target.fileId, pageId:target.pageId, snapshotId:before.snapshotId,
      boards, ...(!blocks.length && {code:'PREVIEW_FAILED'})});
    return {content:[{type:'text', text}, ...blocks], ...(!blocks.length && {isError:true})};
  } catch (error) {
    if (!(error instanceof GatewayError && error.outcomeUnknown)) check();
    throw error;
  }
}
