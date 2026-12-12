# TAS 工具 exe 與 Rust 核心：執行計畫（issue #8）

目標：TAS 工具做成單一 exe，該換 Rust 的地方就換。主機與副機都要達標：跳格 < 50 ms、整個工具記憶體 < 1 GB、啟動 < 5 s（擁有者 2026-12-04）。遊戲畫面（TS／WebGL）保留。架構見 #8 的留言。

每個單位是一個 commit（本專案直接在 main 上 commit），有自己的證據。一個單位要「單元、實機、效能」三格都打勾才算完成。實機格用真實介面驅動（無頭 Edge 或 exe 本身），寫明情境與通過條件。效能格寫明量什麼、用什麼量、先量的基準、以及什麼數字算失敗。

## 順序與相依

```
P0a 量測工具與基準 ──┬─> P0b queryBest 改寫
                      ├─> P1a Tauri 外殼 ─> P1b Node sidecar ─> P1c 副機部署（要等副機訓練停）
                      └─> P2a 數學函式原型 ─> P2b 資源載入 ─> P2c 物理逐格一致 ─> P2d 接進 exe
                                                                            └─> P3a Rust API ─> P3b Rust 暴力搜尋
P1b ──> P4a 瀏覽器瘦身兩案原型 ─> P4b 採用的那一案
```

- P0b、P1a、P2a 互不相依，P0a 完成後可以平行做。
- 要擁有者看過才算完成：P1a（啟動方式、第一次設定資源資料夾）、P4b（畫面還原度的取捨）。
- 會動到的檔案：P0 只動 `tools/`、`tests/`；P1 新增 `app/`（Tauri）；P2、P3 新增 `kart-core/`（Rust crate）；P4 動 `tas/src/game/`。不改 `external/KartSim`。

## 已知事實（2026-12-04 量）

- 物理程式：driving 13.8k、vehicle 12.6k、world 4.7k、physics 1.7k 行（TS），加上 `generated/` 的 vehicle 6.5k、world 4.3k 行。
- 數學：幾乎都是 `Math.fround`（32 位元，約 326 處）和 `Math.sqrt`，這兩種 Rust 可以逐位元一致。要照搬 V8 實作的只有 sin 11、cos 8、tan 3、atan2 4、exp 3、hypot 25 處。
- 現況：純物理每秒 2,100–2,200 格；queryBest 佔 71% 時間（#8 本文）。Node 程序常駐 857 MB。快照補滿後分頁約 1.3 GB，跳格平均 79 ms（`docs/tas-design.md`）。啟動時間還沒量過。

## P0a 量測工具與基準

- [x] 相依：無
- [x] 檔案：`tools/tas-bench.mjs`、`docs/rust-exe-plan.md`（基準表）
- [x] 做什麼：一支腳本量三項標準。跳格：快照補滿後隨機跳 200 次，記 p50／p95／最大值（`world.lastSeek.ms`）。記憶體：工具所有程序的工作集總和（物理伺服器＋瀏覽器或 WebView2 的全部子程序）。啟動：從啟動到第一個可以操作的畫面（快照補滿另記）。
- [x] 看到的結果：主機一份基準表（下面）。副機等 P1c。
- [x] 驗證：同一台機器連跑 3 次，主要指標差距在 10% 內；數字用 benchmark-checklist 檢查。

用法：`PLAYWRIGHT_CORE=<playwright-core 目錄> node tools/tas-bench.mjs --runs 3`。每次自己開物理伺服器（8795）、Vite（8796）和無頭 Edge，不影響正在用的 TAS 工具，結束時全部關掉。結果寫到 `runs/bench/`。一次約 3 分鐘、瀏覽器吃到 3–4 GB，跑的時候不要同時做別的重工作。

### 主機基準（2026-12-04，i9-9900K、RTX 2070 SUPER，沙漠 135.456 秒那場 8466 格，3 次的中位數與範圍）

| 指標 | 基準 | 目標 | 說明 |
| --- | --- | --- | --- |
| 隨機跳格（輸入到畫面） | p50 116 ms（106–117），p95 199 ms | < 50 ms | 其中瀏覽器重算 `lastSeek` p50 90 ms：從 ≤ 59 格前的快照還原再往後跑物理 |
| ◀1／▶1 | p50 35 ms，p95 52 ms | < 50 ms | 重算只要 7 ms，其餘是畫面兩次 rAF |
| 記憶體，快照補滿後 | 2,619 MB（2,591–2,736） | < 1 GB | 物理伺服器 509 MB＋瀏覽器 2,110 MB（9 個程序）；Vite 280 MB 另計，不會進 exe |
| 記憶體，跳格 400 次後 | 3,643 MB（3,299–3,868） | < 1 GB | 瀏覽器在跳格中又長了 0.7–1.2 GB，還沒查是 GC 延後還是洩漏 |
| 啟動到可操作 | 21.7 s（21.5–29.4） | < 5 s | 物理伺服器 8.5–11 s 才回應；第 3 次機器較忙 |
| 快照補滿 | 76 s（74–87） | — | 142 個快照，406 MB |

檢查：每次跳格都落在要求的那格（錯格 0）、和伺服器遙測的位置差 ≤ 8e-5 m。錯誤 2 筆都是遊戲向它原本的 Go 伺服器要 `/api/vehicle-settings` 的 404，平常開工具也一樣。量這組數字時 queryBest 改寫（P0b）已接進物理伺服器，但瀏覽器跳格用的是遊戲原版物理，不受影響。第一輪量測的第 3 次曾在跳格時卡住（所有程序 0 CPU），原因沒查到；現在頁面內等跳格超過 20 秒會報錯並附上游標、可見狀態與 rAF 次數。

