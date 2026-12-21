import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { DesignAdapter } from '../src/adapter.js';
import { Gateway } from '../src/gateway.js';
import { DocumentWorker } from '../src/document-worker.js';
import { createHttpApp } from '../src/http.js';
import { GatewayError } from '../src/errors.js';
import { RENDER_MAX_BOARDS, normalizeRenderRequest, pngSize, renderBoards, renderResult, renderUrl, type RenderRequest } from '../src/board-renderer.js';

const base = 'https://penpot.example';
const id = (i: number) => `abcdefab-2222-4222-8222-${String(i).padStart(12, '0')}`;
const file = id(1), page = id(2);
const url = `${base}/#/workspace?team-id=${id(0)}&file-id=${file}&page-id=${page}`;
const ok = { content: [{ type: 'text' as const, text: '{}' }] };
const png = (w: number, h: number) => { const b = Buffer.alloc(33); b.writeUInt32BE(0x89504e47, 0); b.writeUInt32BE(0x0d0a1a0a, 4); b.write('IHDR', 12, 'latin1'); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; };
function fake(): DesignAdapter { return { hasResources: false, open: async () => ok, openPage: async () => ok, execute: async () => ok, flush: async () => ok, flushPending: async () => {}, exportShape: async () => ok, renderBoards: async () => ok, documentation: async () => ok, release: () => {}, close: async () => {} }; }

test('validates render input, removes duplicate boards and caps the batch size', () => {
  const request = normalizeRenderRequest({ fileId: file.toUpperCase(), pageId: page, boardIds: [id(3), id(3).toUpperCase(), id(4)], scale: 2 });
  assert.deepEqual(request, { fileId: file, pageId: page, boardIds: [id(3), id(4)], scale: 2 });
  const bad: [Partial<RenderRequest>, string][] = [
    [{ fileId: 'nope' }, 'INVALID_DOCUMENT'], [{ boardIds: [] }, 'INVALID_BOARD'], [{ boardIds: ['x'] }, 'INVALID_BOARD'],
    [{ boardIds: Array.from({ length: RENDER_MAX_BOARDS + 1 }, (_, i) => id(100 + i)) }, 'TOO_MANY_BOARDS'],
    [{ scale: 0 }, 'INVALID_SCALE'], [{ scale: 5 }, 'INVALID_SCALE'], [{ scale: Number.NaN }, 'INVALID_SCALE'],
  ];
  for (const [patch, code] of bad) assert.throws(() => normalizeRenderRequest({ fileId: file, pageId: page, boardIds: [id(3)], scale: 1, ...patch }), (e: GatewayError) => e.code === code);
});

test('builds the Penpot render.html objects route on the configured origin', () => {
  const target = new URL(renderUrl(base, file, page, [id(3), id(4)]));
  assert.equal(target.origin + target.pathname, `${base}/render.html`);
  assert.equal(target.searchParams.get('route'), 'objects');
  assert.equal(target.searchParams.get('file-id'), file);
  assert.equal(target.searchParams.get('page-id'), page);
  assert.deepEqual(target.searchParams.getAll('object-id'), [id(3), id(4)]);
});

test('returns a summary first, then one image per rendered board, with per-board errors', () => {
  assert.deepEqual(pngSize(png(40, 30)), { width: 40, height: 30 });
  assert.equal(pngSize(Buffer.from('not a png')), undefined);
  const request = { fileId: file, pageId: page, boardIds: [id(3), id(4), id(5)], scale: 1 };
  const result = renderResult(request, [
    { boardId: id(3), png: png(10, 20), width: 10, height: 20 },
    { boardId: id(4), error: { code: 'BOARD_NOT_RENDERED', message: 'missing' } },
    { boardId: id(5), png: png(30, 40), width: 30, height: 40 },
  ]);
  assert(!result.isError);
  const summary = JSON.parse((result.content[0] as { text: string }).text);
  assert.equal(summary.rendered, 2); assert.equal(summary.failed, 1);
  assert.deepEqual(summary.boards.map((b: { image?: number; error?: { code: string } }) => b.image ?? b.error!.code), [1, 'BOARD_NOT_RENDERED', 2]);
  assert.deepEqual(result.content.slice(1).map(c => c.type === 'image' && c.mimeType), ['image/png', 'image/png']);
  const failed = renderResult({ ...request, boardIds: [id(4)] }, [{ boardId: id(4), error: { code: 'BOARD_NOT_RENDERED', message: 'missing' } }]);
  assert.equal(failed.isError, true);
  assert.equal(JSON.parse((failed.content[0] as { text: string }).text).code, 'RENDER_FAILED');
});

test('render_boards needs no handle, waits for the file\'s writes and shares its serial queue', async () => {
  const seen: string[] = []; const adapters: DesignAdapter[] = [];
  const gateway = new Gateway(() => {
    const adapter = fake();
    adapter.execute = async () => { seen.push('execute:start'); await new Promise(r => setTimeout(r, 20)); seen.push('execute:end'); return ok; };
    adapter.flushPending = async () => { seen.push('flush'); };
    adapter.renderBoards = async request => { seen.push(`render:${request.boardIds.join(',')}`); return ok; };
    adapters.push(adapter); return adapter;
  }, base);
  try {
    const opened = await gateway.open(url);
    await Promise.all([gateway.execute(opened.documentHandle!, 'write'), gateway.render({ fileId: file.toUpperCase(), pageId: page, boardIds: [id(3)], scale: 1 })]);
    assert.deepEqual(seen, ['execute:start', 'execute:end', 'flush', `render:${id(3)}`]);
    assert.equal(adapters.length, 1, 'the render reused the file\'s worker');
    await assert.rejects(gateway.render({ fileId: file, pageId: page, boardIds: [], scale: 1 }), /board UUIDs/);
    // Without an open handle the file gets its own worker, released afterwards.
    await gateway.render({ fileId: id(7), pageId: page, boardIds: [id(3)], scale: 1 });
    assert.equal(adapters.length, 2);
  } finally { await gateway.shutdown(); }
});

