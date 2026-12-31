# Performance

**English** · [繁體中文](performance.zh-TW.md) · [README](../README.md)

The first README chart and table compare two routes through Better MCP (reads on `c603677`, writes on `66a8cd0`) on a local Docker installation of Penpot and official MCP 2.20.0. The browser route uses the official Plugin API in managed Chromium. The direct route reads saved data or submits supported changes to Penpot. Both start signed in with services running. Timings exclude AI inference. We divide plugin time by direct time before rounding for display.

## Batch PNG previews

### Single-editor concurrency and pixel readback

We used one editor on the same six-vCPU host with Chromium 153, SwiftShader and stock Penpot 2.20.0. The fixture had 969 objects on 40 mobile boards (390 × 844). On `135bda4` we rotated the order of eight configurations over eight rounds. Each HTTP MCP request rendered 40 fresh 1× PNGs and included both permission and version checks. We also tested each configuration immediately after changing three boards. All 2,880 PNGs in these 72 batches had the expected order and dimensions and matched individual official `export_shape` calls by SHA-256.

| One editor, 8 batches per configuration | Median · ms | Slowest · ms |
|---|---:|---:|
| One at a time | 2,286 | 2,701 |
| Default concurrency 3 | 2,236.5 | 2,321 |
| Concurrency 4 | 2,228.5 | 2,279 |
| Submit all 40 together | 2,237 | 2,317 |
| Refill each of 3 slots as it finishes | 2,249 | 2,455 |
| Flush WebGL commands early | 2,224 | 2,300 |
| Reuse one pixel buffer and read it immediately | 2,277 | 2,342 |
| Local redraw experiment below | 1,375 | 1,412 |

