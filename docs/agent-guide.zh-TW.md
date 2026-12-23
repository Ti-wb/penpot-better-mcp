# Agent 操作指引

[English](agent-guide.md) | **繁體中文** | [README](../README.zh-TW.md)

MCP 初始化與 `high_level_overview` 都提供相同核心指引。若沒有連結，可用 `list_documents({})` 找團隊、`list_documents({teamId})` 找專案、`list_documents({teamId, projectId})` 找檔案，從 `items[].url` 取得 workspace URL。已有連結時可直接使用。

只需已儲存摘要或圖形資料時，先用 `read_document({url})`，不需瀏覽器或 handle。以 `view: "shapes"`、`pageId`、`fields`、`limit`／`offset` 選取資料；後續批次帶上回傳的 `snapshotId`，遇到 `SNAPSHOT_CHANGED` 重新開始。詳見[無瀏覽器讀取](browserless-reads.zh-TW.md)。需要編輯或渲染時再使用下列流程。

## 操作流程

Gateway 會自動選定 session。查看 `open_document` 或 `inspect_document` 結果的 `capabilities`，確認 `management`、`waitForSave` 和 `features`。有 `render-wasm/v1` 表示檔案目前使用 WebGL。切換檔案請用 `open_document`。在腳本內呼叫 `penpotMgmt.openFile` 可能讓本次操作的儲存結果無法確認。

1. 以 `open_document({url})` 取得 handle；用 `inspect_document` 查看頁面清單。Gateway 會自行啟動 headless 編輯器。
2. 以 `open_page({documentHandle, pageId})` 切頁，改用回傳的新 handle。建立頁面時先執行 `const p = penpot.createPage(); p.name = "Draft"; return p.id;`，再將 ID 交給 `open_page`。不要在設計腳本內導航。
3. 先讀 API 文件與現有設計，再進行修改。高頻寫入可從每批約 100 個圖形開始，視負載調整；查詢只回傳需要的欄位或摘要。
4. 預設 `save: "wait"` 逐次確認儲存。2.20 Plugin 在 `deferred` 模式也會等待儲存。若 `_meta.saveState` 為 `not_confirmed`，交接前請執行 `flush_document`。
5. 讀回重要 ID、計數與修改結果，關閉不用的 handles。腳本內的非同步修改都應 `await`。

Handle 綁定檔案與頁面。每次 `open_page` 都產生新 handle，請關閉已被取代者，避免累積到 128 個上限。切頁會保留 Plugin storage；容量回收、閒置回收與故障重建會清空暫存，重要 ID 與進度應由 client 保存。

關閉 handle 會確認待儲存工作；同檔仍有其他 handles 時保留編輯器，最後一個關閉才釋放瀏覽器。可查看 `browserReleased`、`remainingFileHandles` 與全域 `remainingHandles`。預設閒置十分鐘也會回收瀏覽器，保留的 handle 可在下次呼叫時重新開啟。

## 多 Agent 協作

所有 Agent 請連到**同一個 HTTP endpoint**。不同檔案在瀏覽器容量內平行執行，同檔所有頁面共用佇列。預設保留兩個瀏覽器，確認儲存後才回收閒置檔案。個別 client 斷線不會關閉其他 client 的 handles；獨立 Gateway 或 stdio processes 不共用鎖。

佇列只保護單次呼叫。兩個 Agent 可能同時讀到 `x=0`，之後各寫 `x=1`，因而遺失一次遞增。將相依的「讀取、計算、寫入」放在同一段 `execute_code`，或寫入前核對現值，發現變動就停止。腳本失敗前可能已完成部分修改，不具交易保證。

同檔 Agents 共用 Plugin storage，請使用各自的 key 前綴，並分配圖形／頁面編輯範圍。人類或其他 Gateway 的編輯不受這條佇列保護。

## 權限與錯誤

| 回應 | 處理方式 |
|---|---|
| `DOCUMENT_CONTEXT_CHANGED` | 本次使用者程式碼尚未執行；呼叫 `open_page` 或 `open_document`，使用新 handle。 |
| `PLUGIN_PERMISSION_DENIED` | 查看 `permission`，停止重試受限 API。腳本前段可能已修改設計，應先讀回。 |
| `SCRIPT_SYNTAX_ERROR` | 依 `details.upstreamMessage` 修正腳本。執行時拋出的 SyntaxError 可能發生在修改之後，不能假定完全沒有變動。 |
| `EXECUTION_UNKNOWN` / `SAVE_UNCONFIRMED` | 不重送寫入；用新 handle 讀回已儲存資料。新 handle 成功不代表舊寫入已確認。 |
| `WORKER_CAPACITY` | 其他檔案無法確認儲存，不能安全回收；先處理其儲存狀態。本次設計程式尚未執行。 |
| `BUSY` | 等待既有工作完成並降低併發；接受中的操作上限為每檔 32、全域 128。 |
| `CHANGES_ROLLED_BACK` | 先前修改可能已撤銷，本次操作也可能已執行。捨棄舊物件參照，依 `details.notice`（若有）用新 handle 讀回受影響的頁面和圖形。 |
| `PLUGIN_UNAVAILABLE` | 重新開啟文件檢查連線。若仍無法連線，確認站點 Plugin 與 sidecar 版本。 |

2.20 內建 Plugin 提供 `user:read`，舊版可能會拒絕。只在任務需要時讀取使用者資訊。`penpotMgmt` 可能修改或刪除其他檔案、專案或團隊，這些操作不受目標檔案佇列保護。請先確認操作範圍及授權。
