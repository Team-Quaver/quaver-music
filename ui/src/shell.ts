// Quaver — SPA 壳层（入口 main.ts 调用 bootShell）
// 顶栏/侧栏/播放条/正在播放页/队列面板 = 常驻不销毁；
// .content 内 = 常驻搜索框（.content-top）+ 按路由切换的视图区（.route），
// 切视图不打断音频、搜索框与输入状态不随视图重建。地址栏 hash 路由
// （file:// 与壳层加载均兼容），旧的多页入口（daily.html 等）保留为薄跳转层。
import "./style.css";
import { api, upPic, identityBadges } from "./lib/api";
import { watchVip } from "./lib/vip.ts";
import { favSonglists, loadFavSonglists, onFavSonglistsChange, type FavPlaylist } from "./lib/favs";
import { startAccountSync } from "./lib/account-sync";
import { syncMusicCacheSeed } from "./lib/music-cache";
import { getSidebarCollapsed, setSidebarCollapsed, getSidebarWidth, setSidebarWidth } from "./lib/prefs";
import { cfg } from "./lib/config";
import { NAV_ITEMS, NAV_DEFAULT_ORDER } from "./lib/nav-items";
import { getHistorySongs } from "./lib/history.ts";
import { bindHResizer } from "./lib/resizer";
import { sparkleSonglistGroups } from "./sparkle/registry";
import { initSparkleMenuBar } from "./sparkle/menubar";
import type { SparkleNavItem } from "@quaver/sparkle";
import { player, type Song } from "./player";
import { PlayerBar } from "./components/PlayerBar";
import { NowPlaying } from "./components/NowPlaying";
import { QueuePanel } from "./components/QueuePanel";
import { SearchBox } from "./components/SearchBox";
import { icons as sharedIcons } from "./lib/icons";
import type { PlaylistMenuOptions, PlaylistMenuTarget } from "./components/PlaylistMenu";
import { loadView, prefetchView } from "./views/index";
import { bootTint } from "./lib/tint";
import { bootBackground } from "./lib/ambient";
import { bootMenuGlass } from "./lib/menu-glass";

/** 侧栏歌单动作只在首次触发时解析：菜单/双击是低频交互，别把整份菜单实现钉进首屏闭包。 */
const playlistMenu = () => import("./components/PlaylistMenu");

/** 侧栏小封面降档函数按需加载（首次渲染歌单前 await），别为首屏常驻一个只服务 32px 图的正则。 */
let thumbPic: (u: string | undefined, size?: number) => string = (u) => upPic(u);

// 内置导航项的清单与图标住在 lib/nav-items.ts（设置页的「菜单栏编辑」共用同一份）。
// 顺序/显隐是用户偏好（NavOrder / NavHidden），每次 renderNav 现读，不把顺序钉死在常量里。
export const nav = NAV_ITEMS;

const icons = {
  sparkle:
    '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 4l1.7 4.3L18 10l-4.3 1.7L12 16l-1.7-4.3L6 10l4.3-1.7z"/><path d="M18.5 15.5l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9z"/></svg>',
  // 设置：齿轮（外圈齿形 + 中心孔）。与其它线性图标同一套 24 网格 / currentColor 描边。
  settings:
    '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><circle cx="12" cy="12" r="3.1"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
  // 侧栏缩回/展开：双 chevron。展开态指左（=往左收），缩态由 CSS 翻 180° 指右（=放出来）。
  collapse:
    '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M13.5 6.5 8 12l5.5 5.5M18.5 6.5 13 12l5.5 5.5"/></svg>',
  // 新建歌单「＋」：侧栏歌单区底部快捷入口（24 网格 / currentColor / fill:none，与其它图标同口径）。
  plus:
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  userPh:
    '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="8.5" r="3.5"/><path d="M5 19c1.5-3 4-4.5 7-4.5s5.5 1.5 7 4.5"/></svg>',
} satisfies Record<string, string>;

// content = .content 主内容区整体；route = 内容区里可被路由替换的部分。
// 搜索框在 content 内、route 外——随壳层常驻，切视图/刷新视图不重建、输入不丢。
export interface ShellState {
  content: HTMLElement | null;
  route: HTMLElement | null;
}

export const state: ShellState = { content: null, route: null };