In a separate run of [the single-editor diagnostic](testing.md#isolated-penpot-2200), 40 calls to `shape.export` spent 1,673 of 1,705 ms inside the calls before they returned their Promises. Three rounds of WebGL2 timing gave a median of 1,035 ms for 40 full reads. Reading one pixel first took 1,057 ms across the batch and the subsequent full reads took 17 ms. Repeating a full read took 13 ms. The first read waits for queued drawing on this renderer. The second read is a same-surface control. A pixel buffer still has to supply the bytes before the synchronous export continues.

We kept the native schedule. The concurrency and transfer changes saved at most 0.6% in median time. Local redraw depends on shader fingerprints, buffer layouts and exact dimensions and still missed one second. The diagnostic uses `npm run test:preview-skia -- --single` on an isolated site. It measures dispatch and readback only. The discarded scheduling and buffer prototypes are excluded.

**Memory fix.** The MCP SDK kept abort listeners attached after requests completed, retaining upstream PNG responses. Each export now has its own signal. The adapter stops forwarding cancellation on either success or failure. In a fresh process we ran blocks of six batches in fixed, original, original, fixed order and forced Node garbage collection only between blocks. Summing post-collection heap growth across the two blocks per version gave 30.96 MiB for the original and 7.03 MiB with the fix. This measures retained Node heap. Chromium and peak process memory are outside that comparison. Median latency was 2,239 and 2,229.5 ms respectively.

### Experimental local redraw on 2.20.0

**Test only. The shipped `preview_boards` path is unchanged.** The [experiment](../test/skia/benchmark.mjs) uses stock Penpot, WASM and Plugin builds. It temporarily intercepts WebGL2 calls on the editor canvas during export. Skia can composite an entire board after drawing a small object on a transparent 1024 × 1024 scratch surface. After checking the shaders, projection, vertices, indices, texture and blend state, the experiment scissors specific composites and clears to the object bounds plus two pixels. It also skips redundant clears of known transparent surfaces. All 40 images are rendered afresh at 1× on every call.

We used two independently created files on six vCPUs with Chromium 153 and SwiftShader. Each had 969 objects across 40 mobile boards (390 × 844), including images, Chinese and English text and transparency. We rotated the order of the five configurations over five rounds per file. Timings run from the HTTP MCP request with the editors open through receipt of all PNGs, including both permission and version checks. Each editor used export concurrency 3.

| Configuration | Median · ms | Slowest · ms | Under 1 s |
|---|---:|---:|---:|
| 1 editor, native | 2,293.5 | 2,330 | 0/10 |
| 3 editors, native | 1,575 | 1,646 | 0/10 |
| 1 editor, local redraw | 1,375 | 1,434 | 0/10 |
| 2 editors, local redraw | 1,006.5 | 1,022 | 4/10 |
| 3 editors, local redraw | 840.5 | 861 | 10/10 |

With three editors and local redraw, the initial batches took 925 and 952 ms. Eight calls immediately after edits to three boards took 829–976 ms. Adding rotation, shadows, blending, blur, gradients, clipping, dashed strokes and nested boards brought the range to 1,318–1,460 ms over six calls. In 79 validated batches all 3,160 PNGs, including 2,080 with local redraw, had the expected order and dimensions and matched individual official `export_shape` calls by SHA-256. The deliberately stale controls below are separate.

Opening each additional editor took 6.26–6.44 s. After the initial batch at each editor count, PSS measured 1,413–1,421 MiB for one editor, 2,497–2,500 MiB for two and 3,514–3,525 MiB for three. It reached 3,879–3,897 MiB after the effects tests. These are checkpoints for Node and Chromium only. Peak memory may be higher.

When we delayed collaboration events, both saved-version checks passed while a replica returned an old PNG. Checking each replica’s `revn` before and after export withheld the entire batch in both trials. In the second trial we kept the replica behind and retried with the native primary editor. Rejection and retry together took 2,927 ms. This only tests one type of lag. Matching revisions cannot establish font or image readiness. Shader and buffer layouts are internal details. Other browsers, GPUs, dimensions and Penpot versions require separate validation.

Follow the [local fixture instructions](testing.md#isolated-penpot-2200), set `PENPOT_MCP_ROUTING=paired` and run `npm run test:preview-skia`. Each run creates and removes a dedicated test team and writes `test-results/preview-skia.json`.

### Memory and preview scale on 2.20.0

We used 40 mobile boards (390 × 844) with 969 objects, including image fills, transparency and Chinese and English text. On a shared six-vCPU host with Chromium and SwiftShader, we ran three live batches per editor in baseline, tuned, tuned, baseline order. A fifth editor alternated native thumbnail scales, captured a full 1× batch in 4.494 s and replayed it eight times. The timer includes both saved-version and permission checks. All 1,320 PNGs matched the reference bytes by SHA-256. The references came from individual `export_shape` calls for 1× and separate native `shape.export` calls at each smaller scale.

| 40 boards · warm HTTP MCP | Calls | Median · ms | Slowest · ms | Under 1 s |
|---|---:|---:|---:|---:|
| 1× live on `1533bba` | 6 | 2,970 | 3,777 | 0 |
| 1× live after tuning | 6 | 2,948 | 3,336 | 0 |
| 0.5× live (195 × 422) | 6 | 2,551.5 | 2,991 | 0 |
| 0.25× live (98 × 211) | 6 | 1,214.5 | 1,636 | 1 |
| 1× snapshot replay | 8 | 437.5 | 536 | 8 |

Live 1× missed the one-second target. A warm 2.20 page can settle during the initial snapshot check. The managed editor also limits V8 heap growth between collections, which can mean more frequent collection on large edits. For the live 1× comparison, peak summed RSS was **2,018 → 1,744 MiB** and the highest PSS just after a call was 1,697 → 1,425 MiB. Median opening time including a saved read was 8.606 → 8.493 s (two starts per build). Median CPU time per 1× batch increased from 8.025 to 8.940 CPU seconds. We measured Node and its Chromium descendants. RSS sampling every 75 ms may miss brief spikes and count shared memory more than once. Host load varied and rose during the thumbnail test. This run shows little change in live 1× latency.

We also rotated the modes in a single warm editor over six rounds without resource sampling. Median / slowest times in milliseconds were **2,648.5 / 3,044** for a fresh 1× capture, **1,366.5 / 1,766** at 0.5×, **857 / 1,105** at 0.25× and **355.5 / 371** for immediate 1× replay. All 960 PNGs matched. Four of six 0.25× calls and all six replays took less than a second. The host was less busy during these rounds, so the time differences between runs cannot be attributed to sampling alone.

[Snapshot replay](agent-guide.md#batch-board-previews) uses a prior capture and still probes the editor. It saves no rendering work on a miss. The CPU raster experiment differed on all 40 boards. An experimental WebGL optimization reduced just the render step from 2.398 to 1.013 s on this file but depended on internal shaders and framebuffer operations. Both experiments stayed out of the gateway.

### Earlier batching comparison

Warm HTTP MCP calls alternated on local Penpot 2.20.0. Times show **median / slowest**. The previous Plugin script from `3709b14` took up to ten boards per request. The script in `1533bba` looks up each board directly by ID and handles 40 mobile boards in one request. Both kept the official layout wait and checked version and permissions before and after each batch. The three files had 243, 641 and 969 objects, including Chinese and English text, images and transparency. Every PNG matched the official `export_shape` output in every round.

| Boards | Rounds | Previous · s | Updated · s | Median speedup |
|---|---:|---:|---:|---:|
| 10 mobile (390 × 844) | 6 | 1.246 / 1.278 | 0.844 / 0.855 | 1.48× |
| 10 desktop (1440 × 960) | 4 | 4.813 / 4.859 | 3.793 / 3.880 | 1.27× |
| 40 mobile (390 × 844) | 4 | 10.977 / 11.039 | 2.388 / 2.491 | 4.60× |

Six CPUs and two browser slots gave `auto` a limit of three simultaneous exports per batch. On this 2.20 Chromium setup with SwiftShader, most gains came from avoiding tree scans and combining requests. In a separate serial run with the updated code, 40 boards took a median of 4.085 s in four batches and 2.495 s in one batch (four runs each). Median CPU time for 40 boards dropped from 17.4 to 7.3 seconds with the new auto setting, counting only the Node process and its Chromium subprocesses. Peak summed RSS was 2,407 MiB before and 2,400 MiB after. Sampling every 80 ms can miss short spikes and count shared pages twice.

On 2.18.6 the exporter could overlap work. Ten 390 × 844 boards with rectangles and text took a median of 26.483 s with the previous script, 10.378 s on `auto` and 8.691 s with four simultaneous exports. These timings cover the gateway call with a warm editor, two runs per setting. Slowest times were 26.775, 10.422 and 8.755 s respectively. All 60 PNGs matched the official exports. A shared exporter may need a lower [concurrency limit](linux.md).

Run `npm run test:preview -- --benchmark` on the [isolated fixture](testing.md) to compare local concurrency settings with 40 simpler boards and check official output each time. Results depend on the rendering engine, design and exporter load.

## Saved reads and live editor scans

On an isolated Penpot 2.20.0 instance, `npm run test:reads` compared 3,000 rectangles with matching IDs, names, coordinates and dimensions, in batches of 1,000. Cold scans ran once per path inside a running gateway. Only the Plugin path launches an editor. Warm scans alternated for 12 samples each. With that sample count the 95th percentile equals the slowest sample.

|  | Cold · ms | p50 · ms | p95 / max · ms |
|---|---:|---:|---:|
| `read_document` | 265.04 | 23.49 | 30.05 |
| Plugin | 9,126.80 | 3,311.70 | 3,537.01 |

Looking up one rectangle on the same page took **4.11 ms** via `read_document` and **1,060.34 ms** via the Plugin at p50. The slowest of 12 warm lookups took 8.05 and 1,197.12 ms respectively. Both paths returned the same six fields. The [read benchmark](../test/browserless.ts) times all calls for a scan, including the result check. The explicit save flush between read trials falls outside the timer.

A deferred change followed by a saved read took 1,457.91 ms in one trial. The 2.20 Plugin includes a native save wait. Node RSS after the cold saved scan was 250.8 MiB, including test and serialization work. Chromium used no processes on that path. Browser processes after the cold Plugin scan summed to 1,904 MiB RSS. Summed RSS can count shared pages more than once. Results describe this workload and host load only.

## Repeated reads across gateway versions

This comparison measures **direct reads on two versions of Better MCP**. Two local HTTP MCP gateways read the same saved file on Penpot 2.20.0, alternating which went first. Both revalidated each batch with Penpot. Scans used batches of 1,000. We checked the results after timing each pair. The files and timing boundaries differ from the plugin comparison above.

| Warm read | Trials per version | `9521ca1` p50 / p95 / max (ms) | `b0a66c3` p50 / p95 / max (ms) | Speedup |
|---|---:|---:|---:|---:|
| Scan 3,000 rectangles | 80 | 51.08 / 55.53 / 60.46 | 13.16 / 17.39 / 22.71 | 3.88× |
| 8 simultaneous lookups among 3,000 | 80 | 100.73 / 110.06 / 125.09 | 17.87 / 22.22 / 25.27 | 5.64× |
| Look up one of 12,000 | 80 | 46.15 / 56.85 / 78.73 | 4.38 / 5.14 / 5.62 | 10.54× |
| Look up one of 24,000 | 90 | 102.56 / 136.54 / 149.87 | 102.19 / 139.70 / 149.88 | 1.00× |
| Summarize a file of 24,000 | 90 | 102.37 / 134.80 / 157.46 | 4.55 / 5.35 / 5.67 | 22.50× |

After a 304, the [read index](browserless-reads.md) avoids repeated decoding and sorting when the file fits. The 24,000-rectangle file exceeded the shared 16 MiB input budget, so only its summary benefited. In three runs with synthetic files totaling 14.8 MiB, the index in `160be39` increased median retained Node heap after garbage collection by 24.92 MiB over `9521ca1`. The index code was unchanged in `b0a66c3`.

## Batch edits over HTTP MCP

The [write benchmark](../test/write/mcp.ts) compares `apply_changes` in its default mode with a hand-written `execute_code` script using the official plugin. Both use the same gateway with on-disk recovery and equivalent files of independent root rectangles. The clock runs from the client call through confirmed save. This includes the direct tool's built-in preflight and readback. After timing each pair, the test independently checks the saved results on both files. No preview, fixture creation or independent check is timed.

| Workload | Trials per route | Plugin p50 / max (ms) | Direct p50 / max (ms) | Speedup |
|---|---:|---:|---:|---:|
| Create 100, cold | 3 | 5,367.74 / 6,501.68 | 46.19 / 53.92 | 116.21× |
| Create 1,000, cold | 3 | 17,532.00 / 17,957.00 | 348.54 / 371.08 | 50.30× |
| Rename and recolor all 100 | 12 | 312.51 / 332.76 | 41.91 / 44.27 | 7.46× |
| Recolor all 1,000 | 12 | 2,118.95 / 2,496.60 | 231.13 / 272.05 | 9.17× |
| Rename one of 1,000 | 12 | 432.63 / 484.08 | 154.31 / 162.99 | 2.80× |
| Eight clients, eight renames in a file of 100 | 12 | 645.58 / 717.95 | 224.03 / 240.92 | 2.88× |

- Cold trials use fresh files. The plugin opens a new Chromium editor and creates the entire batch in one script. Warm trials reuse the last file pair and keep the editor open. The benchmark alternates which route goes first.
- Each batch uses one call per route. Changing both name and fill on 100 rectangles uses 200 operations. Changing 1,000 fills reaches the 1,000-operation limit. Even one rename requires the direct tool to load and verify the file, which reduces the gain on sparse edits.
- The eight-client row measures elapsed time until all eight separate calls finish. They share a credential and edit distinct layers in one file through its queue. This lets the plugin reuse a single warm editor. [Separate-credential acceptance](../test/apply-changes.ts) covers conflict handling.

The write run used Linux, a Ryzen 9 7945HX and Node 22.23.3. All samples are included. We use nearest-rank percentiles, so p95 equals the maximum at these sample sizes. See the earlier [Phase 1 study](write-research.md) for memory, layout and component checks. Its timings exclude HTTP MCP and the recovery journal.

## Hybrid routing and correctness

This run compares Browser on gateway `44f6520` against the added direct routes using the same HTTP MCP tools. We measured properties and original image retrieval on `f92c65a` and boards on `7c1a18d`. The gateways shared an isolated Penpot 2.20.0 site. Writes alternated between equivalent files. Timings include queueing, preflight, journaling, save confirmation and readback. Only cold Browser runs include editor startup. Independent checks, reopening and image comparison are outside the timer. All samples are included, in milliseconds.

| Task | Trials per route | Previous Browser p50 / max | Browserless p50 / max | Speedup |
|---|---:|---:|---:|---:|
| Rename one board | 12 | 100.36 / 155.63 | 41.64 / 64.96 | 2.41× |
| Rename 11 text layers | 12 | 3,563.27 / 3,614.48 | 40.53 / 42.00 | 87.92× |
| Recolor 10 Flex children | 12 | 503.67 / 587.47 | 42.50 / 48.36 | 11.85× |
| Recolor 100 layers on a fixed board | 12 | 3,657.73 / 3,820.23 | 49.97 / 55.81 | 73.20× |
| Rename 100 layers on a fixed board | 12 | 3,606.43 / 3,720.19 | 46.40 / 57.92 | 77.72× |
| Recolor three boards | 12 | 211.23 / 305.07 | 40.04 / 44.15 | 5.28× |
| Rename and recolor a root ellipse and path | 12 | 209.91 / 217.22 | 39.21 / 47.04 | 5.35× |
| Mixed edits across 126 layers | 12 | 7,701.68 / 8,139.29 | 51.49 / 58.58 | 149.58× |
| Fixed board and 100 rectangles, cold | 3 | 5,309.64 / 5,580.58 | 55.12 / 63.45 | 96.33× |
| Append 10 to the same board | 12 | 276.00 / 432.30 | 48.73 / 54.22 | 5.66× |
| Row, column and 32 rectangles, cold | 3 | 7,467.62 / 7,510.35 | 33.15 / 40.42 | 225.27× |
| Retrieve original PNG fill, warm | 20 | 422.22 / 424.90 | 8.37 / 11.82 | 50.44× |

The plugin now looks up targets via `currentPage.getShapeById` when available. We reran the warm comparison on equivalent fresh files, with 12 trials per route. Use this newer Browser baseline for collaboration. Renaming one board showed no clear improvement.

| Warm task | Updated Browser p50 / max | Browserless p50 / max | Speedup |
|---|---:|---:|---:|
| Rename one board | 100.93 / 148.65 | 42.20 / 52.91 | 2.39× |
| Rename 11 text layers | 3,100.21 / 3,111.34 | 40.75 / 42.82 | 76.08× |
| Recolor 10 Flex children | 134.38 / 221.10 | 40.90 / 42.50 | 3.29× |
| Recolor 100 layers on a fixed board | 254.20 / 297.88 | 49.31 / 53.94 | 5.16× |
| Rename 100 layers on a fixed board | 216.56 / 228.55 | 47.17 / 56.98 | 4.59× |
| Mixed edits across 126 layers | 3,333.96 / 3,342.56 | 51.05 / 57.59 | 65.31× |

- Each property run covered 96 batches and 5,640 operations per route. Only requested fields could change. The mixed batch included 126 renames and 115 fill replacements. Text edits here changed layer names only.
- The [board regression](../test/write/boards.ts) maps UUIDs and compares complete objects, paint order, plugin child order, native reflow after a gap change and PNGs after reopening. The direct Flex route uses single-precision [bounds projection](https://github.com/penpot/penpot/blob/2.20.0/render-wasm/src/math.rs#L165-L197) and [anchor advancement](https://github.com/penpot/penpot/blob/2.20.0/render-wasm/src/shapes/modifiers/flex_layout.rs#L607-L685). A distant column once differed by 0.001953125 px at its last child despite identical PNGs. Its coordinates now match exactly. The 96 × 580 test board exports at 96 × 581 on both routes.
- All 85 PNG pairs across both property runs, fixed boards, fractional coordinates, new Flex layouts and reflow tests matched byte for byte. Separately, the same 512 × 256 PNG fill (1,439 bytes) took 4,532.24 ms including editor startup vs. 19.07 ms directly in a single cold trial. All 42 responses including warm trials matched the original. Warm p95 was 424.72 and 10.51 ms respectively.
- These synthetic measurements on an isolated host include just three cold board batches per workload. Other designs, sites and versions may perform differently. Undo parity was not tested. Run [`npm run test:changes`](testing.md) to check current routing and results.

## One object in a multi-page file

A separate comparison used the same target object and verified its fields. Full reads return a projected shape. Subtree reads return the raw object map. A second page contained a board with 40 text objects. Bytes measure the decoded backend body before projection, excluding headers and transport compression.

| Query | Cold ms | Cold bytes | Warm p50 / p95 ms | Warm bytes |
|---|---:|---:|---:|---:|
| `get-file` + projection | 231.86 | 3,382,869 | 3.92 / 4.74 | 0 |
| `get-page` subtree | 54.76 | 975 | 52.21 / 57.76 | 975 |
| `get-page` second page | 18.49 | 83,166 | 17.96 / 19.65 | 83,166 |

Statistics required 306 bytes. The empty design token response had no body. Subtrees saved substantial cold transfer. A revalidated `get-file` lookup still contacts Penpot, but a 304 has no response body and allows the gateway to reuse the index. Use [snapshot reads](browserless-reads.md) for pagination and changes that depend on a version. Network latency, server load and file structure can change the comparison.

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
