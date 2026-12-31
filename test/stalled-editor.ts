// Adapted from @bymustfa's recycle, stuck-editor and unsettled-editor
// scenarios in PR #1. These tests only operate on disposable local files.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright';
import { BackendReader } from '../src/backend-reader.js';
import type { Config } from '../src/config.js';
import { Diagnostics } from '../src/diagnostics.js';
import { parseDocument } from '../src/document.js';
import { Gateway } from '../src/gateway.js';
import { HeadlessAdapter } from '../src/headless-adapter.js';
import { data } from './support.js';

// Stop the actual renderer without a busy loop or a change to Penpot.
async function pause(page: Page) {
  const session = await page.context().newCDPSession(page);
  await session.send('Debugger.enable');
  const paused = new Promise<void>(resolve => session.once('Debugger.paused', () => resolve()));
  const resumed = session.send('Runtime.evaluate', {expression:'debugger;'});
  await Promise.race([paused, resumed.then(() => assert.fail('renderer did not pause'))]);
  return async () => {
    await session.send('Debugger.resume');
    await resumed;
    // Rescue can retire the target as soon as Chromium answers again.
    await session.detach().catch(()=>{});
  };
}

export async function delayedStart(config: Config, url: string) {
  assert.equal(config.baseUrl, 'http://127.0.0.1:19001');
  const events: Record<string, unknown>[] = [];
  const diagnostics = new Diagnostics(record => events.push(record));
  const adapter = new HeadlessAdapter(config, diagnostics);
  const gateway = new Gateway(() => adapter, config.baseUrl, 600_000, diagnostics, 1, new BackendReader(config));
  const marker = JSON.stringify('__stall_' + randomUUID());
  const find = `penpotUtils.findShapes(s=>s.name===${marker})`;
  try {
    const {documentHandle:handle, pageId} = await gateway.open(url);
    assert(handle && pageId);
    const page = adapter['page']!;
    // Hold delivery once, before Penpot enters the script. Pausing the
    // renderer across the MCP heartbeat would simulate a lost task instead.
    const client = adapter['client']!;
    const send = client.callTool.bind(client);
    client.callTool = async (...args) => {
      client.callTool = send;
      await delay(30_000);
      return send(...args);
    };
    const result = await gateway.execute(handle,
      `storage.stallMarker=true;const r=penpot.createRectangle();r.name=${marker};return r.id;`);
    const id = data(result).result;
    assert.equal(result._meta?.editorStalled, true);
    const stall = events.find(e => e.event === 'editor_stalled');
    assert(stall && Number(stall.waitMs) >= 29_500 && Number(stall.scriptMs) < 29_500);
    const saved = data(await gateway.read(url, {view:'shapes',pageId,shapeIds:[id]}));
    assert.equal(saved.shapes[0].id, id);
    assert(!page.isClosed(), 'a saved read must not restart the editor');
    const next = await gateway.execute(handle,
      `return [penpot.currentPage.id, !!storage.stallMarker, ${find}.map(s=>s.id)];`);
    assert.deepEqual(data(next).result, [pageId,false,[id]]);
    assert.equal(next._meta?.pluginStorageReset, true);
    assert(page.isClosed());
    assert.deepEqual(events.map(e=>e.event).filter(e=>['browser_started','browser_closed','editor_recycled'].includes(String(e))),
      ['browser_started','browser_closed','editor_recycled','browser_started']);
    const recycled = events.find(e=>e.event==='editor_recycled');
    assert(recycled?.reason==='slow_start' && Number(recycled.ageMs)>=29_500);
    console.log('PASS delayed script delivery restarts Chromium after saving once, preserves the handle and resets storage',
      {waitMs:stall.waitMs, scriptMs:stall.scriptMs});
  } finally {
    await gateway.shutdown();
    const cleaner = new HeadlessAdapter(config);
    const target = parseDocument(url, config.baseUrl);
    try {
      data(await cleaner.open(target));
      data(await cleaner.execute(target, `for(const r of ${find})r.remove();return true;`));
    } finally { await cleaner.close(); }
  }
}

