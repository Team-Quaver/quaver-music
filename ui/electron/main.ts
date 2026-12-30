// Quaver — Electron 主进程（ESM）
// 起一个进程内 vite preview（dist/ + /api 中继插件），窗口加载 http://127.0.0.1:<port>
// frame:false：无原生标题栏——窗口右上角平铺三个窗口按钮（min/max/close），经 preload IPC 接管。
import { app, BrowserWindow, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, session, Tray, nativeImage, nativeTheme, safeStorage, shell } from "electron";
import type { MenuItemConstructorOptions } from "electron";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { appendFileSync, existsSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
// 音频引擎：Linux/Windows 默认 Liino、macOS 默认 mpv；库不可 dlopen 时回落 mpv；
// QUAVER_AUDIO_BACKEND 仍可顶掉启动选择（见 audio/backend.ts）。
// 窗口 URL 确定后 init（两边都需要 baseUrl 绝对化 /api/stream 中继地址）。
import {
  audioExternalPids, bootAudioEngine, getAudioEngine, setAudioAdaptiveRate, setAudioAdaptiveRateSwitch, shutdownAudioEngine,
} from "./audio/backend.ts";
// 配置文件（quaver.conf）与跨平台目录规则：路径单一真相，渲染层与 sidecar 都对齐这一份
import { cacheDir, configDir, configFile, defaultBackend, defaultDecor, ensureConfigDir, logFile, musicCacheDir, readValues, resetConfig, WEIYUN_LEGACY_NAME, WEIYUN_STORE_NAME, writeValues } from "./config.ts";
// 自定义背景图（默认主题）：路径只认 quaver.conf 里那一条，图片本体由 /api/bg 交给界面
// （dev/preview 走 src/relay.ts、打包态走 native-server.ts，同一个 backgroundResponse）
import { BG_DIALOG_EXTENSIONS, backgroundInfo, backgroundMime } from "./background.ts";
import { revealTarget } from "./local/library.ts";
// 桌面歌词：透明置顶覆盖层窗口的生命周期 + IPC 中转（平台口径见 desktop-lyrics-core.ts 头）
import { DesktopLyricsController } from "./desktop-lyrics.ts";
// 系统深浅色探测（Linux 桌面各自的真相来源，见模块头）：「跟随系统」要靠它才真的跟得上；
// macOS 的菜单栏深浅、Windows 的任务栏/通知区域深浅（都是托盘图用的**外壳**判据）也在这里
// ——三者是不同的问题，别混
import { readMacShellTheme, readSystemTheme, readWindowsShellTheme, watchMacShellTheme, watchSystemTheme, watchWindowsShellTheme } from "./systheme.ts";
// 托盘图标：尺寸口径 + 明暗两份素材的映射（纯逻辑，见模块头）
import { trayIconPath, trayIconSize } from "./tray-icon.ts";
// 托盘菜单的曲目标题行：成型 + 按显示列宽截断（纯逻辑，见模块头 —— 原生菜单不折行，长歌名会撑宽菜单）
import { trayTitleLine } from "./tray-title.ts";
// 启动闪屏：sidecar/服务端就绪前的空窗期由它顶着（模块头有完整时序说明）
import { dismissSplash, loadSplash, sealSplashHistory } from "./splash.ts";
// 应用页面的 CSP：主进程给本机 origin 的响应统一贴头（策略文本与理由见 csp.ts 模块头）
import { installAppCsp } from "./csp.ts";
import { installStreamGuard } from "./stream-guard.ts";
// stdout/stderr 断管护栏：读端消失后的 EPIPE 不许升级成异常（否则 log → console → log 无限递归）
import { installStdioGuard, writeConsole } from "./stdio-guard.ts";
// Linux 桌面集成（<app_id>.desktop 身份文件 + hicolor 图标）：各桌面/门户按 app_id 反查
// 桌面文件取图标，AppImage 裸跑没人代劳，打包态必须自己装（模块头有完整链路说明）；
// 开发态不自装、只清掉历史开发态条目（removeDevManagedDesktopEntry），免得污染启动器
import { DESKTOP_ID, installLinuxDesktopIntegration, quoteExecPath, removeDevManagedDesktopEntry } from "./linux-desktop.ts";
// 全局热键（win/mac = Electron globalShortcut；Linux = XDG 门户 GlobalShortcuts，见模块头）
import { createGlobalHotkeys, GLOBAL_CONF_KEYS } from "./global-hotkeys.ts";
// 应用自更新（GitHub Releases 代理 / 流式下载 / AppImage 原位替换 / deb·rpm 交 xdg-open）
import { setupUpdaterIPC } from "./update.ts";
// 凭证的密钥环存取（系统密钥管理器 + credential.enc 密文）与 sidecar 交接信封
import {
  CredentialStore, credentialSummary, decodeHandoff, decodeWeiyunHandoff, drainLines, encodeHandoff,
  type SidecarCredential, type WeiyunAuth,
  encodeWeiyunHandoff, evaluateKeyring, pickPasswordStore,
} from "./keyring.ts";
import { getSparkleHostVersionError } from "./sparkle-version.ts";
// Linux MPRIS：主进程内直接挂 D-Bus，不再 spawn 外部 daemon。
import { createMprisBridge, type MprisBridge, type MprisCommand, type MprisLoop } from "./mpris.ts";
// 注意：vite 不能在顶层 import——实测其在 Electron 主进程有副作用，会让 app.whenReady() 永不兑现。
// 只在 createWindow 里动态 import()。

const __dirname = dirname(fileURLToPath(import.meta.url));
const UI_ROOT = resolve(__dirname, "..");
const DIST = join(UI_ROOT, "dist");

// package.json 元数据（description 等给桌面集成用）：Electron 的 app 对象没有 getDescription（实测 44），
// 直接读一份 —— 打包态命中 asar 内的 package.json，开发态命中 ui/package.json，同一份元数据。
import { createRequire } from "node:module";

const PKG_META = createRequire(import.meta.url)("../package.json");

// ——— stdout/stderr 断管护栏 ———
// 必须尽早安装：启动早期任何一条 console 写都不能把进程带进异常路径（issue #43）。
const stdio = installStdioGuard();

// ——— 配置根目录 ———
// Linux ~/.config/quaver-music ｜ Windows %AppData%/Quaver Music ｜ macOS Application Support。
// 必须在任何 app.getPath("userData") 之前落定：AppImage 每次挂载点都不同，不把 userData 钉死，
// Chromium 的 localStorage/IndexedDB/Cache 目录就会跟着漂（设置「保不住」的另一半原因）。
const CONFIG_DIR = configDir();
let configDirOk = true;

try {
  ensureConfigDir();
  app.setPath("userData", CONFIG_DIR);
} catch (e) {
  configDirOk = false;
  writeConsole(stdio, "error", `[quaver] 配置目录不可用，回退 Electron 默认 userData: ${String(e)}`);
}

// 打包态 asar 不可写，日志落配置目录；配置目录不可用则退回 Electron 默认 userData。
// 开发态维持 ui/electron-dev.log（relay.ts 也读这个）。
const LOG = app.isPackaged
  ? (configDirOk ? logFile() : join(app.getPath("userData"), "electron-dev.log"))
  : join(UI_ROOT, "electron-dev.log");

// 日志单一上限 50MiB：超过就整档换成 .old（不保留半份，避免截断点掉进 UTF-8 中间）。
const LOG_MAX_BYTES = 50 * 1024 * 1024;

const log = (...a: unknown[]) => {
  // 日志参数可能是任意值（含字符串原语）：String() 对两者都给同一份文本，无需先分辨类型。
  const s = a.map((x) => String(x)).join(" ");

  try {
    try {
      if (statSync(LOG).size >= LOG_MAX_BYTES) {
        try { unlinkSync(`${LOG}.old`); } catch {}

        renameSync(LOG, `${LOG}.old`);
      }
    } catch {} // 文件不存在就是首启，交给 append 建档

    appendFileSync(LOG, s + "\n");
  } catch {}

  // 落盘是主路径；console 只是附加输出，断管 / 同步抛错都不能升级成异常（issue #43）。
  writeConsole(stdio, "log", s);
};

// ——— Crotchet 调试模式 ———
// QUAVER_CROTCHET=1 打开（值为纯数字时同时充当调试端口，如 QUAVER_CROTCHET=9300 ≙ =1 + 端口 9300）：
//   ① 前后端日志一条流水线：渲染层 console（含未捕获异常）、preload 错误、渲染进程崩溃
//      全部并入 electron-dev.log —— 主进程与 sidecar（[sidecar] 前缀）本来就在这份文件里；
//   ② 本地安装 Sparkle 插件跳过 5 秒警告弹窗（开关经 config-sync 快照下发渲染层）；
//   ③ 开 Chromium remote-debugging-port，Chrome Inspect / chrome://inspect 可连上做性能评估。
// appendSwitch 必须在 app ready 之前：Chromium 只在初始化时读一次，晚了就是空操作。
const crotchetRaw = String(process.env.QUAVER_CROTCHET ?? "").trim().toLowerCase();
const CROTCHET = crotchetRaw !== "" && crotchetRaw !== "0" && crotchetRaw !== "false";

const CROTCHET_DEBUG_PORT = /^[0-9]+$/.test(crotchetRaw) && Number(crotchetRaw) > 0
  ? Number(crotchetRaw)
  : (CROTCHET ? 9222 : null);

if (CROTCHET_DEBUG_PORT) app.commandLine.appendSwitch("remote-debugging-port", String(CROTCHET_DEBUG_PORT));

if (CROTCHET) log("[crotchet] 调试模式已开启", CROTCHET_DEBUG_PORT ? `(inspect: http://127.0.0.1:${CROTCHET_DEBUG_PORT})` : "", `日志: ${LOG}`);

// Sparkle 插件目录（第三方插件安装根）：QUAVER_SPARKLE_DIR 优先（开发调试），
// 否则配置目录下 plugins/。native-server（文件服务）与 quaver:sparkle IPC 共用这一份。
const SPARKLE_PLUGINS_ROOT = String(process.env.QUAVER_SPARKLE_DIR ?? "").trim() || join(CONFIG_DIR, "plugins");
const SPARKLE_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

// ——— Sparkle 安全模式（干净载入）———
// QUAVER_REDFLAG=1：只加载随宿主打包的预装插件，第三方插件全部禁用。加载侧的闸口在
// 渲染层（src/sparkle/policy.ts，开关随 config-sync 快照下发，见 preload.cts）；主进程同时
// 把「安装 / 添加本地插件」的入口一并上锁 —— 安全模式下装新插件没有意义（装完也不会被加载）。
const redflagRaw = String(process.env.QUAVER_REDFLAG ?? "").trim().toLowerCase();
const REDFLAG = redflagRaw !== "" && redflagRaw !== "0" && redflagRaw !== "false";

if (REDFLAG) log("[sparkle] 安全模式（QUAVER_REDFLAG=1）：仅加载预装插件，第三方插件全部禁用");

const sparkleHostVersion = () => String(app.getVersion() || PKG_META.version || "0.0.0");

/** 渲染层传来的 Sparkle 条目元数据（market 索引与本地手装共用这一个形状）。 */
interface SparkleMeta {
  id?: string;
  name?: string;
  version?: string;
  minHostVersion?: string;
  allowBeta?: boolean;
  author?: string;
  description?: string;
  category?: string;
  source?: string;
  download?: string;
  hash?: string;
}

/** 安装前的最终门禁：渲染层提示只是体验优化，真正的版本限制必须在主进程执行。 */
const sparkleHostVersionError = (meta: SparkleMeta | null | undefined) => getSparkleHostVersionError(sparkleHostVersion(), meta?.minHostVersion, meta?.allowBeta);

// 落盘一个第三方插件（market 下载与本地手装共用同一布局）：plugins/<id>/main.js + plugin.json
const sparkleInstall = async (id: string, buf: Buffer, meta: SparkleMeta) => {
  const dir = join(SPARKLE_PLUGINS_ROOT, id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, "main.js"), buf, { mode: 0o600 });
  // category（theme/plugin/extension）随索引元数据持久化：设置页据此把已装内容归入 主题/插件/扩展
  const category = ["theme", "plugin", "extension"].includes(meta.category ?? "") ? meta.category : undefined;
  // 来源与下载坐标随安装落盘：更新检查据此区分 Marketplace 插件与本地手装，
  // 也能在索引暂时拿不到条目时兜底重新下载。本地手装不写 download → 永不自动更新。
  const source = meta?.source === "market" || meta?.source === "local" ? meta.source : undefined;
  const download = source === "market" && /^https?:\/\//.test(String(meta?.download ?? "")) ? String(meta.download) : undefined;

  const manifest = {
    id,
    name: String(meta?.name ?? id),
    version: String(meta?.version ?? "0.0.0"),
    minHostVersion: meta?.minHostVersion ? String(meta.minHostVersion) : undefined,
    allowBeta: meta?.allowBeta === true ? true : undefined,
    author: meta?.author ? String(meta.author) : undefined,
    description: meta?.description ? String(meta.description) : undefined,
    category,
    source,
    download,
    hash: download && meta?.hash ? String(meta.hash) : undefined,
    main: "main.js",
  };

  await writeFile(join(dir, "plugin.json"), JSON.stringify(manifest, null, 2), { mode: 0o600 });
};

