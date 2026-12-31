# Architecture and diagnostics

**English** · [繁體中文](architecture.zh-TW.md) · [README](../README.md)

```mermaid
flowchart LR
  C[MCP clients] -->|HTTP| G[Gateway]
  S[setup connect] -->|HTTP| G
  A[Local operator] -->|Unix socket| G
  G --> Q[One FIFO per file]
  G -->|Discovery| D[BackendReader]
  Q -->|Saved state and PNG fills| D
  Q -->|apply_changes| T[Batch validation]
  T -->|Eligible direct edits| D
  T -->|Browser| W
  Q --> J[Local recovery journal]
  Q --> W[Bounded browser pool]
  W --> U[Private official MCP]
  U <--> R[WebSocket relay]
  R <--> P[Managed editor and Plugin]
  P --> B[Penpot site]
  D --> B
```

## Access and routing

- Each installation uses one configured site and one signed-in account. The Linux wizard creates a private session and per-client credentials. HTTP authenticates every request against the active policy, site and session fingerprint. Read-only handlers omit all editor tools. Downgrading access drains accepted work and retires affected editors.
- `./setup connect` bridges SDK stdio to the same loopback HTTP process. Compose locks the recovery directory with `flock`. This protects one installation. Separately deployed gateways do not coordinate. The manual single-token workflow grants full editing.
- Profiles use HTTPS except for loopback test sites. The editor, backend and Plugin relay share the site subpath. Routing rejects viewer links, conflicting IDs and other sites. An unqualified page becomes bound to the actual page on open. Handles remain page-specific through eviction.
- Guided installs select `PENPOT_MCP_ROUTING=paired` with the pinned private official `--multi-user` server. Each new managed tab gets a fresh HTTP and WebSocket pairing token. The relay forwards only the site's MCP socket without parsing the handshake. The official server selects a sole session or refuses dispatch. These tokens are internal routing data. Keep sidecar ports private.
- Manual deployments default to `explicit`. The relay obtains the acknowledged `sessionId` when supported. The legacy 2.18 service uses token pairing. Collaboration traffic continues to Penpot.

## Batch routing

