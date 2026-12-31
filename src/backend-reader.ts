import type { AutoLogin } from './auto-login.js';
import { siteUrl } from './site.js';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Config } from './config.js';
import type { DocumentTarget } from './document.js';
import { Diagnostics } from './diagnostics.js';
import { rootId, unconfirmed, type ChangeStore, type Change, type Snapshot } from './changes.js';
import { GatewayError } from './errors.js';
import { readSignal, retryRead, temporaryStatus, TemporaryReadFailure, waitForShared } from './read-retry.js';
import { checkPng, invalidImage } from './png.js';

export const readOptionsSchema = z.object({
  view: z.enum(['summary', 'shapes', 'stats', 'tokens', 'page', 'subtree']).default('summary'),
  objectId: z.string().uuid().toLowerCase().optional(),
  pageId: z.string().uuid().transform(v => v.toLowerCase()).optional(),
  shapeIds: z.array(z.string().uuid().transform(v => v.toLowerCase())).min(1).max(200).optional(),
  fields: z.array(z.string().regex(/^[a-zA-Z][a-zA-Z0-9]*$/).max(64)).min(1).max(32).optional(),
  offset: z.number().int().min(0).max(10_000_000).default(0),
  limit: z.number().int().min(1).max(1000).default(100),
  snapshotId: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
export type ReadOptions = z.input<typeof readOptionsSchema>;
const identifier = z.string().uuid().toLowerCase();
export const listOptionsSchema = z.object({
  teamId: identifier.optional(),
  searchFiles: z.boolean().optional(),
  query: z.string().trim().min(1).max(200).optional(),
  projectId: identifier.optional(),
  offset: readOptionsSchema.shape.offset,
  limit: z.number().int().min(1).max(200).default(100),
});
export type ListOptions = z.input<typeof listOptionsSchema>;
export const createFileSchema = z.strictObject({
  teamId: identifier, projectId: identifier,
  name: z.string().trim().min(1).max(250).regex(/^[^\x00-\x1f\x7f]+$/),
  dryRun: z.boolean().default(false),
});
export type CreateFileInput = z.input<typeof createFileSchema>;
export interface SavedDocumentReader {
  createFile?(input: CreateFileInput, signal?: AbortSignal): Promise<CallToolResult>;
  readonly changes?: ChangeStore;
  read(target: DocumentTarget, options?: ReadOptions): Promise<CallToolResult>;
  readFill?(target: DocumentTarget, shapeId: string, snapshotId?: string): Promise<CallToolResult>;
  list?(options?: ListOptions): Promise<CallToolResult>;
  readonly automaticLogin?: boolean;
  checkLogin?(): Promise<void>;
  invalidate?(fileId:string):void;
  clear(): void;
}
type ReadCommand = 'get-project' | 'search-files' | 'get-file-stats' | 'get-file-tokens' | 'get-page' | 'get-profile' | 'get-file' | 'get-teams' | 'get-projects' | 'get-project-files';
interface Cookie { name: string; value: string; domain: string; path: string; secure: boolean; expires: number; partitionKey?: string; }
type ObjectData = Record<string, unknown>;
interface PageData { id: string; name: string; objects: Record<string, ObjectData>; }
interface FileData { projectId?: string; teamId?: string; version?: number; permissions?: { canEdit?: boolean }; id: string; name: string; revn: number; vern: number; data: { pages: string[]; pagesIndex: Record<string, PageData> }; }
interface BackendResponse {
  raw: Buffer;
  etag: string;
  snapshotId: string;
  index?: ReturnType<typeof indexFile>;
  summary?: Omit<ReturnType<typeof indexFile>, 'byPage'>;
}
const defaultFields = ['id', 'name', 'type', 'parentId', 'frameId', 'x', 'y', 'width', 'height', 'rotation', 'hidden', 'shapes'];
const maxResponseBytes = 32 * 1024 * 1024;
const maxIndexedBytes = 16 * 1024 * 1024;
const maxSummaryBytes = 64 * 1024;
const maxOutputBytes = 4 * 1024 * 1024;
// Base64 adds one byte per three input bytes. Reserve room for the result metadata.
const maxImageBytes = (maxOutputBytes - 1024) * 3 / 4;
const pngFill = z.object({
  id: identifier, mtype: z.literal('image/png'),
  width: z.number().int().positive(), height: z.number().int().positive(),
});
function changedFill() {
  return new GatewayError('SNAPSHOT_CHANGED', 'The saved file changed. Check the shape and its fill again.');
}
function checkTeam(target: DocumentTarget, teamId?: string) {
  const team = new URLSearchParams(new URL(target.url).hash.split('?')[1]).get('team-id');
  if (!team || teamId !== team) throw new GatewayError('DOCUMENT_UNAVAILABLE', 'Check the workspace team and file link.');
}

function object(value: unknown): value is ObjectData { return !!value && typeof value === 'object' && !Array.isArray(value); }
function incompatible(): never { throw new GatewayError('BACKEND_INCOMPATIBLE', 'Unexpected Penpot JSON response. Check the deployed Penpot version or use browser tools.'); }
function parseJson(raw: Buffer): unknown {
  try { return JSON.parse(raw.toString('utf8')); } catch { incompatible(); }
}
export function encodeReadOutput(output: ObjectData): string {
  const text = JSON.stringify(output);
  if (Buffer.byteLength(text) > maxOutputBytes) throw new GatewayError('READ_OUTPUT_TOO_LARGE', 'Request fewer items or fields (4 MiB output limit).');
  return text;
}
function outputJson(output: ObjectData): CallToolResult {
  return {content: [{type: 'text', text: encodeReadOutput(output)}]};
}
function parseFile(raw: Buffer, fileId: string): FileData {
  const value = parseJson(raw);
  if (!object(value) || value.id !== fileId || typeof value.name !== 'string' || !Number.isSafeInteger(value.revn)
    || !Number.isSafeInteger(value.vern) || !object(value.data) || !Array.isArray(value.data.pages) || !object(value.data.pagesIndex)) incompatible();
  for (const id of value.data.pages) {
    const page = typeof id === 'string' && value.data.pagesIndex[id];
    if (!object(page) || page.id !== id || typeof page.name !== 'string' || !object(page.objects)) incompatible();
  }
  return value as unknown as FileData;
}

interface IndexedPage { objects: PageData['objects']; sortedIds?: string[] }

// Retain only the fields needed for reads. Write snapshots always get a fresh parse.
function indexFile(raw: Buffer, fileId: string) {
  const { id, name, revn, vern, permissions, data, teamId } = parseFile(raw, fileId);
  const byPage = new Map<string, IndexedPage>();
  const pages = data.pages.map(id => {
    const { name, objects } = data.pagesIndex[id];
    byPage.set(id, { objects });
    return { id, name, shapeCount: Object.keys(objects).length - Number(Object.hasOwn(objects, rootId)) };
  });
  const canEdit = typeof permissions?.canEdit === 'boolean' ? permissions.canEdit : undefined;
  return { file: { id, name, revision: revn, version: vern }, pages, byPage, canEdit, teamId };
}

function readIndex(entry: BackendResponse, fileId: string, summaryOnly: boolean) {
  if (entry.index) return entry.index;
  if (summaryOnly && entry.summary) return { ...entry.summary, byPage: undefined };
  return entry.index = indexFile(entry.raw, fileId);
}

function smallSummary({ file, pages, canEdit, teamId }: ReturnType<typeof indexFile>) {
  const summary = { file, pages, canEdit, teamId };
  return Buffer.byteLength(JSON.stringify(summary)) <= maxSummaryBytes ? summary : undefined;
}

function shapeIds(page: IndexedPage, requested?: string[]) {
  if (requested) return [...new Set(requested)].filter(id => id !== rootId && Object.hasOwn(page.objects, id)).sort();
  return page.sortedIds ??= Object.keys(page.objects).filter(id => id !== rootId).sort();
}

type DirectoryEntry = { id: string; name: string; teamId: unknown; projectId: unknown };
function activeEntries({ raw }: BackendResponse) {
  const values = parseJson(raw);
  if (!Array.isArray(values)) incompatible();
  const entries: DirectoryEntry[] = [];
  for (const entry of values) {
    if (!object(entry) || typeof entry.id !== 'string' || !identifier.safeParse(entry.id).success ||
        typeof entry.name !== 'string') incompatible();
    if (!entry.deletedAt) entries.push({ id: entry.id, name: entry.name, teamId: entry.teamId, projectId: entry.projectId });
  }
  return entries;
}

// Validate membership and sort the full result, but build paths and URLs only for the requested page.
function directoryPage<T extends DirectoryEntry>(entries: T[], offset: number, limit: number, project: (entry: T) => ObjectData) {
  entries.sort((a, b) => a.id.localeCompare(b.id));
  const end = offset + limit;
  return { total: entries.length, offset, nextOffset: end < entries.length ? end : null,
    items: entries.slice(offset, end).map(project) };
}

/** Every cache hit requires an authorized 304 for the same session and file. */
export class BackendReader implements SavedDocumentReader {
  private readonly cache = new Map<string, BackendResponse>();
  // Only the latest request per file can populate the cache. Saves and session
  // changes can invalidate a request while its response is still in flight.
  private readonly pendingFiles = new Map<string, symbol>();
  private cacheBytes = 0;
  private authFingerprint?: string;
  private session = Symbol();
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  readonly changes: ChangeStore;
  constructor(private readonly config: Pick<Config, 'baseUrl' | 'storageState' | 'timeoutMs'> & Partial<Pick<Config, 'writeMode'>>,
    private readonly diagnostics = new Diagnostics(), private readonly fetcher: typeof fetch = fetch,
    private readonly login?: AutoLogin) {
    this.changes = {
      writeMode: config.writeMode ?? 'auto',
      snapshot: target => this.bounded(() => this.diagnostics.span('backendMs', () => this.snapshot(target))),
      submit: (before, changes) => this.bounded(() => this.diagnostics.span('backendMs', () => this.submit(before, changes))),
    };
  }

  clear() { this.pendingFiles.clear(); this.cache.clear(); this.cacheBytes = 0; this.authFingerprint = undefined; this.session = Symbol(); }
  private async bounded<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= 2) await new Promise<void>(resolve => this.waiting.push(resolve));
    else this.active++;
    try { return await task(); }
    finally { const next = this.waiting.shift(); if (next) next(); else this.active--; }
  }
  invalidate(id:string) { this.pendingFiles.delete(id); this.remove(id); }
  private remove(id: string) { const entry = this.cache.get(id); if (entry) this.cacheBytes -= entry.raw.length; this.cache.delete(id); }
  private remember(id: string, value: BackendResponse) {
    this.remove(id);
    // Keep serialized files for ETag revalidation even when a decoded index no longer fits.
    while (this.cache.size && (this.cache.size >= 4 || this.cacheBytes + value.raw.length > maxResponseBytes))
      this.remove(this.cache.keys().next().value!);
    if (value.index && this.cacheBytes + value.raw.length > maxIndexedBytes) {
      // Fit as many decoded files as possible. Existing indices win ties so
      // cycling through equal-sized files cannot evict every index in turn.
      let remaining = maxIndexedBytes;
      const entries = [...this.cache.values(), value].sort((a, b) => a.raw.length - b.raw.length);
      for (const entry of entries) {
        if (!entry.index) continue;
        if (entry.raw.length <= remaining) remaining -= entry.raw.length;
        else {
          entry.summary ??= smallSummary(entry.index);
          entry.index = undefined;
        }
      }
    }
    this.cache.set(id, value);
    this.cacheBytes += value.raw.length;
  }
  private async cookieHeader(url: URL): Promise<string> {
    if (readSignal.getStore()?.aborted) throw new GatewayError('CANCELLED', 'Read cancelled.');
    const cookies: Cookie[] = this.login
      ? (await waitForShared(readSignal.getStore(), () => this.login!.ensure())).state.cookies
      : await this.sessionCookies();
    return this.matchCookies(url, cookies);
  }
  private async sessionCookies(): Promise<Cookie[]> {
    try {
      const info = await stat(this.config.storageState);
      if (!info.isFile()) throw new Error();
      if (process.platform !== 'win32' && (info.mode & 0o077)) throw new GatewayError('INSECURE_SESSION', 'Set the session file permissions to 0600.');
      const state = JSON.parse(await readFile(this.config.storageState, 'utf8'));
      if (!Array.isArray(state.cookies)) throw new Error();
      return state.cookies;
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError('AUTH_REQUIRED', 'Create or renew the local Penpot login session first.');
    }
  }
  private matchCookies(url: URL, cookies: Cookie[]) {
    const now = Date.now() / 1000;
    const matches = cookies.filter(c => c && typeof c.domain === 'string' && typeof c.path === 'string'
      && typeof c.name === 'string' && typeof c.value === 'string' && !c.partitionKey
      && /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(c.name) && /^[\x21-\x3A\x3C-\x7E]*$/.test(c.value)
      && (c.domain.startsWith('.') ? url.hostname === c.domain.slice(1) || url.hostname.endsWith(c.domain) : url.hostname === c.domain)
      && (!c.secure || url.protocol === 'https:') && (c.expires === -1 || c.expires > now)
      && c.path.startsWith('/') && (url.pathname === c.path || url.pathname.startsWith(c.path.endsWith('/') ? c.path : c.path + '/')));
    if (!matches.length) throw new GatewayError('AUTH_REQUIRED', 'No valid login cookies for the configured Penpot site. Renew the local session.');
    return matches.sort((a,b) => b.path.length - a.path.length).map(c => `${c.name}=${c.value}`).join('; ');
  }
  private async download(response: Response, limit = maxResponseBytes): Promise<Buffer> {
    const tooLarge = () => limit === maxImageBytes
      ? new GatewayError('READ_OUTPUT_TOO_LARGE', 'The original image exceeds the 4 MiB encoded output limit. Use the editor.')
      : new GatewayError('READ_TOO_LARGE', 'The backend response exceeds the 32 MiB read limit. Use browser tools or reduce the source size.');
    if (Number(response.headers.get('content-length')) > limit) {
      await response.body?.cancel();
      throw tooLarge();
    }
    const chunks: Uint8Array[] = []; let bytes = 0;
    const reader = response.body?.getReader();
    if (reader) try {
      for (;;) {
        const {done, value} = await reader.read();
        if (done) break;
        bytes += value.length;
        if (bytes > limit) throw tooLarge();
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    return Buffer.concat(chunks, bytes);
  }
  // Only ReadCommand RPCs and the authenticated PNG endpoint enter this path.
  private fetchRead(url: URL, cookie: string, rpc?: { body: string; etag?: string }) {
    return retryRead(this.config.timeoutMs, async (signal, _, attempt) => {
      if (attempt) {
        const current = this.login?.verifiedCookies ?? await this.sessionCookies();
        if (cookie !== this.matchCookies(url, current))
          throw new GatewayError('AUTH_REQUIRED', 'Login changed during the read. Start a new read.');
      }
      this.diagnostics.count('backendCalls');
      const response = await this.fetcher(url, {
        method: rpc ? 'POST' : 'GET', redirect: 'error', signal, body: rpc?.body,
        headers: { Cookie: cookie, Accept: rpc ? 'application/json' : 'image/png',
          ...(rpc && { 'Content-Type': 'application/json' }),
          ...(rpc?.etag && { 'If-None-Match': rpc.etag }) },
      });
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => {});
        if (temporaryStatus(response.status)) throw new TemporaryReadFailure(response.headers.get('retry-after'));
        return { response, raw: Buffer.alloc(0) };
      }
      const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
      if (type !== (rpc ? 'application/json' : 'image/png')) {
        await response.body?.cancel().catch(() => {});
        if (rpc) incompatible();
        throw invalidImage();
      }
      const raw = await this.download(response, rpc ? maxResponseBytes : maxImageBytes);
      this.diagnostics.bytes(raw.length);
      return { response, raw };
    }, readSignal.getStore());
  }

  private async request<T>(command: ReadCommand, params: Record<string,string>, decode: (entry: BackendResponse, session: symbol) => T,
    mode: 'revalidate' | 'fresh' = 'revalidate'): Promise<T> {
    const url = siteUrl(this.config.baseUrl, 'api/rpc/command/' + command);
    const fileId = command === 'get-file' ? params.id : undefined;
    const ticket = Symbol();
    try {
      const cookie = await this.cookieHeader(url);
      const fingerprint = createHash('sha256').update(cookie).digest('hex');
      if (fingerprint !== this.authFingerprint) { this.clear(); this.authFingerprint = fingerprint; }
      if (fileId) {
        if (mode === 'fresh') this.remove(fileId);
        this.pendingFiles.set(fileId, ticket);
      }
      const session = this.session;
      const cached = fileId ? this.cache.get(fileId) : undefined;
      const {response, raw} = await this.fetchRead(url, cookie, { body: JSON.stringify(params), etag: cached?.etag });
      let entry: BackendResponse;
      if (response.status === 304 && cached) {
        this.diagnostics.count('cacheRevalidations');
        // Decoding can attach an index. Publish it only through remember's budget check.
        entry = { ...cached };
      } else {
        if (response.status === 204 && command==='get-page') throw new GatewayError('INVALID_PAGE','Unable to find this page.');
        if (response.status === 204 && command==='get-file-tokens') return decode({raw: Buffer.from('null'), etag: '', snapshotId: ''}, session);
        if (response.status !== 200) {
          if (response.status === 401) throw new GatewayError('AUTH_REQUIRED', 'The Penpot session has expired. Renew the local login.');
          if (response.status === 403 || response.status === 404) throw new GatewayError('DOCUMENT_UNAVAILABLE', 'The requested resource is unavailable or this account lacks read permission.');
          if (response.status === 429) throw new GatewayError('BACKEND_BUSY', 'Penpot is rate limiting reads. Reduce concurrency and retry later.');
          throw new GatewayError('BACKEND_READ_FAILED', 'Penpot rejected the read. Check server compatibility and availability.');
        }
        entry = {raw, etag: response.headers.get('etag') || '', snapshotId: fileId ? createHash('sha256').update(raw).digest('hex') : ''};
      }
      const result = decode(entry, session);
      // Every hit is authorized/revalidated by Penpot. Never serve stale data on error.
      if (fileId && this.pendingFiles.get(fileId) === ticket) {
        this.pendingFiles.delete(fileId);
        if (entry.etag && entry.etag.length <= 256 && !/[\r\n]/.test(entry.etag)) this.remember(fileId, entry);
        else this.remove(fileId);
      }
      return result;
    } catch (error) {
      const deniedFile = fileId ?? params.fileId ?? (command==='get-file-stats' ? params.id : undefined);
      if (deniedFile) this.invalidate(deniedFile);
      if (error instanceof GatewayError) throw error;
      if (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name)) throw new GatewayError('READ_TIMEOUT', 'The backend read timed out; retrying this read is safe.');
      throw new GatewayError('BACKEND_UNAVAILABLE', 'Cannot read from the configured Penpot backend. Check connectivity and the local session.');
    }
  }
  private snapshot(target: DocumentTarget): Promise<Snapshot> {
    // Get current permissions and data, even if this account previously had an ETag.
    return this.request('get-file', { id: target.fileId }, ({ raw, snapshotId }, session) => {
      const file = parseFile(raw, target.fileId);
      checkTeam(target, file.teamId);
      if (file.permissions?.canEdit !== true) throw new GatewayError('EDIT_DENIED', 'Penpot did not grant edit access to this file.');
      const pageId = target.pageId ?? file.data.pages[0];
      if (!identifier.safeParse(pageId).success || !file.data.pages.includes(pageId))
        throw new GatewayError('INVALID_PAGE', 'The target page is not in this file.');
      return { session, snapshotId, fileId: file.id, pageId, revn: file.revn, vern: file.vern,
        version: file.version ?? -1, objects: file.data.pagesIndex[pageId].objects };
    }, 'fresh');
  }

  private async submit(before: Snapshot, changes: Change[]) {
    const url = siteUrl(this.config.baseUrl, 'api/rpc/command/update-file');
    const cookie = await this.cookieHeader(url);
    const { fileId: id, pageId, revn, vern } = before;
    const sessionId = randomUUID();
    const body = JSON.stringify({ id, revn, vern, sessionId,
      changes: changes.map(change => ({ ...change, pageId })) });
    this.invalidate(id);
    this.diagnostics.count('backendCalls');
    // One ungrouped commit. Never retry a mutation, redirect it, or fall back after dispatch.
    try {
      const response = await this.fetcher(url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(this.config.timeoutMs), body,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', Cookie: cookie },
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        if ([401, 403, 404].includes(response.status)) throw new GatewayError('EDIT_DENIED', 'Penpot refused access to the file.');
        if ([400, 409, 413, 422, 429].includes(response.status))
          throw new GatewayError('WRITE_REJECTED', 'Penpot rejected this batch. Check the saved design and file compatibility.', false, { status: response.status });
        throw unconfirmed();
      }
      const raw = await this.download(response);
      this.diagnostics.bytes(raw.length);
      const result = JSON.parse(raw.toString('utf8'));
      const ack = result?.lagged?.[0];
      if (result?.rejected || result?.revn !== revn || !Array.isArray(result?.lagged) ||
          result.lagged.length !== 1 || ack?.fileId !== id || ack.sessionId !== sessionId || ack.revn !== revn + 1)
        throw unconfirmed();
    } catch (error) {
      if (error instanceof GatewayError && ['EDIT_DENIED', 'WRITE_REJECTED'].includes(error.code)) throw error;
      throw unconfirmed();
    }
  }

  get automaticLogin() { return !!this.login; }
  async checkLogin(): Promise<void> {
    if (this.login) { await waitForShared(readSignal.getStore(), () => this.login!.ensure()); return; }
    await this.bounded(() => this.request('get-profile', {}, ({ raw }) => {
      const user = parseJson(raw);
      if (!object(user) || !identifier.safeParse(user.id).success || !user.email || user.id === rootId)
        throw new GatewayError('AUTH_REQUIRED', 'Run ./setup login to renew the Penpot session.');
    }));
  }

  async readFill(target: DocumentTarget, shapeId: string, snapshotId?: string): Promise<CallToolResult> {
    const id = identifier.safeParse(shapeId);
    if (!id.success || id.data === rootId) throw new GatewayError('INVALID_EXPORT', 'Choose a saved shape UUID.');
    return this.bounded(() => this.diagnostics.span('backendMs', async () => {
      const { fileId } = target;
      const params = { id: fileId };
      const saved = await this.request('get-file', params, entry => {
        if (snapshotId !== undefined && snapshotId !== entry.snapshotId) throw changedFill();
        const index = readIndex(entry, fileId, false);
        checkTeam(target, index.teamId);
        const pageId = target.pageId ?? index.pages[0]?.id;
        const page = index.byPage?.get(pageId);
        if (!page) throw new GatewayError('INVALID_PAGE', 'The target page is not in this file.');
        const shape = page.objects[id.data];
        if (!object(shape) || shape.id !== id.data)
          throw new GatewayError('OBJECT_NOT_FOUND', 'This object is not present on the requested page.');
        const fills = shape.fills;
        const media = pngFill.safeParse(Array.isArray(fills) && fills.length === 1 && fills[0]?.fillImage);
        if (!media.success || media.data.id === rootId)
          throw new GatewayError('BROWSER_REQUIRED', 'A saved export needs one PNG fill. For other fills use a live editor handle.');
        return { media: media.data, pageId, snapshotId: entry.snapshotId };
      });

      // Only the authenticated document can choose the asset. The by-file-media-id
      // endpoint checks access to its owning file as well. Never follow a redirect.
      const { media } = saved;
      const url = siteUrl(this.config.baseUrl, 'assets/by-file-media-id/' + media.id);
      try {
        const cookie = await this.cookieHeader(url);
        const {response, raw: bytes} = await this.fetchRead(url, cookie);
        if (response.status === 401) throw new GatewayError('AUTH_REQUIRED', 'Renew the Penpot login.');
        if (response.status !== 200) throw new GatewayError('IMAGE_UNAVAILABLE', 'The saved fill could not be retrieved from this site. Try a live handle.');
        checkPng(bytes, media.width, media.height);
        // Do not hand out a previous fill after an intervening save or permission change.
        await this.request('get-file', params, entry => {
          if (entry.snapshotId !== saved.snapshotId) throw changedFill();
        });
        return {
          content: [{ type: 'image' as const, data: bytes.toString('base64'), mimeType: 'image/png' }],
          _meta: { source: 'backend', consistency: 'saved', fileId, pageId: saved.pageId, shapeId: id.data, snapshotId: saved.snapshotId },
        };
      } catch (error) {
        this.invalidate(fileId);
        if (error instanceof GatewayError) throw error;
        throw new GatewayError('IMAGE_UNAVAILABLE', 'Cannot retrieve the original PNG from the configured site.');
      }
    }));
  }
  async list(input: ListOptions = {}): Promise<CallToolResult> {
    const parsed = listOptionsSchema.safeParse(input);
    if (!parsed.success || (parsed.data.projectId && !parsed.data.teamId)) {
      throw new GatewayError('INVALID_LIST', 'Supply teamId before projectId and check IDs and pagination.');
    }
    const { teamId, projectId, offset, limit, query } = parsed.data;
    if (parsed.data.searchFiles) {
      if (!teamId || projectId || !query)
        throw new GatewayError('INVALID_LIST', 'To search across a team, pass teamId and query without projectId.');
      return this.bounded(() => this.diagnostics.span('backendMs', () => this.search(teamId, query, offset, limit)));
    }
    const kind = projectId ? 'files' : teamId ? 'projects' : 'teams';
    const command = projectId ? 'get-project-files' : teamId ? 'get-projects' : 'get-teams';
    const params: Record<string, string> = projectId ? { projectId } : teamId ? { teamId } : {};
    const filter = query?.toLowerCase();
    return this.bounded(() => this.diagnostics.span('backendMs', async () => {
      const entries = await this.request(command, params, activeEntries);
      const matches = entries.filter(entry => {
        if ((teamId && entry.teamId !== teamId) || (projectId && entry.projectId !== projectId)) incompatible();
        return !filter || entry.name.toLowerCase().includes(filter);
      });
      const page = directoryPage(matches, offset, limit, ({ id, name }) =>
        projectId && teamId ? { id, name, url: this.workspaceLink(teamId, id) } : { id, name });
      return outputJson({ source: 'backend', kind, teamId, projectId, ...page });
    }));
  }
  async createFile(input: CreateFileInput, signal?: AbortSignal): Promise<CallToolResult> {
    const parsed = createFileSchema.safeParse(input);
    if (!parsed.success) throw new GatewayError('INVALID_FILE', 'Specify a team, project and file name (1–250 characters).');
    const { teamId, projectId, name, dryRun } = parsed.data;
    return this.bounded(() => this.diagnostics.span('backendMs', async () => {
      // Limit client cancellation to preflight. Once submitted, finish readback
      // even if the caller disconnects while Penpot is creating the file.
      const preflight = <T>(read: () => Promise<T>) => signal ? readSignal.run(signal, read) : read();
      const projectName = await preflight(() => this.request('get-project', { id: projectId }, ({ raw }) => {
        const p = parseJson(raw);
        if (!object(p) || p.id !== projectId || p.teamId !== teamId || p.deletedAt || typeof p.name !== 'string')
          throw new GatewayError('PROJECT_MISMATCH', 'Check the team and active project with list_documents. No file was created.');
        return p.name;
      }));
      const destination = { teamId, projectId, projectName, name };
      if (dryRun) {
        const files = await preflight(() => this.request('get-project-files', { projectId }, activeEntries));
        const sameNameCount = files.filter(f => f.projectId === projectId && f.name === name).length;
        return outputJson({ ...destination, dryRun, sameNameCount });
      }
      const endpoint = siteUrl(this.config.baseUrl, 'api/rpc/command/create-file');
      const cookie = await preflight(() => this.cookieHeader(endpoint));
      if (signal?.aborted) throw new GatewayError('CANCELLED', 'No file was created.');
      // Penpot chooses the file ID. Losing the reply is ambiguous even if a
      // later listing contains a match, because names need not be unique.
      let fileId: string | undefined;
      try {
        this.diagnostics.count('backendCalls');
        const response = await this.fetcher(endpoint, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(this.config.timeoutMs),
          headers: { Accept: 'application/json', 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ projectId, name }),
        });
        if (response.status !== 200) {
          await response.body?.cancel();
          if ([401, 403, 404].includes(response.status))
            throw new GatewayError('EDIT_DENIED', 'Check Penpot login and project edit access.');
          if ([400, 409, 413, 422, 429].includes(response.status))
            throw new GatewayError('WRITE_REJECTED', 'Penpot rejected file creation.', false, { status: response.status });
          throw new Error();
        }
        const raw = await this.download(response);
        this.diagnostics.bytes(raw.length);
        const ack = parseJson(raw);
        if (!object(ack) || ack.teamId !== teamId || ack.projectId !== projectId || ack.name !== name ||
            typeof ack.id !== 'string' || ack.id === rootId || !identifier.safeParse(ack.id).success) throw new Error();
        const createdId = ack.id;
        fileId = createdId;
        const url = this.workspaceLink(teamId, fileId);
        return await this.request('get-file', { id: fileId }, entry => {
          const file = parseFile(entry.raw, createdId);
          const pageId = file.data.pages[0];
          if (file.projectId !== projectId || file.teamId !== teamId || file.name !== name ||
              !identifier.safeParse(pageId).success || pageId === rootId) throw new Error();
          return outputJson({ ...destination, dryRun, fileId, url, pageId, snapshotId: entry.snapshotId });
        }, 'fresh');
      } catch (error) {
        if (error instanceof GatewayError && ['EDIT_DENIED', 'WRITE_REJECTED'].includes(error.code)) throw error;
        throw new GatewayError('CREATE_UNCONFIRMED',
          'The file may exist. Check list_documents in this project before creating another file.', true,
          { teamId, projectId, ...(fileId ? { fileId } : {}) });
      }
    }));
  }

  private workspaceLink(teamId: string, fileId: string) {
    const url = new URL(this.config.baseUrl);
    url.hash = '/workspace?' + new URLSearchParams({ 'team-id': teamId, 'file-id': fileId });
    return url.href;
  }
  private async search(teamId: string, query: string, offset: number, limit: number) {
    const teams = await this.request('get-teams', {}, activeEntries);
    const team = teams.find(t => t.id === teamId);
    if (!team) throw new GatewayError('DOCUMENT_UNAVAILABLE', 'Choose an accessible team.');
    const projects = await this.request('get-projects', { teamId }, activeEntries);
    const names = new Map(projects.filter(p => p.teamId === teamId).map(p => [p.id, p.name]));
    const files = await this.request('search-files', { teamId, searchTerm: query }, activeEntries);
    const matches = files.filter((f): f is DirectoryEntry & { projectId: string } =>
      typeof f.projectId === 'string' && names.has(f.projectId));
    const page = directoryPage(matches, offset, limit, ({ id, name, projectId }) => ({
      id, name, projectId, path: [team.name, names.get(projectId), name], url: this.workspaceLink(teamId, id),
    }));
    return outputJson({ source: 'backend', kind: 'files', teamId, ...page });
  }
  async read(target: DocumentTarget, input: ReadOptions = {}): Promise<CallToolResult> {
    const parsed = readOptionsSchema.safeParse(input);
    if (!parsed.success) throw new GatewayError('INVALID_READ', 'Invalid read options. Check page/shape IDs, fields, pagination and snapshotId.');
    const options = parsed.data;
    const {view,objectId}=options;
    if (view==='subtree' ? !objectId || !(options.pageId ?? target.pageId) : !!objectId)
      throw new GatewayError('INVALID_READ','Only subtree accepts objectId. Supply both a page and object ID for it.');
    if (view==='summary' || view==='shapes') return this.bounded(() => this.readSelected(target, options));
    if (options.snapshotId || options.offset || options.limit!==100 || options.shapeIds || options.fields ||
        (options.pageId && (view==='stats'||view==='tokens')))
      throw new GatewayError('INVALID_READ','Use summary or shapes for snapshot checks, fields and pagination. Stats and tokens apply to the whole file.');
    return this.bounded(()=>this.diagnostics.span('backendMs',()=>this.partial(target,options)));
  }

  // These official responses do not identify a complete versioned file.
  // Always read afresh. Never combine them with a cached file or return a snapshotId.
  private async partial(target:DocumentTarget, options:z.output<typeof readOptionsSchema>) {
    const fileId=target.fileId, {view,objectId}=options;
    const base={source:'backend',consistency:'saved',view,fileId};
    if (view==='stats') return this.request('get-file-stats',{id:fileId},({raw})=>{
      const stats=parseJson(raw);
      if (!object(stats) || stats.fileId!==fileId || !Number.isSafeInteger(stats.pageCount) || !object(stats.shapeCounts)) incompatible();
      return outputJson({...base,stats});
    });
    if (view==='tokens') return this.request('get-file-tokens',{fileId},({raw})=>{
      const tokens=parseJson(raw);
      if (tokens!==null && !object(tokens)) incompatible();
      return outputJson({...base,tokens});
    });
    const pageId=options.pageId ?? target.pageId;
    return this.request('get-page',{fileId,...(pageId?{pageId}:{}),...(objectId?{objectId}:{})},({raw})=>{
      const page=parseJson(raw);
      if (!object(page) || typeof page.name!=='string' || !identifier.safeParse(page.id).success ||
          (pageId && page.id!==pageId) || !object(page.objects)) incompatible();
      if (objectId && !Object.hasOwn(page.objects,objectId))
        throw new GatewayError('OBJECT_NOT_FOUND','This object is not present on the requested page.');
      for (const [id,shape] of Object.entries(page.objects))
        if (!object(shape) || shape.id!==id) incompatible();
      return outputJson({...base,objectId,page:{id:page.id,name:page.name,objects:page.objects}});
    });
  }
  private async readSelected(target: DocumentTarget, options: z.output<typeof readOptionsSchema>): Promise<CallToolResult> {
    // Omitting features asks Penpot to resolve pointer/objects maps on the server.
    const { file, pages, byPage, canEdit, snapshotId, large } = await this.diagnostics.span('backendMs', () =>
      this.request('get-file', { id: target.fileId }, entry => {
        const index = readIndex(entry, target.fileId, options.view === 'summary');
        return { ...index, snapshotId: entry.snapshotId, large: entry.raw.length > maxOutputBytes };
      }));
    if (options.snapshotId && options.snapshotId !== snapshotId) throw new GatewayError('SNAPSHOT_CHANGED', 'The saved file changed between reads. Restart pagination with the new snapshot.');
    const pageId = options.pageId ?? target.pageId ?? pages[0]?.id;
    const selected = byPage?.get(pageId);
    const hasPage = byPage ? !!selected : pages.some(page => page.id === pageId);
    if (!hasPage && (options.pageId || target.pageId || options.view === 'shapes'))
      throw new GatewayError('INVALID_PAGE', 'The requested page is not in this file.');
    const output: ObjectData = { source: 'backend', consistency: 'saved', snapshotId, file, pages, canEdit };
    if (options.view === 'shapes' && selected) {
      // Stable ID order plus snapshotId lets callers detect edits between batches.
      const ids = shapeIds(selected, options.shapeIds);
      const fields = [...new Set(['id', ...(options.fields ?? defaultFields)])];
      let bytes = 0;
      const shapes = ids.slice(options.offset, options.offset + options.limit).map(id => {
        const shape = selected.objects[id];
        if (!object(shape) || shape.id !== id) incompatible();
        const value: ObjectData = {};
        for (const key of fields) if (Object.hasOwn(shape, key)) value[key] = shape[key];
        // Bound large projections early. outputJson checks the complete response in every case.
        if (large) {
          bytes += Buffer.byteLength(JSON.stringify(value));
          if (bytes > maxOutputBytes) throw new GatewayError('READ_OUTPUT_TOO_LARGE', 'Read fewer shapes or select fewer fields (4 MiB output limit).');
        }
        return value;
      });
      Object.assign(output, {pageId, total: ids.length, offset: options.offset,
        nextOffset: options.offset + shapes.length < ids.length ? options.offset + shapes.length : null, shapes,
        ...(options.shapeIds ? {missingShapeIds: options.shapeIds.filter(id => !Object.hasOwn(selected.objects, id))} : {})});
    }
    return outputJson(output);
  }
}