## P0b queryBest 改寫接進正式程式

- [x] 相依：P0a
- [x] 檔案：`tools/fast-track-query.mjs`（新）、`tools/keyboard-env.mjs`（匯入它）、`tools/bench-physics.mjs`（`orig` 參數切回原版）、`tests/fast-query.test.mjs`、`tests/test_env.py`、`AGENTS.md`（記錄「執行時替換 KartSim 函式」的原因）；原型 `tools/proto-fast-query.mjs` 刪除
- [x] 做什麼：密集格子、標記陣列和扁平三角形資料，以執行時替換的方式接進訓練環境和 TAS（`keyboard-env.mjs` 匯入，`race-core.mjs` 和 `kart_env_server.mjs` 都用到）。瀏覽器裡的遊戲仍是原版。
- [x] 看到的結果：重算、暴力搜尋、訓練都變快，結果完全相同。
- [x] 單元：`tests/fast-query.test.mjs` 12 項全過（4 條賽道；7 份按鍵檔，含沙漠 135.456 秒和城鎮 1:32 參考按鍵；4 組隨機按鍵），每格觀測、獎勵、位置、速度的雜湊都和原版相同。`tests/test_env.py` 12 passed。
- [x] 實機：P0a 的 3 次量測都由改寫後的物理伺服器提供遙測，瀏覽器用原版物理跳格 1,200 次，位置差最大 8e-5 m（≤ 1e-4 m）。TAS 頁面改一格後的 `lastSim.ms` 沒有另外量。
- [x] 效能：`tools/bench-physics.mjs`，沙漠 8466 格，原版與改寫交替各 3 個程序、每個 3 次。熱身後原版每秒 1,870–2,160 格，改寫 5,530–5,850 格（約 2.75 倍，過 5,000 的門檻）；第一次（JIT 熱身）4,100–4,300。上限核對：queryBest 佔 71%，全部拿掉最多 3.4 倍。同一場跑 3 次後，原版程序長到 1.6–2.3 GB，改寫維持約 0.9 GB。
- [x] ~~`tools/bench_vec.py 8x8` 訓練端到端步數~~：訓練在 2026-12-05 拆到 `kartrider-ai-ppo`（#15），不再屬於本計畫。

## P1a Tauri 外殼

- [x] 相依：P0a
- [x] 檔案：`app/`（Rust：`src/main.rs`、`build-exe.ps1`）、`建置TAS工具.bat`、`tas/vite.config.mjs`（打包兩個頁面、不複製遊戲資源）、`tools/tas-exe.mjs`、`tools/tas-exe-smoke.mjs`、`tools/tas-bench.mjs --exe`；`TAS工具.bat` 刪除（由 `TAS工具.exe` 取代，開發用 `tas/launch.ps1` 保留）
- [x] 做什麼：用 wry＋tao（Tauri 的 WebView2 層，不用整套 Tauri CLI：只需要一個視窗開本機網址）。exe 內建只聽 127.0.0.1 的伺服器：嵌入的頁面、`/api` 轉給背景啟動的 Node 物理伺服器（Job Object 綁定，exe 結束或當掉時一起結束）、其餘路徑讀專案的 `external/KartSim/mirror`。這樣 P3a 換成 Rust API 時頁面不用改。專案資料夾：先用記住的，再找 exe 所在的上層，都沒有才跳選資料夾（exe 放在專案裡時不會跳）。同時只開一個，第二次開會把原視窗叫到前面。沒有主控台視窗（PE subsystem 2）。exe 14.8 MB。
- [x] 實機：`tools/tas-exe-smoke.mjs` 7 項全過：載入完賽 8466 格、物理伺服器是 exe 的子程序、空白鍵播放（2 秒 120 格）、改按鍵經 /api 重算、匯出驗證並下載 `.ksv`、頁面無錯誤、正常關閉視窗後沒有殘留程序。`tas-bench --exe` 用複製到專案外的 exe 跑 3 次（靠記住的資料夾找到專案），每次強制結束 exe 後也沒有殘留。
- [x] 效能（`tools/tas-bench.mjs --exe`，3 次中位數，和 P0a 瀏覽器版比）：快照補滿後記憶體 2,575 MB（瀏覽器版 2,619），沒有變多，過關。跳格 400 次後 3,218 MB（3,643）。隨機跳格 p50 130 ms（116），◀1／▶1 p50 36 ms（35）。啟動到可操作 34.3 s（21.7 s），變慢：物理伺服器 10 s 建好比賽後，頁面才開始載入 3D 場景，這段在 WebView2 要 16–20 s（資源傳輸很快，10 MB 0.04 s，時間花在解析與組場景）；為什麼比 Vite 開發版的無頭 Edge 慢還沒查。兩段改成同時跑是 P1b 的工作。
- [ ] 擁有者看過再算完成：雙擊 `TAS工具.exe`；第一次選資料夾的對話框只有 exe 放在專案外、而且還沒記住資料夾時才會出現（刪掉 `%LOCALAPPDATA%\kartsim-tas\folder.txt` 可以重現）。

## P1b Node 物理伺服器當 sidecar

