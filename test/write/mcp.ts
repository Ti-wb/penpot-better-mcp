// Time MCP responses through confirmed save. Independently check persisted results outside the timer.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { BackendReader } from '../../src/backend-reader.js';
import { Diagnostics } from '../../src/diagnostics.js';
import { Gateway } from '../../src/gateway.js';
import { HeadlessAdapter } from '../../src/headless-adapter.js';
import { createHttpApp } from '../../src/http.js';
import { RecoveryJournal } from '../../src/recovery.js';
import { data, writeReport } from '../support.js';
import { isolatedTeam, root } from './fixture.js';
import { blue, checkBoxes, fill, pluginAdd, pluginPaint, red } from './rectangles.js';

const team = await isolatedTeam();
const directory = await mkdtemp(join(tmpdir(), 'penpot-mcp-bench-'));
const token = randomUUID();
let starts = 0;
const diagnostics = new Diagnostics(event => { if (event.event === 'browser_started') starts++; });
const gateway = new Gateway(() => new HeadlessAdapter(team.config, diagnostics), team.config.baseUrl,
  600000, diagnostics, 2, new BackendReader(team.config, diagnostics), new RecoveryJournal(team.config.baseUrl, directory));
const server = createHttpApp(gateway, token).listen(0, '127.0.0.1');
// One credential lets all eight clients reuse the same warm editor.
const clients = Array.from({ length: 8 }, (_, i) => new Client({ name: 'bench-' + i, version: '1' }));
const cold = 3, warm = 12;
const samples: Record<string, { plugin: number[]; direct: number[] }> = {};
async function call(name: string, args: Record<string, unknown>, client = clients[0]) {
  const response = CallToolResultSchema.parse(await client.callTool({ name, arguments: args },
    CallToolResultSchema, { timeout: 180000 }));
  const result = data(response);
  if (name === 'apply_changes' || name === 'execute_code') assert.equal(response._meta?.saveState, 'confirmed');
  if (name === 'apply_changes') assert.equal(result.route, 'browserless');
  return result;
}

async function compare(size: number, trial: number) {
  const direct = await team.createFile(), editor = await team.createFile();
  const url = direct.target.url;
  let documentHandle: string | undefined;
  async function pair(label: string, round: number, apply: () => Promise<unknown>, plugin: () => Promise<unknown>) {
    const key = label + '-' + size;
    const times = samples[key] ??= { direct: [], plugin: [] };
    const previous = starts;
    const order = round % 2 ? [apply, plugin] : [plugin, apply];
    for (const run of order) {
      const t = performance.now();
      await run();
      times[run === apply ? 'direct' : 'plugin'].push(performance.now() - t);
    }
    assert.equal(starts - previous, label === 'create' ? 1 : 0);
    if (label === 'create' || round === warm) console.log(key, round, 'direct / plugin ms',
      Math.round(times.direct.at(-1)!), Math.round(times.plugin.at(-1)!));
  }

  const boxes = Array.from({ length: size }, (_, i) => ({
    type: 'create_rectangle', tempId: '$b' + i, name: 'Box ' + i, color: blue,
    x: (i % 40) * 40, y: Math.floor(i / 40) * 24, width: 32, height: 16,
  }));
  const script = pluginAdd(size);
  await pair('create', trial, () => call('apply_changes', { url, operations: boxes }), async () => {
    const opened = await call('open_document', { url: editor.target.url });
    documentHandle = opened.documentHandle;
    assert.equal(data(opened.result).result.version, '2.20.0');
    return call('execute_code', { documentHandle, code: script });
  });
  const initial = await direct.read(), reference = await editor.read();
  for (const saved of [initial, reference]) checkBoxes(saved, size, 0);
  const ids = initial.objects[root].shapes!, refs = reference.objects[root].shapes!;

  if (trial === cold) {
    for (let i = 1; i <= warm; i++) {
      const color = i % 2 ? red : blue;
      // A rename plus a fill costs two operations. The 1,000-object case changes only the fill.
      const operations = ids.flatMap((id, j) => [
        ...(size === 100 ? [{ type: 'rename', id, name: 'Round ' + i + ' Box ' + j }] : []),
        { type: 'set_fill', id, color },
      ]);
      const code = size === 100 ? pluginPaint(size, i) :
        `for(const s of penpot.root.children)s.fills=${JSON.stringify(fill(color))};return ${size};`;
      await pair(size === 100 ? 'rename-fill' : 'fill', i,
        () => call('apply_changes', { url, operations }), () => call('execute_code', { documentHandle, code }));
      for (const file of [direct, editor]) {
        const saved = await file.read();
        if (size === 100) checkBoxes(saved, size, i);
        else {
          assert.equal(saved.objects[root].shapes?.length, size);
          for (const id of saved.objects[root].shapes!) assert.deepEqual(saved.objects[id].fills, fill(color));
        }
      }
    }
    const writers = size === 100 ? clients : clients.slice(0, 1);
    for (let i = 1; i <= warm; i++) {
      const names = writers.map((_, j) => 'Job ' + i + ' / ' + j);
      const edits = names.map((name, j) => ({ url, operations: [{ type: 'rename', id: ids[j], name }] }));
      const scripts = names.map((name, j) => ({ documentHandle,
        code: `const s=penpotUtils.findShapeById("${refs[j]}");s.name=${JSON.stringify(name)};return s.id;` }));
      await pair(writers.length === 1 ? 'rename-one' : 'eight-clients', i,
        () => Promise.all(writers.map((c, j) => call('apply_changes', edits[j], c))),
        () => Promise.all(writers.map((c, j) => call('execute_code', scripts[j], c))));
      for (const file of [direct, editor]) {
        const { objects } = await file.read();
        const targets = file === direct ? ids : refs;
        assert.deepEqual(names.map((_, j) => objects[targets[j]].name), names);
      }
    }
  }
  assert((await call('close_document', { documentHandle })).browserReleased);
}

function stats(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const p = (q: number) => +sorted[Math.ceil(q * values.length) - 1].toFixed(2);
  return { n: values.length, p50: p(.5), p95: p(.95), max: p(1) };
}

try {
  await once(server, 'listening');
  const endpoint = new URL('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/mcp');
  await Promise.all(clients.map(c => c.connect(new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: 'Bearer ' + token } },
  }))));
  for (const size of [100, 1000]) for (let trial = 1; trial <= cold; trial++) await compare(size, trial);
  assert.deepEqual(await readdir(directory), []);
} finally {
  await Promise.allSettled(clients.map(c => c.close()));
  server.close();
  try { await gateway.shutdown(); } finally {
    try { await team.cleanup(); } finally { await rm(directory, { recursive: true, force: true }); }
  }
}
const summary = Object.entries(samples).map(([work, values]) => {
  const direct = stats(values.direct), plugin = stats(values.plugin);
  return { work, direct, plugin, speedup: +(plugin.p50 / direct.p50).toFixed(2) };
});
console.log(summary);
await writeReport('mcp-writes.json', {
  at: new Date().toISOString(), node: process.version, cpu: cpus()[0].model, penpot: '2.20.0', cold, warm, samples, summary,
});