// 启动即按磁盘配置定初值：窗口装饰只在构造时能给定 frame，晚一步就得拆窗重建（用户会看到闪一下）。
let bootConf: Record<string, string> = {};

try {
  const r = readValues();
  bootConf = r.values;

  for (const w of r.warnings) log("[quaver] config:", w);
} catch (e) {
  log("[quaver] 配置读取失败，全部走默认值:", String(e));
}

const bootTheme = bootConf["Style.Style"] ?? "dark";

// 播放后端（Liino / MPV / MPVCompat / Chromium）落在 quaver.conf；Liino 在 Linux/Windows 是默认偏好，
// macOS 默认 MPV，随应用启动时生效。
// 这里只保留一个启动快照：bootAudioEngine 在 whenReady 里按它二选一 init（进程一个 IPC handle 只能有一个主人）。
const bootAudioBackend = bootConf["Playing.Backend"] ?? defaultBackend();

// Liino 自适应采样率只在 Linux/PipeWire 上真正有意义；其余平台即使手改配置也按关闭处理。
// 可变：设置页改过之后，窗口重建/后端热切换必须沿用新值，不能退回启动快照。
let audioAdaptiveRate = process.platform === "linux"
  && /^(true|1|yes)$/i.test(bootConf["Playing.AdaptiveRate"] ?? "False");

let audioAdaptiveRateSwitch = process.platform === "linux"
  && /^(true|1|yes)$/i.test(bootConf["Playing.AdaptiveRateSwitch"] ?? "False");

// 窗口底色：按 quaver.conf 的主题预判，避免加载首帧白闪（dark、或跟随系统且系统为深色 → 深底）。
// 跟随系统的判据走我们自己的探测：nativeTheme 在 whenReady 之前不可靠，且 Linux 上它只认 GTK
// 那份静态快照（见 systheme.ts），拿它当兜底而不是主判据。
const bootDark = bootTheme === "dark"
  || (bootTheme !== "light" && (readSystemTheme() === "dark" || nativeTheme.shouldUseDarkColors));

// 当前主题偏好："dark" / "light" / 其余（follow-system 及将来的自定义主题）= 跟随系统。
// 渲染层每次改主题都会经 quaver:config set 落盘，主进程在这里同步这一份。
let themePref = bootTheme;

// ——— 应用身份 ———
// 名字必须是「Quaver Music」：一是 XDG 门户/桌面环境按 app ID（red.0w0.quaver）归档应用，
// 二是不少软件会把「Quaver」错认成同名音游。各平台身份的真相与来源：
//   • Windows：setAppUserModelId（通知/任务栏分组/SMTC）。
//   • Linux：package.json 顶层 desktopName（= "red.0w0.quaver.desktop"）——Electron init 在本模块
//     之前就读它并设进 CHROME_DESKTOP，X11 WM_CLASS 与 Wayland app_id 都取它去掉 .desktop 后缀的值；
//     xdg-desktop-portal（GlobalShortcuts）与各桌面反查的也是这个 ID（门户 1.21+ 对解析不到桌面
//     文件的 app ID 直接拒会话）。这里**不要再 setDesktopName**：两个真相迟早写岔，桌面上就是
//     「图标对不上」这类怪象。桌面文件与 hicolor 图标由 linux-desktop 在**打包态**自装（见 whenReady），开发态不写。
app.setAppUserModelId("red.0w0.quaver");

// ——— 凭证存储：密钥管理器后端必须在 app ready 之前钉死 ———
// Chromium 的 OSCrypt 只在初始化时读一次 --password-store，ready 之后再 appendSwitch 是空操作。
// 不钉的代价在自建会话（Hyprland / sway…）上很实在：桌面认不出来 → 静默退到 basic_text，
// 那是「硬编码口令」的对称加密，而 isEncryptionAvailable() 照样返回 true —— 看着加密了，其实等于明文。
// 所以这里按 quaver.conf + 桌面/进程探测显式钉一个真后端；ready 之后再用
// safeStorage.getSelectedStorageBackend() 校验（见 keyring.ts:evaluateKeyring），假加密一律不启用。
const securityConf = {
  store: bootConf["Security.CredentialStore"] ?? "auto",
  backend: bootConf["Security.KeyringBackend"] ?? "auto",
};

const keyringPick = pickPasswordStore({ platform: process.platform, env: process.env, backend: securityConf.backend });

if (keyringPick.switchValue) app.commandLine.appendSwitch("password-store", keyringPick.switchValue);

// —— 把「系统深浅色」翻译成 Chromium 听得懂的话 ——
// nativeTheme.themeSource 只有 system / light / dark 三档，没有「用我自己探测到的系统色」这一档，
// 所以跟随系统时我们自己探测（systheme.ts），再写死成 dark/light ——
// Electron 会把它同步给渲染进程的 prefers-color-scheme，渲染层原有的 mq 监听照旧生效。
// 留 'system' 是不行的：Electron 在 Linux 上走 GTK 判断，而 KDE 下那份 GTK 设置是静态快照，
// 与桌面配色脱钩 —— 那正是「跟随系统不生效」的根因。
function applyThemeSource() {
  if (themePref === "dark" || themePref === "light") { nativeTheme.themeSource = themePref; return; }

  nativeTheme.themeSource = readSystemTheme() ?? "system";
}

// 打包态页面固定端口：origin 稳定，Chromium 侧的 localStorage/IndexedDB/Cache 才能跨启动延续。
// 端口被占时 native-server 自动回落系统分配（设置本来就在 conf 里，不受影响）。
const STABLE_PORT = 4174;

// 开发态 HMR 的 vite dev server 端口（pnpm app:dev）：HMR 客户端按这个 origin 连回来，稳定才好用。
// 占用时直接启动失败（strictPort）—— 静默换端口只会让「我怎么连不上刚才那个」变成玄学。
const DEV_SERVER_PORT = Number.parseInt(process.env.QUAVER_DEV_PORT ?? "", 10) || 5173;

// 兜底护栏：主进程任何未捕获异常/未处理 rejection 都会让 Electron 弹
// 「A JavaScript error occurred in the main process」并可能带走整个应用 —— 一次后台网络
// 中断不该炸掉正在放歌的窗口。这里只记账不退场；真出问题时看日志定位，而不是让用户点 Ok。
// 处理器必须防重入：记账路径自己再抛异常时不能再回到 log（那是 issue #43 的递归后半段）。
let loggingFatal = false;

function logFatal(label: string, cause: Error | string) {
  if (loggingFatal) return;

  loggingFatal = true;

  try {
    log(label, cause instanceof Error ? cause.stack ?? cause.message : cause);
  } catch {} finally {
    loggingFatal = false;
  }
}

process.on("uncaughtException", (e) => logFatal("[quaver] uncaught exception:", e));

process.on("unhandledRejection", (r) => logFatal("[quaver] unhandled rejection:", r instanceof Error ? r : String(r)));

let win: BrowserWindow | null = null;
let cachedUrl: string | null = null; // preview 服务器只起一次；CSD/SSD 重建窗口时复用

// 应用页真实基地址（含 QUAVER_URL 覆盖）：桌面歌词窗加载同源页要用它，createWindow 里每次导航前刷新
let appUrl: string | null = null;
// 闪屏→应用交接是否已完成（data: 兜底门控）：appUrl 在 dismissSplash 之前就赋值了，不能拿它当门控
let splashHandoffDone = false;

// 桌面歌词控制器：whenReady 里构造（IPC 注册 + 平台判据），boot 由 createWindow 尾部触发
let desktopLyrics: DesktopLyricsController | null = null;

// sidecar 子进程上贴一个我们自己记的端口号（重载/等待时拿回来用）
let sidecar: { child: ChildProcessWithoutNullStreams; port: number } | null = null; // 自拉起的 Typhoeus-Go sidecar 子进程
let mpris: MprisBridge | null = null;     // Linux MPRIS 服务（进程内；win/mac 不走这里）
let mprisRetry: NodeJS.Timeout | null = null; // 会话总线断开后的重建计时器
let credentialStore: CredentialStore | null = null; // 凭证存档（ready 之后才能建：safeStorage 要 ready 才可用）
let weiyunAuthStore: CredentialStore | null = null; // 微云 API Key 密文存档（同样只在密钥环可用时落盘）

// 窗口装饰模式：csd=自绘（frame:false，右上角按钮簇）；ssd=系统标题栏。初值取 quaver.conf 的 [Window] Decor。
const configuredDecor = bootConf["Window.Decor"];

let decorMode = configuredDecor === "csd" || configuredDecor === "ssd"
  ? configuredDecor
  : defaultDecor(process.platform);

let rebuilding = false;
let tray: Tray | null = null; // Linux 走 D-Bus StatusNotifierItem（KDE/GNOME 托盘）

// 关闭按钮行为（quaver:close-action 同步；初值取 quaver.conf 的 [Window] CloseAction）：
// tray = 拦截 window close 改 hide（CSD 按钮簇✕、SSD 标题栏✕、Alt+F4 全部生效，托盘菜单可恢复）；
// quit = 走默认关闭流程（window-all-closed → app.quit）。
let closeAction = bootConf["Window.CloseAction"] === "quit" ? "quit" : "tray";
let quitting = false;

app.on("before-quit", () => (quitting = true));

// ——— 全局热键（系统级）———
// 绑定值每次现读 quaver.conf（readValues 带默认值兜底 + 值域校验）；动作转发给渲染层执行
// （播放器是唯一事实源，与 MPRIS 命令同一去向）。渲染层不在线（拆窗间隙）时消息自然丢弃。
const hotkeys = createGlobalHotkeys({
  log,
  readBindings: () => {
    const { values } = readValues();
    const out: Record<string, string> = {};

    for (const [action, confKey] of Object.entries(GLOBAL_CONF_KEYS)) out[action] = values[confKey] ?? "";

    return out;
  },
  sendToRenderer: (payload) => {
    if (win && !win.isDestroyed()) win.webContents.send("quaver:hotkey", payload);
  },
  globalShortcut,
});

// 菜单栏治理：CSD（frameless）下 Electron 会把默认菜单画成窗口顶部菜单条，直接摘掉；
// SSD 还原默认菜单。不用 setMenuBarVisibility(false)——它不缩 Linux 的内容区（留一条空白）。
// macOS 例外：应用菜单挂在**系统菜单栏**（不是窗口顶部），CSD 下也必须保留，
// 否则会连带丢 Cmd+Q / Cmd+H / 服务等系统菜单项。macOS CSD 的窗口内本来也不画菜单条。
function applyMenu() {
  Menu.setApplicationMenu(process.platform === "darwin" || decorMode === "ssd" ? defaultMenu : null);
}

