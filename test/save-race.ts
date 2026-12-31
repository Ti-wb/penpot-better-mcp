import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { BackendReader } from '../src/backend-reader.js';
import type { Config } from '../src/config.js';
import { HeadlessAdapter } from '../src/headless-adapter.js';
import { parseDocument } from '../src/document.js';
import { data } from './support.js';

const saveRoute = /\/api\/(?:main\/methods|rpc\/command)\/update-file(?:\?|$)/;
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return {promise,resolve};
}

// Based on @bymustfa's in-flight save regression in PR #1. Run only on
// disposable files. Change the document while an earlier save is still on the
// wire, then tear down Chromium immediately after a positive flush.
export async function saveRace(config:Config, url:string) {
  assert.equal(new URL(url).hostname,'127.0.0.1');
  const target = parseDocument(url,config.baseUrl);
  const adapter = new HeadlessAdapter(config), reader = new BackendReader(config);
  const names = ['first','second'].map(label => '__race_'+label+'_'+randomUUID());
  const create = (n:number) => `{const r=penpot.createRectangle();r.name=${JSON.stringify(names[n])};}`;
  const requested = gate(), release = gate();
  try {
    const opened = data(await adapter.open(target)).result;
    const page = adapter['page']!;
    await page.context().route(saveRoute, async route => {
      requested.resolve();
      await release.promise;
      await route.continue().catch(()=>{});
    }, {times:1});
    if (opened.capabilities.waitForSave) {
      // A modern plugin awaits saving even for deferred calls. Keep the
      // script alive long enough to make the second edit in the same call.
      const edit = adapter.execute(target, create(0)+'await new Promise(r=>setTimeout(r,4500));'+create(1)+'return true;');
      try {
        await Promise.race([requested.promise,edit.then(()=>assert.fail('no save observed'))]);
        await delay(1800);
      } finally { release.resolve(); }
      data(await edit);
    } else {
      data(await adapter.execute(target,create(0)+'return true;','deferred'));
      await Promise.race([requested.promise,delay(10000,undefined,{ref:false}).then(()=>assert.fail('first save missing'))]);
      data(await adapter.execute(target,create(1)+'return true;','deferred'));
      await delay(400);
      release.resolve();
    }
    assert.equal(data(await adapter.flush(target)).saved,true);
    await adapter.close(true);
    const saved = data(await reader.read(target,{view:'shapes',fields:['name'],limit:1000}));
    for (const name of names) assert.equal(saved.shapes.filter((s:{name:string})=>s.name===name).length,1);
    console.log('PASS both edits persisted exactly once after an in-flight save and immediate teardown');
  } finally {
    release.resolve();
    await adapter.close(true);
    const cleaner = new HeadlessAdapter(config);
    try {
      data(await cleaner.open(target));
      data(await cleaner.execute(target,`const names=${JSON.stringify(names)};for(const r of penpotUtils.findShapes(s=>names.includes(s.name)))r.remove();return true;`));
    } finally { await cleaner.close(); }
  }
}
