import { previewCode, previewLayoutMs } from './preview.js';
import type { AutoLogin } from './auto-login.js';
import { launchChromium } from './trust.js';
import { siteUrl } from './site.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Browser, BrowserContext, CDPSession, Page, Request } from 'playwright';
import { WebSocket } from 'ws';
import type { Config } from './config.js';
import { parseDocument, targetPage, type DocumentTarget } from './document.js';
import type { DesignAdapter, ExportOptions, OnConfirm, OnInvalidate, OnTimeout, PreviewOptions, SaveMode } from './adapter.js';
import { GatewayError, publicError } from './errors.js';
import { Diagnostics, type BrowserClosure } from './diagnostics.js';
import { lostTask, normalizeUpstreamResult, persistenceError } from './upstream-result.js';

interface FileState { epoch: number; handles: number; }
interface Binding { file: FileState; epoch: number; }
type Activation = 'verify' | 'execute' | 'open';

function rejectionCode(result: CallToolResult): string | undefined {
  const part = result.content[0];
  if (!result.isError || part?.type !== 'text') return;
  try {
    const body = JSON.parse(part.text);
    return body?.outcomeUnknown === false ? body.code : undefined;
  } catch { return undefined; }
}

interface TaskOptions { previewSignal?: AbortSignal; rendering?: boolean; onTimeout?: OnTimeout; saveDeadline?: number; }
const saveWaitMs = 30_000;
const saveRecheckMs = 3_000;
const legacyStableMs = 750;
const legacyFlushMs = 4500;
type SaveCheck = 'passive' | 'explicit' | number; // A read supplies its remaining budget.
// The plugin can wait 30 s for layout before it enters the script. Allow
// for timer granularity, but never infer a stall from the whole RPC duration.
const slowStartMs = 29_500;

// Decode only our per-call marker. Ordinary results, including large
// previews and native images, avoid a second JSON parse and serialization.
function decodePluginResult(result: CallToolResult, marker: string, elapsedMs: number): {
  result: CallToolResult;
  mismatch?: {afterExecution?: boolean; actual?: unknown};
  timing?: {waitMs: number; scriptMs: number};
} | undefined {
  const text = result.content.find(item => item.type === 'text' && item.text.includes(marker));
  if (text?.type !== 'text') return {result};
  let body;
  try { body = JSON.parse(text.text); } catch { return; }
  const value = body?.result;
  if (value?.gatewayContext === marker) return {result, mismatch:value};
  if (value?.gatewayTiming !== marker) return {result};

  const unwrapped = JSON.stringify({...body, result:value.value});
  const {waitMs, scriptMs} = value;
  // A wall clock jump cannot establish a slow start. Check against the
  // monotonic duration measured by Node on the same host.
  const valid = Number.isSafeInteger(waitMs) && Number.isSafeInteger(scriptMs) &&
    waitMs >= 0 && scriptMs >= 0 && waitMs + scriptMs <= elapsedMs + 1000 &&
    (waitMs >= slowStartMs || scriptMs >= slowStartMs);
  return {
    result: {...result, content:result.content.map(item => item === text ? {...text, text:unwrapped} : item)},
    timing: valid ? {waitMs,scriptMs} : undefined,
  };
}

interface Editor {
  openedAt: number;
  target: DocumentTarget;
  file: FileState;
  page: Page;
  devtools?: CDPSession;
  ready: boolean;
  nativeSave: boolean;
  lost: boolean;
  lostWrites: boolean;
  pending: boolean;
  saves: Set<Request>;
  saveActivity: number;
  saveFailed: boolean;
  /** Activity counter at the last legacy blur. A prompt alone cannot certify saving. */
  promptActivity?: number;
  needsSaveCheck: boolean;
  saveStuck?: boolean;
  stalled?: boolean;
}

// Some CDP and Playwright calls ignore the page's default timeout when a
// renderer freezes. A local deadline stops waiting, without retrying the call.
class LocalTimeout extends Error {}
async function within<T>(ms: number, task: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new LocalTimeout('The page stopped responding')), Math.max(1, ms));
    })]);
  } finally { clearTimeout(timer); }
}

export class HeadlessAdapter implements DesignAdapter {
  private browser?: Browser;
  private closing?: BrowserClosure;
  private invalidate?: OnInvalidate;
  onInvalidate(invalidate: OnInvalidate) { this.invalidate=invalidate; }
  private context?: BrowserContext;
  private editor?: Editor;
  private client?: Client;
  private sessionRequired = false;
  private session?: { socket: WebSocket; id: string };
  // Paired mode is only for a private official --multi-user sidecar. The
  // server manages the sole session in each independently keyed tab.
  private get explicit() { return this.sessionRequired && this.config.routing !== 'paired'; }
  private bridgeToken = randomBytes(32).toString('hex');
  private readonly sockets = new Set<WebSocket>();
  private readonly files = new Map<string, FileState>();
  private readonly bindings = new WeakMap<DocumentTarget, Binding>();
  constructor(private readonly config: Config, private readonly diagnostics = new Diagnostics(),
    private readonly roots: string[] = [], private readonly login?: AutoLogin) {}
  private generation?: number;

  private get page() { return this.editor?.page; }
  get hasResources() { return !!(this.browser || this.context || this.client || this.sockets.size); }
  // A newly created context can be ready before its first page exists.
  get retirementPending() { return !!this.browser && (!this.context || !!this.editor?.lost); }
  get stalled() { return !!this.editor?.stalled; }
  get editorOpenedAt() { return this.editor?.openedAt; }

  get editorStatus() {
    return !this.editor ? 'idle' as const : this.editor.lost ? 'offline' as const :
      !this.editor.ready ? 'starting' as const : 'ready' as const;
  }

