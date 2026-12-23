/**
 * Disposable 2.20.0 loopback fixture ONLY. No generic writer, production URL,
 * caller-provided payloads, credentials, file IDs or editor handles.
 */
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { APIRequestContext } from 'playwright';
import { BackendReader } from '../src/backend-reader.js';
import { passwordLogin, saveSession } from '../src/auth.js';
import { parseDocument } from '../src/document.js';
import { HeadlessAdapter } from '../src/headless-adapter.js';
import { data, loadFixture, writeReport } from './support.js';

const { config } = await loadFixture({ localOnly: true });
const { request } = await import('playwright');
const base = 'http://127.0.0.1:19001';
assert.equal(config.baseUrl, base);
assert.equal(config.upstreamHttp, 'http://127.0.0.1:14401/mcp');
assert.equal(config.upstreamWs, 'ws://127.0.0.1:14402');
const owner = await request.newContext({ storageState: '.state/fixture-220-session.json' });
const guest = await request.newContext();
const email = 'headless-guest@example.invalid',
  password = 'disposable-local-test-2026';
const dir = await mkdtemp(join(tmpdir(), 'penpot-access-')),
  storageState = join(dir, 'guest.json');
const editor = new HeadlessAdapter({ ...config, storageState: '.state/fixture-220-session.json' });
const label = 'pbm-research-' + randomUUID();
const report: Record<string, unknown> = { at: new Date().toISOString() };
let teamId: string | undefined;
const post = (api: APIRequestContext, cmd: string, params = {}) =>
  api.post(base + '/api/rpc/command/' + cmd, {
    data: params,
    maxRedirects: 0,
    headers: { Accept: 'application/json' },
  });
