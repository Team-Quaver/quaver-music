// Quaver — 歌曲评论数据层（QQ 音乐 globalComment 域，经 Typhoeus-go sidecar 中继）
//
// 读（匿名可用，上游对歌曲评论开放匿名读）：
//   GET /song/{id}/comments        热评分页（music.globalComment.CommentRead/GetHotCommentList）
//   GET /song/{id}/comments/hot    热评（带 LastCommentSeqNo 游标）
//   GET /song/{id}/comments/new    最新评论分页（GetNewCommentList，LastCommentSeqNo 游标）
//   GET /song/{id}/comments/count  评论总数（CommentCountSrv/GetCmCount → response.count/count_view）
//   GET /comment/replies           某条评论的完整回复串（GetReplyCommentList，LastCommentSeqNo 游标）
//
// 列表接口附带的 SubComments 只是预览（通常 1 条、无发布时间/被回复人），不能当完整回复串用。
// 写（需登录，后端带登录守卫 + 过期刷新 + 重试）：
//   POST /song/{id}/comments       发表评论 / 回复（Content + RepliedCmId）
//   POST /comment/praise           点赞 / 取消点赞（旧 H5 praise fcgi，cmd=1/2）
//   POST /comment/delete          删除自己的评论
//
// 评论对象始终是「歌曲」（BizType=1 / BizSubType=2）：歌单 / 专辑 / 歌手 / 我喜欢 / 每日三十首
// 等入口右键的都是具体歌曲行，NP 页评论的也是当前歌曲。本地 / 微云曲目没有 QQ 数字 song_id，
// resolveSongId 返回 null，调用方据此提示「暂无在线评论」而不是发一个必失败的请求。
//
// 上游回包是「未知形状」的外部 JSON：解析统一收口在本文件（normalizeComment / parsePage /
// toCount），对上游字段只做防御性读值，不向上层泄漏 original 结构。
import { api, postJson, upPic } from "./api";
import type { JsonObject } from "./json-value";
import { player } from "../player";

/** 一条评论（已把上游 PascalCase 归一为前端使用的形状；子评论同型递归）。 */
export interface CommentItem {
  /** 评论 ID（点赞 / 回复 / 删除都用它，上游 CmId，形如 "1!xxxx"） */
  id: string;
  /** 序号游标（翻页 LastCommentSeqNo 用） */
  seqNo: string;
  nick: string;
  avatar: string;
  encryptUin: string;
  content: string;
  /** 发布时间（秒级时间戳） */
  time: number;
  praiseNum: number;
  replyCnt: number;
  /** 当前账号是否已点赞 */
  praised: boolean;
  /** 是否为当前账号自己的评论（可删除） */
  isSelf: boolean;
  /** 被回复人昵称（子评论展示「回复 @xxx」；顶级评论为空串） */
  replyTo: string;
  /** 子评论（列表接口只给预览；完整回复串由 fetchCommentReplies 补齐） */
  sub: CommentItem[];
}

export interface CommentPage {
  comments: CommentItem[];
  hasMore: boolean;
  total: number;
  /** 本页最后一条的 SeqNo，作为下一页游标；无评论时回退入参游标 */
  lastSeq: string;
}

export interface CommentCount {
  /** 评论总数（数字；拿不到为 0） */
  count: number;
  /** NP 角标文案：>99 显示 99+，否则数字本身 */
  badge: string;
  /** 上游面向展示的缩写（如 "10w+"），弹窗标题等宽场景可用；可能为空 */
  view: string;
}

const PAGE_SIZE = 20;

/** 单条评论的回复分页大小（GetReplyCommentList）；移动端一次也就看几条，别一次拉太多。 */
export const REPLY_PAGE_SIZE = 10;

/** 计数缓存新鲜期：NP 角标是高频小请求，切歌来回不重复打上游；写评论后强制刷新。 */
const COUNT_TTL_MS = 5 * 60_000;

/** 上游值 → 数字（NaN/缺失回落默认值）。边界取值，参数按外部 JSON 处理。 */
const toNum = (v: any, d = 0): number => {
  const n = Number(v);

  return Number.isFinite(n) ? n : d;
};

/** 上游布尔常用 0/1，也兼容 true/false。 */
const isTrue = (v: any): boolean => v === true || toNum(v) !== 0;

/** 解析歌曲的数字 song_id：行对象自带优先，否则回落 player 的红心预载回填（专辑曲目等缺 id）。 */
export function resolveSongId(song: any): number | null {
  if (!song?.mid) return null;

  const ref = player.resolveSongRef(song);

  if (ref?.id) return ref.id;
  const id = toNum(song.id, 0);

  return id > 0 ? id : null;
}

