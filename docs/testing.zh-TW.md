# 測試指南

[English](testing.md) · **繁體中文** · [首頁](../README.zh-TW.md)

在 Linux 準備 Node.js 22+、Docker Engine 與 Compose 外掛。各組測試依序執行，僅使用專用驗收檔案。報告與私有測試資料保留在 Git 忽略的 `test-results/` 與 `.state/`。

## 隔離的 Penpot 2.20.0

在開發目錄執行，避免帶入自訂站點的環境變數。前兩個指令無須 Penpot 站點。等後端啟動後再建立測試資料。

```bash
npm ci
npm run check && npm test && npm run build
npm run browser:install
docker compose --env-file .env.example -f compose.dev.yaml up -d
docker compose --env-file .env.example -f test/compose.yaml --profile faults up -d
npm run fixture:setup
export PENPOT_MCP_ROUTING=paired
npm run test:setup
npm run test:editor
npm run test:preview
npm run test:save-race
npm run test:faults
npm run test:acceptance
npm run test:changes
npm run test:reads
```

[測試 Compose](../test/compose.yaml) 固定四個 Penpot 映像。測試站使用 loopback 連接埠 19001，開發 MCP 服務使用 14401 和 14402，逾時測試服務使用 14411 和 14412。固定帳密和簡化登入只適用於可拋棄的本機環境。[初始化腳本](../test/setup-fixture.ts)建立或沿用兩個專用檔案，寫入 `.state/fixture-220-targets.json` 並更新 `.state/fixture-220-session.json`。

