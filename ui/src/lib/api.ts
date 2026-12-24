// Quaver — 浏览器侧 API 封装（全部走同源 /api 中继 → Typhoeus-Go sidecar）
// 响应信封：{code:0,msg:"ok",data:...}；错误 {code:-1,msg:...} + HTTP 状态。
import { escHtml } from "./html.ts";

export { escHtml } from "./html.ts";

import { vipBadgeHtml } from "./vip.ts";
import { getFallbackSort } from "./prefs";
import { musicCacheSeed } from "./music-cache";
import { cfg, cfgSet } from "./config";
import { missingTiersOf } from "./songtiers";
import { isJsonObject, jsonNumber, jsonString, type JsonValue } from "./json-value";
import type { Song } from "../player";

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export const api = async <T = any>(path: string, init?: RequestInit): Promise<T> => {
  const r = await fetch("/api" + path, init);
  let j: JsonValue = null;

  try {
    j = await r.json();
  } catch {
    throw new ApiError(r.status, `HTTP ${r.status} ${path}`);
  }

  const code = isJsonObject(j) ? j.code : undefined;
  const msg = isJsonObject(j) ? j.msg : undefined;

  if (!r.ok || jsonNumber(code, Number.NaN) !== 0 && jsonNumber(code, Number.NaN) !== Number.NaN) {
    throw new ApiError(r.status, jsonString(msg, `HTTP ${r.status} ${path}`));
  }

  // SAFETY: 中继信封固定为 {code,msg,data}；data 的形状由调用点的泛型 T 声明（各端点的契约）。
  return (isJsonObject(j) ? j.data : null) as T;
};

export const postJson = <T = any>(path: string, body: JsonValue): Promise<T> =>
  api<T>(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export const songArtists = (s: Partial<Song> | null | undefined) => (s?.singer ?? []).map((x) => x.name).join(" / ");

/** 歌单写接口（PlaylistDetailWrite）的 songType 与读接口 Song.type 不是同一套枚举：
 *  普通歌曲读侧 type=1，写侧是 0 —— 发错枚举时上游 retCode=0、result.dirId=0，
 *  即「静默成功但什么都没发生」（实测 like/unlike 变成空操作，歌单不动、无从察觉）。
 *
 *  自 Typhoeus-go 对齐上游 PR 306 起，**读侧→写侧转换收口在 Go SDK 参数构造处**
 *  （modules.ToSonglistWriteType：0/1→0；5/111/112/113 原样；其余→1，
 *  依据 Android 20.9.0.8 parser.d.d / newfolderprotocol.d.c 两阶段映射）。
 *  渲染层所有 /api 写调用一律发**读侧 Song.type 原值**，别在这里再转一次。 */

// —— 展示名/副标题 ——
// 上游的 Song.name 只是**主名**，版本后缀（Studio Live / (Half-acoustic Ver.) / Live On MTV…）
// 挂在 title 上（= name + 后缀，实测：name「半梦」/ title「半梦 (Studio Live)」）。列表只读 name 的话，
// 同一首歌的不同版本在界面上长得一模一样 —— 故展示一律走 songTitle()。
// subtitle 是另一回事：它是「《小时代》电影主题曲」这类一句话说明，与 title 上的括号后缀不重叠，
// 展示时作为标题行的次级文本追加（见 songs.ts 的 .rt-sub）。
/** 剥掉 search 接口 highlight=true 漏进任意字符串字段的 <em> 标签 */
export const stripEm = (s: string | number | null | undefined) => String(s ?? "").replace(/<\/?em>/gi, "");

/** 歌曲展示名：title 优先（= 主名 + 版本后缀），退化到 name */
export function songTitle(s: Pick<Song, "name" | "title"> | null | undefined): string {
  const name = stripEm(s?.name).trim();
  const title = stripEm(s?.title).trim();

  return title || name;
}

/** 歌曲副标题（歌曲说明，可为空） */
export const songSubtitle = (s: Pick<Song, "subtitle"> | null | undefined) => stripEm(s?.subtitle).trim();

/** 歌曲分享链接（QQ 音乐网页版详情页，与官方「复制链接」同格式） */
export const songShareUrl = (mid: string) =>
  `https://y.qq.com/n/ryqq/songDetail/${encodeURIComponent(String(mid ?? ""))}`;

/** 写剪贴板：优先异步 Clipboard API；非安全上下文/权限被拒时回落 execCommand。 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);

      return true;
    }
  } catch { /* 继续走回落 */ }

  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;top:-1000px;opacity:0";
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();

    return ok;
  } catch {
    return false;
  }
}

