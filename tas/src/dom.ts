// 很小的 DOM 輔助：h('div', { class: 'x', onclick: fn }, 子節點或文字…)
type Child = Node | string | null | undefined | false;
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'class') el.className = String(v);
    else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'selected') (el as unknown as Record<string, unknown>)[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}
export const clear = (el: Element) => { while (el.firstChild) el.firstChild.remove(); };
/** 使用者正在輸入：這個元素（鍵盤事件的目標、或現在有焦點的）是輸入框、文字區或下拉選單。 */
export const typing = (el: EventTarget | null | undefined): boolean => el instanceof Element && el.matches('input, textarea, select');
/** 畫面上的字不放括號：服務與賽道表給的名稱和說明裡有括號時，括號內的字改成接在後面。 */
export const plain = (s: string): string => s.replace(/\s*[（(]([^）)]*)[）)]/g, ' $1').replace(/[（(]/g, ' ').replace(/[）)]/g, '').trim();