  async checkUpstream() {
    const client = new Client({name:'penpot-better-mcp-check', version:'1'});
    const url = new URL(this.config.upstreamHttp);
    url.searchParams.set('userToken', randomBytes(32).toString('hex'));
    try {
      await client.connect(new StreamableHTTPClientTransport(url, {requestInit:{redirect:'error'}}), {timeout:5000});
      const {tools} = await client.listTools(undefined,{timeout:5000});
      if (!tools.some(t => t.name === 'execute_code')) throw new Error('Missing official execution tool');
    } finally { await client.close().catch(()=>{}); }
  }

  private binding(target: DocumentTarget): Binding {
    const existing = this.bindings.get(target);
    if (existing) return existing;
    const file = this.files.get(target.fileId) ?? { epoch: 0, handles: 0 };
    this.files.set(target.fileId, file); file.handles++;
    const binding = { file, epoch: file.epoch };
    this.bindings.set(target, binding);
    return binding;
  }

  release(target: DocumentTarget) {
    const binding = this.bindings.get(target);
    if (!binding) return;
    this.bindings.delete(target); binding.file.handles--;
    this.pruneFile(target.fileId, binding.file);
  }

  private pruneFile(fileId: string, file: FileState) {
    if (!file.handles && this.editor?.file !== file) this.files.delete(fileId);
  }

  private markLost(editor: Editor) {
    if (!editor.lost && (this.editor === editor || editor.pending)) this.diagnostics.lifecycle('editor_lost', {openedAt:editor.openedAt});
    if (editor.pending) {
      // All handles for this file share an epoch. Reopening with a new handle
      // permits readback; no old handle can silently acknowledge lost writes.
      editor.file.epoch++;
      editor.pending = false;
      editor.lostWrites = true;
    }
    editor.lost = true;
  }

  private observeLoss() {
    const editor = this.editor;
    if (editor && (editor.page.isClosed() || !this.browser?.isConnected())) this.markLost(editor);
  }

  private assertCertain(target: DocumentTarget) {
    this.observeLoss();
    const binding = this.binding(target);
    if (binding.epoch !== binding.file.epoch) throw new GatewayError('SAVE_UNCONFIRMED',
      'An earlier execution or save became uncertain. Use read_document and review any pending recovery. This handle cannot confirm those writes.', true);
  }

  private async upstream() {
    if (this.client) return this.client;
    const url = new URL(this.config.upstreamHttp);
    url.searchParams.set('userToken', this.bridgeToken);
    const client = new Client({ name: 'penpot-better-mcp', version: '0.1.0' });
    try {
      await client.connect(new StreamableHTTPClientTransport(url));
      const { tools } = await client.listTools(undefined, { timeout: this.config.timeoutMs });
      this.sessionRequired = tools.some(t => t.name === 'execute_code' && t.inputSchema.properties?.sessionId);
    }
    catch { await client.close().catch(() => {}); throw new GatewayError('UPSTREAM_UNAVAILABLE', 'The private official MCP sidecar is unavailable.'); }
    this.client = client;
    return client;
  }

  private call(name: string, args: Record<string, unknown>, options: TaskOptions = {}): Promise<CallToolResult> {
    this.diagnostics.count('upstreamCalls');
    return this.diagnostics.span(options.rendering ? 'renderMs' : 'upstreamMs', () => this.upstreamCall(name, args, options));
  }

