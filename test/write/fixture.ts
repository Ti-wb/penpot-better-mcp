// Phase 1 only. No file IDs, URLs, credentials or edit payloads from the CLI.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { parseDocument, type DocumentTarget } from '../../src/document.js';
import { HeadlessAdapter } from '../../src/headless-adapter.js';
import { data, fixtureAccount, loadFixture } from '../support.js';

export const root = '00000000-0000-0000-0000-000000000000';
export interface Shape {
  id: string;
  name: string;
  type: string;
  parentId: string;
  frameId: string;
  x: number;
  y: number;
  width: number;
  height: number;
  shapes?: string[];
  fills?: { fillColor: string; fillOpacity: number }[];
  [field: string]: unknown;
}
export interface Snapshot {
  revn: number;
  vern: number;
  pageId: string;
  objects: Record<string, Shape>;
}
export type Change = { type: 'mod-obj'; id: string; operations: { type: 'set'; attr: string; val: unknown }[] }
  | { type: 'add-obj'; id: string; parentId: string; frameId: string; obj: Shape };
export interface TestFile {
  target: DocumentTarget;
  read(): Promise<Snapshot>;
  commit(before: Snapshot, changes: Change[]): Promise<void>;
}

export async function isolatedTeam() {
  const { config } = await loadFixture({ localOnly: true });
  const { request } = await import('playwright');
  assert.equal(config.baseUrl, 'http://127.0.0.1:19001');
  assert.equal(config.upstreamHttp, 'http://127.0.0.1:14401/mcp');
  assert.equal(config.upstreamWs, 'ws://127.0.0.1:14402');
  assert.equal(config.storageState, resolve('.state/fixture-220-session.json'));
  const api = await request.newContext({ storageState: config.storageState });
  const rpc = async (command: string, params = {}) => {
    const res = await api.post(config.baseUrl + '/api/rpc/command/' + command, {
      data: params, maxRedirects: 0, headers: { Accept: 'application/json' },
    });
    try {
      if (!res.ok()) throw new Error(command + ' ' + res.status() + ' ' + (await res.text()).slice(0, 240));
      return res.status() === 204 ? null : await res.json();
    } finally {
      await res.dispose();
    }
  };
  let teamId: string | undefined;
  const cleanup = async () => {
    try {
      if (teamId) await rpc('delete-team', { id: teamId });
    } finally {
      await api.dispose();
    }
  };
  try {
    assert.equal((await rpc('get-profile')).email, fixtureAccount.email, 'Run npm run fixture:setup');
    const name = 'pbm-write-' + randomUUID();
    const team = await rpc('create-team', { name });
    assert.equal(team.name, name);
    teamId = team.id;
    const project = await rpc('create-project', { name, teamId });
    assert.equal(project.teamId, teamId);
    async function createFile(): Promise<TestFile> {
      const label = 'bench-' + randomUUID();
      const file = await rpc('create-file', { name: label, projectId: project.id });
      assert.equal(file.name, label);
      assert.equal(file.projectId, project.id);
      const id = file.id;
      const target = parseDocument(config.baseUrl + '/#/workspace?team-id=' + teamId + '&file-id=' + id, config.baseUrl);
      return {
        target,
        async read() {
          const doc = await rpc('get-file', { id });
          assert.equal(doc.id, id);
          assert.equal(doc.projectId, project.id);
          const { revn, vern } = doc;
          assert(Number.isSafeInteger(revn) && Number.isSafeInteger(vern));
          const [pageId] = doc.data.pages;
          const { objects } = doc.data.pagesIndex[pageId];
          assert.equal(objects[root].id, root);
          return { revn, vern, pageId, objects };
        },
        async commit({ revn, vern, pageId }, changes) {
          const sessionId = randomUUID();
          const result = await rpc('update-file', {
            id, revn, vern, sessionId, changes: changes.map(change => ({ ...change, pageId })),
          });
          assert(!result.rejected, 'Penpot rejected changes');
          assert.equal(result.revn, revn, 'Unexpected concurrent writer');
          assert.equal(result.lagged.length, 1, 'Expected only our change group');
          assert.equal(result.lagged[0].sessionId, sessionId);
          assert.equal(result.lagged[0].revn, revn + 1);
        },
      };
    }
    return { createFile, cleanup, config };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export class Plugin {
  constructor(readonly adapter: HeadlessAdapter, readonly file: TestFile) {}

  async open() {
    const doc = data(await this.adapter.open(this.file.target)).result;
    assert.equal(doc.version, '2.20.0');
    assert.equal(doc.fileId, this.file.target.fileId);
    assert.equal(doc.capabilities.waitForSave, true);
  }

  async run(code: string) {
    const result = await this.adapter.execute(this.file.target, code, 'wait');
    const value = data(result).result;
    assert.equal(result._meta?.saveState, 'confirmed');
    return value;
  }
}
