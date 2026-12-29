// Quaver — 歌曲行右键菜单（歌曲列表通用，搜索页同样生效）
//
// 菜单结构（自上而下）：
//   插队播放 / 加入歌单 ▸ 加入到新歌单·我创建的歌单 / 从歌单删除 / 跳转至 ▸ 歌手·专辑·同名搜索 /
//   更多操作 ▸ 复制歌曲链接·复制歌曲名称
//
// 设计约束：
//  - 面板是 body 下的常驻层（position:fixed），不受 .route 的 transform/overflow 影响；
//  - 子菜单悬停展开、可返回（指针越过间隙有 150ms 宽限）；打开下一个父项时深层菜单立刻收起；
//  - 关闭时机：点面板外 / Esc / 滚动 / 窗口尺寸变化 / 路由变化 —— 位置是算好的，留着就会错位；
//  - 「从歌单删除」只在**自己有写权限的歌单页**出现（别人歌单/我喜欢的删除由红心承担）。
import { player } from "../player";
import { copyText, songShareUrl, songSubtitle, songTitle, stripEm, upPic } from "../lib/api";
import { importLocalCover, importLocalLyric, isLocalSong, pickFile, revertLocalLyric, setLocalMeta, triggerScrape, type LocalSongFingerprint } from "../lib/local.ts";
import {
  chooseCloudCoverFile, chooseCloudLyricFile, importCloudCover, importCloudLyric,
  revertCloudLyric, setCloudMeta, triggerCloudScrape, type CloudSongFingerprint,
} from "../lib/cloud";
// 本地曲元信息对话框只在点那一项时才需要（LocalImportDialog）：右键菜单常驻首屏闭包，
// 这份代码留到 run 里现拉 —— 菜单开合不受影响，少一块常驻字节。
import {
  addSongToSonglist, createSonglist, deleteSonglist, isMySonglistsLoaded, loadMySonglists, mySonglists,
  removeSongFromSonglist, type MyPlaylist,
} from "../lib/playlists";
import { sparkleMenuItems } from "../sparkle/registry";
import { queueSourceLabel } from "../lib/queue-source";
import { toast } from "../lib/toast";

export interface SongMenuContext {
  song: any;
  /** 所在列表（「播放该列表」语义留白：本菜单不做整列表替换，只用它取序号） */
  list: any[];
  index: number;
  /** 当前所在歌单：removable=true 时才出现「从歌单删除」 */
  playlist?: { dirid: number; tid: number; title: string; removable: boolean };
  /** 从歌单删成之后的回调（视图侧把行移走 / 改计数） */
  onRemoved?: () => void;
}

export interface MenuItem {
  label: string;
  note?: string;
  thumb?: string;
  round?: boolean;
  danger?: boolean;
  disabled?: boolean;
  /** 惰性子菜单（每次展开重算；可异步，展开时先画「载入中…」） */
  sub?: () => MenuItem[] | Promise<MenuItem[]>;
  run?: () => void | Promise<void>;
}

const esc = (s: string | number | null | undefined) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] ?? c));

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, hi));

const VIEW_PAD = 8;      // 面板离视口边缘的最小余量
const SUB_GAP = 4;       // 子菜单与父面板的水平间隙
const SUB_GRACE_MS = 150; // 指针离开父项后给子菜单的宽限

// —— 菜单层 ——
let layer: HTMLElement | null = null;
let panels: HTMLElement[] = [];   // 打开中的面板（0 = 顶层）

/** 菜单的锚点（右键的那一行）：滚动时用它判断「谁在滚」会不会真把菜单甩脱位置 */
let anchorEl: HTMLElement | null = null;
let subGrace = 0;

/** 子菜单请求序号：异步内容回来时只认最后一次悬停（否则快速划过父项会让旧内容落地） */
let subSeq = 0;

/** 菜单项自增 id：面板记下自己是由哪个项挂出来的，同项重复悬停就不用重建 */
let itemSeq = 0;

const invalidateSubs = () => { subSeq++; };

function ensureLayer(): HTMLElement {
  if (!layer) {
    layer = document.createElement("div");
    layer.className = "ctx-layer";
    document.body.append(layer);
  }

  return layer;
}

function dropPanels(from: number) {
  for (const p of panels.slice(from)) p.remove();
  panels = panels.slice(0, from);
}

