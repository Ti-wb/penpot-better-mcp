# Architecture and diagnostics

**English** | [繁體中文](architecture.zh-TW.md) | [README](../README.md)

```mermaid
flowchart LR
  C[MCP clients] --> G[Gateway / document handles]
  G --> Q1[File A queue]
  G --> Q2[File B queue]
  Q1 --> A[Per-file DesignAdapter / bounded browser pool]
  Q2 --> A
  A --> U[Private official MCP sidecar]
  U <--> R[WebSocket relay]
  R <--> P[Headless Chromium / official Plugin]
  P --> B[Penpot backend / signed-in session]
  Q1 --> D[BackendReader / saved JSON and ETag cache]
  G -->|list_documents| D
  Q2 --> D
  D --> B
```

## Scheduling and connections

- Workers are keyed by normalized file ID. Pages, team URL variants, and UUID casing for one file share a queue. Each file has its own adapter, browser, context, editor, and MCP routing token.
- The pool defaults to two browsers and reclaims only idle workers after confirming saves. There are at most 32 accepted operations per file, 128 globally, and 128 handles, including reservations during opening. API documentation, `list_documents` and `read_document` requests do not allocate a browser. Saved reads use the same file queue and flush pending writes; they do not consume a new browser slot.
- Playwright relays only the site’s `mcp/ws` under its configured base path. Collaboration and backend requests retain Penpot authentication. New guided installs select `PENPOT_MCP_ROUTING=paired` for the pinned private `--multi-user` sidecar. A fresh random HTTP/WebSocket token per editor lets the official server select its sole session. A second session causes refusal, with no replay. In this mode the relay does not parse handshake frames. Use `explicit` (the manual default) for other servers. It passes the acknowledged `sessionId` when supported. Legacy 2.18 uses token pairing alone.
- Sidecar tokens pair connections; they do not authorize users. Sidecar ports remain private. A gateway's bearer token or stdio process represents one trusted identity; document handles do not add an authorization boundary.

## Saving and recovery

`execute_code` checks file/page identity in the script dispatch, avoiding an extra warm-path RPC; exports check separately. Page handles switch through the Plugin and reuse the editor. If a script navigates away, the next mismatched script is rejected before execution.

The 2.20 Plugin awaits `waitForSave` on successful scripts in a ready workspace. When no `update-file` request is unfinished or failed, the gateway can return `_meta.saveState=confirmed` immediately, even in `deferred` mode. After a thrown script a guarded no-op in the original workspace lets the official handler perform its native wait. Only legacy builds use the 750 ms stable UI indicator. Use `flush_document` for unconfirmed work.

Leaving the file during a script triggers `EXECUTION_UNKNOWN`. Upstream rollback notices, including those on internal identity probes, surface as `CHANGES_ROLLED_BACK` and invalidate old handles for execution and save confirmation.

Page changes, close, and reclamation confirm saves first. Unconfirmed saves retain a live editor; a lost editor releases resources but still reports `SAVE_UNCONFIRMED`. Browser/page loss or timeout during unconfirmed work invalidates old handles for execution and flush. Fresh handles allow readback without resolving the old write's uncertainty. Dispatched code is never automatically replayed; a timeout terminates the old browser to prevent late edits.

Initialization failures release incomplete resources; failed idle reclamation retries on the next idle cycle. Shutdown drains accepted work and saves before closing transports. Failure keeps the recovery endpoint available and retries every 5 seconds; Compose allows 5 minutes before a forced stop. Handles exist only in the gateway process and expire on restart.

The adapter clears inspector references with `Runtime.discardConsoleEntries` after plugin results, preserving MCP logs and Plugin storage without forcing GC. See [performance](performance.md) for measurement guidance and the [agent guide](agent-guide.md) for recovery steps.

## Diagnostic logs

Each operation emits a JSON line to stderr; stdio stdout is reserved for MCP. `PENPOT_DIAGNOSTICS=false` disables routine logs. Compose rotates Docker `local` logs at 10 MB, retaining up to 3 files; native processes need host-managed rotation. Logs omit URLs, file/page IDs, handles, code, result contents, accounts, and credentials.

| `event=request` field | Meaning |
|---|---|
| `requestId`, `workerId` | Random correlation IDs, not document IDs |
| `operation`, `outcome`, `errorCode` | Operation, result, and safe error category; no raw exceptions |
| `queueMs`, `queuedAhead` | Same-file queue wait and pending work on arrival |
| `workerWaitMs` | Waiting for browser capacity or reclamation |
| `activationMs` | Initialization/page switching, excluding nested upstream, save, and cleanup time |
| `upstreamMs`, `upstreamCalls` | MCP round-trip time/count, including serialization, network, Plugin execution and native saving |
| `backendMs`, `backendCalls`, `cacheRevalidations` | List and file HTTP/decode time, request count and validated 304 hits |
| `saveMs`, `cleanupMs` | Save confirmation and resource cleanup, without double-counting cleanup |
| `totalMs` | Includes queue time; excludes frontend HTTP transport and agent thinking |
| `responseContentBytes` | UTF-8 size of content text/base64, not total wire size |
| `connectionProbeRetries` | Read-only connection probes, not write retries |

Phases do not double-count time. `BUSY` is logged before queue admission; HTTP authentication/schema failures are outside these operation logs. Lifecycle events (`browser_started`, `editor_ready`, `page_selected`, `editor_lost`, `browser_closed`) include Node RSS, excluding Chromium. `idle_reclaim` and `worker_eviction` identify reclamation; only unexpected losses emit `editor_lost`.

Shutdown failures always log `shutdown_failed`, `errorCode`, and `retryMs`, even with routine logging disabled. `test:diagnostics` measures logging overhead.

## Authorization and future extensions

Login saves only Playwright storageState with file mode `0600`, excluded from Git, images, and logs. Automatic SSO/MFA session renewal is not implemented. JavaScript execution is trusted code under one account, without tenant isolation; viewer links cannot gain editor permissions through the gateway.

`DesignAdapter` exposes open, execute, save, export, and reclamation without Playwright types. `BackendReader` uses scoped session cookies, fixed-origin HTTP requests, and permission-aware ETag validation for cached files. Dashboard lists always use fresh responses. It retains at most four serialized files / 32 MiB, with at most two concurrent reads and no stale fallback. The [browserless read guide](browserless-reads.md) explains data and compatibility boundaries. Multiple users additionally require identity-to-worker mapping, isolated sessions, and quotas.

For upgrades, compare the official 2.20.0 [session routing](https://github.com/penpot/penpot/blob/2.20.0/mcp/packages/server/src/PluginBridge.ts), [native save handling](https://github.com/penpot/penpot/blob/2.20.0/mcp/packages/plugin/src/task-handlers/ExecuteCodeTaskHandler.ts) and [rollback notices](https://github.com/penpot/penpot/blob/2.20.0/mcp/packages/server/src/RollbackNotices.ts). Run [integration tests](testing.md) against the matching release.
