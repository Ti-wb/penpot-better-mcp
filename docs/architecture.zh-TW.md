# 架構與診斷

[English](architecture.md) · **繁體中文** · [首頁](../README.zh-TW.md)

```mermaid
flowchart LR
  C[MCP clients] -->|HTTP| G[Gateway]
  S[setup connect] -->|HTTP| G
  A[Local operator] -->|Unix socket| G
  G --> Q[One FIFO per file]
  G -->|Discovery| D[BackendReader]
  Q -->|Saved state and PNG fills| D
  Q -->|apply_changes| T[Batch validation]
  T -->|Eligible direct edits| D
  T -->|Browser| W
  Q --> J[Local recovery journal]
  Q --> W[Bounded browser pool]
  W --> U[Private official MCP]
  U <--> R[WebSocket relay]
  R <--> P[Managed editor and Plugin]
  P --> B[Penpot site]
  D --> B
```

## 授權與連線

- 每份安裝對應一個站點及一位登入者。Linux 精靈建立私有登入檔與個別 client 憑證。每次 HTTP 請求都核對目前的授權、站點及登入檔指紋。唯讀連線只註冊三項查詢工具。降權時會等待已接受的工作結束，並關閉受影響的編輯器。
- `./setup connect` 使用 SDK 將 stdio 請求轉送至同一個本機 HTTP 服務。Compose 以 `flock` 鎖定復原目錄，限制同一份安裝只啟動一個 Gateway。獨立部署之間不共用排程。手動模式的單一 token 具有完整編輯權限。
- 除了本機 loopback 測試站，一律使用 HTTPS。編輯器、後端與外掛中繼共用站點子路徑。拒絕分享與檢視連結、衝突 ID 及跨站連結。開檔時若未指定頁面，會綁定實際開啟的頁面。回收後仍保留 handle 的目標頁面。
- 精靈用 `PENPOT_MCP_ROUTING=paired` 搭配固定的私有官方 `--multi-user` 服務。每次重建受管分頁時，HTTP 與 WebSocket 同時換用新的內部配對 token。中繼只轉送該站的 MCP socket，不解析握手。官方負責選擇唯一 session，或在無法判斷時拒絕派送。配對 token 僅供內部路由，勿公開上游連接埠。
- 手動部署預設 `explicit`。中繼在支援的版本取得已確認的 `sessionId`。舊版 2.18 使用 token 配對。協作流量照常連回 Penpot。

## 批次派送