| 指令 | 驗證範圍 |
|---|---|
| `npm run check && npm test` | 原始碼和測試的嚴格型別檢查、單元測試、HTTP 授權、登入檔、URL、排隊取消、資源限制及管理者復原 |
| `npm run test:setup` | 空目錄繁中精靈、密碼登入、重跑設定、單一服務鎖、共享 stdio、私有設定匯出、官方服務離線、真實試讀、撤權、定位中斷的文件與升級回退 |
| `npm run test:acceptance` | 建置、stdio、PNG、四組 client 共用憑證、跨檔並行、獨立憑證隔離、派送前版本衝突與排他管理 |
| `npm run test:editor` | 多 session、舊連線晚到、原生儲存等待、拒絕、導航、頁面和 PNG／SVG。模擬後端拒絕回應以驗證真實外掛的回滾通知 |
| `npm run test:preview` | 在本機比對 40 張含文字與透明背景的畫板，1 倍 PNG 對照官方匯出，0.5 倍和 0.25 倍對照同倍率原生匯出。驗證快照重看、順序、缺少畫板、版本衝突與修改後立即預覽。加上 `-- --benchmark` 可在同一快照交錯測量並行數 1、2、4 和目前設定值 |
| `npm run test:preview-skia -- --single` | 在本機 paired 模式的 2.20.0 隔離站進行[單編輯器量測](performance.zh-TW.md#單編輯器的並行與像素讀回)。量測原生 PNG 匯出交回 Promise 前的同步耗時，對照 WebGL2 一般讀回、先讀 1 個像素與重複讀回。逐張比對官方匯出，結果寫入 `test-results/preview-single.json`。 |
| `npm run test:preview-skia` | 選用的 [2.20.0 局部重繪實驗](performance.zh-TW.md#2200-局部重繪實驗)。限本機隔離站與 paired 模式。實驗獨立於 Gateway 的瀏覽器池，最多同時開三個 Chromium 編輯器，需額外預留數 GiB 記憶體。每批比對 40 張即時原尺寸 PNG，並測試編輯後立即預覽、延遲協作更新與八種特效。結果寫入 `test-results/preview-skia.json`。 |
| `npm run test:save-race` | 驗證儲存競態、原生儲存探測時中斷 `explicit` 連線後的人工復原，以及呼叫期間 Chromium 凍結的處理。另延後傳遞腳本 30 秒，確認先儲存再重建編輯器，並測試 SDK 逾時後的部分儲存與人工復原。限本機測試站 |
| `npm run test:faults` | 瀏覽器遺失、逾時、啟動、帶工作關機、復原讀取與重試。限本機測試站 |
| `npm run test:reads` | 團隊與專案清單、條件讀取、3,000 圖形同欄位比較、第二頁、局部讀取與寫後可見性 |
| `npm run test:research` | [臨時團隊實驗](write-research.zh-TW.md)，驗證團隊搜尋、撤權、文字修改、過期版本、協作與還原歷史版本。限本機測試站 |
| `npm run test:changes` | 隔離的 HTTP MCP 驗收。磁碟復原紀錄、8 組編輯憑證與 1 組唯讀憑證、同檔衝突、1,000 個矩形、兩個圖層同批修改、強制外掛、文字與本地元件實例。另與外掛逐一比對 PNG 原始填圖、固定畫板、橫排和直排 Flex、原生重排、重新開啟與繪製順序。`apply-changes.json` 記錄單次結果 |
| `npm run bench:changes` | [HTTP MCP 寫入比較](performance.zh-TW.md)。使用本機臨時團隊測量 `apply_changes` 與官方外掛腳本，涵蓋 8 個客戶端共用一組憑證。結果存於 `test-results/mcp-writes.json` |
| `npm run test:write-agents` | 無瀏覽器的同檔排程、過期計畫、跨檔並行與寫入回應遺失 |
| `npm run bench:write`、`npm run bench:write-agents` | [寫入實測](write-research.zh-TW.md)。分別比較矩形批次、單一物件及 8 個模擬 Agent 同檔連續修改。依序執行，需數分鐘 |
| `npm run test:write-design` | 重開檔案比對矩形、Flex 間距、文字位置、元件同步和覆寫。保存 PNG 與差異報告 |
| `npm run test:isolation` | Linux 獨立及共用 Chromium 的記憶體與中斷範圍 |
| `npm run test:load`、`npm run test:reclamation`、`npm run test:diagnostics` | [效能](performance.zh-TW.md)、超載、持久化、主動與閒置回收、紀錄開銷 |

## 發行前驗證

- `npm run test:official` 需要網路。確認 [2.20.0](https://github.com/penpot/penpot/releases/tag/2.20.0) 和 [2.20.1-RC2](https://github.com/penpot/penpot/releases/tag/2.20.1-RC2) 的六個 MCP 檔案相同，以及四項讀取指令存在。原始碼比對無法證明執行期相容。
- 用 `npm run test:legacy` 測試 2.18.6，包含儲存競態、圖形持續變動、失焦後拒絕包含新位置的儲存請求、讀取警告與本機確認放棄測試修改。用 `node --import tsx test/compatibility.ts --subpath` 測試 2.20.0 的 `/penpot/` 子路徑。每次建立獨立 Compose 專案，使用 19002、14421 和 14422，驗證登入、讀取、編輯、確認儲存、冷啟動重開、匯出 PNG 和強制 Browser 批次。子路徑測試另比對已儲存的填圖與上傳的 PNG。結束時只移除該次測試的 volumes。
- `npm run test:candidate` 需要已核對的 `RC_FRONTEND_DIGEST`、`RC_BACKEND_DIGEST`、`RC_EXPORTER_DIGEST` 與 `RC_MCP_DIGEST`，各填 64 位十六進位字元。缺少時在部署前停止。本次候選版只比對官方原始碼。
- `npm run package:linux` 依 Docker daemon 的 Linux 架構產生發行包與 SHA-256 檔。在 `test-results/` 驗證後解壓到空目錄。依[Linux 指南](linux.zh-TW.md)使用測試帳號，驗證初次連線唯讀、真實 client 呼叫、編輯授權和移除憑證。Codex 測試使用臨時 `CODEX_HOME`。

## 其他站點的專用檔案

在私有 `.env` 設定 `E2E_TARGETS_FILE`、`PENPOT_STORAGE_STATE` 及上游地址。清單格式為 `{"base":"站點網址","files":[{"id":"UUID A","name":"Headless acceptance A","url":"編輯器連結 A"},{"id":"UUID B","name":"Headless acceptance B","url":"編輯器連結 B"}]}`。兩個檔案須已存在，這些測試會修改內容。

```bash
npm run build
node --env-file=.env --import tsx test/e2e.ts
node --env-file=.env --import tsx test/multi-client.ts
```

測試既有 HTTP Gateway 可指定 `E2E_HTTP_URL`，並讓 `GATEWAY_TOKEN_FILE` 指向只含測試憑證的私有檔案。手動部署預設使用 `.state/gateway-token`。勿使用正式憑證。若要直接連到開發用上游比較效能，啟動 `compose.dev.yaml` 前將 `PENPOT_MCP_DEV_SITE_HOST` 設為受信任的主機名稱，不含協定、連接埠或路徑。

## 收尾

測試會移除自行建立的圖形和頁面。結束後只停止測試服務，以下指令保留測試資料 volumes。

```bash
docker compose --env-file .env.example -f compose.dev.yaml down
docker compose --env-file .env.example -f test/compose.yaml --profile faults down
```

驗收範圍限於這些檔案與實際呼叫的 Plugin API。安裝測試用 util-linux 的 `script` 執行虛擬終端機，臨時設定採主機網路並只監聽 loopback。實際 Codex CLI 註冊另行驗收。尚未進行首次使用者研究或自動 SSO／MFA 驗證。

## 私有 CA

依[隔離測試指令](testing.md#private-ca)建立臨時 HTTPS 站點及憑證，核對登入、後端讀取和真實 Chromium 的信任設定，並驗證網域不符會被拒絕。

## 無人值守登入與續期

在隔離的 2.20.0 測試站與開發用官方 MCP 啟動後執行 `npm run test:auto-login`，驗證無人值守安裝、真實登出、續期及常駐編輯器重開。只會登出測試自行建立的臨時登入。