- [x] 相依：P1a
- [x] 檔案：`app/build-exe.ps1`（附上 `app/node/node.exe`，gitignore）、`tools/tas-server.mjs`（先監聽、背景建比賽、`/api/boot`）、`tas/src/main.ts`、`tas/src/style.css`、`app/src/main.rs`（就緒改看 `/api/boot`）、`tools/tas-exe.mjs`、`tools/tas-exe-smoke.mjs`、`tools/tas-bench.mjs`（記 `startup.uiReady`）
- [x] 做什麼：exe 啟動和結束時一起帶起、關掉 Node 伺服器（P1a 已做，Job Object）。Node 不打包成單一執行檔，而是附一份 node.exe：P3a 會整個拿掉 Node，做 Node SEA 打包是用完即丟的工。啟動改成三件事同時跑：伺服器一啟動就監聽，背景建比賽；頁面從 `/api/boot` 拿到賽道就開始載 3D 場景；伺服器資料一到，編輯器（按鍵表、時間軸、遙測、俯瞰圖）就能操作，3D 區塊自己顯示載入進度，載完接上目前那格。
- [x] 實機：`tools/tas-exe-smoke.mjs --no-system-node`（PATH 拿掉所有有 node.exe 的資料夾，模擬沒裝 Node）9 項全過，包含「用的是 app/node/node.exe」「3D 還在載入時逐格移動可用」「3D 載完顯示那一格」。真正乾淨的電腦等 P1c（副機）。
- [ ] 效能：啟動 < 5 s 沒有達到。3 次中位數：編輯器可用 12.7 s（12.3–14.1），3D 就緒 27.4 s，可跳格 29.7 s（P1a 是 34.3 s）。時間線（單次）：Node 載入程式碼 4 s、建比賽 5 s、頁面取資料與俯瞰圖約 3 s；3D 場景是 KartSim 自己的載入（資源索引 3.4 s、找模型 1.4–3.2 s、比賽資源 10–15 s），和伺服器同時跑。試過關掉 Chromium 對螢幕外視窗的降速，沒有變快，不是量測方式造成的。伺服器那段要等 P3a 換成 Rust 才會大幅縮短，所以「編輯器可用 < 5 s」改在 P3a 驗收；3D 場景的時間放進 P4a 比較。記憶體 2,561 MB、跳格 p50 124 ms，和 P1a 相同。

## P1c 副機部署

- [ ] 相依：P1b；副機的沙漠 AI 訓練要先停（擁有者：開始做 #9 時再停）
- [ ] 檔案：`docs/secondary-machine.md`、部署腳本
- [ ] 做什麼：副機只放 exe 和 TAS 需要的 LFS 容器（不重新下載，從主機複製）。
- [ ] 實機：坐在副機前雙擊 exe 能用（#9 的完成條件之一）。
- [ ] 效能：在副機跑 P0a，得到副機的基準表。

## P2a 數學函式逐位元一致的原型

- [x] 相依：P0a
- [x] 檔案：`kart-core/src/math.rs`、`kart-core/src/bin/math-check.rs`（比對程式）、`kart-core/tools/gen-math-cases.mjs`（用 Node 產生輸入與答案）
- [x] 做什麼：sin、cos、tan、atan、atan2、exp 照搬 V8 的 fdlibm（`src/base/ieee754.cc`，含大引數的 `__kernel_rem_pio2`），hypot 照搬 V8 的 `MathHypot`（以最大值正規化、Kahan 加總），round 照搬 `Float64Round`；max、min、fround、ToInt32、ToUint32、imul 照 JS 規格。Node 24.12 的 V8 用的是 fdlibm，不是 glibc。
- [x] 單元：22 個函式各 1,000 萬個輸入，0 個不同（約 8 秒）。直譯器層（`node --jitless`）各 100 萬個，也是 0。輸入：25% 隨機位元、大指數（走大引數約化）、π/2 倍數附近、float32 值、邊界值。負對照：改用 Rust std（平台 libm）後 13 個函式各有 1.5 萬到 366 萬個不同，證明比對抓得到差異。
- [x] 關卡通過，可以進 P2b。

重跑：`node kart-core/tools/gen-math-cases.mjs`（約 2.5 分鐘，產生 `kart-core/data/cases/`，4 GB，gitignore；直譯器層那份是 `node --jitless kart-core/tools/gen-math-cases.mjs --out kart-core/data/cases-jitless --n 1000000`），然後在 `kart-core/` 跑 `cargo run --release --bin math-check -- data/cases`；加 `--std` 是負對照，必須失敗。Node 或 V8 升級後要重跑。

## P2b 資源載入

- [x] 相依：P2a
- [x] 檔案：`kart-core/src/resources/`
- [x] 做什麼：用 Rust 讀賽道資料（`.rho` 容器、路段、碰撞面）。車輛資料（`param@cn.xml`、碰撞尺寸）留到 P2c 用到時再讀。
- [x] 單元：4 條賽道載入後的結構雜湊（三角形、路段門、路線框架）和 JS 版相同。
- [x] 效能：載入時間與記憶體。JS 版是 5.3 s、857 MB；目標記憶體 < 200 MB。
- 結果（2026-12-04 量，本機）：
  - village_R01、desert_R01、ice_R01、forest_R02 各 4 行（track.1s 位元組、碰撞三角形 2997／4622／14034／3752 個、路段 61／153／103／96 段、起點）和 JS 逐行相同，也就是每個數值的位元都一樣。
  - 一條賽道從讀索引到算完路線約 320 ms、記憶體峰值 84.6 MB。其中只讀資源索引（`mirror/__p3553/archive-index`，6.8 MB 壓縮 JSON，含所有容器）就佔 299 ms、84.6 MB；賽道本身（解壓、解析、抽取）只多 20–60 ms，峰值不變。要再縮就只保留需要的索引項。
