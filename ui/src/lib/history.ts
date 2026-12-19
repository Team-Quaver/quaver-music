// Quaver — 历史播放（本地数据，不是设置）。
//
// 记录在 Quaver Music 内真正播放过的歌曲：在线曲目、无限电台、本地音乐与微云网盘都走
// 同一条记录入口（player 的 playing 事件），按 mid 去重、最近播放排在前面，最多保留
// MAX_HISTORY 首。与红心收藏 / 会话存档同路落 localStorage：一歌一项、键集无界，
// 不进 quaver.conf 的有限项 INI schema。
//
// 存储的是歌曲的「可渲染 + 可重放」瘦身快照（比会话存档更克制）：本地曲保留 local 指纹
// （取流/封面只认 id），网盘曲保留 directUrl 与 cloud 指纹（同源中继 + 导入的封面/歌词），
// 其余只留展示与取链必需字段，避免上游大数组撑爆 localStorage 配额。
import { isJsonArray, isJsonObject, jsonBoolean, jsonNumber, jsonString, type JsonObject, type JsonValue } from "./json-value.ts";
import { SONG_TIER_SIZE_KEYS } from "./songtiers.ts";
import type { CloudSongFingerprint } from "./cloud";
import type { LocalSongFingerprint } from "./local";
import type { Song } from "../player.ts";

/** localStorage 键（「一歌一项」的本地数据，与 lyric-delay / session / loved 同路）。 */
export const HISTORY_KEY = "quaver.playHistory.v1";

/** 历史上限：500 首 × 瘦身快照 ≈ 200KB，远低于 localStorage 配额，也足够翻看。 */
export const MAX_HISTORY = 500;

export interface HistoryEntry {
  song: Song;
  /** 最近一次播放该曲的本地时间戳（毫秒） */
  playedAt: number;
}

type HistoryListener = () => void;

const listeners = new Set<HistoryListener>();

function emitChange() {
  for (const fn of listeners) {
    try { fn(); } catch (e) { console.warn(e); }
  }
}

/** 订阅历史变化（播放器记录新曲 / 清空）。返回退订函数。 */
export function onHistoryChange(fn: HistoryListener): () => void {
  listeners.add(fn);

  return () => { listeners.delete(fn); };
}

/** 歌曲的身份键：mid 已覆盖在线 / local:<id> / weiyun:<fileId> 三类来源。 */
export function historyKeyOf(song: Pick<Song, "mid"> | null | undefined): string {
  return String(song?.mid ?? "").trim();
}

/** 取当前历史里的歌曲列表（最近播放在前；每次返回新解析出的快照，调用方可安全改 _key）。 */
export function getHistorySongs(): Song[] {
  return loadHistory().map((entry) => entry.song);
}

/** 读整个历史。坏档 / 隐私模式 / 结构化校验失败一律回落空表，不阻断播放。 */
export function loadHistory(): HistoryEntry[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);

    if (!raw) return [];
    const parsed: JsonValue = JSON.parse(raw);

    if (!isJsonArray(parsed)) return [];
    const entries: HistoryEntry[] = [];

    for (const item of parsed) {
      if (!isJsonObject(item)) continue;
      const song = parseStoredSong(item.song);

      if (!song) continue;
      entries.push({ song, playedAt: Math.max(0, jsonNumber(item.playedAt)) });
    }

    entries.sort((a, b) => b.playedAt - a.playedAt);

    return entries.slice(0, MAX_HISTORY);
  } catch {
    return [];
  }
}

/** 记录一次播放：按 mid 去重并移到最前（重复播放只刷新时间，不堆重复条目）。
 *  返回是否真的写入了历史；无 mid 或存储不可用时返回 false。 */
export function recordHistorySong(song: Song | null | undefined, at = Date.now()): boolean {
  const slimmed = song ? slimSong(song) : null;
  const key = historyKeyOf(slimmed);

  if (!slimmed || !key) return false;

  const playedAt = Number.isFinite(at) && at > 0 ? at : Date.now();

  const next = [
    { song: slimmed, playedAt },
    ...loadHistory().filter((entry) => historyKeyOf(entry.song) !== key),
  ]
    .sort((a, b) => b.playedAt - a.playedAt)
    .slice(0, MAX_HISTORY);

  if (!persist(next)) return false;
  emitChange();

  return true;
}

/** 清空历史播放。 */
export function clearHistory(): void {
  try { localStorage.removeItem(HISTORY_KEY); } catch { /* 隐私模式 / 配额：没有可清的 */ }

  emitChange();
}

/** 写入并为配额退化兜底：极端情况下逐次减半，保住最近的若干条而不是整份丢失。 */
function persist(entries: HistoryEntry[]): boolean {
  let next = entries;

  while (next.length) {
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(next));

      return true;
    } catch {
      if (next.length === 1) return false;
      next = next.slice(0, Math.max(1, Math.floor(next.length / 2)));
    }
  }

  try {
    localStorage.setItem(HISTORY_KEY, "[]");

    return true;
  } catch {
    return false;
  }
}

