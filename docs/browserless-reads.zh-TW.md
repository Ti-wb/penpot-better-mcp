# 免瀏覽器讀取

[English](browserless-reads.md) · **繁體中文** · [首頁](../README.zh-TW.md)

直接把編輯器連結交給 `read_document`。Gateway 使用已登入的帳號向 Penpot 取得已儲存的 JSON。搜尋和讀取都不必開檔、啟動 Chromium 或官方 MCP。即時排版、選取狀態、渲染與執行 Plugin JavaScript 需要編輯器。

## 已儲存的 PNG 填圖

`export_shape({url, shapeId, mode:"fill"})` 只開放給編輯連線。工具等待同檔前序寫入完成，確認檔案屬於連結指定的團隊，讀取指定頁面內的圖層。媒體 ID 只取自該圖層唯一的 PNG 填圖。Gateway 向同一站點的資產端點以登入狀態取得原檔，確認 MIME、尺寸、區塊長度及校驗碼，回傳前再次核對權限與檔案快照。

可傳入 `read_document` 的 `snapshotId` 避免取得過期版本。若 `pageId` 衝突、填圖有多層、需要重新導向或編碼後超過 4 MiB，會拒絕回傳。上限包含為中繼資料預留的 1 KiB。渲染 PNG、SVG 或讀取外掛支援的其他填圖請使用即時 handle。儲存結果待確認時，須先完成復原審查。

## 如何選擇讀取方式

| `view` | Penpot 指令 | 回傳內容 | `snapshotId` |
|---|---|---|---|
| `summary`（預設） | `get-file` | 檔名、版本、修訂序號、頁面、數量及後端提供的編輯權限 | 有 |
| `shapes` | `get-file` | 單頁圖形的指定原始欄位，依 ID 排序分批 | 有 |
| `stats` | `get-file-stats` | 全檔統計，含圖形類型數量 | 無 |
| `tokens` | `get-file-tokens` | DTCG 設計 token，沒有內容時回傳 `null` | 無 |
| `page` | `get-page` | 頁面識別與已儲存的物件對照表 | 無 |
| `subtree` | `get-page` | 物件和子孫。須提供 `objectId` 與頁面，頁面可由網址或 `pageId` 指定 | 無 |

以下用虛擬碼示範工具參數和解碼後的結果。有網址就可略過清單查詢。

```js
list_documents({})                              // 團隊
list_documents({teamId})                        // 專案
list_documents({teamId, projectId, query})      // 檔案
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

檔案項目含 `url`。`query` 可依名稱篩選清單。跨專案搜尋使用 Penpot 的 `search-files`，傳回包含團隊、專案、檔名的 `path`。遇到同名請列出路徑供確認。清單略過已刪除項目，每次重新查詢，預設 100 筆、最多 200 筆。把 `nextOffset` 當作下一批的 `offset`，清單跨批沒有版本保證。

圖形查詢省略 `pageId` 時先用連結中的頁面，其次用第一頁。可以指定最多 200 個 `shapeIds`，或分批讀取。圖形查詢和摘要計數排除根框架，巢狀物件逐一計數。固定回傳 `id`，其他欄位採用後端 camelCase 名稱。`frame` 相當於外掛的 board，富文字在 `content`。

## 連線暫時失敗

遇到 HTTP 502、503、504 或部分暫時性連線錯誤時，Gateway 對每筆唯讀請求最多重試兩次，依序等待 200、400 毫秒。第一次失敗後的等待與重讀合計最多 3 秒，且不延長原請求的逾時上限。若 `Retry-After` 超過剩餘時間，就直接回報失敗。收到取消訊號會停止清單、文件或填圖的下載與重試。

憑證驗證失敗、權限不足、429 限流或內容異常時不重試，也不回傳過期快取。若回報 `BACKEND_UNAVAILABLE`，請稍後再讀。建檔和修改完成後，只有讀回驗證可重試。若寫入結果不明，先核對已儲存的內容，避免重送。

## 一致性與限制

- 固定頁面、條件、欄位與 `snapshotId`，直到 `nextOffset` 為 `null`。收到 `SNAPSHOT_CHANGED` 時重新開始。依據這份資料修改時傳入 `expectedSnapshotId`。無版本的查詢每次獨立讀取，不可拼接成快照或作為寫入版本條件。
- 同檔讀寫依序進行，讀取會等待先前儲存。若輪到檢查時已無剩餘時間，或未修改的閒置分頁來不及完成穩定檢查，收到 `READ_TIMEOUT` 可重新讀取。若因無法確認儲存而暫停編輯，第一次通過授權的讀取就會回傳已儲存版本，並附上 `unsavedEdits: true`、`warning` 和 `recovery`。即使由另一個用戶端編輯也適用。這份資料可能缺少最近的修改，無法證實先前腳本的結果。寫入會暫停，等待[管理者核對](linux.zh-TW.md)。讀取不會延長編輯器的閒置時間，也看不到其他編輯器中尚未儲存的修改。
- 有快照的查詢首次下載整份檔案，欄位和分批只影響輸出量。有可用 ETag 時，每次仍向 Penpot 重驗存取權。收到 304 後，可重用索引裡的頁面計數、圖形資料和已排序的圖形 ID。索引額度不足時可保留檔案與頁面摘要，每檔以序列化後 64 KiB 為限。查詢圖形時若沒有索引，仍需重新解析檔案。批次寫入前的檢查與寫入後的驗證都重新取得完整資料。觀察到儲存請求即淘汰該檔快取，登入狀態改變時清除快取。網路或權限異常不會回傳舊資料。
- 後端最多兩筆並行讀取。快取最多四份序列化檔案、合計 32 MiB。單次解壓後的回應上限 32 MiB，工具輸出上限 4 MiB。每批最多 1,000 個圖形、32 個自選欄位。解析後的索引另有共用額度，依序列化檔案大小合計最多 16 MiB。優先保留較小檔案的索引，讓多檔輪讀時能重用更多索引。索引和暫時解析的實際記憶體用量可能更高。
- 只將符合條件的登入 Cookie 送到設定的站點與路徑，拒絕重新導向。[後端指令](https://github.com/penpot/penpot/blob/2.20.0/backend/src/app/rpc/commands/files.clj)會隨版本變動，升級後需重新驗證相容性。

## 驗證

`npm run test:reads` 比對外掛與直接讀取相同欄位的結果，涵蓋第二頁的巢狀文字、版本衝突、冷暖查詢與並行讀取。[效能說明](performance.zh-TW.md)列出解碼後的資料量、延遲與限制。[隔離寫入研究](write-research.zh-TW.md)以第二個測試帳號驗證真實團隊撤權。已授權的編輯連線可用 [apply_changes](agent-guide.zh-TW.md#批次修改) 修改支援的物件。
