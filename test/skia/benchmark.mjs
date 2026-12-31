// Disposable local research only. Launch working copies of the official editor,
// never accept a file, URL, user code or credentials as command line inputs.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { BackendReader } from '../../src/backend-reader.ts';
import { Gateway } from '../../src/gateway.ts';
import { HeadlessAdapter } from '../../src/headless-adapter.ts';
import { createHttpApp } from '../../src/http.ts';
import { data, writeReport } from '../support.ts';
import { isolatedTeam } from '../write/fixture.ts';
import { beginClip } from './clip.mjs';
import { populate, effects } from './boards.mjs';

const now = () => Math.round(performance.now());
function digest(block) {
  assert.equal(block.type, 'image');
  assert.equal(block.mimeType, 'image/png');
  const b = Buffer.from(block.data, 'base64');
  assert.equal(b.readUInt32BE(16), 390);
  assert.equal(b.readUInt32BE(20), 844);
  return createHash('sha256').update(b).digest('hex');
}

// Linux checkpoints, not peak memory. Count Node and Chromium only.
async function memory(editors) {
  if (process.platform !== 'linux') return;
  const pids = new Set([process.pid]);
  for (const editor of editors) {
    const session = await editor.browser.newBrowserCDPSession();
    try {
      const { processInfo } = await session.send('SystemInfo.getProcessInfo');
      for (const p of processInfo) pids.add(p.id);
    } finally {
      await session.detach();
    }
  }
  let rss = 0,
    pss = 0;
  for (const pid of pids) {
    const stat = await readFile('/proc/' + pid + '/smaps_rollup', 'utf8');
    rss += Number(/^Rss:\s+(\d+)/m.exec(stat)[1]);
    pss += Number(/^Pss:\s+(\d+)/m.exec(stat)[1]);
  }
  return { editors: editors.length, rssMiB: Math.round(rss / 1024), pssMiB: Math.round(pss / 1024) };
}

