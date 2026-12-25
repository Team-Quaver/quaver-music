// Quaver — 应用自更新（渲染层编排）：检查 → 提醒（更新日志弹窗）→ 确认 → 下载 → 安装。
//
// 分工：纯逻辑（版本比较/安装包挑选/notes 渲染）在 update-core.ts；执行端（GitHub API 代理/
// 流式下载/AppImage 原位替换/包管理器联动）在主进程 electron/update.ts；本文件只串流程。
//
// 渠道口径见 update-core.ts 头注（Stable / Beta / Nightly 三个渠道可互相更换）。两种意图分开：
//   - 同渠道升级：目标必须比当前新（自动检查默认开，绝不静默安装 —— 先弹窗展示更新日志，
//     用户点「立即更新」才动文件；「跳过此版本」记进 Update.LastNotified）。
//   - 渠道切换：设置里选的渠道 ≠ 当前构建所属渠道（buildChannel）→ 按「换一份构建」判定，
//     同版号乃至回退都提示，用户点的按钮也从「立即更新」变成「立即切换」。
// 「当前构建所属渠道」由当前构建的版本串判定（打包态版本带短 sha = nightly），不额外落盘，
// 所以换版本/重装都不会失配。
// 边角：手动下载 nightly 覆盖安装、但设置里始终是默认的 Stable 时，启动会被提醒一次
// 「切换到正式版」—— 这是刻意的（「选中的渠道」就是唯一的意图信号，而它说 Stable），
// 点「暂不切换」即记进 Update.LastNotified，不再打扰。
import {
  GITHUB_REPO, buildChannel, decideUpdate, normalizeRelease, parseVersion, pickAsset, pickBetaRelease,
  type AssetKind, type LinuxPkgKind, type ReleaseAsset, type ReleaseInfo, type UpdateDecision,
} from "./update-core";
import { getAutoCheck, getUpdateChannel, getLastNotified, type UpdateChannel } from "./prefs";
import { showUpdateDialog } from "../components/UpdateDialog";
import { toast } from "./toast";
import type { JsonValue } from "./json-value";

const errText = <T>(e: T) => (e instanceof Error ? e.message : String(e));
const bridge = () => window.quaverUpdate;

// ——— 平台档案 ———

/** 商店托管的安装方式：更新由商店审核链路推送，应用内不下载不安装（弹窗只提醒等待）。 */
export type StoreManaged = "spark" | "linglong" | null;

/** 商店名（提醒文案用）。spark=APM 琥珀容器（星火分发），linglong=如意玲珑容器。 */
export const STORE_NAMES: Record<Exclude<StoreManaged, null>, string> = {
  spark: "星火应用商店",
  linglong: "如意玲珑商店",
};

export interface PlatformInfo {
  platform: string;
  arch: string;
  /** $APPIMAGE 在位 = AppImage 运行态（应用内原位替换更新）；否则是发行版包安装（deb/rpm/flatpak 下载后确认安装） */
  appimage: string | null;
  /** Linux 原生包偏好（deb / rpm / pacman / flatpak，flatpak 沙箱认 /.flatpak-info）；非 Linux、认不出或商店托管时为 null */
  pkg: LinuxPkgKind | null;
  /** 商店托管（spark=星火/APM，linglong=如意玲珑）：不挑包、不下载，弹窗改为「等待商店推送」 */
  store: StoreManaged;
  packaged: boolean;
  version: string;
}

export async function getPlatformInfo(): Promise<PlatformInfo | null> {
  const r = await bridge()?.invoke?.({ op: "platform" }).catch(() => null);

  if (!r || r.ok !== true) return null;

  const info = platformInfoOf(r);

  return info;
}

/** 主进程 platform 分支 → PlatformInfo（字段逐项取，缺项按 null/false 兜底）。 */
function platformInfoOf(r: import("../../electron/bridge-types.ts").UpdateReply): PlatformInfo | null {
  if (!r.platform) return null;

  return {
    platform: r.platform,
    arch: r.arch ?? "",
    appimage: r.appimage ?? null,
    pkg: pkgKindOf(r.pkg),
    store: storeKindOf(r.store),
    packaged: r.packaged === true,
    version: r.version ?? "",
  };
}

