# 1:30 可行性測算（2026-12-03）

估算城鎮高速公路 2 圈的物理下限。結果：最短可行路線 7308 m，全程以 305 km/h 上限、靜止起步算出約 87.4 秒，90 秒落在邊界。

在 `external/KartSim/kart-ai-lab` 目錄執行（輸出寫到目前目錄，含賽道衍生資料，不要上傳）：

1. `node --import ./src/bootstrap.mjs ../../../tools/feasibility/dump_track.mjs > track.json`
2. `python ../../../tools/feasibility/paths2.py`：最短路線，輸出 `lines_m1.5.json`
3. `node --import ./src/bootstrap.mjs ../../../tools/feasibility/validate_line.mjs lines_m1.5.json`：用模擬器碰撞檢查路線
4. `python ../../../tools/feasibility/laptime.py lines_m1.5.json`：時間下限
5. `probe.mjs`：抓地與漂移過彎實測

未解：彎道損失模型不可信；路線只用賽道邊界，沒有算人行道。
