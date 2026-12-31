import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { DesignAdapter } from '../src/adapter.js';
import { GatewayError } from '../src/errors.js';
import { Gateway } from '../src/gateway.js';

const base = 'https://penpot.example', idleMs = 30;
const id = (i: number) => `abcdefab-1111-4111-8111-${String(i).padStart(12, '0')}`;
const url = (i: number) => `${base}/#/workspace?team-id=${id(0)}&file-id=${id(i)}&page-id=${id(9)}`;
const ok = {content: [{type: 'text' as const, text: '{}'}]};
const code = (expected: string) => (error: unknown) => error instanceof GatewayError && error.code === expected;
function fixture(ttl?: number) {
  const adapters = new Map<string, DesignAdapter>();
  const gateway = new Gateway(file => {
    const adapter: DesignAdapter = {hasResources: false, open: async () => ok, openPage: async () => ok, execute: async () => ok, flush: async () => ok,
      flushPending: async () => {}, exportShape: async () => ok, documentation: async () => ok, release: () => {}, close: async () => {}};
    adapters.set(file!, adapter); return adapter;
  }, base, idleMs, undefined, 2, undefined, undefined, {handleTtlMs: ttl});
  const open = async (i: number) => (await gateway.open(url(i))).documentHandle!;
  return {gateway, adapters, open};
}

test('at the handle limit an open releases the least recently used idle handle', async () => {
  const {gateway, open} = fixture();
  try {
    const handles = []; for (let i = 0; i < 128; i++) handles.push(await open(1));
    await delay(idleMs + 10);
    await gateway.inspect(handles[0]);
    const added = await open(2);
    await assert.rejects(gateway.inspect(handles[1]), code('UNKNOWN_DOCUMENT'));
    for (const handle of [handles[0], handles[2], added]) assert(!(await gateway.inspect(handle)).isError);
  } finally { await gateway.shutdown(); }
});

test('at the handle limit a handle with work in flight is never released', async () => {
  const {gateway, adapters, open} = fixture();
  let finish!: () => void; const held = new Promise<void>(resolve => { finish = resolve; });
  try {
    const handles = []; for (let i = 0; i < 128; i++) handles.push(await open(1));
    adapters.get(id(1))!.execute = async () => { await held; return ok; };
    const running = gateway.execute(handles[0], 'held');
    await delay(idleMs + 10);
    await open(2);
    finish(); await running;
    assert(!(await gateway.inspect(handles[0])).isError);
    await assert.rejects(gateway.inspect(handles[1]), code('UNKNOWN_DOCUMENT'));
  } finally { finish(); await gateway.shutdown(); }
});

test('at the handle limit opening a page keeps its own source handle', async () => {
  const {gateway, open} = fixture();
  try {
    const handles = []; for (let i = 0; i < 128; i++) handles.push(await open(1));
    await delay(idleMs + 10);
    const page = (await gateway.openPage(handles[0], id(8))).documentHandle!;
    for (const handle of [handles[0], page]) assert(!(await gateway.inspect(handle)).isError);
  } finally { await gateway.shutdown(); }
});

test('expiring the last handle saves before a subsequent reopen of that file', async () => {
  const {gateway, adapters, open} = fixture();
  try {
    const last = await open(1), first = adapters.get(id(1))!;
    for (let i = 0; i < 127; i++) await open(2);
    await delay(idleMs + 10);
    const order: string[] = [];
    first.close = async () => { await delay(5); order.push('saved'); };
    await open(3);
    await open(1); order.push('reopened');
    assert.deepEqual(order, ['saved', 'reopened']);
    await assert.rejects(gateway.inspect(last), code('UNKNOWN_DOCUMENT'));
  } finally { await gateway.shutdown(); }
});

test('failed opens and cancelled page switches do not displace an existing handle', async () => {
  const {gateway, adapters, open} = fixture();
  try {
    const first = await open(1);
    for (let i = 1; i < 128; i++) await open(1);
    await delay(idleMs + 10);
    const adapter = adapters.get(id(1))!, cancel = new AbortController();
    adapter.openPage = async () => { cancel.abort(); return ok; };
    await assert.rejects(gateway.openPage(first, id(5), cancel.signal), code('CANCELLED'));
    adapter.open = async () => ({...ok, isError:true});
    assert.equal((await gateway.open(url(1))).documentHandle, undefined);
    adapter.open = async () => ok;
    assert(!(await gateway.inspect(first)).isError);
    assert.equal((await gateway.closeDocument(first)).remainingHandles, 127);
  } finally { await gateway.shutdown(); }
});

test('TTL releases only idle handles, including below capacity', async () => {
  const {gateway, adapters, open} = fixture(25);
  let finish!: () => void; const held = new Promise<void>(resolve => { finish = resolve; });
  try {
    const a = await open(1), b = await open(1), c = await open(1);
    adapters.get(id(1))!.execute = async () => { await held; return ok; };
    const running = gateway.execute(a, 'held'), queued = gateway.inspect(b);
    await delay(80);
    finish(); await Promise.all([running, queued]);
    await assert.rejects(gateway.inspect(c), code('UNKNOWN_DOCUMENT'));
    assert.equal((await gateway.closeDocument(a)).remainingHandles, 1);
  } finally { finish(); await gateway.shutdown(); }
});

test('a request that cannot be accepted releases no handle', async () => {
  const {gateway, adapters, open} = fixture();
  let finish!: () => void; const held = new Promise<void>(resolve => { finish = resolve; });
  try {
    const handles = []; for (let i = 0; i < 128; i++) handles.push(await open(1 + i % 4));
    await delay(idleMs + 10);
    await assert.rejects(gateway.openPage('unknown', id(8)), GatewayError);
    for (const adapter of adapters.values()) adapter.execute = async () => { await held; return ok; };
    // The last four handles cover all four files; fill the global queue with them.
    const running = handles.slice(-4).flatMap(handle => Array.from({length: 32}, () => gateway.execute(handle, 'held')));
    await assert.rejects(open(5), GatewayError);
    finish(); await Promise.all(running);
    assert(!(await gateway.inspect(handles[0])).isError);
  } finally { finish(); await gateway.shutdown(); }
});

test('a released handle tells its client to check saved data before repeating edits', async () => {
  const {gateway} = fixture();
  try { await assert.rejects(gateway.inspect('released'), /inspect saved data/); } finally { await gateway.shutdown(); }
});
