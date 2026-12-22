# Agent guide

**English** | [繁體中文](agent-guide.zh-TW.md) | [README](../README.md)

MCP initialization and `high_level_overview` provide the same core instructions.

For saved summaries or shape data, use `read_document({url})` first; it needs no browser or handle. Select `view: "shapes"`, `pageId`, `fields` and `limit`/`offset`; pass the returned `snapshotId` on subsequent batches. Restart on `SNAPSHOT_CHANGED`. See [browserless reads](browserless-reads.md). Use the workflow below when editing or rendering.

## Workflow

1. Call `open_document({url})` to obtain a handle; use `inspect_document` for the page list. The gateway starts the headless editor.
2. Call `open_page({documentHandle, pageId})` and use its new handle. To create a page, first execute `const p = penpot.createPage(); p.name = "Draft"; return p.id;`, then pass its ID to `open_page`. Do not navigate inside design scripts.
3. Read the relevant API documentation and existing design before editing. Start with batches of about 100 shapes for frequent writes, then adjust to the workload. Return only needed fields or summaries.
4. Use `save: "deferred"` for consecutive operations, then `flush_document` before completing or handing off a write batch. Default `save: "wait"` confirms each call; deferred success only confirms execution.
5. Read back important IDs, counts, and changes; close unused handles. Always `await` asynchronous modifications inside the script.

Handles retain their file and page targets. Each `open_page` creates a new handle; close superseded ones to stay below the 128-handle limit. At the limit, a new handle replaces the least recently used one that has been unused for `PENPOT_IDLE_MS`; using a replaced handle returns `UNKNOWN_DOCUMENT`, so open the document again. Page switching preserves Plugin storage, but eviction, idle reclamation, and recovery clear it. Keep important IDs and progress in the client.

Handles unused for `PENPOT_HANDLE_TTL_MS` (one hour) are released. The gateway also reloads an editor that is older than `PENPOT_EDITOR_MAX_MS` or whose layout work is stalled (a script had to wait 30 s before it could start), after its edits are saved. A reload clears Plugin storage; handles stay valid.

`QUEUE_TIMEOUT` and `CANCELLED` mean the script never ran, so sending it again is safe. `SAVE_UNCONFIRMED` after `save: "wait"` keeps the editor open: call `flush_document` to confirm a slow save.

Some component and auto-height layouts make Penpot edit the file endlessly by itself, and Penpot sends nothing until edits rest for 3 s. The gateway notices this after about 5 s, makes Penpot send everything made so far, and reloads the editor. The call succeeds and the handle stays valid, but temporary Plugin storage is reset.

After `SAVE_UNCONFIRMED`, the next `execute_code` first waits for the earlier edits to be saved. If that fails, the error says the script did not run.

A script that runs past the call timeout returns `EXECUTION_UNKNOWN`. The gateway then tries for up to 45 s to save the edits made until then and closes the editor; the next call on that file waits for this. The script may be only partly applied, so open the document again and read it back.

If `flush_document` keeps failing, the editor is stuck. `read_document` still returns the last saved version, marked `unsavedEdits: true`. To recover, ask the user, then call `discard_editor({url, discardUnsavedEdits: true})`: it saves first if it still can, otherwise it drops the unsaved edits (`editsLost: true`) and retires this file's handles. Open the document again and check the saved data. Do not repeat the script that got stuck unchanged.

Closing a handle confirms pending saves and keeps the editor while other handles use that file. The last close releases its browser; check `browserReleased`, `remainingFileHandles`, and global `remainingHandles`. Default ten-minute idle reclamation also closes the browser; a retained handle reopens it on the next call.

## Rendering boards

To look at several boards, call `render_boards({fileId, pageId, boardIds, scale})` instead of `export_shape` once per board. It needs no handle and does not touch the editor or Plugin state: the gateway opens Penpot's own `render.html` (the page Penpot's exporter uses) in a separate browser context with the stored session.

- Up to 10 board IDs per call (other shape IDs work too); split larger sets into several calls. A call stays within about 45 seconds; boards it could not finish return `RENDER_TIMEOUT`.
- `scale` is the pixel ratio, 0.25–4 (default 1). A board larger than 16,384 px per side at that scale returns `BOARD_TOO_LARGE`; the images of one call are limited to 32 MB in total (`RESPONSE_TOO_LARGE`).
- The first content item is a JSON summary. Each entry in `boards` (in request order) has either `image` (the index of its PNG in `content`), `width` and `height`, or its own `error`. The call is an error (`RENDER_FAILED`) only when no board rendered.
- `BOARD_NOT_RENDERED` means the ID is not a shape on that page; a wrong ID is retried alone, so it does not fail its neighbours.
- It renders saved data. Earlier writes through this gateway to the same file are saved first; other editors' unsaved changes are not shown. Use `export_shape` for SVG, image fills or the current selection. A single-shape PNG `export_shape` also uses this render page and returns the same image as Penpot's exporter; it falls back to the official tool when the page cannot draw the shape.

## Multiple agents

Connect all agents to the **same HTTP endpoint**. Different files run in parallel within browser capacity, while all pages of one file share a queue. The default pool holds two browsers and reclaims idle files after confirming saves. A client disconnect does not close other clients' handles. Separate gateway or stdio processes do not share locks.

The queue protects individual calls, not a whole workflow. Two agents can both read `x=0` and later write `x=1`, losing an increment. Put dependent read/compute/write steps in one `execute_code`, or verify the current value before writing and stop if it changed. Scripts can partially modify a design before failing; they are not transactions.

Agents editing one file share Plugin storage. Use separate key prefixes and agree on shape/page ownership. Human editors and other gateways are outside this queue.

## Permissions and errors

| Response | Action |
|---|---|
| `DOCUMENT_CONTEXT_CHANGED` | This call's user code has not run. Use `open_page` or `open_document` and the new handle. |
| `PLUGIN_PERMISSION_DENIED` | Check `permission` and stop retrying the restricted API. Earlier script steps may have changed the design; read back first. |
| `SCRIPT_SYNTAX_ERROR` | Use `details.upstreamMessage` to correct the script. A runtime-thrown SyntaxError can occur after edits, so do not assume nothing changed. |
| `EXECUTION_UNKNOWN` / `SAVE_UNCONFIRMED` | Do not replay writes. Open a fresh handle and inspect saved data; a successful new handle does not confirm the old write. |
| `WORKER_CAPACITY` | Other files cannot confirm saves and cannot be reclaimed safely. Resolve their save state first; this call's design code has not run. |
| `BUSY` | Wait for pending work and reduce concurrency. Limits are 32 accepted operations per file and 128 globally. |

API documentation does not grant permissions. A plugin without `user:read` cannot access `activeUsers`. Avoid probing `currentUser` / `activeUsers` for ordinary design work. The gateway does not expand plugin permissions; rerun `npm run test:editor` after upgrades to check your installation.
