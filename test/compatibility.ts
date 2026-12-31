import { saveRace } from './save-race.js';
import { unsettledEditor } from './stalled-editor.js';
// Run only against a newly created, isolated local stack with its own volumes.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { enableMcp, passwordLogin, saveSession } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { HeadlessAdapter } from '../src/headless-adapter.js';
import { BackendReader } from '../src/backend-reader.js';
import { Gateway } from '../src/gateway.js';
import { data } from './support.js';

const legacy = {
  frontend: '80f0baff19a275c5aee54956e9c44cce80cb7c0488bb8f27d92df7fe4f100a78',
  backend: '121472d0ab4a9bdf450884159bde28805027022a230d14c8f3907c316623aea8',
  exporter: '85f1d6eff14b49a131b4245dc3000aa738ac48ca103f1d3aa12228d7473544c0',
  mcp: '08292a1e3b6e0993a6eae8f6b6f5cdce6aa69023327511400b3dc8dd0f69c8fa',
};
const candidate = process.argv.includes('--candidate');
const subpath = process.argv.includes('--subpath');
const base = 'http://127.0.0.1:19002' + (subpath ? '/penpot' : '');
const oldSite = !candidate && !subpath;
const project = 'pbm-compat-' + randomUUID();
let yaml = (await readFile('test/compose.yaml', 'utf8')).replaceAll('19001', '19002');
if (subpath) yaml = yaml.replace('PENPOT_PUBLIC_URI: http://127.0.0.1:19002', 'PENPOT_PUBLIC_URI: ' + base + '/');
for (const [name, digest] of Object.entries(oldSite || candidate ? legacy : {})) {
  const pin = candidate ? process.env['RC_' + name.toUpperCase() + '_DIGEST'] : digest;
  assert(pin && /^[0-9a-f]{64}$/.test(pin), 'Supply verified RC image digests before a candidate runtime test.');
  yaml = yaml.replaceAll(new RegExp('penpotapp/' + name + ':[^\\s]+', 'g'), 'penpotapp/' + name + '@sha256:' + pin);
}
yaml = yaml.replace(
  '  penpot-mcp:\n',
  `  penpot-mcp:
    ports: ["127.0.0.1:14421:4401", "127.0.0.1:14422:4402"]
    environment:
      PENPOT_MCP_ALLOWED_HOSTS: "127.0.0.1,localhost,[::1]"
      PENPOT_MCP_SERVER_HOST: 0.0.0.0
      PENPOT_MCP_REPL_ENABLE: "false"
      PENPOT_MCP_LOG_LEVEL: error
`
);
if (oldSite) yaml = yaml.replace('disable-admin-console ', '');
const dir = await mkdtemp(resolve('.runtime/compat-'));
const layout = join(dir, 'compose.yaml');
const compose = (...args: string[]) =>
  execFileSync('docker', ['compose', '--env-file', '.env.example', '-p', project, '-f', layout, ...args], {
    stdio: 'inherit',
  });
