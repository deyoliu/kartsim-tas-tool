// 外觀偏好：配色、各頁版面、上次的頁籤。存在這台電腦的 localStorage（tas:prefs），換了立刻生效。
// 配色只是一組 CSS 變數（style.css 的 :root[data-theme=…]），版面只是 CSS（[data-ed=…] 等）：這裡只把選擇寫到 <html> 的 dataset 上。
export const THEMES = ['sky', 'race', 'mint', 'night', 'neon'] as const;
export type ThemeId = typeof THEMES[number];
/** 設定頁按鈕上的名字，順序同 THEMES。 */
export const THEME_NAMES: Record<ThemeId, string> = { sky: '晴空', race: '賽車', mint: '薄荷', night: '夜幕', neon: '霓虹' };
export const PAGE_IDS = ['train', 'editor', 'records', 'settings'] as const;
export type PageId = typeof PAGE_IDS[number];
export const LAYOUTS = { editor: ['wide', 'three', 'lanes'], train: ['replay', 'tiles'], records: ['cards', 'list'] } as const;
/** 設定頁按鈕上的名字，順序同 LAYOUTS（每頁第一個之後是預設以外的）。 */
export const LAYOUT_NAMES = {
  editor: { wide: '大畫面', three: '三欄', lanes: '橫軌' },
  train: { replay: '大重播', tiles: '數字磚' },
  records: { cards: '卡片', list: '清單' },
} as const;

export interface Prefs {
  theme: ThemeId;
  layout: { editor: typeof LAYOUTS.editor[number]; train: typeof LAYOUTS.train[number]; records: typeof LAYOUTS.records[number] };
  tab: PageId;
  /** 輕量：不載入任何遊戲畫面（3D 重播與編輯器的畫面），只留數字。改了要重新載入頁面才生效。 */
  lite: boolean;
}
export type PrefsPatch = { theme?: ThemeId; layout?: Partial<Prefs['layout']>; tab?: PageId; lite?: boolean };

const KEY = 'tas:prefs';
const DEFAULTS: Prefs = { theme: 'race', layout: { editor: 'three', train: 'tiles', records: 'list' }, tab: 'train', lite: false };

const pick = <T extends string>(allowed: readonly T[], value: unknown, fallback: T): T => allowed.includes(value as T) ? value as T : fallback;

function read(): Prefs {
  let raw: Partial<Prefs> & { layout?: Partial<Prefs['layout']> } = {};
  try { raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') ?? {}; } catch { /* 讀不懂就用預設 */ }
  return {
    theme: pick(THEMES, raw.theme, DEFAULTS.theme),
    layout: {
      editor: pick(LAYOUTS.editor, raw.layout?.editor, DEFAULTS.layout.editor),
      train: pick(LAYOUTS.train, raw.layout?.train, DEFAULTS.layout.train),
      records: pick(LAYOUTS.records, raw.layout?.records, DEFAULTS.layout.records),
    },
    tab: pick(PAGE_IDS, raw.tab, DEFAULTS.tab),
    lite: raw.lite === true,
  };
}

let current = read();
const listeners = new Set<(p: Prefs) => void>();

function apply(): void {
  const root = document.documentElement.dataset;
  root.theme = current.theme; root.ed = current.layout.editor; root.tr = current.layout.train; root.rec = current.layout.records;
  if (current.lite) root.lite = ''; else delete root.lite;
}
apply();

export const getPrefs = (): Prefs => current;
export const onPrefs = (fn: (p: Prefs) => void): void => { listeners.add(fn); };

export function setPrefs(patch: PrefsPatch): void {
  current = { ...current, ...patch, layout: { ...current.layout, ...patch.layout } };
  try { localStorage.setItem(KEY, JSON.stringify(current)); } catch { /* 存不進去就只在這個分頁裡 */ }
  apply();
  for (const fn of listeners) fn(current);
}
