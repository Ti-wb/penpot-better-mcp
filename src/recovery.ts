import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { GatewayError } from './errors.js';

const record = z.object({
  id: z.string().uuid(),
  at: z.string().datetime(),
  reason: z.enum(['EXECUTION_UNKNOWN', 'SAVE_UNCONFIRMED', 'CHANGES_ROLLED_BACK']),
});
export type Recovery = z.infer<typeof record>;

/**
 * One durable intent per file. A crash between dispatch and confirmation is
 * indistinguishable from a lost response. No URLs, names, script or content
 * are needed to recover. Calls for a given file are serialized by FileQueue.
 */
export class RecoveryJournal {
  private readonly active = new Map<string, { marker: Recovery; owner: object }>();
  private readonly blocked = new Map<string, Recovery>();
  constructor(
    private readonly site: string,
    private readonly directory?: string
  ) {}

  private filename(file: string) {
    return (
      createHash('sha256')
        .update(this.site + '\0' + file)
        .digest('hex') + '.json'
    );
  }
  private path(file: string) {
    return join(this.directory!, this.filename(file));
  }

  // Within a queued read, lookup has already checked disk. An eviction can
  // still suspend the file while the backend is responding.
  currentBlock(file: string) {
    return this.blocked.get(file);
  }

  async lookup(file: string): Promise<Recovery | undefined> {
    const blocked = this.currentBlock(file);
    if (blocked || this.active.has(file) || !this.directory) return blocked;
    try {
      const marker = record.parse(JSON.parse(await readFile(this.path(file), 'utf8')));
      this.blocked.set(file, marker);
      return marker;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new GatewayError(
        'RECOVERY_UNAVAILABLE',
        'Cannot read the local recovery record. Check server storage and permissions.',
        true
      );
    }
  }

  async assertReady(file: string) {
    const recovery = await this.lookup(file);
    if (recovery)
      throw new GatewayError(
        'RECOVERY_REQUIRED',
        'Editing is paused. Read the saved design, compare the affected objects and ask the server owner to run ./setup recover after reviewing the result. Do not replay the previous script.',
        true,
        { recovery }
      );
  }

  async pending() {
    const records = this.directory
      ? await readdir(this.directory).catch(error => {
          if (error.code === 'ENOENT') return [];
          throw new GatewayError('RECOVERY_UNAVAILABLE', 'Cannot verify recovery storage.');
        })
      : [];
    const files = new Set(records.filter(name => /^[0-9a-f]{64}\.json$/.test(name)));
    for (const file of this.active.keys()) files.delete(this.filename(file));
    for (const file of this.blocked.keys()) files.add(this.filename(file));
    return { count: files.size, has: (file: string) => files.has(this.filename(file)) };
  }

  async assertManagementReady() {
    // Called under the global barrier after every editor has been flushed.
    if (this.active.size || (await this.pending()).count)
      throw new GatewayError(
        'RECOVERY_REQUIRED',
        'Management is paused while a file needs review. Resolve pending files with ./setup recover.'
      );
  }

  async begin(file: string, owner: object) {
    await this.assertReady(file);
    const previous = this.active.get(file);
    if (previous) {
      if (previous.owner !== owner) throw new GatewayError('BUSY', 'Another editor is still saving this file.');
      return;
    }
    const marker: Recovery = { id: randomUUID(), at: new Date().toISOString(), reason: 'EXECUTION_UNKNOWN' };
    if (this.directory) {
      try {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        await writeFile(this.path(file), JSON.stringify(marker), { flag: 'wx', mode: 0o600, flush: true });
      } catch {
        throw new GatewayError(
          'RECOVERY_UNAVAILABLE',
          'Cannot record this edit safely. Check the recovery directory and free space. No script ran.'
        );
      }
    }
    this.active.set(file, { marker, owner });
  }

  /** True only for the transition to a new hold, including nested error handlers. */
  async suspend(file: string, error: unknown): Promise<boolean> {
    if (
      !(error instanceof GatewayError) ||
      !error.outcomeUnknown ||
      !['CHANGES_ROLLED_BACK', 'SAVE_UNCONFIRMED', 'EXECUTION_UNKNOWN'].includes(error.code)
    )
      return false;
    if (this.blocked.has(file)) return false;
    const marker: Recovery = {
      id: this.active.get(file)?.marker.id ?? randomUUID(),
      at: new Date().toISOString(),
      reason: error.code as Recovery['reason'],
    };
    this.active.delete(file);
    this.blocked.set(file, marker);
    if (this.directory) {
      try {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        const path = this.path(file);
        const tmp = path + '.' + randomUUID() + '.tmp';
        await writeFile(tmp, JSON.stringify(marker), { flag: 'wx', mode: 0o600, flush: true });
        await rename(tmp, path);
      } catch {
        throw new GatewayError(
          'RECOVERY_UNAVAILABLE',
          'Editing is paused. Check recovery storage, then verify the saved file before resuming.',
          true
        );
      }
    }
    return true;
  }

  private async remove(file: string) {
    if (!this.directory) return;
    try {
      await unlink(this.path(file));
    } catch {
      throw new GatewayError(
        'SAVE_UNCONFIRMED',
        'Cannot clear the recovery record. Check the saved design before continuing.',
        true
      );
    }
  }

  async confirmed(file: string, owner: object) {
    // A later successful save can never retroactively clear a blocked edit.
    if (this.active.get(file)?.owner !== owner) return;
    await this.remove(file);
    this.active.delete(file);
  }

  async acknowledge(file: string, recoveryId: string) {
    const marker = await this.lookup(file);
    if (!marker || marker.id !== recoveryId)
      throw new GatewayError('RECOVERY_CHANGED', 'This recovery record has changed. Read the saved version again.');
    await this.remove(file);
    this.blocked.delete(file);
  }
}
