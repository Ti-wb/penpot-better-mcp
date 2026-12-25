// Matched saved-state writes. Each pair gets separate files with identical geometry.
// Keep the full samples, including slow calls. Never resubmit a failed sample.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { HeadlessAdapter } from '../../src/headless-adapter.js';
import { writeReport } from '../support.js';
import { isolatedTeam, Plugin, type TestFile } from './fixture.js';
import { WriteTrial } from './queue.js';
import { addBoxes, checkBoxes, paintBoxes, pluginAdd, pluginPaint } from './rectangles.js';

type Mode = 'browserless' | 'plugin';
type Work = 'create' | 'paint' | 'sparse';
interface Sample {
  mode: Mode;
  work: Work;
  size: number;
  round: number;
  openMs: number;
  prepareMs: number;
  commitMs: number;
  verifyMs: number;
  totalMs: number;
}

const team = await isolatedTeam();
const cold = 3, warm = 20;
const samples: Sample[] = [];
const memory: { mode: Mode; size: number; nodeRssMiB: number; browserPssMiB: number | null }[] = [];
const summary: Record<string, unknown>[] = [];
const report = {
  at: new Date().toISOString(), penpot: '2.20.0', node: process.version, cpu: cpus()[0]?.model,
  cold, warm, samples, memory, summary, complete: false, cleaned: false,
};
const save = () => writeReport('write-benchmark.json', report);
const rounded = (n: number) => Math.round(n * 100) / 100;

async function measureMemory(mode: Mode, size: number, adapter?: HeadlessAdapter) {
  let browserPssMiB: number | null = 0;
  if (adapter) {
    const session = await adapter['browser']!.newBrowserCDPSession();
    try {
      const info = await session.send('SystemInfo.getProcessInfo');
      for (const { id } of info.processInfo) {
        const status = await readFile('/proc/' + id + '/smaps_rollup', 'utf8').catch(() => '');
        const pss = status.match(/^Pss:\s+(\d+)/m);
        if (!pss) { browserPssMiB = null; break; }
        browserPssMiB += Number(pss[1]) / 1024;
      }
    } finally { await session.detach(); }
  }
  memory.push({ mode, size, nodeRssMiB: Math.round(process.memoryUsage().rss / 1048576),
    browserPssMiB: browserPssMiB === null ? null : Math.round(browserPssMiB) });
}

async function measure(file: TestFile, size: number, work: Work, round: number, plugin?: Plugin) {
  const creating = work === 'create', count = work === 'sparse' ? 1 : size;
  const mode = plugin ? 'plugin' : 'browserless';
  const start = performance.now();
  let openMs = 0, prepareMs, commitMs, verifyMs;
  if (plugin) {
    if (creating) {
      await plugin.open();
      openMs = performance.now() - start;
    }
    const code = creating ? pluginAdd(size) : pluginPaint(size, round, count);
    const dispatch = performance.now();
    prepareMs = dispatch - start - openMs;
    assert.equal(await plugin.run(code), count);
    const saved = performance.now();
    commitMs = saved - dispatch;
    checkBoxes(await file.read(), size, creating ? 0 : round, count);
    verifyMs = performance.now() - saved;
  } else {
    const plan = creating ? addBoxes(size) : paintBoxes(size, round, count);
    ({ prepareMs, commitMs, verifyMs } = await writer.run(file, plan));
  }
  const totalMs = performance.now() - start;
  samples.push({ mode, size, work, round, openMs, prepareMs, commitMs, verifyMs, totalMs });
  if (creating || round % 5 === 0) console.log(mode, size, work, round, rounded(totalMs), 'ms');
}

function summarize(size: number, work: Work) {
  const stats = (mode: Mode) => {
    const rows = samples.filter(s => s.work === work && s.size === size && s.mode === mode);
    assert.equal(rows.length, work === 'create' ? cold : warm);
    const p = (key: 'totalMs' | 'commitMs' | 'openMs' | 'verifyMs' | 'prepareMs', q = .5) =>
      rounded(rows.map(s => s[key]).sort((a, b) => a - b)[Math.ceil(rows.length * q) - 1]);
    return { n: rows.length, p50: p('totalMs'), p95: p('totalMs', .95), max: p('totalMs', 1),
      open: p('openMs'), prepare: p('prepareMs'), commit: p('commitMs'), verify: p('verifyMs') };
  };
  const browserless = stats('browserless'), plugin = stats('plugin');
  const result = { size, work, browserless, plugin, speedup: rounded(plugin.p50 / browserless.p50) };
  summary.push(result);
  console.log(result);
}

const writer = new WriteTrial();
try {
  for (const size of [1, 100, 1000]) {
    for (let trial = 1; trial <= cold; trial++) {
      const direct = await team.createFile(), editor = await team.createFile();
      const adapter = new HeadlessAdapter(team.config);
      const plugin = new Plugin(adapter, editor);
      try {
        assert(!adapter.hasResources);
        await measure(direct, size, 'create', trial);
        assert(!adapter.hasResources);
        if (trial === cold) await measureMemory('browserless', size);
        await measure(editor, size, 'create', trial, plugin);
        if (trial !== cold) continue;
        await measureMemory('plugin', size, adapter);
        summarize(size, 'create');
        await save();
        // Update one box in a large file before updating them all. Alternate order.
        const tasks: Work[] = size === 1000 ? ['sparse', 'paint'] : ['paint'];
        for (const work of tasks) {
          for (let round = 1; round <= warm; round++) {
            const a = () => measure(direct, size, work, round);
            const b = () => measure(editor, size, work, round, plugin);
            for (const run of round % 2 ? [a, b] : [b, a]) await run();
          }
          summarize(size, work);
          await save();
        }
      } finally {
        await adapter.close(true);
      }
    }
  }
  report.complete = true;
} finally {
  try {
    await team.cleanup();
    report.cleaned = true;
  } finally {
    await save();
  }
}
