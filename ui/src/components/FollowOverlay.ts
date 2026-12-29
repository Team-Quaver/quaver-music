// Quaver — 头像底部「关注 / 已关注」浮层（歌手页信息头与关注歌手页卡片共用）
//
// 交互口径：
//   未关注点一下直接关注；已关注第一次点击只进「待确认」（不发请求），第二次才真取消；
//   移出头像 / 3s 超时 / 订阅广播（别处改动）/ 视图销毁 都会退出待确认态；
//   写失败沿用乐观回滚，按钮给可见失败态，列表页若因乐观移除重画了卡片则由 onError 在视图层兜底展示。
import { isFollowed, loadFollowedSingers, onFollowedSingersChange, toggleFollowSinger } from "../lib/follows.ts";
import type { FollowedSinger } from "../lib/follows.ts";

const CONFIRM_MS = 3000; // 待确认超时（规格 3 秒）
const FAIL_MS = 2600; // 按钮失败提示停留时长（沿用原 favSonglistButton 的 2.6s 节奏）

function errTextOf<T>(e: T): string {
  return e instanceof Error ? e.message : String(e);
}

/** 在头像容器内底部挂关注浮层。退订、定时器、DOM 摘除全部登记进 cleanups 由调用方托管。 */
export function mountFollowOverlay(
  artEl: HTMLElement,
  singer: FollowedSinger,
  cleanups: (() => void)[],
  onError?: (message: string) => void,
): HTMLButtonElement {
  const btn = document.createElement("button");

  btn.type = "button";
  btn.className = "follow-overlay";
  artEl.append(btn);

  let busy = false;
  let confirming = false;
  let failed = false;
  let failLabel = "";
  let failTip = "";
  let confirmTimer = 0;
  let failTimer = 0;
  let disposed = false;

  const clearConfirmTimer = () => {
    window.clearTimeout(confirmTimer);
    confirmTimer = 0;
  };

  const paint = () => {
    btn.disabled = busy;
    btn.classList.toggle("confirming", !failed && confirming);
    btn.classList.toggle("failed", failed);

    if (failed) {
      btn.classList.toggle("on", isFollowed(singer.mid));
      btn.innerHTML = `<span class="fo-ic">!</span><span>${failLabel}</span>`;
      btn.dataset.tooltip = failTip;
    } else if (confirming) {
      // 去掉 .on：待确认的红必须与已关注常态区分开
      btn.classList.remove("on");
      btn.innerHTML = `<span class="fo-ic">!</span><span>再点一次取消关注</span>`;
      btn.dataset.tooltip = "再点一次取消关注";
    } else {
      const on = isFollowed(singer.mid);

      btn.classList.toggle("on", on);
      btn.innerHTML = `<span class="fo-ic">${on ? "✓" : "+"}</span><span>${on ? "已关注" : "关注"}</span>`;
      btn.dataset.tooltip = on ? "取消关注" : "关注歌手";
    }

    btn.removeAttribute("title");
  };

  const exitConfirm = () => {
    clearConfirmTimer();
    confirming = false;
  };

  const runToggle = async () => {
    if (busy || disposed) return;
    exitConfirm();
    failed = false;
    window.clearTimeout(failTimer);
    busy = true;
    paint();

    try {
      await toggleFollowSinger(singer);

      if (disposed) return;
      busy = false;
      paint();
    } catch (e) {
      const tip = errTextOf(e) || "操作失败，请稍后重试";

      // 即使按钮随乐观移除被列表重建摘掉，只要视图还在就由视图层给出可见失败说明
      onError?.(`${isFollowed(singer.mid) ? "取消关注失败" : "关注失败"}：${tip}`);

      if (disposed) return;
      busy = false;
      confirming = false; // 失败必须退出待确认态
      failed = true;
      // toggleFollowSinger 已回滚，此刻 isFollowed 是操作前原态：原已关注即「取消失败」
      failLabel = isFollowed(singer.mid) ? "取消失败" : "关注失败";
      failTip = tip;
      paint();
      window.clearTimeout(failTimer);
      failTimer = window.setTimeout(() => {
        failTimer = 0;
        failed = false;

        if (!disposed) paint();
      }, FAIL_MS);
    }
  };

  btn.addEventListener("click", (e) => {
    // 浮层绝不触发卡片/外层 <a> 跳转
    e.preventDefault();
    e.stopPropagation();

    if (busy || disposed) return;
    failed = false;
    window.clearTimeout(failTimer);

    if (isFollowed(singer.mid)) {
      if (!confirming) {
        confirming = true;
        clearConfirmTimer();
        confirmTimer = window.setTimeout(() => {
          confirmTimer = 0;
          confirming = false;

          if (!disposed) paint();
        }, CONFIRM_MS);
        paint();

        return;
      }

      void runToggle();

      return;
    }

    exitConfirm();
    void runToggle();
  });

  const onLeave = () => {
    if (confirming && !disposed) {
      exitConfirm();
      paint();
    }
  };

  artEl.addEventListener("pointerleave", onLeave);

  // 别处改动关注态（或本按钮乐观更新/回滚、轮询校准广播）→ 退回常态
  const offFollows = onFollowedSingersChange(() => {
    if (disposed) return;
    exitConfirm();

    if (!failed) paint();
  });

  cleanups.push(() => {
    disposed = true;
    clearConfirmTimer();
    window.clearTimeout(failTimer);
    offFollows();
    artEl.removeEventListener("pointerleave", onLeave);
    btn.remove();
  });

  paint();
  // 后台补拉关注列表（缓存命中或 inflight 合流时零额外请求），拉到后由订阅回填
  void loadFollowedSingers().catch(() => {});

  return btn;
}