const rpc = async (cmd: string, params = {}, api = owner) => {
  const r = await post(api, cmd, params);
  if (!r.ok()) throw new Error(cmd + ' • ' + r.status() + ' • ' + (await r.json().catch(() => ({}))).code);
  return r.status() === 204 ? null : await r.json();
};
try {
  assert.equal((await rpc('get-profile')).email, 'headless-test@example.invalid');
  try {
    await passwordLogin(guest, base, email, password);
  } catch {
    execFileSync(
      'docker',
      [
        'compose',
        '--env-file',
        '.env.example',
        '-f',
        'test/compose.yaml',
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
        'Research Guest',
        '--skip-tutorial',
        '--skip-walkthrough',
      ],
      { stdio: 'pipe' }
    );
    await passwordLogin(guest, base, email, password);
  }
  const member = await rpc('get-profile', {}, guest);
  assert.equal(member.email, email);
  await saveSession(guest, storageState);
  const team = await rpc('create-team', { name: label });
  assert.equal(team.name, label);
  teamId = team.id;
  const project = await rpc('create-project', { name: label, teamId });
  const file = await rpc('create-file', { name: label, projectId: project.id });
  assert.equal(file.name, label);
  assert.equal(file.projectId, project.id);
  const fileId = file.id;
  const target = parseDocument(base + '/#/workspace?team-id=' + teamId + '&file-id=' + fileId, base);
  const guestReader = new BackendReader({ ...config, storageState });
  const source = () => rpc('get-file', { id: fileId });
  await rpc('create-team-invitations', { teamId, emails: [email], role: 'editor' });
  const search = data(await guestReader.list({ teamId, query: label, searchFiles: true }));
  assert.equal(search.total, 1);
  assert.deepEqual(search.items[0].path, [label, label, label]);
  assert.equal(search.items[0].url, target.url);
  const { snapshotId } = data(await guestReader.read(target));
  assert(snapshotId);
  assert.equal(data(await guestReader.read(target)).snapshotId, snapshotId);
  assert.equal(data(await guestReader.read(target, { view: 'stats' })).stats.pageCount, 1);
  await rpc('delete-team-member', { teamId, memberId: member.id });
  for (const view of ['summary', 'stats', 'tokens', 'page'] as const) {
    await assert.rejects(guestReader.read(target, { view }), { code: 'DOCUMENT_UNAVAILABLE' });
  }
  console.log('PASS removing a real fixture member stops conditional and selective reads');
  report.revocation = true;

  data(await editor.open(target));
  const execute = async (code: string) => data(await editor.execute(target, code)).result;
  const shapeId = await execute('const t=penpot.createText("Before");t.name="Research label";return t.id;');
  const readText = () => execute('return penpotUtils.findShapeById(' + JSON.stringify(shapeId) + ')?.characters;');
  assert.equal(await readText(), 'Before');
  const saved = await source(),
    pageId = saved.data.pages[0];
  const shape = (doc: any) => doc.data.pagesIndex[pageId].objects[shapeId];
  assert.equal(shape(saved).type, 'text');
  const original = shape(saved).content;
  const leaf = (content: any) => content.children[0].children[0].children[0];
  assert.equal(leaf(original).text, 'Before');
  const persisted = async () => leaf(shape(await source()).content).text;
  const payload = (word: 'First' | 'Stale') => {
    const content = structuredClone(original);
    leaf(content).text = word;
    return {
      id: fileId,
      sessionId: randomUUID(),
      revn: saved.revn,
      vern: saved.vern,
      changes: [{ type: 'mod-obj', pageId, id: shapeId, operations: [{ type: 'set', attr: 'content', val: content }] }],
    };
  };
  const denial = await post(guest, 'update-file', payload('First'));
  assert([403, 404].includes(denial.status()));
  assert.equal(await persisted(), 'Before');
  report.deniedStatus = denial.status();
  await rpc('create-file-snapshot', { fileId, label });
  const versions = await rpc('get-file-snapshots', { fileId });
  const checkpoint = versions.find((item: { label: string }) => item.label === label);
  assert(checkpoint?.id);
  const future = await post(owner, 'update-file', { ...payload('First'), revn: saved.revn + 1 });
  report.futureStatus = future.status();
  assert(!future.ok());
  assert.equal(await persisted(), 'Before');
  const start = performance.now();
  await rpc('update-file', payload('First'));
  report.oneWriteMs = Math.round(performance.now() - start);
  assert.equal(await persisted(), 'First');
  for (let attempt = 0; attempt < 4 && (await readText()) !== 'First'; attempt++) await delay(500);
  report.liveText = await readText();
  // The identical base revision belongs to the stale second user.
  const outdated = await post(owner, 'update-file', payload('Stale'));
  report.staleStatus = outdated.status();
  report.afterStale = await persisted();
  console.log('RESULT stale request', report.staleStatus, report.afterStale);
  await editor.close();
  data(await editor.open(target));
  report.reopenedText = await readText();
  assert.equal(report.reopenedText, report.afterStale);
  await editor['page']!.keyboard.press('Control+z');
  await delay(1500);
  report.undoAfterReopen = await readText();
  await editor.close();
  await rpc('restore-file-snapshot', { fileId, id: checkpoint.id });
  assert.equal(await persisted(), 'Before');
  const restored = await post(owner, 'update-file', payload('Stale'));
  assert(!restored.ok());
  report.oldVersionStatus = restored.status();
  data(await editor.open(target));
  assert.equal(await readText(), 'Before');
  await execute('penpotUtils.findShapeById(' + JSON.stringify(shapeId) + ').characters="First";return true;');
  assert.equal(await persisted(), 'First');
  report.officialContentMatches =
    JSON.stringify(shape(await source()).content) === JSON.stringify(payload('First').changes[0].operations[0].val);
  await editor['page']!.keyboard.press('Control+z');
  await delay(1500);
  report.officialUndo = await readText();
  report.status = 'passed';
} finally {
  try {
    await editor.close();
  } finally {
    try {
      if (teamId) {
        await rpc('delete-team', { id: teamId });
        report.cleaned = true;
      }
    } finally {
      await Promise.all([owner.dispose(), guest.dispose(), rm(dir, { recursive: true, force: true })]);
      await writeReport('isolated-research.json', report);
    }
  }
}
console.log(report);
