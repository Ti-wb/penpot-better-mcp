# Linux Server 快速開始

[English](linux.md) · [繁體中文](linux.zh-TW.md)

準備一台能執行 Docker Engine 和 Compose 外掛的 Linux 主機、Bash、flock 和可用密碼登入的 Penpot 帳號。主機不用裝 Node.js、Git、瀏覽器或桌面環境。請用自己的主機帳號安裝，整個安裝目錄只交給受信任的管理者。Docker 管理權限能存取所有連線資料。

## 第一次讀取設計

1. 取得對應主機架構的發行包與同名 `.sha256` 檔。在下載目錄執行 `sha256sum -c 檔名.tar.gz.sha256`。確認顯示 OK 後解壓縮，進入 `penpot-better-mcp-linux`。使用原始碼時可直接進入專案目錄，首次執行會在 Docker 內建置。
2. 執行 `./setup`。中文語系會顯示繁中主要提示，其他語系可用 `PENPOT_SETUP_LANG=zh-TW ./setup`。貼上編輯器的連結或站點網址，按 Enter 可使用官方雲端。自架站可包含子路徑。核對實際登入網域後，輸入電子郵件和隱藏密碼。分享或檢視連結請改從編輯器複製。
3. 有連結會自動試讀。只有站點時可依序選團隊、專案、檔案，或之後執行 `./setup browse`。沒有帳號先到該站註冊或接受邀請。若清單為空，先在 Penpot 建立工作區和檔案，或請團隊邀請你。單一登入或多因素驗證限定站點無法透過此精靈自動登入。
4. 偵測到 Linux Codex CLI 時，確認要新增的指令再同意。既有同名設定會保留。也可以稍後執行 `./setup codex`。其他受信任的本機工具可使用 stdio，command 填 `setup` 的絕對路徑，args 填 `["connect"]`。
5. 重新載入 AI 工具的連線，貼上網址並請它「列出這份設計的檔名與頁面，不要修改」。用 `./setup status` 確認已成功讀取。安裝程式的試讀不會算進 AI 工具的讀取紀錄。狀態只記錄本次啟動後的連線活動。

**預設唯讀。** 試讀不建立圖形，無須瀏覽器或官方 MCP 服務。此時官方 MCP 顯示 unavailable 屬正常情況。首次要編輯時執行 `./setup enable-edit`，可貼上連結核對檔案與權限。確認站點、帳號與工具名稱後，輸入 EDIT。啟用後可透過官方 Plugin 修改或刪除這個帳號有權管理的其他檔案、專案及團隊。預覽的檔案沒有縮小授權範圍。請先要求 AI 確認頁面與原有內容，再同意具體修改。

有團隊與專案但還沒有設計檔時，可在授權編輯後讓 Agent 使用 `create_file` 建立第一份空白設計。

## 私有 CA

自架 HTTPS 站點可在首次安裝前用 `mkdir -p -m 700 .state` 建立私人目錄，把管理者提供的 PEM 格式 CA 憑證放入 `.state/penpot-ca.pem`。執行 `PENPOT_CA_FILE=.state/penpot-ca.pem ./setup`，精靈會記住路徑。既有安裝先升級，執行 `./setup stop`，在 `.env` 加入上述設定再執行 `./setup start`。換憑證後請重啟，刪除設定後重啟即可恢復預設信任。

登入工具與 Gateway 會把這些 CA 加入程序信任清單，背景 Chromium 使用獨立的暫存 NSS 資料庫。只加入對這些程序造訪的所有 HTTPS 主機都能信任的 CA。請勿放入站點伺服器憑證或私鑰。登入失敗時檢查憑證鏈、網域和檔案權限。原生部署啟用此選項需 Node 22.19+ 或 24.5+，Linux Chromium 另需 `libnss3-tools`，Docker 映像已備妥。

## 無人值守登入與續期

支援密碼登入的服務帳號可選用這個模式。用機密管理工具在 `.state` 內準備只含一行密碼的檔案，僅安裝者能讀取（0600 或 0400）。請勿在指令列、日誌或 `.env` 寫入密碼。新安裝可先在私人目錄準備下列 `.env`，核對站點與帳號後執行 `./setup`。既有安裝先升級，執行 `./setup stop`，在原設定加入同帳號的兩個登入選項，再執行 `./setup start`。有多個安裝時請分別指定 Compose 專案名稱與本機連接埠。

