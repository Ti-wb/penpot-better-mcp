import { AsyncLocalStorage } from 'node:async_hooks';
import { timingSafeEqual, createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { z } from 'zod';

export const clientName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/);
const credential = z.object({
  name: clientName,
  role: z.enum(['read', 'edit']),
  token: z
    .string()
    .min(32)
    .max(256)
    .regex(/^[a-zA-Z0-9._~-]+$/),
});
const policySchema = z.object({
  site: z.string(),
  profileId: z.string().uuid(),
  sessionHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  clients: z.array(credential).max(128),
});
export type Policy = z.infer<typeof policySchema>;
export type Principal = Pick<z.infer<typeof credential>, 'name' | 'role'> & { key?: string };
export const clientContext = new AsyncLocalStorage<string>();
export const currentClient = () => clientContext.getStore() ?? 'local';
export type Authorize = (header: string) => Promise<Principal | undefined>;

export async function loadPolicy(path: string, site: string): Promise<Policy> {
  const meta = await stat(path);
  if (!meta.isFile() || meta.size > 128 * 1024 || meta.mode & 0o077)
    throw new Error('Check client file permissions (0600).');
  const policy = policySchema.parse(JSON.parse(await readFile(path, 'utf8')));
  if (policy.site !== site) throw new Error('The login belongs to another site.');
  return policy;
}

export const clientKey = (token: string) => createHash('sha256').update(token).digest('hex');

export function authenticate(header: string, clients: Policy['clients']): Principal | undefined {
  const input = Buffer.from(header);
  for (const { name, role, token } of clients) {
    const expected = Buffer.from('Bearer ' + token);
    if (expected.length === input.length && timingSafeEqual(input, expected))
      return { name, role, key: clientKey(token) };
  }
}

/** Resolve on every request. Deleting a policy must never enable legacy access. */
export async function managedAccess(path: string, site: string, storageState?: string): Promise<Authorize> {
  const { profileId, sessionHash } = await loadPolicy(path, site);
  const matches = async () =>
    !sessionHash ||
    (storageState &&
      createHash('sha256')
        .update(await readFile(storageState))
        .digest('hex') === sessionHash);
  if (!(await matches())) throw new Error('Sign in through ./setup login to update this installation.');
  return async header => {
    const policy = await loadPolicy(path, site);
    if (policy.profileId === profileId && policy.sessionHash === sessionHash && (await matches()))
      return authenticate(header, policy.clients);
  };
}
