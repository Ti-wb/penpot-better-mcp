import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, chmod, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { managedAccess, type Policy } from '../src/access.js';
import { privateFile } from '../src/auth.js';
import { createHttpApp } from '../src/http.js';
import { Gateway } from '../src/gateway.js';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

test('named credentials enforce read-only at dispatch, hot revoke and fail closed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'managed-')),
    path = join(root, 'access.json');
  const site = 'https://test.example',
    token = randomUUID(),
    writer = randomUUID();
  const policy: Policy = {
    site,
    profileId: randomUUID(),
    clients: [
      { name: 'a', role: 'read', token },
      { name: 'b', role: 'edit', token: writer },
    ],
  };
  const save = () => privateFile(path, JSON.stringify(policy));
  await save();
  const reader = {
    checkLogin: async () => {},
    list: async () => ({ content: [] }),
    clear: () => {},
    read: async () => ({ content: [] }),
  };
  const unexpected = async (): Promise<never> => assert.fail('Read-only access must not start the editor.');
  const gateway = new Gateway(
    () => ({
      checkUpstream: async () => {
        throw Error('unreachable');
      },
      hasResources: false,
      open: unexpected,
      openPage: unexpected,
      execute: unexpected,
      flush: unexpected,
      flushPending: unexpected,
      exportShape: unexpected,
      documentation: unexpected,
      release: unexpected,
      close: unexpected,
    }),
    site,
    60000,
    undefined,
    2,
    reader
  );
  const app = createHttpApp(gateway, await managedAccess(path, site));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
  const connect = async (token: string) => {
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { authorization: 'Bearer ' + token } } })
    );
    return client;
  };
  const r = await connect(token),
    w = await connect(writer);
  const tools = async (client: Client) => (await client.listTools()).tools.map(t => t.name);
  try {
    assert.deepEqual((await tools(r)).sort(), ['gateway_status', 'list_documents', 'read_document']);
    assert((await tools(w)).includes('execute_code'));
    assert(r.getInstructions()?.includes('Read-only'));
    const denied = await r.callTool({
      name: 'execute_code',
      arguments: { documentHandle: randomUUID(), code: 'return 1;' },
    });
    assert(denied.isError);
    const status = await r.callTool({ name: 'gateway_status', arguments: {} });
    const info = JSON.parse((status.content as { text: string }[])[0].text);
    assert.equal(info.access, 'read');
    assert.equal(info.login, 'ok');
    assert.equal(info.upstream, 'unavailable');
    assert.equal(info.read, 'ok');
    assert.equal(info.browsers, 0);
    assert(!JSON.stringify(info).includes(token));
    policy.clients[1].role = 'read';
    await save();
    assert(!(await tools(w)).includes('execute_code'));
    policy.clients.pop();
    await save();
    await assert.rejects(tools(w), /unauthorized/);
    assert((await tools(r)).includes('read_document'));
    await chmod(path, 0o644);
    await assert.rejects(tools(r), /unauthorized/);
    policy.profileId = randomUUID();
    await save();
    await assert.rejects(tools(r), /unauthorized/);
    await privateFile(path, 'bad');
    await assert.rejects(tools(r), /unauthorized/);
    await rm(path);
    await assert.rejects(tools(r), /unauthorized/);
  } finally {
    await r.close();
    await w.close();
    server.closeAllConnections();
    server.close();
    await gateway.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});
