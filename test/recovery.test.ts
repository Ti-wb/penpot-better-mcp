import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Gateway } from '../src/gateway.js';
import { GatewayError } from '../src/errors.js';
import { RecoveryJournal } from '../src/recovery.js';
import { control, startControl } from '../src/control.js';

const site = 'https://design.example',
  file = randomUUID();
const url = site + '/#/workspace?team-id=' + randomUUID() + '&file-id=' + file;
const ok = { content: [{ type: 'text' as const, text: '{}' }] };

test('durable intent survives a crash, contains no design data and can only be cleared by its owner', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pbm-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const journal = new RecoveryJournal(site, dir),
    owner = {};
  await journal.begin(file, owner);
  assert.equal((await journal.pending()).count, 0, 'In-flight edits do not need intervention');
  const restarted = await new RecoveryJournal(site, dir).pending();
  assert.equal(restarted.count, 1);
  assert(restarted.has(file));
  assert(!restarted.has(randomUUID()));
  await journal.confirmed(file, {});
  const [path] = await readdir(dir);
  assert.match(path, /^[a-f0-9]{64}\.json$/);
  const data = JSON.parse(await readFile(join(dir, path), 'utf8'));
  assert.deepEqual(Object.keys(data).sort(), ['at', 'id', 'reason']);
  assert.equal((await stat(join(dir, path))).mode & 0o777, 0o600);
  await assert.rejects(new RecoveryJournal(site, dir).begin(file, {}), { code: 'RECOVERY_REQUIRED' });
  await assert.rejects(new RecoveryJournal(site, dir).assertManagementReady(), { code: 'RECOVERY_REQUIRED' });
  await journal.confirmed(file, owner);
  await journal.assertManagementReady();
  assert.deepEqual(await readdir(dir), []);
});

test('rolled back writes block other handles and restart, allow reads, require local confirmation of latest snapshot', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pbm-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let snapshot = 'a'.repeat(64),
    count = 0,
    invalidations = 0;
  const create = () =>
    new Gateway(
      () => ({
        hasResources: false,
        open: async () => ok,
        openPage: async () => ok,
        flush: async () => ok,
        flushPending: async () => {},
        execute: async () => {
          if (++count === 1) throw new GatewayError('CHANGES_ROLLED_BACK', 'Undone', true);
          return ok;
        },
        exportShape: async () => ok,
        documentation: async () => ok,
        release() {},
        close: async () => {},
      }),
      site,
      10000,
      undefined,
      2,
      {
        invalidate() {
          invalidations++;
        },
        clear() {},
        read: async () => ({ content: [{ type: 'text', text: JSON.stringify({ snapshotId: snapshot }) }] }),
      },
      new RecoveryJournal(site, dir)
    );
  const g = create();
  const handle = (await g.open(url)).documentHandle!;
  await assert.rejects(g.execute(handle, 'edit'), { code: 'CHANGES_ROLLED_BACK' });
  await assert.rejects(g.execute(handle, 'again'), { code: 'RECOVERY_REQUIRED' });
  await assert.rejects(g.flush(handle), { code: 'RECOVERY_REQUIRED' });
  assert(invalidations > 0);
  await g.shutdown();
  const h = create(),
    socket = join(dir, 'operator.sock'),
    server = await startControl(h, socket);
  t.after(async () => {
    server.close();
    await once(server, 'close');
    await h.shutdown();
  });
  assert.equal((await stat(socket)).mode & 0o777, 0o600);
  await assert.rejects(h.open(url), { code: 'RECOVERY_REQUIRED' });
  const review = await control({ action: 'review', url }, socket);
  assert.equal(review.recovery.reason, 'CHANGES_ROLLED_BACK');
  const id = review.recovery.id;
  snapshot = 'b'.repeat(64);
  await assert.rejects(h.acknowledge(url, randomUUID(), snapshot), { code: 'RECOVERY_CHANGED' });
  await assert.rejects(h.acknowledge(url, id, review.snapshotId), { code: 'SNAPSHOT_CHANGED' });
  await assert.rejects(h.open(url), { code: 'RECOVERY_REQUIRED' });
  assert.equal(count, 1);
  await control({ action: 'acknowledge', url, id, snapshotId: snapshot }, socket);
  await h.execute((await h.open(url)).documentHandle!, 'new');
  assert.equal(count, 2);
  assert.equal(await new RecoveryJournal(site, dir).lookup(file), undefined);
});

test('persistent save failure needs separate local discard and a matching review, limited to the affected file', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pbm-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let snapshot = 'a'.repeat(64);
  const discarded: string[] = [];
  const fail = () => new GatewayError('SAVE_UNCONFIRMED', 'Cannot save', true);
  const gateway = new Gateway(
    id => ({
      hasResources: true,
      open: async () => ok,
      openPage: async () => ok,
      flush: async () => ok,
      flushPending: async () => {},
      execute: async () => {
        throw fail();
      },
      exportShape: async () => ok,
      documentation: async () => ok,
      release() {},
      close: async discard => {
        if (discard) discarded.push(id!);
        else if (id === file) throw fail();
      },
    }),
    site,
    60000,
    undefined,
    2,
    { clear() {}, read: async () => ({ content: [{ type: 'text', text: JSON.stringify({ snapshotId: snapshot }) }] }) },
    new RecoveryJournal(site, dir)
  );
  const socket = join(dir, 'operator.sock');
  const server = await startControl(gateway, socket);
  t.after(async () => {
    server.close();
    await once(server, 'close');
    await gateway.shutdown();
  });
  const handle = (await gateway.open(url)).documentHandle!;
  const other = (await gateway.open(url.replace(file, randomUUID()))).documentHandle!;
  await assert.rejects(gateway.execute(handle, 'edit'), { code: 'SAVE_UNCONFIRMED' });
  const { recovery, snapshotId } = await control({ action: 'review', url }, socket);
  const resume = { action: 'acknowledge' as const, url, id: recovery.id, snapshotId };
  await assert.rejects(control(resume, socket), { code: 'UNSAVED_EDITOR' });
  snapshot = 'b'.repeat(64);
  await assert.rejects(control({ ...resume, discard: true }, socket), { code: 'SNAPSHOT_CHANGED' });
  assert.deepEqual(discarded, []);
  await assert.rejects(gateway.open(url), { code: 'RECOVERY_REQUIRED' });
  const reviewed = await control({ action: 'review', url }, socket);
  await control({ ...resume, discard: true, snapshotId: reviewed.snapshotId }, socket);
  assert.deepEqual(discarded, [file]);
  await assert.rejects(gateway.inspect(handle), { code: 'UNKNOWN_DOCUMENT' });
  assert.equal((await gateway.pendingReviews()).count, 0);
  assert.deepEqual(await gateway.inspect(other), ok);
});