function showWindow() {
  if (!win) { createWindow().catch((e) => log("[quaver] tray show failed:", String(e))); return; }

  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// Wayland 下 isVisible() 在 hide→Activate 往返后会短暂滞后（实测），据此判断会把 toggle 做反。
// 托盘可见性只以自维护标志为准；show/hide 事件仅同步外部路径（如 close 隐藏到托盘时）。
let winShown = true;

function toggleWindow() {
  if (!win) { winShown = true; showWindow(); return; }

  if (winShown) { winShown = false; win.hide(); }
  else { winShown = true; showWindow(); }
}

// MPRIS 的 raise/quit 由主进程消费，其余原样转发渲染层执行；播放器仍是唯一事实源。
function handleMprisCommand(msg: MprisCommand) {
  if (msg.cmd === "raise") {
    if (!win) createWindow().catch(() => {});
    else { if (win.isMinimized()) win.restore(); win.show(); win.focus(); winShown = true; }
  } else if (msg.cmd === "quit") {
    app.quit();
  } else if (win && !win.isDestroyed()) {
    win.webContents.send("quaver:mpris-cmd", msg);
  }
}

function startMpris() {
  mpris = createMprisBridge({
    log,
    onCommand: handleMprisCommand,
    onFatal: (reason) => {
      log("[mpris] 总线已断开，准备重建:", reason);
      scheduleMprisRestart();
    },
  });
}

/** 会话总线（dbus-daemon/broker）重启或连接被对端关闭后，MPRIS 只能整条重建。
 *  dbus-next 的旧连接不可复活；不重建会让系统媒体控件永久消失，重建失败则继续退避。 */
function scheduleMprisRestart() {
  if (quitting || mprisRetry) return;

  try { mpris?.destroy(); } catch {}

  mpris = null;
  mprisRetry = setTimeout(() => {
    mprisRetry = null;

    if (quitting) return;

    try {
      startMpris();
    } catch (e) {
      log("[mpris] 重建失败:", String(e));
      scheduleMprisRestart();
    }
  }, 2_000);
  mprisRetry.unref?.();
}

// 渲染层快照（preload quaverMpris.send）→ 进程内 MPRIS 服务（win/mac 无此服务，
// 系统媒体控件由渲染层 navigator.mediaSession 直驱，不经主进程）；
// 同一份快照顺带喂托盘菜单（曲目行/播放态/循环档/随机勾选）
ipcMain.on("quaver:mpris", (_e, state) => {
  if (state && state.t === "state") {
    updateTrayMenu(state);
    mpris?.applyState(state);
  }
});

// build-res 资源定位：打包态在 <resources>/build-res，开发态在 ui/build-res。
const buildRes = (name: string) => join(app.isPackaged ? process.resourcesPath : UI_ROOT, "build-res", name);

// 托盘外壳（面板/菜单栏/任务栏）的深浅 —— 判据是**外壳底色**，不是应用窗口主题。
// 这里踩过坑：最初拿 nativeTheme 当判据，而它被我们写进 themeSource 的**应用主题**钉住（本应用
// 默认主题就是 dark）→ 托盘图永远被判成「深色外壳」，系统切到浅色时菜单栏/面板变浅、图标还是
// 浅色那份，直接看不见。所以每个平台都去取「系统给自己外壳的颜色」：
//   Linux  自己探测（readSystemTheme，见 systheme.ts —— nativeTheme 在 KDE 下只认那份静态 GTK 快照）
//   macOS  读系统设置的 AppleInterfaceStyle（readMacShellTheme）—— 菜单栏底色只认它；nativeTheme
//          在 mac 上（含 shouldUseDarkColorsForSystemIntegratedUI 那一档）跟着 themeSource 走，用不得
//   Windows 自己读注册表（readWindowsShellTheme，SystemUsesLightTheme）—— **别用**
//          shouldUseDarkColorsForSystemIntegratedUI：Electron 那个属性只在 native theme 通知到达时
//          才去读注册表，其余时间退回 shouldUseDarkColors = 应用主题，于是托盘图跟着「深浅色模式」
//          走（浅色配浅色图标、深色配深色图标），正是这一段要防的坑；见 systheme.ts 该节注释
// 全判不出来才退回 nativeTheme，再不行交给 trayIconFile 兜底（按深色处理）。
function trayAppearance() {
  const detected = readSystemTheme() // Linux 桌面配色
    ?? (process.platform === "darwin" ? readMacShellTheme() : null) // macOS 系统设置
    ?? (process.platform === "win32" ? readWindowsShellTheme() : null); // Windows 注册表（任务栏/通知区域）

  if (detected) return detected;

  // Windows 上 readWindowsShellTheme 只在 reg.exe 都拉不起来时才为空 —— 那时退回 Electron 那档
  // 「系统集成色」：它读的是同一把钥匙，只是要等一次 native theme 通知才不是应用主题，聊胜于无。
  if (process.platform === "win32") return nativeTheme.shouldUseDarkColorsForSystemIntegratedUI ? "dark" : "light";

  return nativeTheme.shouldUseDarkColors ? "dark" : "light";
}

/** 托盘图：按平台挑素材与逻辑尺寸（Linux 彩色应用图标 32px，其余单色 16pt）+ @2x（高 DPI 不糊）。
 *  尺寸必须显式 resize —— macOS 按点的原尺寸画 NSImage，素材直塞就是「托盘图标巨大」的成因。 */
function trayImage() {
  const appearance = trayAppearance();
  const rel = trayIconPath(process.platform, appearance);
  const pt = trayIconSize(process.platform);
  // 一行日志记下判断结果：这套「外壳底色」的判据在 Linux 上依桌面而定（Hyprland 这类没有系统级
  // 深浅色 API），出问题时只看日志就知道是判错了还是没刷新
  log(`[quaver] tray icon: 外壳=${appearance} → build-res/${rel}`);
  const src = nativeImage.createFromPath(buildRes(rel));

  if (src.isEmpty()) return nativeImage.createEmpty(); // 素材缺失也别让 Tray 构造抛错
  const image = nativeImage.createEmpty();
  const rep = (px: number) => src.resize({ width: px, height: px, quality: "best" }).toDataURL();
  image.addRepresentation({ scaleFactor: 1, dataURL: rep(pt) });
  image.addRepresentation({ scaleFactor: 2, dataURL: rep(pt * 2) });

  return image;
}

/** 外壳外观变了就换图（系统配色切换 / 应用主题档位切换都会走到这里）。Tray 没建好时是空操作。 */
function refreshTrayImage() {
  if (!tray) return;

  try { tray.setImage(trayImage()); } catch (e) { log("[quaver] tray image update failed:", String(e)); }
}

function createTray() {
  // Linux 下 Electron Tray 实现 StatusNotifierItem（D-Bus），Plasma 原生支持；
  // AppIndicator 扩展没有 XEmbed 回退，老版 GNOME 看不到属正常。
  // 图标见 tray-icon.ts：明暗两份按外壳底色挑，尺寸三平台统一（mac 上「图标巨大」就是这里修掉的）。
  tray = new Tray(trayImage());
  tray.setToolTip("Quaver Music");
  // 首帧兜底菜单：渲染层快照到达后由 updateTrayMenu 整体替换
  tray.setContextMenu(buildTrayMenu());
  tray.on("click", () => toggleWindow()); // 左键 = 显示/隐藏（SNI Activate → click）
}

// ——— 托盘菜单扩展：播放控制块 ———
// 状态来自渲染层快照（quaver:mpris → updateTrayMenu），命令回发 quaver:mpris-cmd ——
// 与 MPRIS 命令同一通道，播放器仍是唯一事实源，主进程只转发不动播放状态。
// 渲染层不在线（窗口未起/拆窗间隙）时快照缺位 → 控制项按兜底灰置，点击自然丢弃（同热键语义）。
/** 渲染层 quaverMpris 快照里托盘菜单消费的字段（真相在 src/mpris.ts 的 snapshot）。 */
interface TrayState {
  t?: string;
  status?: string;
  loop?: string;
  shuffle?: boolean;
  can?: { prev?: boolean; next?: boolean; play?: boolean; pause?: boolean };
  track?: { key?: string; name?: string; artists?: string[] };
}

let trayState: TrayState | null = null;
let trayMenuSig = "";

// 值来自 src/mpris.ts snapshot 的 loop 映射（player.mode），文案与播放条播放模式菜单一致
const TRAY_LOOP_LABELS = { None: "顺序播放", Playlist: "列表循环", Track: "单曲循环" } as const;

/** 快照里的 loop 只有三档（与 src/mpris.ts 的映射同源）。 */
function isTrayLoop(value: string | undefined): value is MprisLoop {
  return value === "None" || value === "Playlist" || value === "Track";
}

/** 托盘菜单能下发的命令名（渲染层 quaver:mpris-cmd 的消费面）。 */
type TrayCmdName = "play" | "pause" | "next" | "prev" | "setLoop" | "setShuffle";

function trayCmd(cmd: TrayCmdName, extra: { loop?: MprisLoop; on?: boolean } = {}) {
  if (win && !win.isDestroyed()) win.webContents.send("quaver:mpris-cmd", { cmd, ...extra });
}

/** 托盘「桌面歌词」子菜单：显示开关 + 固定/鼠标透穿（macOS / Windows / X11）。
 *  状态每次现读控制器（控制器在状态迁移里会清签名重建菜单，勾选态恒新鲜）。 */
function buildDesktopLyricsMenu(): MenuItemConstructorOptions[] {
  const st = desktopLyrics?.state?.() ?? { open: false, enabled: false, scale: 1, locked: false, canLock: false };

  return [
    {
      label: "显示桌面歌词",
      type: "checkbox",
      checked: !!st.open,
      click: () => desktopLyrics?.setEnabled(!st.open),
    },
    {
      label: st.canLock ? "固定（鼠标透穿）" : "固定（鼠标透穿，仅 macOS / Windows / X11）",
      type: "checkbox",
      checked: !!st.locked,
      enabled: !!st.canLock,
      click: () => desktopLyrics?.setLocked(!st.locked),
    },
  ];
}

function buildTrayMenu() {
  const s = trayState;
  const t = s?.track ?? null;
  const playing = s?.status === "Playing";
  // 快照里的 loop 是渲染层投影的字符串；只有落在三档之一才认，其余（含缺省）一律按顺序播放。
  const loop = isTrayLoop(s?.loop) ? s.loop : "None";
  // 曲目行：歌名（title=主名+版本后缀，不含说明文字）- 歌手（" / " 连接，与界面同款）。
  // 成型与**截断**都在 tray-title.ts：win/mac 的原生菜单不折行，菜单宽度 = 最宽那一项，
  // 一首长中文歌名 + 多位歌手就能把托盘菜单撑成横贯屏幕的一条（Linux 面板宿主自己会省略）。
  const songLine = trayTitleLine(t);

  return Menu.buildFromTemplate([
    { label: songLine, enabled: false }, // 纯展示项
    { label: "上一曲", enabled: !!s?.can?.prev, click: () => trayCmd("prev") }, // 渲染层 prevPress：单按遵循 PrevReplay，快速连按=跳上一首
    { label: playing ? "暂停" : "播放", enabled: !!(playing ? s?.can?.pause : s?.can?.play), click: () => trayCmd(playing ? "pause" : "play") },
    { label: "下一曲", enabled: !!s?.can?.next, click: () => trayCmd("next") },
    {
      // 与播放条的播放模式菜单同构：循环三档 + 随机（每日一套顺序）
      label: "循环模式",
      submenu: [
        { label: "顺序播放", type: "radio", checked: loop === "None", click: () => trayCmd("setLoop", { loop: "None" }) },
        { label: "列表循环", type: "radio", checked: loop === "Playlist", click: () => trayCmd("setLoop", { loop: "Playlist" }) },
        { label: "单曲循环", type: "radio", checked: loop === "Track", click: () => trayCmd("setLoop", { loop: "Track" }) },
        { type: "separator" },
        { label: "随机播放", type: "checkbox", checked: !!s?.shuffle, click: () => trayCmd("setShuffle", { on: !s?.shuffle }) },
      ],
    },
    { type: "separator" },
    // 桌面歌词：显示开关 + 平台支持的固定/鼠标透穿档。
    {
      label: "桌面歌词",
      submenu: buildDesktopLyricsMenu(),
    },
    { type: "separator" },
    { label: "显示/隐藏 Quaver Music", click: toggleWindow },
    { type: "separator" },
    { label: "退出", click: () => app.quit() },
  ]);
}

// 快照持续到达（离散变化 + 5s 心跳）：签名不变不重建，免得空刷 DBus 菜单
function updateTrayMenu(state: TrayState | null) {
  trayState = state;
  const t = state?.track;

  const sig = [
    state?.status ?? "",
    t?.key ?? "",
    t?.name ?? "",
    (t?.artists ?? []).join("/"),
    state?.loop ?? "",
    state?.shuffle ? "s" : "n",
    state?.can ? [state.can.prev, state.can.next, state.can.play, state.can.pause].map(Number).join("") : "",
  ].join("|");

  if (sig === trayMenuSig) return;
  trayMenuSig = sig;

  try { tray?.setContextMenu(buildTrayMenu()); } catch (e) { log("[quaver] tray menu update failed:", String(e)); }
}

/** 桌面歌词状态迁移（开/关）→ 强制重建一次托盘菜单（勾选态落进去）。 */
function refreshTrayMenu() {
  trayMenuSig = "";
  updateTrayMenu(trayState);
}

/** sidecar 交回新凭证（登录 DONE / 令牌刷新）或登出（null）→ 加密落盘 / 清存档。 */
function applySidecarCredential(cred: SidecarCredential | null | undefined) {
  if (!credentialStore) return;

  if (!cred) {
    credentialStore.clear();
    log("[quaver] sidecar 已登出，凭证存档已清除");

    return;
  }

  if (credentialStore.write(cred)) log("[quaver] 登录凭证已存入密钥环:", credentialSummary(cred));
  else log(`[quaver] 凭证未写入存档（persist=${credentialStore.status().persist}）—— 本次登录只在内存里:`, credentialSummary(cred));
}

/** sidecar 交回微云 API Key → 加密落盘；null 表示撤销授权。Token 本体永不进日志。 */
function applySidecarWeiyunAuth(auth: WeiyunAuth | null | undefined) {
  if (!weiyunAuthStore) return;

  if (!auth) {
    weiyunAuthStore.clear();
    log("[quaver] 微云授权存档已清除");

    return;
  }

  if (weiyunAuthStore.write(auth)) log("[quaver] 微云授权已存入密钥环");
  else log(`[quaver] 微云授权未写入存档（persist=${weiyunAuthStore.status().persist}）—— 本次授权只在内存里`);
}

/**
 * 开发态 sidecar 的启动方式（Go 后端 vendor/Typhoeus-go）：优先仓库里已编译的二进制
 * （go build -o typhoeus-go ./cmd/quaver-server，快、不依赖 PATH），没有就 go run 现编。
 * 为什么开发态也要主进程来拉：凭证只走 stdin/stdout 交接，而手工起的 sidecar 拿不到那条管道
 * —— 它只能去读写明文 credential.json，而明文已经不允许存在了。
 */
function devSidecarCommand() {
  const dir = resolve(UI_ROOT, "..", "vendor", "Typhoeus-go");

  if (!existsSync(join(dir, "go.mod"))) return null;
  const bin = join(dir, process.platform === "win32" ? "typhoeus-go.exe" : "typhoeus-go");

  if (existsSync(bin)) return { cmd: bin, args: [], cwd: dir, label: bin };

  // go run 会把自身 stdio 转发给编译产物 —— 凭证交接管道（QCRED1）不受影响
  return { cmd: "go", args: ["run", "./cmd/quaver-server"], cwd: dir, label: "go run ./cmd/quaver-server (vendor/Typhoeus-go)" };
}

function sidecarCommand() {
  if (app.isPackaged) {
    // electron-builder 把 Go sidecar 产物放在 <resources>/bin/（Windows 上是 .exe）
    const bin = join(process.resourcesPath ?? "", "bin", process.platform === "win32" ? "quaver-server.exe" : "quaver-server");

    return existsSync(bin) ? { cmd: bin, args: [], cwd: undefined, label: bin } : null;
  }

  // 开发态：环境里已经给好 QUAVER_API（手工起的 sidecar / 联调）就不抢 —— 那种情况下
  // sidecar 拿不到交接管道，登录只在内存里活着，日志会说明。
  if (String(process.env.QUAVER_API ?? "").trim()) {
    log("[quaver] QUAVER_API 已由环境给出，本进程不自拉 sidecar（凭证不落盘，只驻内存）:", process.env.QUAVER_API);

    return null;
  }

  return devSidecarCommand();
}

function spawnSidecar() {
  const command = sidecarCommand();

  if (!command) {
    if (app.isPackaged) log("[quaver] sidecar binary missing, /api 将回退到环境里的 QUAVER_API");
    else log("[quaver] 未找到 vendor/Typhoeus-go（缺 go.mod），开发态 sidecar 需自行提供（QUAVER_API）");

    return null;
  }

  // 随机端口：从 3201 起 —— 3200 是「手工跑 sidecar」的默认端口，开发态很可能正被占着
  const port = 3201 + Math.floor(Math.random() * 200);
  process.env.QUAVER_API = `http://127.0.0.1:${port}`; // native-server.ts / vite relay 的中继目标
  // 凭证交接：sidecar 自己不落盘 —— 主进程把已存凭证与微云 API Key 写进它的 stdin，
  // 之后每次登录/刷新/登出/授权变更，它再从 stdout 交回来（QCRED1 / WYAUTH1）。
  // 顺序要紧：两行注入必须在 spawn 之后立刻写 —— sidecar 在 import 阶段阻塞读到第二行。
  const handoff = credentialStore ? credentialStore.read() : null;
  // SAFETY: 微云存档只由 applySidecarWeiyunAuth 写入 WeiyunAuth；同目录不同文件，读回形状与写入一致。
  const weiyunAuth = (weiyunAuthStore ? weiyunAuthStore.read() : null) as WeiyunAuth | null;
  log("[quaver] spawning sidecar:", command.label, "port", port, `凭证=交接（${handoff ? credentialSummary(handoff) : "无已存凭证"}）`);

  const child = spawn(command.cmd, command.args, {
    cwd: command.cwd,
    // QUAVER_CONFIG_DIR 显式下发：让 sidecar 的设备指纹与 Electron 落在同一目录，
    // 两边各有一套平台规则做兜底。QUAVER_CREDENTIAL_MODE=external 声明「凭证不在你手上」。
    // QUAVER_CACHE_DIR 同理：音乐缓存这类可再生字节走缓存目录（Linux XDG_CACHE_HOME /
    // Windows·macOS Quaver Cache），含用户在设置页自定义的位置。
    env: {
      ...process.env,
      QUAVER_PORT: String(port),
      QUAVER_CONFIG_DIR: CONFIG_DIR,
      QUAVER_CACHE_DIR: cacheDir(),
      QUAVER_CREDENTIAL_MODE: "external",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  try {
    child.stdin.on("error", (e) => log("[quaver] sidecar stdin 写入失败:", String(e))); // EPIPE：子进程已退出
    child.stdin.write(encodeHandoff(handoff));
    child.stdin.write(encodeWeiyunHandoff(weiyunAuth));
  } catch (e) {
    log("[quaver] sidecar 凭证注入失败:", String(e));
  }

  // stdout 必须**先分行再判前缀**：里面混着普通日志和凭证交接行，而交接行含有 musickey
  // —— 这个日志文件是要给人看、也会贴进 issue 的，凭证一个字符都不许进去。
  let outBuf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    const { lines, rest } = drainLines(outBuf, chunk);
    outBuf = rest;

    for (const line of lines) {
      const msg = decodeHandoff(line);
      const weiyun = decodeWeiyunHandoff(line);

      if (msg) applySidecarCredential(msg.credential);
      else if (weiyun) applySidecarWeiyunAuth(weiyun.auth);
      else log("[sidecar]", line);
    }
  });
  child.stderr.on("data", (d) => log("[sidecar]", String(d).trimEnd()));
  child.on("exit", (code) => log("[quaver] sidecar exited:", code));

  return { child, port };
}

// 等 sidecar 可响应再开窗：Onefile PyInstaller 首启要解包，慢于页面首屏请求（实测竞态）。
async function waitSidecar(port: number | undefined, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/login/status`, { signal: AbortSignal.timeout(1500) });

      if (r.ok) {
        log("[quaver] sidecar healthy");

        return true;
      }
    } catch {}

    await new Promise((r) => setTimeout(r, 300));
  }

  log("[quaver] sidecar NOT healthy after", timeoutMs, "ms — 继续启动（页面会显示错误态）");

  return false;
}

/** 文件选择器：有主窗就挂成模态，没有（窗口重建间隙）就开独立对话框。 */
function openDialog(options: Electron.OpenDialogOptions) {
  return win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options);
}

function serveStatic() {
  // dist 缺失时的友好错误页（先 pnpm run build）
  const types = new Map<string, string>([
    [".html", "text/html"], [".js", "text/javascript"], [".css", "text/css"], [".svg", "image/svg+xml"],
    [".ico", "image/x-icon"], [".png", "image/png"], [".json", "application/json"], [".jpg", "image/jpeg"],
  ]);

  const server = createServer(async (req, res) => {
    const path = decodeURIComponent((req.url || "/").split("?")[0]);
    let file = join(DIST, path === "/" ? "/index.html" : path);

    if (!existsSync(file) && !extname(file)) file += ".html";

    if (!existsSync(file) || !file.startsWith(DIST)) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });

      return res.end(`<!doctype html><meta charset="utf-8"><body style="font:14px system-ui;padding:40px">
        <h2>dist/ 不存在</h2><p>先构建再启动应用：<code>cd ui &amp;&amp; pnpm run build &amp;&amp; pnpm run app</code></p></body>`);
    }

    res.writeHead(200, { "content-type": types.get(extname(file)) ?? "application/octet-stream" });
    res.end(await readFile(file));
  });

  return server;
}

async function createWindow() {
  // —— ① 先建窗、后等后端：窗口一建好就有画面，空窗期（sidecar 解包 + 服务端就绪，最长 15s）
  // 由同窗闪屏盖住（splash.ts）—— 闪屏是主程序自己的窗口亮起的内容：同尺寸、同底色、同装饰，
  // 交接发生在同一个窗口里，不是居中悬浮的独立小窗。闪屏只给冷启动路径：重建窗口（cachedUrl）
  // 与集成测试（QUAVER_URL）、开发态 HMR（QUAVER_DEV_SERVER）没有慢空窗，不放。
  const warmBoot = !!cachedUrl || !!process.env.QUAVER_URL || process.env.QUAVER_DEV_SERVER === "1";
  // macOS 的 CSD 走 hiddenInset：没有标题栏，但保留系统红绿灯（macOS HIG），
  // frame 必须为 true —— frame:false 会把红绿灯一起摘掉；内容仍铺满整窗。
  // 渲染层据此挂 body.mac-csd：隐藏自绘三钮，并把侧栏顶部让出一条红绿灯带（style.css）。
  // 其余平台 CSD 仍是 frame:false + 自绘按钮簇。
  const macHIG = process.platform === "darwin" && decorMode === "csd";

  const macWindowOpts = macHIG
    ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 16, y: 16 } }
    : {};

  win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 760,   // 布局已适配窄窗（搜索框独立顶带 + 播放条流内收缩），半屏吸附不再挤压重叠
    minHeight: 520,   // 播放条为 .frame 流内固定行：任何高度下都占位可见
    frame: macHIG ? true : decorMode === "ssd", // CSD=无原生标题栏（右上角按钮簇）；SSD=系统标题栏
    ...macWindowOpts,
    backgroundColor: bootDark ? "#131417" : "#f7f7f8", // 同 style.css 的 --bg 明暗两值
    title: "Quaver Music",
    icon: buildRes("icon.png"), // X11 窗口图标（_NET_WM_ICON）；Wayland 的图标走 app_id → 桌面文件 → hicolor（见 linux-desktop 自装）
    webPreferences: {
      preload: join(__dirname, "preload.cts"),
      contextIsolation: true,
      sandbox: false, // preload 只用 ipcRenderer/contextBridge；Linux chrome-sandbox 权限链路复杂，先绕开
    },
  });
  // —— 关闭浏览器式「全局导航」（中键不许跳转/开新窗口）——
  // 应用内跳转只有两条正路：渲染层 hash 路由（不经过 will-navigate）与登录流程的
  // 同 origin 整页 location.href。其余浏览器级导航一律关死：
  //   • 中键/Ctrl+点击链接、window.open、target=_blank —— Electron 缺省会弹一个
  //     新 BrowserWindow（「中键打开新窗口」的来源），setWindowOpenHandler 一律拒绝；
  //   • 离开应用 origin 的顶层导航（拖文件进窗、误触 form 提交等）—— will-navigate 拦下。
  // 渲染层还有一份中键就地拦截（src/main.ts）：浏览器 dev 态没有主进程兜底，靠那份生效。
  win.webContents.setWindowOpenHandler(({ url: openUrl }) => {
    log("[quaver] 已拒绝新窗口请求:", openUrl);

    return { action: "deny" };
  });

  // Crotchet：渲染层日志并入同一份文件（console-message 的参数对象形态，Electron 35+）
  if (CROTCHET) {
    win.webContents.on("console-message", (details) => {
      log(`[renderer:${details?.level ?? "info"}]`, details?.message ?? "", details?.sourceId ? `(${details.sourceId}:${details.lineNumber})` : "");
    });
    win.webContents.on("preload-error", (_e, path, err) => log("[renderer:preload-error]", path, String(err)));
    win.webContents.on("render-process-gone", (_e, gone) => log("[renderer:gone]", JSON.stringify(gone)));
  }
  else {
    // Liino 是同进程 FFI；渲染进程一旦崩了就必须留下证据，否则只能靠“点播放就全没了”猜。
    win.webContents.on("console-message", (details) => {
      if (details?.level === "error" || details?.level === "warning") {
        log("[renderer]", details?.level ?? "", details?.message ?? "", details?.sourceId ? `(${details.sourceId}:${details.lineNumber})` : "");
      }
    });
    win.webContents.on("preload-error", (_e, path, err) => log("[renderer:preload-error]", path, String(err)));
    win.webContents.on("render-process-gone", (_e, gone) => log("[renderer:gone]", JSON.stringify(gone)));
  }

  // 闪屏的 data: 载入同样路过 did-finish-load：按 URL 分流，别把闪屏报成应用
  win.webContents.on("did-finish-load", () => {
    if ((win?.webContents.getURL() ?? "").startsWith("data:")) return;
    log("[quaver] page loaded OK");
  });
  // 兜底：交接完成后主窗若又落到 data: 顶层页（任何将来漏进来的回退），立刻拉回应用，绝不停在闪屏。
  // 只处理 data:，loadURL(appUrl) 的目标是 http(s) 应用页，不会自循环。
  win.webContents.on("did-navigate", (_e, navUrl) => {
    if (!splashHandoffDone || !navUrl.startsWith("data:")) return;
    log("[quaver] 交接后主窗落回 data: 页面，拉回应用:", appUrl);
    if (appUrl) win?.loadURL(appUrl);
  });
  // -3 = ERR_ABORTED：闪屏→应用的导航会主动掐掉上一帧的在途加载，属正常时序，不是故障
  win.webContents.on("did-fail-load", (_e, code, desc) => { if (code !== -3) log("[quaver] load FAIL", code, desc); });
  win.on("close", (e) => {
    // 缩放到托盘：任何路径的 close（按钮簇✕/系统标题栏✕/Alt+F4）都改 hide；
    // 重建窗口（decor 切换）、真退出（托盘菜单/quit 行为）时放行。
    // 注意不因 tray 创建失败而放行 close：隐藏窗口仍可靠 second-instance/MPRIS raise 找回。
    if (closeAction === "tray" && !quitting && !rebuilding) {
      e.preventDefault();
      winShown = false;
      win?.hide();
      log("[quaver] close -> hide (tray:", tray ? "ok" : "MISSING", ")");
    }
  });
  win.on("show", () => (winShown = true));
  win.on("hide", () => (winShown = false));
  win.on("closed", () => (win = null));
  // 全屏态广播（画廊模式据此回同步；WM 手势/快捷键进出全屏同样送达渲染层）
  win.on("enter-full-screen", () => win?.webContents.send("quaver:fullscreen-state", true));
  win.on("leave-full-screen", () => win?.webContents.send("quaver:fullscreen-state", false));
  // 最大化态广播：CSD 按钮簇据此把「最大化」钮切成「还原」形态（WM 手势/双击拖拽区同样送达）
  const sendMaxState = () => win?.webContents.send("quaver:maximized-state", !!win?.isMaximized());
  win.on("maximize", sendMaxState);
  win.on("unmaximize", sendMaxState);

  if (!warmBoot) {
    // 素材候选按态排序：打包态 dist/（public 随构建进 dist）→ 开发态 public/ → 仓库 img/
    loadSplash(win, {
      dark: bootDark,
      iconCandidates: [
        join(DIST, "quaver-icon-dark.svg"),
        join(UI_ROOT, "public", "quaver-icon-dark.svg"),
        join(UI_ROOT, "img", "quaver-icon-dark.svg"),
      ],
      log,
    });
    // 冷启动才封历史：应用页提交时把闪屏那格从历史栈清掉（一次性，warmBoot 无闪屏格不挂）
    sealSplashHistory(win);
  }
  splashHandoffDone = false;

  // —— ② 慢路径（闪屏全程在画面顶上）：sidecar 健康 + 服务端就绪 ——
  let url = cachedUrl;

  // 开发态 HMR（pnpm app:dev）：就地起 vite dev server，窗口直接加载它 —— 源码一改由 HMR
  // 推给窗口，不再每次都 build + 重启。与 preview 同一条慢路径，差别只在「服务产物」还是
  // 「服务源码」；sidecar 仍必须先拉（vite.config.ts 加载时会 import relay.ts，后者只读
  // 一次 QUAVER_API）。端口占用直接失败（strictPort），别静默漂到别的 origin。
  if (!url && process.env.QUAVER_DEV_SERVER === "1") {
    log("[quaver] starting vite dev server…");
    sidecar = spawnSidecar();

    if (sidecar) await waitSidecar(sidecar.port);

    const { createServer } = await import("vite");

    const server = await createServer({
      configFile: join(UI_ROOT, "vite.config.ts"),
      server: { host: "127.0.0.1", port: DEV_SERVER_PORT, strictPort: true },
    });

    await server.listen();
    url = server.resolvedUrls?.local?.[0] ?? `http://127.0.0.1:${DEV_SERVER_PORT}/`;
    cachedUrl = url; // 重建窗口（CSD/SSD）复用同一个 dev server
    log("[quaver] vite dev server ready:", url);
  }

  if (!url) {
  log("[quaver] module loaded; dist exists:", existsSync(join(DIST, "index.html")));

  if (existsSync(join(DIST, "index.html"))) {
    if (app.isPackaged) {
      // 打包态：纯 Node 服务（静态 dist + /api 中继，见 native-server.ts），不依赖 vite；
      // 同时拉起随包 sidecar 二进制（extraResources 里的 quaver-server）。
      // 顺序要紧：先 spawn 设好 QUAVER_API，再 import native-server（它在模块加载时读 env）。
      sidecar = spawnSidecar();

      if (sidecar) await waitSidecar(sidecar.port);
      const { startQuaverServer } = await import("./native-server.ts");
      const s = await startQuaverServer({ dist: DIST, logFile: LOG, port: STABLE_PORT, pluginsRoot: SPARKLE_PLUGINS_ROOT });
      log("[quaver] native server started:", s.url);
      url = s.url;
    } else {
      // 开发态：也由本进程拉 sidecar（凭证只走 stdin/stdout 交接，明文已不允许落盘）。
      // 顺序要紧：必须在 vite 加载前 spawn —— relay.ts 在模块加载时读一次 QUAVER_API。
      sidecar = spawnSidecar();

      if (sidecar) await waitSidecar(sidecar.port);
      // 开发态：vite preview（产物 + /api 中继 relay.ts 插件）同进程；动态 import 规避顶层导入副作用
      log("[quaver] starting vite preview…");
      const { preview } = await import("vite");
      const server = await preview({ configFile: join(UI_ROOT, "vite.config.ts"), preview: { host: "127.0.0.1", port: 4174, strictPort: false } });
      log("[quaver] preview started");
      url = server.resolvedUrls?.local?.[0] ?? "http://127.0.0.1:4174/";
    }
  } else {
    // 兜底静态服务（无 /api 中继）：只为给出构建提示，不起 Electron 空转
    const s = serveStatic();
    s.listen(4175, "127.0.0.1");
    url = "http://127.0.0.1:4175/";
  }

  cachedUrl = url;
  }

  if (process.env.QUAVER_URL) url = process.env.QUAVER_URL; // 集成测试：指向 vite dev server（含 __quaverPlayer 钩子）

  // 引擎拿真实加载地址的 origin 做流中继（幂等：重建窗口只刷新引用与 baseUrl）。
  // 必须 await：渲染层起来第一件事就是 status 探测后端，handler 还没挂上 = 直接掉到 <audio>。
  try {
    await bootAudioEngine({
      baseUrl: new URL(url).origin,
      getWin: () => win,
      log,
      backendPreference: bootAudioBackend,
      adaptiveRate: audioAdaptiveRate,
      adaptiveRateSwitch: audioAdaptiveRateSwitch,
    });
  } catch (e) { log("[quaver] audio engine init failed:", String(e)); }

  const appOrigin = new URL(url).origin;
  // CSP 必须在 loadURL 之前挂好（webRequest 是会话级的，晚挂 = 首帧没头 = 白刷一条
  // Electron 安全警告）；重建窗口走 cachedUrl 会再挂一次，同一 origin 覆盖成同一条策略。
  installAppCsp(session.defaultSession, appOrigin, log);
  // 播放流闸门：与 CSP 同层同法（webRequest，loadURL 之前挂好）。开发者模式保留，
  // 但网络面板里的 /api/stream 地址复制出去 / 控制台 fetch 不再能拖走整曲（判定表与
  // 边界说明见 stream-guard.ts；后端第二层限速在 vendor/Typhoeus-go/server/stream_guard.go）。
  installStreamGuard(session.defaultSession, appOrigin, log);
  win.webContents.on("will-navigate", (e, navUrl) => {
    try { if (new URL(navUrl).origin === appOrigin) return; } catch {}

    e.preventDefault();
    log("[quaver] 已拦截页面跳转:", navUrl);
  });
  // —— ③ 交接：闪屏至少演完一遍全程（含底部「Built by Team Quaver」），淡出与导航并行。
  // 应用是本地服务，提交通常快于淡出收尾；万一先提交也只是硬切，闪屏永不挡已就绪的应用。 ——
  log("[quaver] loading", url);
  appUrl = url; // 桌面歌词窗加载同源页的基地址（warmBoot/重建/QUAVER_URL 各路径都在这条尾线上）
  await dismissSplash(win);
  splashHandoffDone = true;
  win.loadURL(url);

  // 磁盘上开着桌面歌词 → 主窗导航发起后即可拉起覆盖层（不等主窗加载完：数据桥自己会补发缓存）
  try { desktopLyrics?.boot(); } catch (e) { log("[quaver] desktop-lyrics boot failed:", String(e)); }
}

// ——— quaver.conf 读写桥 ———
// 渲染层启动拉一次全量（all），之后每次改一项就整键写回（set）。路径解析、值域校验、
// 原子落盘、权限都在主进程这一侧，渲染层只认 "Section.Key" → 字符串。
//
// 为什么有一个 sendSync 版本：渲染层模块（player 实例化、prefs 读值）在 ESM import 阶段就
// 跑完了，任何 await 都排在它们之后 —— 异步取配置会让启动期全部落在默认值上。
// 同步读一个小文件（<10ms，每个窗口一次）换时序确定性，值。
ipcMain.on("quaver:config-sync", (e) => {
  try {
    const { values, warnings } = readValues();

    for (const w of warnings) log("[quaver] config:", w);
    e.returnValue = { ok: true, dir: CONFIG_DIR, path: configFile(), values, writable: configDirOk, crotchet: CROTCHET, redflag: REDFLAG };
  } catch (err) {
    log("[quaver] config-sync failed:", String(err));
    e.returnValue = { ok: false, error: String(err) };
  }
});

/** 配置写入后的全窗广播（payload.keys=null 表示「整表重载」）。主窗自身的 cfgSet 已在内存
 *  先行更新，收到自己引发的广播只是冗余刷新；桌面歌词窗则靠它保持字体/字号/翻译档实时。 */
function broadcastConfigChanged(written: string[] | null, patch?: Readonly<Record<string, string>>) {
  const values: Record<string, string> = {};

  for (const k of written ?? []) values[k] = String(patch?.[k] ?? "");
  const payload = written ? { keys: written, values } : { all: true };

  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send("quaver:config-changed", payload);
  }
}

