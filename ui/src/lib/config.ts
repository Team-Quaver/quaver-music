// Quaver — 配置层：quaver.conf（INI）在渲染层的门面。
//
// 桌面端（Electron）走 preload 暴露的 quaverConfig 桥，读写主进程管理的同一份文件；
// 浏览器 dev（无 preload，直接开 vite dev server）回落 localStorage —— 同一套页面脚本两种环境都能跑。
//
// 关键点：配置在启动时一次性读进内存（loadConfig），之后所有 getter 都是**同步**的。
// 所以 main.ts 必须在 applyTheme/applyFonts 之前 await loadConfig()。
// （旧实现直接把 localStorage 当真相来源，打包态每次启动都是新 origin → 设置全丢。）
import { defaultEqState } from "../../electron/audio/eq-config.ts";
import { isJsonObject, jsonString, type JsonValue } from "./json-value.ts";
import type { ConfigChangedPayload } from "../../electron/bridge-types.ts";

/** 拍平的配置表：键为 "Section.Key"，值恒为字符串（与 electron/config.ts 的 schema 对齐）。 */
export type ConfigSnapshot = Record<string, string>;

const LS_KEY = "quaver.conf.v1";

/** 浏览器 dev 没有主进程快照，只能从 UA 判断 Darwin；桌面端真正的默认值来自 electron/config.ts。
 *  三平台统一 CSD（macOS 的 CSD 用系统红绿灯，见 electron/main.ts），这里不再按 UA 分叉。 */
function defaultDecor(): string {
  return "csd";
}

/** 浏览器 dev 没有主进程快照：按 UA 选与 electron/config.ts 一致的出厂后端。
 *  macOS 上 Liino 为实验性，默认 MPV；其余平台默认 Liino。 */
export function defaultBackend(): "MPV" | "Liino" {
  return typeof navigator !== "undefined" && /Macintosh|Mac OS X|iPhone|iPad/.test(navigator.userAgent) ? "MPV" : "Liino";
}

