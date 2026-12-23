import { clientKey, loadPolicy } from './access.js';
import { loadConfig } from './config.js';
import { createServer, request } from 'node:http';
import { chmod, lstat, mkdir, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { once } from 'node:events';
import { z } from 'zod';
import { publicError } from './errors.js';
import type { Gateway } from './gateway.js';

// Container-local operator actions. No TCP listener or AI credential can resume a file.
const url = z.string().max(4096);
const command = z.discriminatedUnion('action', [
  z.object({ action: z.literal('refresh') }),
  z.object({ action: z.literal('drain') }),
  z.object({ action: z.literal('pending') }),
  z.object({ action: z.literal('locate') }),
  z.object({ action: z.literal('review'), url }),
  z.object({
    action: z.literal('acknowledge'),
    url,
    id: z.string().uuid(),
    snapshotId: z.string().regex(/^[a-f0-9]{64}$/),
    discard: z.literal(true).optional(),
  }),
]);
type Command = z.infer<typeof command>;

// A lost client might not have retained the URL. Only a local operator can
// request this walk of the dashboard. No names or IDs are persisted.
async function locate(gateway: Gateway) {
  const pending = await gateway.pendingReviews();
  const matches = new Map<string, { path: string[]; url: string }>();
  const result = () => ({ count: pending.count, files: [...matches.values()] });
  if (!pending.count) return result();
  async function* items(teamId?: string, projectId?: string) {
    let offset: number | null = 0;
    while (offset !== null) {
      const part = (await gateway.list!({ teamId, projectId, offset, limit: 200 })).content[0];
      if (part.type !== 'text') throw new Error('Cannot list files.');
      const page = JSON.parse(part.text);
      for (const item of page.items) yield item;
      offset = page.nextOffset;
    }
  }
  for await (const team of items()) {
    for await (const project of items(team.id)) {
      for await (const file of items(team.id, project.id)) {
        if (!pending.has(file.id)) continue;
        matches.set(file.id, { path: [team.name, project.name, file.name], url: file.url });
        if (matches.size === pending.count) return result();
      }
    }
  }
  return result();
}

async function run(gateway: Gateway, input: Command) {
  switch (input.action) {
    case 'pending':
      return { count: (await gateway.pendingReviews()).count };
    case 'locate':
      return locate(gateway);
    case 'refresh': {
      const policy = await loadPolicy(process.env.GATEWAY_ACCESS_FILE!, loadConfig().baseUrl);
      await gateway.releaseDisabled(
        new Set(policy.clients.filter(c => c.role === 'edit').map(c => clientKey(c.token)))
      );
      return { refreshed: true };
    }
    case 'drain':
      await gateway.shutdown();
      return { drained: true };
    case 'review': {
      const result = await gateway.read(input.url);
      const part = result.content[0];
      if (result.isError || part.type !== 'text') throw new Error('Review failed');
      const { file, pages, snapshotId, recovery } = JSON.parse(part.text);
      return { file, pages, snapshotId, recovery };
    }
    case 'acknowledge':
      await gateway.acknowledge(input.url, input.id, input.snapshotId, input.discard);
      return { resumed: true };
  }
}

export async function startControl(gateway: Gateway, socketPath: string) {
  await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
  // One gateway process in the container. Remove the socket left by a crash.
  const stale = await lstat(socketPath).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (stale?.isSocket()) await unlink(socketPath);
  const server = createServer(async (req, res) => {
    try {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 32768) throw new Error('Invalid request');
      }
      res.end(JSON.stringify(await run(gateway, command.parse(JSON.parse(body)))));
    } catch (error) {
      res.statusCode = 409;
      res.end(JSON.stringify(publicError(error)));
    }
  });
  server.listen(socketPath);
  await once(server, 'listening');
  await chmod(socketPath, 0o600);
  return server;
}

export function control(input: Command, socketPath = process.env.GATEWAY_CONTROL_SOCKET!) {
  return new Promise<any>((resolve, reject) => {
    const req = request({ socketPath, method: 'POST', path: '/' }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        data += chunk;
      });
      res.on('error', reject);
      res.on('end', () => {
        try {
          const result = JSON.parse(data);
          if (res.statusCode === 200) resolve(result);
          else reject(Object.assign(new Error(result.message), { code: result.code }));
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify(input));
  });
}
