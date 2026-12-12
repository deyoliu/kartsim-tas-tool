// 設定頁：關閉視窗時怎麼辦、訓練用多少 CPU、音量、配色、輕量、上游帳號。一列一項，選項是一排按鈕（選中的是主色）。
// 上游帳號是兩個輸入框加儲存／清除，存取在 upstream.ts（exe 加密存在這台電腦）。
// 關視窗與 CPU 由訓練服務存（train.ts 的 saveSettings），開著時跟著服務的狀態更新；音量在 audio.ts（存在這台電腦的瀏覽器）；
// 配色與三頁的版面是外觀偏好（prefs.ts），按了立刻換、存下來，不用重新載入；輕量也是偏好，改了存下來、重新載入頁面才生效。
import './settings.css';
import { h } from '../dom';
import { on, switchLite } from '../store';
import { mountVolume } from '../audio';
import { getPrefs, setPrefs, onPrefs, THEMES, THEME_NAMES, LAYOUTS, LAYOUT_NAMES, type ThemeId, type Prefs } from '../prefs';
import { train, saveSettings, canTrain, type Settings } from '../train';
import { loadUpstream, saveUpstream, type UpstreamAccount } from '../upstream';

type Choice = [value: string, label: string];

export function mountSettings(root: HTMLElement): { shown(on: boolean): void } {
  root.classList.add('page-settings');
  const groups = new Map<string, { buttons: Map<string, HTMLButtonElement>; read(): string | undefined; usable(): boolean }>();

  /** 一列：左邊名稱，右邊一排按鈕。read 說現在選的是哪個，usable 說現在能不能改。 */
  function row(key: string, label: string, choices: Choice[], pick: (value: string) => void, read: () => string | undefined, usable: () => boolean): HTMLElement {
    const buttons = new Map<string, HTMLButtonElement>();
    const seg = h('div', { class: 'seg', role: 'group', 'aria-label': label }, ...choices.map(([value, text]) => {
      const button = h('button', { 'data-setting': key, 'data-value': value, onclick: () => pick(value) }, text) as HTMLButtonElement;
      buttons.set(value, button);
      return button;
    }));
    groups.set(key, { buttons, read, usable });
    return h('div', { class: 'card set-row' }, h('div', { class: 'set-label' }, label), seg);
  }
  /** 一頁的版面：按下去只改偏好（prefs.ts 把它寫到 <html>，版面是 CSS），立刻生效、存下來，不用重新載入。 */
  const layoutRow = (page: keyof typeof LAYOUTS, label: string): HTMLElement =>
    row(`layout-${page}`, label, LAYOUTS[page].map((id): Choice => [id, (LAYOUT_NAMES[page] as Record<string, string>)[id]!]),
      v => setPrefs({ layout: { [page]: v } as Partial<Prefs['layout']> }), () => getPrefs().layout[page], () => true);
  const service = (key: keyof Settings) => () => train.service?.settings[key];
  const trains = () => canTrain() && train.pending === null;
  const volume = h('div', { class: 'card set-row' }, h('div', { class: 'set-label' }, '音量'));
  mountVolume(volume);

  /** 上游帳號：存好之後密碼框是空的、只用一排點說有存；密碼從來不放進畫面（upstream.ts）。 */
  const account = h('input', { type: 'text', class: 'up-in', name: 'upstream-account', autocomplete: 'off', spellcheck: 'false', maxlength: 512 });
  const password = h('input', { type: 'password', class: 'up-in', name: 'upstream-secret', autocomplete: 'new-password', maxlength: 512 });
  const saveAccount = h('button', { class: 'primary', onclick: () => void submitAccount() }, '儲存') as HTMLButtonElement;
  const clearAccount = h('button', { onclick: () => void submitAccount(true) }, '清除') as HTMLButtonElement;
  const field = (label: string, input: HTMLInputElement) => h('label', { class: 'up-field' }, label, input);
  const upstreamCard = h('div', { class: 'card set-row set-up' },h('div', { class: 'set-label' }, '上游帳號'),
    h('div', { class: 'up-form' }, field('帳號', account), field('密碼', password), saveAccount, clearAccount));
  for (const input of [account, password]) input.addEventListener('keydown', e => { if (e.key === 'Enter') void submitAccount(); });
  function showAccount(saved: UpstreamAccount): void {
    account.value = saved.account; password.value = '';
    password.placeholder = saved.hasPassword ? '••••••••' : '';
    for (const el of [account, password, saveAccount, clearAccount]) el.disabled = !saved.available;
    clearAccount.hidden = !(saved.account !== '' || saved.hasPassword);
  }
  async function submitAccount(clear = false): Promise<void> {
    const saved = await saveUpstream(clear ? '' : account.value, clear ? '' : password.value);
    if (saved) showAccount(saved);
  }
  showAccount({ available: false, account: '', hasPassword: false });
  void loadUpstream().then(showAccount);

  root.append(h('div', { class: 'set-wrap' },
    row('onClose', '關閉視窗時', [['ask', '每次問'], ['continue', '繼續練'], ['stop', '停止訓練']], v => void saveSettings({ onClose: v as Settings['onClose'] }), service('onClose'), trains),
    row('cpu', 'CPU 用量', [['half', '一半'], ['full', '全部']], v => void saveSettings({ cpu: v as Settings['cpu'] }), service('cpu'), trains),
    volume,
    row('theme', '配色', THEMES.map((id): Choice => [id, THEME_NAMES[id]]), v => setPrefs({ theme: v as ThemeId }), () => getPrefs().theme, () => true),
    layoutRow('editor', '編輯器版面'), layoutRow('train', '訓練版面'), layoutRow('records', '賽道紀錄版面'),
    row('lite', '輕量', [['off', '關'], ['on', '開']], v => switchLite(v === 'on'), () => (getPrefs().lite ? 'on' : 'off'), () => true),
    upstreamCard));

  function render(): void {
    for (const { buttons, read, usable } of groups.values()) {
      const now = read(), can = usable();
      for (const [value, button] of buttons) {
        button.classList.toggle('on', value === now);
        button.setAttribute('aria-pressed', String(value === now));
        button.disabled = !can;
      }
    }
  }
  on('train', render);
  onPrefs(render);
  render();
  return { shown: () => undefined };
}