/** 回复目标昵称：RepliedComments[0].Nick（QQ 的回复串是扁平的，靠这个字段标「回复 @谁」）。 */
function replyTarget(raw: any): string {
  const list = Array.isArray(raw?.RepliedComments) ? raw.RepliedComments : [];

  for (const r of list) {
    const nick = String(r?.Nick ?? "").trim();

    if (nick) return nick;
  }

  return "";
}

/** 上游单条评论 → 前端形状。字段一律防御性读取；无 CmId 视为无效丢弃。 */
function normalizeComment(raw: any): CommentItem | null {
  const r = raw ?? {};
  const id = String(r.CmId ?? "");

  if (!id) return null;

  const subRaw = Array.isArray(r.SubComments) ? r.SubComments : [];
  const sub: CommentItem[] = [];

  for (const child of subRaw) {
    const c = normalizeComment(child);

    if (c) sub.push(c);
  }

  return {
    id,
    seqNo: String(r.SeqNo ?? ""),
    nick: String(r.Nick ?? "QQ音乐用户"),
    avatar: upPic(String(r.Avatar ?? "")),
    encryptUin: String(r.EncryptUin ?? ""),
    content: String(r.Content ?? ""),
    time: toNum(r.PubTime),
    praiseNum: toNum(r.PraiseNum),
    replyCnt: toNum(r.ReplyCnt),
    praised: isTrue(r.IsPraised),
    isSelf: isTrue(r.IsSelf),
    replyTo: replyTarget(r),
    sub,
  };
}

/**
 * 热评 / 最新列表的 data 同形：CommentList.{Comments,HasMore,Total} + 顶层 TotalCmNum
 * （全曲评论总数）。回复列表（GetReplyCommentList）只有 CommentList.Total 是回复数，
 * 顶层 TotalCmNum 恒为 0（续页 CommentList.Total 也会报 0），不能跨接口拿它兜底。
 */
function parsePage(data: any, fallbackSeq: string, fallbackTotal?: number | string): CommentPage {
  const d = data ?? {};
  const cl = d.CommentList ?? {};
  const rawList = Array.isArray(cl.Comments) ? cl.Comments : [];
  const comments: CommentItem[] = [];

  for (const raw of rawList) {
    const c = normalizeComment(raw);

    if (c) comments.push(c);
  }

  const lastSeq = comments.length ? comments[comments.length - 1].seqNo : fallbackSeq;

  return {
    comments,
    hasMore: isTrue(cl.HasMore),
    total: toNum(cl.Total ?? fallbackTotal),
    lastSeq,
  };
}

/** 热评（第一页通常就是热门排序；后续页带上一页最后一条 SeqNo 走游标）。 */
export async function fetchHotComments(
  songId: number,
  page = 1,
  num = PAGE_SIZE,
  lastSeq = "",
): Promise<CommentPage> {
  const q = new URLSearchParams({ page: String(page), num: String(num), last_seq: lastSeq });
  const d = await api(`/song/${songId}/comments/hot?${q.toString()}`);

  return parsePage(d, lastSeq, d?.TotalCmNum);
}

/** 最新评论；lastSeq 为上一页最后一条 SeqNo（首页传空串）。 */
export async function fetchNewComments(
  songId: number,
  page = 1,
  num = PAGE_SIZE,
  lastSeq = "",
): Promise<CommentPage> {
  const q = new URLSearchParams({ page: String(page), num: String(num), last_seq: lastSeq });
  const d = await api(`/song/${songId}/comments/new?${q.toString()}`);

  return parsePage(d, lastSeq, d?.TotalCmNum);
}

/**
 * 某条评论的完整回复列表（GetReplyCommentList）。
 *
 * 热评 / 最新列表里的 `SubComments` 只是预览（通常 1 条，且没有发布时间），
 * 手机端看到的整串回复要单独拉。page 从 1 开始；续页靠 lastSeq（上一页最后一条
 * SeqNo），首页传空串。`total` 只认回复接口自己的 CommentList.Total：上游首页给
 * 回复总数、带游标的续页实测报 0，调用方需要缓存首页的 total 来判断还有没有。
 */