// 本地封面版本表：同 id 原地换图（手动导入/重抽）时 URL 恒定会让 **一切按 URL 缓存的层**
// 挂在旧图上 —— <img>/背景（no-store 救了网络层，救不了内存）、tint 的取色缓存、
// tint 自身的 coverPic 空转判据。导入成功即 bump，URL 带 ?v= 自然穿透全部缓存。
const localCoverVer = new Map<string, number>();
const cloudCoverVer = new Map<string, number>();

export function bumpLocalCover(id: string): void {
  localCoverVer.set(id, (localCoverVer.get(id) ?? 0) + 1);
}

export const localCoverPath = (id: string) =>
  `/api/local/cover/${id}` + (localCoverVer.get(id) ? `?v=${localCoverVer.get(id)}` : "");

export function bumpCloudCover(key: string): void {
  cloudCoverVer.set(key, (cloudCoverVer.get(key) ?? 0) + 1);
}

export const cloudCoverPath = (key: string) =>
  `/api/cloud/cover/${encodeURIComponent(key)}` + (cloudCoverVer.get(key) ? `?v=${cloudCoverVer.get(key)}` : "");

export const coverUrl = (s: any, size = 300) => {
  // 微云条目：刮削/手动导入的封面和条目元数据一起存在 sidecar 的云盘目录。
  if (s?.cloud) return s.cloud.hasCover ? cloudCoverPath(s.cloud.key) : "";

  // 本地/NAS 曲目：封面走同源 /api/local/cover/<id>（hasCover 指纹随 Song 走，
  // 没封面回空串 —— 行渲染/正在播放页对空串都有占位）
  if (s?.local) return s.local.hasCover ? localCoverPath(s.local.id) : "";
  const pmid: string = s.album?.pmid ?? "";
  const base = pmid ? pmid.split("_")[0] : (s.album?.mid ?? "");

  return base ? `https://y.gtimg.cn/music/photo_new/T002R${size}x${size}M000${base}.jpg` : "";
};

/** QQ 音乐专辑封面 CDN 的现行档位（高 → 低）。1000/1080/2000 实测都是 404，
 *  1500 是最高档；并非每张专辑都有全部档位，正在播放页大图按此链逐级回落。 */
export const QQ_COVER_SIZES = [1500, 1200, 800, 500, 300, 150, 90] as const;

/** 同一封面的候选 URL（高 → 低）。本地/微云封面只有一个 URL，去重后仍是单元素。 */
export function coverUrlCandidates(s: any): string[] {
  const urls: string[] = [];

  for (const size of QQ_COVER_SIZES) {
    const url = coverUrl(s, size);

    if (url && !urls.includes(url)) urls.push(url);
  }

  return urls;
}

// 上游 picUrl 常是 http，https 同域可用则升级
export const upPic = (u?: string) => (u ?? "").replace(/^http:/, "https:");

export const fmtTime = (sec: number) => {
  if (!isFinite(sec)) return "0:00";
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60);

  return `${m}:${String(s).padStart(2, "0")}`;
};

// 身份徽章（侧栏/我的页共用）：会员只展示最高档（超级会员 > 豪华绿钻 > 绿钻），
// 音乐人（IsSinger 认证）独立一枚蓝色徽章；非音乐人不展示。
// 配色约定：绿=豪华绿钻/绿钻，橙=超级会员，蓝=音乐人（.badge.green/.orange/.blue）。
export function identityBadges(me: any, vip: any): string {
  const badges: string[] = [];
  badges.push(vipBadgeHtml(vip));

  if (me?.base_info?.is_singer) badges.push(`<i class="badge blue">音乐人</i>`);

  return badges.join("");
}

