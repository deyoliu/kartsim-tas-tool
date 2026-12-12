// 取代遊戲啟動流程（startup-resources.ts loadStartupResources）裡 TAS 用不到的部分：
// 資源來源選擇、帳號登入、車手註冊、Ready 畫面。保留的步驟和原流程一樣：讀資源索引、解析資源庫、
// 建車庫目錄、把資源庫裝進 app.assets、之後 app.startRace(selection) 走遊戲自己的開賽。
// 整份車庫目錄要讀遍所有車的參數檔（約 20 個資料包），所以目錄只收我們要的一台車和一個角色。
import { loadLegacyResourceBundle } from '@client/resources/legacy-adapter';
import { Sw } from '@client/generated/library.js';
import { Ny } from '@client/generated/timeattack.js';

export interface BootOptions { track: string; vehicle: number; character: number }
export interface BootInfo {
  track: string; vehicle: number; character: number;
  kart: { itemId: number; title: string; path: string; engineGrade?: number; systemKey?: string };
  characterEntry: { itemId: number; title: string; path: string; internalId: string };
  mapPath: string;
}
type Log = (message: string) => void;

const silent = () => new Proxy({}, { get: (_t, key) => (key === 'racePlaylistLoad' || key === 'then' ? undefined : () => undefined) });

export async function boot(app: any, options: BootOptions, log: Log): Promise<BootInfo> {
  const generation = app.assets.beginGeneration();
  log('讀取資源索引');
  const bundle = await loadLegacyResourceBundle('p3553');
  const library: any = await (Sw as any).load(bundle.sources, undefined, bundle.archiveIndexes);
  if (library.files.length === 0) throw new Error(library.errors[0] ?? '沒有成功讀取任何資源文件');
  log(`資源庫 ${library.files.length} 個檔案`);

  // 車庫目錄只留一台車、一個角色（其他類別照舊）；目錄的組裝仍是遊戲的 loadTimeAttackGarageCatalog。
  const definitions = library.itemTableGarageDefinitions.bind(library) as () => Promise<Array<{ kind: string; itemId: number }>>;
  library.itemTableGarageDefinitions = async () => (await definitions()).filter(d =>
    d.kind === 'kart' ? d.itemId === options.vehicle : d.kind === 'character' ? d.itemId === options.character : true);
  const catalog = await library.timeAttackGarageCatalog();
  const kart = catalog.karts.find((k: any) => k.itemId === options.vehicle);
  const character = catalog.characters.find((c: any) => c.itemId === options.character);
  if (!kart) throw new Error(`車庫目錄沒有車 ${options.vehicle}`);
  if (!character) throw new Error(`車庫目錄沒有角色 ${options.character}`);
  const maps: Array<{ path: string; internalId: string }> = await library.mapCatalog();
  const folder = options.track.replace(/_rvs$/i, '');
  // KartSim's rebuilt tracks (resources/xyy-tracks.ts) mount at track_<id>/track.1s, not track_/<id>/track.1s: those are found by their id.
  const forward = maps.find(m => m.path.toLowerCase() === `track_/${folder}/track.1s`.toLowerCase())
    ?? maps.find(m => m.internalId.toLowerCase() === folder.toLowerCase());
  const reversed = forward && folder !== options.track ? library.findSibling(forward.path, ['track_rvs.1s']) : undefined;
  const map: { path: string } | undefined = folder === options.track ? forward : reversed && { path: reversed.virtualPath };
  if (!map) throw new Error(`地圖目錄沒有 ${options.track}（${maps.length} 張）`);
  log(`車 ${kart.title} ${kart.path}；角色 ${character.title} ${character.path}；地圖 ${map.path}`);

  app.assets.install(library, bundle);
  const profile = app.userProfile;
  profile.equipment = { ...profile.equipment, itemIds: { ...profile.equipment.itemIds, 1: options.character, 3: options.vehicle } };
  app.userProfile = profile;
  app.timeAttackReadyOptions = { ...app.timeAttackReadyOptions, showGhost: false };

  // 音訊：使用者只要音效（引擎、甩尾、氮氣…），不要背景音樂，所以 BGM 放空殼；介面音效（倒數等）照遊戲啟動流程載入
  // （app/startup-resources.ts prepareStartupReady）。音量由 driver.setAudio 走遊戲的音量設定。
  const context = new AudioContext();
  app.audio.context = context;
  app.audio.bgm = silent();
  app.audio.bgmTrackId = options.track;
  try { app.audio.interfaceAudio = await (Ny as any).load(library, context); }
  catch (error) { log(`介面音效沒有載入：${(error as Error)?.message ?? error}`); app.audio.interfaceAudio = silent(); }
  app.session.selection = {
    vehiclePath: kart.path, vehicleItemId: kart.itemId, vehicleSystemKey: kart.systemKey,
    characterPath: character.path, characterItemId: character.itemId, mapPath: map.path, trackId: options.track,
  };
  app.session.vehicleTitle = kart.title;
  if (!app.assets.isCurrent(generation)) throw new Error('資源世代已變更');
  const info: BootInfo = {
    track: options.track, vehicle: options.vehicle, character: options.character,
    kart: { itemId: kart.itemId, title: kart.title, path: kart.path, engineGrade: kart.engineGrade, systemKey: kart.systemKey },
    characterEntry: { itemId: character.itemId, title: character.title, path: character.path, internalId: character.internalId },
    mapPath: map.path,
  };
  app.shell.enterReady(); // 狀態機從 Booting 進到 Ready（不建 Ready 畫面）
  log('開賽');
  await app.startRace(app.session.selection);
  app.hud.finishLoading();
  log('比賽資源就緒');
  return info;
}