// 与 electron/config.ts 的 SCHEMA 默认值保持一致（浏览器 dev 兜底 / 文件缺键时用；
// 桌面端主进程 readValues() 已补齐全量，这里只是不让两种环境的行为分叉）。改一处要改两处。
const FALLBACK = {
  "Style.Style": "dark",
  "Style.DefaultUIFonts": "Source Han Sans,Microsoft Yahei UI",
  "Style.DefaultLyricsFonts": "Source Han Serif",
  "Style.ShowTranslation": "True",
  "Style.LyricAux": "translation",
  "Style.LyricScale": "1",
  "Style.LyricLayout": "default",
  "Style.Background": "off",
  "Style.BackgroundImage": "",
  "Style.BackgroundFlow": "1",
  "Style.BackgroundBlur": "70",
  "Style.BackgroundRenderer": "quaver",
  "Style.NpBackgroundRenderer": "quaver",
  "Style.Tint": "default",
  "Style.TintColor": "#19c2d8",
  "Style.ControlBar": "bottom",
  "Style.PlaylistMode": "menu",
  "Style.NavOrder": "home,guess,daily,liked,history,playlists,all,local,cloud",
  "Style.NavHidden": "",
  "Style.MenuBlur": "True",
  "Style.Spectrum": "False",
  "Style.SpectrumMode": "bars",
  "Window.Decor": defaultDecor(),
  "Window.CloseAction": "tray",
  "Window.SidebarCollapsed": "False",
  "Window.SidebarWidth": "",
  "Window.QueueWidth": "",
  "Playing.Backend": defaultBackend(),
  "Playing.AudioDevice": "auto",
  "Playing.AdaptiveRate": "False",
  "Playing.AdaptiveRateSwitch": "False",
  "Playing.Fade": "normal",
  "Playing.Volume": "0.8",
  "Playing.Equalizer": JSON.stringify(defaultEqState()),
  "Playing.Muted": "False",
  "Playing.PrevReplay": "True",
  "Playing.InhibitSleep": "True",
  "Playing.ReportListenTime": "True",
  "Playing.MusicCacheLimitMB": "2048",
  "Playing.MusicCacheDir": "",
  "Hotkeys.Global.Toggle": "Ctrl+Alt+P",
  "Hotkeys.Global.Prev": "Ctrl+Alt+Left",
  "Hotkeys.Global.Next": "Ctrl+Alt+Right",
  "Hotkeys.Global.VolUp": "Ctrl+Alt+Up",
  "Hotkeys.Global.VolDown": "Ctrl+Alt+Down",
  "Hotkeys.Focus.Toggle": "Ctrl+P",
  "Hotkeys.Focus.Quit": "Ctrl+Q",
  "Hotkeys.Focus.Prev": "Ctrl+Left",
  "Hotkeys.Focus.Next": "Ctrl+Right",
  "Hotkeys.Focus.VolUp": "Ctrl+Up",
  "Hotkeys.Focus.VolDown": "Ctrl+Down",
  "Quality.DefaultQuality": "master",
  "Quality.FallbackToQMAtmos": "False",
  // [Lyrics] 歌词设置：歌词染色 / 繁简转换 / 在线 TTML 开关 / TTML 数据库地址模板 / 本地 TTML 歌词库目录。
  // TtmlDatabase 与 electron/config.ts 的默认值同源（bikonoo 镜像，%p=平台目录、%s=歌曲 id）。
  "Lyrics.LyricTint": "False",
  "Lyrics.ChineseConvert": "off",
  "Lyrics.OnlineTtml": "True",
  "Lyrics.TtmlDatabase": "https://amlldb.bikonoo.com/%p/%s.ttml",
  "Lyrics.TtmlLibrary": "",
  "Lyrics.MprisLrc": "True",
  // [DesktopLyrics] 桌面歌词覆盖层（判据与 electron/config.ts 的 [DesktopLyrics] 段同规）。
  // X/Y/W/H 由主进程回写，渲染层只读不写；列在这里是为了与 SCHEMA 一一对应，
  // 别让浏览器 dev 与桌面端的取值表分叉。
  "DesktopLyrics.Enabled": "False",
  "DesktopLyrics.Locked": "False",
  "DesktopLyrics.Opacity": "1",
  "DesktopLyrics.Backdrop": "0",
  "DesktopLyrics.Scale": "1",
  "DesktopLyrics.Weight": "400",
  "DesktopLyrics.Font": "Source Han Serif",
  "DesktopLyrics.Border": "1",
  "DesktopLyrics.Shadow": "True",
  "DesktopLyrics.ShadowBlur": "8",
  "DesktopLyrics.ShadowOpacity": "0.45",
  "DesktopLyrics.ShadowX": "0",
  "DesktopLyrics.ShadowY": "2",
  "DesktopLyrics.Mode": "single",
  "DesktopLyrics.SingleCenter": "True",
  "DesktopLyrics.ColorMode": "default",
  "DesktopLyrics.Color": "#ffffff",
  "DesktopLyrics.X": "",
  "DesktopLyrics.Y": "",
  "DesktopLyrics.W": "",
  "DesktopLyrics.H": "",
  // [Security] 只有主进程读（凭证存储走 electron/keyring.ts），渲染层没有对应 getter ——
  // 列在这里只是为了与 SCHEMA 的默认值保持一一对应，别让两种环境的取值表分叉。
  "Security.CredentialStore": "auto",
  "Security.KeyringBackend": "auto",
  // [Sparkle] 只有插件子系统读（src/sparkle/policy.ts 经 prefs 暴露 getter）——
  // 列在这里是为了与 SCHEMA 一一对应，别让浏览器 dev 与桌面端的行为分叉。
  "Sparkle.Blacklist": "",
  "Update.AutoCheck": "True",
  "Update.Channel": "stable",
  "Update.LastNotified": "",
} satisfies ConfigSnapshot;

/** 运行期配置表：键 → 字符串值（FALLBACK 打底，桥/localStorage 覆盖）。 */
const values = new Map<string, string>(Object.entries(FALLBACK));
let info = { dir: "", path: "", bridged: false, writable: true };

const bridge = () => window.quaverConfig;

