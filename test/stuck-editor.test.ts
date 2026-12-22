import test from 'node:test';
import assert from 'node:assert/strict';
import type { DesignAdapter } from '../src/adapter.js';
import { GatewayError } from '../src/errors.js';
import { Gateway } from '../src/gateway.js';
import { createMcpServer } from '../src/server.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const base = 'https://penpot.example', id = (i: number) => `abcdefab-1111-4111-8111-${String(i).padStart(12, '0')}`;
const url = (i: number) => `${base}/#/workspace?team-id=${id(0)}&file-id=${id(i)}`;
const ok = {content: [{type: 'text' as const, text: '{}'}]};
function fixture(error: unknown = new GatewayError('SAVE_UNCONFIRMED', 'stuck', true)) {
  const reads: boolean[] = [], discarded: string[] = [];
  const gateway = new Gateway(file => {
    let stuck = file === id(1);
    const flush = async () => { if (stuck) throw error; };
    return {hasResources: false, open: async () => ok, openPage: async () => ok, execute: async () => ok, flush: async () => { await flush(); return ok; },
      flushPending: flush, exportShape: async () => ok, renderBoards: async () => ok, documentation: async () => ok, release: () => {}, close: flush,
      discard: async () => { const editsLost = stuck; stuck = false; discarded.push(file!); return {editorClosed: true, editsLost}; }} as DesignAdapter;
  }, base, 60_000, undefined, 2, {read: async (_t, _o, unsaved) => { reads.push(!!unsaved); return ok; }, clear: () => {}});
  return {gateway, reads, discarded};
}

test('a stuck save is reported on reads but does not block them', async () => {
  const f = fixture();
  await f.gateway.open(url(1)); await f.gateway.open(url(2));
  await f.gateway.read(url(1)); await f.gateway.read(url(2));
  assert.deepEqual(f.reads, [true, false]);
  await f.gateway.discard(url(1)); await f.gateway.shutdown();
});

test('other flush failures still fail the read', async () => {
  const f = fixture(new GatewayError('AUTH_REQUIRED', 'login'));
  await f.gateway.open(url(1));
  await assert.rejects(f.gateway.read(url(1)), /login/); assert.deepEqual(f.reads, []);
  await f.gateway.discard(url(1)); await f.gateway.shutdown();
});

test('discard_editor needs explicit confirmation, affects one file and unblocks it', async () => {
  const f = fixture(), server = createMcpServer(f.gateway), client = new Client({name: 'test', version: '1'});
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (args: Record<string, unknown>) => client.callTool({name: 'discard_editor', arguments: args}) as Promise<{isError?: boolean; content: {text: string}[]}>;
  try {
    const handle = (await f.gateway.open(url(1))).documentHandle!; await f.gateway.open(url(2));
    await assert.rejects(f.gateway.closeDocument(handle), /stuck/);
    assert((await call({url: url(1)})).isError); assert.deepEqual(f.discarded, []);
    assert.deepEqual(JSON.parse((await call({url: url(1), discardUnsavedEdits: true})).content[0].text), {fileId: id(1), editorClosed: true, editsLost: true});
    assert.deepEqual(f.discarded, [id(1)]);
    assert.equal((await f.gateway.closeDocument(handle)).closed, true);
    assert.deepEqual(JSON.parse((await call({url: url(3), discardUnsavedEdits: true})).content[0].text), {fileId: id(3), editorClosed: false, editsLost: false});
  } finally { await client.close(); await server.close(); await f.gateway.shutdown(); }
});