function place(panel: HTMLElement, x: number, y: number, parentItem?: HTMLElement) {
  const r = panel.getBoundingClientRect();
  let left = x;
  let top = y;

  if (parentItem) {
    const pr = parentItem.getBoundingClientRect();
    // 优先贴父项右侧；右侧放不下就翻到左侧
    left = pr.right + SUB_GAP;

    if (left + r.width > window.innerWidth - VIEW_PAD) left = pr.left - r.width - SUB_GAP;
    top = pr.top - 6;
  } else if (left + r.width > window.innerWidth - VIEW_PAD) {
    left = x - r.width;
  }

  left = clamp(left, VIEW_PAD, Math.max(VIEW_PAD, window.innerWidth - r.width - VIEW_PAD));
  top = clamp(top, VIEW_PAD, Math.max(VIEW_PAD, window.innerHeight - r.height - VIEW_PAD));
  panel.style.left = `${Math.round(left)}px`;
  panel.style.top = `${Math.round(top)}px`;
}

function renderItems(panel: HTMLElement, items: MenuItem[], depth: number) {
  panel.innerHTML = "";

  for (const it of items) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.itemId = String(++itemSeq);
    btn.className = "ct-item"
      + (it.danger ? " danger" : "")
      + (it.sub ? " has-sub" : "")
      + (it.disabled ? " disabled" : "");
    btn.disabled = !!it.disabled;
    btn.setAttribute("role", "menuitem");
    btn.innerHTML =
      `<span class="ct-ic">${it.thumb ? `<img class="${it.round ? "round" : ""}" src="${esc(it.thumb)}" alt="" loading="lazy"/>` : ""}</span>`
      + `<span class="ct-label">${esc(it.label)}</span>`
      + (it.note ? `<span class="ct-note">${esc(it.note)}</span>` : "")
      + (it.sub ? `<span class="ct-caret" aria-hidden="true">›</span>` : "");

    /** 展开本项的子菜单（异步内容先画「载入中…」占位） */
    const openSub = () => {
      if (!it.sub) return;

      if (panels[depth] !== panel) return; // 本面板已被替换/关闭
      // **同层换项**：先把比本项更深的面板收掉再挂自己的。
      // （早期版本在这里写 `panels.length !== depth + 1 → return`，本意是丢掉过期异步结果，
      //   副作用却是「第一个子菜单一开，同层其它项永远打不开」—— 收起深层是必须的，不是拒绝。）
      const cur = panels[depth + 1];

      if (cur && cur.dataset.owner === btn.dataset.itemId) return; // 已经是本项的子菜单：不重建（免得闪烁）
      dropPanels(depth + 1);
      const seq = ++subSeq;

      const show = (list: MenuItem[]) => {
        // 期间指针已换到别的项（seq 变）/ 本面板已被收起 → 丢弃这批内容
        if (seq !== subSeq || panels[depth] !== panel) return;
        openPanel(list, depth + 1, { x: 0, y: 0 }, btn);
      };

      let r: MenuItem[] | Promise<MenuItem[]>;

      try { r = it.sub(); } catch { return; }

      if (Array.isArray(r)) { show(r); return; }

      show([{ label: "载入中…", disabled: true }]);
      r.then(show, () => show([{ label: "载入失败", disabled: true }]));
    };

    if (it.sub) {
      btn.addEventListener("pointerenter", () => {
        window.clearTimeout(subGrace);
        openSub();
      });
      btn.addEventListener("pointerleave", () => {
        window.clearTimeout(subGrace);
        // 这里**不能** invalidateSubs()：本项的子菜单可能正显示「载入中…」，
        // 指针移进子菜单等着，作废掉在飞的请求它就永远停在占位态了。
        subGrace = window.setTimeout(() => dropPanels(depth + 1), SUB_GRACE_MS);
      });
    } else {
      btn.addEventListener("pointerenter", () => {
        window.clearTimeout(subGrace);
        invalidateSubs();        // 移回普通项：在飞的异步子菜单作废
        dropPanels(depth + 1);   // 深层子菜单立刻收起
      });
    }

    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();

      if (btn.disabled) return;

      if (it.sub) { openSub(); return; }

      const run = it.run;
      closeMenu();
      void Promise.resolve()
        .then(() => run?.())
        .catch((err: any) => toast(String(err?.message ?? err), "err"));
    });
    panel.append(btn);
  }

  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "ct-empty";
    empty.textContent = "（空）";
    panel.append(empty);
  }
}

