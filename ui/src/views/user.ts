// Quaver — 个人信息浮窗（由 src/shell.ts 在登录后点击侧栏头像时按需动态 import）
//
// 原「我的」独立页面（/user）改为挂在头像旁的浮窗：头像、昵称、徽章、UID 与会员卡
// 沿用同一份数据口径（/user/me + /user/vip，见 lib/vip.ts），退出登录按钮固定在浮窗右上角。
// 登录页（views/login.ts）与未登录态侧栏不受影响。
import "./user.css";
import { api, escHtml, identityBadges, resetQualityForAccount } from "../lib/api";
import { vipCardHtml, watchVip } from "../lib/vip.ts";
import { resetFavSonglists } from "../lib/favs";
import {
  followedSingers, isFollowedSingersLoaded, isFollowedSingersTruncated,
  loadFollowedSingers, onFollowedSingersChange, resetFollowedSingers,
} from "../lib/follows.ts";
import { clearHistory } from "../lib/history.ts";
import { stopAccountSync } from "../lib/account-sync";
import { resetSidebarUser } from "../shell";
import { player } from "../player";
import type { UserMeResp } from "./_shared";
import { exitMe, settleIn } from "./_shared";

const VIEW_PAD = 8;
const ANCHOR_GAP = 12;

let panel: HTMLElement | null = null;
let anchorEl: HTMLElement | null = null;
let stopVip: (() => void) | null = null;
let cleanupListeners: (() => void) | null = null;
let leaving = false;
let openGen = 0;

/** 把浮窗摆在头像右侧（放不下再贴视口右缘/左侧），纵向贴齐头像并夹进视口。 */
function positionPopover() {
  if (!panel || !anchorEl) return;

  const r = anchorEl.getBoundingClientRect();
  const w = panel.offsetWidth;
  const h = panel.offsetHeight;
  let left = r.right + ANCHOR_GAP;

  if (left + w > innerWidth - VIEW_PAD) {
    const onLeft = r.left - ANCHOR_GAP - w;

    left = onLeft >= VIEW_PAD ? onLeft : Math.max(VIEW_PAD, innerWidth - w - VIEW_PAD);
  }

  const top = Math.max(VIEW_PAD, Math.min(innerHeight - h - VIEW_PAD, r.top - 8));

  panel.style.left = `${Math.round(Math.max(VIEW_PAD, left))}px`;
  panel.style.top = `${Math.round(top)}px`;
}

/** 关闭浮窗并清掉会员到期监听与全局事件。 */
export function closeUserPopover(): void {
  const old = panel;
  const anchor = anchorEl;

  panel = null;
  anchorEl = null;
  openGen++;
  stopVip?.();
  stopVip = null;
  cleanupListeners?.();
  cleanupListeners = null;

  if (anchor) anchor.setAttribute("aria-expanded", "false");
  old?.remove();
}

/** 打开个人信息浮窗；已打开时再次点击头像则收起。 */
export function toggleUserPopover(anchor: HTMLElement): void {
  if (panel && !leaving) {
    closeUserPopover();

    return;
  }

  closeUserPopover();
  leaving = false;

  const token = ++openGen;
  const pop = document.createElement("div");
  pop.className = "user-pop";
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", "个人信息");
  pop.innerHTML = `<div class="user-pop-loading muted">加载中…</div>`;

  panel = pop;
  anchorEl = anchor;
  anchor.setAttribute("aria-expanded", "true");
  document.body.append(pop);
  positionPopover();

  const onDown = (e: Event) => {
    if (leaving) return;
    const t = e.target instanceof Node ? e.target : null;

    if (t && panel && !panel.contains(t) && !anchor.contains(t)) closeUserPopover();
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" && !leaving) closeUserPopover();
  };

  const onResize = () => {
    if (leaving) return;

    if (!anchor.isConnected) {
      closeUserPopover();

      return;
    }

    positionPopover();
  };

  const onHash = () => {
    if (!leaving) closeUserPopover();
  };

  // 账号被设备管理踢下线时，shell 的 resetSidebarUser 会广播这条事件。
  // 正在退出登录（leaving）时保留浮窗，让离场动画完整播完再跳登录页。
  const onReset = () => {
    if (!leaving) closeUserPopover();
  };

  document.addEventListener("pointerdown", onDown, true);
  document.addEventListener("keydown", onKey, true);
  window.addEventListener("resize", onResize);
  window.addEventListener("hashchange", onHash);
  window.addEventListener("quaver:user-reset", onReset);
  cleanupListeners = () => {
    document.removeEventListener("pointerdown", onDown, true);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("resize", onResize);
    window.removeEventListener("hashchange", onHash);
    window.removeEventListener("quaver:user-reset", onReset);
  };

  void loadProfile(pop, token);
}