async function previewExperiment(team) {
  const { config } = team;
  assert.equal(config.routing, 'paired', 'Set PENPOT_MCP_ROUTING=paired on the disposable fixture');
  const file = await team.createFile();
  const ids = await populate(file, config);
  const report = {
    objects: 969,
    cpus: availableParallelism(),
    concurrency: config.previewConcurrency,
    openMs: [],
    memory: [],
    samples: [],
  };
  const reader = new BackendReader(config);
  const primary = new HeadlessAdapter(config);
  const editors = [primary];
  const gateway = new Gateway(() => primary, config.baseUrl, 600_000, undefined, 1, reader);
  const token = randomUUID();
  const http = createHttpApp(gateway, token).listen(0, '127.0.0.1');
  const client = new Client({ name: 'skia-lab', version: '1' });
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    assert(!r.isError, name + ' failed');
    return r;
  };

  // Only the test harness uses private adapter methods. Capture the revision
  // from the gateway's normal preflight. No additional snapshot or PNG cache.
  const snapshot = reader.changes.snapshot;
  let revision;
  reader.changes.snapshot = async (target) => {
    const result = await snapshot(target);
    revision = result.revn;
    return result;
  };
  let paused = false,
    guard = true,
    mode = '1native',
    replicaRejected = false;
  const pending = [];
  function resume() {
    paused = false;
    for (const send of pending.splice(0)) send();
  }
  const stats = [];
  const original = primary.preview.bind(primary);
  async function openReplica(simulateDelay) {
    const worker = new HeadlessAdapter(config);
    editors.push(worker);
    const started = now();
    if (simulateDelay) {
      await worker.launch();
      // Delay incoming collaboration events on this disposable replica only.
      // The Plugin still answers. Do not read or log any event payloads.
      await worker.context.routeWebSocket(
        (u) => u.host === new URL(config.baseUrl).host && u.pathname !== config.pluginWsPath,
        (socket) => {
          const server = socket.connectToServer();
          server.onMessage((message) => {
            if (paused) pending.push(() => socket.send(message));
            else socket.send(message);
          });
        }
      );
    }
    const target = { ...primary.editor.target };
    const description = data(await worker.open(target)).result;
    assert.equal(description.version, '2.20.0');
    assert.equal(description.pageId, target.pageId);
    report.openMs.push(now() - started);
    const checked = worker.checkedCall.bind(worker);
    worker.checkedCall = async (target, code, scope, options) => {
      if (!guard || !options?.previewSignal) return checked(target, code, scope, options);
      assert(Number.isSafeInteger(revision));
      const stale = 'penpot.currentFile?.revn!==' + revision;
      const script = `if(${stale})return {lag:true};
        const blocks=await(async()=>{${code}})();
        return ${stale}?{lag:true}:blocks;`;
      const result = await checked(target, script, scope, options);
      if (data(result).result?.lag) {
        replicaRejected = true;
        throw new Error('Preview replica has not applied the saved revision');
      }
      return result;
    };
  }

  // Preserve the real gateway queue, permission checks, save waits, Plugin
  // dispatch and final PNG validation. Every board renders in every sample.
  primary.preview = async (target, keys, signal, options) => {
    assert.equal(options.scale, 1);
    assert.deepEqual(keys, ids);
    if (mode === '1native') return original(target, keys, signal, options);
    const count = Number(mode[0]);
    const jobs = editors.slice(0, count).map(async (worker, i) => {
      const group = keys.slice(Math.floor((i * keys.length) / count), Math.floor(((i + 1) * keys.length) / count));
      const cleanup = mode.endsWith('clip') ? await worker.editor.page.evaluateHandle(beginClip) : null;
      try {
        const r =
          i === 0
            ? await original(target, group, signal, options)
            : await worker.preview(target, group, signal, options);
        const payload = data(r).result;
        assert.equal(payload.length, group.length);
        return payload;
      } finally {
        if (cleanup) {
          try {
            stats[i] = await cleanup.evaluate((stop) => stop());
          } finally {
            await cleanup.dispose();
          }
        }
      }
    });
    const results = await Promise.allSettled(jobs);
    const failed = results.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
    return { content: [{ type: 'text', text: JSON.stringify({ result: results.flatMap((r) => r.value) }) }] };
  };

  try {
    await once(http, 'listening');
    await client.connect(
      new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + http.address().port + '/mcp'), {
        requestInit: { headers: { Authorization: 'Bearer ' + token } },
      })
    );
    const started = now();
    const { documentHandle } = data(await call('open_document', { url: file.target.url }));
    report.openMs.push(now() - started);
    report.chromium = primary.browser.version();
    report.renderer = await primary.editor.page.evaluate(() => {
      const gl = document.querySelector('canvas#render[data-testid=canvas-wasm-shapes]')?.getContext('webgl2');
      const info = gl?.getExtension('WEBGL_debug_renderer_info');
      return info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : 'unknown';
    });
    const preview = () => call('preview_boards', { documentHandle, boardIds: ids });
    const edit = async (code) => data(await call('execute_code', { documentHandle, code })).result;
    const reference = async (shapeId) =>
      digest(
        (await call('export_shape', { documentHandle, shapeId, format: 'png' })).content.find((c) => c.type === 'image')
      );
    async function references() {
      const hashes = [];
      for (const id of ids) hashes.push(await reference(id));
      return hashes;
    }
    let golden = await references();
    async function measure(stage, setting, changed = []) {
      mode = setting;
      stats.length = 0;
      const t = now();
      const batch = await preview();
      const finished = now();
      const ms = finished - t;
      const meta = data(batch);
      assert.equal(meta.source, undefined);
      assert.equal(batch.content.length, ids.length + 1);
      // Fetch the new references only after timing the very first post-save call.
      for (const index of changed) {
        const next = await reference(ids[index]);
        assert.notEqual(next, golden[index]);
        golden[index] = next;
      }
      for (const [i, id] of ids.entries()) {
        assert.deepEqual(meta.boards[i], { id, width: 390, height: 844, image: i + 1 });
        assert.equal(digest(batch.content[i + 1]), golden[i], stage + ' / ' + setting + ' / board ' + i);
      }
      const clipped = stats.reduce((n, x) => n + x.limited, 0);
      const readbacks = stats.reduce((n, x) => n + x.read, 0);
      report.samples.push({ stage, mode, ms, clipped, readbacks, matched: ids.length });
      console.log(stage, mode, ms, 'ms', clipped, 'scissored copies');
      return finished;
    }
    await measure('initial', '1native');
    report.memory.push(await memory(editors));
    if (process.argv.includes('--single')) {
      const { inspectSingleEditor } = await import('./single.mjs');
      await inspectSingleEditor(primary.editor.page, ids, edit, measure, report, (png, index) => {
        assert.equal(digest({ type: 'image', mimeType: 'image/png', data: png }), golden[index]);
      });
      report.memory.push(await memory(editors));
      await writeReport('preview-single.json', report);
      console.log('PASS single editor, synchronous export timing and pixel readback controls');
      return;
    }
    await openReplica(false);
    await measure('initial', '2clip');
    report.memory.push(await memory(editors));
    await openReplica(true);
    await measure('initial', '3clip');
    report.memory.push(await memory(editors));

    // Rotate order so each configuration runs in each position.
    const settings = ['1native', '3native', '1clip', '2clip', '3clip'];
    for (let i = 0; i < settings.length; i++)
      for (const setting of [...settings.slice(i), ...settings.slice(0, i)]) await measure('warm', setting);
    const fast = report.samples.filter((s) => s.stage === 'warm' && s.mode === '3clip');
    assert(
      fast.every((s) => s.readbacks === 40 && s.clipped > 0),
      'Different renderer. Inspect the GL trace before drawing conclusions.'
    );

    const changed = [0, 15, 39];
    const colors = ['#113377', '#fef313', '#21ca11', '#ae1188'];
    const recolor = (indices, color) =>
      edit(`for(const id of ${JSON.stringify(indices.map((i) => ids[i]))})
      penpot.currentPage.getShapeById(id).fills=[{fillColor:${JSON.stringify(color)},fillOpacity:1}];
      return true;`);
    for (const color of colors) {
      await recolor(changed, color);
      await measure('afterEdit', '3clip', changed);
    }

    // Negative control. No unverified output leaves the loopback test client.
    paused = true;
    try {
      await recolor([39], '#980096');
      const fresh = await reference(ids[39]);
      assert.notEqual(fresh, golden[39]);
      guard = false;
      const stale = digest((await preview()).content[40]);
      assert(pending.length > 0, 'The collaboration delay fixture did not engage');
      assert.equal(stale, golden[39], 'Expected the delayed editor to return its old PNG');
      guard = true;
      replicaRejected = false;
      const startedAttempt = now();
      const blocked = await client.callTool({ name: 'preview_boards', arguments: { documentHandle, boardIds: ids } });
      assert(replicaRejected && blocked.isError && !blocked.content.some((b) => b.type === 'image'));
      report.lag = { staleWithoutGuard: true, withheldWithGuard: true };
      golden[39] = fresh;
      // Retry on the primary while the replica is still behind. Include both
      // HTTP calls in the latency, excluding the reference digest comparison.
      const finished = await measure('lagFallback', '1native');
      report.lag.rejectAndFreshMs = finished - startedAttempt;
    } finally {
      guard = true;
      resume();
    }
    await delay(1200);
    await measure('recovered', '3clip');
    const cases = await edit(effects(ids));
    assert.equal(cases.filter((v) => v === 'OK').length, 40);
    await delay(800);
    const next = await references();
    assert(next.every((v, i) => v !== golden[i]));
    golden = next;
    for (const setting of ['1native', '3clip', '3native', '1clip', '3clip', '3clip']) await measure('effects', setting);
    report.memory.push(await memory(editors));
    await writeReport('preview-skia.json', report);
    console.log('PASS exact 1x PNGs, immediate edits and replica lag checks');
  } finally {
    resume();
    await Promise.allSettled(editors.slice(1).map((w) => w.close(true)));
    await client.close();
    http.close();
    await gateway.shutdown();
  }
}
const team = await isolatedTeam();
try {
  await previewExperiment(team);
} finally {
  await team.cleanup();
}