function openPanel(items: MenuItem[], depth: number, at: { x: number; y: number }, anchor?: HTMLElement): HTMLElement {
  dropPanels(depth);
  const panel = document.createElement("div");
  panel.className = "ctx-menu";
  panel.setAttribute("role", "menu");
  panel.dataset.depth = String(depth);
  // 记住「本面板由哪个菜单项挂出来」：同项重复悬停 / 从子菜单绕回父项时不重建
  panel.dataset.owner = anchor?.dataset.itemId ?? "root";
  // 指针从父项移进本面板 → 撤销父项那边的收起定时器
  panel.addEventListener("pointerenter", () => window.clearTimeout(subGrace));
  ensureLayer().append(panel);
  panels.push(panel);
  renderItems(panel, items, depth);
  place(panel, at.x, at.y, anchor);

  return panel;
}

// —— 关闭：位置是算好的，这几类变化一来就必须收 ——
function onDocDown(e: PointerEvent) {
  const target = e.target instanceof Node ? e.target : null;

  if (layer && target && !layer.contains(target)) closeMenu();
}

function onKey(e: KeyboardEvent) {
  if (e.key === "Escape") { e.stopPropagation(); closeMenu(); }
}

/**
 * 滚动收起 —— **只认「会把菜单甩脱位置」的那一种**。
 *
 * 曾经写成「凡是滚动就收」，结果就是本文件头记的那个 bug：菜单**刚开就闪没**。
 * 真因是 .np（正在播放）**不是 display:none**，它是 opacity:0 + translateY(100%) 常驻布局，
 * 于是歌词每换一行就 `lyrics.scrollTo({behavior:"smooth"})` —— smooth 滚动会连发几百毫秒的
 * scroll 事件，被这里的捕获监听当成「页面滚动」。队列面板切歌时 revealCurrent() 改
 * .qp-list.scrollTop、关于页的日志框自动滚到底，都是同源误伤。
 *
 * 菜单是 fixed 定位、坐标来自打开时的指针 —— 只有这两类滚动会让它跟锚点脱节：
 *   ① 文档/窗口自己滚（scroll 事件的 target 是 document / html / body）；
 *   ② 锚点所在的**可滚祖先**滚（本项目里就是 .route）。
 * 别的容器自己滚，锚点没动，菜单也没错位，没道理收。
 */
function onScroll(e: Event) {
  if (!layer) return;
  const t = e.target instanceof Node ? e.target : null;

  if (!t || t === document || t === document.documentElement || t === document.body) { closeMenu(); return; }

  if (anchorEl && t instanceof Element && (t === anchorEl || t.contains(anchorEl))) closeMenu();
}

function onShift() { closeMenu(); }

function bindGlobal(on: boolean) {
  if (on) {
    document.addEventListener("pointerdown", onDocDown, true);
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onShift);
    window.addEventListener("blur", onShift);
    window.addEventListener("hashchange", onShift);
  } else {
    document.removeEventListener("pointerdown", onDocDown, true);
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("resize", onShift);
    window.removeEventListener("blur", onShift);
    window.removeEventListener("hashchange", onShift);
  }
}

export function closeMenu() {
  window.clearTimeout(subGrace);
  invalidateSubs();
  dropPanels(0);
  layer?.remove();
  layer = null;
  anchorEl = null;
  bindGlobal(false);
}

export function isSongMenuOpen() { return !!layer; }

// —— 菜单内容 ——

/** 插队播放（右键菜单项用）：
 *  把歌排到当前曲之后等着播 —— 不切歌、不打断；唯一可见反馈就是队列里多了一条，
 *  所以补一条 toast，否则「什么都没发生」。队列空着时会直接起播，那时文案也跟着变。 */
export function enqueueNextWithToast(song: any) {
  if (!song?.mid) return;

  if (player.radioActive) { toast("无限电台播放中，不能插队播放其他歌曲", "err"); return; }

  const playing = !!player.current;
  const label = songTitle(song) || "这首歌";

  if (player.enqueueNext(song)) toast(playing ? `已插队：${label}（下一首播放）` : `开始播放：${label}`);
}

