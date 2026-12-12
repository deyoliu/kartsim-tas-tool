# KartSim TAS Tool

[繁體中文](README.md) | [简体中文](README.zh-CN.md) | **English**

A TAS tool for [KartSim](https://github.com/kbl13350/KartSim), the browser rebuild of KartRider. Let an AI train on a track, edit its key presses frame by frame, then upload the run to KartSim's AI board. The whole tool is one Windows executable.

The tool's interface is in Traditional Chinese. This page gives each label as it appears on screen, with the English meaning in parentheses.

![Editor page: game view, timeline, key table, and value panel](docs/images/editor.png)

## What it does

- **Training**: pick a track and a kart, and the AI starts to train. The tool shows the best time, a progress curve, and a replay of the best race.
- **Reward tuning**: change the bonuses and penalties yourself, fork a new training branch, and compare which setup gets faster.
- **Frame-by-frame editing**: one frame is 16 ms. Change the keys of any frame, and the 3D game view and all values are recomputed at once.
- **Track view**: the overhead map marks checkpoints, wall hits, and forks.
- **Import and export**: key text, key files (`.frames.json`), and the game's ghost files (`.ksv`).
- **Upload**: one button sends a finished race to KartSim's AI board.

The tool's physics match the game frame for frame. The same keys give the same time in the tool and in the game.

## Contents

- [Install](#install)
- [Interface overview](#interface-overview)
- [Training page](#training-page)
- [Editor page](#editor-page)
- [Track records page](#track-records-page)
- [Settings page](#settings-page)
- [Upload to the AI board](#upload-to-the-ai-board)
- [Known limits](#known-limits)
- [Versions](#versions)
- [Build from source](#build-from-source)
- [Sources and copyright](#sources-and-copyright)

## Install

You need:

- Windows 10 or Windows 11, 64-bit.
- Microsoft Edge WebView2. Windows 11 includes it. Windows 10 usually has it already, installed with Edge.
- About 9 GB of disk space on an NTFS drive. Internal drives are normally NTFS.
- A network connection. The first start downloads about 5 GB.

You do not need administrator rights, a dedicated graphics card, Python, or Node.js.

Steps:

1. Download `kartsim-tas-tool.zip` from the [releases page](../../releases) and unpack all of it into one folder. Keep the contents of the folder together. Do not move `TAS工具.exe` out on its own.
2. Double-click `TAS工具.exe`.
3. On the first start, the screen shows how much it will download, how much disk space it needs, and how much is free. Click **開始準備** (Start preparing).
4. Wait until the preparation is done. The tool then starts to train the track and kart you selected.

![First start: preparing the training environment](docs/images/install.png)

During the preparation, the tool downloads Python, Node.js, PyTorch (CPU build), KartSim's official trainer, and the game's resources. Everything goes into the tool's own folder (`training/runtime`). The Python that is already on your computer is not touched.

A dropped connection, a closed tool, or a shutdown does no harm. Start the tool again and it continues from where it stopped. When the disk has too little space, the screen shows only how much is missing, and no download starts.

The game's resources are copyrighted. Neither the release archive nor this repository contains them. The tool downloads them from upstream on your computer only.

## Interface overview

The status bar is at the top. Four tabs are at the bottom.

| Place | Content |
|---|---|
| Status bar | Kart, track, best time, time trained, steps per second, and the **輕量** (Lite) button at the far right. Click the kart or the track to open the picker. |
| Tabs | **訓練** (Training), **編輯器** (Editor), **賽道紀錄** (Track records), **設定** (Settings). |

The number keys `1` to `4` switch between the four tabs. The tool remembers the tab you were on.

### Pick a track and a kart

Click the kart or the track in the status bar to open the picker. 299 tracks and 10 karts are available: nine karts of the 迅 series and one motorcycle.

![Track and kart picker](docs/images/picker.png)

- Tracks are on the left, karts on the right. Filter by theme, by kind, or by name.
- Each row shows the best time and the time trained for that combination.
- Click the button at the bottom right when you are done. When no training runs, the tool starts to train this combination. When another combination is training, the tool first asks whether to switch.

## Training page

![Training page](docs/images/train.png)

### Start and stop

The top shows the best time of this combination, the training status, and one button. The button reads **開始練** (Start), **停止** (Stop), or **接著練** (Continue), depending on the status. A stop saves first. The next start continues from the same model.

After one hour of training without a finished race, the tool asks once whether to continue. With no answer, it keeps training.

### Numbers

The first row has six tiles:

| Tile | Meaning |
|---|---|
| 平均完賽時間 | Average finish time of the recent practice races |
| 平均車速 | Average speed of the recent practice races |
| 掉落與卡住 | Share of the recent practice races that fell off the track or got stuck |
| 已練多久 | Total training time of this branch |
| 已練步數 | Total steps of this branch, including the steps before it was forked |
| 每秒步數 | Training speed right now |

The second row has seven numbers of the best race:

| Number | Meaning |
|---|---|
| 撞牆 | Wall hits |
| 加速 | Share of the race with a boost burning |
| 第一顆氮氣 | Seconds after the start until the first nitro |
| 每秒集氣 | Gauge bars gained per second, on average |
| 過線剩氣 | Gauge bars left at the finish |
| 連噴 | Chained mini-boosts |
| 超越 | Uses of the Exceed boost |

### Progress curve

![Progress curve: the line is the best time, the dots are single test races](docs/images/curve.png)

- The horizontal axis is total training time. A better time is higher on the chart.
- The line is the best time up to that moment.
- Each dot is one finished test race during training. The spread of the dots shows where the average is.
- The menu next to the title selects **全部** (All) or one branch. With **全部**, each branch has its own line, and a dashed line joins it to the point where it was forked.

### Replay of the best race

The bottom left replays the current best race in a loop at real speed.

### Reward tuning and training branches

The right side lists every bonus, penalty, and training option of the trainer. Each row has a name, the current value, and the default. Click the name to show the description and the range.

To try a new setup:

1. Change one or more values.
2. Type a name for the new branch at the bottom.
3. Click **套用** (Apply).

The tool saves and stops the current branch, then opens a new branch that continues from the model of the old one. The old branch stays. You can continue it at any time.

The items are in four groups:

| Group | Items |
|---|---|
| 加分 (Bonuses) | Gauge gain, no gauge bonus while holding nitro, sideways slide, mini-boost, Exceed speed-up, shortcut |
| 扣分 (Penalties) | Wall contact, speed lost on a wall hit, extra wall penalty on marked stretches, no drift before the finish, throttle release, gauge left at the finish, broken nitro, allowed wall hits |
| 起跑 (Start) | Gauge gain at the start, first nitro, wait for the first nitro, wall penalty scale at the start, slide bonus at the start, where the start rewards end |
| 練法 (Training) | Share of races from the real start line, start section of mid-track practice, exploration strength, held attempts, learning rate, random seed, exploration mode, flying start, reverse-driving practice |

**允許撞牆次數** (Allowed wall hits) decides which race counts as the best. The default is 0: a finish without a wall hit always beats a finish with one, whatever the time.

## Editor page

The editor has six fixed blocks: game view, playback controls, timeline, key table, value panel, and saves and branches.

### Game view and playback

The middle is the game's own 3D time attack view, with the dashboard, the lap counter, and sound. The timeline continues for 8 seconds after the finish and plays the game's finish scene and result panel.

The playback controls, from left to right: back to the start, one frame back, **播放** (Play), one frame forward, jump to the end, **完賽** (jump to the finish frame), and the playback speed (0.1× to 4×).

| Key | Action |
|---|---|
| `Space` | Play or pause |
| `←` `→`, or `,` `.` | One frame back, one frame forward. With `Shift`, 10 frames |
| `Home` `End` | Jump to the start, jump to the end |
| `Ctrl+Z` `Ctrl+Y` | Undo, redo |
| `S` `L` | Save, load the last save |
| `M` | Mute |
| `Esc` | Close the open window |

### Timeline

The timeline draws the speed of the whole race. The band below shows boosts: blue is nitro, purple is dual nitro, orange is a mini-boost. The timeline also marks wall hits and saves. Click or drag the timeline to jump to any frame.

### Key table

Each row is one frame (16 ms). Each column is one key: `←`, `→`, `↑`, `↓`, drift, nitro, and charge.

- Click a cell to switch that key.
- Each key has three states: released, held, and re-pressed. A re-press releases and presses the key inside one frame. Use it for mini-boosts.
- Left and right can be held together. Use that to counter-steer during a drift.
- The buttons above are **插入一格** (Insert a frame), **刪除一格** (Delete a frame), **復原** (Undo), and **重做** (Redo).

After you change a frame, the tool recomputes the race from that frame on. The timeline, the values, and the game view update together.

### Value panel

The top right shows the kart at the cursor frame: speed, nitro, gauge, state, acceleration, boost time left, slip angle, drift, progress, lap, collisions, instant boost, position, height, finish time, and whether the race is legal.

An illegal race (a teleport, a pass through a wall) does not count as a best. The frame and the reason appear next to the playback controls.

### Saves and branches

The left column has three groups:

- **訓練分支** (Training branches): every training branch of this combination. Select one to continue its training.
- **按鍵分支** (Key branches): each set of keys you keep. **AI 最佳** (AI best) is the best race of the training. It updates itself when the training sets a new record. When you edit keys on **AI 最佳**, the tool first copies it to **AI 最佳 修改** and you edit the copy.
- **存檔** (Saves): quick saves of the current keys.

Tick several branches to delete them together. Before it deletes, the tool lists what will be removed.

### Overhead map

![Overhead map: checkpoints, route, and the start and finish line](docs/images/map.png)

Click **俯瞰圖** (Overhead map) to open it.

- Orange lines are checkpoints. The white line is the start and finish line. The red arrow is the kart. Scroll to zoom. Double-click to see the whole map again.
- Click a checkpoint or the start and finish line to jump to the frame where the kart passes it. Then hold `Shift` and click another one to select a stretch. **起點** (Start) and **終點** (End) jump to the two ends of the stretch.
- Red dots mark every wall hit of the **AI 最佳** race.
- On a track with a fork, the other road is drawn as a lime green line.
- **分段線** (Section lines) shows the finer sections of the track.
- **編輯檢查點** (Edit checkpoints) adds, removes, or moves checkpoints. One button restores the automatic set.
- **圈選路段** (Mark stretches): drag along the track to mark a stretch, or click a red dot to mark the stretch around it. Then type a name and click **套用**. The tool forks a new training branch that penalizes wall hits more on the marked stretches only.

### Import and export

![Import and export](docs/images/io.png)

Click **匯入匯出** (Import and export) to open it.

- **顯示目前按鍵** (Show current keys) turns the keys of the whole race into text. Each line is "start second-end second key". You can edit the text directly.
- **套用文字** (Apply text) replaces the current keys with the text in the box.
- **匯入檔案** (Import a file) reads a key text file or a `.frames.json` file.
- **下載文字** (Download text) and **下載按鍵檔** (Download key file) save the keys to a file.
- **匯出並驗證影子檔** (Export and verify the ghost file) exports a `.ksv` file and replays the race from the start to confirm the same time. You can import the `.ksv` file in KartSim's ghost record menu.
- **清除紀錄** (Clear record) removes the editor's best record of this track and kart.
- **上傳到 AI 榜** (Upload to the AI board): see [Upload to the AI board](#upload-to-the-ai-board).

Key text looks like this:

```text
# tas track=forest_I04 vehicle=1587 laps=2 frames=4319
0.000-0.256 right
0.000-69.104 up
0.032-0.320 ctrl
0.064-0.288 charger
```

## Track records page

![Track records page](docs/images/records.png)

Each available track has one row, grouped by theme. A row shows:

- The game's track card.
- The fastest time of all karts on this track, and which kart set it. A label next to the time says whether it comes from **訓練** (training) or **編輯** (editing).
- The time and the time trained of each kart and each training branch. Click **接著練** (Continue) to continue that branch.
- A **開始練** (Start) button, when the current kart has not trained on this track yet.

## Settings page

![Settings page](docs/images/settings.png)

| Setting | Options |
|---|---|
| 關閉視窗時 (When the window closes) | **每次問** (Ask each time), **繼續練** (Keep training in the background), **停止訓練** (Stop training) |
| CPU 用量 (CPU use) | **一半** (Half), **全部** (All) |
| 音量 (Volume) | Slider and mute |
| 配色 (Color scheme) | **晴空** (Sky), **賽車** (Race), **薄荷** (Mint), **夜幕** (Night), **霓虹** (Neon) |
| 編輯器版面 (Editor layout) | **大畫面** (Wide), **三欄** (Three columns), **橫軌** (Lanes) |
| 訓練版面 (Training layout) | **大重播** (Large replay), **數字磚** (Tiles) |
| 賽道紀錄版面 (Track records layout) | **卡片** (Cards), **清單** (List) |
| 輕量 (Lite) | **關** (Off), **開** (On) |
| 上游帳號 (Upstream account) | Account and password of the KartSim site, for uploads to the AI board |

A color scheme or a layout changes as soon as you click it. The tool does not restart.

| Night color scheme | Lanes layout | Cards layout |
|---|---|---|
| ![Editor in the night color scheme](docs/images/theme-night.png) | ![Lanes layout of the editor](docs/images/layout-lanes.png) | ![Cards layout of the track records](docs/images/layout-cards.png) |

### Lite

With **輕量** on, the tool loads no 3D game view. The numbers, the curve, and the reward tuning of the training page still work. So do the timeline and the key editing of the editor. Use it on a slower computer, or to leave the CPU and memory to the training. The button at the far right of the status bar is the same switch.

## Upload to the AI board

The tool can upload a finished race to the AI board of [kartweb.app](https://kartweb.app).

1. On the **設定** page, type the account and password of the KartSim site under **上游帳號**, and click **儲存** (Save).
2. On the **編輯器** page, open the race you want to upload.
3. Click **匯入匯出**, then **上傳到 AI 榜**, and confirm.
4. Wait until the percentage on the button reaches the end. On success, the tool shows "已上傳" (Uploaded) and the time.

Before the upload, the tool replays the race with KartSim's own program. A race that does not give the same time on the board is not sent, and the tool tells you why.

Things to know:

- Windows encrypts the account and password and keeps them on your computer (`%LOCALAPPDATA%\kartsim-tas`). The password never appears on screen and is never written to a log.
- KartSim allows one login per account. After the tool logs in, your login in the browser is ended.
- The same keys can be uploaded once only.
- The board puts a stuck kart back on the route. The tool does not have that rule. A race where the kart gets stuck can finish in the tool and not on the board. A race without a wall hit is not affected.

## Known limits

- Windows only.
- Training uses the CPU only, at about 6,000 steps per second. A new track usually needs several hours of training for a good time.
- 299 of 796 tracks are available. The others are tracks that KartSim's official trainer cannot train yet, or tracks the tool has not verified yet.
- Training runs only on the computer where the tool is open.
- The tool's start is the same as the AI board's (a 7-second countdown). Keys made with earlier versions can fail to finish with the new start.

## Versions

A release is named `vYYYYMMDD.major.minor.bugfix`, for example `v20261212.1.0.0`.

| Part | Goes up when |
|---|---|
| `YYYYMMDD` | The day of the release. |
| `major` | Things you saved with the previous version stop working the same way. Examples: a change to the physics or the start that gives the same keys a different time, a change to a saved format, or a training environment that must be installed again. |
| `minor` | A new feature or a visible change to the interface. Your saved data still works. |
| `bugfix` | Fixes only. No new feature. |

When `major` goes up, `minor` and `bugfix` return to 0. When `minor` goes up, `bugfix` returns to 0. The three numbers decide which release is newer. The date only says when it was released.

## Build from source

You do not need this section for normal use.

You need Node.js 22.15 or later, Rust, and the KartSim source and game resources in `external/KartSim`. The `external/` folder is not part of this repository. [`AGENTS.md`](AGENTS.md) (in Traditional Chinese) lists the required version and resources in its section 「結構」.

| Goal | How |
|---|---|
| Build `TAS工具.exe` | Double-click `建置TAS工具.bat` |
| Development mode (Node server and Vite page) | Double-click `開發版TAS工具.bat`, then open `http://127.0.0.1:8790/` in a browser |
| Run the tests | `.venv/Scripts/python -m pytest` |
| Make the release archive | `node tools/tas-release-pack.mjs --project <project folder>`. The file header has the usage |

The project structure:

| Folder | Content |
|---|---|
| `app/` | The exe itself (Rust, WebView2). It contains a server that listens on this computer only. |
| `tas/` | The tool's page (TypeScript, Vite). |
| `kart-core/` | A Rust port of KartSim's physics and the TAS logic, bit for bit the same as the JavaScript version. |
| `tools/` | The Node version of the physics, the TAS server, and the check tools. |
| `training/` | AI training: the training service, the link to the official trainer and its patches, and the installer. |
| `tests/` | Tests. |
| `docs/` | Design documents and the screenshots of this page. |

More detail, in Traditional Chinese:

- [`AGENTS.md`](AGENTS.md): rules, structure, and known facts of the whole project.
- [`training/AGENTS.md`](training/AGENTS.md): structure and facts of the training.
- [`docs/tas-design.md`](docs/tas-design.md): design of the editor.
- [`docs/rust-exe-plan.md`](docs/rust-exe-plan.md): plan of the Rust port and how it is compared.
- [`training/docs/driving-techniques.md`](training/docs/driving-techniques.md): physics rules and measurements of the driving techniques.

## Sources and copyright

- This tool is built on [kbl13350/KartSim](https://github.com/kbl13350/KartSim). The physics rules, the game view, and the AI trainer all come from KartSim. `kart-core/` is a Rust port of KartSim's physics.
- The game's original resources (tracks, karts, pictures, sounds) belong to their rights holders. Neither this repository nor the release archive contains them.
- The screenshots on this page show the game. They are here only to explain what the tool does.
- Players made this tool. It has no connection to the game's official companies.
