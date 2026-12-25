/** Linux-only installer acceptance. Points exclusively at the disposable local Penpot stack. */
import { RecoveryJournal } from '../src/recovery.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type AddressInfo } from 'node:net';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { fixtureAccount } from './support.js';
import { parseDocument } from '../src/document.js';

const fixture = JSON.parse(readFileSync('.state/fixture-220-targets.json', 'utf8'));
assert.equal(fixture.base, 'http://127.0.0.1:19001');
const firstLink = parseDocument(fixture.files[0].url, fixture.base);
assert.equal(firstLink.fileId, fixture.files[0].id);
const dir = mkdtempSync(join(tmpdir(), 'pbm-test-'));
const project = 'pbm-setup-' + randomUUID();
const local = (file: string) => join(dir, file);
const probe = createServer().listen(0, '127.0.0.1');
await once(probe, 'listening');
const port = (probe.address() as AddressInfo).port;
probe.close();
const client = new Client({ name: 'installer-acceptance', version: '1' });
const env = {
  ...getDefaultEnvironment(),
  COMPOSE_PROJECT_NAME: project,
  CODEX_HOME: local('codex'),
  PENPOT_SETUP_LANG: 'en',
};
const setup = (...args: string[]) =>
  execFileSync('./setup', args, {
    cwd: dir,
    encoding: 'utf8',
    timeout: 120_000,
    env,
  });

