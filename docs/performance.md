# Performance

**English** · [繁體中文](performance.zh-TW.md) · [README](../README.md)

## Write measurements in isolation

The [Browserless Write study](write-research.md) compares matched creation, rename and fill operations through save and readback. It also covers eight agents editing one file, Chromium memory and differences in layout, text and components. These Phase 1 numbers exclude the Phase 2 [MCP tool](agent-guide.md#batch-edits) and recovery journal overhead.

## Saved reads and live editor scans

On an isolated Penpot 2.20.0 instance, `npm run test:reads` compared 3,000 rectangles with matching IDs, names, coordinates and dimensions, in batches of 1,000. Cold scans ran once per path inside a running gateway. Only the Plugin path launches an editor. Warm scans alternated for 12 samples each. With that sample count the 95th percentile equals the slowest sample.

|  | Cold · ms | p50 · ms | p95 / max · ms |
|---|---:|---:|---:|
| `read_document` | 301.67 | 129.21 | 368.36 |
| Plugin | 9,537.24 | 6,043.78 | 7,736.78 |

A deferred change followed by a saved read took 1,505.14 ms in one trial. The 2.20 Plugin includes a native save wait. Node RSS after the cold saved scan was 252.9 MiB, including test and serialization work. Chromium used no processes on that path. Browser processes after the cold Plugin scan summed to 2,042 MiB RSS. Summed RSS can count shared pages more than once. Results describe this workload and host load only.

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
npm run test:isolation
npm run test:diagnostics
E2E_TARGETS_FILE=.state/fixture-220-targets.json npm run test:load
npm run test:reclamation
```

- `READ_SHAPES` and `READ_SAMPLES` change the scan. `LOAD_SHAPES`, `LOAD_SAMPLES`, `LOAD_WRITES`, `LOAD_SOAK`, `RECLAIM_SHAPES` and `RECLAIM_ROUNDS` change other workloads. Keep settings identical for comparisons.
- `LOAD_MEMORY_ONLY=1` measures memory. `LOAD_KEEP_FIXTURE=1` retains load shapes. `LOAD_BASELINE_DIR` and `MULTI_BASELINE_DIR` accept compiled local baselines.
- Check a cold reopen, checksums, idle release and relay closure. Separate Node, browser and container memory. Measure per-file contention, tail latency and saturation separately. Keep private host details and raw reports in ignored `test-results/`.

Short runs cannot establish long-term memory stability or capacity for image-heavy designs, complex components and fonts. The scan data does not include authentication, installation or independent CPU measurements.
