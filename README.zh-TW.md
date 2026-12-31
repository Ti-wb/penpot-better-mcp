# Penpot Better MCP

[English](README.md) · **繁體中文**

**把 Penpot 設計連結貼給 AI，就可以關掉自己的瀏覽器。** AI 仍能查圖層、批次修改設計、匯出畫板。

[快速安裝](#在-linux-server-第一次使用) · [批次編輯](#批次編輯與共編) · [效能實測](#效能與正確性) · [工具一覽](#工具一覽)

## 為什麼做這個專案？

我在 2018 年款的 Intel MacBook Pro 上用 Penpot 官方 MCP 時，操作很慢，還遇過好幾次卡死。即使只是請 AI 查幾個圖層，我也得先開啟設計檔，留著分頁等它做完。

[Penpot 官方 MCP 外掛](https://help.penpot.app/mcp/)就在這個分頁裡執行。即使用的是遠端 MCP 服務，瀏覽器一旦讓分頁休眠，AI 仍得等它恢復才能繼續操作。關掉分頁，這條連線也會中斷。

我做 Penpot Better MCP，是想把連結交給 AI 後就能關掉分頁，繼續做自己的事。至於查圖層、批次換色這類常見操作，我希望能直接處理，省下等待編輯器載入的時間。

## 關掉分頁後，AI 怎麼繼續工作？

Penpot Better MCP 是架在 Linux 主機上的 MCP Gateway。它會從編輯器連結找到檔案和頁面，再依工作內容選擇執行方式。

- **直接讀寫（Browserless）。** Gateway 直接向 Penpot 後端查詢已儲存的頁面和圖層，也能一次提交整批符合條件的改名、換色操作。這些工作連伺服器都不用開瀏覽器。
- **由伺服器開啟編輯器（Browser）。** 修改文字內容、調整既有 Flex 排版或把畫板匯出成 PNG 時，Gateway 會在背景啟動 Chromium，連接官方 MCP 外掛。閒置後會自動關閉，無須你手動開檔或切換分頁。

### 實際省下多少時間？

在另一台執行 Penpot 2.20.0 的 Linux 主機上，第一次直接讀取 3,000 個矩形花了 **265.04 ms**，**沒有啟動任何 Chromium 程序**。以下兩項測試讓官方外掛預先開好檔案，再和直接讀寫比較，每種方式各測 12 次，取中位數。

- 重讀這 3,000 個矩形的名稱、座標與尺寸，從 **3.31 秒降到 23.49 ms**（141.0×）。
- 整批替 1,000 個矩形換色並確認儲存，從 **2.12 秒降到 231.13 ms**（9.2×）。

計時只涵蓋工具執行時間，不含 AI 推理。[完整圖表與測試條件](#效能與正確性)

## 在 Linux Server 第一次使用

在 Linux 主機準備 Docker Engine、Compose 外掛、Bash 和 `flock`，並備妥可用密碼登入的 Penpot 帳號。主機無須另裝 Node.js、瀏覽器或桌面環境。若站點僅接受 SSO 或 MFA 登入，安裝精靈目前無法自動登入。

私有 CA 與自動登入續期請見 [Linux 安裝指南](docs/linux.zh-TW.md#私有-ca)。

進入原始碼目錄或解壓縮後的 Linux 發行包，執行以下指令。

```bash
PENPOT_SETUP_LANG=zh-TW ./setup
```

1. **選檔案。** 貼上從 Penpot 編輯器複製的連結。沒有連結時可填自架站網址，或按 Enter 使用 Penpot Cloud，再依團隊和專案選檔。請先核對登入網域再輸入帳號密碼。支援站點子路徑，分享與檢視連結無法使用。
2. **連接 AI 工具。** 核對試讀的檔名與頁面。若主機上有 Codex CLI，確認後即可新增連線。其他本機 MCP 用戶端可用 `setup` 的絕對路徑搭配 `["connect"]` 啟動 stdio。若 AI 工具在 Mac 或另一台電腦上，請依[遠端連線指南](docs/linux.zh-TW.md#從另一台電腦使用)透過 SSH 連接。
3. **關掉 Penpot 分頁試讀。** 確認設計已儲存再關閉分頁。重新載入 AI 工具的連線，貼上同一個編輯器連結，試試下面這段提示。

> 請用 `read_document` 列出這份設計的檔名和所有頁面，再用 `gateway_status` 告訴我 Gateway 目前有幾個瀏覽器在執行。不要修改檔案。

**新連線預設唯讀。** 全新安裝後若只做這次查詢，應該能看到檔名、頁面清單和 `browsers: 0`。唯讀時無須啟動官方 MCP 服務，即使 `upstream` 顯示 `unavailable` 也能讀取。執行 `./setup status` 可確認 AI 是否成功讀取，安裝精靈的試讀不會算進去。

## 批次編輯與共編

**只對可信任的 AI 工具開放編輯。** 執行 `./setup enable-edit`，確認站點、帳號和連線後再授權，並讓用戶端重新載入工具。文件連結只用來定位。官方 `penpotMgmt` 也能修改或刪除這個帳號有權管理的其他檔案、專案與團隊。

先試著請 AI 預覽一批修改。

> 找出這頁上只有一個純色填色、色碼為 `#2563EB` 的矩形。先用 `apply_changes` 預覽改成 `#0F766E`，告訴我會影響幾個圖層、會用哪個模式，以及選擇它的原因。等我確認再寫入。

一次可在同一頁提交最多 1,000 項操作。`dryRun: true` 會回傳執行方式（`route`）、原因（`reason`）和文件版本（`snapshotId`）。確認後，將這個版本填入 `expectedSnapshotId` 再送出。若收到 `WRITE_CONFLICT`，先重新讀取並核對差異。

### 何時需要 Browser？

- **只有同一個 Gateway 上的 Agent 在編輯。** 使用預設的 `auto`。符合條件的圖層修改、固定畫板與新建的簡單 Flex 畫板可直接寫入。只要其中一項需要官方外掛，整批就交給 Browser。
- **有人或其他服務同時編輯。** 請告訴 AI「這份文件使用 `mode: "browser"`」。管理者也可設定 `PENPOT_WRITE_MODE=browser`。直接寫入可能覆蓋外部修改。
- **伺服器也不能啟動瀏覽器。** 指定 `mode: "browserless"`。若需要外掛，會在提交前回傳 `BROWSER_REQUIRED`。直接寫入的修改不一定能在編輯器裡復原（Undo）。

[批次操作範例](docs/agent-guide.zh-TW.md#批次修改) · [直接寫入條件](docs/agent-guide.zh-TW.md#選擇整批的執行方式) · [儲存異常與復原](docs/agent-guide.zh-TW.md#例外與復原)

## 效能與正確性

### 官方外掛與直接讀寫

兩條路徑共用同一個 Gateway，在本機 Docker 的 Penpot 與官方 MCP 2.20.0 上執行相同工作。讀取時比對相同欄位，寫入時使用獨立根層矩形，計時到確認儲存為止。

![相較官方外掛，重讀 3,000 個矩形的加速比為 141.0×，在同頁查一個矩形為 258.0×，整批替 1,000 個矩形換色為 9.2×。五項操作的耗時詳見下表。](docs/assets/speedup.zh-TW.svg)

| 工作 | 官方外掛（Chromium） | Better MCP 直接讀寫 | 加速比 |
|---|---:|---:|---:|
| 首次讀取 3,000 個矩形 | 9.13 秒 | 265.04 ms | **34.4×** |
| 重讀同頁 3,000 個矩形 | 3.31 秒 | 23.49 ms | **141.0×** |
| 在同頁查一個矩形（暖讀） | 1.06 秒 | 4.11 ms | **258.0×** |
| 首次建立 100 個矩形 | 5.37 秒 | 46.19 ms | **116.2×** |
| 首次建立 1,000 個矩形 | 17.53 秒 | 348.54 ms | **50.3×** |
| 100 個矩形同時改名、換色 | 312.51 ms | 41.91 ms | **7.5×** |
| 1,000 個矩形整批換色 | 2.12 秒 | 231.13 ms | **9.2×** |
| 1,000 個矩形中只改一個名稱 | 432.63 ms | 154.31 ms | **2.8×** |
| 8 個客戶端同檔各改一個名稱（總耗時） | 645.58 ms | 224.03 ms | **2.9×** |

首次讀取每條路徑各測 1 次，首次建立每種規模各 3 次，其餘各 12 次。重複測量取中位數。首次操作只有外掛需要啟動 Chromium。[最慢耗時與重現方式](docs/performance.zh-TW.md)

直接讀取只看得到已儲存的內容。每次都向 Penpot 重驗存取權，檔案沒變時可以重用索引。另一次[新舊版 Better MCP 對照測試](docs/performance.zh-TW.md#不同版本的重複讀取)只比較直接讀取，重讀 3,000 個矩形的中位數從 51.08 ms 降到 13.16 ms（3.88×）。

### 混合模式下的畫板與圖層

這組測試比較舊版 Gateway（`44f6520`）的 Browser 模式與新增的 Browserless 路徑。同一批執行 126 次改名與 115 次換色，耗時從 **7.70 秒降到 51.49 ms**。

![Browserless 相較舊版 Browser 的七項加速比。批次修改 126 個圖層為 149.58×，冷啟動建立兩個 Flex 畫板為 225.27×。](docs/assets/hybrid-speedup.zh-TW.svg)

| 工作 | 每條路徑次數 | 舊版 Browser（ms） | Browserless（ms） | 加速比 |
|---|---:|---:|---:|---:|
| 建立 Flex 橫排、直排與 32 個矩形，冷啟動 | 3 | 7,467.62 | 33.15 | **225.27×** |
| 126 個圖層同批改名與換色 | 12 | 7,701.68 | 51.49 | **149.58×** |
| 建立固定畫板及 100 個矩形，冷啟動 | 3 | 5,309.64 | 55.12 | **96.33×** |
| 固定畫板內 100 個圖層改名 | 12 | 3,606.43 | 46.40 | **77.72×** |
| 固定畫板內 100 個圖層換色 | 12 | 3,657.73 | 49.97 | **73.20×** |
| 取回單一 PNG 原始填圖，暖讀 | 20 | 422.22 | 8.37 | **50.44×** |
| 在既有固定畫板追加 10 個矩形 | 12 | 276.00 | 48.73 | **5.66×** |

耗時取中位數，Browser 冷啟動包含開啟編輯器。**新版 Browser** 也改善了圖層查找。另一次暖測中，100 個圖層換色使用新版 Browser 花了 254.20 ms，Browserless 花了 49.31 ms（**5.16×**）。

### 加速後，結果一樣嗎？

我們重新開啟測試檔案，核對圖層屬性、座標與繪製順序，再用官方外掛調整 Flex 間距，檢查重排結果。受測案例中，**85 組渲染 PNG 逐位元組一致**，另有 42 次 PNG 填圖讀取與原檔完全相同。[測試範圍與限制](docs/performance.zh-TW.md#混合模式的選路與正確性)

## 工具一覽

唯讀連線可使用前三項工具。其餘工具需要編輯權限，包含匯出圖片。[Agent 操作指南](docs/agent-guide.zh-TW.md)

| 工具 | 適合的工作 |
|---|---|
| `list_documents` | 列出團隊、專案、檔案與連結。支援跨專案搜尋與同名檔案路徑 |
| `read_document` | 直接讀取已儲存的摘要、圖形、統計、設計 token、頁面或物件子樹 |
| `gateway_status` | 檢查登入、讀取、官方 MCP、瀏覽器、佇列及選填檔案權限 |
| `create_file` | 在指定團隊與專案預覽或建立空白檔，回傳讀回確認的編輯器連結 |
| `apply_changes` | 使用文件連結預覽或執行批次修改。支援建立畫板、矩形、文字、元件實例及更新圖層 |
| `open_document`、`inspect_document`、`open_page` | 依連結開啟背景編輯器、查看能力、切換到指定頁面 |
| `high_level_overview`、`penpot_api_info` | 查詢官方 Plugin API 用法 |
| `execute_code`、`queued_edit` | 執行受信任的外掛腳本、查詢或取消還在等待的工作 |
| `preview_boards` | 一次預覽同頁 1 至 40 張畫板，依序回傳 PNG。可[選擇縮圖比例或重看快照](docs/agent-guide.zh-TW.md#批次預覽畫板) |
| `export_shape` | 用文件連結讀取已儲存的 PNG 原始填圖，或用編輯器 handle 匯出成圖、SVG 和即時填圖 |
| `flush_document`、`close_document` | 確認儲存、釋放不再使用的文件連線 |

## 多個 Agent 共用

- **一個站點、一個帳號。** 每個安裝目錄對應一個 Penpot 帳號。建議為每個 Agent 建立獨立憑證，分開文件 handle 與外掛暫存。這些憑證共用帳號的檔案權限，無法隔離租戶。
- **同檔排隊，跨檔並行。** 所有 `./setup connect` 和 HTTP 連線共用排程器。同一份檔案即使跨頁也會依序處理。排程保護單次呼叫，無法鎖住從讀取、思考到寫入的整段流程。
- **控制主機負載。** 預設最多兩個常駐瀏覽器，閒置十分鐘後回收。小型主機可設 `PENPOT_MAX_WORKERS=1`。大型設計仍需預留足夠記憶體。批次預覽沿用同一個瀏覽器，`PENPOT_PREVIEW_CONCURRENCY=auto` 允許同時匯出 1 至 4 張。共用匯出服務負載較高時可設為 `1`。

## 連線管理與維護

| 日常需求 | 指令 |
|---|---|
| 沒有網址，從清單找檔案 | `./setup browse` |
| 檢查服務或試讀指定檔案 | `./setup status`、`./setup test` |
| 另一個 Agent 獨立連線 | `./setup add review`，再執行 `./setup codex review` 或 `./setup export review` |
| 暫停編輯或撤銷連線 | `./setup read-only review`、`./setup revoke review` |
| 登入到期 | `./setup login` |
| 不確定是否存檔或收到回滾通知 | 用 `read_document` 核對已儲存的內容，交由管理者執行 `./setup recover`，不要重送腳本 |

[Linux 安裝與維護指南](docs/linux.zh-TW.md)涵蓋升級、回退與移除。既有手動安裝請先看遷移說明，使用 `./setup adopt` 可保留原本的連線與權限。

<details>
<summary>既有手動部署與進階設定</summary>

手動模式保留單一具完整編輯權限的 bearer token。請勿與精靈混用。主機需 Node.js 22+。全新安裝才複製 [.env.example](.env.example) 為 `.env`。填入 `PENPOT_BASE_URL`、`LOCAL_UID` 與 `LOCAL_GID`。升級時保留既有設定，確認站點和外掛版本，等工作完成後執行 `npm run init` 建立復原目錄。既有 token 會保留。

```bash
npm run init
docker compose build gateway
docker compose run --rm auth --enable-mcp
docker compose up -d upstream gateway
```

使用 Streamable HTTP，網址為 `GATEWAY_HTTP_URL`，將 `.state/gateway-token` 的值放入 client 私密設定的 `Authorization: Bearer <token>`。請保護 `.env` 與整個 `.state`，包含 `recovery`。手動模式復原可執行 `docker compose exec gateway node dist/operator.js recover`。重新登入前先停止 Gateway。完成作業後可以 `docker compose down` 停止手動服務。

需要單一手動 stdio 程序時，先停止 HTTP Gateway，啟動 `docker compose up -d upstream`，再使用 `docker compose run --rm --no-deps -T gateway --stdio`。獨立程序之間無法共用佇列。Compose 將同一組狀態鎖給單一 Gateway。

預設固定官方 2.20.0 映像。舊版 2.18.6 站點請依範例設定 `PENPOT_MCP_IMAGE` 並保留 `PENPOT_MCP_ROUTING=explicit`。手動模式預設顯式選擇 session。`paired` 限已驗證按 token 隔離的私有官方服務。升級本工具不會更動 Penpot 站點或資料庫。

`GATEWAY_PORT` 預設 4545，需與 client 網址一致。`PENPOT_IDLE_MS` 預設 600000，`PENPOT_MAX_WORKERS` 可設 1 到 16，`PENPOT_DIAGNOSTICS=false` 可關閉日常日誌。`GATEWAY_STOP_GRACE_PERIOD` 預設五分鐘，縮短可能中斷儲存。重啟後請重新開檔。

原生 Node 需安裝相依套件及瀏覽器、設定上游與 session 路徑。先執行 `node --env-file=.env --import tsx src/auth-cli.ts --enable-mcp` 登入，建置後執行 `node --env-file=.env dist/main.js --http`。需管理復原時指定私人 `GATEWAY_CONTROL_SOCKET` 路徑，使用相同環境執行 `node --env-file=.env dist/operator.js recover`。

</details>

## 開發與文件

```bash
npm ci
npm run check && npm test && npm run build
npm run package:linux
```

發行包與 SHA-256 產生在 `test-results/`。詳見[測試](docs/testing.zh-TW.md)、[架構與診斷](docs/architecture.zh-TW.md)、[Agent 操作](docs/agent-guide.zh-TW.md)、[免瀏覽器讀取](docs/browserless-reads.zh-TW.md)、[效能](docs/performance.zh-TW.md)及[原始提案](docs/proposal.zh-TW.md)。

## 致謝

感謝 [Mustafa ÖZTÜRK（@bymustfa）](https://github.com/bymustfa) 在 [PR #1](https://github.com/Ti-wb/penpot-better-mcp/pull/1) 回報文件 handle 耗盡及 Chromium 停止回應的問題，並提供修正與回歸測試。單張與批次 PNG 預覽、渲染與編輯器存活時間診斷、儲存回覆時限、持續排版時促送修改、儲存失敗後的讀取警告與編輯器停滯後的復原機制，也參考了這份 PR 的提案。

本專案採用 [MIT 授權](LICENSE)。Penpot 和相依套件保留各自授權。