`apply_changes` 在同一檔案的佇列中排空前一筆修改，重新讀取權限與文件，再選取整批路徑。文件格式 67、無受管編輯器且政策允許時，符合條件的圖層屬性、獨立矩形、固定畫板及新建單行 Flex 版面可直接送出一次 `update-file`。建立物件前檢查父層關係並計算邊界，讀回時核對修改物件及相關父層的完整欄位與繪製順序。後端確認必須符合本次 session、檔案和版本。外掛路徑取得瀏覽器名額後再驗一次快照。兩者都在派送前寫入復原紀錄，讀回目標欄位確認後才清除。詳見[批次修改](agent-guide.zh-TW.md#批次修改)。

## 排程與資源

以正規化後的檔案 ID 選取佇列，同檔跨頁與不同憑證共用一條佇列。每組憑證及檔案有獨立的編輯器、handle 與外掛暫存。切換憑證前先確認儲存。預設最多兩個獨立瀏覽器。直接讀取共用同檔佇列，不會延長閒置期限或占用新的瀏覽器，每次請求均向 Penpot 重驗。詳見[讀取限制](browserless-reads.zh-TW.md)。

只回收閒置的編輯器。預設閒置十分鐘回收，失敗時下個週期重試。若 Node 回報可用記憶體低於 512 MiB，啟動新編輯器前會先嘗試回收閒置資源，仍不足時可回傳 `MEMORY_PRESSURE`。瀏覽器數量無法限制個別檔案的記憶體。外掛回應後清除 inspector 參照，保留 MCP 日誌和外掛暫存，不強制執行 GC。詳見[效能](performance.zh-TW.md)。

編輯器停滯、分頁遺失或清理失敗後，重建前會先關閉原瀏覽器，再於同一名額內重新檢查記憶體。若仍不足，會釋放空名額並保留 handle。確認儲存或經核准放棄修改後，先等瀏覽器環境關閉，最多 10 秒，再並行關閉瀏覽器與上游 client，各等最多 10 秒。若關閉失敗且瀏覽器仍連線，會保留名額並回傳 `BROWSER_CLOSE_FAILED`。確認舊瀏覽器退出後才能重開。

每檔最多 32 個工作，全域 128 個。含開檔中的預留數，最多 128 個 handle。HTTP 本文上限 1 MiB，腳本上限 100,000 字元。`PENPOT_TIMEOUT_MS`（預設 120000 毫秒）分別限制排隊等待和單次上游呼叫。排隊逾時或取消的工作會在派送前移除。關閉文件、前一筆儲存與已派送的修改仍會繼續。指定版本的工作會等待前次儲存，準備正確頁面，在派送前比對快照。腳本內再次核對目標，匯出另作檢查。

`PENPOT_SAVE_REPLY_MS` 預設以 55,000 毫秒為回覆目標，含排隊時間，最高採用 `PENPOT_TIMEOUT_MS`。只有腳本成功後仍在確認儲存，或批次已送出仍在驗證時，才可能回覆 `SAVE_PENDING`。執行中的外掛或後端呼叫仍可能超過目標。即使用戶端斷線，原工作仍持有佇列、編輯器和寫入紀錄直到驗證結束。診斷會分別記錄提早回覆的 `save_pending` 事件與最終結果。

未使用的 handle 會在 `PENPOT_HANDLE_TTL_MS`（預設一小時）後過期，每分鐘至少檢查一次。容量已滿時，成功開檔才會取代閒置超過 `PENPOT_IDLE_MS`（預設十分鐘）且最久未使用的 handle。排隊和執行中的工作會保留 handle。開檔中途取消不會發出 handle。清空 worker 仍會先確認儲存。單獨回收瀏覽器不會讓 handle 失效。

`scope:"management"` 會暫停接受新工作，等先前操作與儲存完成，執行已授權的腳本，結束後即使瀏覽器關閉失敗也會清除全部 handle 和快取。此時原結果會在 `_meta.cleanupError` 附上 `BROWSER_CLOSE_FAILED`，請勿因此重送腳本。腳本或儲存錯誤優先於清理警告。仍有檔案待復原時會拒絕管理操作。任意 JavaScript 必須由受信任的工具主動宣告範圍。排程器無法提供跨系統交易，也無法將 `penpotMgmt` 的權限限於一份檔案。

## 儲存與核對

1. 派送前在 `.state/recovery` 建立私有紀錄。檔名取站點與文件 ID 的雜湊，內容只有隨機 ID、時間與原因。若剛寫入紀錄便中斷，即使腳本尚未執行，也會保守暫停。
2. 在已就緒的 2.20 工作區，官方外掛即使在延後模式也會執行 `waitForSave`。成功回應且無未完成或失敗的儲存請求時可確認儲存。腳本拋錯時，在原編輯器核對身分後用無修改探測補上原生等待。原腳本仍回報失敗。2.18 每次取樣都核對原工作區和未儲存警告。若有修改待確認，從首筆乾淨取樣起須連續穩定 750 毫秒。儲存失敗後，須有新發起的請求成功才能解除失敗狀態。在成功腳本明確等待儲存或 `flush_document` 時，若連續 4.5 秒仍有緩衝修改，且無進行中或失敗的儲存請求，可對原 2.18 工作區觸發一次 `blur` 促送。促送後須觀察到儲存請求並通過相同的儲存檢查。讀取與自動清理不會觸發促送。
3. 已派送的腳本逾時後，Gateway 先記錄暫停狀態並回覆 `EXECUTION_UNKNOWN`。原操作仍占用瀏覽器及同檔佇列，最多嘗試 45 秒送出緩衝區內的修改，再關閉編輯器。儲存內容可能只涵蓋部分腳本。診斷事件 `rescue_save_observed`、`rescue_no_pending`、`rescue_unconfirmed` 都不會解除暫停。回滾警告可能隨下次成功回應送達，包括內部探測。拒絕訊息缺少受影響 ID 時，可透過一次無修改探測收取詳細通知。原腳本不會自動重送。
4. 一般儲存檢查最多等待 30 秒。輪到 `read_document` 時，所有編輯器新發起的儲存檢查共用 20 秒期限。等待既有回收會扣除剩餘時間，但不會中止回收。排隊、既有回收與 HTTP 讀取都可能讓總時間超過 20 秒。若下一次檢查已無可用時間，或從未修改且狀態乾淨的 2.18 分頁來不及完成穩定檢查，會回傳 `READ_TIMEOUT`，可重新讀取，這次不會確認儲存。
5. 無法確認儲存時，同一編輯器後續每次檢查最多等 3 秒，直到確認儲存。若上游逾時較短，原生探測採用較短的限制。探測逾時或原本的 `explicit` 外掛連線中斷時，仍保留存活的編輯器供核對。執行結果未知、無法確認儲存或回滾時，該檔案跨重啟暫停編輯，讀取已儲存內容會附上 `recovery`。管理者透過私有 Unix socket 核對目前版本。恢復前會關閉舊編輯器並重驗快照。放棄未確認儲存的修改須另行同意，並在關閉前後核對快照。詳見[管理說明](linux.zh-TW.md)。
6. 維護前等待完成所有工作。收到關機訊號後，若儲存失敗會保留復原入口，每五秒重試。Compose 預設最多等待五分鐘後強制停止。重啟後請重新開檔。

`/healthz` 檢查程序存活。須授權的 `gateway_status` 會顯示登入、清單讀取、上游、瀏覽器數、等待中工作與選填的檔案權限。未檢查與失敗分開顯示。連線與讀取時間只保存在記憶體，排除精靈的探測。

## 診斷紀錄

有診斷計時的操作會在 stderr 輸出 JSON，stdio stdout 留給 MCP。`PENPOT_DIAGNOSTICS=false` 停用一般紀錄。Compose 使用 Docker `local` 輪替，單檔 10 MB、最多 3 檔。原生程序由主機管理輪替。紀錄不含 URL、文件／頁面 ID、handle、程式碼、結果內容、帳號或憑證。

| `event=request` 欄位 | 意義 |
|---|---|
| `requestId`, `workerId` | 隨機關聯 ID。代為等待另一個編輯器儲存時，生命週期事件沿用同一請求 ID，並標記實際負責的 worker |
| `operation`, `outcome`, `errorCode` | 操作、結果與安全錯誤類別，不記錄原始例外 |
| `route`, `reason`, `dryRun`, `verified` | 批次選路及原因、是否預覽。僅在進入寫入後讀回步驟時提供 `verified` |
| `queueMs`, `queuedAhead` | 同檔佇列等待時間與抵達時待完成數量 |
| `workerWaitMs` | 等待瀏覽器容量或回收 |
| `activationMs` | 初始化／切頁，扣除其內部上游、儲存與清理時間 |
| `upstreamMs`, `upstreamCalls` | MCP 往返時間扣除 `renderMs`，次數包含原生預覽匯出呼叫 |
| `renderMs` | 原生預覽匯出呼叫耗時，含排版、傳輸與編碼。重用快照時只核對工作區，計入 `upstreamMs` |
| `previewSource`、`scale`、`requestedBoards`、`returnedBoards`、`failedBoards` | 圖片來源（`live`、`snapshot`、`none`）、比例及通過權限與版本重驗後的張數。整批中斷時回傳張數為零 |
| `pngBytes`、`imageBytes` | Base64 編碼前的 PNG 總位元組數和依回傳順序排列的每張大小 |
| `backendMs`, `backendCalls`, `backendBytes`, `cacheRevalidations` | 後端 HTTP 與解碼時間（含等待）、直接請求次數（含[重試](browserless-reads.zh-TW.md#連線暫時失敗)，不含 Playwright 登入檢查）、完整下載的本文大小與驗證成功的 304 次數 |
| `saveMs`, `cleanupMs` | 儲存確認與資源清理。收到回覆後釋放 Chromium 主控台資料的時間計入清理，從 RPC 計時扣除 |
| `totalMs` | 包含排隊，不含前端 HTTP 傳輸或 Agent 思考時間 |
| `responseContentBytes` | content 文字／base64 的 UTF-8 大小，不是完整傳輸大小 |
| `connectionProbeRetries` | 唯讀連線探測次數，不是寫入重試 |

各階段不重複計時。`BUSY` 在進佇列前記錄。HTTP 認證／schema 錯誤不屬於這些操作紀錄。生命週期事件（`browser_started`、`editor_ready`、`page_selected`、`editor_lost`、`browser_closed`）包含 Node RSS，不含 Chromium。回收以 `idle_reclaim`／`worker_eviction` 區分。編輯器就緒、停滯、遺失、回收或關閉瀏覽器時，`ageMs` 表示自分頁建立經過的毫秒數。關閉時的 `reason` 區分回收、慢啟動、遺失、強制關閉、主動關閉及重啟。重試關閉時保留原始原因與分頁建立時間。存活時間不會觸發重載。

針對回傳 JSON 且有工作區檢查的外掛腳本，`waitMs` 估算派送到腳本開始前的時間，包含傳輸與排版。`scriptMs` 計算腳本本身的執行時間。任一項達 29.5 秒就會記錄診斷事件。開始前等待過長會記為 `editor_stalled`，只有腳本本身耗時則記為 `slow_script`。僅前者安排重建。二進位圖片維持原生回傳方式。確認儲存並關閉舊瀏覽器後，會記錄 `editor_recycled` 與原因 `slow_start`，包含閒置或容量回收先發生的情況。讀取已儲存資料不會觸發重建。

每次因 `SAVE_UNCONFIRMED` 新增暫停紀錄時，會發出一次 `save_unconfirmed` 事件，即使觸發的讀取成功並附有警告也會記錄。事件不含檔案 ID、復原 ID、腳本或錯誤訊息。

即使停用一般紀錄，關機失敗仍輸出 `shutdown_failed`、`errorCode` 與 `retryMs`。`test:diagnostics` 用來量測紀錄開銷。

升級時請核對官方 2.20.0 的[連線配對](https://github.com/penpot/penpot/blob/2.20.0/mcp/packages/server/src/PluginBridge.ts)、[原生儲存](https://github.com/penpot/penpot/blob/2.20.0/mcp/packages/plugin/src/task-handlers/ExecuteCodeTaskHandler.ts)與[回滾通知](https://github.com/penpot/penpot/blob/2.20.0/mcp/packages/server/src/RollbackNotices.ts)，再執行[整合驗收](testing.zh-TW.md)。