export async function frozenDispatch(config: Config, url: string) {
  assert.equal(config.baseUrl, 'http://127.0.0.1:19001');
  const adapter = new HeadlessAdapter({...config,timeoutMs:2000});
  const gateway = new Gateway(() => adapter, config.baseUrl, 600_000, undefined, 1, new BackendReader(config));
  try {
    const {documentHandle:handle} = await gateway.open(url);
    assert(handle);
    const resume = await pause(adapter['page']!);
    try {
      await assert.rejects(gateway.execute(handle,'return true;'),{code:'EXECUTION_UNKNOWN',outcomeUnknown:true});
      assert(adapter.hasResources);
    } finally { await resume(); }
    const review = data(await gateway.read(url));
    assert.equal(review.recovery.reason,'EXECUTION_UNKNOWN');
    assert(!adapter.hasResources);
    await assert.rejects(gateway.execute(handle,'return false;'),{code:'RECOVERY_REQUIRED'});
    await gateway.acknowledge(url, review.recovery.id, review.snapshotId);
    await assert.rejects(gateway.inspect(handle),{code:'UNKNOWN_DOCUMENT'});
    console.log('PASS frozen renderer keeps the file paused for review and invalidates the old handle');
  } finally { await gateway.shutdown(); }
}

// A thrown script skips the native wait. Disconnect only this fixture's
// explicit Plugin session when the follow-up save probe reaches its relay.
export async function disconnectedProbe(config: Config, url: string) {
  assert.equal(config.baseUrl,'http://127.0.0.1:19001');
  const adapter = new HeadlessAdapter({...config,routing:'explicit',timeoutMs:10_000});
  const gateway = new Gateway(()=>adapter,config.baseUrl,600_000,undefined,1,new BackendReader(config));
  try {
    const {documentHandle:handle} = await gateway.open(url);
    assert(handle);
    const page = adapter['page']!, socket = adapter['session']!.socket;
    // Keep the disconnect in effect until the review finishes.
    await page.context().routeWebSocket(u=>u.pathname === config.pluginWsPath, route=>route.close());
    const client = adapter['client']!, send = client.callTool.bind(client);
    let calls = 0;
    client.callTool = async (...args) => {
      if (++calls === 2) socket.once('message',()=>socket.terminate());
      return send(...args);
    };
    await assert.rejects(gateway.execute(handle,'throw Error("fixture failed before native wait")'),
      {code:'SAVE_UNCONFIRMED',outcomeUnknown:true});
    assert.equal(adapter['session'],undefined);
    const first = data(await gateway.read(url));
    assert.equal(first.unsavedEdits,true);
    const id = first.recovery.id;
    await assert.rejects(gateway.acknowledge(url,id,first.snapshotId),{code:'UNSAVED_EDITOR'});
    await assert.rejects(gateway.acknowledge(url,id,'0'.repeat(64),true),{code:'SNAPSHOT_CHANGED'});
    assert.equal(calls,2);
    assert(!page.isClosed());
    await gateway.acknowledge(url,id,first.snapshotId,true);
    assert(page.isClosed() && !adapter.hasResources);
    assert.equal((await gateway.pendingReviews()).count,0);
    await assert.rejects(gateway.inspect(handle),{code:'UNKNOWN_DOCUMENT'});
    console.log('PASS lost explicit save probe keeps the editor until local review of the same snapshot');
  } finally {
    await adapter.close(true);
    await gateway.shutdown();
  }
}