function saveLocal() {
  try { localStorage.setItem(LS_KEY, JSON.stringify(Object.fromEntries(values))); } catch { /* 隐私模式/配额满：只在本次会话内生效 */ }
}

/** 主进程快照 → 内存表：只收字符串值，其余（坏档/旧版）按缺省回落。 */
function configValues(value: JsonValue | undefined): ConfigSnapshot | null {
  if (!isJsonObject(value)) return null;

  const out: Record<string, string> = {};

  for (const [key, entry] of Object.entries(value)) {
    const text = jsonString(entry, "\u0000");

    if (text !== "\u0000") out[key] = text;
  }

  return out;
}

/** localStorage 里的旧快照：同样是「键 → 字符串」，坏档当空表。 */
function localValues(raw: string | null): ConfigSnapshot {
  if (raw === null) return {};

  try {
    return configValues(JSON.parse(raw)) ?? {};
  } catch {
    return {};
  }
}

/** 整表替换：先回默认值，再叠加载入的快照（缺键仍走默认）。 */
function replaceValues(snapshot: Record<string, string>): void {
  values.clear();

  for (const [key, value] of Object.entries(FALLBACK)) values.set(key, value);

  for (const [key, value] of Object.entries(snapshot)) values.set(key, value);
}

function adopt(reply: { ok: boolean; values?: JsonValue; dir?: string; path?: string; writable?: boolean }): boolean {
  const snapshot = configValues(reply.values);

  if (!reply.ok || snapshot === null) return false;
  replaceValues(snapshot);
  info = { dir: reply.dir ?? "", path: reply.path ?? "", bridged: true, writable: reply.writable !== false };

  return true;
}

// ——— 启动装载（同步）———
// 桌面端：preload 已经用 sendSync 取好了快照（见 electron/preload.cts），这里直接吃。
// 浏览器 dev：没有桥，退回 localStorage（也是同步的）。
// 为什么必须同步：ESM 静态 import 提升 —— player 的实例化、各模块对 cfg() 的读取都发生在
// 任何 await 之前；异步装载会让启动期全部落在默认值上（音量、后端、歌词开关…），
// 那不是「慢一点」，是「读到错的值」。
/**
 * 主进程配置写入后的广播（quaverConfig.onChanged）→ 本窗内存快照跟进。
 * 动机：桌面歌词的开关/穿透会被**另一条路**改写（托盘菜单经主进程直接落盘），
 * 设置页下次渲染读的就是这份内存 —— 不跟进就会显示过期勾选态。
 * 增量合并（广播携带新值），不做整表重载：重载 = 再发一次 IPC + 与本页在途的
 * 防抖写入打架；合并只认「已在快照里的键」，不接收广播投喂的未知键。
 */
function mergeFromBroadcast(payload: ConfigChangedPayload): void {
  if ("all" in payload) { void loadConfig(); return; }

  for (const [k, v] of Object.entries(payload.values)) {
    if (!values.has(k) || values.get(k) === v) continue;
    values.set(k, v);
  }
}

(function boot() {
  const b = bridge();

  if (b?.onChanged) { try { b.onChanged(mergeFromBroadcast); } catch { /* 桥形状不符：只丢广播，不影响读写 */ } }

  if (b?.boot && adopt(b.boot)) return;

  try {
    replaceValues(localValues(localStorage.getItem(LS_KEY)));
  } catch { /* 坏 JSON：用默认值 */ }
})();

/** 重新从磁盘装载（dev 钩子 / 手动刷新用）。启动路径不需要它。 */
export async function loadConfig(): Promise<void> {
  const b = bridge();

  if (b?.all) {
    try {
      const r = await b.all();

      if (adopt(r)) return;
      console.warn("quaver: 配置文件读取失败，保持当前值", r?.error);

      return;
    } catch (e) {
      console.warn("quaver: 配置桥不可用，保持当前值", e);
    }
  }

  replaceValues(localValues(localStorage.getItem(LS_KEY)));
}

/** 读一项（同步）。未配置时返回默认值。 */
export const cfg = (key: string, fallback = ""): string => values.get(key) ?? fallback;