/** 缓存位置下发后 sidecar 的回执（统一信封 {code,msg,data}，data 是搬完的现状）。 */
interface CacheDirReply {
  code?: number;
  msg?: string;
  data?: { dir?: string; items?: number; bytes?: number };
}

/** 音乐缓存位置下发结果（设置页据此回显；失败必须带得出原因）。 */
interface CacheDirApplied {
  ok: boolean;
  dir?: string;
  items?: number;
  bytes?: number;
  error?: string;
}

/** 音乐缓存位置（[Playing] MusicCacheDir）落盘后即时下发给 sidecar：
 *  sidecar 只在启动时读一次 QUAVER_CACHE_DIR，不推这一下就要等重启才换目录。
 *  真相仍是 quaver.conf —— 这里传的是主进程按配置解析出的绝对路径（空 = 平台默认），
 *  与 /api/bg 同一条「请求参数不参与拼路径」口径（sidecar 对该端点拒绝带 Sec-Fetch-Dest
 *  的请求，渲染层无法自行指定路径）。已有缓存由 sidecar 一并搬过去。
 *  返回搬完的现状供设置页回显；失败返回 error 让界面说清楚，而不是假装成功。 */
async function applyMusicCacheDir(): Promise<CacheDirApplied> {
  const base = String(process.env.QUAVER_API ?? "").trim();

  if (!base) return { ok: false, error: "缓存服务未就绪" };
  const dir = cacheDir();

  try {
    const r = await fetch(`${base}/cache/music/dir`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dir }),
      signal: AbortSignal.timeout(120000), // 跨盘搬家是复制，几 GiB 要留出时间
    });

    const body: CacheDirReply | null = await r.json().catch(() => null);

    if (!r.ok || (body?.code !== undefined && body.code !== 0)) {
      const error = body?.msg ?? `HTTP ${r.status}`;

      log("[quaver] 音乐缓存位置下发失败:", dir, error);

      return { ok: false, error };
    }

    log("[quaver] 音乐缓存位置 ->", musicCacheDir());

    return { ok: true, dir: body?.data?.dir ?? musicCacheDir(), items: body?.data?.items ?? 0, bytes: body?.data?.bytes ?? 0 };
  } catch (e) {
    log("[quaver] 音乐缓存位置下发失败:", dir, String(e));

    return { ok: false, error: String(e) };
  }
}