// On 2.18 deferred edits may remain buffered as layout keeps changing.
// Refuse all saves from this tab, including a forced flush, then verify that
// only a local decision against the same snapshot can discard those changes.
export async function unsettledEditor(config: Config, url: string) {
  assert.equal(config.baseUrl, 'http://127.0.0.1:19002');
  const adapters: HeadlessAdapter[] = [];
  const gateway = new Gateway(() => {
    const adapter = new HeadlessAdapter(config);
    adapters.push(adapter);
    return adapter;
  }, config.baseUrl, 600_000, undefined, 1, new BackendReader(config));
  const marker = '__layout_' + randomUUID();
  const create = (name:string) => `const r=penpot.createRectangle();r.name=${JSON.stringify(marker+name)};`;
  const find = `penpotUtils.findShapes(s=>s.name.startsWith(${JSON.stringify(marker)}))`;
  const saves = /\/api\/(?:main\/methods|rpc\/command)\/update-file(?:\?|$)/;
  try {
    const firstHandle = (await gateway.open(url)).documentHandle!;
    const original = adapters[0]['page']!;
    await original.evaluate(()=>{
      document.documentElement.dataset.prompts = '0';
      window.addEventListener('blur',event=>{
        if (!event.isTrusted) document.documentElement.dataset.prompts = String(Number(document.documentElement.dataset.prompts)+1);
      });
    });
    const accepted: string[] = [];
    original.on('response',response=>{
      if (saves.test(response.url()) && response.ok()) accepted.push(response.request().postData() ?? '');
    });
    const moving = data(await gateway.execute(firstHandle,create('moving')+`
      let i=0;const tick=()=>{r.x=++i;r.name=${JSON.stringify(marker+'step_')}+i;
        if(i<36)setTimeout(tick,200);};
      tick();return r.id;`)).result;
    assert.equal(await original.evaluate(()=>document.documentElement.dataset.prompts),'1');
    const step = new RegExp(marker+'step_([0-9]+)','g');
    const positions = accepted.map(body=>Math.max(...[...body.matchAll(step)].map(m=>Number(m[1]))));
    assert(positions.some(x=>x>1 && x<36) && positions.at(-1)===36, JSON.stringify(positions));
    await gateway.closeDocument(firstHandle);
    assert(original.isClosed());
    const {documentHandle:handle} = await gateway.open(url);
    assert(handle);
    assert.deepEqual(data(await gateway.execute(handle,`return ${find}.map(s=>[s.id,s.name,Math.round(s.x)]);`)).result,
      [[moving,marker+'step_36',36]]);
    data(await gateway.execute(handle,`for(const r of ${find})r.remove();return true;`));
    console.log('PASS one legacy blur saves intermediate layout and cold reopen confirms the last edit',positions);
    const saved = data(await gateway.execute(handle, create('saved')+'return r.id;')).result;
    const page = adapters.at(-1)!['page']!;
    let refused = 0;
    await page.context().route(saves, async route => {
      refused++;
      await route.abort().catch(()=>{});
    });
    data(await gateway.execute(handle, create('pending')+`
      const until=Date.now()+60000;let i=0;
      const tick=()=>{r.x=++i;r.name=${JSON.stringify(marker+'x_')}+Math.round(r.x);
        if(Date.now()<until)setTimeout(tick,200);};
      tick();return true;`, 'deferred'));
    const start = Date.now();
    const first = data(await gateway.read(url));
    const readMs = Date.now()-start;
    assert.equal(first.recovery?.reason,'SAVE_UNCONFIRMED');
    assert.equal(first.unsavedEdits,true);
    assert(first.warning && readMs < 26_000);
    const next = data(await gateway.read(url));
    assert.deepEqual(next.recovery,first.recovery);
    assert.equal(next.snapshotId,first.snapshotId);
    await assert.rejects(gateway.execute(handle,'throw Error("should not run")'),{code:'RECOVERY_REQUIRED'});
    // Earlier autosaves must not satisfy this check. Look for a new request
    // containing a position reached after multiple timer callbacks.
    const beforeBlur = refused;
    const position = new RegExp(marker+'x_([0-9]+)','g');
    await Promise.all([
      page.waitForRequest(request => saves.test(request.url()) &&
        [...(request.postData() ?? '').matchAll(position)].some(match=>Number(match[1]) > 1), {timeout:5000}),
      page.evaluate(()=>window.dispatchEvent(new Event('blur'))),
    ]);
    const recheck = Date.now();
    await assert.rejects(gateway.acknowledge(url,first.recovery.id,first.snapshotId),{code:'UNSAVED_EDITOR'});
    const recheckMs = Date.now()-recheck;
    assert(refused > beforeBlur && recheckMs < 7000 && !page.isClosed());
    await gateway.acknowledge(url,first.recovery.id,first.snapshotId,true);
    assert(page.isClosed());
    await assert.rejects(gateway.inspect(handle),{code:'UNKNOWN_DOCUMENT'});
    const reviewed = data(await gateway.read(url));
    assert.equal(reviewed.snapshotId,first.snapshotId);
    assert.equal(reviewed.recovery,undefined);
    assert.equal(reviewed.unsavedEdits,undefined);
    const fresh = (await gateway.open(url)).documentHandle!;
    assert.deepEqual(data(await gateway.execute(fresh,`return ${find}.map(s=>s.id);`)).result,[saved]);
    data(await gateway.execute(fresh,`for(const r of ${find})r.remove();return true;`));
    console.log('PASS continuous edits, refused flush, labelled reads and reviewed discard preserve only the saved shape',
      {readMs,recheckMs});
  } finally {
    // This entire stack and file are owned by the compatibility fixture.
    for (const adapter of adapters) await adapter.close(true);
    await gateway.shutdown();
  }
}
