// 虛擬時鐘：遊戲所有「現在幾毫秒」都讀 performance.now()。TAS 要逐格決定性地推進，所以先把它包起來：
// virtual 為 null 時走真實時間（載入資源時），設成數字後整個遊戲看到的就是這個時間。
// 必須在遊戲模組載入前執行（entry.ts 第一個 import）。
const real = performance.now.bind(performance);
let virtual: number | null = null;
performance.now = () => (virtual ?? real());
export const clock = {
  set(ms: number | null): void { virtual = ms; },
  get(): number | null { return virtual; },
  real,
};
