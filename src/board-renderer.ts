import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Browser, BrowserContext, Response } from 'playwright';
import { GatewayError } from './errors.js';

/** Bounds one call well inside the 60 s client timeout, including the PNG transfer. */
export const RENDER_MAX_BOARDS = 10;
export const RENDER_BUDGET_MS = 40_000;
export const RENDER_MIN_SCALE = 0.25;
export const RENDER_MAX_SCALE = 4;
/** Chromium cannot capture a surface beyond this many device pixels per side. */
export const RENDER_MAX_SIDE_PX = 16_384;
/** Keep responses small enough for MCP clients to receive in one message. */
export const RENDER_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
/** Penpot draws boards right after get-page; this bounds the cost of a wrong ID. */
export const RENDER_SETTLE_MS = 5000;

/** Errors a failing neighbour in the same batch can cause. */
const RETRY_ALONE = new Set(['BOARD_NOT_RENDERED', 'PAGE_UNAVAILABLE', 'RENDER_TIMEOUT']);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export interface RenderRequest { fileId: string; pageId: string; boardIds: string[]; scale: number; }
export interface BoardError { code: string; message: string; }
export interface BoardResult { boardId: string; png?: Buffer; width?: number; height?: number; error?: BoardError; }
export interface RenderOptions {
  baseUrl: string; storageState: string; budgetMs?: number;
  /** How long boards may take to appear once the page's network is idle. */
  settleMs?: number;
}

/** Validates and canonicalizes tool input before any browser work. */
export function normalizeRenderRequest(input: RenderRequest): RenderRequest {
  const { fileId, pageId, scale } = input;
  if (!uuid.test(fileId) || !uuid.test(pageId)) throw new GatewayError('INVALID_DOCUMENT', 'Expected fileId and pageId UUIDs.');
  if (!Array.isArray(input.boardIds) || !input.boardIds.length || input.boardIds.some(id => typeof id !== 'string' || !uuid.test(id)))
    throw new GatewayError('INVALID_BOARD', 'Expected one or more board UUIDs.');
  const boardIds = [...new Set(input.boardIds.map(id => id.toLowerCase()))];
  if (boardIds.length > RENDER_MAX_BOARDS) throw new GatewayError('TOO_MANY_BOARDS', `Render at most ${RENDER_MAX_BOARDS} boards per call; split larger sets into several calls.`);
  if (typeof scale !== 'number' || !Number.isFinite(scale) || scale < RENDER_MIN_SCALE || scale > RENDER_MAX_SCALE)
    throw new GatewayError('INVALID_SCALE', `Scale must be between ${RENDER_MIN_SCALE} and ${RENDER_MAX_SCALE}.`);
  return { fileId: fileId.toLowerCase(), pageId: pageId.toLowerCase(), boardIds, scale };
}

/** Penpot frontend's exporter entry point (frontend/src/app/render.cljs, route "objects"). */
export function renderUrl(baseUrl: string, fileId: string, pageId: string, boardIds: string[]): string {
  const url = new URL('/render.html', baseUrl);
  url.searchParams.set('route', 'objects');
  url.searchParams.set('file-id', fileId);
  url.searchParams.set('page-id', pageId);
  // A repeated object-id becomes a vector: one svg#screenshot-<id> per object.
  for (const id of boardIds) url.searchParams.append('object-id', id);
  return url.href;
}

/** Width and height from a PNG IHDR chunk. */
export function pngSize(png: Buffer): { width: number; height: number } | undefined {
  if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47 || png.toString('latin1', 12, 16) !== 'IHDR') return;
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

async function bounded<T>(ms: number, task: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Render timed out')), ms); })]);
  } finally { clearTimeout(timer); }
}

const isGetPage = (response: Response) => {
  try { return /\/api\/.*get-page$/.test(new URL(response.url()).pathname); } catch { return false; }
};

/**
 * Renders boards from saved data in a dedicated context, never touching the
 * editor page or plugin. One page renders the whole batch; boards that did not
 * render (for example a wrong ID that breaks the batch) are retried alone, so
 * every board gets its own image or error.
 */
export async function renderBoards(browser: Browser, request: RenderRequest, options: RenderOptions): Promise<BoardResult[]> {
  const budget = options.budgetMs ?? RENDER_BUDGET_MS;
  const deadline = Date.now() + budget;
  const context = await browser.newContext({ storageState: options.storageState, locale: 'en-US',
    viewport: { width: 1440, height: 1000 }, deviceScaleFactor: request.scale });
  const results = new Map<string, BoardResult>();
  const state = { bytes: 0 };
  try {
    await bounded(budget + 5000, (async () => {
      const settle = options.settleMs ?? RENDER_SETTLE_MS;
      await renderBatch(context, request, request.boardIds, deadline, results, state, options.baseUrl, settle);
      if (request.boardIds.length > 1) for (const id of request.boardIds) {
        const code = results.get(id)?.error?.code;
        if (results.get(id)?.png || (code && !RETRY_ALONE.has(code))) continue;
        if (Date.now() >= deadline) break;
        await renderBatch(context, request, [id], deadline, results, state, options.baseUrl, settle);
      }
    })());
  } catch (error) {
    if (error instanceof GatewayError) throw error;
    // A frozen or crashed renderer keeps what it captured; the rest time out below.
  } finally { await bounded(5000, context.close()).catch(() => {}); }
  return request.boardIds.map(boardId => results.get(boardId) ?? { boardId,
    error: { code: 'RENDER_TIMEOUT', message: 'The board did not render within this call\'s time budget. Retry it in a smaller batch.' } });
}