/** 包型白名单：主进程只回这四档（或 null）。 */
function pkgKindOf(value: string | null | undefined): PlatformInfo["pkg"] {
  return value === "deb" || value === "rpm" || value === "pacman" || value === "flatpak" ? value : null;
}

/** 商店托管白名单：spark / linglong（或 null）。 */
function storeKindOf(value: string | null | undefined): PlatformInfo["store"] {
  return value === "spark" || value === "linglong" ? value : null;
}

/** 浏览器 dev（无桥）的兜底识别：够 check 用，下载/安装反正无桥不可用。 */
function guessPlatform() {
  const ua = navigator.userAgent;
  const platform = /Win/.test(ua) ? "win32" : /Mac/.test(ua) ? "darwin" : "linux";
  const arch = /(aarch64|arm64)/i.test(ua) ? "arm64" : "x64";

  return { platform, arch };
}

// ——— 检查 ———

export interface UpdateInfo {
  channel: UpdateChannel;
  /** 当前正在运行的构建所属渠道（由版本串判定，不是设置里选的那个） */
  installedChannel: UpdateChannel;
  /** installedChannel ≠ channel → 本次是「换渠道」而非同渠道升级 */
  switching: boolean;
  /** 当前构建的版本串（打包态取 app.getVersion()，否则 __APP_VERSION__） */
  current: string;
  decision: UpdateDecision;
  release: ReleaseInfo;
  picked: { asset: ReleaseAsset; kind: AssetKind } | null;
  /** 与 Update.LastNotified 一致：自动检查命中时不再弹窗 */
  skipped: boolean;
  /** 当前是 AppImage 运行方式（AppImage 产物可原位替换的前提） */
  canReplaceAppimage: boolean;
  /** 商店托管安装（spark/linglong）：picked 恒为 null，弹窗只提醒「等商店更新」 */
  store: StoreManaged;
  /** 打包态（dev / 浏览器为 false）—— 换渠道提醒只在真装出来的构建上自动弹 */
  packaged: boolean;
}

export type CheckResult =
  | { status: "up-to-date"; channel: UpdateChannel }
  | { status: "available"; channel: UpdateChannel; info: UpdateInfo }
  | { status: "error"; channel: UpdateChannel; error: string };

/** 渠道还没有可发布版本的提示文案（stable / beta / nightly 各一档）。 */
const noReleaseText = (channel: UpdateChannel): string =>
  channel === "nightly" ? "Nightly 渠道还没有构建"
  : channel === "beta" ? "Beta 渠道还没有预发布版本"
  : "还没有正式发布版";

/** GitHub API 请求 → 归一化后的目标 ReleaseInfo。
 *  stable/nightly 各是一个固定接口；beta 没有「latest prerelease」接口，取列表后按 tag + prerelease 自己挑。 */
async function fetchChannelRelease(channel: UpdateChannel, raw: JsonValue): Promise<{ release?: ReleaseInfo; error?: string }> {
  if (channel !== "beta") return { release: normalizeRelease(raw) };
  const release = pickBetaRelease(raw);

  return release ? { release } : { error: noReleaseText(channel) };
}

