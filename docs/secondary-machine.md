# 副機

會開 exe 的測試與量測一律在副機跑，主機留給使用者工作（擁有者 2026-12-05）。副機的訓練由 `training/` 管理（它的 `docs/secondary-machine.md`）。

- SSH 別名是 `kart-secondary`（主機 `~/.ssh/config`；位址只寫在那裡，不進 repo）。腳本用環境變數 `HOST` 可換成別的別名。
- 硬體：Ryzen 5 2600X（6 核 12 執行緒）、16 GB RAM。TAS 專案放在 `D:\side-project\kartrider-tas-tool`，訓練在同一個資料夾的 `training\`。
- 副機沒有安裝 Node 和 git：`bin\node.exe` 是從主機複製過去的（v24.12.0）。

## exe 測試（在主機的 bash 執行）

| 目的 | 指令 |
|---|---|
| 在副機桌面跑一個 Node 測試工具（會同步 exe 與 `tools/`） | `bash tools/remote_exe_test.sh [--mirror] [--fetch <目錄>] <node 參數…>` |
| exe 實機檢查（含頁面檢查） | `bash tools/remote_exe_test.sh tools/tas-exe-smoke.mjs --no-system-node --pages` |
| 頁面工具接到 exe 上跑 | `bash tools/remote_exe_test.sh tools/tas-exe-run.mjs <工具> [參數]` |

- `remote_exe_test.sh` 用 `tools/training-pause.ps1` 凍結副機訓練（暫停程序並把記憶體換出），測完原地恢復，不重啟；經排程 `KartExeTest`（`tools/register-exe-test-task.ps1`）在登入的桌面跑，因為 WebView2 要有桌面，SSH 和 WMI 的工作階段沒有。
- `--mirror` 另外複製 `external/KartSim/mirror`（遊戲資源約 740 MB，第一次或 LFS 新增後才需要）。
- 不要在 `remote_exe_test.sh` 跑的時候改它（bash 邊跑邊讀）。
