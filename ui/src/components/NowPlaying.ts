// 「正在播放 / 歌词」全屏覆盖页：点击播放条封面展开/收起（唯一入口；播放条不放开关按钮）。
// 无标题栏 CSD：np 铺满整窗，右上角窗口按钮簇（z-index 更高）在其上。
// 画廊模式（player.gallery 运行时态，不持久化）：播放条按钮开 = 展开本页并进窗口全屏
// （沉浸看歌词/封面），再点 = 收起并还原；收起本页的任何路径同样退出。全屏能力在
// src/lib/fullscreen.ts（Electron 原生 / 浏览器 Fullscreen API），与 WM 手势互不打架靠
// npFullscreen 标记「这轮全屏是不是本页带的」。ESC 收起本页。
// 歌词 = 整首列表：当前句居中、清晰、白色（染色版可读性差，已弃）；其余行模糊渐隐。
// 滚轮可自由翻阅全文（翻阅期间暂停自动跟随，播放进度追上行号后恢复跟随）。
// 翻阅是为了读别的行：浏览期间整列去模糊提亮（.browse），回跟随态平滑雾回。
// 字号/行距 = ⋮ 菜单「歌词大小」−/+（或歌词上 Ctrl+滚轮、触控板捏合）调 --np-ly-scale：
// 行内排版全走 em，字号与行距随同一系数缩放；改 font-size 不用 transform，任何档位都锐利。
// 系数持久化在 Style.LyricScale；行级与 AMLL（逐字/行级）两种模式都吃这一档（AMLL 走
// .np-kara-host 的 --amll-lp-font-size = 基准 × --np-ly-scale）。
// 歌词（逐字 QRC/TTML 与行级 LRC 都算）由「在位的歌词提供器」渲染：默认是宿主内置的
// AMLL（src/lyrics/amll.ts，无设置项、也没有开关），插件注册了自己的提供器时由它顶掉内置。
// 提供器接管同一列位（.np-kara-host），宿主只管容器与重建时机；无提供器（内置注册失败）/
// 无歌词数据时回退到下面的行级高亮 DOM。逐字扫色恒开，翻译/音译档位走本页 ⋮ 菜单。
// 右侧 = 封面在上，歌名 / 「歌手 - 专辑」在下，文本右对齐且与封面右缘齐平；
// 信息列下缘挂 ⋮ 更多选项（同名搜索 / 跳转歌手（次级菜单） / 跳转专辑 / 翻译选项（关闭·翻译·音译） /
// 歌词大小 −/+ 步进（行级与 AMLL 两种模式都出现）；也可在歌词上 Ctrl+滚轮/触控板捏合直接调 /
// 歌词延迟 −/+ 步进（点数值归零；**按歌曲**存 localStorage，正=歌词延后出现），经 render ctx
// 的 lyricDelay() 透传给在位歌词渲染器（内置 AMLL / 插件提供器 / 接管视图），行级兜底视图以同口径扣减）。
// 背景 = 当前封面高斯模糊放大铺满（双层交叉淡化：新图解码完成后才淡入，换曲不闪主页面）
// + 深色渐变压暗 + .np 固体底色兜底；进度与控制由常驻播放条承担。
import { player, type Song } from "../player";
import { pickAux } from "../lyric";
import { coverUrl, coverUrlCandidates, songTitle, stripEm, qualityShortOf, effectiveQuality, getLastStream } from "../lib/api";
import type { StreamInfo } from "../lib/streaminfo";
import { icons } from "../lib/icons";
import { toast } from "../lib/toast";
import { getLyricScale, setLyricScale, LYRIC_SCALE_MAX, LYRIC_SCALE_MIN, LYRIC_SCALE_STEP, LYRIC_AUX_MODES, npLyricFullHeight, npLyricHidePlayed, getNpBackgroundRenderer, type LyricAuxMode, type BackgroundRenderer } from "../lib/prefs";
import { getLyricDelayMs, setLyricDelayMs, fmtLyricDelay, LYRIC_DELAY_STEP_MS, LYRIC_DELAY_MAX_MS } from "../lib/lyric-delay";
import { isFullscreen, setFullscreen, onFullscreenChange } from "../lib/fullscreen";
import type { SparkleKaraokeProvider, SparkleNpSpectrumRenderCtx } from "@quaver/sparkle";
import { sparkleKaraokeProvider, onSparkleChange, sparkleNpMenuItems, sparkleActiveTheme } from "../sparkle/registry";
import { backgroundRendererOf } from "../sparkle/theme-background";
import { npSongSnapshot, syncNpView } from "../sparkle/np-view";
import { currentSpectrumMode, loadSpectrumStyles, spectrumFacade, spectrumMode, spectrumModes } from "../lib/spectrum-controller";
import {
  bindNpCoverFlip, coverFlipFrames, COVER_FLIP_MS, type CoverFlipDirection,
} from "../lib/np-cover-flip";

