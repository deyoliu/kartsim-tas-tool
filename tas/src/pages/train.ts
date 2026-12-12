// 訓練頁（數字磚）：最佳與訓練狀態、一顆按鈕（開始練、停止、接著練）、五個數字磚、最佳那場的數字、進步曲線、
// 最佳那場的重播（遊戲自己的 3D 畫面）和右邊的獎勵調整。全部照 train.ts 的狀態畫，除了最佳那場的按鍵（train.ts 的 fetchBestRace）。
// 重播是第二個 GameView，由這一頁自己推進：只在這一頁顯示時才跑（shown(false) 停下來），訓練有新的最佳就馬上換成它。
import './train.css';
import { h } from '../dom';
import { on } from '../store';
import { mountRewards } from '../rewards';
import { mountCurve } from '../curve';
import { GameView, fitView16 } from '../gameview';
import { getPrefs } from '../prefs';
import { train, fmtTime, chooseCombo, stopTraining, resumeTraining, fetchBestRace, canTrain, comboKey, currentCombo, type Active, type BestRace } from '../train';

const FRAME_MS = 16;
const TAIL = 300;      // 最後一格按鍵之後再播的格數：完賽與歡呼
// At most 30 pictures a second (every second vsync at 60 Hz, 4 ms of slack for its jitter); the race still runs 62.5 frames a second,
// two or three game frames per picture, only the last one drawn.
const PICTURE_MS = 1000 / 30 - 4;
const MAX_BURST = 15;  // one picture catches up at most this many frames (240 ms); a machine slower than that falls behind instead of piling up work

export interface TrainPage {
  shown(on: boolean): void;
  /** 編輯器的畫面載好了，再載重播的畫面（一次只載一個場景）。 */
  loadReplay(track: string, vehicle: number): Promise<void>;
}

type Part = [string, string?];

