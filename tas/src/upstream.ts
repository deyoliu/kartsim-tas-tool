// 上游帳號（#11）：上游 KartSim 網站的帳號與密碼，由 exe 加密存在這台電腦（app/src/upstream.rs）。
// 這裡只有兩個請求：問存了什麼、存。密碼只往 exe 送，exe 不會送回來，頁面也不留。
// 沒有 exe（開發模式）時伺服器答 available:false，設定頁的卡片灰掉。
import { api } from './api';
import { setMessage } from './store';

export interface UpstreamAccount { available: boolean; account: string; hasPassword: boolean }

const NONE: UpstreamAccount = { available: false, account: '', hasPassword: false };

/** 現在存了什麼。問不到（舊的伺服器、連線錯）就當作不能用。 */
export async function loadUpstream(): Promise<UpstreamAccount> {
  return await api<UpstreamAccount>('/api/upstream/account').catch(() => NONE);
}

/**
 * 存帳號與密碼。兩個都空＝清除；密碼空而帳號有＝只改帳號，已存的密碼留著（exe 照這個規則）。
 * 回存好之後的樣子；沒存成回 null，原因用提示說一句。
 */
export async function saveUpstream(account: string, password: string): Promise<UpstreamAccount | null> {
  try {
    const saved = await api<UpstreamAccount>('/api/upstream/account', { account, password });
    setMessage(saved.account === '' ? '已清除' : '已儲存');
    listeners.forEach(listener => listener(saved));
    return saved;
  } catch (e) {
    setMessage((e as Error).message);
    return null;
  }
}

// ---------------------------------------------------------------- 上傳到 AI 榜（#11）
// 匯入匯出視窗的一顆按鈕做完三件事：exe 把編輯器現在的按鍵做成榜上的輸入檔（prepare）、藏起來的遊戲畫面照榜上的規則跑它（?airun=）、
// exe 把結果和錄影送到網站（upload）。一次只做一場。

type Listener = (account: UpstreamAccount) => void;
const listeners = new Set<Listener>();

/** 帳號的狀態：現在問一次，之後設定頁每存一次再通知一次（按鈕跟著亮或灰）。回傳取消。 */
export function watchUpstream(listener: Listener): () => void {
  listeners.add(listener);
  void loadUpstream().then(listener);
  return () => { listeners.delete(listener); };
}

// 進度的比例：準備與送出各占一小段，賽跑占其餘
const PREPARE_END = 5, RACE_END = 92;
// 遊戲開機加一場最慢 3 分鐘、0.3 倍速的賽跑
const RACE_TIMEOUT_MS = 15 * 60 * 1000;

export type UploadOutcome = { ok: true; elapsedMs: number } | { ok: false; error: string };
interface GameWindow extends Window { __gameError?: string }

let uploading = false;

/** 賽跑：在藏起來的 iframe 裡跑輸入檔，回是不是跑完並已把結果交給 exe；iframe 一定移除。 */
function raceHidden(id: string, progress: (percent: number) => void): Promise<string | null> {
  return new Promise(resolve => {
    const input = `/api/upstream/runs/${id}/input`, result = `/api/upstream/runs/${id}/result`;
    const frame = document.createElement('iframe');
    frame.setAttribute('allow', 'autoplay');
    // 不是 0x0（遊戲要有大小才開得起來），看不見也不吃滑鼠
    frame.style.cssText = 'position:fixed;left:0;top:0;width:640px;height:360px;border:0;visibility:hidden;pointer-events:none';
    let watch = 0, timeout = 0;
    const finish = (error: string | null): void => {
      window.removeEventListener('message', onMessage);
      clearInterval(watch); clearTimeout(timeout);
      frame.remove();
      resolve(error);
    };
    const onMessage = (e: MessageEvent): void => {
      const m = e.data as { type?: string; frame?: number; of?: number; done?: boolean; error?: string } | null;
      if (e.source !== frame.contentWindow || m?.type !== 'airun') return;
      if (m.error) return finish(m.error);
      if (m.done) return finish(null);
      if (typeof m.frame === 'number' && m.of) progress(PREPARE_END + (RACE_END - PREPARE_END) * Math.min(1, m.frame / m.of));
    };
    window.addEventListener('message', onMessage);
    // 遊戲在開機就失敗時不會發訊息，只留下錯誤字串
    watch = window.setInterval(() => {
      const error = (frame.contentWindow as GameWindow | null)?.__gameError;
      if (error) finish(error.split('\n')[0].split(':')[0] || '賽跑中斷了');
    }, 1000);
    timeout = window.setTimeout(() => finish('賽跑太久沒有結果'), RACE_TIMEOUT_MS);
    frame.src = `/game.html?airun=${encodeURIComponent(input)}&airesult=${encodeURIComponent(result)}`;
    document.body.append(frame);
  });
}

/** 把編輯器現在的這場上傳到 AI 榜。progress 給 0 到 100 的百分比；失敗回一句話（exe 或遊戲說的）。 */
export async function uploadToBoard(progress: (percent: number) => void): Promise<UploadOutcome> {
  if (uploading) return { ok: false, error: '這場正在上傳' };
  uploading = true;
  try {
    progress(0);
    const { id } = await api<{ id: string; finishMs: number }>('/api/upstream/prepare', {});
    progress(PREPARE_END);
    const raceError = await raceHidden(id, progress);
    if (raceError) return { ok: false, error: raceError };
    progress(RACE_END);
    const sent = await api<{ ok: boolean; row?: { elapsedMs: number }; error?: string }>(`/api/upstream/runs/${id}/upload`, {});
    if (!sent.ok || !sent.row) return { ok: false, error: sent.error ?? '上傳沒有成功' };
    progress(100);
    return { ok: true, elapsedMs: sent.row.elapsedMs };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  } finally {
    uploading = false;
  }
}