- 程式：
  - `rho.rs`：讀壓縮 JSON 索引，解 zlib、XOR、Adler-32。
  - `track_file.rs`：`.1s` 物件格式（formats.js 的 `y9`、`TrackObjectRegistry`），33 個類別逐欄讀，物理用不到的欄位讀過就丟。
  - `route.rs`：`extractTrackRoute`（`strict`、不反向、路寬 2000），移植 `track-road-extraction.ts`、`track-road-descriptor.ts`、`track-course-graph.ts`。每一步照原版 `Math.fround` 的位置做 f32 運算。
- 重跑：`tools/track-structure.mjs`（JS，KartSim 自己的載入器）產生 `kart-core/data/track-structure.js.txt`（不進版控），在 `kart-core/` 跑 `cargo run --release --bin track-structure -- ../external/KartSim village_R01 desert_R01 ice_R01 forest_R02`，輸出和它逐行比對。stderr 印記憶體峰值。

## P2c 物理逐格一致

- [x] 相依：P2b
- [x] 檔案：`kart-core/src/physics/`
- [x] 做什麼：移植物理與車輛狀態機。
- [x] 單元：4 條賽道 × 多份按鍵檔（包含沙漠 135.456 秒那場和城鎮 1:32 參考按鍵），整場每一格的狀態雜湊都和 JS 版相同。15 場、93,415 格全部相同（見下方進度）。
- [x] 效能：每秒格數，至少是 P0b 之後 JS 版的 2 倍，否則重新評估。TAS 路徑（按鍵＋一格，不算觀測）沙漠 8466 格：Rust 每秒 88,000–99,600 格，同一路徑 JS 熱身後 14,700–16,000 格（第一次 9,000），約 6 倍。另外 Rust 載入賽道 0.27 秒、峰值記憶體 85 MB；JS 載入 4.2 秒、850–910 MB。（2026-12-04，`race-bench` 5 次與 `tools/race-bench.mjs` 5 次，同一台主機。前面「5,530–5,850」是含觀測的 `env.step`，不是同一路徑。）
- 範圍（2026-12-04 量）：`kart-core/tools/physics-coverage.mjs` 用 V8 覆蓋率跑 4 條賽道的示範按鍵和隨機按鍵，比賽時實際執行的 KartSim 程式只有約 3,500 行、384 個函式，不是上面估的 4 萬行。只移植這些；4 條賽道走不到的路徑（軌道、磁力路、BH/MZ/BS/JM/DJ 路面指令、道具、巨大化、組隊集氣、機車）呼叫 `unported()` 直接 panic，不猜。4 條賽道唯一的特殊路面是「리셋」（`track-structure --surfaces`）。
- 進度：
  - [x] 子步驟（`advancePhysicsSubstep`）：`frame_pipeline.rs` 和它呼叫的模組，一個 KartSim 檔案對一個 Rust 模組。驗證：`kart-core/tools/physics-dump.mjs` 從 KartSim 傾印子步驟前後的完整車輛狀態（JSON，數字照位元寫），`physics-check` 載入「前」、跑 Rust 子步驟、和「後」逐欄逐位元比對。6 份傾印（城鎮參考按鍵、沙漠 135 秒按鍵每 50 格，4 條賽道各一場隨機按鍵每 20 格）共 7,088 個子步驟全部相同。
  - [x] 每格（`advanceVehicleFrame`）、輸入累加器、協調器、路段推進、變形動畫，再從 GO 整場逐格比對。`race.rs` 照 `keyboard-env.mjs` 的 `reset(0)`、`pressKeys`、`frame` 和協調器的順序；`initial_state.rs` 從新車建出 GO 狀態（重置到起點路線框架、從 10 m 高往下射線貼地、10000 ms 跑一格空輸入），和 KartSim 的 GO 狀態逐欄相同。驗證：`kart-core/tools/race-dump.mjs` 寫下 KartSim 的 GO 狀態和每格之後整場狀態（車、按鍵累加器、按住的鍵、變形動畫、路段、時鐘）的正規化 SHA-256（`race-state.mjs`：鍵排序、略過 null、數字照 f64 位元；Rust 端 `physics/hash.rs` 同一套編碼），`race-check` 從 GO 逐格跑 Rust 並比對雜湊。15 場：沙漠 5 份示範按鍵（135、143、v10c-135、v10c-150、v10e-143）、城鎮 2 份（1:32 參考、own），4 條賽道各 2 場隨機按鍵 3000 格，共 93,415 格全部相同，完賽格數與 `done` 也相同（沙漠 135.456 秒、城鎮 92.320 秒）。
