// Quaver — 自建歌单数据层（右键菜单「加入歌单」/「从歌单删除」用）
//
// 读：GET /user/created-songlists（PlaylistBaseRead，一次全量）
// 写：POST /songlist/{dirid}/songs · DELETE /songlist/{dirid}/songs（PlaylistDetailWrite）
//     POST /songlist/create · POST /songlist/rename · DELETE /songlist/{dirid}（PlaylistBaseWrite）
//
// 关键约定（实测得来，别想当然）：
//  1. **dirid ≠ disstid**。写操作要 dirid（自建歌单的「目录 ID」，从 created-songlists 或
//     歌单详情的 info.dirid 拿）；读详情用 disstid（= info.id）。两者混用会静默改错歌单。
//  2. song_type 一律发**读侧 Song.type 原值**：写侧枚举转换收口在 Go SDK
//     （modules.ToSonglistWriteType，上游 PR 306 的两阶段映射）。渲染层再做偏移
//     = 双重转换，上游 retCode=0 但歌单毫无变化（静默空操作）。
//  3. tid 传歌单的 tid（= 列表里的 id）；不知道就 0，上游多数情况容得下。
//  4. dirid=201 是「我喜欢」，与行内红心是同一份数据，故不列进「加入歌单」菜单。
import { api, postJson } from "./api";
import { getCachedSonglist, noteSonglistRename, noteSonglistWrite } from "./songlist-detail";

export interface MyPlaylist {
  /** disstid / tid（歌单详情页路由与写接口的 tid 用它） */
  id: number;
  /** 目录 ID（写接口的 dirid 用它） */
  dirid: number;
  title: string;
  picurl?: string;
  songnum?: number;
}

interface CreatedPlaylistWire {
  id?: number | string;
  dirid?: number | string;
  title?: string;
  picurl?: string;
  bigpic_url?: string;
  songnum?: number | string;
}

const LOVED_DIRID = 201;

let items: MyPlaylist[] | null = null; // null = 尚未加载
let inflight: Promise<MyPlaylist[]> | null = null;
let loadSeq = 0; // 最新发起的回源才可写缓存（force 可能跨过仍在飞的旧请求）

// 自建歌单增删变更订阅：新建/删除成功后广播，侧栏与歌单集合页据此立即重建
// （侧栏 sidebarCreated 与集合页网格各有一份本地状态，且变更可能从任一入口发起）。
const listeners = new Set<() => void>();

/** 订阅自建歌单变更（新建/删除成功后触发）。返回退订函数。 */
export function onMySonglistsChange(fn: () => void): () => void {
  listeners.add(fn);

  return () => { listeners.delete(fn); };
}

function emitMySonglistsChange() {
  for (const fn of [...listeners]) {
    try { fn(); } catch (e) { console.warn("my songlists listener failed", e); }
  }
}

export const mySonglists = (): MyPlaylist[] => items ?? [];
export const isMySonglistsLoaded = () => items !== null;

/** 拉取自建歌单（默认吃缓存；force=true 回源）。失败抛错且不清空已有缓存。 */
export async function loadMySonglists(force = false): Promise<MyPlaylist[]> {
  if (items && !force) return items;

  // force 不能复用可能早于写请求发出的旧 flight；普通读取仍合流
  if (inflight && !force) return inflight;

  const seq = ++loadSeq;

  const task = (async () => {
    const d: { playlists?: CreatedPlaylistWire[] } = await api("/user/created-songlists");

    return (d.playlists ?? [])
      .filter((p) => Number(p?.dirid) !== LOVED_DIRID && p?.dirid)
      .map((p) => ({
        id: Number(p.id),
        dirid: Number(p.dirid),
        title: String(p.title ?? "歌单"),
        picurl: p.picurl || p.bigpic_url || "",
        songnum: Number(p.songnum ?? 0),
      }));
  })();

  inflight = task;

  try {
    const next = await task;

    // 只有最新一轮回源能写缓存；更早的旧 flight 晚到也不能覆盖新结果
    if (seq === loadSeq) items = next;

    return next;
  } finally {
    if (inflight === task) inflight = null;
  }
}

/** 写接口需要的歌曲引用；缺 song_id 就没法写（部分上下文不带数字 id） */
function songRef(song: any) {
  if (!song?.id) throw new Error("这首歌缺少 song_id，无法写入歌单");

  return { song_id: Number(song.id), song_type: Number(song.type ?? 1) };
}

