import express from 'express';
import { authenticate, type Authorize } from './access.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { GatewayApi } from './gateway.js';
import { createMcpServer, type ClientActivity } from './server.js';

export function createHttpApp(gateway: GatewayApi, token: string | Authorize) {
  if (typeof token === 'string' && token.length < 32) throw new Error('Gateway bearer token must be at least 32 characters');
  const authorize: Authorize = typeof token === 'string'
    ? async header => authenticate(header, [{name:'default',role:'edit', token}]) : token;
  const app = express();
  // Per-credential, in-memory evidence since startup. Never store client payloads.
  const seen=new Map<string,ClientActivity>();
  app.disable('x-powered-by');
  app.get('/healthz', (_req, res) => res.json({ status: 'ok', service: 'penpot-better-mcp' }));
  app.use('/mcp', async (req, res, next) => {
    const principal = await authorize(req.headers.authorization || '').catch(() => undefined);
    if (!principal) { res.status(401).json({ error: 'unauthorized' }); return; }
    res.locals.principal = principal;
    if (req.headers.origin) { res.status(403).json({ error: 'browser_origins_not_supported' }); return; }
    next();
  });
  app.post('/mcp', express.json({ limit: '1mb' }), async (req, res) => {
    const principal=res.locals.principal;
    const key=principal.key ?? principal.name;
    const activity=seen.get(key) ?? {};
    const probe=req.headers['x-penpot-setup-probe']==='1';
    if (!probe && ['initialize','tools/list','tools/call'].includes(req.body?.method)) {
      activity.lastRequest=new Date().toISOString();
      seen.delete(key);
      seen.set(key,activity);
      if (seen.size>128) seen.delete(seen.keys().next().value!);
    }
    const server = createMcpServer(gateway, principal, activity, probe, async () => {
      const current = await authorize(req.headers.authorization || '').catch(() => undefined);
      return current?.role === 'edit' && (current.key ?? current.name) === key;
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { void transport.close(); void server.close(); });
    try { await server.connect(transport); await transport.handleRequest(req, res, req.body); }
    catch { if (!res.headersSent) res.status(500).json({ error: 'mcp_request_failed' }); }
  });
  app.all('/mcp', (_req, res) => { res.set('Allow', 'POST').status(405).end(); });
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status((error as { status?: number }).status === 413 ? 413 : 400).json({ error: 'invalid_request' });
  });
  return app;
}