ipcMain.handle("quaver:config", async (_e, msg) => {
  const op = msg?.op;

  try {
    if (op === "all") {
      const { values, warnings } = readValues();

      for (const w of warnings) log("[quaver] config:", w);

      return { ok: true, dir: CONFIG_DIR, path: configFile(), values, writable: configDirOk, crotchet: CROTCHET, redflag: REDFLAG };
    }

    if (op === "set") {
      const written = writeValues(msg?.patch ?? {});
      // 主题偏好刚变：立刻重算 Chromium 的深浅色来源（跟随系统 ⇄ 明/暗 之间切时这条最关键，
      // 否则要么系统变了不跟、要么切回固定档后还挂着探测值）
      const pref = msg?.patch?.["Style.Style"];

      if (pref !== undefined && written.includes("Style.Style")) {
        themePref = pref;
        applyThemeSource();
      }

      // 全局热键绑定刚变：重注册（注意只看 Global 段 —— Focus 段由渲染层 keydown 实时读，
      // 门户重绑会走「关旧会话再建」，GNOME 上还要重弹授权框，焦点键的改动犯不着）
      if (written.some((k) => k.startsWith("Hotkeys.Global."))) hotkeys.apply();

      // [DesktopLyrics] 开关可能刚被改：控制器按磁盘现值对齐窗口（幂等 —— 设置页的 cfgSet
      // 与 control() 双写同值时，syncFromConf 只是空转一次）
      if (written.some((k) => k.startsWith("DesktopLyrics."))) desktopLyrics?.syncFromConf();

      // Liino 输出采样率：主进程持有引擎状态，落盘即下发；native 侧在下一首 Open 时生效。
      if (written.includes("Playing.AdaptiveRate")) {
        const on = process.platform === "linux"
          && /^(true|1|yes)$/i.test(String(msg?.patch?.["Playing.AdaptiveRate"] ?? "False"));

        audioAdaptiveRate = on;
        setAudioAdaptiveRate(on);
      }

      if (written.includes("Playing.AdaptiveRateSwitch")) {
        const on = process.platform === "linux"
          && /^(true|1|yes)$/i.test(String(msg?.patch?.["Playing.AdaptiveRateSwitch"] ?? "False"));

        audioAdaptiveRateSwitch = on;
        setAudioAdaptiveRateSwitch(on);
      }

      // 音乐缓存位置刚变：让 sidecar 立刻换目录（并搬走已有缓存），不必等重启。
      // apply:false = 只落盘不搬家（设置页换位置失败后的回滚走这条：sidecar 本来就没换成，
      // 再搬一次只是把几个 GiB 白复制两趟）。渲染层拿这次的结果回显，await 是有意的。
      const cacheApplied = written.includes("Playing.MusicCacheDir") && msg?.apply !== false
        ? await applyMusicCacheDir()
        : null;

      // 广播给其余窗口：配置真相是同一份文件，桌面歌词窗靠这条实时跟随字体/字号/翻译档位
      broadcastConfigChanged(written, msg?.patch ?? {});

      return { ok: true, written, cache: cacheApplied };
    }

    if (op === "reset") {
      const values = resetConfig();
      desktopLyrics?.syncFromConf(); // 重置模板里 Enabled=False：覆盖层随之收起
      broadcastConfigChanged(null); // null = 全量失效，监听方整表重载
      themePref = values["Style.Style"] ?? "dark";
      applyThemeSource();
      hotkeys.apply(); // 绑定整体回到默认
      audioAdaptiveRate = false;
      setAudioAdaptiveRate(false); // 模板默认 False
      audioAdaptiveRateSwitch = false;
      setAudioAdaptiveRateSwitch(false);
      void applyMusicCacheDir(); // 模板里 MusicCacheDir 为空：缓存位置回到平台默认

      return { ok: true, values };
    }

    if (op === "reveal") {
      const p = configFile();

      if (existsSync(p)) shell.showItemInFolder(p); // 文件管理器里高亮选中
      else void shell.openPath(CONFIG_DIR);

      return { ok: true };
    }

    return { ok: false, error: `unknown op: ${op}` };
  } catch (e) {
    log("[quaver] config op failed:", String(op), String(e));

    return { ok: false, error: String(e) };
  }
});

