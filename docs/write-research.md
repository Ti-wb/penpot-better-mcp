# Backend write experiment

[English](write-research.md) · [繁體中文](write-research.zh-TW.md)

**Keep edits on the official plugin.** [Penpot update-file](https://github.com/penpot/penpot/blob/2.20.0/backend/src/app/rpc/commands/files_update.clj) supports collaboration by accepting older revisions. It cannot enforce a strict precondition that the file must remain unchanged since the read. No gateway tool exposes this backend mutation.

Follow the [test guide](testing.md) to start the pinned 2.20.0 fixture and development sidecar. Run `PENPOT_MCP_ROUTING=paired npm run test:research`. The experiment checks the loopback endpoints and synthetic identity and targets one newly created text layer in a new team and file. Both fixture accounts remain available for reruns. The test requests deletion of its own team in cleanup. See `test-results/isolated-research.json`.

Two isolated runs on 2026-12-23 UTC produced the same functional results.

- Removing a second member after two reads denied conditional file reads, stats, design tokens and page reads. That member's write returned HTTP 404 and left the text intact.
- A future revision returned 400. Replacing Before with First at the current revision reached an already open editor. Reusing the old revision to write Stale returned 200. A cold reopen showed Stale.
- Restoring a named version recovered Before. A write using the previous file version then returned 409. Editing the same text via the plugin produced the same content tree. Layout, position caches and entire file equality remain unverified.
- Sending Ctrl+Z after reopening and after a plugin edit produced no observed text change. Undo parity is inconclusive. The two individual writes took 20 ms and 8 ms. This sample cannot establish a performance benefit.

A separate read still leaves a race with other users and gateways. Revisit this only with an atomic server precondition and further tests for collaboration, undo, history, layout and failure recovery.