`apply_changes` drains pending changes inside the file queue, refreshes permissions and file data, then picks one route. Direct submission requires eligible layer properties, independent rectangles, fixed boards or a new single-line Flex layout on file format 67, with no managed editor for the file and a policy that permits it. The planner checks parent links and predicts bounds before creating objects. Direct readback also checks all fields of the changed objects and affected parents, including stored paint order. A single `update-file` must acknowledge the correct session, file and revision. The plugin route rechecks the snapshot after acquiring and preparing the browser. Both routes journal intent before dispatch and verify saved fields before clearing it. See [batch edits](agent-guide.md#batch-edits).

## Scheduling and resources

A normalized file ID selects one queue for all pages and credentials. Each credential and file pair owns its editor, handles and Plugin storage. A credential handoff confirms pending saves first. The default pool admits two independent browsers. Saved reads share the queue, preserve the idle deadline and need no additional browser. The reader revalidates with Penpot on every request. See [read limits](browserless-reads.md).

Only idle editors can be evicted. The ten-minute timer retries a failed close next cycle. With under 512 MiB available according to Node, a cold admission first tries idle reclamation and can return `MEMORY_PRESSURE`. Browser count cannot bound per-file RAM. After each Plugin response, clearing inspector references preserves MCP logs and Plugin storage without forcing garbage collection. See [performance](performance.md).

After a stall, page loss or failed cleanup, the worker finishes closing its browser and checks memory again in the same slot. If pressure persists, the empty slot is released and the handles survive. After saving or an approved discard, context cleanup gets 10 seconds, then browser and client cleanup run together with 10 seconds each. If the browser remains connected after a failed close, the worker keeps its slot and returns `BROWSER_CLOSE_FAILED`. A replacement must wait for retirement to succeed.

The gateway accepts 32 operations per file, 128 globally and up to 128 handles including opening reservations. HTTP bodies are limited to 1 MiB and scripts to 100,000 characters. `PENPOT_TIMEOUT_MS` (120000 by default) limits queue waits and individual upstream calls separately. A waiting job that times out or is cancelled leaves the queue without dispatch. A requested close, an earlier save or an already dispatched mutation still runs to completion. A versioned edit waits for previous saves, prepares the correct page and checks the snapshot immediately before dispatch. The script checks context in the same call. Exports check separately.

`PENPOT_SAVE_REPLY_MS` targets a reply after 55,000 ms by default, capped by `PENPOT_TIMEOUT_MS`. Time includes queueing. Only a successful script awaiting save confirmation or a submitted batch awaiting verification can return `SAVE_PENDING`. A running plugin or backend call can still exceed the target. The original job retains its queue slot, editor and write intent through verification, even after disconnect. Diagnostics emit `save_pending` at the early reply and the final operation outcome separately.

Unused handles expire after `PENPOT_HANDLE_TTL_MS` (default one hour, checked at least once per minute). At capacity a successful open can replace the least recently used handle idle for `PENPOT_IDLE_MS` (default ten minutes). Queued and running operations pin their handles. A cancelled open does not publish a handle. Closing an empty worker still checks saves. Browser reclamation alone leaves valid handles reusable.

`scope:"management"` blocks new calls, drains prior work and saves, runs the authorized script, then clears all handles and caches even if a browser fails to close. In that case the original result carries `_meta.cleanupError` with `BROWSER_CLOSE_FAILED`. Never replay the script for this warning. Script and save errors take precedence over cleanup warnings. A pending recovery blocks this operation. Arbitrary JavaScript must be trusted to declare this scope. The scheduler cannot enforce a cross-system transaction or limit `penpotMgmt` to one file.

## Saving and review

1. Before dispatch, a private intent record is created in `.state/recovery` under a hash of site and file ID. It stores a random ID, timestamp and reason. Crashes can leave a conservative hold even if the script never ran.
2. In a ready 2.20 workspace, the official Plugin waits for `waitForSave` even with deferred calls. A successful response with no unresolved or failed save request can confirm the edit. On a thrown script, a guarded no-op in the original editor can supply the native wait. A failed script stays failed. On 2.18 every sample checks the original workspace and its unsaved-change guard. A pending edit needs 750 ms of stability from the first clean sample. A failed save requires a successful request started after the failure. During a successful script’s explicit save wait or `flush_document`, 4.5 seconds of continuous buffering can trigger one blur on the matching 2.18 workspace if no save is pending or failed. A prompt must be followed by save activity and the same confirmation checks. Reads and automatic cleanup never trigger this prompt.
3. After a dispatched script times out, the gateway records the hold and replies with `EXECUTION_UNKNOWN`. The original operation keeps its browser and file queue while it tries for up to 45 seconds to flush buffered edits before retiring the editor. A save can contain only part of the script. The diagnostic events `rescue_save_observed`, `rescue_no_pending` and `rescue_unconfirmed` never clear the hold. A rollback may be reported on the next successful result, including a probe. When a rejection lacks affected IDs, a single guarded no-op can collect the detailed notice. There is no automatic replay.
4. A save check normally gets 30 seconds. At the front of the file queue, `read_document` sets one 20-second deadline for new checks across editors. Waiting for a running eviction reduces the time left but cannot interrupt that eviction. The queue, an existing close and HTTP reads can extend total latency beyond 20 seconds. If there is no time for the next check, or a clean, never-edited 2.18 tab cannot finish its stable interval, `READ_TIMEOUT` allows a read retry without confirming a save.
5. An unconfirmed save reduces subsequent checks in that editor to 3 seconds until confirmation. Native probes also respect a shorter upstream timeout. A probe timeout or loss of the original explicit Plugin session keeps the live editor for review. Unknown execution, unconfirmed saving and rollbacks suspend editing across restarts. Saved reads include `recovery`. The local operator reviews the snapshot through a private Unix socket. Resuming closes stale editors and revalidates the snapshot. Discarding unconfirmed edits requires additional explicit approval and snapshot checks before and after closure. See [operator instructions](linux.md).
6. Maintenance drains the gateway before stopping. On signal shutdown, failure keeps recovery available and retries every five seconds. Compose allows five minutes before forced termination. Reopen handles after restarting.

`/healthz` checks liveness. Authenticated `gateway_status` reports login, dashboard reads, upstream, browser count, outstanding work and optional file access. Unchecked items are distinct from failures. Client connection and read timestamps live only in memory and exclude setup probes.

## Diagnostic logs

Instrumented calls emit JSON lines to stderr. Standard output belongs to MCP in stdio mode. `PENPOT_DIAGNOSTICS=false` disables routine logs. Compose rotates Docker `local` logs at 10 MB, retaining up to 3 files. Native processes need host-managed rotation. Logs omit URLs, file/page IDs, handles, code, result contents, accounts, and credentials.

| `event=request` field | Meaning |
|---|---|
| `requestId`, `workerId` | Random IDs for correlating operations. When a request drains a different editor, its lifecycle events identify that editor’s worker under the same request |
| `operation`, `outcome`, `errorCode` | Operation, result, and safe error category without raw exceptions |
| `route`, `reason`, `dryRun`, `verified` | Batch route, selection reason and preview flag. `verified` appears only when post-write readback was attempted |
| `queueMs`, `queuedAhead` | Same-file queue wait and pending work on arrival |
| `workerWaitMs` | Waiting for browser capacity or reclamation |
| `activationMs` | Initialization/page switching, excluding nested upstream, save, and cleanup time |
| `upstreamMs`, `upstreamCalls` | MCP time excluding `renderMs`. The count includes all RPCs, including native preview exports |
| `renderMs` | Native preview export RPC time including layout, transport and encoding. Snapshot hits perform only a context check counted in `upstreamMs` |
| `previewSource`, `scale`, `requestedBoards`, `returnedBoards`, `failedBoards` | Preview output source (`live`, `snapshot`, `none`), scale and counts after access and snapshot revalidation. An interrupted batch returns zero images |
| `pngBytes`, `imageBytes` | Total and per-image PNG bytes in response order before base64 encoding |
| `backendMs`, `backendCalls`, `backendBytes`, `cacheRevalidations` | Direct HTTP and decoding time including backoff, attempts including [read retries](browserless-reads.md#temporary-outages), completed body bytes and validated 304 hits. Separate Playwright sign-in checks are excluded from the attempt count |
| `saveMs`, `cleanupMs` | Save confirmation and cleanup. Cleanup includes Chromium console release after a response and is excluded from RPC timing |
| `totalMs` | Includes queue time. Excludes frontend HTTP transport and agent thinking |
| `responseContentBytes` | UTF-8 size of content text or base64 before transport framing |
| `connectionProbeRetries` | Read-only connection probe retries |

Phases do not double-count time. `BUSY` is logged before queue admission. HTTP authentication/schema failures are outside these operation logs. Lifecycle events (`browser_started`, `editor_ready`, `page_selected`, `editor_lost`, `browser_closed`) include Node RSS, excluding Chromium. `idle_reclaim` and `worker_eviction` identify reclamation. `ageMs` measures time since the editor page was created at readiness, stalls, loss, recycling and browser closure. Closure `reason` identifies reclamation, slow startup, loss, forced shutdown, explicit close or restart. Retries preserve the original closure reason and editor creation time. Age does not trigger a reload.

For guarded Plugin scripts that return JSON, `waitMs` estimates the time from dispatch to script entry, including transport and layout. `scriptMs` measures the script itself. When either reaches 29.5 seconds, diagnostics report `editor_stalled` for a delayed start or `slow_script` for a long script. Only a delayed start schedules a reload. Binary responses stay on the native image path. Once saving is confirmed and the browser has closed, the worker records `editor_recycled` with reason `slow_start`, including when idle or capacity reclamation ran first. Saved reads never trigger a reload.

A new `SAVE_UNCONFIRMED` hold emits `save_unconfirmed` once, even when the triggering read succeeds with a warning. The event omits file IDs, recovery IDs, code and error messages.

Shutdown failures always log `shutdown_failed`, `errorCode`, and `retryMs`, even with routine logging disabled. `test:diagnostics` measures logging overhead.

For upgrades, compare the official 2.20.0 [session routing](https://github.com/penpot/penpot/blob/2.20.0/mcp/packages/server/src/PluginBridge.ts), [native save handling](https://github.com/penpot/penpot/blob/2.20.0/mcp/packages/plugin/src/task-handlers/ExecuteCodeTaskHandler.ts) and [rollback notices](https://github.com/penpot/penpot/blob/2.20.0/mcp/packages/server/src/RollbackNotices.ts). Run [integration tests](testing.md) against the matching release.
