import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { DesignAdapter } from '../src/adapter.js';
import { GatewayError } from '../src/errors.js';
import { Gateway, type GatewayLimits } from '../src/gateway.js';
import { requestSignal } from '../src/request-context.js';
import { createHttpApp } from '../src/http.js';

const base = 'https://penpot.example', id = (i: number) => `abcdefab-1111-4111-8111-${String(i).padStart(12, '0')}`;
const url = `${base}/#/workspace?team-id=${id(0)}&file-id=${id(1)}`;
const ok = {content: [{type: 'text' as const, text: '{}'}]};
const code = (expected: string) => (error: unknown) => error instanceof GatewayError && error.code === expected;
function fixture(limits: GatewayLimits = {}) {
  const ran: string[] = []; let closes = 0, hold = async () => {}, openHold = async () => {};
  const adapter: DesignAdapter = {hasResources: false, open: async () => { await openHold(); return ok; }, openPage: async () => ok,
    execute: async (_t, code) => { ran.push(code); await hold(); return ok; }, flush: async () => ok, flushPending: async () => {},
    exportShape: async () => ok, renderBoards: async () => ok, documentation: async () => ok, release: () => {}, close: async () => { closes++; }};
  // One file, but an emptied worker is replaced by a new adapter.
  const gateway = new Gateway(() => ({...adapter}), base, 60_000, undefined, 2, undefined, limits);
  return {gateway, ran, closes: () => closes, hold: (f: () => Promise<void>) => { hold = f; }, holdOpen: (f: () => Promise<void>) => { openHold = f; }};
}

test('queued work whose client left never runs, and close still does', async () => {
  const f = fixture(); const release = Promise.withResolvers<void>(), client = new AbortController();
  try {
    const handle = (await f.gateway.open(url)).documentHandle!;
    f.hold(() => release.promise);
    const running = f.gateway.execute(handle, 'first');
    const queued = requestSignal.run(client.signal, () => f.gateway.execute(handle, 'abandoned'));
    const closing = requestSignal.run(client.signal, () => f.gateway.closeDocument(handle));
    queued.catch(() => {});
    client.abort(); release.resolve();
    await running; await assert.rejects(queued, code('CANCELLED'));
    assert.equal((await closing).closed, true); assert.deepEqual(f.ran, ['first']);
  } finally { release.resolve(); await f.gateway.shutdown(); }
});

test('work queued past the client timeout is refused unstarted', async () => {
  const f = fixture({queueTimeoutMs: 40});
  try {
    const handle = (await f.gateway.open(url)).documentHandle!;
    f.hold(() => delay(80));
    const running = f.gateway.execute(handle, 'slow'), late = f.gateway.execute(handle, 'late');
    late.catch(() => {});
    await running; await assert.rejects(late, code('QUEUE_TIMEOUT')); assert.deepEqual(f.ran, ['slow']);
  } finally { await f.gateway.shutdown(); }
});

test('a handle opened for a departed client is released', async () => {
  const f = fixture(); const client = new AbortController();
  try {
    f.holdOpen(async () => { client.abort(); });
    await assert.rejects(requestSignal.run(client.signal, () => f.gateway.open(url)), code('CANCELLED'));
    f.holdOpen(async () => {});
    const handle = (await f.gateway.open(url)).documentHandle!;
    assert.equal((await f.gateway.closeDocument(handle)).remainingHandles, 0);
  } finally { await f.gateway.shutdown(); }
});

test('unused handles expire; handles in use do not', async () => {
  const f = fixture({handleTtlMs: 60}); const release = Promise.withResolvers<void>();
  try {
    const idle = (await f.gateway.open(url)).documentHandle!, busy = (await f.gateway.open(url)).documentHandle!;
    f.hold(() => release.promise);
    const running = f.gateway.execute(busy, 'long');
    await delay(200);
    await assert.rejects(f.gateway.inspect(idle), code('UNKNOWN_DOCUMENT'));
    release.resolve(); await running;
    assert(!(await f.gateway.inspect(busy)).isError);
  } finally { release.resolve(); await f.gateway.shutdown(); }
});

test('an HTTP disconnect reaches queued work', async () => {
  const f = fixture(); const release = Promise.withResolvers<void>(), token = 'synthetic-token-'.repeat(3);
  const server = createHttpApp(f.gateway, token).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const {port} = server.address() as {port: number};
  const call = (script: string, signal?: AbortSignal) => fetch(`http://127.0.0.1:${port}/mcp`, {method: 'POST', signal,
    headers: {authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream'},
    body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'execute_code', arguments: {documentHandle: handle, code: script}}})});
  const handle = (await f.gateway.open(url)).documentHandle!;
  try {
    f.hold(() => release.promise);
    const first = call('first'); while (!f.ran.length) await delay(5);
    const client = new AbortController(), second = call('abandoned', client.signal); second.catch(() => {});
    await delay(100); client.abort(); await delay(100);
    release.resolve(); assert.equal((await first).status, 200);
    await f.gateway.inspect(handle);
    assert.deepEqual(f.ran, ['first']);
  } finally { release.resolve(); server.closeAllConnections(); server.close(); await f.gateway.shutdown(); }
});
