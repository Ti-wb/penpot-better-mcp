# 後端寫入研究

[English](write-research.md) · [繁體中文](write-research.zh-TW.md)

**決定保留官方外掛寫入。** [Penpot 的 update-file](https://github.com/penpot/penpot/blob/2.20.0/backend/src/app/rpc/commands/files_update.clj) 用於協作同步，允許早於目前進度的 revision。這個行為無法保證「讀完後沒有人改過」才修改。一般工具沒有後端寫入入口。

## 隔離實驗

依照[測試說明](testing.zh-TW.md)啟動固定的 2.20.0 站點及開發用上游後，執行 `PENPOT_MCP_ROUTING=paired npm run test:research`。實驗限定本機測試帳號、固定 loopback 站點與剛建立的團隊、檔案和文字圖層。兩個合成帳號會留在測試站供重跑。每次都會要求 Penpot 刪除這次建立的團隊。報告在 `test-results/isolated-research.json`。

2026-12-23 UTC 兩次隔離測試觀察到相同的行為。

- 另一個測試成員先讀取兩次，撤銷團隊成員資格後，快取重驗、統計、設計 token 與頁面都無法讀取。寫入得到 HTTP 404，原值不變。
- 超前的 revision 得到 400。使用正確 revision 將 Before 改成 First，已開啟的編輯器收到更新。再次使用相同的舊 revision 改為 Stale，得到 200。重新開檔仍是 Stale。
- 手動建立的 Penpot 歷史版本可以還原 Before。還原後使用舊的檔案版本得到 409。以官方外掛修改相同文字，讀回文字內容樹相符。此測試沒有驗證排版、位置快取或完整檔案相等。
- 在重開後和外掛操作後送出 Ctrl+Z 都未觀察到文字變更。無法據此認定撤銷和編輯器等效。兩次單筆寫入分別花了 20 和 8 毫秒，樣本不足以證明直接寫入的效益。

即使先讀回版本，人類或其他 Gateway 仍可能在檢查與提交之間寫入。若未來有伺服器端原子條件寫入，仍須另外確認協作、撤銷、版本歷史、排版和失敗復原。