- 重跑子步驟比對：在 `external/KartSim/kart-ai-lab` 跑 `node --import ./src/bootstrap.mjs ../../../kart-core/tools/physics-dump.mjs --track <賽道> (--keys <按鍵檔> | --random <種子>) --every 50`，再在 `kart-core/` 跑 `target/release/physics-check ../external/KartSim data/dump/*.jsonl`。
- 重跑整場比對：在 `external/KartSim/kart-ai-lab` 跑 `node --import ./src/bootstrap.mjs ../../../kart-core/tools/race-dump.mjs --track <賽道> (--keys <按鍵檔> | --random <種子>)`（`--full 100-110` 在那幾格附上完整狀態，比對不同時會列出哪些欄位不同），再在 `kart-core/` 跑 `target/release/race-check ../external/KartSim data/race/*.jsonl`。測速：`target/release/race-bench ../external/KartSim data/race/desert_R01-desert-135.jsonl 5`，JS 對照 `kart-core/tools/race-bench.mjs`（同一份檔案）。
- #9（2026-12-06）整晚優化搬進 Rust：`src/tas/ai.rs`（AI 駕駛：keyboard-env 的 96 個觀測值與 step、匯出的 MLP）、`math.rs` 的 `tanh`／`expm1`（V8 fdlibm，`gen-math-cases.mjs --only expm1,tanh` 各 200 萬筆 0 不同）、`route_state.rs` 的 `sample_route`、暴力搜尋的 `nitroValue`／`tailVeto`／`swing`、自動推進的 `plan: 'checkpoints'`。`ai-check`（`target/release/ai-check.exe ../external/KartSim ../runs/ai/desert_R01.policy.json ../runs/demo/desert-120208.frames.json`）：從起跑開出的 7514 格和 JS 那場逐格相同，0.65 秒（JS 2.4 秒）。`bf-check` 17 案相同（新增起跑甩法＋氮氣折算、門評分＋氮氣折算＋否決、逐檢查點推進含 AI 接手：4 段 7513 → 7459 格），Rust 約快 8 倍。
- #19（2026-12-05）起跑改成遊戲的 7 秒倒數（`race.rs` 的 `countdown`，照 `keyboard-env.mjs`）。對照資料改用新的沙漠示範 `desert-120208`（舊的 135 秒按鍵在新起點下跑不完，仍留一場當不完賽的覆蓋）重產：`race-check` 8 場（沙漠 120208／135／隨機、城鎮參考／AI 121168／隨機、森林與冰原隨機）全部相同，GO 狀態相同；`tas-check` 2 份各 9 步相同；`bf-check` 14 案相同；`export-check` 215 項相同。舊 135 秒按鍵在新起點第 1319 格讓 `pendingGauge` 變成無限大（遊戲本身的行為）；JSON 和 serde_json 沒有無限大，所以 `race-state.mjs` 把非有限數值寫成 null，兩邊一致。
- #11（2026-12-12）起跑換成 AI 榜的倒數（`Race::countdown` 只剩榜的那一條）。上面兩條裡的 `desert-120208`（7513 格）在新起跑下不完賽，對照資料與預設回放改用 `runs/demo/desert-117344.frames.json`（釘住的 kt 策略從 GO 開出的，117.344 秒、7334 格；官方訓練器新複本的 `--tas-exact` 匯出與它逐格相同）重產：`kart-core/tools` 的傾印工具與 `bf-dump` 的案例名都改叫 `desert-117344`，重產後副機結果（2026-12-12）：`tas-check` 沙漠與城鎮各 9 步全部相同、`bf-check` 21 案相同（含逐檢查點推進 4 段加 AI 接手；有改進的案子 desert 起跑甩法 13 個、corner 6 個、link 5 個、自動推進 7334 → 7333 格）、`export-check` 215 項 0 不同、`ai-check` 貪婪開 7334 格與抽樣種子 5 開 7449 格都和 JS 逐格相同、`map-check` 4 張相同、`race-check` 沙漠 7334 格、沙漠隨機 3000 格、城鎮參考 5770 格逐格相同。
- 車輛常數（`tuning`、碰撞尺寸、變形參數）：不照搬 KartSim 的規格目錄（7 個模組，多半是這裡的車走不到的路徑），改由 `kart-core/tools/vehicle-table.mjs` 在建置時用 KartSim 自己的程式產生 `kart-core/data/vehicles.json`（gitignore，`app/build-exe.ps1` 會跑），Rust 用 `VehicleConstants::load` 讀。只收已擷取視覺參數的車（`tools/kart-visual/<id>.json`，目前 1587、1634）。`race-check` 檢查每份傾印裡 KartSim 實際用的常數和表逐位元相同。

## P2d 接進 exe

- [x] 相依：P2c、P1b
- [x] 做什麼：exe 用 Rust 核心算遙測，Node 版留著當對照。
- 進度：
  - [x] Rust 的 TAS 工作階段（`kart-core/src/tas/session.rs`，照 `tools/tas-session.mjs`）：按鍵是唯一真相、每 60 格快照（複製整個比賽狀態）、遙測 22 欄（四元數照 `world.js` 的 `PL`）、合法性檢查（照 `race-core.mjs` 的 `legality`）。驗證：`kart-core/tools/tas-dump.mjs` 開一個真的 JS `TasSession`，照固定的編輯腳本（改中段、插入、縮短、改到不完賽、整份換回、截尾再延長）操作，記下每步回傳的起點、摘要和遙測；`tas-check` 照同一份腳本操作 Rust 版逐值比對。沙漠 135 秒與城鎮 1:32 各 9 步全部相同。整場重算 Rust 60–110 ms。還沒驗證的：真的違規（瞬移、穿牆、無效數值）時標記的格與原因，手上沒有會違規的按鍵；目前只證明合法的比賽不會被誤判。
  - [x] 接進 exe（`app/src/race.rs`）：一條執行緒擁有賽道、車輛常數和 Rust 工作階段，HTTP 執行緒經通道依序送請求給它。比賽路由（boot、info、inputs、telemetry、edit、open）由它回答，回應格式和 `tools/tas-server.mjs` 相同（少了頁面沒用到的 `discovery`）。Node 伺服器還在，提供地圖、暴力搜尋、自動推進、匯出；這些請求沒帶 `inputs` 時 exe 補上 Rust 目前的按鍵，所以 Node 的工作階段不用跟著同步（沒有雙寫）。`POST /api/open` 兩邊都開。
