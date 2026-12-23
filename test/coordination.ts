import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { authenticate } from '../src/access.js';
import { BackendReader } from '../src/backend-reader.js';
import { HeadlessAdapter } from '../src/headless-adapter.js';
import { Gateway } from '../src/gateway.js';
import { createHttpApp } from '../src/http.js';
import { body, data, loadFixture } from './support.js';

const { targets, config } = await loadFixture();
const gateway = new Gateway(
  () => new HeadlessAdapter(config),
  config.baseUrl,
  600000,
  undefined,
  2,
  new BackendReader(config)
);
const credentials = ['one', 'two'].map(name => ({ name, role: 'edit' as const, token: randomUUID() }));
const server = createHttpApp(gateway, async header => authenticate(header, credentials)).listen(0, '127.0.0.1');
await new Promise<void>(r => server.once('listening', r));
const endpoint = new URL('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/mcp');
const clients = credentials.map(({ name }) => new Client({ name, version: '1' }));
const url = targets.files[0].url;
const handles: string[] = [];
async function call(i: number, name: string, args: Record<string, unknown>) {
  return CallToolResultSchema.parse(
    await clients[i].callTool({ name, arguments: args }, CallToolResultSchema, { timeout: 180000 })
  );
}
const run = (i: number, code: string, options = {}) =>
  call(i, 'execute_code', { documentHandle: handles[i], code, ...options });
let created: string | undefined;
try {
  await Promise.all(
    clients.map((c, i) =>
      c.connect(
        new StreamableHTTPClientTransport(endpoint, {
          requestInit: { headers: { Authorization: 'Bearer ' + credentials[i].token } },
        })
      )
    )
  );
  const initial = data(await call(0, 'gateway_status', { url }));
  assert.equal(initial.fileRead, 'ok');
  assert.equal(initial.browsers, 0);
  assert.equal(initial.fileEdit, true);
  for (const i of [0, 1]) handles.push(data(await call(i, 'open_document', { url })).documentHandle);
  assert.equal(body(await call(1, 'inspect_document', { documentHandle: handles[0] })).code, 'UNKNOWN_DOCUMENT');
  data(await run(0, 'storage.check=42; return true;'));
  assert.equal(data(await run(1, 'return storage.check ?? null;')).result, null);
  assert.equal(data(await run(0, 'return storage.check;')).result, 42);
  console.log('PASS independent credentials isolate editor storage and handles');
  const expectedSnapshotId = data(await call(1, 'read_document', { url })).snapshotId;
  created = data(
    await run(0, 'const s=penpot.createRectangle();s.name="__coordination";return s.id;', { expectedSnapshotId })
  ).result;
  const stale = await run(1, 'storage.check=99;return true;', { expectedSnapshotId });
  assert(stale.isError);
  assert.equal(body(stale).code, 'WRITE_CONFLICT');
  assert.equal(data(await run(1, 'return storage.check ?? null;')).result, null);
  data(await run(0, 'penpotUtils.findShapeById(' + JSON.stringify(created) + ').remove();return true;'));
  created = undefined;
  data(await run(0, 'return typeof penpotMgmt;', { scope: 'management' }));
  for (const i of [0, 1]) assert.equal(body(await run(i, 'return 1;')).code, 'UNKNOWN_DOCUMENT');
  assert.equal(data(await call(1, 'gateway_status', {})).browsers, 0);
  console.log('PASS cross-client conflict rejected before dispatch and management invalidated both editors');
} finally {
  if (created)
    await run(0, 'penpotUtils.findShapeById(' + JSON.stringify(created) + ')?.remove();return true;').catch(() => {});
  await Promise.allSettled(clients.map(c => c.close()));
  server.close();
  await gateway.shutdown();
}
