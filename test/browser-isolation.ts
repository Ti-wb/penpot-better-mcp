// Compare two editor topologies without shipping an experimental shared lifecycle.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { Browser } from 'playwright';
import { HeadlessAdapter } from '../src/headless-adapter.js';
import { parseDocument } from '../src/document.js';
import { data, loadFixture, writeReport } from './support.js';

const { targets, config } = await loadFixture({ localOnly: true });
const { chromium } = await import('playwright');
const docs = targets.files.map(f => parseDocument(f.url, config.baseUrl));
const samples: Record<string, unknown>[] = [];
async function memory(browsers: Browser[]) {
  const ids = new Set<number>();
  for (const browser of browsers) {
    const session = await browser.newBrowserCDPSession();
    try {
      for (const p of (await session.send('SystemInfo.getProcessInfo')).processInfo) ids.add(p.id);
    } finally {
      await session.detach();
    }
  }
  let rss = 0,
    pss = 0;
  for (const pid of ids) {
    const info = await readFile('/proc/' + pid + '/smaps_rollup', 'utf8').catch(() => '');
    rss += Number(info.match(/^Rss:\s+(\d+)/m)?.[1] ?? 0);
    pss += Number(info.match(/^Pss:\s+(\d+)/m)?.[1] ?? 0);
  }
  return { rssMiB: Math.round(rss / 1024), pssMiB: pss ? Math.round(pss / 1024) : null };
}
async function sample(shared: boolean) {
  const adapters = docs.map(() => new HeadlessAdapter(config));
  let browser: Browser | undefined;
  const start = performance.now();
  try {
    if (shared) {
      browser = await chromium.launch({
        headless: true,
        args: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding'],
      });
      for (const adapter of adapters) {
        const context = await browser.newContext({
          storageState: config.storageState,
          locale: 'en-US',
          viewport: { width: 1440, height: 1000 },
        });
        await adapter['routeMcp'](context);
        adapter['browser'] = browser;
        adapter['context'] = context;
      }
    }
    await Promise.all(
      adapters.map(async (a, i) => {
        assert.equal(data(await a.open(docs[i])).result.fileId, docs[i].fileId);
        assert.equal(data(await a.execute(docs[i], 'return penpot.currentFile.id;')).result, docs[i].fileId);
      })
    );
    const openMs = Math.round(performance.now() - start);
    await delay(500);
    const browsers = [...new Set(adapters.map(a => a['browser']!))];
    const memoryUse = await memory(browsers);
    await browsers[0].close();
    const lost = adapters.filter(a => !a['browser']?.isConnected()).length;
    assert.equal(lost, shared ? 2 : 1);
    if (!shared)
      assert.equal(data(await adapters[1].execute(docs[1], 'return penpot.currentFile.id;')).result, docs[1].fileId);
    const result = { shared, openMs, ...memoryUse, lost };
    samples.push(result);
    console.log(result);
  } finally {
    await Promise.all(adapters.map(a => a.close(true)));
    await browser?.close();
  }
}
for (const shared of [false, true, true, false]) await sample(shared);
await writeReport('browser-isolation.json', { at: new Date().toISOString(), samples });
