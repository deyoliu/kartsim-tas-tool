// 匯入與匯出。文字格式（tools/tas-text.mjs，和 TMInterface 類似）和 .frames.json 互轉；
// 匯出 .ksv 由伺服器用 KartSim 自己的編碼器寫出，並在全新的比賽裡從起跑重跑一次驗證。
// .ksv 只有位置沒有按鍵，不能匯入成按鍵。
import { h, clear } from './dom';
import { api } from './api';
import { state, on, replaceInputs, setMessage, newBranch, clearBest, type Frame } from './store';
import { formatInputs, parseInputs } from '@tools/tas-text.mjs';
import { fmtTime } from './train';
import { confirmBox } from './dialog';
import { uploadToBoard, watchUpstream } from './upstream';

interface Verify {
  textRoundTrip: boolean; jsonRoundTrip: boolean; match: boolean;
  race: { reason: string; seconds: number; frames: number; collisions: number };
  fresh: { reason: string; seconds: number; frames: number; collisions: number };
  ksv: { bytes: number; stamps: number; lastStampSeconds: number; bestTimeMs: number; worstPositionErrorM: number };
}
interface Exported { files: { text: string; frames: string; ksv: string }; dir: string; verify: Verify }

const download = (name: string, data: BlobPart, type = 'text/plain'): void => {
  const a = h('a', { href: URL.createObjectURL(new Blob([data], { type })), download: name });
  document.body.append(a); a.click(); a.remove();
};
const meta = () => ({ track: state.info?.track, vehicle: state.info?.vehicle, laps: state.info?.laps });

export function mountIo(root: HTMLElement): void {
  const text = h('textarea', { class: 'io-text', spellcheck: false, placeholder: '0.000-2.400 up\n1.232 repress up\n3.104-3.360 left' }) as HTMLTextAreaElement;
  const name = h('input', { type: 'text', value: 'tas', class: 'grow' }) as HTMLInputElement;
  const result = h('div', { class: 'io-result' });
  const file = h('input', { type: 'file', accept: '.json,.txt', style: 'display:none' }) as HTMLInputElement;

  const showCurrent = () => { text.value = formatInputs(state.inputs, meta()); };
  const applyText = async (asBranch: boolean): Promise<void> => {
    try {
      const { inputs } = parseInputs(text.value);
      if (asBranch) newBranch(`匯入 ${new Date().toLocaleTimeString('zh-TW', { hour12: false })}`);
      await replaceInputs(inputs as Frame[]);
      setMessage(`已套用 ${inputs.length} 格`);
    } catch (e) { setMessage((e as Error).message); result.textContent = (e as Error).message; }
  };

  file.addEventListener('change', async () => {
    const f = file.files?.[0];
    if (!f) return;
    const body = await f.text();
    try {
      if (/\.json$/i.test(f.name)) { text.value = formatInputs(JSON.parse(body), meta()); }
      else text.value = body;
      await applyText(true);
    } catch (e) { result.textContent = `讀不懂 ${f.name}：${(e as Error).message}`; }
    file.value = '';
  });

  async function exportAll(): Promise<void> {
    result.textContent = '匯出並驗證中，約 10 秒…';
    try {
      const r = await api<Exported>('/api/export', { name: name.value, inputs: state.inputs });
      renderVerify(r);
    } catch (e) { result.textContent = (e as Error).message; }
  }

  function renderVerify(r: Exported): void {
    const v = r.verify;
    clear(result);
    const row = (k: string, val: string, ok?: boolean) => h('div', { class: 'vrow' }, h('span', { class: 'dim' }, k), h('span', { class: ok === undefined ? '' : ok ? 'ok' : 'bad' }, val));
    result.append(
      h('div', { class: `verdict ${v.match ? 'ok' : 'bad'}` }, v.match ? '驗證通過：從起跑重跑，時間一致' : '驗證失敗'),
      row('匯出時的比賽', `${v.race.seconds.toFixed(3)} s · ${v.race.reason} · 撞 ${v.race.collisions}`),
      row('全新比賽重跑匯出的文字', `${v.fresh.seconds.toFixed(3)} s · ${v.fresh.reason} · 撞 ${v.fresh.collisions}`, v.fresh.frames === v.race.frames),
      row('文字檔、按鍵檔讀回', `${v.textRoundTrip && v.jsonRoundTrip ? '相同' : '不同'}`, v.textRoundTrip && v.jsonRoundTrip),
      row('.ksv 讀回', `${v.ksv.stamps} 個時間點 · 最後 ${v.ksv.lastStampSeconds.toFixed(1)} s · 最大位置誤差 ${v.ksv.worstPositionErrorM} m`, v.ksv.worstPositionErrorM < 0.5),
      h('div', { class: 'dim pad' }, `檔案在 ${r.dir}`),
      h('div', { class: 'row' }, ...(['text', 'frames', 'ksv'] as const).map(k =>
        h('a', { class: 'btn', href: `/api/download?name=${encodeURIComponent(r.files[k])}` }, r.files[k]))));
  }

  // 上傳到 AI 榜（#11）：存了上游帳號與密碼、而且是 exe 才亮；做的時候按鈕上是百分比
  const upload = h('button', { class: 'io-up' }, '上傳到 AI 榜') as HTMLButtonElement;
  let account = false, running = false;
  const syncUpload = () => { upload.disabled = running || !account; };
  watchUpstream(a => { account = a.available && a.hasPassword; syncUpload(); });
  upload.addEventListener('click', async () => {
    if (!await confirmBox('上傳這場到 AI 榜？', '上傳', '取消')) return;
    running = true; syncUpload();
    const done = await uploadToBoard(percent => { upload.textContent = `${Math.round(percent)}%`; });
    running = false; upload.textContent = '上傳到 AI 榜'; syncUpload();
    setMessage(done.ok ? `已上傳 ${fmtTime(done.elapsedMs)}` : done.error);
  });
  syncUpload();

  // 最佳紀錄（#17）：遊戲成績面板的「最佳」，NEW RECORD 跟它比
  const best = h('span', { class: 'grow' });
  const renderBest = () => {
    const ms = state.best.stored;
    best.textContent = `最佳紀錄 ${fmtTime(ms)}`;
  };
  on('best', renderBest); renderBest();

  root.append(
    h('div', { class: 'row' }, best, h('button', { onclick: clearBest }, '清除紀錄')),
    h('div', { class: 'row' }, h('button', { onclick: showCurrent }, '顯示目前按鍵'),
      h('button', { onclick: () => void applyText(false) }, '套用文字'),
      h('button', { onclick: () => file.click() }, '匯入檔案…'), file),
    text,
    h('div', { class: 'row' }, h('span', { class: 'dim' }, '檔名'), name,
      h('button', { onclick: () => download(`${name.value}.txt`, formatInputs(state.inputs, meta())) }, '下載文字'),
      h('button', { onclick: () => download(`${name.value}.frames.json`, JSON.stringify(state.inputs), 'application/json') }, '下載按鍵檔'),
      h('button', { class: 'primary', onclick: () => void exportAll() }, '匯出並驗證影子檔'), upload),
    result);
}
