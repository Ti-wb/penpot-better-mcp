# Browserless reads

**English** · [繁體中文](browserless-reads.zh-TW.md) · [README](../README.md)

Use `read_document` with an editor URL. The gateway requests saved JSON using the signed-in session. Listing and reading work without a document handle, Chromium or the official MCP sidecar. Live layout, selection, rendering and Plugin JavaScript need the editor.

## Saved PNG fills

`export_shape({url, shapeId, mode:"fill"})` is available to edit credentials only. It waits behind previous writes and reads the saved shape on the requested page. The file must belong to the linked team. The gateway takes the media ID exclusively from that shape's single PNG fill. It requests the original from the same site's authenticated asset endpoint, checks MIME type, dimensions, chunk lengths and checksums, then revalidates access and the file snapshot before returning the image.

Use an optional `snapshotId` from `read_document` to reject stale targets. A conflicting `pageId`, multiple fills, redirects and responses exceeding the 4 MiB encoded limit are refused. The gateway reserves 1 KiB for metadata before base64 encoding. Use a live handle for rendered PNG or SVG and for other plugin-supported fills. An unresolved save blocks saved exports until review.

## Choose the smallest useful response

| `view` | Penpot command | Result | `snapshotId` |
|---|---|---|---|
| `summary` (default) | `get-file` | File, version, revision, pages, counts and edit access if provided | Yes |
| `shapes` | `get-file` | Selected raw fields on one page, paginated by ID | Yes |
| `stats` | `get-file-stats` | Whole-file statistics, including counts by type | No |
| `tokens` | `get-file-tokens` | DTCG design tokens, or `null` for no content | No |
| `page` | `get-page` | Page identity and saved object map | No |
| `subtree` | `get-page` | Object and descendants. Requires `objectId` and a page in the URL or `pageId` | No |

Tool calls below use pseudocode with decoded JSON results. Skip listing if you already know the URL.

```js
list_documents({})                              // teams
list_documents({teamId})                        // projects
list_documents({teamId, projectId, query})      // files
list_documents({teamId, query, searchFiles:true})

read_document({url})
read_document({url, view:"stats"})
read_document({url, view:"tokens"})
read_document({url, view:"page", pageId})
read_document({url, view:"subtree", pageId, objectId})

const fields = ["name", "type", "x", "y", "width", "height", "fills", "content"]
const batch = {url, view:"shapes", pageId, limit:500, fields}
const first = await read_document(batch)
if (first.nextOffset !== null) {
  await read_document({...batch, offset:first.nextOffset, snapshotId:first.snapshotId})
}
```

File items include `url`. Use `query` to filter a list. Team-wide search uses Penpot's `search-files` and returns `path` with team, project and file names. Show the paths when names collide. Lists omit deleted items and use `offset` with `nextOffset`, 100 items by default and up to 200. Each request fetches a fresh list. There is no cross-page snapshot for discovery.

For shapes, `pageId` defaults to the page in the link and then the first page. Supply up to 200 `shapeIds` or page through results. The root frame is excluded from shape scans and summary counts. Nested objects count individually. `id` is always returned. Other fields use backend camelCase keys. A `frame` corresponds to a Plugin board. Rich text lives in `content`.

## Temporary outages

For HTTP 502, 503, 504 and selected transient connection errors, the gateway retries each read at most twice, waiting 200 and 400 ms. Waiting and retries share up to three seconds after the first failure and stay within the original request timeout. If `Retry-After` exceeds the remaining time, the read fails immediately. Cancellation stops downloads and backoff for listings, files and saved PNG fills.

Certificate errors, access denials, 429 rate limits and malformed responses receive no retries. Failures never return stale cached data. On `BACKEND_UNAVAILABLE`, try reading again later. After a file creation or edit, only verification reads can repeat. If the outcome is uncertain, check saved data before taking further action.

## Consistency and limits

- Keep page, filters, fields and `snapshotId` fixed until `nextOffset` is `null`. On `SNAPSHOT_CHANGED` start over. Pass `expectedSnapshotId` when editing from this data. Unversioned views are independent fresh reads. Never splice them into a snapshot or use them as a precondition.
- The gateway serializes reads with file writes and waits for earlier saves. If the shared check budget expires before a check can start or before a clean idle tab settles, retry the read on `READ_TIMEOUT`. When an unconfirmed save pauses editing, even the first authorized read returns the saved version with `unsavedEdits: true`, `warning` and `recovery`. Recent edits may be missing. Writes stay paused for [local review](linux.md). This also applies when a different client made the edit. A read cannot confirm the original script. Reads do not extend an existing editor's idle timer. Changes still unsaved in other editors are invisible.
- Versioned reads initially download the entire file. Projection and batches limit client output. With a usable ETag, each request revalidates access with Penpot. After a 304, the reader reuses available page counts, shape data and sorted IDs. When an index does not fit, the reader can retain file and page metadata for summaries, up to 64 KiB per file measured as JSON. Shape queries without an index still parse the file again. Batch preflight and verification always request fresh data. Observed save requests evict the file. Session changes clear the cache. Network and permission failures never return stale data.
- Up to two backend reads run concurrently. Cached serialized JSON is limited to four files and 32 MiB total. Each decompressed response is limited to 32 MiB. Tool output is limited to 4 MiB. Shape batches allow 1,000 items and up to 32 selected fields. Decoded indices share a separate 16 MiB budget measured by serialized input size. Smaller files have priority so switching files can reuse more indices. Heap use for these indices and temporary decoding can exceed the input size.
- Only matching session cookies are sent to the configured site and subpath. Redirects are refused. These [backend commands](https://github.com/penpot/penpot/blob/2.20.0/backend/src/app/rpc/commands/files.clj) are version-sensitive. Check server compatibility after an upgrade.

## Evidence

`npm run test:reads` compares equal field scans against the Plugin, a second page with nested text, version conflicts, warm and cold queries and concurrent reads. The [performance guide](performance.md) includes decoded bytes, latency and limits. The [isolated write study](write-research.md) exercises actual team membership revocation with a second test account. Authorized editors can use [apply_changes](agent-guide.md#batch-edits) for supported objects.