  private async upstreamCall(name: string, args: Record<string, unknown>, options: TaskOptions = {}): Promise<CallToolResult> {
    const client = await this.upstream();
    if (this.explicit && (name === 'execute_code' || name === 'export_shape')) {
      // A missing session prevents a new dispatch, but says nothing about
      // the earlier edit that this internal save check must confirm.
      if (!this.session && options.saveDeadline !== undefined)
        throw new GatewayError('SAVE_UNCONFIRMED', 'The original plugin disconnected before saving could be confirmed. Inspect read_document before resuming.', true);
      if (!this.session) throw new GatewayError('PLUGIN_UNAVAILABLE', 'The managed session disconnected before dispatch. Reopen the document.');
      args = { ...args, sessionId: this.session.id };
    }
    const remaining = (ms: number) => options.saveDeadline === undefined ? ms :
      Math.max(1, Math.min(ms, options.saveDeadline - Date.now()));
    let result: CallToolResult;
    try {
      result = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }, CallToolResultSchema,
        { timeout: remaining(this.config.timeoutMs), signal:options.previewSignal }));
      if (lostTask(result)) throw new Error('Official plugin task outcome unknown');
      // The official plugin logs execution results to Chromium's console. Its
      // console cache retains returned object graphs even after GC (over 1 GiB
      // for twenty 3,000-shape reads). MCP already captured the result/logs;
      // release only inspector references, preserving plugin storage/history.
      const devtools = this.editor?.devtools;
      if (devtools) await this.diagnostics.span('cleanupMs', () =>
        within(remaining(5000), devtools.send('Runtime.discardConsoleEntries')).catch(() => {}));
    }
    catch {
      // This fixed no-op can only wait for an earlier save. Keep its tab
      // available for a local review instead of discarding in-memory edits.
      if (options.saveDeadline !== undefined)
        throw new GatewayError('SAVE_UNCONFIRMED', 'The native save check did not finish. Inspect read_document before resuming.', true);
      if (options.previewSignal && !this.editor?.pending) {
        // The fixed read cannot edit. Retire a still-running plugin task, but
        // never create a write recovery record for a lost preview alone.
        await this.close(true);
        throw new GatewayError('PREVIEW_TIMEOUT', 'The preview was interrupted. Reopen the page. Split large batches or try a smaller scale.');
      }
      // Only a dispatched mutation can enter rescue. Never replay the script,
      // invoke another plugin task on the busy tab, or infer success from a save.
      const error = new GatewayError('EXECUTION_UNKNOWN',
        'The response was lost or timed out. Changes may be partial. Review read_document and recovery before continuing. Do not replay the script.', true);
      const editor = this.editor;
      try {
        if (options.onTimeout && editor?.ready && !editor.lost && editor.pending) {
          try { await options.onTimeout(error); }
          finally { this.diagnostics.lifecycle(await this.rescue(editor)); }
        }
      } finally {
        // Preserve the unknown write outcome even if browser cleanup has to
        // be retried. The adapter still holds the slot in that case.
        await this.close(true).catch(() => {});
      }
      throw error;
    }
    const failure = persistenceError(result);
    if (failure) {
      if (this.editor) {
        this.editor.file.epoch++;
        if (failure.code === 'SAVE_UNCONFIRMED') this.editor.saveStuck = true;
      }
      throw failure;
    }
    return normalizeUpstreamResult(result);
  }

  private async launch() {
    const login = await this.login?.ensure();
    // Stay in the worker's queue. Never discard a live editor or its pending
    // saves when a different file or client has already renewed the login.
    if (login && this.context && this.generation !== login.generation) await this.close();
    if (this.context && this.browser?.isConnected()) return;
    if (this.browser || this.context) await this.close(true);
    if (!login) {
      const info = await stat(this.config.storageState).catch(() => null);
      if (!info || !info.isFile()) throw new GatewayError('AUTH_REQUIRED', 'Run ./setup login for a managed server, or renew the manual Penpot login.');
      if (process.platform !== 'win32' && (info.mode & 0o077)) throw new GatewayError('INSECURE_SESSION', 'Set the session file permissions to 0600.');
    }
    const browser = await launchChromium({ headless: true,
      // The gateway drains accepted operations before closing browsers. The
      // Playwright defaults would close them immediately on these signals.
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
      // Limit V8's growth between collections without capping editor heap
      // size or changing the canvas, renderer or export resolution.
      args: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding',
        '--js-flags=--heap-growing-percent=20 --max-semi-space-size=8'] }, this.roots);
    try {
      const context = await browser.newContext({ storageState: login?.state ?? this.config.storageState, locale: 'en-US', viewport: { width: 1440, height: 1000 } });
      await this.routeMcp(context);
      this.generation = login?.generation;
      this.browser = browser; this.context = context;
      this.diagnostics.lifecycle('browser_started');
      browser.on('disconnected', () => { if (this.browser === browser && this.editor) this.markLost(this.editor); });
    } catch (error) {
      this.browser = browser;
      await this.close(true);
      throw error;
    }
  }

  private async routeMcp(context: BrowserContext) {
    // Only this browser's MCP socket is relayed; design collaboration sockets remain unchanged.
    await context.routeWebSocket(url => url.host === new URL(this.config.baseUrl).host && url.pathname === this.config.pluginWsPath, route => {
      const target = new URL(this.config.upstreamWs);
      target.searchParams.set('userToken', this.bridgeToken);
      const socket = new WebSocket(target, { maxPayload: 20 * 1024 * 1024, handshakeTimeout: 15_000 });
      this.sockets.add(socket);
      const queue: (string | Buffer)[] = [];
      let queuedBytes = 0;
      let sessionId: string | undefined;
      let firstFrame = this.config.routing !== 'paired';
      route.onMessage(message => {
        // Penpot 2.20 starts with session metadata. Inspect only this small
        // frame, never parse task responses (they can contain entire images).
        if (firstFrame) {
          firstFrame = false;
          if (typeof message === 'string' && message.length <= 65536) {
            try {
              const init = JSON.parse(message);
              const id = init?.session?.sessionId;
              if (init?.type === 'initialize' && typeof id === 'string' && id.length > 0 && id.length <= 128) sessionId = id;
            } catch { /* The sidecar validates the wire protocol. */ }
          }
        }
        if (socket.readyState === WebSocket.OPEN) socket.send(message);
        else if (socket.readyState === WebSocket.CONNECTING) {
          queuedBytes += Buffer.byteLength(message);
          if (queuedBytes > 1024 * 1024) { socket.terminate(); void route.close(); return; }
          queue.push(message);
        }
      });
      socket.on('open', () => { for (const message of queue) socket.send(message); queue.length = 0; });
      socket.on('message', (data, binary) => {
        try {
          const message = binary ? Buffer.from(data as Buffer) : data.toString();
          if (sessionId && typeof message === 'string' && message.length < 1024 && JSON.parse(message).type === 'initialized') {
            if (this.sockets.has(socket)) this.session = { socket, id: sessionId };
            sessionId = undefined;
          }
          route.send(message);
        } catch { socket.close(); }
      });
      socket.on('error', () => { void route.close({ code: 1011, reason: 'Private MCP relay unavailable' }).catch(() => {}); });
      socket.on('close', () => {
        if (this.session?.socket === socket) this.session = undefined;
        this.sockets.delete(socket);
        void route.close().catch(() => {});
      });
      route.onClose(() => socket.close());
    });
  }

  private activate(target: DocumentTarget, mode: Activation = 'verify') {
    return this.diagnostics.span('activationMs', () => this.activateEditor(target, mode));
  }

  private async activateEditor(target: DocumentTarget, mode: Activation) {
    this.observeLoss();
    if (this.editor?.lost) await this.close(true);
    await this.launch();
    const binding = this.binding(target);
    const sameFile = this.editor?.target.fileId === target.fileId;
    if (this.editor?.ready && (this.editor.target.url === target.url || (mode !== 'execute' && sameFile && !target.pageId))) {
      // Both scripts check workspace identity inline. Only the fixed metadata
      // read may be retried when the page or connection needs to be restored.
      if (mode === 'execute' && (!this.explicit || this.session)) return;
      if (mode === 'open' && this.pluginConnected()) {
        const result = await this.describe(target);
        const code = rejectionCode(result);
        if (code !== 'DOCUMENT_CONTEXT_CHANGED' && code !== 'PLUGIN_UNAVAILABLE') return result;
      } else if (await this.matches(target)) return;
    }
    if (this.editor?.ready && sameFile && target.pageId && this.editor.target.url !== target.url) {
      const selected = await this.selectPage(this.editor.target, target);
      if (selected.isError) throw new GatewayError('DOCUMENT_CONTEXT_CHANGED', 'Unable to select this handle\'s page. No user code ran. Use open_page to select the intended page explicitly.');
      return;
    }
    if (this.editor) {
      await this.waitForSave();
      const previous = this.editor;
      this.invalidate?.(previous.target.fileId,'retire');
      this.editor = undefined; await previous.page.close();
      this.pruneFile(previous.target.fileId, previous.file);
      // Closing a page starts an asynchronous WS close handshake. Retire its
      // relay sockets before opening another plugin with this routing token.
      for (const socket of this.sockets) socket.terminate();
      this.sockets.clear();
      this.session = undefined;
    }
    try {
      if (this.config.routing === 'paired') {
        // Retire both ends together. A late close or reconnect from the old
        // page cannot take over the new page's HTTP requests.
        await this.client?.close().catch(() => {});
        this.client = undefined;
        this.bridgeToken = randomBytes(32).toString('hex');
      }
      const page = await this.context!.newPage();
      const editor: Editor = { target, file: binding.file, page, openedAt:performance.now(), ready: false, nativeSave: false, lost: false, lostWrites: false,
        pending: false, saves: new Set(), saveActivity: 0, saveFailed: false, needsSaveCheck: true };
      this.editor = editor;
      page.on('close', () => this.markLost(editor));
      page.on('crash', () => this.markLost(editor));
      editor.devtools = await this.context!.newCDPSession(page);
      this.observeSaves(editor);
      page.setDefaultTimeout(30_000);
      await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      const login = page.locator('input[type="password"]');
      await page.getByTestId('mcp-btn').or(login).first().waitFor({ state: 'visible', timeout: 60_000 });
      if (await login.isVisible()) throw new GatewayError('AUTH_REQUIRED', 'The Penpot session expired. Run ./setup login or renew the manual login.');
      await this.connectPlugin(editor);
      editor.ready = true;
      this.diagnostics.lifecycle('editor_ready', {openedAt:editor.openedAt});
    } catch (error) {
      // A failed editor initialization has dispatched no user code. Roll it
      // back immediately; an unloaded page cannot supply a saved indicator.
      await this.close(true);
      if (error instanceof GatewayError) throw error;
      throw new GatewayError('DOCUMENT_UNAVAILABLE', 'Unable to load the editor. Check the network, file access and MCP integration, then retry.');
    }
  }

  private observeSaves(editor: Editor) {
    const saveUrls = new Set(['api/main/methods/update-file', 'api/rpc/command/update-file']
      .map(path => siteUrl(this.config.baseUrl, path).href));
    const isSave = (request: Request) => {
      const url = new URL(request.url());
      return saveUrls.has(url.origin + url.pathname);
    };
    editor.page.on('request', request => {
      if (!editor.lost && isSave(request)) {
        this.invalidate?.(editor.target.fileId,'save');
        editor.saves.add(request); editor.saveActivity++;
        editor.needsSaveCheck = true; editor.pending = true;
      }
    });
    // An overlapping successful response can belong to an older edit. Only
    // a request started after the failure can establish a successful retry.
    let inFlightAtFailure: WeakSet<Request> | undefined;
    const failed = () => {
      editor.saveFailed = true;
      inFlightAtFailure = new WeakSet(editor.saves);
    };
    editor.page.on('response', response => {
      const request = response.request();
      if (!editor.saves.has(request)) return;
      if (!response.ok()) failed();
      else if (editor.saveFailed && !inFlightAtFailure?.has(request)) {
        editor.saveFailed = false;
        inFlightAtFailure = undefined;
      }
    });
    editor.page.on('requestfinished', request => { if (editor.saves.delete(request)) editor.saveActivity++; });
    editor.page.on('requestfailed', request => { if (editor.saves.delete(request)) { editor.saveActivity++; failed(); } });
  }

  private async connectPlugin(editor: Editor) {
    // The toolbar can briefly show connected and then reset during loading.
    // Treat the plugin identity response as readiness, not one UI snapshot.
    // Poll only this fixed read; user code is never replayed.
    const button = editor.page.getByTestId('mcp-btn');
    const action = editor.page.getByRole('menuitem').filter({ hasText: /^(Connect(?: here)?|連線|在此連線|连接|在此连接|Conectar)$/i }).first();
    const until = Date.now() + 60_000;
    let lastConnect = 0;
    do {
      if (await this.matches(editor.target)) return;
      this.diagnostics.count('connectionProbeRetries');
      if (Date.now() - lastConnect >= 5000) {
        try {
          await button.evaluate(el => {
            if (!el.querySelector('[class*="__connected"]') && el.getAttribute('aria-pressed') !== 'true') (el as HTMLElement).click();
          });
          if (await action.isVisible()) {
            await action.click({ timeout: 1000 });
            lastConnect = Date.now();
            await editor.page.keyboard.press('Escape');
          }
        } catch { /* UI can remount while the editor initializes. */ }
      }
      await new Promise(r => setTimeout(r, 300));
    } while (Date.now() < until);
    if (this.explicit && !this.session) throw new GatewayError('PLUGIN_UNAVAILABLE',
      'No plugin session was established. Check MCP integration and match PENPOT_MCP_IMAGE to the site plugin version.');
    throw new GatewayError('CONTEXT_MISMATCH', 'The plugin did not confirm the requested file and page. No edit was dispatched.');
  }

  private pluginConnected() {
    return (!this.explicit || !!this.session) && (this.config.routing !== 'paired' || this.sockets.size > 0);
  }

  private async matches(target: DocumentTarget) {
    await this.upstream();
    if (!this.pluginConnected()) return false;
    const session = this.session;
    const result = await this.call('execute_code', { code: `return {
      fileId: penpot.currentFile?.id, pageId: penpot.currentPage?.id,
      ready: typeof penpotMgmt==="undefined" || !penpotMgmt || penpotMgmt.workspace.status==="ready",
      version:penpot.version, nativeSave: typeof penpot.waitForSave==="function"
    };` });
    // The relay can disconnect while Chromium discards the console entries.
    if (result.isError || (this.explicit && session !== this.session)) return false;
    const text = result.content.find(c => c.type === 'text');
    if (text?.type!=='text') return false;
    let data;
    try { data=JSON.parse(text.text).result; } catch { return false; }
    if (!data?.ready || data.fileId !== target.fileId || (target.pageId && data.pageId !== target.pageId)) return false;
    this.checkSaveSupport(data.version, data.nativeSave);
    return true;
  }

  private checkSaveSupport(version: unknown, waitForSave: unknown) {
    const native = this.sessionRequired && waitForSave === true;
    if (!native && !/^2\.18\./.test(String(version)))
      throw new GatewayError('PLUGIN_INCOMPATIBLE','Cannot verify native save support. Check the Penpot and MCP versions. Saved reads are still available.');
    if (this.editor) this.editor.nativeSave = native;
  }

  private async waitForSave(mode: SaveCheck = 'passive') {
    const editor = this.editor;
    if (!editor) return;
    const deadline = Date.now() + Math.min(typeof mode === 'number' ? mode : saveWaitMs, editor.saveStuck ? saveRecheckMs : saveWaitMs);
    try {
      await this.diagnostics.span('saveMs', () => this.confirmSave(editor, deadline, mode));
      editor.saveStuck = false;
    } catch (error) {
      if (error instanceof GatewayError && error.code === 'SAVE_UNCONFIRMED') editor.saveStuck = true;
      throw error;
    }
  }

  private async confirmSave(editor: Editor, deadline: number, mode: SaveCheck) {
    this.observeLoss();
    if (editor.lost && editor.lostWrites) throw new GatewayError('SAVE_UNCONFIRMED', 'The browser was lost before saving could be confirmed. Use read_document and review any pending recovery.', true);
    if (editor.lost || !editor.ready) return;
    if (editor.nativeSave) {
      if (!editor.saveStuck && !editor.pending && !editor.saves.size && !editor.saveFailed) {
        // A fresh tab starts with needsSaveCheck set, even if it lost its
        // session after the identity probe and never received a script.
        if (!editor.needsSaveCheck || (this.explicit && !this.session && !editor.saveActivity)) return;
      }
      // A thrown script can have made edits before skipping the official
      // handler's final await. Only a fresh successful, same-workspace
      // no-op can supply that missing native save barrier.
      const result = await this.checkedCall(editor.target, 'return true;', 'page', {saveDeadline:deadline});
      this.observeLoss();
      if (!result.isError && editor === this.editor && !editor.lost && !editor.needsSaveCheck &&
          !editor.saves.size && !editor.saveFailed) return;
      throw new GatewayError('SAVE_UNCONFIRMED', 'Penpot did not confirm saving in the original editor. Inspect the saved version before editing.', true);
    }
    return this.confirmLegacySave(editor, deadline, mode);
  }

  private pageState(editor: Editor, deadline: number, mode: SaveCheck | 'rescue', prompt = false) {
    // Penpot can rewrite a hash URL to ?screen=workspace. Use the same
    // origin, subpath and file validation as open, then guard against a
    // navigation between the Playwright check and every sample, even after blur.
    const url = editor.page.url();
    const current = parseDocument(url, this.config.baseUrl);
    if (current.fileId !== editor.target.fileId ||
        (mode === 'explicit' && editor.target.pageId && current.pageId !== editor.target.pageId))
      throw new GatewayError('DOCUMENT_CONTEXT_CHANGED', 'The original workspace is no longer active.');
    return within(deadline - Date.now(), editor.page.evaluate(({url, prompt, deadline}) => {
      if (location.href !== url) throw Error('Workspace changed during save');
      const buffered = window.onbeforeunload != null;
      // A renderer can resume after the local Playwright deadline has expired.
      if (prompt && buffered && Date.now() < deadline) window.dispatchEvent(new Event('blur'));
      return {saved: !!document.querySelector('[class*="__saved-status"]'), buffered};
    }, {url, prompt, deadline}));
  }

  private async rescue(editor: Editor): Promise<'rescue_save_observed' | 'rescue_no_pending' | 'rescue_unconfirmed'> {
    const deadline = Date.now() + 45_000;
    const before = editor.saveActivity;
    try {
      // Penpot sends buffered edits on blur. If nothing was pending, retire
      // immediately so a delayed script has as little time as possible to run.
      let state = await this.pageState(editor, deadline, 'rescue', true);
      if (!state.buffered && !editor.saves.size && before === editor.saveActivity)
        return state.saved && !editor.saveFailed ? 'rescue_no_pending' : 'rescue_unconfirmed';
      while (Date.now() < deadline && !editor.lost && editor === this.editor) {
        if (!editor.saves.size && editor.saveFailed) break;
        if (editor.saveActivity > before && !editor.saves.size && !state.buffered && state.saved)
          return 'rescue_save_observed';
        await new Promise(resolve => setTimeout(resolve, 75));
        if (Date.now() >= deadline) break;
        state = await this.pageState(editor, deadline, 'rescue');
      }
    } catch { /* A lost page cannot flush. The journal remains suspended. */ }
    return 'rescue_unconfirmed';
  }

  private async confirmLegacySave(editor: Editor, deadline: number, mode: SaveCheck) {
    // A previous request can complete while newer edits remain buffered.
    // Always inspect the leave-page guard, even after an earlier clean flush.
    let stable = 0, last = Date.now(), activity = editor.saveActivity, wasClean = false;
    let bufferedSince: number | undefined, prompted = false;
    // A previous writer may have used nearly all the read budget. A fresh
    // tab still needs its full stable interval, even if it has never edited.
    let idleRead = typeof mode === 'number' && !editor.pending && !editor.saveStuck && !activity;
    try {
      while (Date.now() < deadline) {
        // Continuous layout can keep resetting Penpot 2.18's debounce.
        // Prompt the original tab once. Only the normal quiet period confirms it.
        const prompt = mode === 'explicit' && !prompted && bufferedSince !== undefined &&
          Date.now() - bufferedSince >= legacyFlushMs && !editor.saves.size && !editor.saveFailed;
        const before = editor.saveActivity;
        const state = await this.pageState(editor, deadline, mode, prompt);
        if (prompt && state.buffered) {
          prompted = true;
          editor.promptActivity = before;
        }
        const now = Date.now();
        this.observeLoss();
        if (editor.lost || this.editor !== editor) break;
        bufferedSince = state.buffered ? bufferedSince ?? now : undefined;
        if (!state.saved || state.buffered || editor.saves.size || editor.saveFailed ||
            editor.promptActivity === editor.saveActivity || activity !== editor.saveActivity) {
          idleRead = false;
          stable = 0;
          wasClean = false;
          editor.needsSaveCheck = true;
          if (state.buffered) editor.pending = true;
        } else if (now < deadline) {
          // An unresponsive renderer cannot advance its debounce timers.
          if (wasClean) stable += Math.min(100, now - last);
          wasClean = true;
          if ((!editor.needsSaveCheck && !editor.pending) || stable >= legacyStableMs) {
            editor.needsSaveCheck = false;
            editor.pending = false;
            return;
          }
          // No amount of further polling can complete the stable interval.
          if (idleRead && deadline - now <= legacyStableMs - stable) break;
        }
        last = now;
        activity = editor.saveActivity;
        if (now < deadline) await new Promise(r => setTimeout(r, Math.min(50, deadline - now)));
      }
    } catch (error) {
      // A short read budget can expire mid-probe on a healthy idle tab.
      // A real evaluation failure or browser loss still requires review.
      this.observeLoss();
      if (!(error instanceof LocalTimeout) || deadline - last > legacyStableMs - stable) idleRead = false;
    }
    if (idleRead && editor === this.editor && !editor.lost && !editor.pending && !editor.saveFailed && !editor.saves.size && !editor.saveActivity)
      throw new GatewayError('READ_TIMEOUT', 'The read deadline expired while checking an idle editor. Try reading again.');
    throw new GatewayError('SAVE_UNCONFIRMED', 'Penpot has not confirmed saving. Inspect read_document and review any pending recovery. Do not replay the edit.', true);
  }

  private describe(target: DocumentTarget) {
    return this.checkedCall(target, `return {
      version: penpot.version, fileId: penpot.currentFile.id, fileName: penpot.currentFile.name,
      pageId: penpot.currentPage.id, pages: penpotUtils.getPages(),
      capabilities: { management: typeof penpotMgmt!=="undefined" && !!penpotMgmt,
        waitForSave: typeof penpot.waitForSave==="function", features: penpot.currentFile.features ?? null }
    };`, 'describe');
  }

  async open(target: DocumentTarget) {
    const result = await this.activate(target, 'open') ?? await this.describe(target);
    const binding = this.binding(target);
    return binding.epoch === binding.file.epoch ? result : { ...result, _meta: { ...result._meta, saveState: 'unknown' } };
  }

  private async checkedCall(target: DocumentTarget, code: string, mode: 'page' | 'file' | 'describe' = 'page', options: TaskOptions = {}) {
    const checkPage = mode !== 'file';
    const marker = randomUUID();
    const expected = { fileId: target.fileId, pageId: checkPage ? target.pageId ?? null : null };
    const wrongFile = `(typeof penpotMgmt!=="undefined" && penpotMgmt && penpotMgmt.workspace.status!=="ready") || penpot.currentFile?.id!==${JSON.stringify(target.fileId)}`;
    const wrongPage = checkPage && target.pageId ? ` || penpot.currentPage?.id!==${JSON.stringify(target.pageId)}` : '';
    const mismatch = `{gatewayContext:${JSON.stringify(marker)},actual:{fileId:penpot.currentFile?.id??null,pageId:penpot.currentPage?.id??null}}`;
    // A global plugin can leave the workspace during a script. In that case
    // the official handler may skip its save wait. Never acknowledge that edit.
    const sent = performance.now();
    const response = await this.call('execute_code', { code: `if(${wrongFile}${wrongPage}) return ${mismatch};
const gatewayStart = Date.now(), gatewayWait = gatewayStart - ${Date.now()};
const gatewayValue = await (async()=>{
${code}
})();
if(${wrongFile}) return {...${mismatch},afterExecution:true};
const gatewayDuration = Date.now() - gatewayStart;
if ((gatewayWait >= ${slowStartMs} || gatewayDuration >= ${slowStartMs}) && !(gatewayValue instanceof Uint8Array))
  return {gatewayTiming:${JSON.stringify(marker)},waitMs:gatewayWait,scriptMs:gatewayDuration,value:gatewayValue};
return gatewayValue;` }, options);
    const decoded = decodePluginResult(response, marker, performance.now() - sent);
    if (!decoded) return response;
    const {mismatch: failure, timing} = decoded;
    if (failure) {
      if (failure.afterExecution) {
        await this.close(true).catch(() => {});
        throw new GatewayError('EXECUTION_UNKNOWN', 'The script left its workspace. Use read_document to check affected files and review any pending recovery. Use open_document to change files.', true);
      }
      const error = new GatewayError('DOCUMENT_CONTEXT_CHANGED',
        'No user code from this call ran. The editor no longer matches this handle. Use open_page(documentHandle, pageId) to select a page explicitly, or open_document with the intended editor URL for a new handle.', false,
        { expected, actual: failure.actual });
      return { content: [{ type: 'text' as const, text: JSON.stringify(publicError(error)) }], isError: true };
    }
    let {result} = decoded;
    if (timing && this.editor?.ready && !this.editor.lost && !result.isError) {
      const stalled = timing.waitMs >= slowStartMs;
      this.diagnostics.lifecycle(stalled ? 'editor_stalled' : 'slow_script', {...timing, openedAt:this.editor.openedAt});
      if (stalled) {
        this.editor.stalled = true;
        result = {...result, _meta:{...result._meta, editorStalled:true}};
      }
    }
    if (mode === 'describe' && !result.isError) {
      const body = result.content.find(item => item.type === 'text');
      const info = body?.type === 'text' && JSON.parse(body.text).result;
      if (!info?.pageId || info.fileId !== target.fileId || (target.pageId && info.pageId !== target.pageId))
        throw new GatewayError('CONTEXT_MISMATCH', 'The editor did not confirm the requested file and page.');
      this.checkSaveSupport(info.version, info.capabilities?.waitForSave);
      // Bind an unqualified URL to the actual page, including after eviction.
      if (!target.pageId) Object.assign(target, targetPage(target, info.pageId));
    }
    // The 2.20 integrated plugin awaits waitForSave after successful code
    // in a ready workspace, even for deferred calls. A thrown script skips
    // that wait and may have changed the file. Keep the fallback in that case.
    const editor = this.editor;
    if (editor?.nativeSave && !result.isError && !editor.lost && !editor.saves.size && !editor.saveFailed) {
      editor.needsSaveCheck = false;
      editor.pending = false;
    }
    return result;
  }

  async openPage(source: DocumentTarget, target: DocumentTarget) {
    if (source.fileId !== target.fileId || !target.pageId) throw new GatewayError('INVALID_PAGE', 'Select a page in the same file.');
    this.assertCertain(source);
    // The explicit destination supersedes the source handle's page. An older
    // handle in this file should not force a reload of its original page first.
    if (this.login && this.editor?.ready && !this.editor.lost) await this.launch();
    if (!this.editor?.ready || this.editor.lost || this.editor.target.fileId !== source.fileId) await this.activate(source, 'execute');
    this.assertCertain(source);
    const result = await this.selectPage(source, target);
    this.assertCertain(source);
    return result;
  }

  private async selectPage(source: DocumentTarget, target: DocumentTarget) {
    await this.waitForSave();
    const missing = randomUUID();
    const result = await this.checkedCall(source, `const id=${JSON.stringify(target.pageId)};
if(!penpotUtils.getPages().some(p=>p.id===id))return {missingPage:${JSON.stringify(missing)}};
await penpot.openPage(penpotUtils.getPageById(id));
return {fileId:penpot.currentFile.id,pageId:penpot.currentPage.id,pages:penpotUtils.getPages()};`, 'file');
    if (result.isError) return result;
    const text = result.content.find(item => item.type === 'text');
    const value = text?.type === 'text' ? JSON.parse(text.text).result : undefined;
    if (value?.missingPage === missing) throw new GatewayError('PAGE_NOT_FOUND', 'The requested page is not in this file. Inspect the page list before opening it.');
    if (value?.fileId !== target.fileId || value?.pageId !== target.pageId) throw new GatewayError('DOCUMENT_CONTEXT_CHANGED', 'The requested page did not become active. Open the intended editor URL before editing.');
    this.binding(target);
    this.editor!.target = target;
    this.diagnostics.lifecycle('page_selected');
    return result;
  }

  async prepareExecution(target: DocumentTarget) {
    this.assertCertain(target);
    if (this.editor?.saveStuck) await this.waitForSave();
    await this.activate(target, 'execute');
    this.assertCertain(target);
  }

  async execute(target: DocumentTarget, code: string, save: SaveMode = 'wait', onTimeout: OnTimeout = async () => {}, onConfirm?: OnConfirm) {
    await this.prepareExecution(target);
    const editor = this.editor!;
    const previous = { pending:editor.pending, needsSaveCheck:editor.needsSaveCheck };
    const activity = editor.saveActivity;
    editor.needsSaveCheck = true; editor.pending = true;
    let result: CallToolResult;
    try { result = await this.checkedCall(target, code, 'page', {onTimeout}); }
    catch (error) {
      if (error instanceof GatewayError && error.code === 'PLUGIN_UNAVAILABLE' && editor.saveActivity === activity)
        Object.assign(editor, previous);
      // The native wait can reject now and attach affected IDs only to the
      // next response. Ask once on the original tab without replaying code.
      if (error instanceof GatewayError && error.code === 'CHANGES_ROLLED_BACK' && !error.details &&
          editor.nativeSave && editor === this.editor && !editor.lost) {
        try { await this.checkedCall(target, 'return true;'); }
        catch (notice) {
          if (notice instanceof GatewayError && notice.code === error.code && notice.details) throw notice;
        }
      }
      throw error;
    }
    const rejection = rejectionCode(result);
    if (rejection === 'PLUGIN_UNAVAILABLE' || rejection === 'BUSY' || rejection === 'DOCUMENT_CONTEXT_CHANGED') {
      if (editor.saveActivity === activity) Object.assign(editor, previous);
      // The server refused before dispatch. Do not run a second call or
      // attempt to correct ambiguity by choosing another session.
      if (rejection === 'PLUGIN_UNAVAILABLE' && !editor.pending && !editor.saves.size && !editor.saveFailed)
        await this.close(true);
      return result;
    }
    // Tool errors can follow partial edits, so also wait for pending saves on errors.
    if (save === 'wait' || (editor.nativeSave && result.isError)) {
      const stop = !result.isError && (editor.pending || editor.needsSaveCheck) ? onConfirm?.(result) : undefined;
      try { await this.waitForSave(result.isError ? 'passive' : 'explicit'); }
      finally { stop?.(); }
    }
    this.assertCertain(target);
    const confirmed = !result.isError && !this.editor?.pending && !this.editor?.needsSaveCheck;
    return { ...result, _meta: { ...result._meta, saveState: confirmed ? 'confirmed' : 'not_confirmed' } };
  }

  async flush(target: DocumentTarget): Promise<CallToolResult> {
    this.assertCertain(target);
    // A legacy save check is file-wide. The modern plugin still needs its
    // native workspace check even after a previously clean execution.
    if (!this.editor?.ready || this.editor.nativeSave || this.editor.lost || this.editor.target.fileId !== target.fileId)
      await this.activate(target);
    this.assertCertain(target);
    await this.waitForSave('explicit');
    this.assertCertain(target);
    return { content: [{ type: 'text', text: JSON.stringify({ fileId: target.fileId, saved: true }) }] };
  }

  async flushPending(limitMs?: number) {
    this.observeLoss();
    if (this.editor?.lost) await this.close();
    else await this.waitForSave(limitMs);
  }

  async preview(target: DocumentTarget, ids: string[], signal: AbortSignal, options: PreviewOptions) {
    const active = this.editor?.ready && this.editor.target.url === target.url ? this.editor : undefined;
    await this.prepareExecution(target);
    if (signal.aborted) throw new GatewayError('CANCELLED', 'Preview cancelled before export.');
    // Penpot 2.20 waits 200 ms before shape.export. On a warm page the
    // layout can settle while we check the saved version, after prior saves.
    // A newly activated page or legacy editor still gets the full wait.
    const elapsed = active?.nativeSave && active === this.editor ? performance.now() - options.startedAt : 0;
    const wait = Math.max(0, previewLayoutMs - Math.floor(elapsed));
    const code = previewCode(ids, target.pageId!, this.config.previewConcurrency, options.scale, wait);
    // The MCP SDK leaves its abort listener attached after a response. Isolate
    // that listener so the batch deadline cannot retain a completed PNG payload
    // or send a late cancellation for an already finished tool call.
    const request = new AbortController();
    const cancel = () => request.abort(signal.reason);
    signal.addEventListener('abort', cancel, {once:true});
    try {
      const result = await this.checkedCall(target, code, 'page', {previewSignal:request.signal, rendering:ids.length > 0});
      this.assertCertain(target);
      return result;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  async exportShape(target: DocumentTarget, args: ExportOptions) {
    await this.activate(target);
    return this.call('export_shape', { ...args, mode: args.mode || 'shape' });
  }

  async documentation(name: 'high_level_overview' | 'penpot_api_info', args: Record<string, unknown>) { return this.call(name, args); }

  close(force = false) {
    return this.diagnostics.span('cleanupMs', () => this.closeResources(force));
  }

  private async closeResources(force: boolean) {
    let saveError: unknown;
    if (!force) {
      try { await this.waitForSave(); }
      catch (error) {
        this.observeLoss();
        // Keep a live editor with unsaved work. A lost editor cannot recover
        // those writes, so release its resources while still reporting failure.
        if (!this.editor?.lost) throw error;
        saveError = error;
      }
    }
    const editor = this.editor;
    // A timed-out browser still owns its slot. Retain only the original
    // closure metadata across retries, never the page or its responses.
    if (this.browser) this.closing ??= this.diagnostics.browserClosure(force, editor);
    if (editor && force) this.markLost(editor);
    if (editor) this.invalidate?.(editor.target.fileId,'retire');
    this.editor = undefined;
    if (editor) this.pruneFile(editor.target.fileId, editor.file);
    const context = this.context; this.context = undefined;
    const browser = this.browser;
    const client = this.client; this.client = undefined;
    this.session = undefined;
    // Playwright close calls have no default timeout. Once saving is resolved,
    // a frozen context must not prevent browser and relay cleanup.
    const finish = (task: Promise<void>) => within(10_000, task).catch(() => {});
    if (context) await finish(context.close());
    for (const socket of this.sockets) socket.terminate();
    this.sockets.clear();
    // Keep ownership on timeout. launch() must finish this close before
    // it can allocate a replacement, and the pool cannot reuse the slot.
    // An earlier timed-out close may already have finished in the meantime.
    const closed = browser?.isConnected() && within(10_000, browser.close()).then(() => true, () => false);
    if (client) await finish(client.close());
    if (browser && (await closed || !browser.isConnected())) {
      this.browser = undefined;
      this.diagnostics.lifecycle('browser_closed', this.closing);
      this.closing = undefined;
    }
    if (saveError) throw saveError;
    if (this.browser) throw new GatewayError('BROWSER_CLOSE_FAILED', 'The previous browser is still closing. Wait before retrying.');
  }
}
