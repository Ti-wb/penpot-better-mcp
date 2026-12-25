import assert from 'node:assert/strict';
import { clientContext, currentClient } from '../../src/access.js';
import { FileQueue } from '../../src/file-queue.js';
import { HeadlessAdapter } from '../../src/headless-adapter.js';
import { writeReport } from '../support.js';
import { isolatedTeam, Plugin, root, type TestFile } from './fixture.js';
import { modify, WriteTrial } from './queue.js';
import { addBoxes, pluginAdd } from './rectangles.js';

// Give both routes one warm file, one queue and one shared Penpot identity.
// Each task must derive its name from the previous edit and verify it on disk.
const team = await isolatedTeam();
const adapter = new HeadlessAdapter(team.config);
const writer = new WriteTrial(), queue = new FileQueue();
const clients = [...'ABCDEFGH'.repeat(3)];
const rounds = 5;

async function burst(file: TestFile, round: number, plugin?: Plugin) {
  const { objects } = await file.read();
  const id = objects[root].shapes![0];
  const prefix = 'Box 0' + clients.join('').repeat(round);
  assert.equal(objects[id].name, prefix);
  const start = performance.now();
  const times = await Promise.all(clients.map((agent, index) => clientContext.run(agent, async () => {
    const expected = prefix + clients.slice(0, index + 1).join('');
    if (plugin) {
      await queue.enqueue(async () => {
        const name = await plugin.run(`
          const box=penpotUtils.findShapeById(${JSON.stringify(id)});
          box.name+=${JSON.stringify(currentClient())};return box.name;`);
        assert.equal(name, expected);
        assert.equal((await file.read()).objects[id].name, expected);
      });
    } else {
      await writer.run(file, before => ({
        changes: [modify(id, { name: before.objects[id].name + currentClient() })],
        verify: after => assert.equal(after.objects[id].name, expected),
      }));
    }
    return performance.now() - start;
  })));
  assert.deepEqual(times, times.toSorted((a, b) => a - b));
  return times;
}

try {
  const direct = await team.createFile();
  const p = new Plugin(adapter, await team.createFile());
  await writer.run(direct, addBoxes(1));
  await p.open();
  assert.equal(await p.run(pluginAdd(1)), 1);
  const browserless: number[][] = [], plugin: number[][] = [];
  for (let i = 0; i < rounds; i++) {
    const a = async () => browserless.push(await burst(direct, i));
    const b = async () => plugin.push(await burst(p.file, i, p));
    for (const run of i % 2 ? [a, b] : [b, a]) await run();
  }
  const stats = (runs: number[][]) => {
    const totals = runs.map(times => Math.round(times.at(-1)!));
    return { totals, medianMs: totals.toSorted((a, b) => a - b)[Math.floor(rounds / 2)] };
  };
  const summary = { browserless: stats(browserless), plugin: stats(plugin) };
  console.log('PASS 8 agents, 24 read-modify-writes per burst', summary);
  await writeReport('write-burst.json', { at: new Date().toISOString(), summary, browserless, plugin });
} finally {
  try { await adapter.close(true); } finally { await team.cleanup(); }
}
