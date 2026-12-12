// 存檔與分支。訓練分支 = AI 的一條訓練線（選了就接著練）；按鍵分支 = 一整份命名的按鍵（選了就載入編輯器）。
// 存檔 = 某個按鍵分支的某一格（模擬是確定的，讀檔就是把游標放回那一格）。
// 兩種分支都可以勾選好幾個一起刪：刪之前先列出會刪掉什麼；刪掉一條不會連帶刪掉從它分出去的分支；正在練的訓練分支不能刪。
import { h, clear } from './dom';
import { confirmList } from './dialog';
import { state, on, newBranch, switchBranch, deleteBranches, saveState, loadSave, deleteSave, FRAME_MS, AI_BRANCH } from './store';
import { train, chooseCombo, deleteTrainBranches, branchColor, fmtTime, fmtTrained, activeHere, isLive } from './train';

export function mountBranches(root: HTMLElement): void {
  const trainList = h('div', { class: 'list' }), branchList = h('div', { class: 'list' }), saveList = h('div', { class: 'list' });
  const name = h('input', { type: 'text', placeholder: '分支名稱', class: 'grow' }) as HTMLInputElement;
  const pickedTrain = new Set<string>(), pickedKeys = new Set<string>();
  const deleteBtn = h('button', { class: 'del-picked' }) as HTMLButtonElement;
  const clearBtn = h('button', {}, '全不選') as HTMLButtonElement;
  const deleteNote = h('span', { class: 'bad del-note' });
  // 三組（訓練分支、按鍵分支、存檔）各包成一個 br-grp：直排的版面把它們一組接一組往下排，橫排的版面（大畫面）讓它們並排、各自捲動。
  root.append(
    h('div', { class: 'row del-bar' }, deleteBtn, clearBtn, deleteNote),
    h('div', { class: 'br-grp' }, h('div', { class: 'sub-title' }, '訓練分支'), trainList),
    h('div', { class: 'br-grp' },
      h('div', { class: 'sub-title' }, '按鍵分支'),
      h('div', { class: 'row' }, name, h('button', { onclick: () => { newBranch(name.value); name.value = ''; } }, '新分支')),
      branchList),
    h('div', { class: 'br-grp' },
      h('div', { class: 'sub-title' }, '存檔'),
      h('div', { class: 'row' }, h('button', { onclick: saveState }, '存檔'),
        h('button', { onclick: () => { const s = state.saves.at(-1); if (s) void loadSave(s.id); } }, '讀最後一個')),
      saveList),
  );

  const total = () => pickedTrain.size + pickedKeys.size;
  function renderBar(): void {
    deleteBtn.textContent = total() ? `刪除已選的 ${total()}` : '刪除已選的';
    deleteBtn.disabled = !total() || train.pending !== null;
    clearBtn.disabled = !total();
  }
  const pick = (set: Set<string>, id: string) => h('input', {
    type: 'checkbox', class: 'pick', checked: set.has(id),
    onchange: (e: Event) => { if ((e.target as HTMLInputElement).checked) set.add(id); else set.delete(id); deleteNote.textContent = ''; renderBar(); },
  });

  clearBtn.addEventListener('click', () => { pickedTrain.clear(); pickedKeys.clear(); deleteNote.textContent = ''; renderTraining(); render(); });
  deleteBtn.addEventListener('click', async () => {
    deleteNote.textContent = '';
    const trainGone = train.branches.filter(b => pickedTrain.has(b.id));
    const keysGone = state.branches.filter(b => pickedKeys.has(b.name));
    if (keysGone.length && keysGone.length === state.branches.length) { deleteNote.textContent = '至少要留一個按鍵分支'; return; }
    const sure = await confirmList(
      `要刪掉這 ${trainGone.length + keysGone.length} 個分支嗎？`,
      [{ title: '訓練分支 · 連同它的模型、進步曲線和最佳成績', items: trainGone.map(b => `${b.name}　最佳 ${fmtTime(b.bestMs)}　已練 ${fmtTrained(b.trainedSeconds)}`) },
        { title: '按鍵分支 · 連同存在它上面的存檔', items: keysGone.map(b => `${b.name}　${state.saves.filter(s => s.branch === b.name).length} 個存檔`) }],
      '刪除', '取消');
    if (!sure) return;
    if (trainGone.length) {
      const problem = await deleteTrainBranches(trainGone.map(b => b.id));
      if (problem) { deleteNote.textContent = problem; return; } // 服務拒絕時什麼都沒刪，按鍵分支也先留著
      pickedTrain.clear();
    }
    if (keysGone.length) { deleteBranches(keysGone.map(b => b.name)); pickedKeys.clear(); }
    renderTraining(); render();
  });

  function renderTraining(): void {
    clear(trainList);
    for (const id of [...pickedTrain]) if (!train.branches.some(b => b.id === id)) pickedTrain.delete(id);
    const c = train.combo, here = activeHere();
    if (!train.branches.length) {
      trainList.append(h('div', { class: 'dim pad' }, train.service?.installed ? '這個賽道與車還沒有練過' : '這台電腦還不能訓練'));
      renderBar();
      return;
    }
    for (const b of train.branches) {
      const current = !!here && here.branch === b.id;
      const running = current && isLive(here);
      const parent = b.parent ? train.branches.find(p => p.id === b.parent) : undefined;
      const from = b.parent ? `從「${parent?.name ?? '已刪掉的分支'}」分出 · ` : '';
      const box = pick(pickedTrain, b.id);
      if (running) box.disabled = true; // 正在練的要先停止才能刪
      trainList.append(h('div', { class: `item${current ? ' active' : ''}`, 'data-branch': b.id },
        box, h('span', { class: 'swatch', style: `background:${branchColor(b.id)}` }),
        h('span', { class: 'grow', onclick: () => { if (c) void chooseCombo(c.track, c.kart, b.id); } }, b.name),
        h('span', { class: 'dim' }, `${from}${fmtTime(b.bestMs)} · 已練 ${fmtTrained(b.trainedSeconds)}`),
        h('span', { class: running ? 'ok' : 'dim' }, running ? (here!.status === 'stopping' ? '正在存檔' : '訓練中') : '')));
    }
    renderBar();
  }

  function render(): void {
    clear(branchList); clear(saveList);
    for (const n of [...pickedKeys]) if (!state.branches.some(b => b.name === n)) pickedKeys.delete(n);
    for (const b of state.branches) {
      const time = b.finishFrame ? fmtTime(b.finishFrame * FRAME_MS) : '未完賽';
      branchList.append(h('div', { class: `item${b.name === state.active ? ' active' : ''}`, 'data-key-branch': b.name },
        pick(pickedKeys, b.name),
        h('span', { class: 'grow', onclick: () => void switchBranch(b.name) }, b.name),
        h('span', { class: 'dim' }, `${time} · 撞 ${b.collisions}`)));
    }
    for (const s of state.saves) {
      saveList.append(h('div', { class: 'item' },
        h('span', { class: 'grow', onclick: () => void loadSave(s.id) }, `#${s.id} ${fmtTime(s.frame * FRAME_MS)} · ${s.branch}`),
        h('span', { class: 'dim' }, `第 ${s.frame} 格`),
        h('button', { 'aria-label': '刪除存檔', onclick: () => deleteSave(s.id) }, '×')));
    }
    if (!state.saves.length) saveList.append(h('div', { class: 'dim pad' }, '還沒有存檔'));
    renderBar();
  }
  on('branches', render); on('train', renderTraining);
  renderTraining(); renderBar();
}