async function loadProfile(pop: HTMLElement, token: number) {
  try {
    const [home, vip] = await Promise.all([
      api<UserMeResp>("/user/me"),
      api<unknown>("/user/vip").catch(() => null),
    ]);

    if (token !== openGen || panel !== pop) return;
    const base = home?.base_info;

    if (!base?.name) {
      closeUserPopover();
      location.hash = "#/login";

      return;
    }

    const avatar = base.avatar ? String(base.avatar).replace(/^http:/, "https:") : "";

    // 直接沿用原「我的」页（.me）的排版与样式，浮窗只负责把整块内容挂到头像旁；
    // 唯一变化是退出登录按钮移出 .me、固定在浮窗右上角。
    pop.innerHTML = `
      <button id="logout" class="ghost-btn danger user-pop-logout" type="button">退出登录</button>
      <div class="me">
        <div class="avatar-big">${avatar ? `<img src="${escHtml(avatar)}" alt=""/>` : ""}</div>
        <h2 style="margin:12px 0 4px">${escHtml(base.name)}</h2>
        <div class="badges" style="justify-content:center">${identityBadges(home, vip)}</div>
        <button id="follow-singers-entry" class="user-follow-btn" type="button">已关注歌手 …</button>
        <p class="muted">UID: ${escHtml(base.encrypted_uin ?? "")}</p>
        ${vipCardHtml(vip)}
      </div>`;
    positionPopover();

    // 会员权益卡（到期时间 + 档位明细 + 续费指路）由 lib/vip.ts 生成：字段口径与上游模型对齐，
    // 这里只负责挂进浮窗。vip 为 null（上游没响应）时卡片自己说明读不到。
    stopVip = watchVip(vip, () => {
      if (panel !== pop) return;
      const badges = pop.querySelector<HTMLElement>(".badges");
      const badgeHtml = identityBadges(home, vip);

      if (badges && badges.innerHTML !== badgeHtml) badges.innerHTML = badgeHtml;
      const card = pop.querySelector<HTMLElement>(".vip-card");
      const cardHtml = vipCardHtml(vip);

      if (card && card.outerHTML !== cardHtml) {
        card.outerHTML = cardHtml;
        positionPopover();
      }
    });

    // 「已关注歌手 N」：后端没有单独总数接口，N 取自 lib/follows 缓存长度；被 5 页上限截断显示 N+。
    // 拉取失败仍可点进关注歌手页（那边有错误说明与重试），这里只隐去数字，不拿假 0 冒充。
    const followBtn = pop.querySelector<HTMLButtonElement>("#follow-singers-entry")!;
    let followFailed = false;

    const paintFollow = () => {
      if (!isFollowedSingersLoaded()) {
        followBtn.textContent = followFailed ? "已关注歌手" : "已关注歌手 …";

        return;
      }

      const n = followedSingers().length;

      followBtn.textContent = `已关注歌手 ${n}${isFollowedSingersTruncated() ? "+" : ""}`;
    };

    paintFollow();

    const offFollows = onFollowedSingersChange(() => {
      followFailed = false;
      paintFollow();
    });

    const prevCleanup = cleanupListeners;

    cleanupListeners = () => {
      prevCleanup?.();
      offFollows();
    };

    // 跨页时浮窗自己监听了 hashchange 收起；已在目标页时改 hash 不触发事件，直接收起免得留在原地
    followBtn.onclick = () => {
      if (location.hash === "#/follow-singers") closeUserPopover();
      else location.hash = "#/follow-singers";
    };

    if (!isFollowedSingersLoaded()) {
      loadFollowedSingers().catch(() => {
        if (panel !== pop || token !== openGen) return;
        followFailed = true;
        paintFollow();
      });
    }

    const btn = pop.querySelector<HTMLButtonElement>("#logout")!;

    btn.onclick = async () => {
      if (leaving) return; // 连点：只开一趟登出
      leaving = true;
      stopVip?.();
      stopVip = null;
      btn.disabled = true;
      btn.textContent = "正在退出…";
      // 账号边界：队列、会话存档与历史播放都不跨账号残留（含跳转/pagehide 的节流回写）
      player.clearForLogout();
      clearHistory();
      resetFavSonglists();
      resetFollowedSingers();
      stopAccountSync();
      resetSidebarUser();
      // 离场动画与登出请求并行：动画短、请求可能慢，两个都不许把跳转卡住。
      // 服务端现在先清本地凭证再异步通知上游，因此正常请求会很快返回；
      // 1.5s 只是断网兜底，跳转后登录页仍会再清一次侧栏账号态。
      await Promise.all([exitMe(pop), settleIn(api("/login/logout", { method: "POST" }), 1500)]);
      void resetQualityForAccount();
      location.href = "/login.html";
    };
  } catch {
    if (token !== openGen || panel !== pop) return;
    closeUserPopover();
    location.hash = "#/login";
  }
}