- [x] 實機：`tools/tas-game-parity.mjs` 和瀏覽器遊戲的誤差 ≤ 1e-4 m；TAS 頁面全部操作照常。`tools/tas-exe-smoke.mjs --parity` 11 項全過（2026-12-04）：原本 9 項，加上「比賽路由由 Rust 回答」（`X-Kartsim-Core: rust` 標頭）和遊戲對照（對 exe 本身跑 `tas-game-parity`，沙漠 8466 格最大誤差 8.479e-5 m）。匯出用的是 exe 補上的 Rust 按鍵，從起跑重跑驗證一致。

## P3a Rust 提供 TAS API

- [x] 相依：P2d
- [x] 做什麼：`tools/tas-server.mjs` 的所有 API 改由 Rust 提供，拿掉 Node sidecar。沒有用 Tauri 指令：exe 內的 HTTP 伺服器照原本的路由回答，頁面不用改（`app/src/race.rs`、`jobs.rs`、`main.rs`）。exe 不再啟動也不再附 Node（`build-exe.ps1` 不複製 `node.exe`，Job Object 與 `tas-server.log` 拿掉）；開發模式（`tas/launch.ps1`）仍用 Node 伺服器。
- 進度（一個路由一個單位，搬完才拿掉 Node）：
  - [x] `GET /api/map`（`kart-core/src/tas/map.rs`，照 `trackMap` 和 `tools/tas-checkpoints.mjs`）。`Math.acos` 照搬 V8 的 fdlibm（`math::acos`，1,000 萬個輸入 0 個不同；平台 libm 的負對照有差異）。驗證：`kart-core/tools/map-dump.mjs` 傾印 JS 的地圖，`map-check` 逐值比對，4 條賽道全部相同；檢查點計算沙漠 Rust 167 ms、JS 642 ms。exe 第一次請求時算、之後重用；`tas-exe-smoke` 10 項全過。
  - [x] 匯出（`kart-core/src/tas/export.rs`、`text.rs`、`ghost.rs`、`ksv.rs`，照 `tools/tas-export.mjs`、`tas-text.mjs`、`ksv-export.mjs` 和 KartSim 的錄影器與 `.ksv` 編解碼器）。匯出用的比賽照 `env.step`：多了無效數值、離開賽道、8 秒沒進度、240 秒逾時四個結束條件和逐格姿態。`.ksv` 的 deflate 用 flate2，壓縮後的位元組和 pako 不同（大小差幾十位元組），壓縮前的內容逐位元組相同。驗證：`kart-core/tools/export-dump.mjs` 用真的 JS `exportRace` 跑 6 個案例（沙漠 135 秒、城鎮 1:32、城鎮 1 圈、冰原隨機 2500 格、卡住、另一台車 1634），`export-check` 比對姿態、離開賽道判定（6,400 個探測點）、文字檔、frames.json、`.ksv` 壓縮前內容、`verify` 各欄位，215 項 0 個不同；`export-verify-js.mjs` 用 KartSim 自己的解碼器讀 Rust 寫的 6 個 `.ksv`，內容和 JS 寫的相同。故意改 3 個常數時比對報出 22 個不同。exe 的 `POST /api/export` 與 `GET /api/download` 改由 Rust 回答（`race.rs`、`main.rs` 的 `serve_download`），`tas-exe-smoke` 用中文檔名匯出並下載，11 項全過。沒有樣本的：離開賽道與逾時兩個結束條件只由探測點驗證，沒有整場以它們結束的案例。
  - [x] 暴力搜尋與自動推進（P3b）的路由 `/api/bf*`、`/api/advance*`，最後拿掉 Node。頁面的檢查工具改用 `window.__tas.store`（建置後的頁面沒有 `/src/store.ts` 可以匯入）。
  - [x] 獨立審查（Opus，讀 diff）後的修正：工作執行緒的 panic 會接住並把工作標成錯誤（以前工作會永遠停在「執行中」、擋住之後的所有工作）；比賽執行緒逐請求接住 panic，用請求前的按鍵重建比賽；鎖中毒不會讓比賽執行緒當掉；只保留最近 10 個工作；頁面輪詢等上一次回覆才送下一次（以前會重複列出結果）；Host 不是 127.0.0.1／localhost 加本埠時回 403（DNS rebinding）；檔案路徑含 `:` 或 `\` 時回 400；編輯起點超過最後一格時回 400。`tas-exe-smoke` 檢查後三項。panic 的處理沒有實機觸發過：目前找不到頁面操作會走到的 panic。
- [x] 實機：#2、#6、#7 的頁面檢查和 `tests/tas.test.mjs` 的行為測試都通過。`node tools/tas-exe-smoke.mjs --no-system-node --parity --pages`：PATH 上沒有 Node 時 exe 照常運作，沒有 node.exe 子程序，遊戲對照最大誤差 8.5e-5 m，`tas-edit-seek`（#2）、`tas-hud-check`（#7）、`tas-audio-sync`（#6，最大偏差 6.9 ms）、暴力搜尋、自動推進、匯出下載都通過。`tests/test_tas.py`（JS 版的行為測試）通過。
- [x] 效能：記憶體比 P1b 少約 450 MB（Node 伺服器在量測中是 460–520 MB）。編輯器可用 < 5 s（從 P1b 移來）。`tools/tas-bench.mjs --exe TAS工具.exe --runs 3`（沙漠示範按鍵，中位數）：

| | P1b（exe＋Node） | P3a（只有 exe） |
|---|---|---|
| 編輯器可用 | 12.7 s | 1.3 s |
| 3D 可跳格 | 29.7 s | 20.1 s |
| 快照補滿後整個工具 | 2,561 MB | 1,714 MB（exe 39 MB，其餘是 WebView2） |
| 跳格 p50／p95（隨機） | 124／218 ms | 78／139 ms |

  整個工具 < 1 GB 和 3D 可跳格 < 5 s 還沒達到：剩下的是 WebView2 裡的遊戲（3D 場景載入、快照），屬於 P4。

## P3b Rust 暴力搜尋與自動推進

- [x] 相依：P3a（和 P3a 一起做：拿掉 Node 要先有它）
- [x] 做什麼：暴力搜尋改成 Rust 多執行緒，共用唯讀的賽道資料。`kart-core/src/tas/bruteforce.rs`（照 `tools/tas-bruteforce.mjs`）、`keys.rs`（`toTracks`／`toSeq`）、`gates.rs`（`tools/tas-gates.mjs`）、`advance.rs`（`tools/tas-advance.mjs`，每個視窗的各條搜尋用 `std::thread::scope` 平行跑）。賽道資料的 `Rc` 改成 `Arc`，搜尋執行緒共用同一份。exe 的工作在 `app/src/jobs.rs`。
- [x] 單元：同樣的種子和預算，結果和 JS 版相同。JS 和 Rust 都加了 `maxEvals`（評估次數預算，取代秒數），搜尋就只取決於種子。`kart-core/tools/bf-dump.mjs` 用真的 JS 跑 9 個搜尋（評分點：某格、某道門、完賽；有和沒有完賽否決；保留氮氣與最低速度條件；所有鍵、修改 3 處、最大位移 10）和 4 個自動推進（城鎮、沙漠、沙漠以門評分、沙漠從第 7000 格開始有兩個視窗進步，8466 → 8447 格），`bf-check` 逐則比對每個搜尋的所有訊息（基準、每次改進的按鍵、結束統計）和自動推進的報告：13 個案例全部相同。故意把 `LAG` 從 30 改成 29 時有 2 個案例不同。重跑：`external/KartSim/kart-ai-lab` 跑 `node --import ./src/bootstrap.mjs ../../../kart-core/tools/bf-dump.mjs`（約 3 分鐘，要先有 `tas-dump.mjs` 的 `data/tas/*.json`），`kart-core/` 跑 `target/release/bf-check.exe ../external/KartSim`（約 15 秒）。
- [x] 效能：每秒評估次數；每多一條執行緒，記憶體增加 < 20 MB。`kart-core` 的 `bf-bench <KartSim> <執行緒數> [秒] [frame|finish]`（沙漠示範按鍵，評分點在某格）：1 條 330 次/秒、2 條 643、4 條 1,219，每條執行緒多 2–4.4 MB 私有記憶體。同一個案例 JS 一個 worker 約 43 次/秒。自動推進的對照案例 JS 52 秒、Rust 4.5 秒。

## P4a 瀏覽器瘦身：兩案原型

- [x] 相依：P1b
- [x] 做什麼：A 案是快照只存畫面需要的狀態，做差量壓縮。B 案是 3D 畫面直接吃 Rust 算的車輛狀態，不在瀏覽器裡重跑物理。兩案各做一個原型，比較跳格時間、記憶體和特效還原度（甩尾痕、氮氣火焰、HUD）。A 案實際做法：沒做差量壓縮，改成不存每個顯示格都會重算的衍生資料（角色描邊），型別陣列少 83%，比差量壓縮省得多。物件紀錄的差量壓縮還沒做，關鍵格加密時才需要。
- [x] 結果：兩案的數字和截圖對照，交給擁有者選。
- [x] 兩案原型與量測（2026-12-04，桌機 RTX 2070 SUPER，沙漠示範按鍵）。等擁有者選，見 P4b。

| | 原本（P1b） | A 案：精簡跳格＋描邊不進快照（已合併） | A 案再把關鍵格改成每 20 格 | B 案：只送車輛狀態 |
|---|---|---|---|---|
| 跳格 p50／p95 | 92／171 ms | 48／84–110 ms | 22–24／33–42 ms | 5.5 ms 加上取狀態的時間（估 Rust 5–10 ms） |
| exe 實測跳格 p50／p95 | 100／179 ms | 62／115 ms | 沒量 | 沒量 |
| 頁面 JS heap（GC 後） | 沒量 | 792 MB | 多約 0.4–0.9 GB（量測雜訊大） | 375 MB（不存快照） |
| exe 快照補滿後整個工具 | 2,594 MB | 2,177 MB | 沒量 | 估 1.75 GB（少掉快照的 0.42 GB） |
| 畫面 | 遊戲本身 | 和原本相同（同格跳兩次 21/24 逐像素相同） | 同 A，但 #13 的特效差異更常看到 | 96% 像素不同：相機停在上一個顯示格的平滑狀態，沒有甩尾痕、氮氣火焰、車身傾斜，儀表速度差 2 km/h |

- A 案：`tools/tas-seek-ab.mjs` 的截圖在 `runs/bench/seek-ab/`。`<變體>-<格>.png` 是跳格，`-again` 是同一格再跳一次，`-play` 是連續播放到同一格。
- B 案：原型工具（已刪，見 git 歷史的 `tools/tas-proto-b.mjs`）的截圖在 `runs/bench/proto-b/`。`<格>-seek.png` 是正常跳格，`<格>-b.png` 是只靠車輛狀態。車輛狀態有 96 個物件、604 個值。只寫入物理狀態再推進一格，位置和伺服器遙測差到 5.7e-3 m，因為不是完整的遊戲狀態。B 案要補齊相機、特效、HUD，就得把遊戲的呈現層用歷史重建。
- 跳格時瀏覽器多出來的約 1 GB 是還沒回收的垃圾：200 次跳格後強制 GC，heap 只比快照補滿時多 68 MB（游標附近 24 份逐格快照）。
- 建議：A 案。TAS 工具的 3D 畫面要和遊戲一樣，B 案做不到。整個工具 < 1 GB 兩案都做不到：B 案的頁面 heap 也還有 375 MB，加上 WebView2 程序和 GPU。這個目標要放寬，或者只算伺服器端。
- 已合併的 A 案改動：
  - 跳格經過的格略過角色描邊與蒙皮，顯示格逐像素相同。每格 3.0 → 1.76 ms。
  - 描邊緩衝不進快照：快照型別陣列 404 → 70 MB。
  - 修了兩個甩尾痕還原錯誤：同格跳兩次不一致 15/24 → 3/24。
  - 量測工具：`tools/tas-seek-profile.mjs`、`tools/tas-seek-ab.mjs`、`tools/tas-state-diff.mjs`。
  - 發現的既有問題：#13（跳格和連續播放的特效不同）。
- B 案原型：`driver.ts` 的 `protoVehicleState`、`protoShowFromVehicle`。採用 A 案後已刪（2026-12-05）。

## P4b 採用的那一案

- [x] 相依：P4a 加上擁有者的選擇：A 案（2026-12-05）。
- [x] 實機：`tools/tas-hud-check.mjs`、`tools/tas-audio-sync.mjs` 通過（副機 `tools/tas-exe-smoke.mjs --no-system-node --pages` 19/19，2026-12-05）。
- [ ] 效能：跳格 p95 < 50 ms 在副機達成（頁面內 44 ms）；整個工具記憶體 < 1 GB 做不到，見下表。主機沒量：擁有者在主機工作，exe 只在副機開。
- [ ] 擁有者看過再算完成。

做法：
- 關鍵格從每 60 格改成每 12 格（`driver.ts` 的 `SNAP_EVERY`）。副機一次跳格約 11 ms（還原＋繪製）加每格 2.3 ms（`tools/tas-seek-profile.mjs` 經 `tools/tas-exe-run.mjs`），最多補 11 格就在 50 ms 內。
- 關鍵格變多以前，先把每份快照的成本壓下來。`tools/tas-snapshot-breakdown.mjs` 比對相鄰兩份關鍵格：新記錄約 2.4 MB，其中 2.0 MB 是 4 個 WeakMap。舊格式對每個候選鍵（約 1.3 萬個走到的物件）存一個「有沒有」，每份都不同、不能共用。新格式只存存在的鍵，候選鍵用同一次走訪的前 n 個物件加上探索記得的鍵，沒變就共用上一份。每份新記錄降到約 0.37 MB。物件紀錄的差量壓縮因此不用做。

副機（Ryzen 2600X、RX 580、60 Hz）exe 實測，`tools/tas-bench.mjs --exe TAS工具.exe --runs 1`（`--snap-every` 改間隔），經 `tools/remote_exe_test.sh`，2026-12-05：

| 關鍵格 | 隨機跳格 頁面內 p50／p95 | 隨機跳格 含 CDP p50／p95 | 快照補滿 | 跳格後整個工具 |
|---|---|---|---|---|
| 每 60 格（原本） | 66／148 ms | 93／185 ms | 59 s | 2,324 MB |
| 每 20 格（舊快照格式） | 31／56 ms | 57／88 ms | 73 s | 3,087 MB |
| 每 16 格（舊快照格式） | 23／46 ms | 52／81 ms | 78 s | 4,110 MB |
| 每 16 格（WeakMap 共用） | 27／50 ms | 56／85 ms | 77 s | 2,522 MB |
| **每 12 格（WeakMap 共用，採用）** | **22／44 ms** | **53／80 ms** | 83 s | 2,650 MB |
| 每 12 格，加上 #13 的修正（跳格從 f 之前的快照推進、場景節點與特效閉包進快照） | 25／43 ms | 57／80 ms | 88 s | 2,870 MB |

- 頁面內是 driver 記的跳格時間（`lastSeek`）。含 CDP 的多了 Playwright 往返約 30 ms，使用者拖時間軸時沒有這段。
- 記憶體量的是工作集，起伏約 ±0.3 GB（同設定「快照補滿」1.7–2.2 GB）。數字只看大小差異。
- 整個工具 < 1 GB 做不到：還沒存任何快照時，載入完就 1.5–1.9 GB（WebView2 的遊戲、賽道與 GPU 程序）。目標要放寬，或只算伺服器端（exe 39 MB）。

## 還沒證明的事

- 整個工具 < 1 GB：做不到（見 P4b），要擁有者決定目標怎麼改。
- 3D 可跳格 < 5 s：編輯器 1.3 s 就能用，但 3D 場景是 KartSim 自己的載入（約 20 s），要靠 P4。
- 副機的規格和基準：要等副機訓練停了（P1c）才能量。
- 授權：Rust 物理核心是 KartSim 的衍生作品。現在 repo 是私人的不受影響，公開時再議（#11）。
