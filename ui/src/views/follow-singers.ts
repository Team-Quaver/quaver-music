// Quaver — 路由视图：follow-singers（关注歌手列表，由 src/views/index.ts 按需动态 import）
import "./follow-overlay.css";
import { mountFollowOverlay } from "../components/FollowOverlay.ts";
import { api, escHtml } from "../lib/api.ts";
import {
  followedSingers, isFollowedSingersLoaded, isFollowedSingersTruncated,
  loadFollowedSingers, onFollowedSingersChange,
} from "../lib/follows.ts";
import type { FollowedSinger } from "../lib/follows.ts";
import type { UserMeResp } from "./_shared.ts";
import { errText, h, mountListFabs, routeScroller, trackStuck } from "./_shared.ts";

// 头像降档与 http→https 升级跟搜索页歌手卡同口径；动态 import 不占首屏 preload 表
const thumbs = import("../lib/thumbs.ts");

export default async function followSingersView(root: HTMLElement, q: URLSearchParams) {
  // 标题先并行取 /user/me 再落笔：避免先闪「我关注的歌手」再跳成真实昵称；拿不到才退 query/「我」
  const [{ thumbPic }, me] = await Promise.all([thumbs, api<UserMeResp>("/user/me").catch(() => null)]);
  const userName = me?.base_info?.name?.trim() || q.get("name")?.trim() || "我";
  const head = h("div", "sticky-head home-pagehead", `<h1 class="page-title">${escHtml(`${userName}关注的歌手`)}</h1>`);

  root.append(head);
  const offHead = trackStuck(head, routeScroller(root));

  const grid = h("div", "grid playlist-grid");
  const actionErr = h("div", "follow-page-error");

  actionErr.hidden = true;
  root.append(actionErr, grid);
  // 与歌单集合页一致：没有歌曲行，只留「返回最顶」
  const fabs = mountListFabs(root, () => []);

  let disposed = false;
  let loadError = "";
  let actionErrTimer = 0;

  // 卡片上的关注写失败（如取消失败回滚后卡片已重建）在列表上方给可见说明，定时自动收起
  const showActionError = (message: string) => {
    if (disposed) return;
    actionErr.textContent = message;
    actionErr.hidden = false;
    window.clearTimeout(actionErrTimer);
    actionErrTimer = window.setTimeout(() => {
      actionErrTimer = 0;
      actionErr.hidden = true;
    }, 4000);
  };

  interface CardEntry {
    el: HTMLElement;
    dispose: () => void;
  }

  // 卡片自建为 div.card（与 navCard 同套跳转口径），避免 <a> 内嵌 <button> 的交互嵌套问题；不改 _shared 的 navCard
  const cardOf = (s: FollowedSinger): CardEntry => {
    const el = document.createElement("div");
    const pic = s.pic ? thumbPic(s.pic, 300) : "";
    const href = `#/singer?mid=${encodeURIComponent(s.mid)}&name=${encodeURIComponent(s.name)}`;

    el.className = "card";
    el.dataset.mid = s.mid;
    el.tabIndex = 0;
    el.setAttribute("role", "button");
    el.innerHTML = `<div class="art round">${pic ? `<img src="${escHtml(pic)}" alt="" loading="lazy"/>` : ""}</div><div class="name">${escHtml(s.name)}</div><div class="sub">歌手</div>`;

    el.addEventListener("click", (e) => {
      if (e.target instanceof Element && e.target.closest(".follow-overlay")) return;
      location.hash = href;
    });
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && e.target === el) {
        e.preventDefault();
        location.hash = href;
      }
    });

    const artEl = el.querySelector<HTMLElement>(".art.round");
    const cardCleanups: (() => void)[] = [];

    if (artEl) mountFollowOverlay(artEl, s, cardCleanups, showActionError);

    return { el, dispose: () => { for (const f of cardCleanups) f(); } };
  };

  const cards = new Map<string, CardEntry>();

  const statusBox = (text: string, retry?: () => void) => {
    // 状态文案横跨整行网格：免得挤在 148px 的单列格子里
    const box = h("div", "muted", `<p style="margin:0">${escHtml(text)}</p>`);

    box.style.gridColumn = "1 / -1";

    if (retry) {
      const btn = document.createElement("button");

      btn.type = "button";
      btn.className = "ghost-btn";
      btn.textContent = "重试";
      btn.style.marginTop = "10px";
      btn.onclick = retry;
      box.append(btn);
    }

    return box;
  };

  let noteEl: HTMLElement | null = null;

  // 按 mid 复用未变动的卡片节点：别家广播不会冲掉本卡片的 hover/焦点/确认状态，也不会重复注册监听
  const paint = () => {
    const list = followedSingers();
    const alive = new Set<string>();

    for (const s of list) alive.add(s.mid);

    for (const [mid, entry] of cards) {
      if (alive.has(mid)) continue;
      entry.dispose();
      entry.el.remove();
      cards.delete(mid);
    }

    noteEl?.remove();
    noteEl = null;

    // 没有卡片时才铺状态层（加载中 / 失败 / 空态）；有列表时即使刷新途中也保留现有卡片
    if (!list.length) {
      if (loadError && !isFollowedSingersLoaded()) {
        noteEl = statusBox(`关注的歌手加载失败：${loadError}`, () => { void refresh(true); });
      } else if (!isFollowedSingersLoaded()) {
        noteEl = statusBox("正在加载关注的歌手…");
      } else {
        noteEl = statusBox("还没有关注的歌手，在歌手页点击「关注」后会出现在这里");
      }

      grid.append(noteEl);

      return;
    }

    if (isFollowedSingersTruncated()) {
      noteEl = h("div", "muted", `已显示前 ${list.length} 位关注的歌手（已达单次加载上限）`);
      noteEl.style.gridColumn = "1 / -1";
      noteEl.style.fontSize = "12px";
      grid.append(noteEl);
    }

    for (const s of list) {
      let entry = cards.get(s.mid);

      if (!entry) {
        entry = cardOf(s);
        cards.set(s.mid, entry);
      }

      // append 已挂载节点只是移动位置：保留原 DOM 与浮层内部状态
      grid.append(entry.el);
    }
  };

  const refresh = async (force = false): Promise<void> => {
    loadError = "";

    if (!disposed) paint();

    try {
      await loadFollowedSingers(force);
      loadError = "";
    } catch (e) {
      loadError = errText(e) || "网络暂时不可用";
    } finally {
      if (!disposed) paint();
    }
  };

  // 订阅期间任何来源的变更（本页/歌手页关注切换、回滚、回源校准）都重画
  const offFollows = onFollowedSingersChange(() => {
    if (disposed) return;
    loadError = "";
    paint();
  });

  paint();
  await refresh(false);

  return () => {
    disposed = true;
    window.clearTimeout(actionErrTimer);
    offFollows();
    offHead();
    fabs.off();

    for (const entry of cards.values()) entry.dispose();
    cards.clear();
  };
}
