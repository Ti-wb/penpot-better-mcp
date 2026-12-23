# Linux Server 快速開始

[English](linux.md) · [繁體中文](linux.zh-TW.md)

需要 Linux、Docker Engine 與 Compose 外掛、Bash、flock，以及能用密碼登入的 Penpot 帳號。先確認你的電腦能啟動 Docker。主機不需要 Node.js、Git、桌面或瀏覽器。

## 第一次連線

1. 下載符合主機架構的發行包與同名 .sha256 檔案，使用 `sha256sum -c 檔名.tar.gz.sha256` 核對後解壓縮。進入解壓縮的目錄。
2. 在自己的終端機執行 `./setup`，貼上編輯器連結或站點網址。確認顯示的登入網域，輸入帳號及密碼。若沒有帳號，先在 Penpot 註冊或接受團隊邀請。SSO 限定站點需要管理者提供受保護的登入狀態。
3. 如果一開始提供檔案連結，安裝程式會試讀檔名和頁面。只提供站點時可稍後執行 `./setup test`。新連線預設唯讀，不建立圖形或啟用編輯。使用原始碼目錄也能執行同一指令，第一次會在 Docker 內建置。
4. 在同一台主機的 MCP client 使用 stdio，command 填安裝目錄中 `setup` 的絕對路徑，args 填 `["connect"]`。例如在本機安裝目錄執行 `codex mcp add penpot -- "$PWD/setup" connect`。如果已設定同名服務，請先選另一個名稱。
5. 在你的 AI 工具貼上工作區網址，請它「列出這份設計的檔名及頁面」。試讀成功只代表伺服器可用，最後一步才確認你的工具已經連上。

第一次只啟動 Gateway。此時狀態中的官方 MCP 可能顯示 unavailable，不影響讀取。編輯時每份檔案需要執行完整 Chromium，記憶體較小的主機建議設 `PENPOT_MAX_WORKERS=1`。主機預設只監聽 127.0.0.1 的 4545 埠，首次設定可執行 `GATEWAY_PORT=4546 ./setup` 選用其他埠。

## 另一台電腦的連線

- 若你已經可以透過 SSH 管理這台 VM，stdio 可用 `ssh -T <主機別名> /安裝路徑/setup connect`，只交給可信任的管理者，無須給其他人 Docker 權限。
- 只需要存取設計的 client，請先 `./setup add design` 和 `./setup export design`。設定檔位於 `.state/connections/design.json`，內含該 client 的 bearer token，透過安全管道交付給使用者，請勿貼到聊天。
- 透過 `ssh -N -L 4545:127.0.0.1:4545 <主機別名>` 建立通道。使用支援 Streamable HTTP 和 Authorization header 的 client，匯入設定或將 token 放入 client 的秘密儲存區。若改過連接埠需一併調整。請勿將外掛或 Gateway 直接公開上網。

## 日常管理

| 需求 | 指令 |
|---|---|
| 查目前連線、檢查登入和讀取 | `./setup clients`、`./setup status` |
| 加入另一個 Agent | `./setup add review`，再用 `./setup connect review` |
| 允許受信任的 client 編輯 | `./setup enable-edit review`，核對站點、帳號與權限後輸入 EDIT |
| 停用修改或撤銷連線 | `./setup read-only review` 或 `./setup revoke review`，只影響後續請求 |
| 登入已過期 | `./setup login` 以原帳號重新登入，重啟後請 Agent 重新開檔 |
| 停止、重新啟動 | `./setup stop`、`./setup start`，保留資料 |
| 套用新版、回退上個 Gateway 映像 | 先確認工作已結束，將新發行包解至相同目錄，再執行 `./setup upgrade` 或 `./setup rollback` |

省略 client 名稱時預設為 default。變更權限後重新探索工具。啟用編輯可讓 client 透過官方 Plugin 操作整個帳號可管理的團隊、專案及檔案，包含刪除。撤銷本機 client 不會刪除 Penpot 的 MCP 金鑰。所有 client 共用同一帳號和排程器。請為其他帳號另建目錄並選擇不同連接埠。

既有手動部署先備份私人設定，等待工作結束後執行 `./setup adopt`，會保留既有 token 和原本的編輯權限。若仍使用 Penpot 2.18，保留舊版 `PENPOT_MCP_IMAGE`。一般重跑不覆寫 `.env`、登入或既有憑證。請將整個 `.state` 和 `.env` 視為私人資料。更新 Gateway 不會升級 Penpot 或資料庫。