export function NowPlaying(): HTMLElement {
  const el = document.createElement("div");
  el.className = "np";
  el.id = "now-playing";
  el.innerHTML = `
    <div class="np-bg" id="np-bg"></div>
    <div class="np-bg np-bg2" id="np-bg2"></div>
    <div class="np-amll" id="np-amll" aria-hidden="true"></div>
    <div class="np-scrim"></div>
    <!-- CSD 拖拽区：主界面顶带的整条替身（默认布局与接管视图共用；接管视图的
         可点控件必须放在条带之外）。SSD 态有系统标题栏，这层不出场。 -->
    <div class="np-drag" aria-hidden="true"></div>
    <div class="np-inner">
      <div class="np-lyrics" id="np-lyrics"></div>
      <div class="np-kara-host" id="np-karaoke"></div>
      <div class="np-side">
        <div class="np-cover-wrap"><div class="np-cover" id="np-cover"></div></div>
        <div class="np-meta">
          <div class="np-title np-marquee" id="np-title"><span class="mt">未在播放</span></div>
          <div class="np-artist np-marquee" id="np-artist"><span class="mt"></span></div>
          <div class="np-morewrap">
            <button class="np-qpill" id="np-quality" type="button" aria-haspopup="dialog" aria-expanded="false" title="音质"></button>
            <button class="np-comment" id="np-comment" type="button" aria-label="歌曲评论" title="歌曲评论">${icons.comment}<span class="np-comment-badge" id="np-comment-badge" hidden></span></button>
            <button class="np-more" id="np-more" type="button" aria-label="更多操作" aria-haspopup="menu" aria-expanded="false" title="更多操作">${icons.more}</button>
            <div class="np-menu" id="np-menu"></div>
            <div class="np-qinfo" id="np-qinfo" role="dialog" aria-label="音频流信息"></div>
          </div>
        </div>
      </div>
    </div>
    <!-- 真实音频频谱：浮在底部播放控制条正上方；开关/形态在右侧 ⋮ 菜单。
         内容由内置模式或 Sparkle 插件模式渲染，宿主只负责定位与生命周期。 -->
    <div class="np-spectrum" id="np-spectrum" aria-hidden="true">
      <div class="np-spectrum-host" id="np-spectrum-host"></div>
      <div class="np-spectrum-status" id="np-spectrum-status"></div>
    </div>
    <!-- Sparkle 插件小部件槽（左下角浮层；展开态才显示，不参与 np-inner 布局以免扰动歌词列） -->
    <div class="np-widgets" id="np-plugin-widgets"></div>
    <!-- Sparkle 整页接管容器：默认空，插件 np 视图挂在这里（见 sparkle/np-view.ts） -->
    <div class="np-view" id="np-view"></div>
  `;

  const $ = <T extends HTMLElement>(id: string) => el.querySelector<T>("#" + id)!;
  const lyrics = $("np-lyrics"), cover = $("np-cover");
  const bgA = $("np-bg"), bgB = $("np-bg2");
  const amllHost = $("np-amll");
  const karaHost = $("np-karaoke");
  const npViewHost = $("np-view");
  const spectrumBox = $("np-spectrum");
  const spectrumHost = $("np-spectrum-host");
  const spectrumStatus = $("np-spectrum-status");

  // —— 真实音频频谱：宿主只负责“显示/隐藏 + 挂哪个模式”，取样与绘制归模式实现 ——
  // 换形态时不能先清空旧画布：内置/插件模式的加载与首帧会有空窗。每个模式各占一层，
  // 新层就绪后与旧层交叉淡化，既没有闪断，也不会让两套渲染器共享同一个 host。
  type SpectrumLayer = {
    host: HTMLElement;
    cleanup: (() => void) | null;
    removeTimer: number;
  };

  const SPECTRUM_SWAP_MS = 340;
  const SPECTRUM_EXIT_MS = 240;
  const spectrumLayers = new Set<SpectrumLayer>();
  let spectrumMountedId = "";
  let spectrumPendingId = "";
  let spectrumExitTimer = 0;

  const reduceMotion = () =>
    window.matchMedia instanceof Function && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function disposeSpectrumLayer(layer: SpectrumLayer) {
    if (!spectrumLayers.delete(layer)) return;

    if (layer.removeTimer) window.clearTimeout(layer.removeTimer);

    try { layer.cleanup?.(); } catch (e) { console.warn("[np] 频谱模式清理失败", e); }

    layer.host.remove();
  }

  function retireSpectrumLayer(layer: SpectrumLayer) {
    if (!spectrumLayers.has(layer)) return;

    if (reduceMotion()) { disposeSpectrumLayer(layer); return; }

    layer.host.classList.remove("is-live");
    layer.host.classList.add("is-leaving");

    if (layer.removeTimer) window.clearTimeout(layer.removeTimer);
    layer.removeTimer = window.setTimeout(() => disposeSpectrumLayer(layer), SPECTRUM_SWAP_MS);
  }

  function unmountSpectrum() {
    if (spectrumExitTimer) { window.clearTimeout(spectrumExitTimer); spectrumExitTimer = 0; }

    spectrumMountedId = "";
    spectrumPendingId = "";

    for (const layer of [...spectrumLayers]) disposeSpectrumLayer(layer);
    spectrumHost.replaceChildren();
  }

  function spectrumRenderCtx(): SparkleNpSpectrumRenderCtx {
    return {
      frame: () => spectrumFacade.frame(),
      onFrame: (cb) => spectrumFacade.onFrame(cb),
      expanded: () => player.expanded,
      paused: () => player.paused,
      current: () => npSongSnapshot(player.current),
    };
  }

  function mountSpectrum(id: string) {
    if (spectrumMountedId === id || spectrumPendingId === id) return;
    spectrumPendingId = id;
    void spectrumMode(id).then((mode) => {
      if (spectrumPendingId !== id) return;
      spectrumPendingId = "";

      // 模式块是异步加载的：等回来时用户可能已经关掉本页/切到插件接管态。
      if (!el.classList.contains("spectrum-on") || el.classList.contains("spectrum-closing")) return;

      if (!mode) {
        if (id !== "bars") mountSpectrum("bars");

        return;
      }

      const firstLayer = spectrumLayers.size === 0;

      const layer: SpectrumLayer = {
        host: document.createElement("div"),
        cleanup: null,
        removeTimer: 0,
      };

      layer.host.className = "np-spectrum-layer";
      layer.host.dataset.mode = mode.id;
      spectrumHost.append(layer.host);
      spectrumLayers.add(layer);

      try {
        layer.cleanup = mode.render(layer.host, spectrumRenderCtx()) ?? null;
      } catch (e) {
        console.warn(`[np] 频谱模式 ${id} 渲染失败，回落柱状`, e);
        disposeSpectrumLayer(layer);

        if (id !== "bars") mountSpectrum("bars");

        return;
      }

      spectrumMountedId = mode.id;
      spectrumBox.dataset.mode = mode.id;

      for (const old of [...spectrumLayers]) {
        if (old !== layer) retireSpectrumLayer(old);
      }

      // 首次打开由 .np-spectrum 自己播入场动画；之后每次换形态让两层同帧交叉淡化。
      if (firstLayer) {
        layer.host.classList.add("is-live");
      } else {
        layer.host.getBoundingClientRect(); // 先让浏览器记下透明/位移初态
        requestAnimationFrame(() => {
          if (spectrumLayers.has(layer)) layer.host.classList.add("is-live");
        });
      }
    });
  }

  function closeSpectrumSurface() {
    if (!el.classList.contains("spectrum-on") || el.classList.contains("spectrum-closing")) return;

    if (reduceMotion()) {
      el.classList.remove("spectrum-on", "spectrum-closing");
      unmountSpectrum();

      return;
    }

    if (spectrumExitTimer) window.clearTimeout(spectrumExitTimer);
    el.classList.add("spectrum-closing");
    spectrumExitTimer = window.setTimeout(() => {
      spectrumExitTimer = 0;
      el.classList.remove("spectrum-on", "spectrum-closing");
      unmountSpectrum();
    }, SPECTRUM_EXIT_MS);
  }

  function syncSpectrumSurface(open: boolean, takenOver: boolean) {
    const show = !!open && !takenOver && spectrumFacade.enabled();

    if (!show) { closeSpectrumSurface(); return; }

    if (spectrumExitTimer) { window.clearTimeout(spectrumExitTimer); spectrumExitTimer = 0; }

    el.classList.remove("spectrum-closing");
    el.classList.add("spectrum-on");
    const id = currentSpectrumMode();
    spectrumBox.dataset.mode = id;
    mountSpectrum(id);
    const status = spectrumFacade.status();
    spectrumBox.dataset.status = status;
    spectrumStatus.textContent = status === "unavailable"
      ? "音频分析不可用"
      : status === "starting"
        ? "正在接入音频…"
        : status === "idle"
          ? (player.current ? "等待播放" : "")
          : "";
  }

  // 共享 marquee：容器宽 < 文本宽才启用滚动；--mx 行程在溢出量外再补偿两端渐隐遮罩 ±12px，
  // 保证每一字符都能完整滚进清晰区（右对齐文本溢出在左，故正向平移）。
  // 文本没变不动 class/变量（notify 每帧跑，防止动画被重启）；ResizeObserver 覆盖窗口缩放重测。
  function marquee(boxId: string) {
    const box = $(boxId);
    const inner = box.querySelector<HTMLElement>(".mt")!;
    let sig = "";

    function measure() {
      if (!sig) return;
      const over = inner.scrollWidth - box.clientWidth;
      box.classList.toggle("over", over > 1);

      if (over > 1) {
        // 溢出在右：终点 = -(over+10)，让尾字完整滚进右缘清晰区（起点的 +10 见 CSS）
        box.style.setProperty("--mx", `${-(over + 10)}px`);
        box.style.setProperty("--md", `${Math.max(5, Math.round((over + 20) / 32))}s`);
      }
    }

    new ResizeObserver(measure).observe(box);

    return (text: string) => {
      if (text === sig) return;
      sig = text;
      inner.textContent = text;
      box.classList.remove("over");
      measure();
    };
  }

  const setTitle = marquee("np-title");
  const setArtist = marquee("np-artist");

  // —— 更多选项（⋮）：同名搜索 / 跳转歌手（次级菜单） / 跳转专辑 / 翻译选项 ——
  // 翻译与音译是替换关系：三档互斥（关闭 / 翻译 / 音译），且两路都在歌词**下方**那一行。
  // 翻译档优先翻译、本行没翻译则回落音译；音译档反之。取路规则见 src/lyric.ts 的 pickAux
  // （行级与逐字共用同一份）—— 行级视图在这里重建 DOM，逐字由内置引擎重建行表。
  // 开合是 class 驱动的缩放动画（.np-menu，锚在按钮圆心上）；跳转类动作先播收拢动画再走 hash。
  /** 设置页的歌词列档位落到本页 class；每次 notify 重读，档位切换无需重建歌词。 */
  const syncLyricLayout = () => {
    el.classList.toggle("np-lyrics-full", npLyricFullHeight());
    el.classList.toggle("np-hide-played", npLyricHidePlayed());
  };

  syncLyricLayout();

  /** 隐藏已播放行时的当前行锚位 = 封面顶边相对歌词容器顶边的比例。
   *  全高模式容器铺满窗口，封面顶边会被拉得过低，当前行按需求钉在容器上 1/3 处。 */
  const lyricTopAnchor = (): number | null => {
    if (!npLyricHidePlayed()) return null;

    if (npLyricFullHeight()) return 1 / 3;

    const host = karaHost.getBoundingClientRect();

    if (host.height <= 0) return null;
    const top = cover.getBoundingClientRect().top - host.top;

    return Math.max(0, Math.min(1, top / host.height));
  };

  const moreBtn = $("np-more");
  const moreMenu = $("np-menu");

  // —— 评论入口：⋮ 左侧的气泡按钮 + 右上角评论数角标（>99 显示 99+）——
  // 评论数据层与弹窗都动态 import：NP 页在首屏静态闭包里，不能把评论 UI / 数据一起钉进去。
  const commentBtn = $<HTMLButtonElement>("np-comment");
  const commentBadge = $<HTMLSpanElement>("np-comment-badge");

  type CommentsLib = typeof import("../lib/comments");

  let commentsLib: CommentsLib | null = null;
  let commentsLoading: Promise<CommentsLib> | null = null;
  let commentBadgeKey = "";
  let commentBadgeSeq = 0;

  const loadComments = (): Promise<CommentsLib> =>
    (commentsLoading ??= import("../lib/comments").then((m) => (commentsLib = m)));

  function paintCommentBadge(text: string, count: number): void {
    const hidden = !text || count <= 0;

    if (commentBadge.hidden !== hidden) commentBadge.hidden = hidden;

    if (!hidden && commentBadge.textContent !== text) commentBadge.textContent = text;
    commentBtn.setAttribute("aria-label", hidden ? "歌曲评论" : `歌曲评论（${count} 条）`);
  }

  /** 切歌（mid / 数字 id 变化）时才拉计数；同曲靠缓存/去重零请求。 */
  function syncCommentBadge(song: Song | null | undefined): void {
    if (!song || song.local || song.directUrl) {
      commentBadgeKey = "";
      paintCommentBadge("", 0);

      return;
    }

    if (!commentsLib) {
      void loadComments().then(() => syncCommentBadge(player.current)).catch(() => {});

      return;
    }

    const id = commentsLib.resolveSongId(song);
    const key = `${song.mid}:${id ?? 0}`;

    if (key === commentBadgeKey) return;
    commentBadgeKey = key;
    const seq = ++commentBadgeSeq;

    if (!id) { paintCommentBadge("", 0); return; }

    const cached = commentsLib.peekCommentCount(id);

    paintCommentBadge(cached?.badge ?? "", cached?.count ?? 0);

    commentsLib.fetchCommentCount(id).then((cc) => {
      if (seq !== commentBadgeSeq || commentBadgeKey !== key) return;
      paintCommentBadge(cc.badge, cc.count);
    }).catch(() => { if (seq === commentBadgeSeq) paintCommentBadge("", 0); });
  }

  commentBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const song = player.current;

    if (!song) return;
    closeMoreMenu();

    if (song.local || song.directUrl) { toast("本地 / 微云曲目暂无在线评论", "err"); return; }

    void loadComments().then((lib) => {
      if (!lib.resolveSongId(song)) { toast("该曲目暂无在线评论", "err"); return; }

      return import("./CommentsDialog").then(({ showCommentsDialog }) =>
        showCommentsDialog(song, player.currentSource).then(() => {
          // 关闭后强制刷新角标（可能发了 / 删了评论）
          commentBadgeKey = "";
          syncCommentBadge(player.current);
        }));
    }).catch((err) => toast(err instanceof Error ? err.message : String(err), "err"));
  });
  let singerPanel: HTMLElement | null = null;
  let auxButtons = new Map<LyricAuxMode, HTMLButtonElement>();
  let spectrumToggleBtn: HTMLButtonElement | null = null;
  let spectrumModeRow: HTMLElement | null = null;
  let spectrumModeButtons = new Map<string, HTMLButtonElement>();
  const menuOpen = () => moreMenu.classList.contains("open");
  // 与 CSS 收拢过渡时长（.13s）对齐：跳转前留出动画时间，视觉上是「缩回去 → 落到目标页」
  const MENU_CLOSE_MS = 140;

  function onDocDownMore(e: PointerEvent) {
    const t = e.target instanceof Node ? e.target : null;

    if (!moreMenu.contains(t) && !moreBtn.contains(t) && !singerPanel?.contains(t)) closeMoreMenu();
  }

  function onEscMore(e: KeyboardEvent) {
    if (e.key === "Escape") { e.stopPropagation(); closeMoreMenu(); }
  }

  function closeMoreMenu() {
    if (!menuOpen()) return;
    moreMenu.classList.remove("open");
    moreBtn.setAttribute("aria-expanded", "false");
    singerPanel?.remove();
    singerPanel = null;
    document.removeEventListener("pointerdown", onDocDownMore, true);
    document.removeEventListener("keydown", onEscMore, true);
  }

  /** 跳转类菜单项：先收拢（带动画）再跳目标页 —— 菜单原地消失/瞬间跳页都显得突兀。
   *  关键：正在播放页是铺满全窗的常驻悬浮层（player.expanded 驱动），只在底下换路由
   *  它仍盖在最上面 —— 必须把页面一起收起（同播放条收起钮的 expanded=false + notify）。 */
  function collapseThenRun(run: () => void) {
    closeMoreMenu();
    window.setTimeout(() => {
      player.expanded = false;
      player.notifyPublic();
      run();
    }, MENU_CLOSE_MS);
  }

  function menuRow(label: string, disabled: boolean, run?: () => void) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "np-menu-item";
    b.textContent = label;
    b.disabled = disabled;

    if (run) b.onclick = () => collapseThenRun(run);

    return b;
  }