// Exercise the actual password prompt in a pseudo-terminal. Do not record its
// transcript in CI logs. The wizard writes the profile and chooses the site.
async function firstRun() {
  const terminal = spawn('script', ['-qefc', './setup', '/dev/null'], {
    cwd: dir,
    env: { ...env, GATEWAY_PORT: String(port), PENPOT_SETUP_LANG: 'zh-TW' },
    timeout: 120_000,
  });
  const prompts = [
    ['貼上 Penpot 設計連結', firstLink.url],
    ['確認要登入 ' + fixture.base, 'y'],
    ['Penpot 電子郵件', fixtureAccount.email],
    ['密碼（輸入時不顯示）', fixtureAccount.password],
    ['將這個連線加入 Codex 嗎', 'n'],
  ];
  let text = '',
    step = 0;
  terminal.stdout.setEncoding('utf8').on('data', chunk => {
    text += chunk;
    if (step < prompts.length && text.includes(prompts[step][0])) terminal.stdin.write(prompts[step++][1] + '\n');
  });
  terminal.stderr.resume();
  const [code] = await once(terminal, 'close');
  assert.equal(code, 0, 'Interactive setup failed after prompt ' + step);
  assert(step >= 4 && text.includes(fixture.files[0].name) && text.includes('請把連結貼給 AI 工具'));
  assert(!text.includes(fixtureAccount.password), 'Password was echoed');
  const profile = readFileSync(local('.env'), 'utf8');
  assert(profile.includes('PENPOT_BASE_URL=' + fixture.base + '\n') && profile.includes('GATEWAY_PORT=' + port + '\n'));
  for (const file of ['.env', '.state/session.json', '.state/clients.json'])
    assert.equal(statSync(local(file)).mode & 0o777, 0o600);
  console.log('PASS fresh zh-TW installation, hidden login, real first read, private profile');
}
try {
  const compose = JSON.parse(
    execFileSync(
      'docker',
      [
        'compose',
        '--env-file',
        '.env.example',
        '--profile',
        'tools',
        'config',
        '--no-interpolate',
        '--no-path-resolution',
        '--format',
        'json',
      ],
      { encoding: 'utf8' }
    )
  );
  compose.name = project;
  delete compose.networks;
  const { gateway, auth } = compose.services;
  Object.assign(gateway.healthcheck, { interval: '1s', start_period: '2s' });
  // Only the test stack uses host networking to see the fixture's loopback URL.
  for (const service of [gateway, auth]) {
    delete service.networks;
    service.network_mode = 'host';
  }
  delete gateway.ports;
  Object.assign(gateway.environment, {
    HOST: '127.0.0.1',
    PORT: String(port),
    PENPOT_UPSTREAM_HTTP: 'http://127.0.0.1:1/mcp',
  });
  gateway.healthcheck.test = gateway.healthcheck.test.map((part: string) => part.replace(':3000/', ':' + port + '/'));
  writeFileSync(local('compose.yaml'), JSON.stringify(compose));
  copyFileSync('setup', local('setup'));
  execFileSync('docker', ['build', '--provenance=false', '--iidfile', local('server-image.id'), '.'], {
    stdio: 'inherit',
  });
  await firstRun();
  assert.match(setup('status'), /waiting for connection/);
  setup('stop');
  // Simulate a crash during a previous edit, before this container starts.
  await new RecoveryJournal(fixture.base, local('.state/recovery')).begin(fixture.files[0].id, {});
  assert.match(setup(), /Saved reads • ok.*Official MCP • unavailable/);
  const inside = (...args: string[]) =>
    execFileSync('docker', ['compose', '-p', project, 'exec', '-T', 'gateway', ...args], {
      cwd: dir,
      encoding: 'utf8',
    });
  // A competing process must not be able to open another scheduler for this state.
  assert.throws(() => inside('flock', '-n', '-E', '78', '/app/recovery/gateway.lock', 'true'), { status: 78 });
  const snapshot = () =>
    ['.env', '.state/session.json', '.state/clients.json'].map(file => readFileSync(local(file), 'utf8'));
  const initial = snapshot();
  setup();
  assert(
    initial.every((value, i) => value === snapshot()[i]),
    'Setup changed login, clients or environment'
  );
  assert.match(setup('status'), /waiting for connection/);
  assert.match(setup('status'), /Files awaiting review • 1/);
  setup('add', 'review');
  setup('export', 'review');
  assert.equal(statSync(local('.state/connections/review.json')).mode & 0o777, 0o600);
  await client.connect(new StdioClientTransport({ command: local('setup'), args: ['connect', 'review'], env }));
  assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(), [
    'gateway_status',
    'list_documents',
    'read_document',
  ]);
  const status = CallToolResultSchema.parse(await client.callTool({ name: 'gateway_status', arguments: {} }));
  assert(status.content[0].type === 'text' && JSON.parse(status.content[0].text).writeMode === 'auto');
  assert((await client.callTool({ name: 'apply_changes', arguments: {
    url: firstLink.url, dryRun: true, operations: [{ type: 'rename', id: randomUUID(), name: 'Denied' }],
  } })).isError);
  const result = CallToolResultSchema.parse(
    await client.callTool({ name: 'read_document', arguments: { url: fixture.files[0].url } })
  );
  assert(result.content[0].type === 'text' && JSON.parse(result.content[0].text).file.name === fixture.files[0].name);
  assert.equal(result._meta?.recovery && (result._meta.recovery as any).reason, 'EXECUTION_UNKNOWN');
  // Operator access is local to the server. Exercise the private socket only on the isolated fixture.
  inside(
    'node',
    '--input-type=module',
    '-e',
    `
    import {control} from './dist/control.js';
    const url = process.argv[1];
    const {files,count} = await control({action:'locate'});
    if (count !== 1 || files.length !== 1 || files[0].path[2] !== process.argv[2]) throw Error('Could not identify paused file');
    const {recovery,snapshotId} = await control({action:'review',url});
    await control({action:'acknowledge',url,id:recovery.id,snapshotId});
    if ((await control({action:'review',url})).recovery) throw Error('Recovery marker did not clear');
  `,
    fixture.files[0].url,
    fixture.files[0].name
  );
  assert.doesNotMatch(setup('status'), /Files awaiting review/);
  console.log('PASS exclusive gateway lock and local operator review of a persisted recovery record');
  const denied = await client.callTool({
    name: 'execute_code',
    arguments: { documentHandle: randomUUID(), code: 'return 1;' },
  });
  assert(denied.isError);
  assert.match(setup('status', 'review'), /last successful read/);
  assert.match(setup('status'), /waiting for connection/);
  setup('revoke', 'review');
  await assert.rejects(client.listTools(undefined, { timeout: 5000 }), /Connection failed/);
  assert.match(setup('status'), /Browsers • 0/);
  await client.close();
  // A failed authenticated probe rolls back both the runtime and Compose settings.
  const original = readFileSync(local('compose.yaml'), 'utf8');
  const bad = JSON.parse(original);
  bad.services.gateway.environment.PENPOT_BASE_URL = 'http://127.0.0.1:1';
  writeFileSync(local('compose.yaml'), JSON.stringify(bad));
  assert.throws(() => setup('upgrade'), (error: unknown) => {
    const output = String((error as { stderr?: string }).stderr);
    assert.match(output, /Upgrade failed. Restoring the previous gateway/);
    assert.doesNotMatch(output, /Gateway kept running|cannot drain automatically/);
    return true;
  });
  assert.match(setup('status'), /Saved reads • ok/);
  assert.equal(readFileSync(local('.state/current-compose.yaml'), 'utf8'), original);
  const changed = JSON.parse(original);
  changed.services.gateway.environment.PENPOT_MAX_WORKERS = '1';
  writeFileSync(local('compose.yaml'), JSON.stringify(changed));
  setup('upgrade');
  assert.equal(readFileSync(local('.state/current-compose.yaml'), 'utf8'), JSON.stringify(changed));
  setup('rollback');
  assert.equal(readFileSync(local('.state/current-compose.yaml'), 'utf8'), original);
  assert(
    initial.every((value, i) => value === snapshot()[i]),
    'Upgrade changed login, clients or environment'
  );
  assert.match(setup('stop'), /Gateway drained/);
  setup('start');
  assert.match(setup('status'), /Saved reads • ok/);
  console.log('PASS repeatable setup, protected export, offline official server, shared stdio, live revocation');
} catch (error) {
  execFileSync('docker', ['compose', '-p', project, 'logs', '--tail', '20', 'gateway'], { cwd: dir, stdio: 'inherit' });
  throw error;
} finally {
  await client.close();
  execFileSync('docker', ['compose', '-p', project, 'down'], { cwd: dir, stdio: 'inherit' });
  rmSync(dir, { recursive: true, force: true });
}