// 音质档位 = Typhoeus TierId（vendor/Typhoeus-go/typhoeus/quality.go；后端按会员门控+回退协商）
// 旧整数表（128/320/flac → file_type）随 /song/urls 直连路径保留兼容，播放主链路已走 /stream/*。
// 顺序对齐后端 tierTable 的 rank 升序；96ogg/192ogg 是 OGG 低阶档（流畅 96 / HQ 192，对应
// 上游 O400·O4M0 / O600·O6M0），只有 OGG 加密孪生、无 mp3 形态。
export const QUALITIES = {
  "96ogg": "流畅音质 (OGG)",
  "128": "标准音质",
  "192ogg": "高品质 HQ (OGG 192)",
  "320": "高品质 HQ",
  "320ogg": "高品质 HQ (OGG)",
  flac: "无损 SQ",
  "640ogg": "无损 SQ (OGG)",
  atmos2: "臻品音质 2.0",
  atmos51: "臻品全景声 5.1",
  atmos71: "臻品全景声 7.1",
  master: "臻品母带",
} as const;

export type Quality = keyof typeof QUALITIES;

/** 音质档位全集（运行时校验用）：QUALITIES 的键。 */
export const QUALITY_IDS: Quality[] = Object.keys(QUALITIES).flatMap((id) => (isQualityId(id) ? [id] : []));

/** 运行时判档位 id（QUALITIES 的键）。 */
export function isQualityId(id: string): id is Quality {
  return Object.prototype.hasOwnProperty.call(QUALITIES, id);
}

// 默认音质存在 quaver.conf 的 [Quality] DefaultQuality（96ogg｜128｜192ogg｜320｜320ogg｜flac｜640ogg｜atmos2｜atmos51｜atmos71｜master）
// 表必须与后端 tierTable 全量对齐（getQuality 白名单 + 播放条菜单兜底数据源）：
// 设置页列表是动态的（/stream/tiers all_tiers），点了一个表里没有的档，syncQ 回读会落到权限内最高档。
export function getQuality(): Quality {
  const q = cfg("Quality.DefaultQuality", "");

  if (q && isQualityId(q)) return clampQuality(q);

  return maxQuality() ?? "master";
}

export function setQuality(q: Quality) {
  cfgSet({ "Quality.DefaultQuality": q });
}

// —— 播放条音质切换：会话级覆盖（不写入 localStorage；重启回到设置页默认）。
//    选择永远带 Fallback（auto_downgrade）：高档不可及就沿回退链降到最优可播档，绝不 403 卡死播放链路。
let sessionQuality: Quality | null = null;
export const getSessionQuality = () => sessionQuality;
export const setSessionQuality = (q: Quality | null) => { sessionQuality = q; };

/** 当前生效档位：播放条会话选择 > 设置页默认 */
export const effectiveQuality = (): Quality => sessionQuality ?? getQuality();

/** 档位短标签（播放条音质胶囊用） */
export const QUALITY_SHORT = {
  "96ogg": "流畅·Ogg", "128": "标准", "192ogg": "HQ192·Ogg", "320": "HQ",
  "320ogg": "HQ·Ogg", flac: "SQ", "640ogg": "SQ·Ogg",
  atmos2: "臻品", atmos51: "全景", atmos71: "全景7.1", master: "母带",
} satisfies Record<Quality, string>;

/** 任意字符串档位 id → 短标签（表外返回空串，调用方保留兜底文案）。 */
export const qualityShortOf = (id: string): string =>
  Object.entries(QUALITY_SHORT).find(([key]) => key === id)?.[1] ?? "";

// —— 单曲档位存在性（播放条音质选择器隐藏无源档）——
// 判定逻辑与 size_new 位置语义在 lib/songtiers.ts（零依赖纯模块，verify-songtiers 有真单测）；
// 这里只做档位全集的对接。
export function songMissingTiers(song: Pick<Song, "file"> | null | undefined): Set<Quality> | null {
  const missing = missingTiersOf(QUALITY_IDS, song?.file);

  if (missing === null) return null;

  return new Set([...missing].flatMap((id) => (isQualityId(id) ? [id] : [])));
}

// —— Typhoeus 播放流：resolve 协商（会员门控 403 / 加密档 451 / 回退降级 degraded）→ token 中继 ——
interface StreamResolved { token: string; path: string; tier: string; tier_label: string; degraded: boolean; mime: string; size: number; cached?: boolean }