/** 立即插队播放（搜索页双击用）：马上切过去播这一首 —— 只带这一首进队列，
 *  其余搜索结果不入列；队列原有内容不动。无限电台期间由 player 退出电台后直接切歌，
 *  不把「立即播放」误当成需要等待的排队插队。回执与 enqueueNextWithToast 同一套 toast。 */
export function playNowWithToast(song: any) {
  if (!song?.mid) return;
  const label = songTitle(song) || "这首歌";

  if (player.playNextNow(song)) toast(`正在播放：${label}`);
}

/** 歌手页 hash（行内菜单与封面右键共用同一串参数格式）。 */
const singerHash = (a: any) =>
  `#/singer?mid=${encodeURIComponent(a.mid)}&name=${encodeURIComponent(stripEm(a.name) || "歌手")}`;

/** 专辑页 hash：封面取 pmid 去 `_` 后缀那份，跳转参数沿用 albumItems 的历史口径。 */
const albumHash = (alb: any) => {
  const base = String(alb?.pmid || alb?.mid || "").split("_")[0];

  return `#/album?mid=${encodeURIComponent(alb?.mid ?? base)}&name=${encodeURIComponent(stripEm(alb?.name) || "专辑")}`;
};

function artistItems(song: any): MenuItem[] {
  const singers: any[] = song?.singer ?? [];

  if (!singers.length) return [{ label: "没有歌手信息", disabled: true }];

  return singers.map((a) => ({
    label: stripEm(a?.name) || "未知歌手",
    thumb: a?.mid || a?.pmid ? `https://y.gtimg.cn/music/photo_new/T001R300x300M000${a.pmid || a.mid}.jpg` : "",
    round: true,
    disabled: !a?.mid,
    run: () => {
      if (!a?.mid) return;
      location.hash = singerHash(a);
    },
  }));
}

function albumItems(song: any): MenuItem[] {
  const alb = song?.album;

  if (!alb?.mid && !alb?.pmid) return [{ label: "没有专辑信息", disabled: true }];
  const base = String(alb.pmid || alb.mid).split("_")[0];

  return [{
    label: stripEm(alb.name) || "专辑",
    thumb: `https://y.gtimg.cn/music/photo_new/T002R300x300M000${base}.jpg`,
    run: () => {
      location.hash = albumHash(alb);
    },
  }];
}

function playlistItems(ctx: SongMenuContext): Promise<MenuItem[]> | MenuItem[] {
  const build = (list: MyPlaylist[]): MenuItem[] => {
    const items: MenuItem[] = [{
      label: "加入到新歌单",
      note: "新建并加入",
      run: async () => {
        // 浮窗模块按需加载：菜单常驻首屏闭包，别为一项把对话框与它的样式一起拖进来
        const { showCreatePlaylistDialog } = await import("./CreatePlaylistDialog");
        const name = await showCreatePlaylistDialog();

        if (!name) return; // 取消建单 = 放弃这次加入

        // 缺 song_id 时根本写不进歌单，别先去服务端白建一张空歌单
        if (!ctx.song?.id) {
          toast("这首歌缺少 song_id，无法加入歌单", "err");

          return;
        }

        const created = await createSonglist(name);

        // 用回源后的列表条目（上游可能改名/补 picurl）；没命中再退回创建响应
        const target = mySonglists().find((p) => p.dirid === created.dirid)
          ?? { id: created.id, dirid: created.dirid, title: created.name };

        try {
          await addSongToSonglist(target, ctx.song);
        } catch (e) {
          const raw = e instanceof Error ? e.message : String(e);
          // 新建与加入不是服务端原子事务：加入失败要把刚建的空歌单删掉，
          // 否则账号里会白白留下一张空歌单。新歌单刚由当前账号创建，
          // 80092 的「歌单不属于当前账号」分支不成立，只报歌曲侧被拒。
          const reason = raw.includes("80092") ? "歌曲状态不允许写入（80092）" : raw;
          const title = created.name || target.title;

          try {
            await deleteSonglist({ dirid: created.dirid, title });
            toast(`加入新歌单失败：${reason}（已撤销新建的空歌单）`, "err");
          } catch (delErr) {
            const delReason = delErr instanceof Error ? delErr.message : String(delErr);
            toast(`加入新歌单失败：${reason}；新建的空歌单「${title}」未能自动删除：${delReason}`, "err");
          }

          return;
        }

        toast(`已加入新歌单「${target.title}」`);
      },
    }];

    if (!list.length) {
      items.push({ label: "还没有自建歌单", disabled: true });

      return items;
    }

    items.push(...list.map((p) => ({
      label: p.title,
      note: p.songnum ? `${p.songnum} 首` : "",
      thumb: upPic(p.picurl),
      run: async () => {
        await addSongToSonglist(p, ctx.song);
        toast(`已加入「${p.title}」`);
      },
    })));

    return items;
  };

  if (isMySonglistsLoaded()) return build(mySonglists());

  return loadMySonglists().then(build, () => [{ label: "歌单加载失败（需要登录）", disabled: true }]);
}

