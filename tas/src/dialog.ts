// 對話框：蓋在畫面上的小視窗（選賽道與車、詢問、確認）。Esc 或點外面關掉最上面那個。
import { h } from './dom';

export interface Modal { close(): void; body: HTMLElement; onClose?: () => void }
const stack: Modal[] = [];
window.addEventListener('keydown', e => { if (e.key === 'Escape' && stack.length) { e.preventDefault(); stack.at(-1)!.close(); } }, true);

export function openModal(title: string, className = ''): Modal {
  const body = h('div', { class: 'modal-body' });
  const closeBtn = h('button', { class: 'modal-x', 'aria-label': '關閉' }, '×');
  const back = h('div', { class: 'modal-back' }, h('div', { class: `modal ${className}`.trim(), role: 'dialog', 'aria-label': title },
    h('div', { class: 'modal-head' }, h('span', { class: 'modal-title' }, title), closeBtn), body));
  const modal: Modal = {
    body,
    close() { back.remove(); const i = stack.indexOf(modal); if (i >= 0) stack.splice(i, 1); modal.onClose?.(); },
  };
  closeBtn.addEventListener('click', () => modal.close());
  back.addEventListener('mousedown', e => { if (e.target === back) modal.close(); });
  document.body.append(back);
  stack.push(modal);
  return modal;
}

/** 有對話框開著。 */
export const dialogOpen = (): boolean => document.querySelector('.modal-back') !== null;

/** 一句話加兩顆按鈕的詢問：回按了哪一顆（'no' 在左、'yes' 在右）；Esc、點外面、× 關掉回 null。 */
function ask(title: string, className: string, text: string, extra: HTMLElement[], yes: string, no: string): Promise<'yes' | 'no' | null> {
  return new Promise(resolve => {
    const modal = openModal(title, className);
    let answered = false;
    const answer = (v: 'yes' | 'no') => { if (answered) return; answered = true; resolve(v); modal.close(); };
    modal.onClose = () => { if (!answered) { answered = true; resolve(null); } };
    modal.body.append(h('div', { class: 'confirm-text' }, text), ...extra,
      h('div', { class: 'row end' }, h('button', { class: 'no', onclick: () => answer('no') }, no), h('button', { class: 'primary yes', onclick: () => answer('yes') }, yes)));
  });
}

/** 刪除前的確認：一句話加上逐項列出會刪掉什麼（每個分組一段）。按 yes 回 true，其他回 false。 */
export async function confirmList(text: string, groups: Array<{ title: string; items: string[] }>, yes: string, no: string): Promise<boolean> {
  const lists = groups.filter(g => g.items.length).map(g => h('div', { class: 'confirm-group' },
    h('div', { class: 'confirm-group-title' }, g.title), h('ul', { class: 'confirm-items' }, ...g.items.map(i => h('li', {}, i)))));
  return await ask('請確認', 'confirm confirm-list', text, lists, yes, no) === 'yes';
}

/** 「先停止」回 true；「接著練」和關掉對話框都回 false（訓練照舊）。 */
export async function askStopTraining(text: string): Promise<boolean> {
  return await ask('要接著練嗎？', 'confirm', text, [], '接著練', '先停止') === 'no';
}

/** 一句話的確認：按 yes 回 true，其他（取消、Esc、點外面）回 false。 */
export async function confirmBox(text: string, yes: string, no: string): Promise<boolean> {
  return await ask('請確認', 'confirm', text, [], yes, no) === 'yes';
}
