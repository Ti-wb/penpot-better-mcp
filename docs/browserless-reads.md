# Browserless reads

**English** · [繁體中文](browserless-reads.zh-TW.md) · [README](../README.md)

Use `read_document` with an editor URL. The gateway requests saved JSON using the signed-in session. Listing and reading work without a document handle, Chromium or the official MCP sidecar. Live layout, selection, rendering, image export and Plugin JavaScript need the editor.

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

## Consistency and limits

- Keep page, filters, fields and `snapshotId` fixed until `nextOffset` is `null`. On `SNAPSHOT_CHANGED` start over. Pass `expectedSnapshotId` when editing from this data. Unversioned views are independent fresh reads. Never splice them into a snapshot or use them as a precondition.
- The gateway serializes reads with file writes and waits for earlier saves. A recovery marker allows inspection of the current saved version while edits stay paused. It cannot confirm the original script. Reads do not extend an existing editor's idle timer. Changes still unsaved in other editors are invisible.
- Versioned reads initially download the entire file. Projection and batches limit client output. With a usable ETag, each request revalidates access with Penpot. A 304 still reparses cached JSON. Observed save requests evict the file. Session changes clear the cache. Network and permission failures never return stale data.
- Up to two backend reads run concurrently. Cached serialized JSON is limited to four files and 32 MiB total. Each decompressed response is limited to 32 MiB. Tool output is limited to 4 MiB. Shape batches allow 1,000 items and up to 32 selected fields. Decoding also needs temporary RAM.
- Only matching session cookies are sent to the configured site and subpath. Redirects are refused. These [backend commands](https://github.com/penpot/penpot/blob/2.20.0/backend/src/app/rpc/commands/files.clj) are version-sensitive. Check server compatibility after an upgrade.

## Evidence

`npm run test:reads` compares equal field scans against the Plugin, a second page with nested text, version conflicts, warm and cold queries and concurrent reads. The [performance guide](performance.md) includes decoded bytes, latency and limits. The [isolated write study](write-research.md) exercises actual team membership revocation with a second test account. Authorized editors can use [apply_changes](agent-guide.md#batch-edits) for supported objects.