interface StreamTierView { id: string; label: string; rank: number; hi_res: boolean; locked?: boolean; requires?: number }

interface StreamTiers { membership: number; membership_label: string; tiers: StreamTierView[]; all_tiers: StreamTierView[]; max: string | null }

let tiersCache: StreamTiers | null = null;

/** 当前账号可及的最高档位；档位表未到时为 null。 */
function maxQuality(): Quality | null {
  const max = tiersCache?.max;

  return max && isQualityId(max) ? max : null;
}

/** 超过当前权限的档位落到权限内最高档（显式选择的低档保持不变）。 */
function clampQuality(q: Quality): Quality {
  const max = maxQuality();
  const tiers = tiersCache?.all_tiers;

  if (!max || !tiers) return q;

  const rankOf = (id: string) => tiers.find((t) => t.id === id)?.rank;
  const qRank = rankOf(q);
  const maxRank = rankOf(max);

  return qRank !== undefined && maxRank !== undefined && qRank > maxRank ? max : q;
}

/** 旧配置的 Auto（或已无权限的档位）落到当前权限最高档，并写回配置。 */
function adoptDefaultQuality(t: StreamTiers): void {
  const max = t.max && isQualityId(t.max) ? t.max : null;

  if (!max) return;

  const q = cfg("Quality.DefaultQuality", "");
  const locked = !!t.all_tiers.find((x) => x.id === q)?.locked;

  if (!isQualityId(q) || locked) cfgSet({ "Quality.DefaultQuality": max });
}

export async function getStreamTiers(force = false): Promise<StreamTiers> {
  if (!tiersCache || force) {
    tiersCache = await api<StreamTiers>("/stream/tiers");
    adoptDefaultQuality(tiersCache);
  }

  return tiersCache;
}

export const invalidateStreamTiers = () => (tiersCache = null);

// 最近一次「已应用」协商结果（播放条音质徽章数据源；由 player 在真正挂到 audio.src 时写入，
// 预加载命中但未播放的不算）
export interface LastStream { tier: string; label: string; degraded: boolean }

let lastStream: LastStream | null = null;
export const getLastStream = () => lastStream;
export const setLastStream = (s: LastStream | null) => { lastStream = s; };

/** 账号边界（登录 / 退出登录）：清掉本会话音质覆盖与档位缓存，
 *  并重新拉取当前账号权限的档位表，把默认音质重置为权限内最高档。 */
export async function resetQualityForAccount(): Promise<void> {
  setSessionQuality(null);
  setLastStream(null);
  tiersCache = null;
  cfgSet({ "Quality.DefaultQuality": "Auto" });

  try {
    const t = await getStreamTiers(true);
    const max = t.max && isQualityId(t.max) ? t.max : null;

    if (max) cfgSet({ "Quality.DefaultQuality": max });
  } catch { /* 档位表拉不到：保留 Auto，下次拉档位仍会落到权限内最高档 */ }
}

export interface StreamResult extends LastStream {
  url: string;
  /** 上游声明的容器/编码（"audio/ogg" 等）。仅作解码器选择提示，不参与播放。 */
  mime?: string;
}

const RESOLVE_TIMEOUT_MS = 12000; // 上游取链+嗅探偶发挂起：超时报错，让 UI 出可重试的错误态而不是永久转圈

async function postResolve(body: { mid: string; media_mid: string; tier: string; auto: boolean; deprioritize: string[]; duration_ms: number; cache_seed?: string }): Promise<StreamResolved> {
  try {
    return await api<StreamResolved>("/stream/resolve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(RESOLVE_TIMEOUT_MS),
    });
  } catch (e: any) {
    if (e instanceof DOMException && (e.name === "TimeoutError" || e.name === "AbortError")) {
      throw new ApiError(408, "取链超时（上游无响应），请重试或换音质");
    }

    throw e;
  }
}

async function postWeiyunResolve(
  body: { mid: string; tier: string; duration_ms: number; cache_seed?: string; cloud_file_id: string },
  name: string,
): Promise<StreamResolved> {
  try {
    const query = name ? `?name=${encodeURIComponent(name)}` : "";

    return await api<StreamResolved>("/stream/resolve" + query, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(RESOLVE_TIMEOUT_MS),
    });
  } catch (e: any) {
    if (e instanceof DOMException && (e.name === "TimeoutError" || e.name === "AbortError")) {
      throw new ApiError(408, "微云取链超时，请重试");
    }

    throw e;
  }
}

