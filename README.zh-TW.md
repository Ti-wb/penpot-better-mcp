# Penpot Better MCP

[English](README.md) · **繁體中文**

把 Penpot 編輯器連結貼給 AI，就能查詢頁面、批次修改設計，或讓多個 Agent 分工。**你可以關掉自己的瀏覽器。** 需要編輯器時，Gateway 會在伺服器開啟對應分頁，閒置後自動回收。

[開始安裝](#在-linux-server-第一次使用) · [批次修改範例](docs/agent-guide.zh-TW.md#批次修改)

## 能省下多少時間？

即使官方外掛已開啟文件，重讀一頁 3,000 個矩形的名稱、位置和尺寸，直接讀取仍可**每次少等約 5.9 秒**。整批替 1,000 個矩形換色並確認儲存，則從 **2.24 秒縮短到 236 毫秒**。

![四項操作相較官方外掛的加速倍數，從首次建立的 56.5 倍到 8 個客戶端同檔編輯的 2.5 倍。下表列出各項耗時。](docs/assets/speedup.zh-TW.svg)

| 工作 | 官方外掛（瀏覽器） | 本專案直接讀寫 | 加速比 |
|---|---:|---:|---:|
| 首次讀取 3,000 個矩形 | 9.54 秒 | 302 ms | **31.6×** |
| 重讀同一頁 3,000 個矩形 | 6.04 秒 | 129 ms | **46.8×** |
| 在同頁查一個矩形 | 1.73 秒 | 36 ms | **47.7×** |
| 首次建立 100 個矩形 | 8.26 秒 | 123 ms | **66.9×** |
| 首次建立 1,000 個矩形 | 18.68 秒 | 330 ms | **56.5×** |
| 100 個矩形同時改名、換色 | 442 ms | 90 ms | **4.9×** |
| 1,000 個矩形整批換色 | 2.24 秒 | 236 ms | **9.5×** |
| 1,000 個矩形中只改一個名稱 | 491 ms | 178 ms | **2.8×** |
| 8 個客戶端同檔各改一個名稱（總耗時） | 784 ms | 310 ms | **2.5×** |

本機 Penpot 與官方 MCP 2.20.0 實測，兩邊都經過同一個 Gateway。官方外掛的首次操作含啟動瀏覽器的時間，直接讀寫不啟動 Chromium。首次讀取各測 1 次，首次建立每種規模各 3 次，其餘各 12 次。重複測量取中位數，寫入計至確認儲存。[測試條件、最慢耗時與重現方式](docs/performance.zh-TW.md)

**直接讀取以已儲存內容為準。** 上述寫入限同一個 Gateway 的 Agent 編輯獨立根層矩形。Auto Layout、文字排版、元件與圖片匯出仍交給官方外掛。真人或其他服務同時編輯時，請使用 Browser 模式。

## 在 Linux Server 第一次使用

準備好 Docker Engine、Compose 外掛、Bash、flock 和可用密碼登入的 Penpot 帳號。在解壓縮後的 Linux 發行包或這份原始碼目錄執行下列指令。主機無須 Node.js、瀏覽器或桌面環境。

```bash
PENPOT_SETUP_LANG=zh-TW ./setup
```

1. 貼上編輯器連結，確認登入網域再輸入帳號與密碼。沒有連結可以填站點網址，或按 Enter 使用官方雲端，再依團隊和專案選檔。
2. 先核對試讀的檔名與頁面。若有 Linux Codex CLI，確認後可自動新增連線。其他本機 MCP 工具可用 `setup` 的絕對路徑搭配 `["connect"]` 啟動 stdio。
3. 重新載入 AI 工具，貼上連結並請它「列出這份設計的檔名與頁面，不要修改」。用 `./setup status` 查看 AI 是否真的讀取成功。安裝程式的試讀不會算進去。

**新連線預設唯讀。** 要編輯時才執行 `./setup enable-edit`，核對站點、帳號、連線與選填的檔案預覽。只授權可信任的工具。官方 `penpotMgmt` 可修改或刪除該帳號有權管理的其他檔案、專案及團隊。文件連結只負責定位，無法限制帳號權限。

[Linux 安裝與維護指南](docs/linux.zh-TW.md)涵蓋遠端 SSH、其他 AI 工具、升級、回退、重新登入與移除。已有手動安裝請先看遷移說明，使用 `./setup adopt` 可保留原本的連線與權限。

| 日常需求 | 指令 |
|---|---|
| 沒有網址，從清單找檔案 | `./setup browse` |
| 檢查服務或試讀指定檔案 | `./setup status`、`./setup test` |
| 另一個 Agent 獨立連線 | `./setup add review`，再執行 `./setup codex review` 或 `./setup export review` |
| 暫停編輯或撤銷連線 | `./setup read-only review`、`./setup revoke review` |
| 登入到期 | `./setup login` |
| 不確定是否存檔或收到回滾通知 | 用 `read_document` 核對已儲存的內容，交由管理者執行 `./setup recover`，不要重送腳本 |

## 能做什麼

| 工具 | 適合的工作 |
|---|---|
| `list_documents` | 列出團隊、專案、檔案與連結。支援跨專案搜尋與同名檔案路徑 |
| `read_document` | 直接讀取已儲存的摘要、圖形、統計、設計 token、頁面或物件子樹 |
| `gateway_status` | 檢查登入、讀取、官方 MCP、瀏覽器、佇列及選填檔案權限。以上三項開放唯讀連線 |
| `apply_changes` | 使用文件連結預覽或執行批次修改。支援建立畫板、矩形、文字、元件實例及更新圖層 |
| `open_document`、`inspect_document`、`open_page` | 依連結開啟背景編輯器、查看能力、切換到指定頁面 |
| `high_level_overview`、`penpot_api_info` | 查詢官方 Plugin API 用法 |
| `execute_code`、`queued_edit` | 執行受信任的外掛腳本、查詢或取消還在等待的工作 |
| `export_shape` | 以官方外掛匯出 PNG、SVG 或 PNG 原始填圖 |
| `flush_document`、`close_document` | 確認儲存、釋放不再使用的文件連線 |

[Penpot 官方 MCP](https://help.penpot.app/mcp/) 負責 session 派送、Plugin API、檔案管理、原生儲存與回滾通知。本專案負責連結定位、瀏覽器生命週期、排程與復原。已儲存內容透過 Penpot 後端讀取，唯讀模式即使未啟動官方 MCP 仍可使用。

**只有 Agent 編輯時**，貼上文件連結並說「先預覽，把這 100 個矩形改成藍色」。[批次工具](docs/agent-guide.zh-TW.md#批次修改)會先驗證整批，獨立矩形可以直接寫入。文字、Auto Layout 和元件會自動交給官方外掛。無須開著自己的瀏覽器。

**有人同時編輯時**，請告訴 Agent「這是共編文件，使用 Browser 模式」。也可由管理者設定 `PENPOT_WRITE_MODE=browser`。預設 `auto` 假設所有寫入都經過同一個 Gateway，無法阻止其他人或其他服務的變更被覆蓋。

## 多個 Agent 共用

- 一個安裝目錄對應一個站點及一位登入者。每個 Agent 建議獨立憑證，分開文件 handle 與外掛暫存。所有 `./setup connect` 和 HTTP 連線共用同一個排程器。
- 同檔跨頁依序執行。依據已儲存資料修改時，傳入 `expectedSnapshotId`。若版本已變，`WRITE_CONFLICT` 會在腳本執行前擋下。人類、其他 Gateway 和未儲存的修改仍可能介入。
- 不同檔案可平行作業。預設最多兩個常駐瀏覽器，閒置十分鐘後回收。小型主機可設 `PENPOT_MAX_WORKERS=1`。大型設計仍需預留足夠記憶體。
- 支援含站點子路徑的工作區連結。請從編輯器複製網址。分享及檢視連結、跨站點、租戶隔離、自動 SSO 或 MFA 登入尚未支援。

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

本專案採用 [MIT 授權](LICENSE)。Penpot 和相依套件保留各自授權。
