# Penpot Better MCP

**English** · [繁體中文](README.zh-TW.md)

**Share a Penpot editor link with your AI assistant and close your browser.** Your assistant can still inspect layers, edit designs in batches and export boards.

[Quick start](#first-run-on-linux) · [Batch editing](#batch-editing-and-collaboration) · [Benchmarks](#performance-and-correctness) · [Tools](#tools)

## Why I built this

When I used Penpot’s official MCP on my 2018 Intel MacBook Pro, even routine tasks felt slow. Several times, Penpot froze completely. Just to have an AI assistant look up a few layers, I had to open the design and leave the tab running.

The [official MCP plugin](https://help.penpot.app/mcp/) runs inside the Penpot tab, even when you connect to a remote MCP server. If the browser puts that tab to sleep, work in that session stops until the tab wakes up. Closing the tab disconnects the session.

I built Penpot Better MCP so I could hand off a design with a link, close the tab and get on with my work. For common tasks like looking up layers or changing colors in bulk, I wanted to skip loading the editor altogether.

## What happens when you close the tab?

Penpot Better MCP is an MCP gateway that runs on a Linux host. It uses the editor link to find the file and page, then handles the work in one of two ways.

- **Browserless.** The gateway reads saved pages and layers directly from Penpot’s backend. It can also submit an entire batch of eligible layer renames or solid fill changes in one write. These operations need no browser on either machine.
- **Browser.** For text changes, existing Flex layout edits or rendering a board as PNG, the gateway opens the editor in headless Chromium on the server, connects the official MCP plugin and closes the browser when idle. You can leave Penpot closed on your own computer.

### How much time does it save?

On a separate Linux host running Penpot 2.20.0, the first direct read of 3,000 rectangles took **265.04 ms** and started **zero Chromium processes**. For the next two comparisons, the official plugin already had the file open. Times are medians of 12 trials per route.

- Rescanning the same 3,000 rectangles for names, positions and sizes went from **3.31 s to 23.49 ms** (141.0×).
- Recoloring 1,000 rectangles in one batch and confirming the save went from **2.12 s to 231.13 ms** (9.2×).

Timings cover tool calls and exclude AI inference time. [Full charts and test conditions](#performance-and-correctness)

## First run on Linux

You’ll need Docker Engine, the Compose plugin, Bash and `flock` on a Linux host, plus a Penpot account that supports password login. The host needs no separate installation of Node.js, a browser or a desktop environment. The setup wizard cannot sign in automatically to sites that require SSO or MFA.

For private certificates or unattended password renewal, see the [Linux guide](docs/linux.md#private-certificate-authorities).

From the source checkout or the extracted Linux bundle, run the setup wizard.

```bash
./setup
```

1. **Choose a file.** Paste a link copied from the Penpot editor. If you don’t have one, enter your self-hosted site URL or press Enter for Penpot Cloud, then choose a team, project and file. Check the login domain before entering your credentials. Site subpaths are supported. Viewer and share links won’t work.
2. **Connect your AI client.** Check the file name and pages in the trial read. If Codex CLI is installed on the host, review and approve the proposed connection. For another local MCP client, use the absolute path to `setup` as the stdio command with `["connect"]` as its arguments. If your client runs on a Mac or another computer, follow the [SSH setup guide](docs/linux.md#connect-from-another-machine).
3. **Try a read with Penpot closed.** Make sure your changes are saved and close the Penpot tab. Refresh your AI client’s tools, paste the same editor link and try this prompt.

> Use `read_document` to list the file name and all its pages. Then use `gateway_status` to report how many browsers the gateway has running. Leave the file unchanged.

**New connections start read-only.** On a fresh installation running just this request, expect the file name, the page list and `browsers: 0`. Saved reads work even if `upstream` reports `unavailable` because they don’t need the official MCP server. Run `./setup status` to confirm that your AI client read the file. The wizard’s trial read doesn’t count.

## Batch editing and collaboration

**Give edit access only to trusted clients.** Run `./setup enable-edit`, check the site, account and client, then refresh the client’s tools after granting access. The link identifies the target file. The official `penpotMgmt` API can also change or delete other files, projects and teams that the signed-in account can manage.

Try previewing a batch before you apply it.

> Find the rectangles on this page with a single solid fill of `#2563EB`. Use `apply_changes` to preview changing that fill to `#0F766E`. Tell me how many layers are affected, which route the gateway would use and why. Wait for my confirmation before writing.

A batch accepts up to 1,000 operations on one page. With `dryRun: true` you get the proposed `route`, the `reason` and the file’s `snapshotId`. Once you approve the edits, submit the batch with that version as `expectedSnapshotId`. If you get `WRITE_CONFLICT`, read the file again and review what changed.

### When do you need Browser mode?

- **Only agents on one gateway are editing.** Use the default `auto` mode. Eligible layer edits, fixed boards and new simple Flex boards can go directly to Penpot. If one operation needs the official plugin, the entire batch uses Browser mode.
- **People or other services are editing too.** Ask the agent to use `mode: "browser"` for that file. An administrator can set `PENPOT_WRITE_MODE=browser` for the installation. Direct writes could overwrite outside changes.
- **The batch must run without a browser.** Set `mode: "browserless"`. If the batch needs the plugin, the gateway returns `BROWSER_REQUIRED` before submitting changes. You may be unable to undo direct writes in the editor.

[Batch examples](docs/agent-guide.md#batch-edits) · [Direct write requirements](docs/agent-guide.md#choose-one-route-for-the-batch) · [Save errors and recovery](docs/agent-guide.md#recovery)

## Performance and correctness

### Official plugin vs. direct access

Both routes used the same gateway on a local Docker installation of Penpot and official MCP 2.20.0. Reads compared matching fields. Writes used independent root rectangles and included save confirmation.

![Speedup over the official plugin for five tasks. Direct reads were 141.0× as fast for a rescan of 3,000 rectangles and 258.0× as fast for one lookup. Recoloring 1,000 rectangles had a 9.2× speedup. Full timings follow.](docs/assets/speedup.svg)

| Task | Official plugin in Chromium | Direct via Better MCP | Speedup |
|---|---:|---:|---:|
| First scan of 3,000 rectangles | 9.13 s | 265.04 ms | **34.4×** |
| Rescan the same 3,000 rectangles | 3.31 s | 23.49 ms | **141.0×** |
| Look up one rectangle on that page (warm) | 1.06 s | 4.11 ms | **258.0×** |
| Create 100 rectangles from a cold start | 5.37 s | 46.19 ms | **116.2×** |
| Create 1,000 rectangles from a cold start | 17.53 s | 348.54 ms | **50.3×** |
| Rename and recolor 100 rectangles | 312.51 ms | 41.91 ms | **7.5×** |
| Recolor 1,000 rectangles | 2.12 s | 231.13 ms | **9.2×** |
| Rename one rectangle out of 1,000 | 432.63 ms | 154.31 ms | **2.8×** |
| Eight clients each rename a layer in one file (total) | 645.58 ms | 224.03 ms | **2.9×** |

Each route had one cold scan, three cold creations per size and 12 trials for each remaining task. Repeated trials show the median. Only the plugin starts Chromium on cold runs. [Slowest times and reproduction steps](docs/performance.md)

Direct reads see only saved changes. Each request revalidates access with Penpot and can reuse the index when the file is unchanged. A [separate comparison of Better MCP versions](docs/performance.md#repeated-reads-across-gateway-versions) measured direct reads on both versions. Median time to rescan 3,000 rectangles fell from 51.08 ms to 13.16 ms (3.88×).

### Boards and layers in hybrid mode

This test compares Browser mode on the previous gateway (`44f6520`) with the new Browserless routes. A batch of 126 renames and 115 fill changes went from **7.70 s to 51.49 ms**.

![Browserless speedup over the previous Browser mode for seven tasks. Mixed edits across 126 layers were 149.58× as fast. Creating two Flex boards from a cold start was 225.27× as fast.](docs/assets/hybrid-speedup.svg)

| Task | Trials per route | Previous Browser (ms) | Browserless (ms) | Speedup |
|---|---:|---:|---:|---:|
| Create a Flex row, a column and 32 rectangles, cold | 3 | 7,467.62 | 33.15 | **225.27×** |
| Batch renames and fill changes across 126 layers | 12 | 7,701.68 | 51.49 | **149.58×** |
| Create a fixed board and 100 rectangles, cold | 3 | 5,309.64 | 55.12 | **96.33×** |
| Rename 100 layers on a fixed board | 12 | 3,606.43 | 46.40 | **77.72×** |
| Recolor 100 layers on a fixed board | 12 | 3,657.73 | 49.97 | **73.20×** |
| Retrieve one original PNG fill, warm | 20 | 422.22 | 8.37 | **50.44×** |
| Append 10 rectangles to an existing fixed board | 12 | 276.00 | 48.73 | **5.66×** |

Times are medians. Cold Browser trials include opening the editor. In a separate warm test with the **updated Browser** lookup, recoloring 100 layers took 254.20 ms in Browser mode and 49.31 ms in Browserless mode (**5.16×**).

### Do the results match?

We reopened test files to check layer properties, coordinates and paint order. We also changed Flex gaps with the official plugin to check how the layouts reflowed. Across the tested cases, **85 pairs of rendered PNGs matched byte for byte**. All 42 retrievals of a PNG fill also matched the original file. [Test coverage and limitations](docs/performance.md#hybrid-routing-and-correctness)

## Tools

Read-only connections have access to the first three tools. All other tools, including image export, require edit access. [Agent guide](docs/agent-guide.md)

| Tool | Purpose |
|---|---|
| `list_documents` | Browse teams, projects and files or search across a team with full paths |
| `read_document` | Read saved summaries, shapes, statistics, design tokens, pages and object subtrees |
| `gateway_status` | Check login, reads, official MCP, browser count, queue and optional file access |
| `create_file` | Preview or create a blank file in a specified team and project, returning a verified workspace URL |
| `apply_changes` | Preview or apply a batch by URL. Create boards, rectangles, text and component instances or update layers |
| `open_document`, `inspect_document`, `open_page` | Open a managed editor, inspect capabilities and select a page |
| `high_level_overview`, `penpot_api_info` | Look up official Plugin API usage |
| `execute_code`, `queued_edit` | Run trusted Plugin JavaScript or inspect and cancel waiting work |
| `preview_boards` | Preview 1–40 boards on an open page as ordered PNGs. [Choose a scale or reuse a saved preview](docs/agent-guide.md#batch-board-previews) |
| `export_shape` | Fetch a saved PNG fill by URL, or use a live handle for rendered PNG, SVG and fill export |
| `flush_document`, `close_document` | Confirm saving and release unused handles |

## Sharing with agents

- **One site and one Penpot login per installation.** Give each agent a separate credential to isolate document handles and plugin storage. Credentials share the account’s file permissions and provide no tenant isolation.
- **One queue per file.** All `./setup connect` and HTTP clients share the scheduler. Calls on the same file run in order across all pages. Different files can run in parallel. The queue protects one call at a time. The file can still change while an agent plans its next edit.
- **Server resources.** By default, two browsers can stay resident and idle browsers close after ten minutes. Try `PENPOT_MAX_WORKERS=1` on small hosts and allow memory headroom for large files. Batch previews use the same browser. `PENPOT_PREVIEW_CONCURRENCY=auto` allows 1–4 exports at a time. Set it to `1` to reduce load on a shared exporter.

## Connections and maintenance

| Task | Command |
|---|---|
| Find a file without a URL | `./setup browse` |
| Check the service or test a file | `./setup status` or `./setup test` |
| Give another agent a separate credential | `./setup add review`, then `./setup codex review` or `./setup export review` |
| Pause editing or revoke a credential | `./setup read-only review` or `./setup revoke review` |
| Renew an expired login | `./setup login` |
| Review an uncertain save or rollback | Check the saved design with `read_document` and have the operator run `./setup recover`. Never replay the script automatically |

See the [Linux guide](docs/linux.md) for upgrades, rollback and removal. For an existing manual installation, read the migration notes before using `./setup adopt` to retain its credential and access.

<details>
<summary>Manual deployments and advanced settings</summary>

Manual mode retains a single bearer token with full editing access. Keep this workflow separate from guided setup. Use Node.js 22+ on the host. Only copy [.env.example](.env.example) to `.env` when starting fresh. Set `PENPOT_BASE_URL`, `LOCAL_UID` and `LOCAL_GID`. When upgrading, preserve existing settings and check the site and plugin versions. Finish pending work, then run `npm run init` to create the recovery directory. It preserves existing tokens.

```bash
npm run init
docker compose build gateway
docker compose run --rm auth --enable-mcp
docker compose up -d upstream gateway
```

For Streamable HTTP, use `GATEWAY_HTTP_URL` and keep `Authorization: Bearer <token>` in private client settings using the value of `.state/gateway-token`. Protect `.env` and all of `.state`, including `recovery`. In manual mode use `docker compose exec gateway node dist/operator.js recover` for recovery. Stop the gateway before renewing the session. Use `docker compose down` to stop manual services once work is done.

For a single manual stdio process, stop the HTTP gateway, run `docker compose up -d upstream`, then `docker compose run --rm --no-deps -T gateway --stdio`. Separate processes cannot share queues. Compose locks the state directory to one gateway.

The default official image is pinned to 2.20.0. For 2.18.6 sites set `PENPOT_MCP_IMAGE` as shown in the example and keep `PENPOT_MCP_ROUTING=explicit`. Manual mode defaults to explicit session selection. Only use `paired` with a private official service verified to isolate connections by token. Upgrading this gateway leaves the Penpot site and database untouched.

Match `GATEWAY_PORT` (default 4545) to the client URL. `PENPOT_IDLE_MS` defaults to 600000. `PENPOT_MAX_WORKERS` allows 1 through 16. `PENPOT_DIAGNOSTICS=false` disables routine logs. Shortening `GATEWAY_STOP_GRACE_PERIOD` from five minutes can interrupt saving. Reopen handles after a restart.

Native Node deployments need dependencies, a browser, upstream addresses and a session path. Log in with `node --env-file=.env --import tsx src/auth-cli.ts --enable-mcp` and run `node --env-file=.env dist/main.js --http` after building. Set a private `GATEWAY_CONTROL_SOCKET` path for operator recovery and run `node --env-file=.env dist/operator.js recover` with the same environment.

</details>

## Development

```bash
npm ci
npm run check && npm test && npm run build
npm run package:linux
```

The bundle and SHA-256 checksum are written to `test-results/`. See [testing](docs/testing.md), [architecture and diagnostics](docs/architecture.md), [agent guide](docs/agent-guide.md), [browserless reads](docs/browserless-reads.md), [performance](docs/performance.md) and the [original proposal in Traditional Chinese](docs/proposal.zh-TW.md).

## Acknowledgements

Thanks to [Mustafa ÖZTÜRK (@bymustfa)](https://github.com/bymustfa) for reporting handle exhaustion and Chromium stalls and contributing fixes and regression tests in [PR #1](https://github.com/Ti-wb/penpot-better-mcp/pull/1). The PR also informed single and batch PNG previews, render and editor lifetime diagnostics, save reply budgets, flushing during layout changes, warnings on reads after save failures and recovery from editor stalls.

[MIT License](LICENSE). Penpot and other dependencies retain their own licenses.
