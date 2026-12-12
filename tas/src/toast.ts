// 一句話的提示，幾秒後淡出：store 的 state.message 與訓練的 train.error 都在這裡出現（取代舊的狀態列與紅字）。
import { h } from './dom';
import { on, state } from './store';
import { train } from './train';

export function mountToast(): void {
  const el = h('div', { class: 'toast', role: 'status' });
  document.body.append(el);
  let timer: ReturnType<typeof setTimeout> | undefined, lastError: string | null = null;
  const show = (text: string): void => {
    el.textContent = text; el.classList.add('on');
    clearTimeout(timer);
    timer = setTimeout(() => el.classList.remove('on'), 4500);
  };
  // 說過的訊息就清掉：同一句話再出現（例如又存了一次設定）才會再提示一次
  on('status', () => { const text = state.message; if (!text) return; state.message = ''; show(text); });
  on('train', () => { if (train.error && train.error !== lastError) show(train.error); lastError = train.error; });
}