export async function fetchCommentReplies(
  rootId: string,
  page = 1,
  lastSeq = "",
): Promise<CommentPage> {
  const q = new URLSearchParams({
    root_cm_id: rootId,
    page: String(page),
    num: String(REPLY_PAGE_SIZE),
    last_seq: lastSeq,
  });

  const d = await api(`/comment/replies?${q.toString()}`);

  // 回复接口的顶层 TotalCmNum 是歌曲评论域字段（实测恒为 0），不能当回复数兜底。
  return parsePage(d, lastSeq);
}

/** 角标文案：超过 99 条显示 99+（需求口径），否则显示数字。 */
export function commentBadge(count: number): string {
  return count > 99 ? "99+" : String(count);
}

const countCache = new Map<number, { count: number; view: string; at: number }>();
const countFlight = new Map<number, Promise<CommentCount>>();

/** 计数接口 data → { count, badge, view }；response 层缺失时退回顶层 count。 */
function toCount(data: any): CommentCount {
  const d = data ?? {};
  const resp = d.response ?? d;
  const count = toNum(resp.count);
  const view = String(resp.count_view ?? "");

  return { count, badge: commentBadge(count), view };
}

function cachedCount(songId: number): CommentCount | null {
  const c = countCache.get(songId);

  if (!c) return null;

  return { count: c.count, badge: commentBadge(c.count), view: c.view };
}

/** 评论总数（带会话缓存 + 并发合流）。force=true 强制回源（发评论 / 删评论后校准）。 */
export async function fetchCommentCount(songId: number, force = false): Promise<CommentCount> {
  const cached = countCache.get(songId);

  if (!force && cached && Date.now() - cached.at < COUNT_TTL_MS) {
    return { count: cached.count, badge: commentBadge(cached.count), view: cached.view };
  }

  const flying = countFlight.get(songId);

  if (flying && !force) return flying;

  const task = (async () => {
    const d = await api(`/song/${songId}/comments/count`);
    const cc = toCount(d);

    countCache.set(songId, { count: cc.count, view: cc.view, at: Date.now() });

    return cc;
  })();

  countFlight.set(songId, task);

  try {
    return await task;
  } finally {
    countFlight.delete(songId);
  }
}

/** 只读取缓存里的计数（NP 切歌时先同步画旧值 / 空，不触发请求）；无缓存返回 null。 */
export function peekCommentCount(songId: number): CommentCount | null {
  return cachedCount(songId);
}

/** 发表评论；replyCmId 非空 = 回复某条评论。返回上游 data（含 AddedCmId / SubCode / Msg）。
 *  CGI code=0 但业务 SubCode 非 0（评论过频 / 需验证码 VerifyUrl 等）也算失败，抛出带提示的错误。 */
export async function addComment(songId: number, content: string, replyCmId?: string): Promise<any> {
  const body: JsonObject = { content };

  if (replyCmId) body.reply_cm_id = replyCmId;

  const r = await postJson(`/song/${songId}/comments`, body);
  const sub = toNum(r?.SubCode ?? r?.subcode ?? 0);

  if (sub !== 0) {
    const msg = String(r?.Msg ?? r?.msg ?? "").trim() || `评论发送失败（code ${sub}）`;
    const err: Error & { verifyUrl?: string } = new Error(msg);
    const verifyUrl = String(r?.VerifyUrl ?? r?.verify_url ?? "");

    if (verifyUrl) err.verifyUrl = verifyUrl;
    throw err;
  }

  return r;
}

/** 取出 addComment 抛出的 VerifyUrl（评论过频 / 需验证码时由上游返回）；没有返回空串。 */
export function commentVerifyUrl(e: any): string {
  if (!(e instanceof Error) || !("verifyUrl" in e)) return "";

  return String(e.verifyUrl ?? "");
}

/** 点赞 / 取消点赞。praise=true 点赞；失败由调用方做乐观回滚。 */
export async function setCommentPraise(commentId: string, praise: boolean): Promise<void> {
  await postJson("/comment/praise", { comment_id: commentId, praise });
}

/** 删除自己的评论。 */
export async function deleteComment(commentId: string): Promise<void> {
  await postJson("/comment/delete", { comment_id: commentId });
}

/** 评论时间：1 分钟内「刚刚」，24 小时内相对时间，昨天 / 日期兜底。 */
export function formatCommentTime(ts: number): string {
  if (!ts) return "";

  const diff = Date.now() / 1000 - ts;

  if (diff < 60) return "刚刚";

  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;

  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;

  if (diff < 86400 * 2) return "昨天";

  const d = new Date(ts * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const md = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

  return d.getFullYear() === new Date().getFullYear() ? md : `${d.getFullYear()}-${md}`;
}