/** 「跳转歌手」次级菜单：主列表只留一行入口，歌手名单（可能很长）悬停/聚焦时向左展开。
 *  面板挂在 .np 直下（fixed 定位）：不留在父菜单里面 —— ① 父菜单有 overflow/圆角裁切；
 *  ② 面板本身是页面级浮层（位置按视口夹取），提层级才不会跟着菜单一起缩回。
 *  （它在本页同样不做 backdrop 采样，见 style.css 的 .np-menu-sub-list 覆盖规则。） */
function singerSubmenu(singers: NonNullable<Song["singer"]>) {
  const row = document.createElement("div");
  row.className = "np-menu-sub";
  const trigger = document.createElement("button");

  trigger.type = "button";
  trigger.className = "np-menu-sub-btn";
  trigger.setAttribute("aria-haspopup", "menu");
  trigger.setAttribute("aria-expanded", "false");
  trigger.innerHTML = `<span>跳转歌手</span>${icons.right}`;

  const list = document.createElement("div");

  list.className = "np-menu-sub-list";
  list.setAttribute("role", "menu");
  list.setAttribute("aria-label", "跳转歌手");

  const position = () => {
    const anchor = trigger.getBoundingClientRect();

    list.style.left = "0px";
    list.style.top = "0px";

    // 先按「左弹」量一次，视口余量不够时换「右弹」；两次都是 fixed 布局，无第三种态。
    let left = anchor.right + 8;
    const width = list.offsetWidth;

    if (left + width > window.innerWidth - 8) left = Math.max(8, anchor.left - width - 8);

    list.style.left = `${Math.round(left)}px`;
    list.style.top = `${Math.round(Math.min(
      Math.max(8, anchor.top - 6),
      Math.max(8, window.innerHeight - 8 - list.offsetHeight),
    ))}px`;
  };

  const toggle = (open: boolean) => {
    row.classList.toggle("open", open);
    list.classList.toggle("open", open);
    trigger.setAttribute("aria-expanded", String(open));

    if (!open) return;

    position();
  };

  let closeTimer = 0;
  const cancelClose = () => window.clearTimeout(closeTimer);
  const keepOpen = () => { cancelClose(); toggle(true); };

  const scheduleClose = () => {
    cancelClose();
    closeTimer = window.setTimeout(() => toggle(false), 120);
  };

  trigger.addEventListener("pointerenter", keepOpen);
  trigger.addEventListener("focus", () => toggle(true));
  trigger.addEventListener("click", () => toggle(!row.classList.contains("open")));
  list.addEventListener("pointerenter", keepOpen);
  trigger.addEventListener("pointerleave", scheduleClose);
  list.addEventListener("pointerleave", scheduleClose);

  for (const a of singers) {
    if (!a?.mid) continue;

    const b = menuRow(stripEm(a.name) || "未知歌手", false, () => {
      location.hash = `#/singer?mid=${encodeURIComponent(a.mid!)}&name=${encodeURIComponent(stripEm(a.name) || "歌手")}`;
    });

    b.setAttribute("role", "menuitem");
    b.addEventListener("pointerenter", keepOpen);
    b.addEventListener("focus", () => toggle(true));
    list.append(b);
  }

  row.append(trigger);
  singerPanel = list;
  el.append(list);

  return row;
}

  /** 歌词接管模式是否生效（有解析出的行 + 提供器在位且启用）——菜单的歌词大小行据此显隐 */
  const karaModeNow = () => {
    const provider = sparkleKaraokeProvider();

    return player.karaoke.length > 0 && !!provider && (provider.enabled?.() ?? true);
  };

  function syncAuxButtons() {
    for (const [mode, b] of auxButtons) {
      const sel = player.lyricAux === mode;
      b.classList.toggle("sel", sel);
      b.setAttribute("aria-checked", String(sel));
    }
  }

  function syncSpectrumMenu() {
    const on = spectrumFacade.enabled();

    if (spectrumToggleBtn) {
      spectrumToggleBtn.classList.toggle("on", on);
      spectrumToggleBtn.setAttribute("aria-checked", String(on));
      spectrumToggleBtn.title = on ? "关闭真实音频频谱" : "开启真实音频频谱";
    }

    if (spectrumModeRow) spectrumModeRow.hidden = !on;
    const cur = currentSpectrumMode();

    for (const [id, b] of spectrumModeButtons) {
      const sel = id === cur;
      b.classList.toggle("sel", sel);
      b.setAttribute("aria-checked", String(sel));
    }
  }

  function openMoreMenu() {
    void loadSpectrumStyles();
    const s = player.current;
    moreMenu.innerHTML = "";
    singerPanel?.remove();
    singerPanel = null;

    if (s) {
      const name = songTitle(s) || "这首歌";
      // 同名搜索
      moreMenu.append(menuRow("同名搜索", false, () => {
        location.hash = `#/search?keyword=${encodeURIComponent(stripEm(s.name) || name)}`;
      }));
      // 跳转歌手：主列表只留入口，名单收进次级菜单
      const singers = (s.singer ?? []).filter((a) => !!a?.mid);

      moreMenu.append(singers.length ? singerSubmenu(singers) : menuRow("跳转歌手", true));

      // 跳转专辑
      const alb = s.album;
      const hasAlb = !!(alb?.mid || alb?.pmid);
      moreMenu.append(menuRow("跳转专辑", !hasAlb, () => {
        const base = String(alb!.pmid || alb!.mid).split("_")[0];
        location.hash = `#/album?mid=${encodeURIComponent(alb!.mid ?? base)}&name=${encodeURIComponent(stripEm(alb!.name) || "专辑")}`;
      }));

      // 跳转至歌单：回到**这一首**的来源页（真实歌单 / 虚拟歌单 / 搜索 / 本地 / 网盘）。
      // 逐首来源在入队时记录，所以插队进来的外部歌曲不会被送回队列原来的歌单；
      // 旧存档没有逐首记录时退回队列来源，再没有才置灰。
      const src = player.currentSource;

      moreMenu.append(menuRow("跳转至歌单", !src, () => {
        if (src) location.hash = src;
      }));
    } else {
      const empty = document.createElement("div");
      empty.className = "np-menu-empty";
      empty.textContent = "未在播放";
      moreMenu.append(empty);
    }

    // 翻译选项：三档按钮（关闭 / 翻译 / 音译）。点击后由 4Hz/notify 同步选中态
    const auxRow = document.createElement("div");
    auxRow.className = "np-menu-option";
    auxRow.setAttribute("role", "radiogroup");
    auxRow.setAttribute("aria-label", "歌词翻译选项");
    auxRow.innerHTML = `<span>翻译选项</span><div class="np-menu-opts"></div>`;
    const opts = auxRow.querySelector<HTMLElement>(".np-menu-opts")!;
    auxButtons = new Map();

    for (const mode of LYRIC_AUX_MODES) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "np-menu-opt";
      b.dataset.aux = mode;
      b.setAttribute("role", "radio");
      b.setAttribute("aria-checked", String(player.lyricAux === mode));
      b.textContent = { off: "关闭", translation: "翻译", romanization: "音译" }[mode];
      b.onclick = () => player.setLyricAuxMode(mode);
      auxButtons.set(mode, b);
      opts.append(b);
    }

    syncAuxButtons();
    moreMenu.append(auxRow);
    // 真实音频频谱：总开关 + 形态。开关/形态和 Sparkle ctx 共用同一份持久化偏好；
    // 这里不包成 menuRow —— 调开关不该顺手收起菜单，用户还要继续挑形态。
    const specRow = document.createElement("div");
    specRow.className = "np-menu-toggle";
    specRow.innerHTML = `<span>频谱可视化</span><button type="button" class="np-menu-switch" role="switch" aria-checked="false" aria-label="频谱可视化"><i></i></button>`;
    spectrumToggleBtn = specRow.querySelector<HTMLButtonElement>(".np-menu-switch")!;
    spectrumToggleBtn.onclick = () => spectrumFacade.setEnabled(!spectrumFacade.enabled());
    moreMenu.append(specRow);

    spectrumModeRow = document.createElement("div");
    spectrumModeRow.className = "np-menu-option np-menu-spectrum-modes";
    spectrumModeRow.setAttribute("role", "radiogroup");
    spectrumModeRow.setAttribute("aria-label", "频谱形态");
    spectrumModeRow.innerHTML = `<span>频谱模式</span><div class="np-menu-opts"></div>`;
    const specOpts = spectrumModeRow.querySelector<HTMLElement>(".np-menu-opts")!;
    spectrumModeButtons = new Map();

    for (const m of spectrumModes()) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "np-menu-opt";
      b.dataset.spectrumMode = m.id;
      b.setAttribute("role", "radio");
      b.textContent = m.label;
      b.onclick = () => spectrumFacade.setMode(m.id);
      spectrumModeButtons.set(m.id, b);
      specOpts.append(b);
    }

    moreMenu.append(spectrumModeRow);
    syncSpectrumMenu();

    // 歌词大小：−/+ 步进（任何渲染模式下歌词就位时都出现 —— 行级与 AMLL 逐字/行级都吃
    // --np-ly-scale，见 style.css 的 .np-kara-host）。菜单开着时 Ctrl+滚轮缩放 →
    // zoomLyric 里的 syncSizeRow 会原地更新读数与禁用态。
    if (player.lyrics.length > 0 || lineEls.length > 0) {
      const size = document.createElement("div");
      size.className = "np-menu-size";
      size.title = "也可在歌词上按住 Ctrl 滚轮（触控板捏合）调节";
      size.innerHTML = `<span>歌词大小</span><div class="np-menu-size-ctl">
        <button type="button" class="np-size-dec" aria-label="缩小歌词" title="缩小歌词">−</button>
        <span class="np-size-val">${Math.round(lyScale * 100)}%</span>
        <button type="button" class="np-size-inc" aria-label="放大歌词" title="放大歌词">+</button></div>`;
      size.querySelector<HTMLButtonElement>(".np-size-dec")!.onclick = () => zoomLyric(-1);
      size.querySelector<HTMLButtonElement>(".np-size-inc")!.onclick = () => zoomLyric(1);
      moreMenu.append(size);
      syncSizeRow(); // 先入树再同步：禁用态要在行上生效（syncSizeRow 查的是 moreMenu 内的行）
    }

    // 歌词延迟：−/+ 步进（0.1s 一档，±10s），点数值归零。**按歌曲**保存在 localStorage
    // （lib/lyric-delay.ts），宿主只负责把值现读透传 —— 内置 AMLL / 插件提供器 / 接管视图
    // 经 ctx.lyricDelay() 自取，行级兜底视图在 notify 里以同口径扣减；正数 = 歌词更晚出现。
    if (s?.mid && (player.lyrics.length > 0 || lineEls.length > 0)) {
      const delay = document.createElement("div");
      delay.className = "np-menu-delay";
      delay.title = "按歌曲微调歌词同步：正数歌词延后出现，负数提前";
      delay.innerHTML = `<span>歌词延迟</span><div class="np-menu-delay-ctl">
        <button type="button" class="np-delay-dec" aria-label="歌词提前 0.1 秒" title="歌词提前 0.1 秒">−</button>
        <button type="button" class="np-delay-val" aria-label="重置歌词延迟" title="点击归零（本曲）"></button>
        <button type="button" class="np-delay-inc" aria-label="歌词延后 0.1 秒" title="歌词延后 0.1 秒">+</button></div>`;
      delay.querySelector<HTMLButtonElement>(".np-delay-dec")!.onclick = () => stepLyricDelay(-1);
      delay.querySelector<HTMLButtonElement>(".np-delay-inc")!.onclick = () => stepLyricDelay(1);
      delay.querySelector<HTMLButtonElement>(".np-delay-val")!.onclick = () => applyLyricDelay(0);
      moreMenu.append(delay);
      syncDelayRow();
    }

    // Sparkle 插件追加项（⋮ 是扁平列表：label / disabled / run / danger / note 生效，
    // sub 与缩略图在这个面上不渲染 —— 契约见 SDK 的 SparkleNpMenuCtx）。
    // ctx 每次打开现算，带的是当时那首曲的只读快照（没在播时是 null）。
    for (const it of sparkleNpMenuItems({ song: s ?? null })) {
      const b = menuRow(it.label, it.disabled === true, it.run);

      if (it.note) b.title = it.note;

      if (it.danger) b.classList.add("danger");
      moreMenu.append(b);
    }

    moreMenu.classList.add("open");
    moreBtn.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", onDocDownMore, true);
    document.addEventListener("keydown", onEscMore, true);
  }

  moreBtn.addEventListener("click", () => (menuOpen() ? closeMoreMenu() : openMoreMenu()));

  // —— 音质胶囊 + 音频流信息浮窗（⋮ 旁）：胶囊显示最后实际应用的档位（lastStream，未播放
  //     时回落当前设置，同播放条口径）；点击弹出以胶囊为锚的浮窗，现场对当前播放流取头
  //     字节探测 编码格式/采样率/采样精度/码率/声道（lib/streaminfo，结果按流 URL 缓存）。
  //     浮窗只展示不切换：切档在播放条胶囊的音质菜单里做。 ——
  const qPill = $("np-quality"), qInfo = $("np-qinfo");
  const qinfoOpen = () => qInfo.classList.contains("open");
  let lastQLabel = ""; // 胶囊文案签名（4Hz notify 里防重复写 DOM）
  let qFillSig = "";   // 浮窗内容签名

  // 探测/格式化整条链路只在用户点开浮窗时才需要；别让 7KB 解析器常驻首屏。
  type StreamInfoApi = typeof import("../lib/streaminfo");

  let streamInfoApi: Promise<StreamInfoApi> | null = null;
  let streamInfoFmt: StreamInfoApi | null = null;

  const loadStreamInfoApi = async (): Promise<StreamInfoApi> => {
    streamInfoApi ??= import("../lib/streaminfo");
    streamInfoFmt = await streamInfoApi;

    return streamInfoFmt;
  };

  function onDocDownQ(e: PointerEvent) {
    const t = e.target instanceof Node ? e.target : null;

    if (!qInfo.contains(t) && !qPill.contains(t)) closeQInfo();
  }

  function onEscQ(e: KeyboardEvent) {
    if (e.key === "Escape") { e.stopPropagation(); closeQInfo(); }
  }

  function closeQInfo() {
    if (!qinfoOpen()) return;
    qInfo.classList.remove("open");
    qPill.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", onDocDownQ, true);
    document.removeEventListener("keydown", onEscQ, true);
  }

  function qiRow(label: string, value: string) {
    const d = document.createElement("div");
    d.className = "qi-row";
    const l = document.createElement("span");
    l.textContent = label;
    const v = document.createElement("b");
    v.textContent = value;
    d.append(l, v);

    return d;
  }

  function qiEmpty(text: string) {
    const d = document.createElement("div");
    d.className = "qi-empty";
    d.textContent = text;

    return d;
  }

  function qiHead(): HTMLElement {
    const d = document.createElement("div");
    d.className = "qi-title";
    const t = document.createElement("span");
    t.textContent = "音频流信息";
    d.append(t);
    const ls = getLastStream();

    if (player.current && ls) {
      const tier = document.createElement("span");
      tier.className = "qi-tier";
      tier.textContent = ls.degraded ? `${ls.label}（已回退）` : ls.label;
      d.append(tier);
    }

    return d;
  }

  /** 流信息 → 指纹（4Hz 重建判定用）：只取展示字段，缺项按空串。 */
  function streamInfoSig(info: StreamInfo): string {
    return `${info.codec}|${info.sampleRate ?? ""}|${info.bitDepth ?? ""}|${Math.round(info.bitrate ?? 0)}|${info.channels ?? ""}`;
  }

  function fillQInfo(url: string, info: StreamInfo | null | "none" | "pending") {
    let infoSig = "null";

    if (info === "none" || info === "pending") infoSig = info;
    else if (info !== null) infoSig = streamInfoSig(info);

    const sig = url + "|" + infoSig;

    if (sig === qFillSig && qInfo.childElementCount) return; // notify 4Hz：内容没变不重建 DOM
    qFillSig = sig;
    qInfo.innerHTML = "";
    qInfo.append(qiHead());

    if (info === "none") { qInfo.append(qiEmpty(player.current ? "等待播放流…" : "未在播放")); return; }

    if (info === "pending") { qInfo.append(qiEmpty("探测中…")); return; }

    if (!info) { qInfo.append(qiEmpty("流信息不可用")); return; }

    const fmt = streamInfoFmt;

    if (!fmt) { qInfo.append(qiEmpty("流信息不可用")); return; }

    qInfo.append(
      qiRow("编码格式", info.codec),
      qiRow("采样率", fmt.fmtSampleRate(info.sampleRate)),
      qiRow("采样精度", fmt.fmtBitDepth(info.bitDepth)),
      qiRow("码率", fmt.fmtBitrate(info)),
      qiRow("声道", fmt.fmtChannels(info.channels)),
    );
  }

  /** 打开/刷新浮窗内容：先画即时态，探测回来后（仍开着且还是同一条流）再落最终行 */
  async function syncQInfo() {
    const url = player.streamUrl;

    if (!player.current || !url) { fillQInfo("", "none"); return; }

    const fmt = await loadStreamInfoApi();
    const cached = fmt.cachedStreamInfo(url);

    if (cached) {
      const info = await cached;

      if (qinfoOpen() && player.streamUrl === url) fillQInfo(url, info);

      return;
    }

    fillQInfo(url, "pending");
    const info = await fmt.probeStreamInfo(url, { duration: player.duration });

    if (qinfoOpen() && player.streamUrl === url) fillQInfo(url, info);
  }

  qPill.addEventListener("click", () => {
    if (qinfoOpen()) { closeQInfo(); return; }

    closeMoreMenu(); // 两个浮窗同锚区：只开一个
    qInfo.classList.add("open");
    qPill.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", onDocDownQ, true);
    document.addEventListener("keydown", onEscQ, true);
    void syncQInfo();
  });

  // —— ESC 收起本页（画廊模式下顺路退出全屏，联动在 notify 的 expanded 迁移里）——
  // 菜单开着时由它自己的捕获监听（stopPropagation）接管，走不到这里；搜索框/列表工具
  // 输入框里的 ESC 只清输入不收页；队列拖拽的 ESC 已 preventDefault，同样不抢。
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;

    if (e.target instanceof Element && e.target.closest("input, textarea")) return;

    if (!player.expanded) return;
    player.expanded = false;
    player.notifyPublic();
  });

  let lastMid = "";        // 歌词行 DOM 只在换曲/内容版本/状态/辅助行档位变化时重建
  let lastLyricState = "";
  let lastLyricRevision = -1; // 同曲重导入：状态仍是 ok，但内容版本变了，DOM 必须重建
  let lastAuxMode = "";    // 翻译选项档位（换档要重挑每行的辅助行文本）
  let lastIdx = -1;        // 高亮行索引（避免每帧改 class）
  let lastCover: string | null = null; // 封面 img 的 src 签名（4Hz notify 里防 <img> 重建/重解码）
  let lastCoverMid = "";   // 上一首的 mid：换曲才翻，同曲换候选/展开换档不翻
  let coverSeen = false;
  let npCoverWant = "";    // 当前封面候选链的指纹（首项 URL；换曲/换封面才重置降级游标）
  let npCoverUrls: string[] = [];
  let npCoverTry = 0;
  let lineEls: HTMLElement[] = [];
  let coverFlipGhost: HTMLElement | null = null;
  let coverFlipAnims: Animation[] = [];
  let coverFlipSeq = 0;

  function clearCoverFlip() {
    coverFlipSeq++;

    for (const anim of coverFlipAnims) {
      try { anim.cancel(); } catch { /* 动画已结束/已取消 */ }
    }

    coverFlipAnims = [];
    coverFlipGhost?.remove();
    coverFlipGhost = null;
  }

  /** 切歌/插件回放：旧图克隆成第二面，两面在 50% 处同时转到侧棱，
   *  随后新面转正并带一点惯性过冲。主封面 DOM 始终只有当前曲的一张 <img>。 */
  function flipCover(dir: CoverFlipDirection, update: (() => void) | null) {
    const canFlip = player.expanded && !!player.current && !el.classList.contains("np-taken-over")
      && !!cover.firstElementChild && !reduceMotion();

    if (!canFlip) {
      clearCoverFlip();
      update?.();

      return;
    }

    // SAFETY: cloneNode(true) 复制的是 cover 元素本身，节点类型与 cover 一致
    const ghost = cover.cloneNode(true) as HTMLElement;

    clearCoverFlip();
    ghost.removeAttribute("id");
    ghost.classList.add("np-cover-ghost");
    ghost.setAttribute("aria-hidden", "true");
    cover.parentElement?.append(ghost);
    coverFlipGhost = ghost;
    update?.();

    const frames = coverFlipFrames(dir);

    const options: KeyframeAnimationOptions = {
      duration: COVER_FLIP_MS,
      easing: "linear",
      fill: "both",
    };

    const incoming = cover.animate(frames.incoming, options);
    const outgoing = ghost.animate(frames.outgoing, options);
    const seq = ++coverFlipSeq;

    coverFlipAnims = [incoming, outgoing];
    void Promise.allSettled([incoming.finished, outgoing.finished]).then(() => {
      if (seq !== coverFlipSeq) return;
      clearCoverFlip();
    });
  }

  // 正在播放页大封面从 QQ 音乐最高档 1500 起取；个别专辑没有该档时 <img> 404，
  // 按候选链逐级下降到 1200/800/500/300/150/90。候选首项兼作指纹：4Hz notify
  // 不会反复重建 <img>/重解码，只有真的换曲或本地封面版本变化才重置游标。
  function paintNpCover(pic: string) {
    cover.innerHTML = pic ? `<img src="${pic}" alt=""/>` : `<div class="np-cover-ph">${icons.disc ?? ""}</div>`;

    const img = cover.querySelector("img");

    if (img) img.onerror = () => {
      if (npCoverUrls[npCoverTry] !== pic) return; // 期间已换曲/换候选

      npCoverTry++;
      lastCover = null;
      showNpCover(player.current, player.expanded);
    };
  }

  function showNpCover(s: Song | undefined, open: boolean) {
    // 收起态整页 opacity:0 但仍在 DOM 里：别让一张看不见的 1500×1500 占着解码位图
    // （实测 ~8.6MB）。收起只留 300 档，展开瞬间再按候选链升到 1500；关回来自动降回。
    // 候选链按高→低排列，末尾三项就是 300/150/90（本地/微云只有一个 URL，slice 后仍是它）。
    const urls = open ? coverUrlCandidates(s) : coverUrlCandidates(s).slice(-3);
    const want = urls[0] ?? "";

    if (want !== npCoverWant) {
      npCoverWant = want;
      npCoverUrls = urls;
      npCoverTry = 0;
      lastCover = null;
    }

    const pic = npCoverUrls[npCoverTry] ?? "";
    const mid = s?.mid ?? "";
    const switched = coverSeen && !!mid && !!lastCoverMid && mid !== lastCoverMid;

    coverSeen = true;
    lastCoverMid = mid;

    if (!switched && pic === lastCover) return;
    lastCover = pic;

    if (switched && open) {
      flipCover(player.coverFlipDirection, () => paintNpCover(pic));

      return;
    }

    if (switched || !open) clearCoverFlip();
    paintNpCover(pic);
  }

  // 插件回放入口（player.flipCover）：默认布局在屏上才动；接管视图与收起态直接忽略。
  bindNpCoverFlip((dir) => flipCover(dir, null));

  // —— 歌词（提供器接管 .np-kara-host：内置 AMLL 渲染逐字 QRC/TTML 与行级 LRC）——
  // notify 只有 4Hz，逐字扫色要逐帧时间：逐帧时钟/播放态/翻译显隐/收起冻结全部由
  // provider 的 render 自理（经 render ctx 闭包读到的永远是当前态）；宿主只管在
  // 换曲/歌词状态/逐字开关/提供器身份变化时清容器重挂。
  let lastKaraMode = false;
  let karaProvider: SparkleKaraokeProvider | null = null;
  let karaCleanup: (() => void) | null = null;

  function disposeKara() {
    if (karaCleanup) { try { karaCleanup(); } catch (e) { console.warn("[np] 逐字渲染清理失败", e); } }

    karaCleanup = null;
    karaProvider = null;
    karaHost.innerHTML = ""; // 容器内容整个交给 provider，清理时兜底清空
  }

  // 隐藏已播放行时，普通滚轮进入临时浏览态：先把已播放行放出来，停手 3 秒再收回。
  // 只调整隐藏开关，不接管 AMLL 自己的滚动引擎，所以鼠标滚轮/触控板手势仍按原逻辑工作。
  const LYRIC_BROWSE_MS = 3000;
  let karaBrowsingUntil = 0;

  function buildKara() {
    disposeKara();
    const provider = sparkleKaraokeProvider();

    if (!provider) return;
    karaProvider = provider;
    karaCleanup = provider.render(karaHost, player.karaoke, {
      time: () => (player.time + player.lyricComp) * 1000, // 补偿按后端区分，见 player.lyricComp
      // 缓冲中（起播预缓冲/网络卡顿/seek 到未缓存区）也算「暂停」：AMLL 的逐词
      // 遮罩是 Web Animations 实时动画，enable 之后按墙钟自己走 —— 只把 time() 冻住
      // 挡不住它，当前句会一路扫到行尾停住。必须同时 pause，声音回来再 resume。
      paused: () => player.paused || player.buffering,
      expanded: () => player.expanded,
      showTrans: () => player.showTrans,
      lyricAux: () => player.lyricAux,
      // 按歌曲的「歌词延迟」（毫秒，正=延后）：现读透传，渲染方自己扣减（契约见 SDK
      // SparkleKaraokeRenderCtx.lyricDelay 注释；存储与符号口径见 lib/lyric-delay.ts）
      lyricDelay: () => getLyricDelayMs(player.current),
      hidePassedLines: () => npLyricHidePlayed() && Date.now() >= karaBrowsingUntil,
      lyricTopAnchor,
      seek: (ms) => { player.seek(ms / 1000, { immediate: true }); setBrowse(false); },
      onNotify: (cb) => player.on(cb),
    }) ?? null;
  }

  // —— 滚轮翻阅：浏览模式暂停自动跟随；3s 无操作回到跟随，或点击任意行立刻跟随该句 ——
  // 浏览态给列表挂 .browse：整列去模糊提亮（翻阅是为了读，雾化只属于跟随态的氛围）。
  let browsing = false;
  let browseTimer = 0;

  const setBrowse = (v: boolean) => {
    browsing = v;
    lyrics.classList.toggle("browse", v);

    if (!v) window.clearTimeout(browseTimer);
  };

  const enterBrowse = () => {
    window.clearTimeout(browseTimer);
    setBrowse(true);
    browseTimer = window.setTimeout(() => {
      setBrowse(false);
      followCurrent(); // 回到跟随态：立刻把当前句滚回中心
    }, LYRIC_BROWSE_MS);
  };

  lyrics.addEventListener("wheel", (e) => { if (!e.ctrlKey) enterBrowse(); }, { passive: true });
  lyrics.addEventListener("pointerdown", enterBrowse, { passive: true });
  // 逐字歌词的滚轮由 AMLL 自己接管；这里只推迟“隐藏已播放行”的恢复，不拦截事件。
  karaHost.addEventListener("wheel", (e) => {
    if (!e.ctrlKey) karaBrowsingUntil = Date.now() + LYRIC_BROWSE_MS;
  }, { passive: true });
  // 窗口/频谱改变歌词列高度时，隐藏档的“当前行贴封面顶边”也要重新量一次。
  window.addEventListener("resize", () => {
    if (!npLyricHidePlayed() || !el.classList.contains("open") || browsing || lastIdx < 0) return;
    requestAnimationFrame(followCurrent);
  });

  // —— LRC 字号/行距缩放（--np-ly-scale）：字号与行距（em 排版）随同一系数缩放，改的是
  //    font-size 而非 transform，任何档位文字都锐利。⋮ 菜单「歌词大小」−/+ 与歌词上
  //    Ctrl+滚轮（触控板捏合同）共用一档；系数持久化 Style.LyricScale。菜单每次打开现建
  //    行 DOM（读数/禁用态即最新）；菜单开着时缩放（如 Ctrl+滚轮）由 syncSizeRow 原地跟随。
  //    AMLL（.np-kara-host）同吃这一系数：字体基准 × --np-ly-scale，故菜单行两种模式都出现。 ——
  let lyScale = getLyricScale();
  el.style.setProperty("--np-ly-scale", lyScale.toFixed(2));

  function syncSizeRow() {
    const val = moreMenu.querySelector<HTMLElement>(".np-size-val");

    if (!val) return;
    val.textContent = `${Math.round(lyScale * 100)}%`;
    const dec = moreMenu.querySelector<HTMLButtonElement>(".np-size-dec");
    const inc = moreMenu.querySelector<HTMLButtonElement>(".np-size-inc");

    if (dec) dec.disabled = lyScale <= LYRIC_SCALE_MIN + 1e-9;

    if (inc) inc.disabled = lyScale >= LYRIC_SCALE_MAX - 1e-9;
  }

  function zoomLyric(dir: 1 | -1) {
    const clamped = Math.min(LYRIC_SCALE_MAX, Math.max(LYRIC_SCALE_MIN, Math.round((lyScale + dir * LYRIC_SCALE_STEP) * 100) / 100));

    if (clamped === lyScale) return;
    lyScale = clamped;
    setLyricScale(lyScale);
    el.style.setProperty("--np-ly-scale", lyScale.toFixed(2));
    syncSizeRow();

    if (!browsing) followCurrent(); // 行高变了：把当前句重新带回中心
  }

  // —— 歌词延迟（当前曲）：读数/禁用态同步 + 写入。不重建歌词 DOM —— 逐字（AMLL/插件）每帧
  //    现读 ctx.lyricDelay()，行级走 notify 里的同一表达式；补一刀 notifyPublic 是为了
  //    「暂停时调延迟」也立刻反映（暂停中 4Hz 广播不在，高亮行号得靠这次事件挪动）。
  function syncDelayRow() {
    const val = moreMenu.querySelector<HTMLElement>(".np-delay-val");

    if (!val) return;
    const ms = getLyricDelayMs(player.current);
    val.textContent = fmtLyricDelay(ms);
    const dec = moreMenu.querySelector<HTMLButtonElement>(".np-delay-dec");
    const inc = moreMenu.querySelector<HTMLButtonElement>(".np-delay-inc");

    if (dec) dec.disabled = ms <= -LYRIC_DELAY_MAX_MS;

    if (inc) inc.disabled = ms >= LYRIC_DELAY_MAX_MS;
  }

  function applyLyricDelay(ms: number) {
    const v = Math.round(Math.min(LYRIC_DELAY_MAX_MS, Math.max(-LYRIC_DELAY_MAX_MS, ms)) / LYRIC_DELAY_STEP_MS) * LYRIC_DELAY_STEP_MS;

    if (v === getLyricDelayMs(player.current)) return;
    setLyricDelayMs(player.current, v);
    syncDelayRow();
    player.notifyPublic();
  }

  const stepLyricDelay = (dir: 1 | -1) => applyLyricDelay(getLyricDelayMs(player.current) + dir * LYRIC_DELAY_STEP_MS);
  let lastZoomAt = 0;

  const onZoomWheel = (e: WheelEvent) => {
    if (!e.ctrlKey) return; // 行级列上普通滚轮走翻阅（上面的 passive 监听）
    e.preventDefault();     // 先顶掉浏览器页面缩放；节流只影响步进不影响拦截
    const now = performance.now();

    if (now - lastZoomAt < 100) return; // 触控板捏合事件密集，节流成可控的档位步进
    lastZoomAt = now;
    zoomLyric(e.deltaY < 0 ? 1 : -1);   // 上滚放大
  };

  // 行级列与 AMLL 容器都接：kara 模式下 .np-lyrics 是 display:none，滚轮事件落不到它上面。
  lyrics.addEventListener("wheel", onZoomWheel, { passive: false });
  karaHost.addEventListener("wheel", onZoomWheel, { passive: false });

  function followCurrent() {
    const line = lineEls[lastIdx];

    if (!line) return;
    const lr = lyrics.getBoundingClientRect();
    const lineRect = line.getBoundingClientRect();

    // 隐藏已播放行时，当前行顶边与封面顶边同高（全高模式钉在容器上 1/3）；
    // 其余档位保持原来的居中跟随。
    const anchorTop = npLyricHidePlayed()
      ? (npLyricFullHeight() ? lyrics.clientHeight / 3 : cover.getBoundingClientRect().top - lr.top)
      : (lyrics.clientHeight - lineRect.height) / 2;

    const top = lyrics.scrollTop + lineRect.top - lr.top - anchorTop;
    lyrics.scrollTo({ top, behavior: "smooth" });
  }

  function buildLyricDom(s: Song | undefined) {
    lastMid = s?.mid ?? "";
    lastIdx = -1;
    setBrowse(false);

    if (!s) { lyrics.innerHTML = `<div class="np-ly-empty">未在播放</div>`; lineEls = []; return; }

    if (player.lyricState === "loading" || (player.lyricState === "idle" && !player.lyrics.length)) { lyrics.innerHTML = `<div class="np-ly-empty">歌词加载中…</div>`; lineEls = []; return; }

    if (!player.lyrics.length) { lyrics.innerHTML = `<div class="np-ly-empty">暂无歌词</div>`; lineEls = []; return; }

    lyrics.innerHTML = "";

    for (const line of player.lyrics) {
      const d = document.createElement("div");
      d.className = "np-ly-line";
      // 辅助行 = 按当前档位挑好的一路（翻译⇄音译互斥，同一行位置；off 则整行不建）
      const aux = pickAux(line, player.lyricAux);
      d.innerHTML = `<span class="l1">${escapeHtml(line.text)}</span>${aux ? `<span class="l2">${escapeHtml(aux)}</span>` : ""}`;
      // 点击跳回该行并恢复跟随：屏幕上的行是被延迟挪出来的一行，落要点回真实播放位
      // （line.t 单位秒，delay 毫秒 → /1000）
      d.onclick = () => { player.seek(line.t + getLyricDelayMs(player.current) / 1000, { immediate: true }); setBrowse(false); };

      lyrics.append(d);
    }

    lineEls = [...lyrics.querySelectorAll<HTMLElement>(".np-ly-line")];
  }

  // —— 背景交叉淡化（双层 .np-bg：A 垫底 / B 淡入）——
  // 直接换 backgroundImage 会有「旧图已清、新图未解码」的透明窗口：np 遮罩只做轻度压暗，
  // 底下的主页面（Content View）会透出来 —— 正在播放页切歌「闪一下 Content View」的根源。
  // 分工：A = 垫底层，恒显不透明（B 完全淡出后可见）；B = 淡入层（DOM 序在 A 之上，
  // **不许碰 z-index** —— np-inner 是 z1、scrim 是 z-auto，背景层一旦提到 z1 就会盖住
  // scrim 的歌词列渐变蒙版，逐字模式的可读性背光直接消失）。时序：新图经 Image() 预载，
  // 解码完成后写到 B 淡入盖住 A 的旧图；过渡结束把 A 原地换成新图（在不透明的 B 底下换，
  // 肉眼不可见）再让 B 退场 —— 任何时刻可见面 = 新图或旧图，从无透明缝隙。
  // notify 是 4Hz 高频调用：同封面幂等返回，慢 onload 以 bgWant 判最新防旧图顶掉新图。
  let bgHold = "";   // A 层内容（B 透明时用户看到的图）
  let bgFade = "";   // B 层正在淡入的内容
  let bgWant = "";   // 最近一次请求的封面 URL
  let bgFailed = ""; // 加载失败过的封面 URL：notify 4Hz 会反复进来，别对着 404 封面刷请求
  let bgSettle = 0;  // 淡入完成后的收尾定时器（A 换新图 + B 退场）

  const settleBg = (pic: string) => {
    bgHold = pic;
    bgFade = "";
    bgA.style.backgroundImage = `url("${pic}")`;
    bgA.classList.add("show");
    bgB.classList.remove("show");
    bgB.style.backgroundImage = ""; // 释放 B 上的位图（A 已接管）
  };

  function applyBg(pic: string) {
    bgWant = pic;

    if (!pic) {
      window.clearTimeout(bgSettle);
      bgHold = bgFade = "";
      bgA.classList.remove("show");
      bgA.style.backgroundImage = "";
      bgB.classList.remove("show");
      bgB.style.backgroundImage = "";

      return;
    }

    if (pic === bgHold || pic === bgFade || pic === bgFailed) return; // 已在屏 / 已在淡入 / 已知失败（不动进行中的收尾）
    window.clearTimeout(bgSettle); // 真要换图：作废上一轮收尾，避免它把新图当旧图换掉
    const img = new Image();
    img.onload = () => {
      if (bgWant !== pic) return; // 预载期间又换曲了
      bgFade = pic;
      bgB.style.backgroundImage = `url("${pic}")`;
      bgB.classList.add("show"); // .45s 淡入（CSS 过渡），盖在 A 的旧图上
      bgSettle = window.setTimeout(() => settleBg(pic), 520);
    };

    img.onerror = () => { if (bgWant === pic) { bgFailed = pic; applyBg(""); } }; // 封面 404：回到无背景态（固体底色兜底）

    img.src = pic;
  }

  // —— AMLL 网格渐变背景（MeshGradientRenderer）：与 Quaver Design 双层封面并行存在，
  //    由 data-np-bg 按偏好/主题声明切换可见性。实例懒加载并按当前曲 setAlbum，
  //    收起页面时 pause（rAF 停），展开且在播时 resume。
  type NpAml = import("@applemusic-like-lyrics/core").BackgroundRender<import("@applemusic-like-lyrics/core").MeshGradientRenderer>;

  let npAml: NpAml | null = null;
  let npAmlInit: Promise<NpAml | null> | null = null;
  let npAmlPic = "";
  let npRenderer: BackgroundRenderer | "unset" = "unset";

  const npProxied = (url: string) => "/api/img?u=" + encodeURIComponent(url);

  // 主题声明 renderer 时歌词页风格随之钉死（无论主页背景归谁）—— off 主题的视觉口径
  // 连歌词页一起管，不允许设置页再把它改成另一套
  const npRendererNow = (): BackgroundRenderer => backgroundRendererOf(sparkleActiveTheme()) ?? getNpBackgroundRenderer();

  async function ensureNpAml(): Promise<NpAml | null> {
    if (npAml) return npAml;

    if (!npAmlInit) {
      npAmlInit = (async () => {
        const { BackgroundRender, MeshGradientRenderer } = await import("@applemusic-like-lyrics/core");

        if (!MeshGradientRenderer.isSupported()) return null;

        const inst = BackgroundRender.new(MeshGradientRenderer);
        inst.setRenderScale(1);
        inst.setStaticMode(false);
        amllHost.append(inst.getElement());

        return inst;
      })().catch(() => null);
    }

    const inst = await npAmlInit;

    if (inst) npAml = inst;

    return inst;
  }

  function syncNpAml(pic: string, open: boolean) {
    const renderer = npRendererNow();

    if (renderer === npRenderer && pic === npAmlPic && el.dataset.npBg === renderer) {
      // 图与风格都没变：只同步播放态（收起/暂停即停 rAF，展开且在播才续）
      if (renderer === "mesh") { if (player.playing && open) npAml?.resume(); else npAml?.pause(); }

      return;
    }

    npRenderer = renderer;
    npAmlPic = pic;
    el.dataset.npBg = renderer;

    // quaver：双图层照常，AMLL 层停掉并藏起
    if (renderer === "quaver") {
      npAml?.pause();
      amllHost.classList.remove("show");
      applyBg(pic);

      return;
    }

    // mesh：AMLL 出场，双图层收掉（防穿透：Quaver 图层不能再垫在底下）
    applyBg("");
    bgA.classList.remove("show"); bgA.style.backgroundImage = "";
    bgB.classList.remove("show"); bgB.style.backgroundImage = "";
    bgWant = bgHold = bgFade = "";

    if (!pic) { npAml?.pause(); amllHost.classList.remove("show"); return; }

    void ensureNpAml().then((inst) => {
      if (!inst || npAmlPic !== pic || npRendererNow() !== "mesh") return;

      amllHost.classList.add("show");
      void inst.setAlbum(npProxied(pic)).then(() => {
        if (npAmlPic !== pic) return;

        if (player.playing && player.expanded) inst.resume();
        else inst.pause();
      }).catch(() => { if (npAmlPic === pic) amllHost.classList.remove("show"); });
    });
  }

  // —— 画廊模式（player.gallery，运行时态；开关在播放条按钮）——
  // npFullscreen 标记「当前全屏是本页带起来的」：只有这种情况收起本页才退全屏；
  // 用户经 WM 手势自己进的全屏（gallery 关着）不归本页管，收起时不去抢窗口态。
  let lastExpanded = player.expanded;
  let npFullscreen = false;
  onFullscreenChange((on) => {
    // 回同步：外部退出（WM/最大化钮）→ 画廊会话结束、本页不再认领；
    // 外部进入且画廊开着且本页开着 → 视作本页接管
    if (!on) {
      npFullscreen = false;

      if (player.gallery) {
        player.gallery = false;
        player.notifyPublic(); // 立即释放 idle 抑制并熄灭播放条按钮
      }
    }
    else if (player.expanded && player.gallery) npFullscreen = true;
  });

  player.on(() => {
    const s = player.current;
    const open = player.expanded;
    const hidePlayedChanged = el.classList.contains("np-hide-played") !== npLyricHidePlayed();
    syncLyricLayout();

    // 画廊模式联动。放在早退之前：无歌收起也要能退出全屏。
    //  - 展开迁移：画廊开着 → 进全屏；收起 → 画廊会话结束，本页带的全屏随之退出
    //  - 无展开迁移但 gallery 刚被播放条置真（本页已开着）→ 立即进全屏
    if (open !== lastExpanded) {
      lastExpanded = open;
      // 顶栏随播放页展开而隐藏：释放搜索焦点，让候选关闭、ESC 交回播放页。
      const focused = document.activeElement;

      if (open && focused instanceof HTMLElement && focused.closest(".content-top")) focused.blur();

      if (open && player.gallery && !isFullscreen()) { npFullscreen = true; setFullscreen(true); }
      else if (!open) {
        player.gallery = false;

        if (npFullscreen) { npFullscreen = false; setFullscreen(false); }

        closeQInfo();
      }
    } else if (player.gallery && open && !npFullscreen && !isFullscreen()) {
      npFullscreen = true;
      setFullscreen(true);
    }

    el.classList.toggle("open", open);
    el.classList.toggle("queue-open", player.queueOpen);
    el.classList.toggle("hide-trans", !player.showTrans);
    // 封面悬浮感的开关：只在真的在放（有歌 + 未暂停）时挂 .playing，
    // 暂停/无歌收掉投影（CSS 侧过渡到透明，见 .np-cover-wrap::before）
    el.classList.toggle("playing", !!s && player.playing);

    // 评论角标：NP 展开时按当前曲同步（收起时不可见，不必为浏览中的每首歌打上游）
    if (open) syncCommentBadge(s);

    // 菜单开着时同步翻译选项（外部插件 toggleTrans 等别的改法也能跟上）
    if (menuOpen()) { syncAuxButtons(); syncSpectrumMenu(); }

    // 音质胶囊：直接显示最后实际应用的档位（lastStream；未在播放时回落到当前设置）——
    // 与播放条胶囊同口径，↓ = 该流是被回退降档的
    const ls = getLastStream();
    const fallback = player.playbackFallback;

    const qLabel = player.current && ls
      ? fallback?.local
        ? "本地"
        : fallback?.directUrl
        ? "微云"
        : (ls.degraded ? "↓" : "") + (qualityShortOf(ls.tier) || ls.label)
      : (qualityShortOf(effectiveQuality()) || "音质");

    if (qLabel !== lastQLabel) {
      lastQLabel = qLabel;
      qPill.textContent = qLabel;
    qPill.title = fallback
      ? `音质：${qLabel}（本地/微云同曲文件）；点看这条流的采样率/位深/编码/码率/声道`
      : `音质：${qLabel}${player.current && ls ? "（实际档位）" : "（当前设置）"}；点看这条流的采样率/位深/编码/码率/声道`;
    }

    if (qinfoOpen()) void syncQInfo();

    // —— Sparkle 整页接管（np-view.ts）：插件自绘整页，宿主默认布局整块让位。
    //    必须**在**逐字/歌词/背景之前早退：接管态下这些 DOM 一个都不该再被碰。
    //    倒逐字渲染是必须的 —— 否则 amll 的 rAF 循环会脱离 expanded 判定一直跑。
    //    也必须在「无歌收起」早退**之前**算：body.np-takeover 是全局标记，
    //    漏算一次就等于播放条再也回不来。
    const npTakenOver = syncNpView(el, npViewHost);
    syncSpectrumSurface(open, npTakenOver);

    if (npTakenOver) {
      disposeKara();
      lastKaraMode = false;
      lastLyricState = "";
      lastLyricRevision = -1;
      lastMid = "";
      lastIdx = -1;
      bgWant = bgHold = bgFade = bgFailed = "";
      bgA.classList.remove("show"); bgA.style.backgroundImage = "";
      bgB.classList.remove("show"); bgB.style.backgroundImage = "";
      npAmlPic = "";
      npAml?.pause();
      amllHost.classList.remove("show");

      return;
    }

    if (!open && !s) return;

    // 背景：网格渐变（AMLL）或封面模糊放大（Quaver Design），风格 = 用户偏好 / 主题声明。
    // 封面 img 按 src 守卫：notify 是 4Hz 广播，无条件重建 <img> 会反复触发重解码
    const pic = s ? coverUrl(s, 300) : "";
    syncNpAml(pic, open);

    showNpCover(s, open);

    // 换曲 / 歌词内容替换 / 状态迁移 / 接管模式切换（重导入同曲时状态仍是 ok，只靠版本号识别）
    const st: "idle" | "loading" | "ok" | "none" = player.lyrics.length ? "ok" : player.lyricState;
    const karaMode = karaModeNow();
    el.classList.toggle("kara", karaMode);

    if (s?.mid !== lastMid || st !== lastLyricState || player.lyricRevision !== lastLyricRevision
      || karaMode !== lastKaraMode
      || player.lyricAux !== lastAuxMode // 换翻译/音译档：行级的辅助行文本要重挑一遍
      || (karaMode && sparkleKaraokeProvider() !== karaProvider)) {
      lastKaraMode = karaMode;
      lastAuxMode = player.lyricAux;
      lastLyricRevision = player.lyricRevision;

      if (karaMode) { lastMid = s?.mid ?? ""; lastIdx = -1; buildKara(); }
      else { disposeKara(); buildLyricDom(s); }
    }

    lastLyricState = st;
    setTitle(s ? songTitle(s) : "未在播放");
    const albumName = s?.album?.name ?? "";
    setArtist(s ? [(s.singer ?? []).map((x) => x.name).join(" / "), albumName].filter(Boolean).join(" - ") : "");

    // 高亮当前歌词行 + 滚动居中（翻阅模式暂停自动跟随；3s 静默或点击行号恢复；逐字模式由渲染器接管）
    if (lineEls.length) {
      // 歌词时钟 = 播放钟 + 后端补偿 − 用户按曲延迟（与内置 AMLL 从 ctx 扣的口径一致）
      const t = player.time + player.lyricComp - getLyricDelayMs(player.current) / 1000;
      let idx = -1;

      for (let i = 0; i < player.lyrics.length; i++) {
        if (player.lyrics[i].t <= t) idx = i; else break;
      }

      if (idx !== lastIdx) {
        if (lastIdx >= 0 && lineEls[lastIdx]) lineEls[lastIdx].classList.remove("cur");

        if (idx >= 0 && lineEls[idx]) lineEls[idx].classList.add("cur");
        lastIdx = idx;

        if (!browsing && idx >= 0) followCurrent();
      } else if (hidePlayedChanged && !browsing && lastIdx >= 0) {
        followCurrent();
      }
    }
  });

  // —— 插件启用/停用的即时反映（不依赖「恰好在播放」）——
  // syncNpView 平时挂在 player.on 上（4Hz 位置广播），但**没在播放时 player 不推事件**：
  // 那样「装好 Flowscape → 打开正在播放页」会赶不上挂载（要等用户先播一首歌），
  // 「停用插件」也摘不掉它已渲染的 DOM。注册表变化是准实时事件，这里补一刀。
  // 收起状态下也要调：摘除得掉，且 active=false 保证不会误挂 np-takeover。
  onSparkleChange(() => {
    const takenOver = syncNpView(el, npViewHost);
    syncSpectrumSurface(player.expanded, takenOver);

    if (menuOpen()) closeMoreMenu(); // 插件模式表变了：下次打开按新表重建

    if (takenOver) {
      disposeKara();
      lastKaraMode = false;
      lastLyricState = "";
      lastLyricRevision = -1;
      lastMid = "";
      lastIdx = -1;
    }

    syncNpAml(player.current ? coverUrl(player.current, 300) : "", player.expanded);
  });

  syncSpectrumSurface(player.expanded, el.classList.contains("np-taken-over"));

  return el;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