/** 内存先行：只把真正变化的键挑出来（值没变就别产生一次写盘）。 */
function applyPatch(patch: ConfigSnapshot): ConfigSnapshot | null {
  const changed: ConfigSnapshot = {};

  for (const [k, v] of Object.entries(patch)) {
    if (values.get(k) === v) continue;
    values.set(k, v);
    changed[k] = v;
  }

  return Object.keys(changed).length ? changed : null;
}

function flush(patch: ConfigSnapshot) {
  const b = bridge();

  if (b?.set) {
    // 不 await：UI 不该等磁盘。失败只记日志 —— 配置丢一项不影响这次会话的使用。
    void Promise.resolve(b.set(patch)).catch((e: Error | string) => console.warn("quaver: 配置写入失败", e));
  } else {
    saveLocal();
  }
}

/** 写一项或多项：内存立即生效，随即落盘。 */
export function cfgSet(patch: ConfigSnapshot): void {
  const changed = applyPatch(patch);

  if (changed) flush(changed);
}

/** 写盘并等主进程回执（需要拿「应用结果」的项用，例：音乐缓存位置——主进程要把新位置
 *  下发给 sidecar 并搬走已有缓存，界面得显示搬完的现状或失败原因）。
 *  普通设置仍走 cfgSet：不等磁盘。
 *  apply=false 只落盘不下发（换位置失败后的回滚用：sidecar 那边压根没换成，别再搬一趟）。 */
export async function cfgSetAwait(patch: ConfigSnapshot, apply = true): Promise<ConfigApplyResult> {
  const changed = applyPatch(patch);
  const b = bridge();

  if (!changed) return { ok: true };

  if (!b?.set) { saveLocal(); return { ok: true }; }

  try {
    const r = await b.set(changed, apply);

    return { ok: r?.ok !== false, cache: r?.cache ?? null, error: r?.error };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

/** cfgSetAwait 的回执：cache = 主进程下发缓存位置后的现状（其余键为 null）。 */
export interface ConfigApplyResult {
  ok: boolean;
  error?: string;
  cache?: { ok: boolean; dir?: string; items?: number; bytes?: number; error?: string } | null;
}

// 高频项（音量拖拽等）：内存立即生效，落盘合并成一次。关页面时补一次，别把最后一格滚轮吃掉。
let pending: ConfigSnapshot = {};
let timer: number | null = null;

function flushPending() {
  if (timer !== null) { window.clearTimeout(timer); timer = null; }

  const p = pending;
  pending = {};

  if (Object.keys(p).length) flush(p);
}

export function cfgSetSoon(patch: ConfigSnapshot, ms = 250): void {
  const changed = applyPatch(patch);

  if (!changed) return;
  Object.assign(pending, changed);

  if (timer !== null) window.clearTimeout(timer);
  timer = window.setTimeout(flushPending, ms);
}

window.addEventListener("pagehide", flushPending);

document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushPending(); });

/** 配置文件位置（设置页展示用）。bridged=false 表示当前跑在浏览器里。 */
export const configInfo = () => info;

/** 在系统文件管理器里定位 quaver.conf。 */
export async function revealConfig(): Promise<void> {
  await bridge()?.reveal?.();
}

/** 用模板重建配置文件（设置回默认值，凭证文件不动）。调用方负责刷新界面。 */
export async function resetConfig(): Promise<void> {
  const b = bridge();

  if (b?.reset) {
    const r = await b.reset();

    if (r?.ok && r.values) replaceValues(r.values);

    return;
  }

  replaceValues({});
  saveLocal();
}

// dev 钩子：e2e / 调试可直接读写配置。生产构建不含。
// 注意这是**唯一**能改到内存快照的入口 —— 配置在启动时装载一次，往 localStorage 里塞值
// 不会影响当前会话（下次启动才读），改完要 reload 才行。
if (import.meta.env.DEV) {
  window.__cfg = {
    all: () => Object.fromEntries(values),
    get: cfg,
    set: cfgSet,
    info: configInfo,
    reload: loadConfig,
  };
}
