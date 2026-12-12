// 賽道卡與車的圖：唯一知道圖從哪裡來的地方。
// 圖是遊戲自己的：賽道卡是賽道容器裡的 xt_trackCard.png，車的圖是遊戲車庫的車卡；KartSim 已把它們各存成一張 WebP
//（原版客戶端沒有車的 2D 圖，車庫是畫 3D 模型），由工具的伺服器在 /api/cards 供應（exe：app/src/cards.rs，開發模式：
// tools/tas-cards.mjs）。版權品，不進 repo 與 exe；這台電腦沒有就一律回 null，呼叫的地方照舊顯示名字。
// 只有畫面上有東西來要時才取：清單一次（一個 id 對一個檔案雜湊，約 70 KB，載入頁面後第一次要圖時才取），
// 圖本身按 id 取，網址帶內容雜湊所以瀏覽器永久快取，重新載入頁面不再向伺服器要。
//   'card'   伺服器的原圖網址（賽道卡 352 px 寬，車卡 440 px 寬），不解碼、不重畫，由 <img> 自己載入
//   'thumb'  縮成最多 128×88 的小圖（車卡先裁掉透明邊，車佔滿框），是 blob 網址，一張約幾 KB：
//            選單的一列只需要這個，解碼後的點陣圖也小
type Kind = 'track' | 'kart';
export type CardSize = 'card' | 'thumb';
interface Listing { tracks: Record<string, string>; karts: Record<string, string> }

const THUMB = { w: 128, h: 88 };
const RETRY_MS = 10_000;

let listing: Promise<Listing | null> | undefined;
function files(): Promise<Listing | null> {
  if (!listing) {
    listing = fetch('/api/cards', { cache: 'no-cache' })
      .then(r => (r.ok ? (r.json() as Promise<Listing>) : Promise.reject(new Error(String(r.status)))))
      .catch(() => { setTimeout(() => { listing = undefined; }, RETRY_MS); return null; }); // 伺服器還沒好：過一會兒再問，不是「沒有圖」
  }
  return listing;
}

const made = new Map<string, Promise<string | null>>();

/** 賽道卡。預設 'card'：給賽道紀錄頁，一張最多約 320 px 寬。 */
export const trackCard = (track: string, size: CardSize = 'card'): Promise<string | null> => card('track', track, size);
/** 車的圖。預設 'thumb'：約 64 px 高的小圖。 */
export const kartCard = (kart: number, size: CardSize = 'thumb'): Promise<string | null> => card('kart', String(kart), size);

function card(kind: Kind, id: string, size: CardSize): Promise<string | null> {
  const key = `${kind}:${id}:${size}`;
  let picture = made.get(key);
  if (!picture) {
    picture = files().then(async list => {
      if (!list) { made.delete(key); return null; }
      const v = (kind === 'track' ? list.tracks : list.karts)[id];
      if (!v) return null;
      const src = `/api/cards/${kind}/${encodeURIComponent(id)}?v=${v}`;
      if (size === 'card') return src;
      try { return await thumb(src, kind === 'kart'); } catch { made.delete(key); return null; }
    });
    made.set(key, picture);
  }
  return picture;
}

// 縮圖一張接一張做：一次開出幾十張小圖不會讓頁面卡一下。
let queue: Promise<unknown> = Promise.resolve();
function thumb(src: string, trim: boolean): Promise<string> {
  const run = queue.then(() => shrink(src, trim));
  queue = run.catch(() => undefined);
  return run;
}

async function shrink(src: string, trim: boolean): Promise<string> {
  const res = await fetch(src);
  if (!res.ok) throw new Error(String(res.status));
  const bitmap = await createImageBitmap(await res.blob());
  try {
    const box = trim ? opaqueBox(bitmap) : { x: 0, y: 0, w: bitmap.width, h: bitmap.height };
    const scale = Math.min(THUMB.w / box.w, THUMB.h / box.h, 1);
    const out = document.createElement('canvas');
    out.width = Math.max(1, Math.round(box.w * scale)); out.height = Math.max(1, Math.round(box.h * scale));
    out.getContext('2d')!.drawImage(bitmap, box.x, box.y, box.w, box.h, 0, 0, out.width, out.height);
    const blob = await new Promise<Blob | null>(done => out.toBlob(done, 'image/webp', 0.9));
    out.width = out.height = 0;
    if (!blob) throw new Error('toBlob');
    return URL.createObjectURL(blob);
  } finally { bitmap.close(); }
}

/** 不透明的部分的外框（車卡四周是透明的），留 4 px 邊。 */
function opaqueBox(bitmap: ImageBitmap): { x: number; y: number; w: number; h: number } {
  const probe = document.createElement('canvas');
  probe.width = bitmap.width; probe.height = bitmap.height;
  const ctx = probe.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(bitmap, 0, 0);
  const { data, width, height } = ctx.getImageData(0, 0, probe.width, probe.height);
  probe.width = probe.height = 0;
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3]! <= 8) continue;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; y1 = y;
    }
  }
  if (x1 < 0) return { x: 0, y: 0, w: width, h: height };
  const pad = 4, x = Math.max(0, x0 - pad), y = Math.max(0, y0 - pad);
  return { x, y, w: Math.min(width, x1 + 1 + pad) - x, h: Math.min(height, y1 + 1 + pad) - y };
}