export async function checkUpdate(channel: UpdateChannel = getUpdateChannel()): Promise<CheckResult> {
  try {
    const b = bridge();
    // 平台档案与 release 请求互不依赖，并发发出去（平台档案还要定「当前构建渠道」）
    const pfP: Promise<PlatformInfo | null> = b?.invoke ? getPlatformInfo() : Promise.resolve(null);
    let raw: JsonValue = null;

    if (b?.invoke) {
      const r = await b.invoke({ op: "fetch-release", channel });

      if (!r?.ok) return { status: "error", channel, error: r?.error ?? "GitHub API 请求失败" };
      // beta 走列表（主进程不认版本号，原样递上来由渲染层挑）；其余是单个 release
      raw = (channel === "beta" ? r.releases : r.release) ?? null;
    } else {
      // 浏览器 dev：api.github.com 允许跨域，检查这一步仍然能跑（下载/安装需壳层）
      // stable=latest（自动排除 prerelease）；nightly=精确 tag；beta=releases 列表
      const path = channel === "nightly" ? "releases/tags/nightly" : channel === "beta" ? "releases?per_page=100" : "releases/latest";

      const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/${path}`, {
        headers: { Accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(15000),
      });

      if (res.status === 404) return { status: "error", channel, error: noReleaseText(channel) };

      if (!res.ok) return { status: "error", channel, error: `GitHub API HTTP ${res.status}` };
      raw = await res.json();
    }

    const fetched = await fetchChannelRelease(channel, raw);

    if (!fetched.release) return { status: "error", channel, error: fetched.error ?? "GitHub API 请求失败" };
    const release = fetched.release;

    const pf = await pfP;
    const { platform, arch } = pf ?? guessPlatform();
    // 版本真相优先取打包态的 app.getVersion()（CI 用 extraMetadata 写进去的就是同一个版本号）：
    // __APP_VERSION__ 是构建期注入的，dev 下落在 git tag 上，两者都可能不是「正在跑的这份」。
    const current = pf?.version && parseVersion(pf.version) ? pf.version : __APP_VERSION__;
    const installedChannel = buildChannel(current);
    const switching = channel !== installedChannel;

    const decision = decideUpdate(current, channel, release, { switch: switching });

    if ("error" in decision) return { status: "error", channel, error: decision.error };

    return {
      status: decision.available ? "available" : "up-to-date",
      channel,
      info: {
        channel,
        installedChannel,
        switching,
        current,
        decision,
        release,
        // 商店托管（APM/玲珑）→ 不挑包：下载 deb/AppImage 换不了容器里的这份安装，弹窗走「等商店」提醒。
        // Linux 挑包口径按当前运行方式定：AppImage 运行 → AppImage（原位替换）；
        // 发行版包 / Flatpak 安装 → 对应的 deb/rpm/flatpak（下载后经 kdialog/zenity 确认再安装）。其余平台/认不出的发行版沿用默认。
        picked: decision.available && !pf?.store
          ? pickAsset(platform, arch, release.assets, platform === "linux" && !pf?.appimage ? pf?.pkg ?? null : null)
          : null,
        skipped: decision.key === getLastNotified(),
        canReplaceAppimage: !!pf?.appimage,
        store: pf?.store ?? null,
        packaged: !!pf?.packaged,
      },
    };
  } catch (e) {
    return { status: "error", channel, error: errText(e) };
  }
}

// ——— 下载 / 安装 ———

/** Linux 包管理器安装的进度回报（主进程确认后执行安装命令，结束后推）。
 *  completed=false = 没等到退出码（脚本中止 / 超时）；removed=true = 安装包已被自动删除。 */
export interface InstallDone {
  id: string;
  ok: boolean;
  completed: boolean;
  removed: boolean;
  error: string;
  /** 失败时包管理器的输出末尾（stdout/stderr），弹窗用来展示具体退出原因 */
  detail?: string;
}

const installDoneCbs = new Map<string, (r: InstallDone) => void>();

if (typeof window !== "undefined") {
  window.quaverUpdate?.onInstallDone?.((p) => {
    const cb = installDoneCbs.get(p.id);

    // 一次性：安装结束只回报一次
    if (cb) { installDoneCbs.delete(p.id); cb(p); return; }

    // 弹窗已关（用户选了「在后台继续」）：结果没处展示，至少 toast 告诉一句，
    // 成功时提醒退出应用才生效 —— 安装包已由主进程删掉，这里不再提它。
    if (p.ok) toast("更新安装完成，退出 Quaver Music 后重新打开即可使用新版本", "ok");
    else toast(`更新安装失败：${p.error}`, "err");
  });
}

/** 一次包管理器安装的等待句柄。 */
export interface InstallWaiter {
  promise: Promise<InstallDone>;
  /** 解除登记（弹窗关掉、不再关心结果时） */
  cancel: () => void;
}

/** 等某次包管理器安装的结局。**必须在起安装前**登记 —— 命令可能秒退，结果事件不会等人。 */
export function waitInstallDone(id: string): InstallWaiter {
  const promise = new Promise<InstallDone>((resolve) => { installDoneCbs.set(id, resolve); });

  return { promise, cancel: () => { installDoneCbs.delete(id); } };
}

/** 进度按整百分比从主进程推上来，这里按下载 id 分发给当前订阅者（弹窗）。 */
const progressCbs = new Map<string, (received: number, total: number) => void>();

if (typeof window !== "undefined") {
  window.quaverUpdate?.onProgress((p) => progressCbs.get(p.id)?.(p.received, p.total));
}

export interface DownloadHandle {
  id: string;
  promise: Promise<{ path: string; deduped?: boolean; alreadyReplaced?: boolean }>;
  cancel: () => void;
}

/**
 * 下载更新包。落盘位置三选一：AppImage 原位替换 → $APPIMAGE 同目录（rename 原子替换不可跨文件系统）；
 * deb/rpm/pacman/flatpak → 用户「下载」目录（下载完经 kdialog/zenity 确认后跑包管理器，装好自动删包）；
 * 其余（exe/dmg）→ 系统临时目录。resolve 的是落盘路径（不是「安装完成」）。
 * 主进程按 asset.sha256（GitHub digest）校验完整性；已有校验通过的本地包时不重复下载
 * （deduped=true；AppImage 本体已是目标构建时 alreadyReplaced=true，收尾直接进「重启」）。
 */
export function downloadUpdate(
  info: UpdateInfo,
  onProgress: (received: number, total: number) => void,
): DownloadHandle {
  const id = `upd-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;

  const promise = (async () => {
    try {
      const ipc = bridge();

      if (!ipc?.invoke) throw new Error("下载更新需要在桌面端运行");
      progressCbs.set(id, onProgress);
      const pf = await getPlatformInfo();
      const picked = info.picked;

      if (!picked) throw new Error("没有可下载的安装包");

      const mode = picked.kind === "appimage" && pf?.appimage ? "replace-appimage"
        : isPackageKind(picked.kind) ? "downloads"
        : "installer";

      const r = await ipc.invoke({
        op: "download", id, url: picked.asset.url, mode,
        sha256: picked.asset.sha256 || undefined,
      });

      if (!r?.ok) throw new Error(r?.error ?? "下载失败");

      return { path: String(r.path), deduped: !!r.deduped, alreadyReplaced: !!r.alreadyReplaced };
    } finally {
      progressCbs.delete(id);
    }
  })();

  return {
    id,
    promise,
    cancel: () => { void bridge()?.invoke?.({ op: "cancel-download", id }); },
  };
}

/** 走「下载 → 确认 → 包管理器」的包型（AppImage 原位替换、exe/dmg 各有各的路）。 */
export function isPackageKind(k: AssetKind): k is "deb" | "rpm" | "pacman" | "flatpak" {
  return k === "deb" || k === "rpm" || k === "pacman" || k === "flatpak";
}

export type InstallStep =
  | { type: "appimage-replaced" }
  | { type: "installer-ready"; path: string }
  /** deb/rpm/pacman/flatpak：已确认并在后台执行安装命令，结果经 onInstallDone 回来 */
  | { type: "package-installing"; path: string; command: string }
  /** 起不了确认框 / 安装工具：把命令给用户手动执行 */
  | { type: "package-manual"; path: string; command: string }
  | { type: "installer-opened" };

/** 下载完成后的收尾：AppImage 原位替换；exe 等用户点「退出并安装」；
 *  deb/rpm/pacman/flatpak 先弹 kdialog/zenity 确认再跑包管理器（装好自动删包）；dmg 交给系统挂载。 */
export async function finalizeInstall(info: UpdateInfo, path: string, id = ""): Promise<InstallStep> {
  const picked = info.picked;
  const ipc = bridge();

  if (!picked) throw new Error("没有可安装的包");

  if (!ipc?.invoke) throw new Error("安装更新需要在桌面端运行");

  const kind = picked.kind;

  if (kind === "appimage") {
    const r = await ipc.invoke({ op: "apply-appimage", path });

    if (!r?.ok) throw new Error(r?.error ?? "AppImage 替换失败");

    return { type: "appimage-replaced" };
  }

  if (kind === "exe") return { type: "installer-ready", path };

  // deb/rpm/pacman/flatpak：主进程先弹 kdialog/zenity 确认，确认后才起包管理器。
  // 用户取消 = 抛「已取消」由弹窗静默回到确认态；安装结果（成功即删包）经 onInstallDone 回来；
  // 缺少确认框 / 工具时退化成「手动执行这条命令」。
  if (isPackageKind(kind)) {
    const r = await ipc.invoke({ op: "install-linux-package", kind, path, id });

    if (r?.ok) return { type: "package-installing", path, command: String(r.command ?? "") };

    if (r?.canceled) throw new Error("已取消安装");

    // 起不了确认框 / 安装工具时要能被用户看到命令 —— 交给弹窗展示（见 package-manual）
    if (r?.command) return { type: "package-manual", path, command: String(r.command) };

    throw new Error(r?.error ?? "无法启动安装");
  }

  const r = await ipc.invoke({ op: "open-path", path });

  if (!r?.ok) throw new Error(r?.error ?? "无法打开安装包");

  return { type: "installer-opened" };
}

/** Windows：拉起 NSIS 静默安装并退出应用（安装器装完会自行启动新版）。 */
export async function quitAndInstallWindows(path: string): Promise<void> {
  const ipc = bridge();

  if (!ipc?.invoke) throw new Error("安装更新需要在桌面端运行");

  const r = await ipc.invoke({ op: "install-windows", path });

  if (!r?.ok) throw new Error(r?.error ?? "无法启动安装程序");
  await ipc.invoke({ op: "quit" });
}

/** 重启：主进程 app.relaunch() 后走 app.quit() 优雅退出（清理 sidecar / 音频 / 托盘 / 热键）。 */
export function relaunchApp(): void {
  void bridge()?.invoke?.({ op: "relaunch" });
}

/** 真退出（不重启）。主进程 app.quit() 走正常退出链路（托盘/会话清理）。 */
export function quitApp(): void {
  void bridge()?.invoke?.({ op: "quit" });
}

/** 打开发布页（找不到对应平台安装包 / 不支持应用内更新时的出口）。 */
export async function openReleases(channel: UpdateChannel): Promise<void> {
  const ipc = bridge();

  if (ipc?.invoke) {
    await ipc.invoke({ op: "open-releases", channel });

    return;
  }

  window.open(channel === "stable"
    ? `https://github.com/${GITHUB_REPO}/releases/latest`
    : `https://github.com/${GITHUB_REPO}/releases`, "_blank");
}

// ——— 启动自动检查 ———

/**
 * 检查并提醒：发现新版本 / 待切换的渠道就弹弹窗（「更新前先提醒」的统一入口）。
 * auto=true（启动自动检查）= 尊重「跳过此版本」，且**换渠道的提醒只在打包态弹** ——
 * dev / 浏览器里「当前构建属于哪个渠道」没有意义（版本串是 git tag 或包里的 0.0.x），
 * 不该在启动时弹一个切换提示；手动检查（设置页按钮 / 点渠道卡片）不带 auto，一律弹。
 */
export async function checkAndPrompt(
  channel: UpdateChannel = getUpdateChannel(),
  opts?: { auto?: boolean },
): Promise<CheckResult> {
  const r = await checkUpdate(channel);

  if (r.status !== "available") return r;

  if (opts?.auto && (r.info.skipped || (r.info.switching && !r.info.packaged))) return r;
  showUpdateDialog(r.info);

  return r;
}

/** 启动延迟检查（默认开，可在设置关闭）：只提醒、绝不静默安装。
 *  dev / 浏览器模式同样生效 —— 无壳层时直连 GitHub API（提醒能弹，「下载安装」那步才需要桥）。 */
/** 到点就跑的那一半（不含延时）：调用方负责何时把本模块拉起来（见 src/main.ts 的延迟动态 import）。 */
export function runAutoUpdateCheck(): void {
  if (!getAutoCheck()) return;
  void checkAndPrompt(undefined, { auto: true }).catch(() => { /* 检查失败不打扰启动 */ });
}

/** 启动后延迟检查更新（保留给「已经在内存里」的调用方；main.ts 用的是缝本身，见那里）。 */
export function startAutoUpdateCheck(): void {
  window.setTimeout(runAutoUpdateCheck, 3000);
}
