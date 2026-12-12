// 按鍵的緊湊字串，存在 localStorage 用：「6:」開頭，一格 6 個字元（方向 0-3、up/shift/ctrl/charger/down 各 0-2）。
// 沒有前綴的是加下鍵以前存的，一格 5 個字元，讀進來補 down = 0。
import type { Frame } from './store';

export const encodeFrames = (inputs: Frame[]): string => '6:' + inputs.map(f => f.join('')).join('');
export function decodeFrames(text: string): Frame[] {
  const width = text.startsWith('6:') ? 6 : 5, body = width === 6 ? text.slice(2) : text;
  const out: Frame[] = [];
  for (let i = 0; i + width <= body.length; i += width) out.push([...body.slice(i, i + width)].map(Number).concat(width === 5 ? [0] : []));
  return out;
}
