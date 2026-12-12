# KartSim 評估（2026-12-02）

來源：https://github.com/kbl13350/KartSim ，commit `c964a6e7`（2026-11-30），複製到 `external/KartSim`。

## 結論

適合當 AI 訓練環境。物理可以在 Node 裡無畫面執行，速度是遊戲時間的約 100 倍，結果可重現；而且 repo 已經附了一套 PPO 訓練工具 `kart-ai-lab`。

## 怎麼抓下來的

- `GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1`：只抓原始碼，`mirror/` 的 3.5 GB LFS 資源保持佔位檔。
- `git lfs pull --include=...` 只下載 8 條訓練賽道的 `mirror/p3553/track_*.rho`（共約 9.5 MB）。`mirror/__p3553/resources` 和 `archive-index` 本來就是一般檔案。
- `client/` 與 `kart-ai-lab/` 都用 `npm ci --ignore-scripts` 安裝依賴（client：pako、fflate、three；lab：@tensorflow/tfjs、tsx）。

## 架構重點

- 物理在 `client/src/generated/{driving,world,formats}.js`：從某網頁版卡丁車發行包 v39.11 按語法拆出來的程式，還留著壓縮後的名稱（`_L`、`AL`、`T2`…）。這是**網頁版的物理**，手感不一定等於 PC 台服客戶端。
- `kart-ai-lab/src/simulator.mjs` 的 `KartEnvironment`：類似 gym 的 `reset(offset)` / `step(actionId)`。
  - 觀測 28 維：速度、側滑、角速度、氮氣量、氮氣格數、漂移中、區段進度、圈數，加上 5 個前方路線點（8–120 m）、7 條牆壁射線、3 個地面探測點。
  - 動作 12 種離散組合：油門、左右轉、左右漂移、氮氣、剎車、滑行。每個動作持續 4 個 16 ms 的物理幀。
  - 獎勵：進度 × 0.05 − 每步 0.006 − 碰撞 × 2；完賽 +20，失敗 −5。
- 訓練：`policy.mjs`（tfjs 的 PPO，CPU 後端）、`worker.mjs`；網頁面板在 `http://127.0.0.1:8790/`。

## 實測（`tools/bench-kartsim.mjs`，1 圈，內建導航 `guideAction`）

| 賽道 | 結果 | 模擬時間 | 步/秒 | 倍速 |
|---|---|---|---|---|
| village_R01 城鎮高速公路 | 完賽 | 77.9 s | 1601 | 102× |
| desert_R01 沙漠旋轉工地 | 出界（92%） | 94.5 s | 2164 | 138× |
| ice_R01 冰河滑雪場 | 卡住（28%） | 51.6 s | 1365 | 87× |
| forest_R02 森林髮夾 | 完賽 | 101.1 s | 2451 | 157× |

另外 4 條（village_R02、beach_R01、village_R06、factory_R01）因為含有還沒實作的動態物件、鐵軌或道路描述，在 strict 模式下會被拒絕，不能訓練。

重跑方式：在 `external/KartSim/kart-ai-lab` 執行 `node --import ./src/bootstrap.mjs ../../../tools/bench-kartsim.mjs 1`。

## 測試（`kart-ai-lab` 的 `npm test`）

共 25 項：17 項通過、7 項失敗、1 項略過。物理、可重現性、PPO 梯度更新、KSV 編解碼的測試全部通過。失敗的都是 HTTP 服務和帳號相關測試，Windows 特有的原因有兩個：

- `tests/server.test.mjs:50` 檢查 `settings.json` 的權限是否為 `0o600`，Windows 回傳 `0o666`（438）。其他子測試接著連鎖失敗。
- `tests/online.test.mjs` 用 `d:\...` 絕對路徑做 ESM import，Windows 需要轉成 `file://` URL。

兩個都不影響無畫面的物理環境。

## Python 平行訓練的測速（2026-12-02，`tools/bench_vec.py`，隨機動作）

| 配置 | 步/秒 |
|---|---|
| SB3 SubprocVecEnv，每個環境一個 Node 程序，16 個 | 約 2500，偶爾記憶體不足而當掉 |
| KartVecEnv 1 程序 × 1 台車 | 864 |
| KartVecEnv 4 × 4 | 4639 |
| KartVecEnv 8 × 4 | 6028 |
| KartVecEnv 8 × 8 | 7798 |
| KartVecEnv 12 × 4 | 5548 |

每個 Node 程序常駐約 850 MB，跑 8 台車時峰值 941 MB。本機是 8 實體核心，程序數超過 8 只會變慢。

## 第一次訓練（runs/smoke-village）

village_R01，車 373，1 圈，8×8 環境，SB3 PPO 預設參數見 `train.py`，總共 300 萬步，約 12 分鐘。

| 步數 | 訓練中完賽率 | 平均完賽時間 |
|---|---|---|
| 26 萬 | 0% | — |
| 39 萬 | 14% | 150 s |
| 52 萬 | 100% | 118 s |
| 100 萬 | 100% | 91 s |
| 300 萬 | 100% | 71 s |

最佳模型的確定性評估：起點偏移 −0.4、0、+0.4 公尺，三場都完賽，時間 70.46、70.56、70.91 秒，碰撞 0 次。內建導航跑同一圈是 77.9 秒、碰撞 3 次。

## 限制與風險

- repo 沒有 LICENSE 檔，`mirror/` 是原版遊戲資源，版權屬於原權利人。只在本機研究用，不要再散布。
- 4 條可訓練賽道都是單一閉環，沒有分岔，也沒有道具和其他車輛。
- tfjs 只用純 JS 的 CPU 後端，訓練速度受限。要大量訓練時，可以把環境包成 Python gym，用 stable-baselines3 等工具搭配多個平行的 Node 程序。