function buildItems(ctx: SongMenuContext): MenuItem[] {
  const song = ctx.song;
  const name = songTitle(song) || "这首歌";
  const sub = songSubtitle(song);
  const local: LocalSongFingerprint | null = isLocalSong(song) ? song.local : null;
  const direct = !!song?.directUrl;
  const cloud: CloudSongFingerprint | null = song?.cloud ?? null;

  const items: MenuItem[] = [
    {
      label: "插队播放",
      note: player.radioActive ? "无限电台播放中" : "排到下一首",
      disabled: player.radioActive,
      run: () => enqueueNextWithToast(song),
    },
  ];

  // 加入歌单是 QQ 在线歌单概念：本地/微云直链曲目没有这条通路
  if (!local && !direct) items.push({ label: "加入歌单", sub: () => playlistItems(ctx) });

  // 歌曲评论：在线 QQ 曲目才有 globalComment 域的对象；本地/微云无数字 song_id，不展示。
  // 弹窗按需动态 import（评论 UI + 样式不进菜单块 / 首屏闭包）。
  if (!local && !direct) {
    items.push({
      label: "歌曲评论",
      note: "热评 / 点赞 / 回复",
      run: async () => {
        const { showCommentsDialog } = await import("./CommentsDialog");
        await showCommentsDialog(song, location.hash);
      },
    });
  }

  if (ctx.playlist?.removable) {
    items.push({
      label: "从歌单删除",
      danger: true,
      run: async () => {
        await removeSongFromSonglist(ctx.playlist!, song);
        ctx.onRemoved?.();
        toast(`已从「${ctx.playlist!.title}」移除`);
      },
    });
  }

  items.push(
    ...(direct
      ? []
      : [{
        label: "跳转至",
        sub: () => [
          { label: "歌手", sub: () => artistItems(song) },
          { label: "专辑", sub: () => albumItems(song) },
          {
            label: "同名搜索",
            note: name,
            run: () => { location.hash = `#/search?keyword=${encodeURIComponent(stripEm(song.name) || name)}`; },
          },
        ],
      } satisfies MenuItem]),
    {
      label: "更多操作",
      sub: () => {
        // 这一支只组装菜单项；条件分支里的 null 由末尾 filter 收掉。
        // SAFETY: 数组元素要么是 MenuItem，要么是条件分支的 null；末尾 filter 已剔除 null。
        const more: (MenuItem | null)[] = [
        local
          ? {
              label: "复制文件路径",
              note: local.path,
              run: async () => {
                const ok = await copyText(local.path);
                toast(ok ? "已复制文件路径" : "复制失败（剪贴板不可用）", ok ? "ok" : "err");
              },
            }
          : direct
          ? {
              label: "复制微云文件 ID",
              note: song.mid,
              run: async () => {
                const ok = await copyText(String(song.mid).replace(/^weiyun:/, ""));
                toast(ok ? "已复制微云文件 ID" : "复制失败（剪贴板不可用）", ok ? "ok" : "err");
              },
            }
          : {
              label: "复制歌曲链接",
              run: async () => {
                const ok = await copyText(songShareUrl(song.mid));
                toast(ok ? "已复制歌曲链接" : "复制失败（剪贴板不可用）", ok ? "ok" : "err");
              },
            },
        {
          label: "复制歌曲名称",
          run: async () => {
            const ok = await copyText(sub ? `${name} ${sub}` : name);
            toast(ok ? `已复制：${name}` : "复制失败（剪贴板不可用）", ok ? "ok" : "err");
          },
        },
        ...(local
          ? ([
              {
                label: "导入歌词 ▸",
                sub: () => [
                  {
                    label: "QRC / TTML / LRC 文件…",
                    note: "手动导入，压过在线匹配",
                    run: async () => {
                      const f = await pickFile(".lrc,.qrc,.ttml,.xml,.txt");

                      if (!f) return;

                      try {
                        const r = await importLocalLyric(local.id, f);
                        toast(r.format === "lrc" ? `歌词已导入（${r.chars} 字）` : `已导入 ${r.format.toUpperCase()} 歌词（${r.chars} 字）`);

                        if (isLocalSong(player.current) && player.current.local.id === local.id) void player.fetchLyric(player.current);
                      } catch (e: any) { toast(String(e?.message ?? e), "err"); }
                    },
                  },
                  ...(local.lyricImport
                    ? [{
                        label: "撤销导入（回到自动来源）",
                        run: async () => {
                          try {
                            await revertLocalLyric(local.id);
                            toast("已撤销导入的歌词");

                            if (isLocalSong(player.current) && player.current.local.id === local.id) void player.fetchLyric(player.current);
                          } catch (e: any) { toast(String(e?.message ?? e), "err"); }
                        },
                      }]
                    : []),
                ],
              },
              {
                label: "导入封面…",
                run: async () => {
                  const f = await pickFile(".jpg,.jpeg,.png,.gif,.webp");

                  if (!f) return;

                  try {
                    await importLocalCover(local.id, f);
                    toast("封面已更新");
                  } catch (e: any) { toast(String(e?.message ?? e), "err"); }
                },
              },
              {
                label: "重新设置刮削信息…",
                note: "曲名 / 歌手 / 专辑",
                run: async () => {
                  const { showLocalMetaDialog } = await import("./LocalImportDialog");

                  const cur = await showLocalMetaDialog({
                    title: songTitle(song),
                    artist: (song.singer ?? []).map((x: any) => x?.name).filter(Boolean).join(" / "),
                    album: song.album?.name ?? "",
                  });

                  if (!cur) return;

                  try {
                    await setLocalMeta(local.id, cur);
                    player.patchCurrentMeta(local.id, cur);
                    const r = await triggerScrape({ ids: [local.id], force: true });
                    toast(r.busy ? "已保存；等当前刮削收尾后重刮" : "已保存，正在用新名字重新刮削");
                  } catch (e: any) { toast(String(e?.message ?? e), "err"); }
                },
              },
              window.quaverLocal && local.kind === "folder"
                ? {
                    label: "在文件夹中显示",
                    run: async () => {
                      const r = await window.quaverLocal!.reveal(local.id);

                      if (!r.ok) toast(r.error ?? "无法定位文件", "err");
                    },
                  }
                : null,
              {
                label: "重新刮削此曲",
                note: "在线匹配歌曲信息 / 歌词 / 封面",
                run: async () => {
                  await triggerScrape({ ids: [local.id] });
                  toast("已排入刮削队列");
                },
              },
            ].filter((item) => item !== null) as MenuItem[])
          : cloud
          ? ([
              {
                label: "导入歌词 ▸",
                sub: () => [
                  {
                    label: "QRC / TTML / LRC 文件…",
                    note: "手动导入，压过自动匹配",
                    run: async () => {
                      const f = await chooseCloudLyricFile();

                      if (!f) return;

                      try {
                        const r = await importCloudLyric(cloud.key, f);
                        toast(r.format === "lrc" ? `歌词已导入（${r.chars} 字）` : `已导入 ${r.format.toUpperCase()} 歌词（${r.chars} 字）`);
                        player.patchCloudSong(cloud.key, { lyricImport: true, importFormat: r.format });
                      } catch (e: any) { toast(String(e?.message ?? e), "err"); }
                    },
                  },
                  ...(cloud.lyricImport
                    ? [{
                        label: "撤销导入（回到自动来源）",
                        run: async () => {
                          try {
                            await revertCloudLyric(cloud.key);
                            toast("已撤销导入的歌词");
                            player.patchCloudSong(cloud.key, { lyricImport: false, importFormat: "" });
                          } catch (e: any) { toast(String(e?.message ?? e), "err"); }
                        },
                      }]
                    : []),
                ],
              },
              {
                label: "导入封面…",
                run: async () => {
                  const f = await chooseCloudCoverFile();

                  if (!f) return;

                  try {
                    await importCloudCover(cloud.key, f);
                    player.patchCloudSong(cloud.key, { hasCover: true });
                    toast("封面已更新");
                  } catch (e: any) { toast(String(e?.message ?? e), "err"); }
                },
              },
              {
                label: "重新设置刮削信息…",
                note: "曲名 / 歌手 / 专辑",
                run: async () => {
                  const { showLocalMetaDialog } = await import("./LocalImportDialog");

                  const cur = await showLocalMetaDialog({
                    title: songTitle(song),
                    artist: (song.singer ?? []).map((x: any) => x?.name).filter(Boolean).join(" / "),
                    album: song.album?.name ?? "",
                  });

                  if (!cur) return;

                  try {
                    await setCloudMeta(cloud.key, cur);
                    player.patchCloudSong(cloud.key, cur);
                    const r = await triggerCloudScrape({ keys: [cloud.key], force: true });
                    toast(r.busy ? "已保存；等当前刮削收尾后重刮" : "已保存，正在用新名字重新刮削");
                  } catch (e: any) { toast(String(e?.message ?? e), "err"); }
                },
              },
              {
                label: "重新刮削此曲",
                note: "在线匹配歌曲信息 / 歌词 / 封面",
                run: async () => {
                  await triggerCloudScrape({ keys: [cloud.key] });
                  toast("已排入刮削队列");
                },
              },
            ].filter((item) => item !== null) as MenuItem[])
          : []),
        ];

        return more.filter((item): item is MenuItem => item !== null);
      },
    },
  );
  // Sparkle 插件追加项（SparkleMenuItem 与 MenuItem 同型；异常已在 registry 侧吞掉）
  items.push(...sparkleMenuItems({ song, list: ctx.list, index: ctx.index }));

  return items;
}

