import { availableParallelism } from 'node:os';
import { siteRoot, siteUrl } from './site.js';
import { resolve } from 'node:path';

export interface Config {
  baseUrl: string;
  storageState: string;
  upstreamHttp: string;
  upstreamWs: string;
  pluginWsPath: string;
  writeMode: 'auto' | 'browser';
  routing: 'explicit' | 'paired';
  timeoutMs: number;
  saveReplyMs: number;
  idleMs: number;
  handleTtlMs: number;
  diagnostics: boolean;
  maxWorkers: number;
  previewConcurrency: number;
}

export function loadConfig(env = process.env): Config {
  const base = siteRoot(env.PENPOT_BASE_URL || 'https://penpot.example.com');
  const positive = (value: string | undefined, fallback: number) => { const n = Number(value || fallback); if (!Number.isSafeInteger(n) || n < 1000 || n > 2_147_483_647) throw new Error('Timeouts must be integers from 1000 to 2147483647'); return n; };
  if (env.PENPOT_DIAGNOSTICS !== undefined && !['true', 'false'].includes(env.PENPOT_DIAGNOSTICS)) throw new Error('PENPOT_DIAGNOSTICS must be true or false');
  const writeMode = env.PENPOT_WRITE_MODE || 'auto';
  if (writeMode !== 'auto' && writeMode !== 'browser') throw new Error('Use auto or browser write mode.');
  const routing = env.PENPOT_MCP_ROUTING || 'explicit';
  if (routing !== 'explicit' && routing !== 'paired') throw new Error('Use explicit or paired MCP routing.');
  const maxWorkers = Number(env.PENPOT_MAX_WORKERS || 2);
  if (!Number.isSafeInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 16) throw new Error('PENPOT_MAX_WORKERS must be an integer from 1 to 16');
  const limit = env.PENPOT_PREVIEW_CONCURRENCY || 'auto';
  const previewConcurrency = limit === 'auto' ? Math.max(1, Math.min(4, Math.floor(availableParallelism() / maxWorkers))) : Number(limit);
  if (!Number.isInteger(previewConcurrency) || previewConcurrency < 1 || previewConcurrency > 4)
    throw new Error('PENPOT_PREVIEW_CONCURRENCY must be auto or an integer from 1 to 4');
  return {
    baseUrl: base, routing, writeMode, previewConcurrency,
    storageState: resolve(env.PENPOT_STORAGE_STATE || '.state/session.json'),
    upstreamHttp: env.PENPOT_UPSTREAM_HTTP || 'http://127.0.0.1:14401/mcp',
    upstreamWs: env.PENPOT_UPSTREAM_WS || 'ws://127.0.0.1:14402',
    pluginWsPath: env.PENPOT_PLUGIN_WS_PATH || siteUrl(base, 'mcp/ws').pathname,
    timeoutMs: positive(env.PENPOT_TIMEOUT_MS, 120_000),
    saveReplyMs: positive(env.PENPOT_SAVE_REPLY_MS, 55_000),
    idleMs: positive(env.PENPOT_IDLE_MS, 600_000),
    handleTtlMs: positive(env.PENPOT_HANDLE_TTL_MS, 3_600_000),
    diagnostics: env.PENPOT_DIAGNOSTICS !== 'false',
    maxWorkers,
  };
}