export function currentRoute() {
  const h = location.hash.replace(/^#\/?/, "");
  const [path, query = ""] = h.split("?");

  return { path: path === "" ? "/" : "/" + path, query: new URLSearchParams(query) };
}

/** 把侧栏歌单条目与当前路由对齐：当前打开的那个歌单挂 .active。
 *  侧栏歌单既可能在首次路由后才由登录数据画出来，也可能因增删/收藏变化重画，
 *  所以路由切换与每次重画后都要同步一次。 */
function syncSidebarActive() {
  const currentHash = location.hash || "#/";
  document.querySelectorAll<HTMLAnchorElement>(".playlists a.pl").forEach((a) => {
    // href 可能是插件注册的自定义路由，因此按完整 hash 对齐，而不是只认 /playlist
    const hrefHash = new URL(a.getAttribute("href") || "", location.href).hash || "#/";
    a.classList.toggle("active", hrefHash === currentHash);
  });
}

let mountedCleanup: (() => void) | null = null;

// 动作打断：每次导航自增。晚到的旧渲染（慢视图 await 恢复后）按代际号判定已被打断，
// 丢弃结果并补跑 cleanup，绝不允许覆盖新导航的页面。
let renderGen = 0;

// —— 顶带返回按钮（搜索框旁）：自维护的路由栈判定「有没有可返回的上级」，
// 不依赖浏览器 history.length（其它标签/窗口共享计数、file:// 下语义不一）。
// hash 赋值（location.hash=… / <a href="#…">）走 hashchange = 新导航压栈；
// 真·返回（我们按钮的 history.back() 或鼠标侧键）落在栈的相邻项上 → 移动指针。
const routeStack: string[] = [];
let stackPos = -1;
let backBtn: HTMLButtonElement | null = null;

function syncRouteStack() {
  const cur = location.hash || "#/";

  if (stackPos >= 0 && routeStack[stackPos] === cur) { /* 同址刷新视图：不动栈 */ }
  else if (stackPos > 0 && routeStack[stackPos - 1] === cur) stackPos--;      // 返回
  else if (stackPos < routeStack.length - 1 && routeStack[stackPos + 1] === cur) stackPos++; // 前进
  else { routeStack.splice(stackPos + 1); routeStack.push(cur); stackPos = routeStack.length - 1; }

  if (backBtn) backBtn.hidden = stackPos <= 0;
}

// —— 侧栏主菜单：默认布局直接写出；只有用户改过顺序/显隐时才按需加载 nav-apply ——
// 默认态不进任何额外代码：静态闭包只付这一小段 map 的字节。自定义布局与「更多」浮窗
// 整套在 lib/nav-apply.ts（低频功能，不进 200KiB 首屏预算）。
const navRoot = () => document.querySelector<HTMLElement>(".nav");

function renderDefaultNav() {
  const root = navRoot();

  if (!root) return;

  root.innerHTML = NAV_ITEMS.map((n) =>
    `<a href="${n.path}" data-route="${n.path.slice(1) || "/"}" data-nav-id="${n.id}" title="${esc(n.label)}">${n.iconSvg}<span>${esc(n.label)}</span></a>`,
  ).join("");
}

function bootNavLayout() {
  renderDefaultNav();

  const custom = cfg("Style.NavHidden", "").trim() !== ""
    || cfg("Style.NavOrder", NAV_DEFAULT_ORDER).trim() !== NAV_DEFAULT_ORDER;

  if (custom) void import("./lib/nav-apply").then((m) => m.applyNavLayout());
}

export async function renderRoute() {
  if (!state.route) return;
  const { path, query } = currentRoute();
  const gen = ++renderGen;
  syncRouteStack();
  // 导航高亮
  document.querySelectorAll<HTMLElement>(".nav a").forEach((a) => {
    const p = a.dataset.route || "/";
    a.classList.toggle("active", p === path);
  });
  syncSidebarActive();
  mountedCleanup?.();
  mountedCleanup = null;

  // —— 每次导航发放一个全新的 host 容器（.route > .entering）——
  // 进入动画：entering class 挂在 host 上、随 host 一起每轮换新 —— view 填充的节点
  // 一进 DOM 即匹配 .route>.entering>* 选择器，从 from 态（opacity:0）开始播放，
  // 避免先 paint 出 1 再跳回 0 闪烁；class 常驻该 host，视图中途 append 的节点同样匹配。
  // （它也是竞态护栏的一半：晚到的旧渲染写的是已脱离 DOM 的死容器，gen 校验会整轮丢弃。）
  // 注：这套机制曾在 feat/plugins 合并重写本函数时被误删，页面切换动画因此失效（2026-09-26 恢复）。
  const host = document.createElement("div");
  host.className = "entering";
  state.route.replaceChildren(host);
  state.route.scrollTop = 0;

  try {
    // 视图模块按需解析（src/views/index.ts）：首访某页才付那份字节，命中缓存则同步返回。
    // await 之后必须再验一次代 —— 快速连点导航时，晚到的旧一轮只能写进已脱离 DOM 的死容器。
    const view = await loadView(path);

    if (gen !== renderGen) return;
    const cleanup = await view(host, query);

    if (gen !== renderGen) {
      if (cleanup instanceof Function) cleanup();

      return;
    }

    if (cleanup instanceof Function) mountedCleanup = cleanup;
  } catch (e) {
    console.error(e);

    if (gen !== renderGen) return;
    host.innerHTML = `<div class="muted">页面加载失败：${e instanceof Error ? e.message : String(e)}</div>`;
  }

  player.markActive();
}

export function bootShell() {
  // 背景层（关闭背景 / 专辑封面 / 自定义图片 + 模糊强度）由 lib/ambient.ts 接管；
  // 高亮色（固定青色 / 跟随封面 / 自定义色）由 lib/tint.ts 接管；浮层菜单的毛玻璃
  // （右键菜单 / 音质·播放模式·音量浮窗 / 正在播放页「更多操作」）由 lib/menu-glass.ts 接管 ——
  // 三者都可能被 Sparkle 主题接管，是同一套「宿主功能 ⇄ 主题插件」归属口径，各归各的模块。
  bootBackground();
  bootTint();
  bootMenuGlass();

  const frame = document.createElement("div");
  frame.className = "frame";
  frame.innerHTML = `
    <!-- CSD：无标题栏、无浮窗。三钮（min/max/close）平铺窗口右上角，簇底即拖拽区；
         搜索框所在整条顶带同样是拖拽把手，由顶带内的 .top-drag 层承担（右缘让开按钮簇——
         drag 矩形会吞掉其下所有指针事件，按钮的 no-drag 只在同子树内豁免） -->
    <div class="win-dragtop" aria-hidden="true"></div>
    <div class="winbtns" data-csd-drag>
      <button aria-label="最小化" data-win="min"><svg viewBox="0 0 12 12" width="11" height="11"><path d="M2 6h8" stroke="currentColor" stroke-width="1.2"/></svg></button>
      <button aria-label="最大化" data-win="max" title="最大化"><svg viewBox="0 0 12 12" width="11" height="11"><rect x="2.5" y="2.5" width="7" height="7" fill="none" stroke="currentColor" stroke-width="1.2"/></svg></button>
      <button aria-label="关闭" data-win="close"><svg viewBox="0 0 12 12" width="11" height="11"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.2"/></svg></button>
    </div>
    <div class="body">
      <aside class="sidebar">
        <!-- macOS CSD 的拖拽把手带：红绿灯占着侧栏左上角，那条让位带本身用来拖动窗口
             （其余平台 display:none，拖拽仍由 .win-dragtop / .top-drag 承担） -->
        <div class="side-dragtop" aria-hidden="true"></div>
        <a class="user" id="user-header" href="#/login" data-tooltip="点击登录" aria-label="点击登录">
          <span class="avatar" id="avatar">${icons.userPh}</span>
          <span class="user-meta">
            <span class="nick" id="nick">未登录</span>
            <span class="badges" id="badges"></span>
          </span>
        </a>
        <nav class="nav"></nav>
        <hr class="sep" />
        <div class="playlists" id="playlists"><div class="pl-empty">登录后可见歌单</div></div>
        <!-- 侧栏底部：设置（齿轮）+ 缩回/展开。缩态下竖排居中，是缩态保留的两颗按钮之一。 -->
        <div class="side-foot">
          <a class="side-btn settings" href="#/settings" title="设置" aria-label="设置">${icons.settings}</a>
          <button class="side-btn" id="side-collapse" type="button" title="缩回侧栏" aria-label="缩回侧栏">${icons.collapse}</button>
        </div>
      </aside>
      <main class="content">
        <div class="content-top"></div>
        <div class="content-body">
          <div class="route" id="route"></div>
          <!-- 队列面板停靠位：QueuePanel 宽度足够时挂到这里（.dock），route 自动让宽；
               宽度不够时挂回 body 变浮窗（.float）。挂载由 QueuePanel 自身管理。 -->
        </div>
      </main>
    </div>
  `;
  document.body.prepend(frame);
  state.content = frame.querySelector<HTMLElement>(".content")!;
  state.route = frame.querySelector<HTMLElement>("#route")!;
  // 登录后点击头像：不跳独立页面，按需拉起头像旁的个人信息浮窗（再点收起）。
  // 未登录时保持原生链接行为 → #/login（登录界面不变）。
  const userHeader = frame.querySelector<HTMLAnchorElement>("#user-header")!;
  let userPopoverPending = false;
  userHeader.addEventListener("click", (e) => {
    if (!sidebarLoggedIn) return;
    e.preventDefault();

    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;

    if (userPopoverPending) return;
    userPopoverPending = true;
    void import("./views/user")
      .then((m) => m.toggleUserPopover(userHeader))
      .finally(() => { userPopoverPending = false; });
  });
  bootNavLayout(); // 侧栏主菜单按用户布局（顺序 / 显隐）注入，必须在首轮 renderRoute 之前
  // 插件注册的菜单栏选项/动作（Sparkle registerMenuBarItem）：侧栏 DOM 就位后开始订阅，
  // 之后插件 enable 注册即补挂；设置页的「菜单栏调整区」按同一份注册表列项。
  initSparkleMenuBar();

  // —— 侧栏宽度：可拖拽（侧栏与内容区接缝处的分隔条），持久化在 Window.SidebarWidth。
  //    宽度走 <body> 上的 --side-w 变量驱动 .sidebar 的 flex-basis（缩态 64px 由
  //    body.side-collapsed 的高优先级规则接管，与变量互不干扰）；双击恢复内置默认。 ——
  const SIDEBAR_DEFAULT_W = 216;
  const SIDEBAR_MIN_W = 180;
  const SIDEBAR_MAX_W = 440;

  const applySideW = (px: number | null) => {
    if (px == null) document.body.style.removeProperty("--side-w");
    else document.body.style.setProperty("--side-w", `${px}px`);
  };

  let sideW = getSidebarWidth() ?? SIDEBAR_DEFAULT_W;
  applySideW(getSidebarWidth());

  // 上限再让一层给窗口：内容区至少留 320px 可用，极窄窗口时上限自动收
  const clampSideW = (w: number) =>
    Math.round(Math.max(SIDEBAR_MIN_W, Math.min(SIDEBAR_MAX_W, window.innerWidth - 320, w)));

  const sideResizer = document.createElement("div");
  sideResizer.className = "side-resizer";
  sideResizer.title = "拖拽调整侧栏宽度；双击恢复默认";
  state.content.before(sideResizer);
  bindHResizer(sideResizer, {
    start: () => sideW,
    move: (w) => {
      sideW = clampSideW(w);
      document.body.classList.add("side-resizing"); // 停掉 .sidebar 的宽度过渡，跟手
      applySideW(sideW);
    },
    end: () => {
      document.body.classList.remove("side-resizing");
      setSidebarWidth(sideW);
    },
    dbl: () => {
      sideW = SIDEBAR_DEFAULT_W;
      applySideW(null);
      setSidebarWidth(null);
    },
  });
  // 搜索框常驻壳层顶带（.content-top，与 CSD 按钮簇同一水平带）：路由切换/视图刷新只重建 #route，
  // 它不动；顶带把标题行整个让给页面内容，窄窗口下不再互相遮挡。
  // 返回按钮 = 搜索框的兄弟节点（同一个居中组里），没有可返回的上级时隐藏（syncRouteStack）。
  const top = state.content.querySelector<HTMLElement>(".content-top")!;
  const topCenter = document.createElement("div");
  topCenter.className = "top-center";
  backBtn = document.createElement("button");
  backBtn.className = "top-back";
  backBtn.type = "button";
  backBtn.setAttribute("aria-label", "返回上级");
  backBtn.title = "返回上级";
  backBtn.innerHTML = sharedIcons.back;
  backBtn.hidden = true;
  backBtn.onclick = () => {
    if (stackPos > 0) { stackPos--; history.back(); } // renderRoute/hashchange 不会再压栈（同址判定）
  };

  const search = SearchBox();
  const recognize = document.createElement("button");
  recognize.type = "button";
  recognize.className = "top-recognize";
  recognize.title = "听歌识曲";
  recognize.setAttribute("aria-label", "听歌识曲");
  recognize.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 3v18"/><path d="M7 8v8"/><path d="M17 8v8"/><path d="M3 12h2"/><path d="M19 12h2"/></svg>`;
  // 识曲弹窗连同采集/指纹协议按需加载：首屏不为一个入口按钮付整块代码。
  recognize.addEventListener("click", () => {
    void import("./components/SongRecognitionDialog").then((m) => m.openSongRecognition());
  });

  topCenter.append(backBtn, search, recognize);
  // CSD 拖拽把手层：顶带内的独立层（右缘让开窗口按钮簇，几何见 style.css .top-drag 注释）。
  // 放在 .top-center 之前 → DOM 序在后者的下层，搜索组照样收得到指针事件。
  const topDrag = document.createElement("div");
  topDrag.className = "top-drag";
  topDrag.setAttribute("aria-hidden", "true");
  top.append(topDrag, topCenter);
  // 播放条必须在 .frame 流内（占 flex 高度）；np/队列是 fixed 覆盖层，挂 body 即可
  frame.append(PlayerBar());
  document.body.append(NowPlaying(), QueuePanel());

  // 猜你喜欢是播放器入口而不是普通列表页：已经在 #/guess 时再点一次不会触发 hashchange。
  // 电台已在跑就把正在播放覆盖页收起，回到 Content View 的电台主舞台；首次启动仍由视图取歌。
  frame.querySelector<HTMLAnchorElement>('.nav a[data-route="/guess"]')?.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;

    if (currentRoute().path !== "/guess") return; // 其它页交给 hashchange → guessView.startRadio()
    e.preventDefault();

    if (player.radioActive) {
      player.expanded = false;
      player.notifyPublic();
    } else {
      void player.startRadio().catch(() => { /* 错误态已写进 player.radioError，页面会显示 */ });
    }
  });

  window.addEventListener("hashchange", renderRoute);

  // —— 路由模块预取：只由交互意图触发 ——
  // 指针落到导航项/卡片链接上就把那一块拉起来（产物在本地磁盘/asar，代价是一次解析），
  // 真点下去时命中缓存、零等待。不做 idle 全量预热：那等于把刚省下的内存吃回去。
  const prefetchFromEvent = (target: EventTarget | null): void => {
    const a = target instanceof Element ? target.closest<HTMLElement>("a[href^='#/']") : null;
    const href = a?.getAttribute("href") ?? "";

    if (!href) return;
    prefetchView(href.replace(/^#/, "").split("?")[0] || "/");
  };

  window.addEventListener("pointerover", (e) => prefetchFromEvent(e.target), { passive: true });
  window.addEventListener("pointerdown", (e) => prefetchFromEvent(e.target), { passive: true });

  // CSD 按钮：Electron 壳层里走 quaverCSD 桥；浏览器/dev 下仅派发事件占位
  document.querySelectorAll<HTMLElement>("[data-win]").forEach((b) =>
    b.addEventListener("click", () => {
      const csd = window.quaverCSD;
      const action = b.dataset.win ?? "";

      if (action === "min") csd?.min?.();
      else if (action === "max") csd?.max?.();
      else if (action === "close") csd?.close?.();
      else window.dispatchEvent(new CustomEvent("quaver:window", { detail: b.dataset.win }));
    }),
  );

  // 最大化钮按窗口真实状态换装：最大化后是「还原」（前景小方块+背景大方块）。
  // WM 手势/双击拖拽区进的最大化同样经主进程事件回推，按钮永远不与窗口状态脱节。
  const maxBtn = frame.querySelector<HTMLButtonElement>('[data-win="max"]')!;

  // SAFETY: preload 桥的存在性探测；quaverCSD 形状由 electron/preload.cts 定义
  const csd: { isMaximized?: () => boolean; onMaximized?: (cb: (on: boolean) => void) => void } | undefined =
    (window as { quaverCSD?: typeof csd }).quaverCSD;

  // SAFETY: innerHTML 只写入本行的静态 SVG 字符串，不含用户输入
  const applyMaxState = (on: boolean) => {
    maxBtn.innerHTML = on
      ? '<svg viewBox="0 0 12 12" width="11" height="11"><rect x="2" y="4" width="6" height="6" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M4.4 4V2.6a.6.6 0 0 1 .6-.6h4.4a.6.6 0 0 1 .6.6V7a.6.6 0 0 1-.6.6H8.4" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>'
      : '<svg viewBox="0 0 12 12" width="11" height="11"><rect x="2.5" y="2.5" width="7" height="7" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>';
    maxBtn.setAttribute("aria-label", on ? "还原" : "最大化");
    maxBtn.title = on ? "还原" : "最大化";
  };

  applyMaxState(!!csd?.isMaximized?.());
  csd?.onMaximized?.(applyMaxState);

  // —— 每日 30 首 / 我喜欢 / 历史播放：与侧栏歌单条目同一套交互 —— 双击立即播放，右键菜单含插队播放。
  //    三者是系统虚拟歌单（没有固定 disstid 可翻页拉详情），取歌各走专用接口：
  //    每日走 /recommend/daily（30 首一把拿全）；我喜欢走 player 的预载缓存（loadLoved
  //    自带 TTL 对账，多数时候直接命中，不打网络）；历史播放直接读本地记录。 ——
  const VIRTUAL_LISTS = {
    "/daily": {
      id: "daily",
      title: "每日 30 首",
      fetch: async () => (await api<{ songs?: Song[] }>("/recommend/daily?page=1&num=100"))?.songs ?? [],
    },
    "/liked": {
      id: "liked",
      title: "我喜欢",
      fetch: async () => ((await player.loadLoved()) ? (player.likedCache ?? []) : []),
    },
    "/history": {
      id: "history",
      title: "历史播放",
      fetch: async () => getHistorySongs(),
    },
  };

  /** 导航项对应的系统虚拟歌单（每日 30 首 / 我喜欢 / 历史播放）。 */
  const virtualListOf = (route: string) => Object.entries(VIRTUAL_LISTS).find(([key]) => key === route)?.[1] ?? null;

  for (const a of frame.querySelectorAll<HTMLAnchorElement>(".nav a")) {
    const v = virtualListOf(a.dataset.route ?? "");

    if (!v) continue;
    // 双击 = 立即播放（单击仍导航进页面；两击的第一次导航先落地，双击随即开播）
    a.addEventListener("dblclick", () => {
      // 显式给来源：双击是从侧栏起播的，别让「跳转至歌单」记成当时所在的路由
      const route = a.dataset.route ?? "";

      void playlistMenu().then((m) => m.playSongsNow(v.title, v.fetch, route ? `#/${route}` : undefined));
    });
    a.addEventListener("contextmenu", (e) => {
      e.preventDefault(); // 不弹系统菜单
      e.stopPropagation();
      void playlistMenu().then((m) => m.openVirtualPlaylistMenu(e.clientX, e.clientY, v.title, v.fetch, a, v.id));
    });
  }

  // 侧栏缩回/展开：状态真相在 quaver.conf（Window.SidebarCollapsed），样式由 body.side-collapsed
  // 驱动（启动时的初始 class 已在 main.ts 的 applySidebar() 里挂好，这里只接管交互后同步）。
  // 图标方向靠 CSS 翻转，按钮文案/aria 得跟着状态走，否则缩态下读屏与悬停提示是反的。
  const collapseBtn = frame.querySelector<HTMLButtonElement>("#side-collapse")!;

  const syncCollapseBtn = () => {
    const off = document.body.classList.contains("side-collapsed");
    const label = off ? "展开侧栏" : "缩回侧栏";
    collapseBtn.title = label;
    collapseBtn.setAttribute("aria-label", label);
    collapseBtn.setAttribute("aria-expanded", String(!off));
  };

  collapseBtn.addEventListener("click", () => {
    setSidebarCollapsed(!getSidebarCollapsed());
    syncCollapseBtn();
  });
  syncCollapseBtn();

  bootSidebar();
  renderRoute();
}

/** 插件侧栏导航项（Sparkle host 调用）：复用内置 nav 的 DOM 形态，追加在内置项之后。
 *  返回锚点元素 —— 停用插件时由 host 移除。高亮逻辑复用 renderRoute 的 .nav a 扫描。 */
export function addNavItem(item: SparkleNavItem): HTMLElement {
  const a = document.createElement("a");
  a.href = item.path;
  a.dataset.route = item.path.replace(/^#\//, "");
  a.title = item.label;
  a.innerHTML = `${item.iconSvg ?? icons.sparkle}<span>${esc(item.label)}</span>`;
  // 插在「更多」之前：内置项与插件项都排在它上面，更多恒为最后一颗。
  const root = document.querySelector(".nav")!;
  root.insertBefore(a, root.querySelector(".nav-more"));

  return a;
}

// 侧栏状态（头像/昵称/会员徽章/歌单）
// 歌单分两团：我创建的歌单（PlaylistBaseRead）+ 收藏的歌单（PlaylistFavRead，见 lib/favs）。
// 后者独立拉取、失败只影响本团；收藏态变化（歌单页红心）经 favs 订阅即时回灌侧栏。
/** 侧栏「我创建的歌单」：读接口 PlaylistBaseRead 的子集（dirid=201 的「我喜欢」已剔除）。 */
type SidebarPlaylist = PlaylistMenuTarget & Pick<FavPlaylist, "picurl"> & { bigpic_url?: string };

/** 侧栏条目 → 歌单菜单的目标形状（两个团共用一套菜单）。 */
function menuTargetOf(x: PlaylistMenuTarget | FavPlaylist): PlaylistMenuTarget {
  return { id: x.id, title: String(x.title ?? "歌单"), dirid: "dirid" in x ? x.dirid : undefined };
}

let sidebarCreated: SidebarPlaylist[] = [];
let sidebarFavsReady = false;
let sidebarPainted = false; // 首次 renderSidebarPlaylists 后才允许插件触发重画（登录前保持占位）
let sidebarLoggedIn = false;

const esc = (s: string | number | null | undefined) =>
  String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);

// 单个歌单条目：封面 + 标题（副行可选，收藏的歌单用来标创建者）
// title 恒给：侧栏缩回后只剩封面图，鼠标悬停是唯一认得出来的途径。
// menu 给了（自建/收藏两团）就挂双击播放与右键菜单；插件歌单组不挂。
function plItem(x: PlaylistMenuTarget | FavPlaylist, sub = "", menu?: PlaylistMenuOptions): HTMLElement {
  const a = document.createElement("a");
  a.className = "pl";
  const fav: Partial<FavPlaylist> = x;
  // 32px 的槽位不要 500/600 档原图：浏览器按原图解码，三四十个歌单就是几十 MB 常驻位图。
  const pic = thumbPic(fav.picurl || fav.bigpic_url, 90);
  const title = String(x.title ?? "歌单");
  a.title = sub ? `${title} · ${sub}` : title;
  a.innerHTML = `<span class="thumb">${pic ? `<img src="${pic}" alt="" loading="lazy"/>` : ""}</span>
    <span class="pname"><span class="ptitle">${esc(title)}</span>${sub ? `<span class="psub">${esc(sub)}</span>` : ""}</span>`;
  a.href = `#/playlist?id=${encodeURIComponent(x.id ?? "")}&name=${encodeURIComponent(x.title ?? "歌单")}`;

  if (menu) {
    // 双击 = 直接播放该歌单（单击仍导航进歌单页；两击的第一次导航先落地，双击随即开播）
    a.addEventListener("dblclick", () => { void playlistMenu().then((m) => m.playPlaylistNow(menuTargetOf(x))); });
    a.addEventListener("contextmenu", (e) => {
      e.preventDefault(); // 不弹系统菜单
      e.stopPropagation();
      void playlistMenu().then((m) => m.openPlaylistMenu(e.clientX, e.clientY, menuTargetOf(x), menu, a));
    });
  }

  return a;
}

function renderSidebarPlaylists(box: HTMLElement) {
  sidebarPainted = true;
  const favs = sidebarFavsReady ? favSonglists() : null; // null = 尚未拉回：不画空态，避免闪一下「暂无」
  const sparkGroups = sparkleSonglistGroups().map((g) => ({ label: g.label, items: g.items() }));
  box.innerHTML = "";

  // 「＋ 新建歌单」动作有两处落点、共用同一套行为：展开态挂在「我创建的歌单」标题行右侧、
  // 计数旁（.pl-add，随 .pl-group > * 一起在缩态隐藏）；缩态则在标题行下方单独放一颗
  // 32px 见方的 .pl-add-collapsed，与封面列同轴（展开态隐藏），因为缩态下标题行整行被收掉，
  // 不放这一颗就没有任何新建入口。每次重画都重建、监听器不跨重画残留；点击走与集合页同一
  // 浮窗流程，创建成功后数据层 emit，由 bootSidebar 挂的 onMySonglistsChange 订阅回源并重画本侧栏。
  const makeAddBtn = (className: string) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = className;
    btn.title = "新建歌单";
    btn.setAttribute("aria-label", "新建歌单");
    btn.innerHTML = icons.plus;
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      // createPlaylistFlow 内部已处理浮窗/创建/toast；成功后 emit 订阅负责刷新，这里不手动重拉。
      void playlistMenu().then((m) => m.createPlaylistFlow());
    });

    return btn;
  };

  const addBtn = makeAddBtn("pl-add");
  const addBtnCollapsed = makeAddBtn("pl-add-collapsed");

  // 通用分组：label 在左，右侧动作 + 计数。always=true 时空列表也保留标题行（自建组删光后
  // 分割线下方仍要有「我创建的歌单」标题、计数 0 与「＋」入口）；action 仅自建组传。
  const group = (
    label: string,
    list: (PlaylistMenuTarget | FavPlaylist)[],
    sub: (x: Partial<FavPlaylist>) => string,
    menu?: PlaylistMenuOptions,
    opts?: { always?: boolean; action?: HTMLElement; afterHead?: HTMLElement; emptyHint?: string },
  ) => {
    if (!list.length && !opts?.always) return;

    const head = document.createElement("div");
    head.className = "pl-group";
    const labelEl = document.createElement("span");
    labelEl.textContent = label; // label 均为内置中文字面量（created/fav），无注入面
    head.append(labelEl);

    const right = document.createElement("span");
    right.className = "pl-group-right";

    if (opts?.action) {
      right.append(opts.action);
    }

    const cnt = document.createElement("span");
    cnt.className = "pl-cnt";
    cnt.textContent = String(list.length);
    right.append(cnt);
    head.append(right);
    box.append(head);

    // afterHead 紧跟标题行、在条目之前：缩态新建按钮要落在「我创建的歌单」团顶部，
    // 且不受 always 空列表分支影响（删光歌单时标题行下方仍保留它）。
    if (opts?.afterHead) box.append(opts.afterHead);

    if (!list.length) {
      if (opts?.emptyHint) {
        const empty = document.createElement("div");
        empty.className = "pl-empty pl-group-empty";
        empty.textContent = opts.emptyHint;
        box.append(empty);
      }

      return;
    }

    for (const x of list) box.append(plItem(x, sub(x), menu));
  };

  // 自建歌单删除成功后由数据层 emit 经 bootSidebar 的 onMySonglistsChange 订阅统一重画侧栏
  // （这里不再手动摘 sidebarCreated 或重画，否则与订阅叠成双重重画）；onDeleted 只补
  // 「正开着被删歌单的详情页时立刻重渲染回上游真实状态」这一件事。
  // always：自建组标题行常驻分割线下方，即使删光也保留计数与「＋」新建入口。
  group("我创建的歌单", sidebarCreated, () => "", {
    kind: "created",
    onDeleted: (x) => {
      const { path, query } = currentRoute();

      if (path === "/playlist" && String(query.get("id") ?? "") === String(x.id)) void renderRoute();
    },
    onRenamed: (x, title) => {
      const hit = sidebarCreated.find((p) => String(p.id) === String(x.id)
        || (Number(x.dirid) > 0 && Number(p.dirid) === Number(x.dirid)));

      if (hit) hit.title = title;
      const { path, query } = currentRoute();

      if (path === "/playlist" && String(query.get("id") ?? "") === String(x.id)) {
        // 地址里的 name 只是展示参数；同步换掉，侧栏高亮按完整 hash 对齐。
        try {
          history.replaceState(null, "", `#/playlist?id=${encodeURIComponent(String(x.id))}&name=${encodeURIComponent(title)}`);
        } catch { /* 受限环境：只更新侧栏与详情缓存 */ }
      }

      renderSidebarPlaylists(box);
    },
  }, { always: true, action: addBtn, afterHead: addBtnCollapsed, emptyHint: "还没有歌单，点 ＋ 新建" });
  // 收藏歌单取消收藏后由 favs 订阅重画（bootSidebar 已挂监听），这里不用回调
  group("收藏的歌单", favs ?? [], (x) => (x.nickname ? `${x.nickname} 创建` : ""), { kind: "fav" });

  // 插件自定义歌单组（Sparkle）：条目 href 由插件给定（通常是它自己注册的路由）
  for (const g of sparkGroups) {
    if (!g.items.length) continue;
    const head = document.createElement("div");
    head.className = "pl-group";
    head.innerHTML = `<span>${esc(g.label)}</span><span class="pl-cnt">${g.items.length}</span>`;
    box.append(head);

    for (const item of g.items) {
      const a = document.createElement("a");
      a.className = "pl";
      const pic = thumbPic(item.picurl, 90);
      a.title = item.title;
      a.href = item.href;
      a.innerHTML = `<span class="thumb">${pic ? `<img src="${pic}" alt="" loading="lazy"/>` : ""}</span>
        <span class="pname"><span class="ptitle">${esc(item.title)}</span></span>`;
      box.append(a);
    }
  }

  syncSidebarActive();
}