// Sparkle 插件管理桥：list = 扫描已装插件；install = 主进程代下载（规避渲染层 CORS）+ 可选
// sha256 校验 + 落盘（安装与更新同一条路径）；pick-local / install-local = 「添加本地插件」
// 两步（选文件读回 → 校验后落盘）；uninstall = 删目录；market = 主进程代取索引 JSON。
// 安全边界：插件 id 一律过 ^[a-z0-9][a-z0-9-]*$（同时是目录名，防穿越）；
// 启用策略在渲染层：主题安装后自动启用（外观设置立刻可选），普通插件默认不启用。
ipcMain.handle("quaver:sparkle", async (_e, msg) => {
  const op = msg?.op;

  try {
    if (op === "list") {
      const out = [];

      if (existsSync(SPARKLE_PLUGINS_ROOT)) {
        for (const name of await readdir(SPARKLE_PLUGINS_ROOT, { withFileTypes: true })) {
          if (!name.isDirectory() || !SPARKLE_ID_RE.test(name.name)) continue;
          const dir = join(SPARKLE_PLUGINS_ROOT, name.name);

          try {
            const manifest = JSON.parse(await readFile(join(dir, "plugin.json"), "utf8"));
            const st = await stat(join(dir, "plugin.json"));
            out.push({ id: name.name, dir, manifest, installedAt: Math.floor(st.mtimeMs) });
          } catch (err) {
            log("[quaver] sparkle: 跳过坏插件目录", name.name, String(err));
          }
        }
      }

      return { ok: true, plugins: out };
    }

    if (op === "install") {
      if (REDFLAG) return { ok: false, error: "安全模式（QUAVER_REDFLAG=1）下不允许安装插件" };
      const url = String(msg?.url ?? "");

      if (!/^https?:\/\//.test(url)) return { ok: false, error: "download URL 必须是 http(s)" };
      const meta = msg?.meta ?? {};
      const id = String(meta?.id ?? "").trim();

      if (!SPARKLE_ID_RE.test(id)) return { ok: false, error: "插件 id 不合法" };
      const versionError = sparkleHostVersionError(meta);

      if (versionError) return { ok: false, error: versionError };
      const buf = Buffer.from(await (await fetch(url, { signal: AbortSignal.timeout(30000) })).arrayBuffer());

      if (msg?.sha256) {
        const want = String(msg.sha256).toLowerCase();
        const got = createHash("sha256").update(buf).digest("hex");

        if (want && want !== got) return { ok: false, error: `sha256 校验失败（期望 ${want.slice(0, 12)}…，实际 ${got.slice(0, 12)}…）` };
      }

      await sparkleInstall(id, buf, meta);
      log("[quaver] sparkle: installed", id, `(${buf.length} bytes)`);

      return { ok: true, id };
    }

    if (op === "pick-local") {
      // 「添加本地插件」第一步：native 文件选择器 + 读文件。内容 base64 交渲染层做形状校验
      // （default export 需为 SparklePlugin），元数据从插件本体读出后再走 install-local。
      const r = await openDialog({
        title: "选择 Sparkle 插件文件",
        filters: [{ name: "Sparkle 插件（单文件 ESM）", extensions: ["js", "mjs"] }],
        properties: ["openFile"],
      });

      if (r.canceled || !r.filePaths[0]) return { ok: true, canceled: true };
      const buf = await readFile(r.filePaths[0]);

      return { ok: true, name: basename(r.filePaths[0]), dataBase64: buf.toString("base64") };
    }

    if (op === "install-local") {
      if (REDFLAG) return { ok: false, error: "安全模式（QUAVER_REDFLAG=1）下不允许安装插件" };
      // 第二步：渲染层已校验插件形状并回传本体与元数据；这里只负责落盘（与 market install 同布局）
      const meta = msg?.meta ?? {};
      const id = String(meta?.id ?? "").trim();

      if (!SPARKLE_ID_RE.test(id)) return { ok: false, error: "插件 id 不合法" };
      const versionError = sparkleHostVersionError(meta);

      if (versionError) return { ok: false, error: versionError };
      const buf = Buffer.from(String(msg?.dataBase64 ?? ""), "base64");

      if (!buf.length) return { ok: false, error: "插件内容为空" };
      await sparkleInstall(id, buf, meta);
      log("[quaver] sparkle: installed (local)", id, `(${buf.length} bytes)`);

      return { ok: true, id };
    }

    if (op === "uninstall") {
      const id = String(msg?.id ?? "");

      if (!SPARKLE_ID_RE.test(id)) return { ok: false, error: "插件 id 不合法" };
      const dir = join(SPARKLE_PLUGINS_ROOT, id);

      if (existsSync(dir)) await rm(dir, { recursive: true, force: true });
      log("[quaver] sparkle: uninstalled", id);

      return { ok: true };
    }

    if (op === "market") {
      const url = String(msg?.url ?? "");

      if (!/^https?:\/\//.test(url)) return { ok: false, error: "索引 URL 必须是 http(s)" };
      const r = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { accept: "application/json" } });

      if (!r.ok) return { ok: false, error: `HTTP ${r.status}` };

      return { ok: true, index: await r.json() };
    }

    return { ok: false, error: `unknown op: ${op}` };
  } catch (e) {
    log("[quaver] sparkle op failed:", String(op), String(e));

    return { ok: false, error: String(e) };
  }
});

// 应用自更新（设置-通用）：检查/下载/安装的执行端在 update.ts，渲染层负责编排与提醒
setupUpdaterIPC({ log });

// 自定义背景图（设置→外观→背景）：pick = 原生选图并落盘路径（图片本体不走 IPC，见 electron/background.ts）；
// info = 设置页回显用（路径 + 文件现在还在不在 —— 用户把图挪走/删掉时要能提示重选）。
ipcMain.handle("quaver:background", async (_e, msg) => {
  const op = msg?.op;

  try {
    if (op === "info") return { ok: true, ...backgroundInfo() };

    if (op === "pick") {
      const r = await openDialog({
        title: "选择背景图片",
        filters: [{ name: "图片", extensions: BG_DIALOG_EXTENSIONS }],
        properties: ["openFile"],
      });

      const picked = r.canceled ? "" : String(r.filePaths[0] ?? "");

      if (!picked) return { ok: true, canceled: true };

      // 对话框过滤器可以被用户切到「所有文件」，所以这里再核一次格式 —— 与 /api/bg 同一份白名单
      if (!backgroundMime(picked)) return { ok: false, error: `不支持的图片格式（只认 ${BG_DIALOG_EXTENSIONS.join(" / ")}）` };
      writeValues({ "Style.BackgroundImage": picked }); // 幂等兜底：渲染层也会写，这里保证主进程侧落盘
      log("[quaver] background ->", picked);

      return { ok: true, path: picked };
    }

    return { ok: false, error: `unknown op: ${op}` };
  } catch (e) {
    log("[quaver] background op failed:", String(op), String(e));

    return { ok: false, error: String(e) };
  }
});

// 凭证存储状态（**不含凭证本体**）：确认这次到底走的是密钥环还是 0600 明文，排查用。
// 只读，不提供「读取凭证」的入口 —— 凭证永不进渲染层。
// 本地/NAS 曲库（「本地音乐」页）：原生选目录 + 在文件管理器中显示。
// pick-folder 只回路径字符串，存库走渲染层的 /api/local/source/add（落盘真相在 local/library.ts）。
// reveal 只认曲目 id：路径从磁盘上的库文件现读（revealTarget），渲染层无法指定任意路径 ——
// 与 /api/bg 同一条「请求参数不参与拼路径」红线。
ipcMain.handle("quaver:local", async (_e, msg) => {
  const op = msg?.op;

  try {
    if (op === "pick-folder") {
      // purpose=cache-dir：音乐缓存位置（设置→通用→音乐缓存）。标题与初值不同，
      // 其余与曲库选目录同一套（只回路径字符串，落盘与下发由调用方各自负责）。
      const forCache = String(msg?.purpose ?? "") === "cache-dir";

      const r = await openDialog({
        title: forCache ? "选择音乐缓存位置（已有缓存会搬到新位置）" : "选择音乐文件夹（NAS 已挂载的目录同样适用）",
        properties: forCache ? ["openDirectory", "createDirectory"] : ["openDirectory"],
        defaultPath: forCache ? cacheDir() : undefined,
      });

      const picked = r.canceled ? "" : String(r.filePaths[0] ?? "");

      if (!picked) return { ok: true, canceled: true };

      return { ok: true, path: picked };
    }

    if (op === "reveal") {
      const t = revealTarget(String(msg?.id ?? ""));

      if (!t.ok || !t.path) return { ok: false, error: t.error ?? "无法定位文件" };
      shell.showItemInFolder(t.path);

      return { ok: true };
    }

    return { ok: false, error: `unknown op: ${op}` };
  } catch (e) {
    log("[quaver] local op failed:", String(op), String(e));

    return { ok: false, error: String(e) };
  }
});

ipcMain.handle("quaver:credential-info", () => {
  const st = credentialStore?.status() ?? { persist: "memory", backend: "none", reason: "主进程尚未初始化" };

  return { ok: true, ...st, dir: CONFIG_DIR, switch: keyringPick.switchValue ?? null, pickWhy: keyringPick.why };
});

ipcMain.on("quaver:close-action", (_e, action) => {  closeAction = action === "quit" ? "quit" : "tray";
  writeValues({ "Window.CloseAction": closeAction }); // 幂等兜底：渲染层已写过，值相同不产生抖动
  log("[quaver] close-action ->", closeAction);
});

// 焦点内热键 Ctrl+Q（渲染层转发）：真退出，不走「缩回托盘」的 close 拦截（before-quit 已置位）
ipcMain.on("quaver:quit", () => app.quit());

// 设置页查询全局热键注册现状（Linux 门户状态 / win·mac 登记数）
ipcMain.handle("quaver:hotkeys-info", () => hotkeys.info());

// 装载期同步快照：设置页据此立即决定是否渲染全局录制项（Wayland 隐藏，避免先闪后收）
ipcMain.on("quaver:hotkeys-info-sync", (e) => { e.returnValue = hotkeys.info(); });

// ——— 调试：开发者控制台（F12）与进程/内存自检 ———
// 入口只有一个：自检弹窗里的「开发者模式」按钮（设置 → 通用 → 调试）。**F12 不绑定** ——
// 本应用是插件宿主，DevTools 等于把渲染层控制台与网络面板交给任何能碰到键盘的人，
// 所以宁可多两次点击，也不要一个顺手就能按开的口子。

/** 外部子进程（sidecar / mpv / 看门狗）不在 Chromium 的进程表里，只能自己读。
 *  Linux 走 /proc，其余平台退到 ps；拿不到就返回 null —— 自检面板少一行，不该整块坏掉。 */
function rssKBOf(pid: number | null | undefined): number | null {
  if (!pid || pid <= 0) return null;

  try {
    if (process.platform === "linux") {
      const m = readFileSync("/proc/" + pid + "/status", "utf8").match(/^VmRSS:\s*(\d+) kB/m);

      return m ? Number(m[1]) : null;
    }

    const out = execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim();

    return out ? Math.round(Number(out) ) : null;
  } catch { return null; }
}