/** 写接口的统一收口：SDK 把上游结果压成 bool（`retCode==0` → True；
 *  异常码 **80092** → False，即「确凿失败」：歌单不属于当前账号 / 歌曲状态不允许写入）。
 *  文档口径下 add/del 的 True 很宽容（歌已存在、歌本就不在，都算 True），
 *  所以**只有 False 要当失败抛出来** —— 否则「歌其实没进歌单」会静默显示成「已加入」，
 *  正是本仓库最怕的那类静默空操作。 */
function assertAccepted(r: { ok?: boolean } | null, what: string): void {
  if (r?.ok === true) return;
  throw new Error(`${what}未被上游接受（80092：歌单不属于当前账号，或歌曲状态不允许写入）`);
}

/** 加入歌单（成功即把该歌单计数 +1，供侧栏/菜单展示） */
export async function addSongToSonglist(target: MyPlaylist, song: any): Promise<void> {
  const ref = songRef(song);
  const r = await postJson<{ ok: boolean }>(`/songlist/${target.dirid}/songs`, { ...ref, tid: target.id || 0 });
  assertAccepted(r, "加入歌单");
  const hit = mySonglists().find((x) => x.dirid === target.dirid);

  if (hit) hit.songnum = Number(hit.songnum ?? 0) + 1;
  // 乐观跟进歌单详情缓存并排一次增量回源（打开中的该歌单页即时上屏；love-song-reload 同款）
  noteSonglistWrite(target.id, String(song.mid ?? ""), true, song);
}

/** 从歌单移除（dirid/tid 见文件头约定 1） */
export async function removeSongFromSonglist(
  target: { dirid: number; tid?: number },
  song: any,
): Promise<void> {
  const ref = songRef(song);

  const r = await api<{ ok: boolean }>(`/songlist/${target.dirid}/songs`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...ref, tid: target.tid ?? 0 }),
  });

  assertAccepted(r, "从歌单删除");
  const hit = mySonglists().find((x) => x.dirid === target.dirid);

  if (hit && Number(hit.songnum ?? 0) > 0) hit.songnum = Number(hit.songnum) - 1;

  // 没拿不到 tid（个别调用方只带 dirid）就没法对上详情缓存，只跳过跟进，写本身已生效
  if (target.tid) noteSonglistWrite(target.tid, String(song.mid ?? ""), false, song);
}

// 开发/自动化测试钩子（生产构建里 vite define 会剔除，同 player.ts 的 __quaverPlayer）。
// 类型导出给 scripts/test-globals.d.ts 引用：scripts 工程经 verify 脚本间接 import 本模块，
// 全局 Window 合并要求两处声明逐字同型。
export interface QuaverSonglistsBridge {
  addSongToSonglist: typeof addSongToSonglist;
  removeSongFromSonglist: typeof removeSongFromSonglist;
  reorderSonglist: typeof reorderSonglist;
  mySonglists: typeof mySonglists;
  getCachedSonglist: typeof getCachedSonglist;
}

declare global { interface Window { __quaverSonglists?: QuaverSonglistsBridge } }

if (import.meta.env?.DEV) {
  window.__quaverSonglists = { addSongToSonglist, removeSongFromSonglist, reorderSonglist, mySonglists, getCachedSonglist };
}

/** 歌单全量重排序（POST /songlist/{dirid}/order → SeqSonglist）。
 *  ordered 必须是该歌单**全部**歌曲的新顺序（读侧对象数组，song_type 发原值）——
 *  上游对部分提交照样回成功但会打乱未提交歌曲的顺序，所以这里只收整单。
 *  成功后不做乐观缓存改写：整单顺序的读侧滞后与增删同族，由调用方
 *  （songlist-detail.noteSonglistOrder）负责乐观跟进 + 回源对账。 */
export async function reorderSonglist(
  target: { dirid: number; tid?: number },
  ordered: any[],
): Promise<void> {
  if (!Number(target?.dirid)) throw new Error("缺少歌单 dirid，无法重排");

  if (!ordered.length) throw new Error("重排列表为空：必须提交歌单全部歌曲");

  const songs = ordered.map((s) => {
    if (!s?.id) throw new Error("有歌曲缺少 song_id，无法重排");

    return { song_id: Number(s.id), song_type: Number(s.type ?? 1) };
  });

  const r = await postJson<{ ok: boolean }>(`/songlist/${target.dirid}/order`, { tid: target.tid ?? 0, songs });

  assertAccepted(r, "歌单重排");
}

/** 删除整个自建歌单（PlaylistBaseWrite DelPlaylist）。走的是 DELETE /songlist/{dirid}
 *  —— **没有** /songs 后缀，与上面的按歌移除是两条路由。dirid 缺失就无从下手，
 *  静默吞掉等于「看起来删了其实没删」。成功后把本地缓存里的该歌单摘掉
 *  （侧栏条目数据在 shell 侧另有一份，由调用方经回调自行摘除）。 */