async function renderBatch(context: BrowserContext, request: RenderRequest, ids: string[], deadline: number,
  results: Map<string, BoardResult>, state: { bytes: number }, baseUrl: string, settleMs: number) {
  const left = () => Math.max(1, deadline - Date.now());
  const fail = (code: string, message: string) => { for (const id of ids) if (!results.get(id)?.png) results.set(id, { boardId: id, error: { code, message } }); };
  const page = await context.newPage();
  let status: number | undefined;
  page.on('response', response => { if (isGetPage(response)) status = response.status(); });
  try {
    try { await page.goto(renderUrl(baseUrl, request.fileId, request.pageId, ids), { waitUntil: 'load', timeout: left() }); }
    catch { return fail('RENDER_TIMEOUT', 'Penpot\'s render page did not finish loading in time. Retry with fewer boards.'); }
    // Board data, fonts and images arrive after load. Like the exporter, wait
    // for the network to go quiet, but never let a busy connection use the budget.
    await page.waitForLoadState('networkidle', { timeout: Math.min(left(), 15_000) }).catch(() => {});
    if (status === 401) throw new GatewayError('AUTH_REQUIRED', 'The Penpot session expired. Run npm run auth again.');
    if (status !== undefined && (status < 200 || status >= 300))
      return fail('PAGE_UNAVAILABLE', `Penpot did not return the board data (HTTP ${status}). Check fileId, pageId, boardIds and file access.`);
    // The exporter waits for fonts the same way before taking screenshots.
    await page.evaluate(async () => {
      document.body.style.background = 'transparent';
      if (!document.fonts) return;
      const faces: FontFace[] = []; document.fonts.forEach(face => faces.push(face));
      await Promise.all(faces.map(face => face.load().catch(() => {})));
      await document.fonts.ready;
    }).catch(() => {});
    // objects-svg renders every object in the same pass; when none appears the
    // batch failed (for example an ID outside this page).
    const any = await page.locator('svg[id^="screenshot-"]').first().waitFor({ state: 'attached', timeout: Math.min(left(), settleMs) }).then(() => true, () => false);
    if (!any) return fail('BOARD_NOT_RENDERED', 'Penpot did not render this board. Check that the ID is a shape on this page.');
    for (const id of ids) {
      if (results.get(id)?.png) continue;
      if (Date.now() >= deadline) return;
      const node = page.locator(`svg[id="screenshot-${id}"]`);
      if (!await node.count()) { results.set(id, { boardId: id, error: { code: 'BOARD_NOT_RENDERED', message: 'Penpot did not render this board. Check that the ID is a shape on this page.' } }); continue; }
      const box = await node.boundingBox({ timeout: Math.min(left(), 5000) }).catch(() => null);
      if (!box || box.width <= 0 || box.height <= 0) { results.set(id, { boardId: id, error: { code: 'BOARD_EMPTY', message: 'The board has no visible area to render.' } }); continue; }
      if (box.width * request.scale > RENDER_MAX_SIDE_PX || box.height * request.scale > RENDER_MAX_SIDE_PX) {
        results.set(id, { boardId: id, error: { code: 'BOARD_TOO_LARGE', message: `At this scale the board exceeds ${RENDER_MAX_SIDE_PX} px per side. Use a lower scale.` } }); continue;
      }
      try {
        const png = await node.screenshot({ type: 'png', omitBackground: true, animations: 'disabled', timeout: left() });
        if (state.bytes + png.length > RENDER_MAX_TOTAL_BYTES) {
          results.set(id, { boardId: id, error: { code: 'RESPONSE_TOO_LARGE', message: 'The images rendered so far fill this call\'s response limit. Render this board in another call or at a lower scale.' } });
          continue;
        }
        state.bytes += png.length;
        results.set(id, { boardId: id, png, ...pngSize(png) });
      } catch {
        results.set(id, { boardId: id, error: { code: 'RENDER_TIMEOUT', message: 'Capturing the board did not finish in time. Retry it in a smaller batch.' } });
      }
    }
  } finally { await bounded(5000, page.close()).catch(() => {}); }
}

/** Summary first, then one image per rendered board in boardIds order. */
export function renderResult(request: RenderRequest, results: BoardResult[]): CallToolResult {
  const images: CallToolResult['content'] = [];
  const boards = results.map(result => {
    if (!result.png) return { boardId: result.boardId, error: result.error };
    images.push({ type: 'image', data: result.png.toString('base64'), mimeType: 'image/png' });
    return { boardId: result.boardId, image: images.length, width: result.width, height: result.height, bytes: result.png.length };
  });
  const failed = boards.length - images.length;
  const summary = { fileId: request.fileId, pageId: request.pageId, scale: request.scale, rendered: images.length, failed,
    ...(images.length ? {} : { code: 'RENDER_FAILED' }), boards };
  return { content: [{ type: 'text', text: JSON.stringify(summary) }, ...images], ...(images.length ? {} : { isError: true }) };
}
