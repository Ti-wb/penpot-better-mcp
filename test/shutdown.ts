import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { HeadlessAdapter } from '../src/headless-adapter.js';
import { loadFixture, data, writeReport } from './support.js';
import { parseDocument } from '../src/document.js';

const { targets, config } = await loadFixture({ localOnly: true });
const portServer=createServer().listen(0,'127.0.0.1');await once(portServer,'listening');
const port=(portServer.address() as AddressInfo).port;await new Promise<void>(r=>portServer.close(()=>r()));
const token=randomBytes(32).toString('hex'),tokenFile=resolve(`.runtime/shutdown-token-${randomUUID()}`);
await writeFile(tokenFile,token,{mode:0o600});
const recovery=await mkdtemp(resolve('.runtime/shutdown-'));
const child=spawn(process.execPath,['--import',resolve('test/fixtures/retain-on-close.mjs'),'dist/main.js','--http'],{
  env:{...process.env,PENPOT_BASE_URL:targets.base,PENPOT_STORAGE_STATE:config.storageState,PENPOT_DIAGNOSTICS:'true',GATEWAY_TOKEN_FILE:tokenFile,GATEWAY_RECOVERY_DIR:recovery,HOST:'127.0.0.1',PORT:String(port)},
  stdio:['ignore','ignore','pipe'],
});
const exited=once(child,'exit');let output='';child.stderr.on('data',chunk=>{output+=chunk;});
const marker='__shutdown_'+randomUUID(),checks:string[]=[];
const report:Record<string,unknown>={at:new Date().toISOString(),site:targets.base,status:'failed',marker,checks};
const client=new Client({name:'shutdown-acceptance',version:'1'});
const cleanup=new HeadlessAdapter(config),target=parseDocument(targets.files[0].url,targets.base);
async function call(name:string,args:Record<string,unknown>){return CallToolResultSchema.parse(await client.callTool({name,arguments:args},CallToolResultSchema,{timeout:180_000}));}
async function until(predicate:()=>boolean,timeout=30_000){const end=Date.now()+timeout;while(!predicate()){assert(Date.now()<end,'shutdown acceptance timed out');assert(child.exitCode===null,'child exited before recovery: '+output.slice(-1000));await delay(25);}}
const check=(s:string)=>{checks.push(s);console.log('PASS',s);};
try {
  await until(()=>output.includes('HTTP listener ready'));
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`),{requestInit:{headers:{Authorization:`Bearer ${token}`}}}));
  const opened=data(await call('open_document',{url:targets.files[0].url}));
  console.log('Ready: child gateway opened the dedicated fixture');
  const write=call('execute_code',{documentHandle:opened.documentHandle,code:`const s=penpot.createRectangle();s.name=${JSON.stringify(marker)};storage.shutdownMarker=${JSON.stringify(marker)};await new Promise(r=>setTimeout(r,12000));return s.id;`});
  await delay(1000);const signaled=Date.now();child.kill('SIGTERM');
  await delay(100);child.kill('SIGTERM');
  const shape=data(await write).result;
  assert(Date.now()-signaled>=10_000);check('SIGTERM drains an accepted long write and delivers its HTTP response');
  await until(()=>output.includes('"event":"shutdown_failed"'));
  assert.equal(child.exitCode,null);
  const refused=await call('execute_code',{documentHandle:opened.documentHandle,code:'return storage.shutdownMarker;'});
  assert(refused.isError && refused.content[0].type==='text' && JSON.parse(refused.content[0].text).code==='RECOVERY_REQUIRED');
  assert.equal(data(await call('read_document',{url:targets.files[0].url})).recovery.reason,'SAVE_UNCONFIRMED');
  check('failed close blocks further scripts, retains the browser and keeps saved reads available');
  await client.close();
  let deadline:NodeJS.Timeout;
  let exit;
  try {exit=await Promise.race([exited,new Promise<never>((_,reject)=>{deadline=setTimeout(()=>reject(new Error('automatic shutdown retry timed out')),30_000);})]);}
  finally {clearTimeout(deadline!);}
  assert.deepEqual(exit,[0,null]);report.shutdownMs=Date.now()-signaled;
  check('automatic retry confirms saving, closes resources and exits normally');
  data(await cleanup.open(target));
  assert.equal(data(await cleanup.execute(target,`return penpotUtils.findShapeById(${JSON.stringify(shape)})?.name;`,'deferred')).result,marker);
  check('the completed write survives process exit and a cold browser reopen');
  report.status='passed';
} catch(error){report.failure=String(error);throw error;} finally {
  await client.close().catch(()=>{});
  if(child.exitCode===null){child.kill('SIGKILL');await exited;}
  try {
    data(await cleanup.open(target));
    data(await cleanup.execute(target,`for(const s of penpotUtils.findShapes(s=>s.name===${JSON.stringify(marker)},penpot.currentPage.root))s.remove();return true;`));
    await cleanup.close();data(await cleanup.open(target));
    assert.equal(data(await cleanup.execute(target,`return penpotUtils.findShapes(s=>s.name===${JSON.stringify(marker)}).length;`,'deferred')).result,0);
    check('owned shutdown test shape removed and cleanup verified after cold reopen');
  } catch(error){report.status='failed';throw error;}
  finally {await cleanup.close();await rm(tokenFile,{force:true});await rm(recovery,{recursive:true,force:true});await writeReport('shutdown.json',report);await writeFile('test-results/shutdown.log',output);}
}