/** Pss（按比例摊掉共享页后的占用）：Linux 从 smaps_rollup 读，其余平台没有等价物 → null。
 *  为什么值得读：Chromium 各进程共享同一批映射（electron 二进制、ICU、字体、/dev/shm），
 *  RSS 逐行相加必然虚高，Pss 相加才接近真实占用。 */
function pssKBOf(pid: number | null | undefined): number | null {
  if (process.platform !== "linux" || !pid || pid <= 0) return null;

  try {
    const m = readFileSync("/proc/" + pid + "/smaps_rollup", "utf8").match(/^Pss:\s*(\d+) kB/m);

    return m ? Number(m[1]) : null;
  } catch { return null; }
}

const PROC_LABELS = {
  Browser: "主进程", Tab: "渲染进程（页面）", Page: "渲染进程", DevTools: "DevTools 窗口",
  GPU: "GPU 进程", Utility: "工具进程（网络/存储）", Zygote: "fork 池（zygote）",
  "Sandbox helper": "沙箱助手", "Pepper Plugin": "Pepper 插件", "Pepper Plugin Broker": "插件代理",
  Unknown: "未分类",
} as const;

ipcMain.handle("quaver:devtools", (_e, msg) => {
  const op = String(msg?.op ?? "");

  if (op !== "toggle" && op !== "open" && op !== "close" && op !== "state") return { ok: false, error: "unknown op: " + op };

  if (!win || win.isDestroyed()) return { ok: false, error: "主窗口还没起来" };

  if (op === "state" || op === "toggle") {
    const wasOpen = win.webContents.isDevToolsOpened();

    if (op === "toggle") win.webContents.toggleDevTools();
    const open = op === "state" ? wasOpen : !wasOpen;

    if (op === "toggle") log("[quaver] DevTools", open ? "打开（自检弹窗里的「开发者模式」）" : "关闭");

    return { ok: true, open };
  }

  if (op === "open") { win.webContents.openDevTools(); log("[quaver] DevTools 打开（自检弹窗里的「开发者模式」）"); return { ok: true, open: true }; }

  win.webContents.closeDevTools();

  return { ok: true, open: false };
});

// 开源致谢弹窗里的仓库链接。渲染层只传仓库地址，主进程限定为白名单内的 GitHub 仓库后
// 交系统浏览器打开 —— 应用窗口本身禁止 target=_blank / window.open 新建 BrowserWindow。
const CREDIT_REPOS = new Set([
  "electron/electron",
  "vitejs/vite",
  "amll-dev/applemusic-like-lyrics",
  "splayer-dev/lyric-kit",
  "team-quaver/quaver-sparkle",
  "team-quaver/typhoeus-go",
  "dbusjs/mpris-service",
  "l-1124/qqmusicapi",
  "byvoid/opencc",
]);

ipcMain.handle("quaver:credits-open", async (_e, rawUrl) => {
  try {
    const url = new URL(String(rawUrl ?? ""));
    const repo = url.pathname.replace(/^\/+|\/+$/g, "").toLowerCase();

    if (url.protocol !== "https:" || url.hostname !== "github.com" || url.search || url.hash || !CREDIT_REPOS.has(repo)) {
      return { ok: false, error: "不是允许打开的引用仓库" };
    }

    await shell.openExternal(`https://github.com/${repo}`);

    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
});

// 微云音乐授权页：仅放行官方 HTTPS 授权地址。Token 本体由 sidecar 保存，
// 渲染层只拿到授权链接和“是否完成”的状态。
ipcMain.handle("quaver:weiyun-auth-open", async (_e, rawUrl) => {
  try {
    const url = new URL(String(rawUrl ?? ""));

    if (
      url.protocol !== "https:"
      || url.hostname !== "www.weiyun.com"
      || url.pathname !== "/authorize/token"
      || !url.searchParams.get("code")
      || url.hash
    ) {
      return { ok: false, error: "不是允许打开的微云授权地址" };
    }

    await shell.openExternal(url.toString());

    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
});

// 评论验证页：上游在评论过频/需验证码时返回 VerifyUrl，交系统浏览器打开。
// 只放行腾讯 QQ 域名的 HTTPS 地址，避免把上游字段变成任意 URL 启动器。
ipcMain.handle("quaver:comment-verify-open", async (_e, rawUrl) => {
  try {
    const url = new URL(String(rawUrl ?? ""));
    const host = url.hostname.toLowerCase();

    if (url.protocol !== "https:" || (host !== "qq.com" && !host.endsWith(".qq.com")) || url.username || url.password) {
      return { ok: false, error: "不是允许打开的评论验证地址" };
    }

    await shell.openExternal(url.toString());

    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
});

// 进程/内存自检：一次拍平所有事实源，渲染层只负责摆出来（口径说明写在 DebugPanel 里）。
// 为什么不在渲染层自己量：Chromium 的多进程模型里，渲染层看不见主进程、GPU 进程与外部子进程。
ipcMain.handle("quaver:metrics", () => {
  const mainPid = win && !win.isDestroyed() ? win.webContents.getOSProcessId() : 0;

  const dlPid = desktopLyrics?.win && !desktopLyrics.win.isDestroyed()
    ? desktopLyrics.win.webContents.getOSProcessId() : 0;

  const procs = app.getAppMetrics().map((m: Electron.ProcessMetric) => {
    const label = PROC_LABELS[m.type];
    // 归属优先按 pid 认（webContents.getOSProcessId 是唯一可靠的对应关系）；认不出来的渲染进程
    // 明说「未归属」而不是套个窗名 —— 那多半是 DevTools 自己的进程，标错比标不出来更误导人。
    // Electron 的类型面把渲染进程种类写死成一份枚举，实际线上还见过 "Page"（旧版/别的宿主）——
    // 判据按字符串比，别被过时枚举挡住。
    const orphan = m.type === "Tab" || String(m.type) === "Page";

    const tag = m.pid === process.pid ? "主进程（本进程）"
      : m.pid === mainPid ? label + " · 主窗"
        : m.pid === dlPid ? label + " · 桌面歌词"
          : orphan ? label + " · 未归属（DevTools / 其它窗）"
            : m.name ? label + " · " + m.name : label;

    return {
      pid: m.pid, type: m.type, tag,
      rssKB: m.memory?.workingSetSize ?? 0,
      peakKB: m.memory?.peakWorkingSetSize ?? 0,
      // win32 有现成的 privateBytes（不与别进程共享的字节），Linux 用 smaps 的 Pss —— 同一个
      // 「真成本」口径；两处都没有时面板退到 RSS 并说明（macOS 的 getAppMetrics 不给 Pss）
      privKB: m.memory?.privateBytes ? Math.round(m.memory.privateBytes / 1024) : pssKBOf(m.pid),
      cpu: Number((m.cpu?.percentCPUUsage ?? 0).toFixed(1)),
    };
  }).sort((a, b) => b.rssKB - a.rssKB);

  const external = [
    { pid: sidecar?.child.pid, tag: "外部 · sidecar（typhoeus-go）" },
    // Liino 是同进程 FFI，没有外部 pid 可报（audioExternalPids 对它就返回空）
    ...audioExternalPids(),
  ].flatMap((x) => {
    const entry = { pid: x.pid ?? 0, tag: x.tag, rssKB: rssKBOf(x.pid), privKB: pssKBOf(x.pid) };

    return entry.rssKB === null ? [] : [entry];
  });

  const mem = process.memoryUsage();

  return {
    ok: true,
    app: {
      version: sparkleHostVersion(), packaged: app.isPackaged, platform: process.platform, arch: process.arch,
      electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node,
      configDir: CONFIG_DIR,
    },
    main: {
      pid: process.pid, rssKB: rssKBOf(process.pid) ?? Math.round(mem.rss / 1024),
      heapUsedMB: +(mem.heapUsed / 1048576).toFixed(1),
      heapTotalMB: +(mem.heapTotal / 1048576).toFixed(1),
      externalMB: +(mem.external / 1048576).toFixed(1),
      uptimeSec: Math.round(process.uptime()),
    },
    windows: { mainPid, dlPid },
    procs, external,
    totals: {
      chromiumRSSKB: procs.reduce((a, x) => a + x.rssKB, 0),
      externalRSSKB: external.reduce((a, x) => a + (x.rssKB ?? 0), 0),
      privKB: procs.reduce((a, x) => a + (x.privKB ?? 0), 0) + external.reduce((a, x) => a + (x.privKB ?? 0), 0),
      privKnown: procs.some((x) => x.privKB !== null),
      count: procs.length + external.length,
    },
  };
});

// Liino 实时诊断（临时排障口）：读当前 DSP 级别表，判断“状态在走但无电平”这类输出断点。
ipcMain.handle("quaver:audio-diag", async () => {
  const engine = getAudioEngine();

  if (engine.kind !== "liino") return { backend: engine.kind, level: null };

  try {
    const player = engine.kind === "liino" ? engine.player : null;

    return { backend: "liino", level: player ? JSON.parse(player.level() ?? "{}") : null };
  } catch (e) { return { backend: "liino", level: null, error: String(e) }; }
});


ipcMain.on("quaver:win", (_e, action) => {
  if (!win) return;

  if (action === "min") win.minimize();
  // 全屏下「最大化」钮语义 = 还原（画廊模式从全屏退出），否则按最大化 ⇄ 还原切换
  else if (action === "max") {
    if (win.isFullScreen()) win.setFullScreen(false);
    else win.isMaximized() ? win.unmaximize() : win.maximize();
  }
  else if (action === "close") win.close();
  // 画廊模式（渲染层「正在播放页」全屏化）：显式给目标态而不是翻转 —— 渲染层据此维护
  // 「全屏由正在播放页接管」的标志，避免与用户的 WM 手势互相打架
  else if (action === "fullscreen") win.setFullScreen(true);
  else if (action === "unfullscreen") win.setFullScreen(false);
});

// 渲染层同步读全屏态（sendSync：与 config-sync 同理，装载期就要拿到确定值）
ipcMain.on("quaver:win-sync", (e) => {
  e.returnValue = { fullscreen: !!win?.isFullScreen(), maximized: !!win?.isMaximized() };
});

// 装饰模式切换（CSD<->SSD）：frame 只能在构造时给定 → 记住几何、拆掉旧窗、重建。
// rebuilding 标志防止 window-all-closed 在拆窗瞬间退出应用。
ipcMain.on("quaver:decor", (_e, mode) => {
  const next = mode === "ssd" ? "ssd" : "csd";
  writeValues({ "Window.Decor": next }); // 幂等兜底：渲染层已写过，这里保证主进程侧落盘

  if (next === decorMode) return;
  const bounds = win?.getBounds();
  const maximized = win?.isMaximized();
  decorMode = next;
  log("[quaver] decor ->", next);
  // 拆窗**不暂停**：mpv 引擎活在渲染层之外，播放跨重建自然延续（声音不断）。
  // 重建后的新页面启动时经 quaver:audio snapshot 问引擎要真实播放态（位置/时长/暂停），
  // 直接接管引擎里正在放的那条流 —— 引擎随后照常向新窗口广播 state 进度。
  // 拆窗前让渲染层立刻落一次会话存档：接管后 UI 显示的队列/指针要与 mpv 正在放的
  // 对齐（平时存档走 5s 节流 + pagehide，而 destroy() 不保证触发 pagehide）。
  rebuilding = true;
  const wc = win?.webContents;

  const rebuild = () => {
    if (!defaultMenu) defaultMenu = Menu.getApplicationMenu(); // 兜底：切走前若默认菜单已被摘，无从还原
    win?.destroy();
    createWindow().then(() => {
      if (win && bounds) win.setBounds(bounds);

      if (win && maximized) win.maximize();
      applyMenu();
    }).finally(() => (rebuilding = false));
  };

  // 页面若已挂死别卡住重建：flush 最多等 1s
  const flush = wc && !wc.isDestroyed()
    ? wc.executeJavaScript("window.dispatchEvent(new Event('quaver:flush-session'))").catch(() => {})
    : Promise.resolve();

  Promise.race([flush, new Promise((r) => setTimeout(r, 1000))]).then(rebuild);
});

// Wayland：本机 Electron 44 默认 ozone 平台即可，不加任何 ozone 相关开关。
// 但要关掉 Electron 内嵌 Chromium 的 MPRIS mediator：渲染层 HTML5 音频开播后，
// Chromium 自己会注册 org.mpris.MediaPlayer2.chromium.instance<pid>（Identity 用页面标题），
// 与进程内 Quaver MPRIS 服务在总线上双条目并存、互抢桌面部件/媒体键（实测 electron#18253 workaround）。
// Quaver 不用 navigator.mediaSession 挂 MPRIS，全局媒体键由 electron/mpris.ts 提供。
// MediaSessionService 仅 Linux 关：win/mac 的系统媒体控件（SMTC / Now Playing）恰恰依赖
// 渲染层 navigator.mediaSession（src/mpris.ts），关掉 MediaSessionService 它们就全瞎了。
// AutofillServerCommunication 与媒体键无关，全平台关：本应用没有表单自动填充，省掉它的
// 服务端通信与常驻状态（内存优化）。合成一次 appendSwitch —— disable-features 不发两次。
const disabledFeatures = ["AutofillServerCommunication"];

if (process.platform === "linux" && !process.env.QUAVER_KEEP_MEDIATOR) {
  disabledFeatures.push("MediaSessionService", "HardwareMediaKeyHandling");
}

app.commandLine.appendSwitch("disable-features", disabledFeatures.join(","));

// 平滑滚动 + 强制硬件加速：--enable-smooth-scrolling 走合成器滚动动画，
// --ignore-gpu-blocklist 连 GPU 黑名单里的老卡/软渲染也强制走硬件路径；
// Electron 默认开硬件加速，但旧机型可能命中黑名单，这里显式钉死开启口径。
app.commandLine.appendSwitch("enable-smooth-scrolling");

app.commandLine.appendSwitch("ignore-gpu-blocklist");

// 渲染进程 V8 老生代上限：本应用的数据面很小（千首级歌单/队列也就几 MB 的 JS 对象），V8 默认
// 无上限会按堆增长启发式惰性扩堆，渲染进程 RSS 轻松上 400MB。钉一个 256MB 顶部逼 V8 提前回收，
// 行为零变化（正常使用远碰不到这个顶）。js-flags 只作用于 Chromium 子进程（渲染层/工具进程），
// 主进程的 Node V8 不受影响。
app.commandLine.appendSwitch("js-flags", "--max-old-space-size=256");

// 进程身份：开发态跑的是 node_modules/electron 那份二进制，ps/top/任务管理器里会显示
// "electron" —— 用户看到的是「一个 Electron 进程」而不是 Quaver Music。产品名在
// package.json 里（productName / desktopName），这里把进程标题也钉成同一个名字；
// 打包态二进制本身就叫 quaver，这一行只是让开发态与发布态在进程列表里长得一样。
process.title = "Quaver Music";

log("[quaver] main.ts entered, app name:", app.name || "(unset)");

// 先抓一份 Electron 默认菜单（SSD 模式用），随后按 decorMode 应用。
let defaultMenu = Menu.getApplicationMenu();

applyMenu();

// 单实例：重复启动聚焦已有窗口（防止误开多份 preview/日志串台）
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    // 缩放到托盘时再次启动 = 唤回窗口（showWindow 处理 min/hidden 两种情况）
    showWindow();
  });
}