export function mountTrain(root: HTMLElement): TrainPage {
  root.classList.add('page-train');
  const best = h('div', { class: 'n hero-t tr-best' });
  const status = h('span', { class: 'tr-status' });
  const live = h('span', { class: 'live' }, h('i'), status);
  const action = h('button', { class: 'primary tr-action' });
  const hero = h('div', { class: 'card tr-hero' },
    h('div', {}, h('div', { class: 'ct' }, '最佳'), best),
    h('div', { class: 'hero-r' }, live, action));

  /** 一塊數字：標籤加大數字（單位小字接在後面）。 */
  const num = (cls: string): HTMLElement => h('div', { class: `n v ${cls}` });
  const put = (el: HTMLElement, ...parts: Part[]): void => {
    el.replaceChildren(...parts.flatMap(([text, unit], i) => [i ? ' ' : '', text, ...(unit ? [h('small', {}, unit)] : [])]));
  };
  const tiles = { finish: num('tr-finish'), speed: num('tr-speed'), lost: num('tr-lost'), trained: num('tr-trained'), total: num('tr-total'), steps: num('tr-steps') };
  const tile = (label: string, value: HTMLElement) => h('div', { class: 'st' }, h('div', { class: 'lb' }, label), value);
  const facts = Object.fromEntries((['hits', 'nitro', 'first', 'gain', 'left', 'links', 'exceeds'] as const).map(k => [k, num('tr-num')]));
  const boostTile = tile('加速', facts.nitro);
  const boostLabel = boostTile.firstElementChild as HTMLElement;
  const stats = h('div', { class: 'tr-stats' },
    h('div', { class: 'sg1' }, tile('平均完賽時間', tiles.finish), tile('平均車速', tiles.speed), tile('掉落與卡住', tiles.lost), tile('已練多久', tiles.trained), tile('已練步數', tiles.total), tile('每秒步數', tiles.steps)),
    h('div', { class: 'sg2' }, h('div', { class: 'sgt' }, '最佳那場'),
      tile('撞牆', facts.hits), boostTile, tile('第一顆氮氣', facts.first), tile('每秒集氣', facts.gain), tile('過線剩氣', facts.left), tile('連噴', facts.links), tile('超越', facts.exceeds)));

  const curveBox = h('div', { class: 'card tr-curve' }, h('div', { class: 'ct' }, '進步曲線'));
  const curve = mountCurve(curveBox);

  // ---------------------------------------------------------------- the replay
  const view = h('div', { class: 'view16' });
  const empty = h('div', { class: 'tr-replay-empty' }, '還沒有紀錄');
  const replayBox = h('div', { class: 'tr-replay' }, view, empty);
  fitView16(replayBox, view);
  const replay = new GameView(view);
  let combo: { track: string; kart: number } | null = null, race: BestRace | null = null;
  let requested = '', loading = false, pageShown = false, started = false, stale = false;
  let raf = 0, last = 0, acc = 0;
  const lite = getPrefs().lite;

  /** 這個賽道與車、訓練有最佳成績時，它是哪一場（沒有就 null）。 */
  function wanted(): { track: string; kart: number; branch: string; id: string } | null {
    const a = train.service?.active;
    return a?.best && combo && a.track === combo.track && a.kart === combo.kart ? { track: a.track, kart: a.kart, branch: a.branch, id: a.best.id } : null;
  }
  /** 重播從 GO 開始（顯示這一頁時才做：起跑重算要花一點時間）。 */
  function start(): void {
    if (!race) return;
    replay.replayLoad(race.frames, Number(race.info?.offset ?? 0), TAIL);
    replayBox.dataset.best = race.info?.id ?? '';
    started = true; stale = false; acc = 0; last = performance.now();
  }
  async function syncReplay(): Promise<void> {
    const w = wanted();
    view.classList.toggle('off', !w);
    empty.hidden = !!w;
    if (!w) { race = null; requested = ''; started = false; delete replayBox.dataset.best; return; }
    const key = `${w.branch}:${w.id}`;
    if (!replay.ready || loading || key === requested) return;
    loading = true;
    try {
      const got = await fetchBestRace(w.track, w.kart, w.branch);
      if (!got) return;
      race = got; requested = key; stale = true;
      if (pageShown) start();
    } finally { loading = false; }
  }
  function frame(now: number): void {
    raf = requestAnimationFrame(frame);
    if (!started || now - last < PICTURE_MS) return;
    acc += Math.min(now - last, 250); last = now;
    const n = Math.min(Math.floor(acc / FRAME_MS), MAX_BURST);
    if (!n) return;
    acc = Math.min(acc - n * FRAME_MS, FRAME_MS);
    if (replay.replayAdvance(n)) start(); // 播完：同一場從頭再來
  }
  const run = (go: boolean): void => {
    if (go && !raf) { last = performance.now(); raf = requestAnimationFrame(frame); }
    else if (!go && raf) { cancelAnimationFrame(raf); raf = 0; }
  };

  // ---------------------------------------------------------------- rewards
  const rewardsBox = h('div', { class: 'tr-rw-body' });
  const rewards = mountRewards(rewardsBox);
  root.append(hero, stats, replayBox, curveBox, h('div', { class: 'card tr-rw' }, h('div', { class: 'ct tr-rw-title' }, '獎勵調整'), rewardsBox));

  const setAction = (label: string | null, onclick?: () => void, plain = false) => {
    action.hidden = label === null; action.textContent = label ?? ''; action.onclick = onclick ?? null;
    action.classList.toggle('primary', !plain);
  };
  function render(): void {
    const s = train.service;
    const a: Active | null = s?.active ?? null;
    const subject = currentCombo();
    const busy = train.pending !== null;
    let running = false;
    if (!s) { status.textContent = '正在連到訓練服務…'; setAction(null); }
    else if (!canTrain()) {
      status.textContent = '這台電腦還不能訓練'; setAction(null);
    } else if (a && (a.status === 'starting' || a.status === 'stopping')) { status.textContent = a.phase; setAction(null); }
    else if (busy) { status.textContent = train.pending!; setAction(null); }
    else if (a?.status === 'running') { status.textContent = '訓練中'; running = true; setAction('停止', () => void stopTraining(), true); }
    else if (a) { status.textContent = a.status === 'failed' ? a.phase : '已停止'; setAction('接著練', () => void resumeTraining()); }
    else if (subject) { status.textContent = '還沒開始練'; setAction('開始練', () => void chooseCombo(subject.track, subject.kart)); }
    live.classList.toggle('on', running);
    action.disabled = busy;

    best.textContent = fmtTime(a?.best?.timeMs);
    const r = a?.recent;
    put(tiles.finish, [fmtTime(r?.finishMs)]);
    put(tiles.speed, r?.speedKmh != null ? [String(Math.round(r.speedKmh)), 'km/h'] : ['—']);
    put(tiles.lost, r?.lostShare != null ? [(r.lostShare * 100).toFixed(1), '%'] : ['—']);
    const minutes = a ? Math.round(a.trainedSeconds / 60) : 0;
    const trained: Part[] = !a ? [['—']] : minutes < 1 ? [['不到 1', '分']] : minutes < 60 ? [[String(minutes), '分']]
      : [[String(Math.floor(minutes / 60)), '小時'], ...(minutes % 60 ? [[String(minutes % 60), '分'] as Part] : [])];
    put(tiles.trained, ...trained);
    const total = a?.steps;
    put(tiles.total, total == null ? ['—'] : total >= 1e8 ? [(total / 1e8).toFixed(2), '億'] : total >= 1e4 ? [Math.round(total / 1e4).toLocaleString('en-US'), '萬'] : [String(total)]);
    put(tiles.steps, a?.stepsPerSecond ? [Math.round(a.stepsPerSecond).toLocaleString('en-US')] : ['—']);
    const b = a?.best;
    put(facts.hits, b ? [String(b.collisions), '次'] : ['—']);
    // 服務有送 boostShare（任何加速在燒的比例）就顯示它，叫「加速」；沒有就照舊顯示氮氣
    const boost = b?.boostShare;
    boostLabel.textContent = boost === undefined ? '氮氣' : '加速';
    put(facts.nitro, b ? [String(Math.round((boost ?? b.nitroShare) * 100)), '%'] : ['—']);
    // 新的三個數字：舊服務與舊的最佳成績檔沒有，就只顯示「—」
    put(facts.first, typeof b?.firstNitroS === 'number' ? [b.firstNitroS.toFixed(1), '秒'] : ['—']);
    put(facts.gain, typeof b?.gaugePerS === 'number' ? [b.gaugePerS.toFixed(2), '管'] : ['—']);
    put(facts.left, typeof b?.leftAtFinish === 'number' ? [b.leftAtFinish.toFixed(1), '管'] : ['—']);
    put(facts.links, b ? [String(b.links), '次'] : ['—']);
    put(facts.exceeds, b ? [String(b.exceeds), '次'] : ['—']);
    curve.update(a?.curves ?? [], a?.branch ?? '', a ? comboKey(a.track, a.kart) : '');
    void syncReplay();
  }
  on('train', render);
  render();

  return {
    shown(on_) {
      pageShown = on_;
      rewards.visible(on_); // 獎勵項目只在這一頁開著時才跟服務要
      if (lite) return; // 輕量：沒有重播，不要一直要動畫格
      if (on_) { if (race && (stale || !started)) start(); run(true); } else run(false);
    },
    async loadReplay(track, vehicle) {
      combo = { track, kart: vehicle };
      await replay.load(track, vehicle, () => undefined);
      void syncReplay();
    },
  };
}
