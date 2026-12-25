# 效能

[English](performance.md) · **繁體中文** · [首頁](../README.zh-TW.md)

## 寫入比較（隔離實驗）

[Browserless Write 實測](write-research.zh-TW.md)比較相同的建立、改名及換色工作，包含儲存和讀回驗證。另列 8 個 Agent 同檔操作、Chromium 記憶體，以及 Auto Layout、文字與元件的正確性差異。這些數據來自第一階段，未包含第二階段的 [MCP 工具](agent-guide.zh-TW.md#批次修改)與復原紀錄開銷。

## 已儲存內容與即時編輯器

在隔離的 Penpot 2.20.0 站點執行 `npm run test:reads`。同一頁 3,000 個矩形，比對 ID、名稱、座標與尺寸，每批 1,000 個。已啟動的 Gateway 各冷讀一次，只有外掛路徑包含開啟編輯器的時間。交錯暖讀各 12 次，這個樣本數下 p95 即最慢一次。

|  | 冷讀 · ms | p50 · ms | p95 / 最大值 · ms |
|---|---:|---:|---:|
| `read_document` | 301.67 | 129.21 | 368.36 |
| Plugin | 9,537.24 | 6,043.78 | 7,736.78 |

另一次延後寫入至讀回已儲存版本耗時 1,505.14 毫秒。2.20 外掛包含原生儲存等待。冷讀已儲存內容後 Node RSS 為 252.9 MiB，含測試與序列化工作，沒有 Chromium 程序。外掛冷讀後瀏覽器程序加總 RSS 為 2,042 MiB。相加可能重複計入共用記憶體。這些數字只代表當次的工作量及主機負載。

## 多頁檔案裡的一個物件

另一組測量讀取同一個目標物件並核對欄位。完整讀取經過欄位篩選，子樹查詢則回傳原始物件對照表。第二頁含一個畫板及 40 個文字物件。資料量以後端回應解碼後、欄位篩選前的本文計算，不含標頭與傳輸壓縮。

| 查詢 | 冷讀 ms | 冷讀 bytes | 暖讀 p50 / p95 ms | 暖讀 bytes |
|---|---:|---:|---:|---:|
| `get-file` 加欄位篩選 | 237.15 | 3,382,870 | 19.36 / 25.80 | 0 |
| `get-page` 物件子樹 | 52.32 | 975 | 51.48 / 55.36 | 975 |
| `get-page` 第二頁 | 20.45 | 83,166 | 18.96 / 23.92 | 83,166 |

統計查詢需 307 bytes，空的設計 token 回應沒有本文。子樹能大幅降低冷讀資料量。重複查詢時，已重驗的完整檔案即使要重新解析，這次仍比子樹快。分批或需核對修改版本時請用[快照讀取](browserless-reads.zh-TW.md)。網路延遲、後端負載與檔案結構會影響結果。

## 瀏覽器隔離

`npm run test:isolation` 每次開啟兩個小檔案，依 ABBA 順序測量獨立與共用 Chromium。Linux 的 PSS 會依各程序分攤共用記憶體。

| 策略 | 兩次 PSS MiB | 加總 RSS MiB | 關閉一個瀏覽器後中斷的編輯器數 |
|---|---:|---:|---:|
| 獨立 | 2,086 / 2,061 | 2,631 / 2,606 | 1 |
| 共用 | 2,090 / 1,971 | 2,436 / 2,318 | 2 |

兩組 PSS 量測範圍重疊。獨立瀏覽器可降低故障影響範圍，因此沿用獨立模式。可用 `PENPOT_MAX_WORKERS` 限制常駐數量。記憶體檢查只影響新啟動的編輯器，無法限制已執行分頁的用量。

## 重現

使用[隔離測試環境](testing.zh-TW.md)，依序執行各組測試。將檔案特性、主機限制、CPU 負載和網路延遲與結果一併保存在本機。

```bash
export PENPOT_MCP_ROUTING=paired
npm run test:reads
npm run test:isolation
npm run test:diagnostics
E2E_TARGETS_FILE=.state/fixture-220-targets.json npm run test:load
npm run test:reclamation
```

- 用 `READ_SHAPES`、`READ_SAMPLES` 調整讀取測試。用 `LOAD_SHAPES`、`LOAD_SAMPLES`、`LOAD_WRITES`、`LOAD_SOAK`、`RECLAIM_SHAPES` 和 `RECLAIM_ROUNDS` 調整其他測試。比較時維持相同條件。
- `LOAD_MEMORY_ONLY=1` 只量記憶體。`LOAD_KEEP_FIXTURE=1` 保留壓測圖形。`LOAD_BASELINE_DIR` 與 `MULTI_BASELINE_DIR` 可指定本機編譯後的基準版本。
- 核對重開檔案、內容校驗、閒置回收與中繼關閉。Node、瀏覽器和容器記憶體分開量測。另看同檔競爭、長尾延遲與超載行為。私有站點資訊與原始報告請留在 Git 忽略的 `test-results/`。

短期測試無法證明長期記憶體穩定性，亦不能預測含大量圖片、元件與字型的檔案容量。讀取比較未計入登入、安裝或獨立 CPU 測量。