```dotenv
PENPOT_BASE_URL=https://design.example.org/penpot/
PENPOT_MCP_ROUTING=paired
PENPOT_LOGIN_EMAIL=agent@example.org
PENPOT_LOGIN_PASSWORD_FILE=.state/penpot-password
```

用 `./setup status` 檢查。此模式在後端請求和使用編輯器前增加帳號查詢，同時進來的查詢共用結果。首次使用或登入過期時自動登入，密碼登入失敗後，同一程序會等一分鐘才允許再試。網路問題、檔案權限不足或帳號不符不會觸發密碼重試。續期不重送寫入、不更改 client 權限，也不會自動啟用官方 MCP。需要編輯時另行執行 `./setup enable-edit`。無法自動處理 SSO 或 MFA。

受管安裝會把連線權限綁定到原始 `.state/session.json`。若該檔遺失或在安裝工具外遭到更改，請核對設定，再用原帳號執行 `./setup login` 恢復綁定。

執行期間的新 Session 只保留在記憶體，維持原本的唯讀掛載與登入檔綁定。重啟後重新檢查登入檔，必要時再次登入。各編輯器須先確認儲存才能用新 Cookie 重開，重開會清除外掛暫存。替換密碼檔後下次登入生效，若要立即更新磁碟上的登入檔可用 `./setup login`。切換帳號前請移除兩項登入設定並重啟。原生 Node 及手動 Compose 的 Gateway 與登入工具也支援這兩個選項。

## 選擇編輯方式