await writeFile(layout, yaml);
process.env.PLAYWRIGHT_BROWSERS_PATH ||= resolve('.runtime/browsers');
const { request } = await import('playwright');
const api = await request.newContext({ extraHTTPHeaders: { Accept: 'application/json' } });
const rpc = async (name: string, params = {}) => {
  const r = await api.post(base + '/api/rpc/command/' + name, { data: params, maxRedirects: 0 });
  assert(r.ok(), name + ' failed • ' + r.status());
  return r.status() === 204 ? null : r.json();
};
const config = loadConfig({
  PENPOT_BASE_URL: base,
  PENPOT_STORAGE_STATE: join(dir, 'session.json'),
  PENPOT_UPSTREAM_HTTP: 'http://127.0.0.1:14421/mcp',
  PENPOT_UPSTREAM_WS: 'ws://127.0.0.1:14422',
  PENPOT_MCP_ROUTING: oldSite ? 'explicit' : 'paired',
});
const gateway = new Gateway(
  () => new HeadlessAdapter(config),
  config.baseUrl,
  600000,
  undefined,
  1,
  new BackendReader(config)
);
try {
  compose('up', '-d');
  let ready = false;
  for (let i = 0; i < 90 && !ready; i++) {
    await delay(2000);
    ready = await rpc('get-profile').then(
      () => true,
      () => false
    );
  }
  assert(ready, 'Temporary backend failed to start');
  const email = 'headless-compat@example.invalid',
    password = randomUUID();
  compose(
    'exec',
    '-T',
    'penpot-backend',
    './manage.py',
    'create-profile',
    '-e',
    email,
    '-p',
    password,
    '-n',
    'Compatibility Test',
    '--skip-tutorial',
    '--skip-walkthrough'
  );
  await passwordLogin(api, base, email, password);
  const user = await rpc('get-profile');
  assert.equal(user.email, email);
  await enableMcp(api, base);
  await rpc('update-profile-props', {
    props: {
      mcpEnabled: true,
      onboardingViewed: true,
      onboardingQuestionsAnswered: true,
      releaseNotesViewed: candidate ? '2.20.1' : oldSite ? '2.18.6' : '2.20.0',
    },
  });
  const teamId = user.defaultTeamId;
  const folder = await rpc('create-project', { teamId, name: project });
  const file = await rpc('create-file', { projectId: folder.id, name: project });
  await saveSession(api, config.storageState);
  const url = base + '/#/workspace?team-id=' + teamId + '&file-id=' + file.id;
  if (oldSite) {
    await saveRace(config,url);
    await unsettledEditor(config,url);
  }
  const before = data(await gateway.read(url));
  assert.equal(before.file.name, project);
  const opened = await gateway.open(url);
  const state = data(opened.result).result;
  assert.equal(state.fileId, file.id);
  console.log('Editor', state.version, 'native save', state.capabilities.waitForSave);
  const handle = opened.documentHandle!;
  const shape = data(
    await gateway.execute(handle, 'const s=penpot.createRectangle();s.name="compat";return s.id;', 'deferred', {
      expectedSnapshotId: before.snapshotId,
    })
  ).result;
  data(await gateway.flush(handle));
  assert.equal(data(await gateway.read(url, { view: 'shapes', shapeIds: [shape] })).shapes[0].name, 'compat');
  await gateway.closeDocument(handle);
  const reopened = (await gateway.open(url)).documentHandle!;
  assert.equal(
    data(await gateway.execute(reopened, 'return penpotUtils.findShapeById(' + JSON.stringify(shape) + ').name;'))
      .result,
    'compat'
  );
  const exported = await gateway.export(reopened, { shapeId: shape, format: 'png' });
  assert.equal(exported.content[0].type, 'image');
  const boards = data(await gateway.execute(reopened,
    'return [0,1,2,3].map(i=>{const b=penpot.createBoard();b.resize(64+i,36);b.x=i*100;return b.id;});')).result;
  const preview = await gateway.preview!({documentHandle:reopened, boardIds:boards});
  assert(!preview.isError && preview.content.length === boards.length+1);
  for (const [i, shapeId] of boards.entries()) {
    const single = await gateway.export(reopened, {shapeId,format:'png'});
    assert.deepEqual(preview.content[i+1],single.content.find(item => item.type==='image'));
  }
  console.log('PASS four ordered preview PNGs identical to the official exports');
  const small = {documentHandle:reopened, boardIds:boards.slice(0,2), scale:0.5, reuse:'snapshot'} as const;
  const scaled = await gateway.preview!(small);
  assert.equal(data(scaled).source,'live');
  assert.deepEqual(data(scaled).boards[0],{id:boards[0],width:32,height:18,image:1});
  const replay = await gateway.preview!(small);
  assert.equal(data(replay).source,'snapshot');
  assert.deepEqual(replay.content.slice(1),scaled.content.slice(1));
  console.log('PASS native half-size PNG and saved snapshot replay');
  for (const scale of [1,0.5,0.25] as const) {
    const single = {documentHandle:reopened, boardIds:[boards[0]], scale, reuse:'snapshot' as const};
    const live = await gateway.preview!(single);
    assert.equal(data(live).source,'live');
    assert.equal(live.content.length,2);
    const cached = await gateway.preview!(single);
    assert.equal(data(cached).source,'snapshot');
    assert.deepEqual(cached.content[1],live.content[1]);
    const bytes = data(await gateway.execute(reopened,
      `return Array.from(await penpotUtils.findShapeById(${JSON.stringify(boards[0])}).export({type:'png',scale:${scale}}));`)).result;
    assert.deepEqual(live.content[1],{type:'image',mimeType:'image/png',data:Buffer.from(bytes).toString('base64')});
  }
  console.log('PASS one-board previews and replay match native PNGs at all three scales');
  const renamed = await gateway.apply!({ url, mode: 'browser', operations: [{ type: 'rename', id: shape, name: 'Renamed' }] });
  assert.equal(renamed.route, 'browser');
  assert.equal(data(await gateway.read(url, { view: 'shapes', shapeIds: [shape] })).shapes[0].name, 'Renamed');
  console.log('PASS read, open, edit, flush, cold reopen, export and plugin batch lookup on isolated stack');
  if (subpath) {
    const bytes = Buffer.from(exported.content[0].data, 'base64');
    const filled = data(await gateway.execute(reopened, `
      const image=await penpot.uploadMediaData('subpath',new Uint8Array([${bytes.join(',')}]),'image/png');
      const layer=penpot.createRectangle();
      layer.fills=[{fillImage:image,fillOpacity:1}];return layer.id;
    `)).result;
    await gateway.closeDocument(reopened);
    const result = await gateway.exportSavedFill(url, filled);
    assert.equal(result.content[0].type, 'image');
    assert.equal(result.content[0].data, exported.content[0].data);
    console.log('PASS saved PNG uses the configured site subpath');
  }
} finally {
  try {
    await gateway.shutdown();
    await api.dispose();
  } finally {
    compose('down', '--volumes');
    await rm(dir, { recursive: true, force: true });
  }
}
