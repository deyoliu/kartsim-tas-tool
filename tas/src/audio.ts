// 音量：遊戲自己的音效（引擎、甩尾、氮氣…，沒有背景音樂），只在播放時出聲（暫停、逐格、拖時間軸時安靜）。
// 控制項在設定頁（mountVolume），按 M 靜音；編輯器把 3D 畫面接上來（bindAudio）。
import { h, typing } from './dom';
import { state, on } from './store';
import { dialogOpen } from './dialog';

interface Sink { setAudio(audio: { volume: number; muted: boolean; running: boolean }): void }

const saved = JSON.parse(localStorage.getItem('tas.volume') ?? '{"volume":0.5,"muted":false}');
const volume = { volume: Number(saved.volume ?? 0.5), muted: Boolean(saved.muted) };
let sink: Sink | undefined;
let mute: HTMLButtonElement | undefined, slider: HTMLInputElement | undefined;

export function applyVolume(): void {
  if (mute) mute.textContent = volume.muted || volume.volume === 0 ? '🔇' : volume.volume < 0.5 ? '🔉' : '🔊';
  if (slider) slider.value = String(volume.muted ? 0 : Math.round(volume.volume * 100)); // 靜音時拉到最左；取消靜音回到原本的音量（#5）
  localStorage.setItem('tas.volume', JSON.stringify(volume));
  sink?.setAudio({ ...volume, running: state.playing });
}
export const toggleMute = (): void => { volume.muted = !volume.muted; applyVolume(); };
export function bindAudio(target: Sink): void { sink = target; applyVolume(); }

export function mountVolume(root: HTMLElement): void {
  mute = h('button', { class: 'mute', 'aria-label': '靜音' }) as HTMLButtonElement;
  slider = h('input', { type: 'range', min: 0, max: 100, step: 1, class: 'volume', 'aria-label': '音量' }) as HTMLInputElement;
  mute.addEventListener('click', toggleMute);
  slider.addEventListener('input', () => { volume.volume = Number(slider!.value) / 100; volume.muted = false; applyVolume(); });
  root.append(h('span', { class: 'volume-box' }, mute, slider));
  applyVolume();
}

on('play', applyVolume);
window.addEventListener('keydown', e => {
  if (typing(e.target) || dialogOpen()) return;
  if (!e.ctrlKey && !e.metaKey && (e.key === 'm' || e.key === 'M')) toggleMute();
});
