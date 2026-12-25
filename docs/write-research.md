# Browserless Write, Phase 1

**English** · [繁體中文](write-research.zh-TW.md) · [Testing](testing.md)

**Start with creating, renaming and recoloring independent rectangles.** Updating 1,000 rectangles in a warm file was 18.31× faster in this study. Flex layout, typography and component propagation still need the plugin. All shipped MCP edits use Browser mode. You can close your own browser. Direct writes run only in disposable local teams. This work adds no MCP tool, user setting or Penpot server changes.

## Who can edit at the same time?

- **Agents working alone** must send every write to the same gateway and file queue in this experiment. A job reads, computes, submits and verifies its work when it reaches the front. Keep human writers, other gateways and background editors off the file. The server does not enforce this assumption.
- **For real-time collaboration**, use the existing Browser mode with official synchronization. Check target IDs and old values when editing shared content. Scheduling one call cannot lock out collaborators.
- [Penpot 2.20.0 update-file](https://github.com/penpot/penpot/blob/2.20.0/backend/src/app/rpc/commands/files_update.clj#L193-L240) accepts an older `revn`. A write based on stale data can overwrite newer values even with a separate version check. Coordination with people or independent gateways is outside this experiment.

## Matched measurements

2026-12-25 UTC on Linux, Ryzen 9 7945HX, Node 22.23.3, local Docker Penpot and official MCP 2.20.0. Times are milliseconds. Speedup divides the plugin p50 by the direct p50. Each pair used equivalent, separate files with different IDs, a signed-in account and running services. Both paths measure from the start of the operation through backend readback and validation. Fixture file creation, model inference and client-to-gateway transport are excluded.

### Creating rectangles from a cold start

Three fresh files per path and size. The plugin starts Chromium, opens the editor and runs one script for the entire batch. Direct creation runs first without Chromium. With three samples p95 equals the maximum. Use these as estimates for a first edit.

| Rectangles | Direct p50 / max | Plugin p50 / max | Speedup |
|---:|---:|---:|---:|
| 1 | 51.31 / 82.18 | 7,509.60 / 8,268.66 | 146.36× |
| 100 | 56.81 / 91.20 | 9,354.67 / 11,244.48 | 164.67× |
| 1,000 | 480.10 / 575.96 | 23,359.73 / 30,929.05 | 48.66× |

After creating 1,000 rectangles, the direct path sampled at 216 MiB Node RSS without Chromium. The plugin path sampled at 240 MiB Node RSS plus 1,602 MiB summed Chromium PSS. These sequential samples from one test process include the harness. They do not estimate peaks or total server memory.

### Warm rename and solid fill updates

Twenty alternating trials per path and case. Every round changes names and alternates colors. The plugin keeps the tab open and runs one official `execute_code` per batch including native save confirmation. The direct path reads the full file, computes a change list and submits one `update-file` per batch. Both paths read the whole file again to check object count, order, names, parents, fills, coordinates, bounds and corners within 0.001 geometry tolerance. All slow samples are included.

| Edited / total | Direct p50 / p95 / max | Plugin p50 / p95 / max | Speedup |
|---:|---:|---:|---:|
| 1 / 1 | 32.74 / 75.75 / 92.00 | 117.51 / 266.61 / 306.34 | 3.59× |
| 100 / 100 | 43.83 / 105.13 / 126.43 | 385.75 / 609.02 / 632.58 | 8.80× |
| 1,000 / 1,000 | 235.16 / 270.31 / 273.86 | 4,304.88 / 4,795.50 / 5,185.32 | 18.31× |
| 1 / 1,000 | 159.61 / 172.24 / 208.34 | 399.02 / 493.53 / 574.88 | 2.50× |

Cold creation and full batches exceeded the original 10× and 3× research targets respectively. **Editing one object in a large file missed 3×.** Median direct preparation including the first read was 73.08 ms, submission 13.62 ms and verification 72.15 ms. Selective readback and version revalidation deserve study. RPC time alone understates latency.

## Multi-agent writes

Eight simulated agents using one Penpot identity enqueue 24 edits at once. Each appends its identifier to the same layer name based on the preceding edit, then checks the complete saved string. The plugin shares one warm tab. Five rounds alternate which route runs first.

| Route | Time for 24 writes in each round (ms) | Median |
|---|---|---:|
| Direct | 323, 313, 309, 289, 335 | 313 |
| Plugin | 1,215, 1,221, 1,169, 1,177, 1,211 | 1,211 |

The whole burst was **3.87× faster**. All 120 edits per path matched the expected order. The harness uses the project's [FileQueue](../src/file-queue.ts) and client identity context in a single process. There are no separate network clients or browser sessions for the eight agents.

The [independent scheduling test](../test/write/agents.ts) also checks overlapping reads across two files, rejection of a stale plan before dispatch and progress of subsequent fresh plans. Simulating a lost response after persistence blocks later writes on that file for the rest of the trial. No automatic retry or plugin fallback occurs. Another file remains writable. This block lives only in the test process.

## Design fidelity

The [design comparison](../test/write/design.ts) uses three files for the plugin reference, direct field edits and a hybrid sequence. The plugin seeds the complex fixture on each file. Direct updates run with the editor closed. The hybrid sequence creates and updates 100 independent rectangles directly and uses the plugin for complex edits. The test inspects saved state before reopening, relaunches the editor and exports PNGs.

| Operation | Observation after direct writes | Recommendation |
|---|---|---|
| Create, rename and recolor | Saved fields of 100 root rectangles matched after reopening. Grouping them with the plugin after validation produced a byte-identical 1,592 × 64 PNG. | Start with unrotated independent shapes with fixed geometry and no layout or component dependencies |
| Flex Auto Layout | The gap value changed from 10 to 26. The children remained 10 units apart even after reopening. | Use the plugin to reflow children |
| Auto-width text | The content and size changed while position data retained the old text at 18px in a 52 × 22 box. Only after reopening did it reach 26px and 231 × 31 with a matching PNG. | Use the plugin to measure and position text |
| Local component | The main child turned red. Its ordinary copy stayed blue even after reopening. The green override and both links survived. | Use the plugin for propagation and overrides |

The hybrid sequence matched the reference on the checked fields and all four PNGs. Arbitrary layouts, fonts, nested components, history and undo remain unverified. A later phase could restrict operations and choose one route for each batch before dispatch. Never resubmit an edit whose outcome is unknown.

## Reproduction and earlier evidence

Follow [Testing](testing.md) to start the isolated site, development sidecar and fixture account. Set `PENPOT_MCP_ROUTING=paired` and run the commands sequentially. Each script creates a fresh team and requests its deletion in cleanup. Reports and image exports stay in ignored `test-results/`.

| Command | Output |
|---|---|
| `npm run test:write-agents` | `write-agents.json` |
| `npm run bench:write` | `write-benchmark.json` with 178 timing samples, per-stage metrics and memory. Check that both `complete` and `cleaned` are true |
| `npm run bench:write-agents` | `write-burst.json` |
| `npm run test:write-design` | `write-design.json` and PNGs by route. A passing run includes reproducing the known differences above |

Two earlier `npm run test:research` runs (2026-12-23 UTC, `isolated-research.json`) verified access denial after revocation, HTTP 400 for future revisions, persistence of a stale overwrite after reopening, successful named snapshot restore and HTTP 409 for the prior `vern`. An open editor received the text change. Ctrl+Z results were inconclusive. The two 20 and 8 ms individual RPC timings are excluded here.