export async function deleteSonglist(target: { dirid: number; title?: string }): Promise<void> {
  if (!Number(target?.dirid)) throw new Error("缺少歌单 dirid，无法删除");
  const r = await api<{ ok: boolean }>(`/songlist/${target.dirid}`, { method: "DELETE" });
  assertAccepted(r, "删除歌单");

  if (items) items = items.filter((x) => x.dirid !== Number(target.dirid));
  emitMySonglistsChange();
}

/** 新建自建歌单（POST /songlist/create → PlaylistBaseWrite AddPlaylist）。
 *
 * 上游 AddPlaylist **只接受歌单名**（dirName），重名不会失败、服务端自动加时间戳；
 * QQMusicApi 与 Typhoeus-Go 都没有封面/标签/简介等歌单资料写 CGI，故这里只提交名称，
 * 不臆造上游不支持的字段。成功后强制回源刷新本地缓存（新歌单的 picurl/songnum 与
 * 服务端可能调整过的最终定名都以 created-songlists 列表为准），并回传 result 基本信息。 */
export async function createSonglist(
  name: string,
): Promise<{ id: number; dirid: number; name: string }> {
  const trimmed = String(name ?? "").trim();

  if (!trimmed) throw new Error("歌单名称不能为空");

  const r = await postJson<{ ok?: boolean; id?: number | string; dirid?: number | string; name?: string }>(
    "/songlist/create",
    { name: trimmed },
  );

  if (r?.ok !== true) throw new Error("新建歌单未被上游接受");

  const created = {
    id: Number(r.id) || 0,
    dirid: Number(r.dirid) || 0,
    name: String(r.name || trimmed),
  };

  // 回源校准：创建响应只给 tid/dirId/dirName，缺列表展示用的 picurl/songnum；
  // 刷新失败不影响「歌单已建成」这一事实，此时把已知的新条目并入本地缓存再广播，
  // 不能照发刷新前的旧列表（否则侧栏会把「已创建」显示成没有新歌单）。
  await loadMySonglists(true).catch(() => {});

  if (created.dirid && items && !items.some((x) => x.dirid === created.dirid)) {
    items = [...items, { id: created.id, dirid: created.dirid, title: created.name, picurl: "", songnum: 0 }];
  }

  if (items) emitMySonglistsChange();

  return created;
}

/** 重命名自建歌单（POST /songlist/rename → PlaylistBaseWrite EditPlaylist）。
 *
 *  只提交 tid + name：服务端先按当前账号自建清单核对普通歌单，再读回当前简介/封面/标签/
 *  可见性原样回送，只替换名称并写后读回确认（见 vendor/Typhoeus-go/qqmusic/modules/songlist.go）。
 *  成功后强制回源刷新本地缓存（以服务端读回的正名为准），并同步已打开的歌单详情标题。 */
export async function renameSonglist(
  target: { id: number; dirid?: number; title?: string },
  name: string,
): Promise<{ tid: number; name: string }> {
  const tid = Number(target?.id);

  if (!Number(tid)) throw new Error("缺少歌单 id，无法重命名");
  const trimmed = String(name ?? "").trim();

  if (!trimmed) throw new Error("歌单名称不能为空");

  if ([...trimmed].length > 20) throw new Error("歌单名称最长 20 个字");

  const r = await postJson<{ ok?: boolean; tid?: number | string; dirid?: number | string; name?: string; verified?: boolean }>(
    "/songlist/rename",
    { tid, name: trimmed },
  );

  if (r?.ok !== true) throw new Error("重命名歌单未被上游接受");
  const finalName = String(r.name || trimmed);
  const dirid = Number(r.dirid) || Number(target.dirid) || 0;

  // 回源校准：服务端可能修正名称；刷新失败不影响写已生效的事实，手动补本地缓存。
  const reloaded = await loadMySonglists(true).then(() => true, () => false);

  // id 是 tid（disstid）命名空间，dirid 是目录 ID 命名空间（两者不同，见文件头）；
  // 两者都已知时必须同时命中，不能拿一个 ID 当另一个的回退，也不能用 OR 撞到别的歌单。
  const hit = items?.find((x) => x.id === tid && (!dirid || x.dirid === dirid));

  if (hit) hit.title = finalName;

  noteSonglistRename(tid, finalName);

  // 回源失败且没命中目标条目时不要广播旧列表（旧名会推回侧栏）
  if (reloaded || hit) emitMySonglistsChange();

  return { tid: Number(r.tid) || tid, name: finalName };
}