/** 播放条封面右键菜单：当前曲的快捷跳转 / 加入歌单 / 歌曲评论 / 复制 / 同名搜索。
 *
 *  面板复用 openMenuAt（与歌曲行右键同一套自绘层：body 常驻、视口钳制、关闭时机齐全），
 *  以「以当前曲为中心」的动作为主，外加与歌曲行一致的「加入歌单」（复用 playlistItems，
 *  本地曲 / 微云直链不显示）；不含队列插队与歌单删除。
 *  「跳转至歌单」的来源是 player.currentSource（逐首记录：队列来源 + 插队曲自己的插入页；
 *  真实的歌单 / 虚拟歌单 / 搜索 / 本地 / 网盘都在入队时记下）；
 *  正在播放页展开时先收起它再跳 —— 它是铺满全窗的常驻层，只在底下换路由仍会盖在最上面。 */
export function openPlayerCoverMenu(x: number, y: number, song: any, anchor?: HTMLElement) {
  if (!song?.mid) return;

  const name = songTitle(song) || "这首歌";
  const sub = songSubtitle(song);
  const singers: any[] = song.singer ?? [];
  const alb = song.album;
  const local = isLocalSong(song) ? song.local : null;
  const direct = !!song.directUrl;
  const source = player.currentSource;

  /** 跳转类动作：收起正在播放页（其余路径由 NowPlaying 的 expanded 迁移统一退全屏并清画廊），再换路由。 */
  const jump = (hash: string) => {
    if (player.expanded) { player.expanded = false; player.notifyPublic(); }

    location.hash = hash;
  };

  const items: MenuItem[] = [];

  // 歌手：单人直接跳，多人展开子菜单（与正在播放页 ⋮ 的「跳转歌手」同一入口）
  if (singers.length === 1) {
    const a = singers[0];

    items.push({
      label: "跳转歌手",
      note: stripEm(a?.name) || "",
      disabled: !a?.mid,
      run: () => { if (a?.mid) jump(singerHash(a)); },
    });
  } else if (singers.length > 1) {
    items.push({ label: "跳转歌手", note: `${singers.length} 位`, sub: () => artistItems(song) });
  } else {
    items.push({ label: "跳转歌手", note: "无歌手信息", disabled: true });
  }

  items.push({
    label: "跳转专辑",
    note: stripEm(alb?.name) || "",
    disabled: !alb?.mid && !alb?.pmid,
    run: () => { if (alb?.mid || alb?.pmid) jump(albumHash(alb)); },
  });

  items.push({
    label: "跳转至歌单",
    note: source ? queueSourceLabel(source) : "来源未知",
    disabled: !source,
    run: () => { if (source) jump(source); },
  });

  // 加入歌单是 QQ 在线歌单概念：本地/微云直链曲目没有这条通路（与歌曲行右键同一条件）
  if (!local && !direct) {
    items.push({ label: "加入歌单", sub: () => playlistItems({ song, list: [], index: -1 }) });
  }

  // 歌曲评论：走带控制 / 正在播放页封面右键同源。播放来源取当前曲的队列来源。
  if (!local && !direct) {
    items.push({
      label: "歌曲评论",
      note: "热评 / 点赞 / 回复",
      run: async () => {
        const { showCommentsDialog } = await import("./CommentsDialog");
        await showCommentsDialog(song, source);
      },
    });
  }

  items.push({
    label: "复制",
    sub: () => {
      const copy: MenuItem[] = [{
        label: "复制歌名",
        note: sub ? `${name} ${sub}` : name,
        run: async () => {
          const ok = await copyText(sub ? `${name} ${sub}` : name);
          toast(ok ? `已复制：${name}` : "复制失败（剪贴板不可用）", ok ? "ok" : "err");
        },
      }];

      // 本地/微云曲没有 QQ 分享页：给能找到的稳定标识，别造一条死链
      if (local) {
        copy.push({
          label: "复制文件路径",
          note: local.path,
          run: async () => {
            const ok = await copyText(local.path);
            toast(ok ? "已复制文件路径" : "复制失败（剪贴板不可用）", ok ? "ok" : "err");
          },
        });
      } else if (direct) {
        copy.push({
          label: "复制微云文件 ID",
          note: song.mid,
          run: async () => {
            const ok = await copyText(String(song.mid).replace(/^weiyun:/, ""));
            toast(ok ? "已复制微云文件 ID" : "复制失败（剪贴板不可用）", ok ? "ok" : "err");
          },
        });
      } else {
        copy.push({
          label: "复制歌曲链接",
          run: async () => {
            const ok = await copyText(songShareUrl(song.mid));
            toast(ok ? "已复制歌曲链接" : "复制失败（剪贴板不可用）", ok ? "ok" : "err");
          },
        });
      }

      return copy;
    },
  });

  items.push({
    label: "同名搜索",
    note: name,
    run: () => { jump(`#/search?keyword=${encodeURIComponent(stripEm(song.name) || name)}`); },
  });

  void loadMySonglists().catch(() => {}); // 预热：悬停到「加入歌单」时列表多半已就绪（对齐 openSongMenu）
  openMenuAt(x, y, items, anchor);
}