用 `./setup status` 查看編輯連線的批次模式。預設 `auto` 適合所有 Agent 都連到同一個服務的情況。符合條件的圖層修改、固定畫板和新建簡易 Flex 畫板可免開瀏覽器，詳見[選路限制](agent-guide.zh-TW.md#選擇整批的執行方式)。讓 AI 先以 `dryRun` 預覽，再依確認的文件版本送出。

真人或其他服務同時寫入時，請告訴 Agent「這份文件使用 Browser 模式」，避免直接寫入覆蓋對方的修改。若要整台服務固定使用外掛，先等所有工作結束，執行 `./setup stop`，在安裝目錄的 `.env` 設定 `PENPOT_WRITE_MODE=browser`，再執行 `./setup start` 和 `./setup status`。要恢復自動選擇時改回 `auto`。更換舊版安裝時請先執行 `./setup upgrade`。

## 從另一台電腦使用

- 受信任的伺服器管理者可使用 `ssh -T <主機別名> /安裝路徑/setup connect` 連接 stdio。
- 只需操作設計的人不用取得 Docker 權限。管理者執行 `./setup add design` 和 `./setup export design`，將 `.state/connections/design.json` 透過安全管道交付。檔案含 bearer token，請勿貼在聊天或提交到 Git。
- 使用者以 `ssh -N -L 4545:127.0.0.1:4545 <主機別名>` 建立通道。使用支援 Streamable HTTP 和 Authorization header 的工具，匯入設定或將 token 放入私密儲存區。預設只在主機的 127.0.0.1 監聽，若 4545 被占用會依序嘗試到 4565。請按實際連接埠調整，勿將 Gateway 或外掛公開上網。首次可用 `GATEWAY_PORT=4546 ./setup` 指定。

## 日常管理

| 我想要 | 執行方式 |
|---|---|
| 測試某個檔案 | `./setup test`，按提示貼連結 |
| 檢查登入、連線或權限 | `./setup status` 和 `./setup clients` |
| 加入另一個 Agent | `./setup add review`，再用 `./setup codex review`、`./setup connect review` 或 `./setup export review` |
| 允許修改 | `./setup enable-edit review`。授權後請重新探索工具 |
| 停用編輯或撤銷連線 | `./setup read-only review` 或 `./setup revoke review`。已接受的工作會先完成，最後一個編輯權限撤銷後停止官方服務 |
| 移除由精靈新增的 Codex 設定 | `./setup remove-codex review`。手動改過的項目會保留，原設定備份在 Codex 設定目錄 |
| 登入過期 | `./setup login` 用原帳號重新登入。保留原憑證，編輯時重新開檔 |
| 切換同站帳號 | `./setup switch-account 新名稱`，名稱使用英數、減號或底線。必須先解決待確認的儲存。確認後撤銷舊連線並建立新唯讀連線。備份留在私人目錄 |
| 無法確認是否儲存、收到回滾通知 | `./setup status` 顯示待核對的檔案數。執行 `./setup recover`，貼上編輯器連結或按 Enter 搜尋可讀取的檔案清單。核對已儲存的設計後才輸入 RESUME。若檔案有變動須重新核對，原腳本不會重送 |
| 停止或啟動 | `./setup stop`、`./setup start`。關機前先等待工作和儲存完成 |
| 更新與回退 | 解壓新版到原目錄後執行 `./setup upgrade`。啟動或登入試讀檢查失敗會嘗試恢復上一組 Gateway 映像與 Compose 設定，也可用 `./setup rollback`。請保留上一版映像及發行包 |

## 維護與限制

若輸入 RESUME 後原分頁仍無法確認儲存，按 Enter 可保留分頁與暫停狀態，等連線恢復再試。**輸入 DISCARD 可能遺失該檔案在受管分頁中尚未儲存的修改。** 只有在你已核對儲存版本，且確定能放棄這些修改時才使用。復原期間若儲存版本改變，需重新核對。

- `PENPOT_PREVIEW_CONCURRENCY` 限制每批同時向官方外掛要求的 PNG 數量。預設 `auto` 以 Gateway 可用 CPU 數除以 `PENPOT_MAX_WORKERS`，無條件捨去後限制在 1 到 4。可在 `.env` 指定 1 到 4，再用 `./setup stop` 和 `./setup start` 套用。共用 Penpot 匯出服務若已繁忙，可先設為 `1`。提高數值對同步渲染的幫助有限。
- `PENPOT_SAVE_REPLY_MS` 設定寫入驗證的回覆目標，含排隊時間，預設 55,000 毫秒，上限為 `PENPOT_TIMEOUT_MS`。執行中的外掛或後端呼叫仍可能超過目標。修改 `.env` 後執行 `./setup stop` 和 `./setup start` 套用。`SAVE_PENDING` 表示仍在驗證，回覆不含腳本結果或暫時 ID 對照。請勿重送，以 `read_document` 核對儲存內容，若有 `recovery` 則由管理者在伺服器核對。
- 每個安裝目錄使用一個站點和帳號。連線預設名為 default。切換帳號後請為 `connect`、`codex`、`export` 和權限指令指定新的名稱。每個 Agent 建議獨立憑證，所有連線共用排程器。同檔跨頁依序執行，閒置十分鐘後自動釋放瀏覽器。記憶體較小可在私人 `.env` 設 `PENPOT_MAX_WORKERS=1`，再執行 `./setup stop` 和 `./setup start`。
- 設計和帳號資料由 Penpot 管理。請保護整個 `.state` 和 `.env`，備份時包含 `.state/recovery`。請勿直接取代登入檔或刪除復原紀錄。重新啟動不會解除未確認的寫入。撤銷本機連線不會刪除 Penpot 金鑰。
- 既有手動部署先確認站點版本，必要時保留舊版 `PENPOT_MCP_IMAGE`。等工作完成後執行 `./setup adopt`，確認保留原本的編輯權限後輸入 KEEP。精靈會備份設定並沿用原憑證。平常重跑不覆寫既有設定。更新此工具不會升級 Penpot 或資料庫。
- 正式版預設搭配 Penpot 2.20.0，首次啟用編輯需能取得固定的官方 MCP 映像。2.18.6 相容站需在啟用前設定 `PENPOT_MCP_IMAGE=penpotapp/mcp@sha256:08292a1e3b6e0993a6eae8f6b6f5cdce6aa69023327511400b3dc8dd0f69c8fa` 和 `PENPOT_MCP_ROUTING=explicit`。官方版本不符時可繼續唯讀。