/** 歌曲瘦身：与会话存档同口径，只留展示 / 取链 / 本地与网盘指纹需要的字段。 */
export function slimSong(s: Song): Song | null {
  if (!s?.mid) return null;
  const f = s.file;
  const mediaMid = f?.media_mid;

  const keptFile: Song["file"] = f
    ? Object.fromEntries(SONG_TIER_SIZE_KEYS.flatMap((k) => (f[k] === undefined ? [] : [[k, f[k]]])))
    : undefined;

  const file: Song["file"] = mediaMid ? { ...keptFile, media_mid: mediaMid } : keptFile;
  const keepFile = file && Object.keys(file).length ? file : undefined;

  return {
    mid: s.mid,
    id: s.id,
    type: s.type,
    local: s.local,
    directUrl: s.directUrl,
    cloud: s.cloud,
    name: s.name,
    title: s.title,
    subtitle: s.subtitle,
    interval: s.interval,
    _key: s._key,
    file: keepFile,
    singer: (s.singer ?? []).map((x) => ({ mid: x.mid, name: x.name, pmid: x.pmid })),
    album: s.album
      ? { mid: s.album.mid, pmid: s.album.pmid, name: s.album.name }
      : undefined,
  };
}

/** 读档解析：只认「有非空 mid」的歌曲对象，其余（旧档/脏数据）逐条丢弃。 */
function parseStoredFile(value: JsonObject): Song["file"] {
  const sizeNew = isJsonArray(value.size_new)
    ? value.size_new.flatMap((entry) => (jsonNumber(entry, Number.NaN) >= 0 ? [jsonNumber(entry)] : []))
    : undefined;

  const file: NonNullable<Song["file"]> = {
    media_mid: jsonString(value.media_mid) || undefined,
  };

  for (const key of SONG_TIER_SIZE_KEYS) {
    if (key === "size_new") continue;
    const size = jsonNumber(value[key], Number.NaN);

    if (Number.isFinite(size)) file[key] = size;
  }

  if (sizeNew) file.size_new = sizeNew;

  return file;
}

function parseStoredLocal(value: JsonObject): LocalSongFingerprint | undefined {
  const id = jsonString(value.id);

  if (!id) return undefined;

  return {
    id,
    kind: value.kind === "webdav" ? "webdav" : "folder",
    hasCover: jsonBoolean(value.hasCover),
    path: jsonString(value.path),
    sourceName: jsonString(value.sourceName),
    qqMid: jsonString(value.qqMid),
    lyricImport: jsonBoolean(value.lyricImport),
  };
}

function parseStoredCloud(value: JsonObject): CloudSongFingerprint | undefined {
  const key = jsonString(value.key);

  if (!key) return undefined;

  return {
    key,
    hasCover: jsonBoolean(value.hasCover),
    lyricImport: jsonBoolean(value.lyricImport),
    importFormat: jsonString(value.importFormat),
  };
}

function parseStoredSong(value: JsonValue | undefined): Song | null {
  if (!isJsonObject(value)) return null;
  const mid = jsonString(value.mid);

  if (!mid) return null;

  const singer = isJsonArray(value.singer)
    ? value.singer.flatMap((entry) => {
      if (!isJsonObject(entry)) return [];
      const name = jsonString(entry.name);

      return name ? [{ mid: jsonString(entry.mid), name, pmid: jsonString(entry.pmid) }] : [];
    })
    : undefined;

  const album = isJsonObject(value.album)
    ? { mid: jsonString(value.album.mid), pmid: jsonString(value.album.pmid), name: jsonString(value.album.name) }
    : undefined;

  const file = isJsonObject(value.file) ? parseStoredFile(value.file) : undefined;
  const local = isJsonObject(value.local) ? parseStoredLocal(value.local) : undefined;
  const cloud = isJsonObject(value.cloud) ? parseStoredCloud(value.cloud) : undefined;
  const id = jsonNumber(value.id, Number.NaN);
  const type = jsonNumber(value.type, Number.NaN);
  const interval = jsonNumber(value.interval, Number.NaN);
  const directUrl = jsonString(value.directUrl);
  const key = jsonString(value._key);
  const title = jsonString(value.title);
  const subtitle = jsonString(value.subtitle);

  const song: Song = {
    mid,
    name: jsonString(value.name),
  };

  if (Number.isFinite(id)) song.id = id;

  if (Number.isFinite(type)) song.type = type;

  if (title) song.title = title;

  if (subtitle) song.subtitle = subtitle;

  if (singer) song.singer = singer;

  if (album) song.album = album;

  if (file) song.file = file;

  if (Number.isFinite(interval)) song.interval = interval;

  if (key) song._key = key;

  if (local) song.local = local;

  if (directUrl) song.directUrl = directUrl;

  if (cloud) song.cloud = cloud;

  return song;
}