/** 侧栏歌单区重画（Sparkle 注册/反注册歌单组时调用）。登录前不重画（保持占位样式） */
export function repaintSidebarPlaylists() {
  if (!sidebarPainted) return;
  const box = document.getElementById("playlists");

  if (box) renderSidebarPlaylists(box);
}

/** 下线边界：头像/昵称/徽章回占位，歌单区清空。被设备管理踢下线时与收藏缓存一起清。 */
export function resetSidebarUser(): void {
  sidebarCreated = [];
  sidebarFavsReady = false;
  sidebarPainted = false;
  sidebarLoggedIn = false;

  const header = document.querySelector<HTMLElement>("#user-header");
  header?.setAttribute("href", "#/login");
  header?.removeAttribute("role");
  header?.removeAttribute("aria-haspopup");
  header?.removeAttribute("aria-expanded");
  header?.setAttribute("aria-label", "点击登录");
  header?.removeAttribute("title");

  if (header) header.dataset.tooltip = "点击登录";

  // 通知已打开的个人信息浮窗收起（账号被下线时不能残留在登录页旁边）。
  window.dispatchEvent(new Event("quaver:user-reset"));

  const avatar = document.querySelector<HTMLElement>("#avatar");

  if (avatar) avatar.innerHTML = icons.userPh;

  const nick = document.getElementById("nick");

  if (nick) nick.textContent = "未登录";

  const badges = document.getElementById("badges");

  if (badges) badges.innerHTML = "";

  const box = document.getElementById("playlists");

  if (box) box.innerHTML = `<div class="pl-empty">登录后可见歌单</div>`;
}