// 勿用顶层 await：Electron 对 ESM 主进程中挂起在 await 的模块引导不完整（实测 whenReady 永不兑现）
app.whenReady().then(() => {
  log("[quaver] app ready");

  // 听歌识曲的 display-capture 授权：只接受本机应用页，Windows 顺手给 loopback 音频。
  // Linux 的系统声音走 recognition-capture.ts 的 monitor source（Chromium loopback 不覆盖 Linux）。
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    if (!/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(request.securityOrigin)) {
      callback(null);

      return;
    }

    try {
      const [source] = await desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: { width: 0, height: 0 },
      });

      if (!source) {
        callback(null);

        return;
      }

      const audio = process.platform === "win32" ? { audio: "loopback" as const } : {};

      callback({ video: source, ...audio });
    } catch {
      callback(null);
    }
  });

  // ——— 凭证存储：ready 之后第一件事就是把「这次到底拿到了什么后端」问清楚 ———
  // 探测（选开关）与校验（认不认）是两件事：这里只信 safeStorage 的自报，落在 basic_text 一律不用。
  let plan;

  try {
    plan = evaluateKeyring({ platform: process.platform, safeStorage, requested: securityConf.backend, mode: securityConf.store });
  } catch (e) {
    plan = { persist: "memory", backend: "none", reason: `探测失败：${String(e)}` };
  }

  credentialStore = new CredentialStore({ dir: CONFIG_DIR, safeStorage, plan, log });
  weiyunAuthStore = new CredentialStore({ dir: CONFIG_DIR, safeStorage, plan, log, storeName: WEIYUN_STORE_NAME });
  log(`[quaver] 凭证存储: ${plan.persist}（${plan.backend}）— ${plan.reason}`);

  if (keyringPick.switchValue) log(`[quaver] --password-store=${keyringPick.switchValue}（${keyringPick.why}）`);

  if (plan.persist === "keyring") {
    // 升级遗留的明文 credential.json：读一次 → 加密存进密钥环 → 回读校验 → 删掉。之后磁盘上只有密文。
    if (credentialStore.migrateLegacy() === "migrated") log("[quaver] 明文 credential.json 已迁入密钥环并删除");

    if (weiyunAuthStore.migrateLegacyNamed(join(CONFIG_DIR, WEIYUN_LEGACY_NAME), WEIYUN_LEGACY_NAME) === "migrated") {
      log("[quaver] 明文微云授权已迁入密钥环并删除");
    }
  } else {
    log("[quaver] 警告：系统密钥管理器不可用，凭证只驻内存 —— 本次登录关掉应用就没了，需要重新扫码。",
        "修法：起 KWallet / gnome-keyring，或在 quaver.conf 的 [Security] KeyringBackend 里显式指定后端。",
        "（本应用不会把凭证以明文写到磁盘上，所以没有「退回明文」这一档。）");
  }

  // 深浅色来源必须在建窗之前定好：窗口一创建，渲染进程就会带着当时的 color scheme 起来
  try {
    applyThemeSource();
    // 系统配色变化：只在「跟随系统」时接管（明/暗固定档下系统怎么变都与本应用无关）。
    // 不用 nativeTheme 的 updated 事件 —— 我们把 themeSource 写死成 dark/light 之后，
    // Electron 就不再去问系统了，那个事件自然不会来；盯文件才是真来源。
    watchSystemTheme(() => {
      if (themePref !== "dark" && themePref !== "light") applyThemeSource();
      refreshTrayImage(); // 桌面配色变了：托盘图跟外壳底色走，跟应用窗口主题档位无关
    });
    // macOS：菜单栏的深浅只认系统设置（见 trayAppearance 那段注释），单独盯一份 —— 非 mac 上
    // 这个 watcher 自己什么都不做（readMacShellTheme 恒 null）。
    watchMacShellTheme(() => refreshTrayImage());
    // Windows：任务栏/通知区域只认注册表，而注册表没有 mtime 可盯 → 定时轮询（见 systheme.ts）。
    // 不能只靠 nativeTheme 的 updated：我们把 themeSource 写死成应用主题后，Chromium 那边的
    // 「配色变了」未必再发得出来，那时托盘图就会一直停在启动时挑的那份。
    watchWindowsShellTheme(() => refreshTrayImage());
  } catch (e) {
    log("[quaver] system theme watch failed:", String(e));
  }

  // —— Linux 桌面集成（模块 linux-desktop.ts）——
  // app_id（red.0w0.quaver）→ applications/<ID>.desktop → hicolor 图标，是各桌面取窗口图标、
  // 任务栏分组与门户鉴权的唯一链路。打包态只有被集成工具接管才有人装，所以打包态自装；
  // 开发态（pnpm app → electron .）**明确不自装**：那份条目的 Exec 写死「当前 electron + 仓库
  // ui/」，落进启动器就是个常驻的、跟着仓库状态漂移的开发实例，污染条目而非修身份。
  // 开发态只清掉本模块以前写下的开发态托管条目；X11 窗口图标走 BrowserWindow 的
  // _NET_WM_ICON（见上文），不依赖这份文件。异步放行不挡启动；失败只在日志记账。
  if (process.platform === "linux") {
    if (!app.isPackaged && !process.env.APPIMAGE) {
      const r = removeDevManagedDesktopEntry({ desktopId: DESKTOP_ID, devMarker: UI_ROOT });

      if (r.removed) log("[quaver] linux-desktop: 开发态不再自装条目，已清掉历史开发态条目", r.desktopFile);
    } else {
      // Exec 指向「当前这份应用」：AppImage 运行时优先本体（$APPIMAGE 由运行时注入）；解包目录
      // 直跑时退回同目录的 AppRun —— 这里的 existsSync **不能省**：distro 包（deb/rpm/pacman）
      // 装到 /opt/<productName>，那份布局里只有可执行文件，没有 AppRun，盲猜出来的路径是个死
      // 链接（踩过：桌面项里写死 /opt/Quaver Music/AppRun，点不开）；其余按可执行文件本身走
      const appRun = join(dirname(process.execPath), "AppRun");

      const exec = process.env.APPIMAGE
        ? `${quoteExecPath(process.env.APPIMAGE)} --no-sandbox %U`
        : existsSync(appRun)
          ? `${quoteExecPath(appRun)} --no-sandbox %U`
          : `${quoteExecPath(process.execPath)} %U`;

      installLinuxDesktopIntegration({
        desktopId: DESKTOP_ID,
        name: app.getName(),
        comment: PKG_META.description ?? "",
        exec,
        iconSourceDir: buildRes("icons"),
        log,
      }).then((r) => {
        if (r.desktopAction === "written") log("[quaver] linux-desktop: 已写", r.desktopFile);

        if (r.desktopAction === "system") log("[quaver] linux-desktop: 让位给系统条目", r.systemDesktopFile);

        if (r.desktopAction === "system-cleaned") log("[quaver] linux-desktop: 让位给系统条目并清掉旧副本", r.systemDesktopFile);

        if (r.iconsWritten.length) log("[quaver] linux-desktop: hicolor 图标已同步:", r.iconsWritten.join(" "));
      }).catch((e) => log("[quaver] linux-desktop failed:", String(e)));
    }
  }

  // 开发态 macOS：Dock 显示的是 electron 壳的图标；打包态用 bundle 内嵌 icns，无需此步
  if (process.platform === "darwin" && !app.isPackaged && app.dock) {
    try { app.dock.setIcon(buildRes("icon.png")); } catch {}
  }

  // 桌面歌词控制器：先于主窗与托盘构造 —— IPC 通道在页面加载前就位（sendSync 问路 /
  // 主窗桥启动即推快照都经它中转），托盘首帧菜单也要读它的状态。依赖全走惰性取值器，
  // 主窗与 appUrl 晚建不冲突。
  desktopLyrics = new DesktopLyricsController({
    log,
    getUrl: () => appUrl,
    getMainWindow: () => win,
    isQuitting: () => quitting,
    refreshTrayMenu: () => refreshTrayMenu(),
    crotchet: CROTCHET,
    // 控制器自发写盘（Enabled 的托盘/✕ 路径）同样广播增量 —— 渲染层内存不跟进，
    // cfgSet 的「值没变」短路就会把「再开一次」吃掉（关了打不开的根因，见 desktop-lyrics.ts:persistConf）
    broadcastConfig: (values) => broadcastConfigChanged(Object.keys(values), values),
  });

  // MPRIS 服务先于主窗建立：渲染层启动后的第一帧快照不会丢。
  try { startMpris(); } catch (e) { log("[quaver] mpris init failed:", String(e)); }

  createWindow().catch((e) => {
    log("[quaver] startup failed:", String(e && e.stack || e));
    app.quit();
  });

  try { createTray(); } catch (e) { log("[quaver] tray init failed:", String(e)); }

  // 换托盘图的三条触发：①nativeTheme 的 updated（应用主题档位切换、以及 mac 上的系统配色切换会发；
  // Windows 上未必 —— 见 systheme.ts:watchWindowsShellTheme 那条）②Linux 的 watchSystemTheme
  // ③Windows 的 watchWindowsShellTheme（Electron 在 KDE 下看不见真实配色变化、在 Windows 上也未必发事件）。
  // 换图本身很便宜（两张 256² 缩到 16/32），不做去重。
  nativeTheme.on("updated", () => refreshTrayImage());

  try { hotkeys.apply(); } catch (e) { log("[quaver] hotkeys init failed:", String(e)); }
});

app.on("window-all-closed", () => { if (!rebuilding) app.quit(); });

// 注销/登出：会话管理器对本进程发 SIGTERM（超时后 SIGKILL）。不接住的话默认行为是立刻死，
// will-quit 等收尾不会跑 —— sidecar/mpv 全成孤儿，mpv 继续放歌。这里先清子进程再退；
// 期间被 SIGKILL 的极端场景由 mpv 看门狗兜底（父死 → 管道断 → mpv 必死，见 engine.ts）。
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(sig, () => {
    log("[quaver] signal:", sig, "— 清理子进程后退出");

    try { shutdownAudioEngine(); } catch {}

    try { sidecar?.child.kill(); } catch {}

    if (mprisRetry) { clearTimeout(mprisRetry); mprisRetry = null; }

    try { mpris?.destroy(); } catch {}

    // app.exit 不触发 will-quit（上面已手动清理）；显式接信号后也不再用默认终止
    app.exit(0);
  });
}

app.on("will-quit", () => {
  try { hotkeys.destroy(); } catch {} // win/mac 反注册系统级热键；Linux 关门户会话

  try { sidecar?.child.kill(); } catch {}

  if (mprisRetry) { clearTimeout(mprisRetry); mprisRetry = null; }

  try { mpris?.destroy(); } catch {}

  try { shutdownAudioEngine(); } catch {}
});
