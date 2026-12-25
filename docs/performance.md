# Performance

**English** · [繁體中文](performance.zh-TW.md) · [README](../README.md)

The README compares two routes through the same gateway on a local Docker installation of Penpot and official MCP 2.20.0. The browser route uses the official Plugin API in managed Chromium. The direct route reads saved data or submits supported changes to Penpot. Both start signed in with services running. Timings exclude AI inference. Speedup divides browser time by direct time before rounding for display.

## Saved reads and live editor scans

On an isolated Penpot 2.20.0 instance, `npm run test:reads` compared 3,000 rectangles with matching IDs, names, coordinates and dimensions, in batches of 1,000. Cold scans ran once per path inside a running gateway. Only the Plugin path launches an editor. Warm scans alternated for 12 samples each. With that sample count the 95th percentile equals the slowest sample.

|  | Cold · ms | p50 · ms | p95 / max · ms |
|---|---:|---:|---:|
| `read_document` | 301.67 | 129.21 | 368.36 |
| Plugin | 9,537.24 | 6,043.78 | 7,736.78 |

Looking up just one rectangle on the same page took **36.22 ms** via `read_document` and **1,726.47 ms** via the Plugin at p50. The slowest of 12 warm lookups took 92.78 and 2,287.86 ms respectively. Both paths returned the same six fields. The [read benchmark](../test/browserless.ts) includes all calls for a scan and checks the results. The explicit save flush between read trials falls outside the timer.

A deferred change followed by a saved read took 1,505.14 ms in one trial. The 2.20 Plugin includes a native save wait. Node RSS after the cold saved scan was 252.9 MiB, including test and serialization work. Chromium used no processes on that path. Browser processes after the cold Plugin scan summed to 2,042 MiB RSS. Summed RSS can count shared pages more than once. Results describe this workload and host load only.

## Batch edits over HTTP MCP

The [write benchmark](../test/write/mcp.ts) compares `apply_changes` in its default mode with a hand-written `execute_code` script using the official plugin. Both use the same gateway with on-disk recovery and equivalent files of independent root rectangles. The clock runs from the client call through confirmed save. This includes the direct tool's built-in preflight and readback. After timing each pair, the test independently checks the saved results on both files. No preview, fixture creation or independent check is timed.

| Workload | Trials per route | Plugin p50 / max (ms) | Direct p50 / max (ms) | Speedup |
|---|---:|---:|---:|---:|
| Create 100, cold | 3 | 8,261.16 / 8,307.34 | 123.48 / 237.84 | 66.90× |
| Create 1,000, cold | 3 | 18,676.34 / 18,833.00 | 330.31 / 356.87 | 56.54× |
| Rename and recolor all 100 | 12 | 442.28 / 628.23 | 89.87 / 110.69 | 4.92× |
| Recolor all 1,000 | 12 | 2,239.14 / 2,949.77 | 236.06 / 328.96 | 9.49× |
| Rename one of 1,000 | 12 | 490.78 / 545.37 | 177.69 / 227.62 | 2.76× |
| Eight clients, eight renames in a file of 100 | 12 | 783.85 / 1,148.16 | 310.43 / 592.19 | 2.53× |

- Cold trials use fresh files. The plugin opens a new Chromium editor and creates the entire batch in one script. Warm trials reuse the last file pair and keep the editor open. The benchmark alternates which route goes first.
- Each batch uses one call per route. Changing both name and fill on 100 rectangles uses 200 operations. Changing 1,000 fills reaches the 1,000-operation limit. Even one rename requires the direct tool to load and verify the file, which reduces the gain on sparse edits.
- The eight-client row measures elapsed time until all eight separate calls finish. They share a credential and edit distinct layers in one file through its queue. This lets the plugin reuse a single warm editor. [Separate-credential acceptance](../test/apply-changes.ts) covers conflict handling.

The write run used Linux, a Ryzen 9 7945HX and Node 22.23.3. All samples are included. We use nearest-rank percentiles, so p95 equals the maximum at these sample sizes. See the earlier [Phase 1 study](write-research.md) for memory, layout and component checks. Its timings exclude HTTP MCP and the recovery journal.

## One object in a multi-page file

A separate comparison used the same target object and verified its fields. Full reads return a projected shape. Subtree reads return the raw object map. A second page contained a board with 40 text objects. Bytes measure the decoded backend body before projection, excluding headers and transport compression.

| Query | Cold ms | Cold bytes | Warm p50 / p95 ms | Warm bytes |
|---|---:|---:|---:|---:|
| `get-file` + projection | 237.15 | 3,382,870 | 19.36 / 25.80 | 0 |
| `get-page` subtree | 52.32 | 975 | 51.48 / 55.36 | 975 |
| `get-page` second page | 20.45 | 83,166 | 18.96 / 23.92 | 83,166 |

Statistics required 307 bytes. The empty design token response had no body. Subtrees saved substantial cold transfer. A revalidated full file was faster on repeated lookups despite reparsing JSON. Use [snapshot reads](browserless-reads.md) for pagination and changes that depend on a version. Network latency, server load and file structure can change the comparison.

## Browser isolation

`npm run test:isolation` opened two small files per run, alternating independent and shared Chromium in ABBA order. Linux proportional set size (PSS) apportions shared pages across processes.

| Strategy | PSS MiB, two runs | Summed RSS MiB | Editors lost when one browser closed |
|---|---:|---:|---:|
| Independent | 2,086 / 2,061 | 2,631 / 2,606 | 1 |
| Shared | 2,090 / 1,971 | 2,436 / 2,318 | 2 |

The PSS samples overlap. Independent browsers limit the impact of a failure and remain the default. Limit active browsers using `PENPOT_MAX_WORKERS`. The memory check applies to new editors and cannot cap a running tab.

## Reproduce

Use a [disposable fixture](testing.md) and run suites one at a time. Record file characteristics, host limits, CPU load and network latency with local results.

```bash
export PENPOT_MCP_ROUTING=paired
npm run test:reads
npm run bench:changes
npm run test:isolation
npm run test:diagnostics
E2E_TARGETS_FILE=.state/fixture-220-targets.json npm run test:load
npm run test:reclamation
```

- `READ_SHAPES` and `READ_SAMPLES` change the scan. `LOAD_SHAPES`, `LOAD_SAMPLES`, `LOAD_WRITES`, `LOAD_SOAK`, `RECLAIM_SHAPES` and `RECLAIM_ROUNDS` change other workloads. Keep settings identical for comparisons.
- `LOAD_MEMORY_ONLY=1` measures memory. `LOAD_KEEP_FIXTURE=1` retains load shapes. `LOAD_BASELINE_DIR` and `MULTI_BASELINE_DIR` accept compiled local baselines.
- Check a cold reopen, checksums, idle release and relay closure. Separate Node, browser and container memory. Measure per-file contention, tail latency and saturation separately. Keep private host details and raw reports in ignored `test-results/`.

Short runs cannot establish long-term memory stability or capacity for image-heavy designs, complex components and fonts. The scan data does not include authentication, installation or independent CPU measurements.
