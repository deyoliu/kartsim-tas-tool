// 最上面的細狀態列：車、賽道、最佳成績、已練多久、每秒步數，沒有別的。車與賽道是按鈕，按了開「選賽道與車」。
// 全部照 train.ts 的狀態畫，這裡不打 API。
import { h } from './dom';
import { on, switchLite } from './store';
import { getPrefs } from './prefs';
import { train, fmtTime, fmtTrained, kartName, trackName, currentCombo } from './train';
import { openPicker } from './picker';

export function mountStatusBar(root: HTMLElement): void {
  const kart = h('button', { class: 'who sb-kart' }) as HTMLButtonElement;
  const track = h('button', { class: 'who sb-track' }) as HTMLButtonElement;
  const best = h('b', { class: 'n sb-best' }), trained = h('b', { class: 'n sb-trained' }), steps = h('b', { class: 'n sb-steps' });
  const stat = (name: string, value: HTMLElement) => h('span', { class: 'sb-stat' }, h('em', {}, name), value);
  // 輕量：存下偏好、重新載入；各頁掛起來時讀偏好，輕量時不載入任何遊戲畫面（沒有做活的拆除）。
  const lite = h('button', { class: 'sb-lite', 'aria-pressed': String(getPrefs().lite) }, '輕量');
  lite.classList.toggle('on', getPrefs().lite);
  lite.addEventListener('click', () => switchLite(!getPrefs().lite));
  root.append(kart, track, stat('最佳', best), stat('已練', trained), stat('每秒步數', steps), lite);
  kart.addEventListener('click', openPicker); track.addEventListener('click', openPicker);

  function render(): void {
    const s = train.service, a = s?.active ?? null, subject = currentCombo();
    kart.textContent = subject ? kartName(s?.catalog, subject.kart) : '連線中';
    track.textContent = subject ? trackName(s?.catalog, subject.track) : '';
    kart.disabled = track.disabled = !s || train.pending !== null;
    // 有訓練的組合就用它（也是整個工具現在的賽道與車），沒有訓練就是編輯器的賽道與車，成績與時間顯示 —
    best.textContent = fmtTime(a?.best?.timeMs);
    trained.textContent = a ? fmtTrained(a.trainedSeconds) : '—';
    steps.textContent = a?.stepsPerSecond ? Math.round(a.stepsPerSecond).toLocaleString('en-US') : '—';
  }
  on('train', render);
  render();
}