async function bootSidebar() {
  thumbPic = (await import("./lib/thumbs")).thumbPic;

  try {
    const st: any = await api("/login/status");

    if (!st?.logged_in) return; // 未登录：保持占位样式

    // 请求期间用户可能已经登出并跳到登录页：这次晚到的登录态属于上一轮，
    // 绝不能再把头像/昵称画回来。登录页的路由是当前页面唯一真相。
    if (currentRoute().path === "/login") return;

    const c = st?.credential ?? {};
    const owner = String(c.str_musicid || c.musicid || c.encrypt_uin || "");

    if (owner) void syncMusicCacheSeed(owner);
    // 手机/网页改了收藏后，回到窗口或前台轮询时热更新（收藏歌单 + 我喜欢）
    startAccountSync();
    // 「我喜欢」预载：全站红心态（行内红心/播放条）都读它，登录确认后立刻后台拉回，不阻塞首屏
    void player.loadLoved();

    const [me, vip] = await Promise.all([
      api<any>("/user/me").catch(() => null),
      api<any>("/user/vip").catch(() => null),
    ]);

    const base = me?.base_info;

    if (!base?.name) return;
    sidebarLoggedIn = true;
    const header = document.querySelector<HTMLElement>("#user-header")!;
    header.setAttribute("href", "#/user");
    header.setAttribute("role", "button");
    header.setAttribute("aria-haspopup", "dialog");
    header.setAttribute("aria-expanded", "false");
    header.setAttribute("aria-label", "个人信息");
    header.removeAttribute("title");
    header.dataset.tooltip = "个人信息";
    document.querySelector<HTMLElement>("#avatar")!.innerHTML = base.avatar
      ? `<img src="${thumbPic(base.avatar, 90)}" alt=""/>`
      : icons.userPh;
    document.getElementById("nick")!.textContent = base.name;
    // 徽章数据驱动：会员最高档（橙=超级会员/绿=绿钻系）+ 音乐人（蓝）
    const badges = document.getElementById("badges")!;
    watchVip(vip, () => {
      const html = identityBadges(me, vip);

      if (badges.innerHTML !== html) badges.innerHTML = html;
    });

    // 我喜欢（dirid=201 固定）不进歌单列表——导航栏已有入口
    const pl = await api<{ playlists?: SidebarPlaylist[] }>("/user/created-songlists").catch(() => null);
    sidebarCreated = (pl?.playlists ?? []).filter((p) => Number(p.dirid) !== 201);
    const box = document.getElementById("playlists")!;
    renderSidebarPlaylists(box);

    // 自建歌单新建/删除后立即重建侧栏：数据层 emit 时 lib 缓存（mySonglists）已在写操作成功后
    // 刷新/摘除完毕，这里同步映射成本壳层的 sidebarCreated 并重画，不再发第二次 created-songlists
    // 请求 —— 从集合页按钮、侧栏 ＋ 或右键菜单任一入口发起都经同一订阅同帧回灌。
    // 动态 import：lib/playlists 依赖 songlist-detail，别钉进壳层首屏静态闭包（同 playlistMenu）。
    void import("./lib/playlists")
      .then(({ isMySonglistsLoaded, onMySonglistsChange, mySonglists }) => {
        onMySonglistsChange(() => {
          // 缓存尚未拉过（或写后回源失败）时别把已画出的侧栏清空：数据层没有名单可用。
          if (!isMySonglistsLoaded()) return;
          sidebarCreated = mySonglists().map((p) => ({
            id: p.id,
            dirid: p.dirid,
            title: p.title,
            picurl: p.picurl,
            songnum: p.songnum,
          }));
          renderSidebarPlaylists(box);
        });
      })
      .catch(() => {});

    // 收藏的歌单：与创建列表分开拉（未登录/上游失败都不影响已有内容）
    onFavSonglistsChange(() => renderSidebarPlaylists(box));
    loadFavSonglists()
      .catch(() => {})
      .finally(() => { sidebarFavsReady = true; renderSidebarPlaylists(box); });
  } catch (e) {
    console.warn("sidebar boot failed", e);
  }
}