test('MCP clients see render_boards, its board cap and per-board images', async () => {
  const adapter = fake(); const worker = new DocumentWorker(adapter, base); const token = 't'.repeat(40);
  adapter.renderBoards = async request => renderResult(request, request.boardIds.map((boardId, i) => i ? { boardId, error: { code: 'BOARD_NOT_RENDERED', message: 'missing' } } : { boardId, png: png(2, 2), width: 2, height: 2 }));
  const server = createHttpApp(worker, token).listen(0, '127.0.0.1');
  await new Promise<void>(r => server.once('listening', r));
  const client = new Client({ name: 'test', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    const tool = (await client.listTools()).tools.find(t => t.name === 'render_boards');
    assert(tool?.annotations?.readOnlyHint);
    const result = await client.callTool({ name: 'render_boards', arguments: { fileId: file, pageId: page, boardIds: [id(3), id(4)] } }) as CallToolResult;
    assert(!result.isError);
    assert.equal(JSON.parse((result.content[0] as { text: string }).text).scale, 1);
    assert.equal(result.content.filter(c => c.type === 'image').length, 1);
    const tooMany = await client.callTool({ name: 'render_boards', arguments: { fileId: file, pageId: page, boardIds: Array.from({ length: RENDER_MAX_BOARDS + 1 }, (_, i) => id(100 + i)) } });
    assert.equal(tooMany.isError, true);
  } finally { await client.close(); await worker.shutdown(); server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); }
});

/**
 * A stand-in for Penpot's render.html: it loads objects through get-page, then
 * draws svg#screenshot-<id> for each one. Like objects-svg, one unknown ID
 * renders nothing for the whole batch.
 */
function fakePenpot(known: Map<string, [number, number]>, status = () => 200) {
  const html = `<!doctype html><body><div id="app"></div><script>
const q = new URLSearchParams(location.search), ids = q.getAll('object-id');
fetch('/api/main/methods/get-page?file-id=' + q.get('file-id')).then(r => r.ok ? r.json() : null).then(objects => {
  if (!objects || q.get('route') !== 'objects' || ids.some(id => !objects[id])) return;
  document.getElementById('app').innerHTML = ids.map(id => { const [w, h] = objects[id];
    return '<svg id="screenshot-' + id + '" width="' + w + '" height="' + h + '" xmlns="http://www.w3.org/2000/svg"><rect width="' + w + '" height="' + h + '" fill="#c00"/></svg>'; }).join('');
});</script></body>`;
  return createServer((req, res) => {
    const path = new URL(req.url!, 'http://x').pathname;
    if (path === '/render.html') { res.setHeader('content-type', 'text/html'); res.end(html); return; }
    if (path === '/api/main/methods/get-page') { const code = status(); res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(code === 200 ? JSON.stringify(Object.fromEntries(known)) : '{}'); return; }
    res.statusCode = 404; res.end();
  });
}

test('renders a batch in a real browser, isolates a bad board ID and reports an expired session', async t => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true }).catch(() => undefined);
  if (!browser) { t.skip('Chromium is not installed (npm run browser:install)'); return; }
  const dir = await mkdtemp(join(tmpdir(), 'render-boards-'));
  const storageState = join(dir, 'session.json'); await writeFile(storageState, JSON.stringify({ cookies: [], origins: [] }));
  let status = 200;
  const server: Server = fakePenpot(new Map([[id(3), [120, 80]], [id(4), [64, 48]]]), () => status).listen(0, '127.0.0.1');
  await new Promise<void>(r => server.once('listening', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const started = Date.now();
    const results = await renderBoards(browser, { fileId: file, pageId: page, boardIds: [id(3), id(9), id(4)], scale: 2 }, { baseUrl, storageState, budgetMs: 20_000, settleMs: 1000 });
    assert(Date.now() - started < 10_000, 'a bad ID costs one short settle wait, not the whole budget');
    assert.deepEqual(results.map(r => r.boardId), [id(3), id(9), id(4)]);
    assert.deepEqual([results[0].width, results[0].height], [240, 160], 'scale is the device pixel ratio');
    assert.deepEqual([results[2].width, results[2].height], [128, 96]);
    assert.equal(results[1].error?.code, 'BOARD_NOT_RENDERED');
    status = 401;
    await assert.rejects(renderBoards(browser, { fileId: file, pageId: page, boardIds: [id(3)], scale: 1 }, { baseUrl, storageState, budgetMs: 10_000 }),
      (e: GatewayError) => e.code === 'AUTH_REQUIRED');
    assert.equal(browser.contexts().length, 0, 'render contexts are closed after each call');
  } finally {
    await browser.close(); server.closeAllConnections(); await new Promise<void>(r => server.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
});