/** 曲长提示（毫秒）：后端版权闸门的限速按「≈3× 实时码率」推算（见
 *  vendor/Typhoeus-go/server/stream_guard.go）。interval 缺失时给 0，后端退到
 *  「整曲全速下载 ≥2 分钟」的兜底限速 —— 只影响限速倍率，不影响能否播放。 */
function durationHintMs(song: any): number {
  const sec = Number(song?.interval ?? 0);

  return sec > 0 && sec < 86_400 ? Math.round(sec * 1000) : 0;
}

function decodeWeiyunFileId(directUrl: string): string {
  try {
    const u = new URL(directUrl, location.origin);

    return u.pathname.startsWith("/api/weiyun/music/")
      ? decodeURIComponent(u.pathname.slice("/api/weiyun/music/".length))
      : "";
  } catch {
    return "";
  }
}

/** 微云直链的 name 查询参数就是原始文件名（含 [aq]/质量后缀），取链时显式带上，
 *  不能只依赖下载票据缓存：票据可能先由另一条中继建立，那时并不总有文件名。 */
function decodeWeiyunFileName(directUrl: string): string {
  try {
    return new URL(directUrl, location.origin).searchParams.get("name") ?? "";
  } catch {
    return "";
  }
}

/** 协商一条可播流：永远带 Fallback（auto_downgrade）——高档被会员/加密/无源挡住时沿回退链
 *  降到最优可播明文档，degraded 标记实际降档；配合播放条音质胶囊（会话级、不持久化）。 */
export async function resolveStreamUrl(song: any, quality: Quality = effectiveQuality()): Promise<StreamResult> {
  if (song?.directUrl && song?.cloud) {
    const cloudFileId = decodeWeiyunFileId(song.directUrl);

    if (cloudFileId) {
      const r = await postWeiyunResolve({
        mid: song.mid, tier: "weiyun", duration_ms: durationHintMs(song),
        cache_seed: musicCacheSeed(), cloud_file_id: cloudFileId,
      }, decodeWeiyunFileName(song.directUrl));

      return {
        url: "/api" + r.path, tier: r.tier, label: r.cached ? "微云缓存" : r.tier_label,
        degraded: r.degraded, mime: r.mime,
      };
    }
  }

  const mediaId: string = song.file?.media_mid ?? song.media_mid ?? song.mid;
  const tier: string = quality;

  // 回退排序开关（设置页）：默认不把「臻品全景声（5.1 / 7.1）」当作优先降档落点（压到链尾兜底）
  const deprioritize = getFallbackSort() === "no-atmos" ? ["atmos51", "atmos71"] : [];

  try {
    const r = await postResolve({ mid: song.mid, media_mid: mediaId, tier, auto: true, deprioritize, duration_ms: durationHintMs(song), cache_seed: musicCacheSeed() });

    return { url: "/api" + r.path, tier: r.tier, label: r.tier_label, degraded: r.degraded, mime: r.mime };
  } catch (e: any) {
    // 目标档本身取不到（会员/加密在 auto 模式已被后端裁剪，走到这里多为无源/网络）→ 兜底标准档
    if (tier !== "128") {
      // auto=true 时后端已经沿整条档位链协商过；明确「无可播档位」就不要再为
      // 128 重发一轮注定失败的请求。兜底匹配/跳曲也因此能提前约一个 RTT。
      if (e instanceof ApiError && /无可播档位/.test(e.message)) throw e;

      const r = await postResolve({ mid: song.mid, media_mid: mediaId, tier: "128", auto: true, deprioritize, duration_ms: durationHintMs(song), cache_seed: musicCacheSeed() });

      return { url: "/api" + r.path, tier: "128", label: "标准音质", degraded: true, mime: r.mime };
    }

    throw e;
  }
}

export async function getPlayUrl(song: any, quality: Quality = effectiveQuality()): Promise<string> {
  return (await resolveStreamUrl(song, quality)).url;
}
