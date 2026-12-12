# 副機訓練

長時間訓練放在副機跑，主機留給使用者工作。

- SSH 別名是 `kart-secondary`（主機 `~/.ssh/config`；位址只寫在那裡，不進 repo）。腳本用環境變數 `HOST` 可換成別的別名。
- 硬體：Ryzen 5 2600X（6 核 12 執行緒）、16 GB RAM。專案放在 `D:\side-project\kartrider-ai-ppo`。
- 副機沒有安裝 Node 和 git：`bin\node.exe` 是從主機複製過去的（v24.12.0），`kart_rl/env.py` 會優先使用它。Python 3.13 是副機原本就有的，`.venv` 在副機上建立。
- 實測：6 程序 × 12 台車約 6550 步/秒（隨機動作），測試 5 項通過。

## 指令（在主機的 bash 執行）

| 目的 | 指令 |
|---|---|
| 同步受版控的檔案到副機（副機沒有 git；不動 `external/`、`training/runs`、`training/.venv`，不刪副機上多的檔） | `bash training/tools/deploy_secondary.sh` |
| 啟動長時間工作（SSH 斷線後仍繼續） | `bash tools/remote_start.sh <log名稱> <python 參數...>` |
| 查看進度 | `bash tools/remote_status.sh` |
| 短程實驗（`--max-seconds`）的平均距離與小噴次數 | `bash tools/remote_sprint.sh <run名稱...>` |
| 停止訓練（連同遺留的 node 程序） | `bash tools/remote_stop.sh <run名稱>` |
| 取回結果 | `scp -r kart-secondary:D:/side-project/kartrider-ai-ppo/runs/<name> runs/` |

`remote_start.sh` 透過 WMI 的 `Win32_Process.Create` 建立程序。原因是 Windows 的 OpenSSH 在連線結束時，會把該連線開出的子程序一起結束。用這個方式啟動的程序不會開任何視窗。

副機上鍵盤模式建議的訓練配置：`--procs 6 --envs-per-proc 24 --n-steps 512 --batch 4096 --epochs 5`，約 5200 步/秒（每小時約 1900 萬步）。

測速（2026-12-02，`tools/remote_bench.sh`，每次 30 萬步，日誌的 `time/rollout_s`、`time/update_s` 是每輪模擬與更新秒數，每輪 73,728 步）：

| 配置 | 模擬 | 更新 | 整體 |
|---|---|---|---|
| 6×12，批次 1024、10 輪（原本） | 12.3 s | 13.5 s | 約 2850 步/秒 |
| 6×12，批次 4096、10 輪 | 11.8 s | 10.0 s | 約 3400 |
| 6×12，批次 4096、5 輪 | 11.4 s | 5.1 s | 約 4450 |
| 9×8、12×6，批次 4096、5 輪 | 11.4 s | 4.8 s | 約 4550 |
| **6×24**，每輪 512 步，批次 4096、5 輪 | 9.5 s | 4.6 s | **約 5200** |
| 6×32，每輪 384 步 | 9.3 s | 4.9 s | 約 5200 |

原本超過一半時間在做神經網路更新；模擬的瓶頸是 Python 與 Node 每一步交換資料的固定開銷，所以多開程序沒用，每個程序多放幾台車才有用。

## 按鍵序列最佳化（race-opt）

從 1:32.320 參考按鍵（`runs/demo/ref.frames.json`）出發，直接在 Node 裡對整場比賽的逐幀按鍵做爬山搜尋，找更快且合法的序列，之後給網路模仿。

- 程式：`tools/race-opt.mjs`（單一工作者），`tools/run_race_opt.py`（多工作者並行、合併結果，不開視窗）。
- 突變都在時間上局部：按鍵邊緣移 1-6 幀、一段時間內所有邊緣一起移、加減點漂、加減方向鍵點按、加減或移動同幀油門重按（小噴）、移動氮氣或瞬加、時間扭曲（某處剪掉或插入 1-3 幀，之後的按鍵整段提前或延後）。
- 接受條件：完賽幀數不變差、撞牆次數不多於目前最佳（目前 0），同幀數時比較完賽那一幀越過終點線的距離。路段不能跳、不能瞬移、車子中心不能穿牆。
- 加速：物理狀態可以就地快照與還原，每 16 幀存一份，突變只從改動前最近的快照重跑；改動沒有效果時，狀態雜湊和最佳相同就提前結束。啟動時自我測試會逐位元比對快照路徑和從起點直接跑的結果，每個新最佳也會用真正的 `env.step` 從起點重跑確認後才寫檔。
- 速度（主機 8 核，單一工作者）：有快照約 21-23 萬次評估/小時，沒有快照約 1.1 萬次；4 個工作者同時跑每個約 17.5 萬次。

| 目的 | 指令 |
|---|---|
| 副機長時間執行（6 核） | `bash tools/remote_start.sh race-opt-r1 tools/run_race_opt.py --name r1 --workers 6 --minutes 1440` |
| 同名再跑一次 | 從 `runs/race-opt/<name>/best.frames.json` 接續 |
| 驗證結果 | `python tools/demo.py record --actions runs/race-opt/<name>/best.frames.json --frames 1 --out x.npz` |

- 種子 `runs/demo/ref.frames.json` 要先在副機上（`runs/` 不在部署同步範圍內）。
- 輸出在 `runs/race-opt/<name>/`：`best.frames.json`（逐幀動作，格式同參考按鍵）、`best.json`、`improvements.tsv`（每次確認過的進步：時間、哪個突變、改在哪一幀）、各工作者的 `w<N>.json/.tsv/.log`（log 超過 2 MB 輪替一次）。
- 每個工作者約 1 GB 記憶體。副機上同時有 PPO 訓練在跑時要減少 `--workers`。
- 接受平手時序列會累積沒有效果的按鍵變動（本機 10 分鐘跑出的最佳和參考差 1006 幀，成績相同）。拿去模仿前可以考慮只留有效果的改動。

## 訓練面板

2026-12-08（#21）移除：`panel_server.py` 與面板頁不在 repo 裡了，TAS 工具的首頁訓練列取代它（`training/AGENTS.md` 的「訓練服務」）。`train.py` 與 `kt-feed.py` 仍寫 `panel.json` 等 feed 檔，`service.py adopt --panel` 讀它們。