/** 在 (x, y) 打开菜单（坐标一般是鼠标位置）。anchor = 右键的那一行，滚动判据要用它 */
export function openSongMenu(x: number, y: number, ctx: SongMenuContext, anchor?: HTMLElement) {
  closeMenu(); // 只留一层：换目标/重复右键都以最后一次为准
  anchorEl = anchor ?? null;
  void loadMySonglists().catch(() => {}); // 预热：悬停到「加入歌单」时列表多半已就绪
  bindGlobal(true);
  openPanel(buildItems(ctx), 0, { x, y });
}

/** 给一行挂右键菜单（行元素只需在触发时能提供上下文） */
export function bindSongMenu(row: HTMLElement, get: () => SongMenuContext) {
  row.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    e.stopPropagation();
    openSongMenu(e.clientX, e.clientY, get(), row);
  });
}

/** 通用右键菜单入口（侧栏歌单菜单等复用本套面板机制）：items 完全由调用方给定。
 *  与歌曲菜单互斥（同屏只留一层）；anchor = 右键的目标元素，滚动收起判据要用它。 */
export function openMenuAt(x: number, y: number, items: MenuItem[], anchor?: HTMLElement) {
  closeMenu(); // 只留一层：换目标/重复右键都以最后一次为准
  anchorEl = anchor ?? null;
  bindGlobal(true);
  openPanel(items, 0, { x, y });
}
