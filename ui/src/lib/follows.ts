// Quaver — 「关注歌手」在线数据层（歌手页按钮 / 个人信息浮窗 / 关注歌手页共用的单一真相）
//
// 读：GET /user/followed-singers（分页，num=100）—— 后端没有「是否已关注某歌手」字段，
//     关注态只能靠这份列表判断；全量拉进内存缓存，三处入口共用同一份，避免
//     「浮窗计数与歌手页按钮不一致」这类双源打架。
// 写：POST /singer/{mid}/follow · DELETE /singer/{mid}/follow
//     与 favs.ts 同策略：先乐观改本地并广播，服务端失败再回滚。
import { api } from "./api.ts";

export interface FollowedSinger {
  mid: string;
  name: string;
  pic?: string;
}

interface FollowedSingersPage {
  singers?: FollowedSinger[];
  hasmore?: boolean;
}

const PAGE_SIZE = 100;
const MAX_PAGES = 5; // 至多 500 条：超出记截断标记，界面计数显示 N+ 而不是冒充精确总数

let items: FollowedSinger[] | null = null; // null = 尚未加载（区别于「已加载但为空」）
let truncated = false; // 上次拉全是否停在 5 页上限（最后一页上游仍报 hasmore）
let inflight: Promise<FollowedSinger[]> | null = null; // 并发合流：多视图同时首屏只打一轮上游
let gen = 0; // 账号代际：reset 后晚到的在途回包不得把旧账号列表写回缓存
const listeners = new Set<() => void>();

/** 订阅关注歌手变更（拉全、增删、回滚后触发）。返回退订函数。 */
export function onFollowedSingersChange(fn: () => void): () => void {
  listeners.add(fn);

  return () => { listeners.delete(fn); };
}

function emit() {
  for (const fn of Array.from(listeners)) {
    try { fn(); } catch (e) { console.warn("follows listener failed", e); }
  }
}

/** 下线边界：清账号态关注歌手缓存，登出时与 resetFavSonglists 一并调用。 */
export function resetFollowedSingers(): void {
  gen++;
  items = null;
  truncated = false;
  inflight = null;
  emit();
}

/** 当前缓存的关注歌手（未加载过时为空数组；要保证拿到数据请先 await loadFollowedSingers） */
export const followedSingers = (): FollowedSinger[] => items ?? [];

/** 是否已成功拉到过一轮（区分「尚未加载/加载失败」与「已加载但为空」） */
export const isFollowedSingersLoaded = (): boolean => items !== null;

/** 当前缓存是否被 MAX_PAGES 截断（true 时长度只是下限，计数展示应加 +） */
export const isFollowedSingersTruncated = (): boolean => truncated;

export const isFollowed = (mid: string): boolean =>
  followedSingers().some((x) => x.mid === String(mid));

async function fetchAllPages(): Promise<{ list: FollowedSinger[]; cut: boolean }> {
  const list: FollowedSinger[] = [];
  const seen = new Set<string>();
  let cut = false;

  for (let page = 1; page <= MAX_PAGES; page++) {
    const d = await api<FollowedSingersPage>(`/user/followed-singers?page=${page}&num=${PAGE_SIZE}`);
    const batch = d?.singers ?? [];

    // 跨页也按 mid 去重：拉取途中上游关注顺序变动时，相邻页可能把同一人推重
    for (const s of batch) {
      const mid = String(s?.mid ?? "");

      if (!mid || seen.has(mid)) continue;
      seen.add(mid);
      list.push({ mid, name: String(s.name ?? ""), pic: s.pic });
    }

    if (!batch.length || !d?.hasmore) break;

    if (page === MAX_PAGES) cut = true;
  }

  return { list, cut };
}

/** 拉取关注的歌手（默认走缓存；force=true 强制回源）。失败抛错且不清空已有缓存。 */
export async function loadFollowedSingers(force = false): Promise<FollowedSinger[]> {
  if (items && !force) return items;

  if (inflight) return inflight;
  const g = gen;

  const task = fetchAllPages().then(({ list: next, cut }) => {
    if (g !== gen) return items ?? [];

    const prev = items;

    // 写后会 force 回源校准：内容（含截断态）没变就别广播，否则列表与按钮会被无谓重画
    const changed = cut !== truncated
      || !prev
      || prev.length !== next.length
      || next.some((x, i) => {
        const y = prev[i];

        return !y || x.mid !== y.mid || x.name !== y.name || x.pic !== y.pic;
      });

    items = next;
    truncated = cut;

    if (changed) emit();

    return next;
  });

  inflight = task;

  try {
    return await task;
  } finally {
    // reset 后可能已起了新一轮拉取，旧任务的收尾不能清掉新任务的 inflight
    if (inflight === task) inflight = null;
  }
}

/** 关注/取消关注一个歌手。返回操作后的关注态；服务端失败会回滚并抛出。 */
export async function toggleFollowSinger(singer: FollowedSinger): Promise<boolean> {
  const mid = String(singer?.mid ?? "");

  if (!mid) throw new Error("缺少歌手 mid");

  // 首次调用前先建立基线：否则「已关注」会被误判成「未关注」而重复关注。
  // 基线拉不到仍放行写请求，由写接口给出真实错误（与 favs 同口径）。
  if (items === null) await loadFollowedSingers().catch(() => {});

  const g = gen;
  const prev = items; // 快照保留 null：基线没拉到时若失败，回滚也不能伪装成「已加载且为空」
  const base = prev ?? [];
  const had = isFollowed(mid);
  const target: FollowedSinger = { mid, name: String(singer.name ?? ""), pic: singer.pic };

  items = had
    ? base.filter((x) => x.mid !== mid)
    : [target, ...base];
  emit(); // 乐观更新：按钮、浮窗计数与列表同一帧切换

  try {
    await api(`/singer/${encodeURIComponent(mid)}/follow`, { method: had ? "DELETE" : "POST" });
    // 回源校准真实顺序与他端并发改动；失败不打断当前交互
    void loadFollowedSingers(true).catch(() => {});

    return !had;
  } catch (e) {
    if (g === gen) {
      items = prev;
      emit();
    }

    throw e;
  }
}
