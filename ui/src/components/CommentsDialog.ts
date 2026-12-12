// Quaver — 歌曲评论弹窗（NP 气泡按钮 / 歌曲行右键 / 播放条封面右键三个入口共用）
//
// 结构（自上而下）：歌曲封面 + 歌曲信息（名字 / 歌手 / 所属专辑 / 播放来源）→ 热评·最新切换 →
// 评论列表（头像圆形 / 昵称 / 内容 / 靠右点赞）→ 底部发表框（支持回复）。
// 互动：点赞（乐观更新 + 失败回滚）、回复、删除自己的评论、分页加载更多。
//
// 本模块只在点开评论时动态 import（CommentsDialog 与 comments.css 都不进首屏闭包）。
import { coverUrl, songTitle, songArtists } from "../lib/api";
import { queueSourceLabel } from "../lib/queue-source";
import { toast } from "../lib/toast";
import {
  resolveSongId, fetchHotComments, fetchNewComments, fetchCommentCount,
  addComment, setCommentPraise, deleteComment, formatCommentTime,
  type CommentItem, type CommentPage,
} from "../lib/comments";
import "./dialog.css";
import "./comments.css";

const esc = (s: any) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] ?? c));

const errText = (e: any) => (e instanceof Error ? e.message : String(e));

const HEART = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20s-7-4.6-9-9c-1.3-3 .8-6.5 4-6.5 2 0 3.5 1.2 5 3 1.5-1.8 3-3 5-3 3.2 0 5.3 3.5 4 6.5-2 4.4-9 9-9 9z"/></svg>`;

/** 评论数字的紧凑展示（万位）。 */
function fmtCount(n: number): string {
  if (n >= 10000) return `${(n / 10000).toFixed(1).replace(/\.0$/, "")}w`;

  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;

  return String(n);
}

interface TabState {
  items: CommentItem[];
  page: number;
  seq: string;
  hasMore: boolean;
  loaded: boolean;
  loading: boolean;
  error: string;
}

const newTabState = (): TabState => ({ items: [], page: 0, seq: "", hasMore: true, loaded: false, loading: false, error: "" });

let active: { overlay: HTMLElement; close: () => void } | null = null;

/** 关闭当前评论弹窗（若开着）。 */
export function closeCommentsDialog(): void {
  active?.close();
}

/**
 * 打开歌曲评论弹窗。sourceHash = 播放来源页 hash（NP 页传 player.currentSource；
 * 歌曲行右键传当前路由 location.hash；缺省用 location.hash）。
 * 返回的 Promise 在弹窗关闭时 resolve，供调用方在关闭后刷新计数角标。
 */
export function showCommentsDialog(song: any, sourceHash?: string | null): Promise<void> {
  closeCommentsDialog();

  const s = song;
  const songId = resolveSongId(s);
  const title = songTitle(s) || "未知歌曲";
  const artist = songArtists(s) || "未知歌手";
  const album = String(s?.album?.name ?? "").trim();
  const cover = coverUrl(s, 300);
  const sourceLabel = queueSourceLabel(String(sourceHash ?? location.hash ?? ""));

  const tabs: Record<"hot" | "new", TabState> = { hot: newTabState(), new: newTabState() };
  let tab: "hot" | "new" = "hot";
  let total = 0;
  let replyTo: { id: string; nick: string } | null = null;
  let sending = false;

  const overlay = document.createElement("div");
  overlay.className = "upd-overlay cmt-overlay";
  overlay.innerHTML = `
    <div class="upd-dialog cmt-dialog" role="dialog" aria-modal="true" aria-label="歌曲评论">
      <div class="cmt-head">
        ${cover ? `<img class="cmt-cover" data-role="cover" src="${esc(cover)}" alt="" loading="lazy"/>` : `<span class="cmt-cover cmt-cover-ph">♪</span>`}
        <div class="cmt-headmeta">
          <div class="cmt-songtitle" title="${esc(title)}">${esc(title)}</div>
          <div class="cmt-sub">${esc(artist)}${album ? ` · ${esc(album)}` : ""}</div>
          <div class="cmt-source">播放来源 · ${esc(sourceLabel || "在线歌曲")}</div>
        </div>
        <button class="cmt-close" type="button" aria-label="关闭">✕</button>
      </div>
      <div class="cmt-tabbar">
        <button class="cmt-tab on" type="button" data-tab="hot">热评</button>
        <button class="cmt-tab" type="button" data-tab="new">最新</button>
        <span class="cmt-total" data-role="total"></span>
      </div>
      <div class="cmt-list" data-role="list"></div>
      <div class="cmt-compose">
        <div class="cmt-replyhint" data-role="replyhint" hidden></div>
        <div class="cmt-inputrow">
          <textarea class="cmt-input" data-role="input" rows="1" maxlength="500" placeholder="说点什么…"></textarea>
          <button class="upd-primary cmt-send" type="button" data-role="send">发送</button>
        </div>
      </div>
    </div>`;

  const $ = <T extends HTMLElement>(sel: string) => overlay.querySelector<T>(sel)!;

  // 封面加载失败（URL 失效 / 无封面）→ 退回首字占位，不留碎图
  overlay.querySelector<HTMLImageElement>('[data-role="cover"]')?.addEventListener("error", (e) => {
    const img = e.target;

    if (!(img instanceof HTMLImageElement)) return;
    const ph = document.createElement("span");

    ph.className = "cmt-cover cmt-cover-ph";
    ph.textContent = "♪";
    img.replaceWith(ph);
  }, { once: true });
  const listEl = $<HTMLElement>('[data-role="list"]');
  const totalEl = $<HTMLElement>('[data-role="total"]');
  const input = $<HTMLTextAreaElement>('[data-role="input"]');
  const sendBtn = $<HTMLButtonElement>('[data-role="send"]');
  const replyHint = $<HTMLElement>('[data-role="replyhint"]');

  // —— 渲染 ——
  function avatarHtml(c: CommentItem): string {
    if (c.avatar) return `<img class="cmt-avatar" src="${esc(c.avatar)}" alt="" data-nick="${esc(c.nick)}" loading="lazy"/>`;

    return `<span class="cmt-avatar cmt-avatar-ph">${esc((c.nick || "?").trim().slice(0, 1).toUpperCase() || "?")}</span>`;
  }

  function itemHtml(c: CommentItem, depth: number): string {
    const sub = c.sub.map((x) => itemHtml(x, depth + 1)).join("");
    const nickname = c.isSelf ? `${esc(c.nick)}<i class="cmt-self">我</i>` : esc(c.nick);

    return `<div class="cmt-item${depth > 0 ? " cmt-item--sub" : ""}" data-id="${esc(c.id)}">
      ${avatarHtml(c)}
      <div class="cmt-main">
        <div class="cmt-nickrow"><span class="cmt-nick">${nickname}</span><span class="cmt-time">${esc(formatCommentTime(c.time))}</span></div>
        <div class="cmt-text">${esc(c.content)}</div>
        <div class="cmt-tools">
          <button class="cmt-tool" type="button" data-act="reply" data-id="${esc(c.id)}" data-nick="${esc(c.nick)}">回复</button>
          ${c.isSelf ? `<button class="cmt-tool cmt-danger" type="button" data-act="del" data-id="${esc(c.id)}">删除</button>` : ""}
        </div>
        ${sub ? `<div class="cmt-sublist">${sub}</div>` : ""}
      </div>
      <button class="cmt-like${c.praised ? " on" : ""}" type="button" data-act="like" data-id="${esc(c.id)}" data-praised="${c.praised ? 1 : 0}" data-num="${c.praiseNum}" aria-pressed="${c.praised}" title="点赞">
        <span class="cmt-like-ic">${HEART}</span>
        <span class="cmt-like-n">${c.praiseNum > 0 ? fmtCount(c.praiseNum) : ""}</span>
      </button>
    </div>`;
  }

  function statusHtml(text: string, action = ""): string {
    return `<div class="cmt-status">${esc(text)}${action === "retry" ? ` <button class="cmt-retry" type="button" data-act="retry">重试</button>` : ""}</div>`;
  }

  /** 滚到底/列表还没撑满容器时自动续页（无限接续）；有 hasMore 且未在加载才触发。 */
  function maybeAutoFill(): void {
    const st = tabs[tab];

    if (!songId || st.loading || !st.hasMore || !!st.error) return;

    const gap = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight;

    // 距底不足 260px，或内容还没撑满容器（短列表）→ 取下一页
    if (gap > 260) return;

    void loadTab(tab, true);
  }

  function renderList(preserveScroll = false): void {
    const st = tabs[tab];
    const top = preserveScroll ? listEl.scrollTop : 0;
    let body: string;

    if (!songId) {
      body = statusHtml("该曲目暂无在线评论（本地 / 微云曲目无 QQ 音乐评论）");
    } else if (st.loading && !st.items.length) {
      body = statusHtml("评论加载中…");
    } else if (st.error && !st.items.length) {
      body = statusHtml(st.error, "retry");
    } else if (!st.items.length) {
      body = statusHtml("还没有评论，来抢沙发吧");
    } else {
      body =
        st.items.map((c) => itemHtml(c, 0)).join("")
        + (st.hasMore
          ? (st.loading ? statusHtml("加载中…") : `<div class="cmt-status"><button class="cmt-more" type="button" data-act="more">加载更多评论</button></div>`)
          : (tab === "hot" && total > st.items.length
            ? `<div class="cmt-status cmt-end">热评已全部加载，更多评论请切到「最新」</div>`
            : `<div class="cmt-status cmt-end">没有更多了</div>`));
    }

    listEl.innerHTML = body;

    if (preserveScroll) listEl.scrollTop = top;

    maybeAutoFill();
  }

  function updateTotal(): void {
    totalEl.textContent = total > 0 ? `共 ${fmtCount(total)} 条` : "";
  }

  function syncTabs(): void {
    overlay.querySelectorAll<HTMLElement>(".cmt-tab").forEach((b) => b.classList.toggle("on", b.dataset.tab === tab));
  }

  // —— 加载 ——
  async function loadTab(t: "hot" | "new", append: boolean): Promise<void> {
    const st = tabs[t];

    if (!songId || st.loading) return;

    if (!append && st.loaded) { renderList(); return; }

    st.loading = true;
    st.error = "";

    if (!append) st.items = [];
    renderList(append);

    const page = append ? st.page + 1 : 1;

    try {
      const res: CommentPage = t === "hot"
        ? await fetchHotComments(songId, page, 20, append ? st.seq : "")
        : await fetchNewComments(songId, page, 20, append ? st.seq : "");

      let added = res.comments;

      if (append) {
        const seen = new Set(st.items.map((c) => c.id));

        added = res.comments.filter((c) => !seen.has(c.id));
        st.items = st.items.concat(added);
      } else {
        st.items = res.comments;
      }

      st.page = page;
      st.seq = res.lastSeq || st.seq;
      // 续页拿不到新内容 → 视为到底（防上游游标不前进时无限空转）
      st.hasMore = append && !added.length ? false : res.hasMore;
      st.loaded = true;

      // 「共 N 条」以计数接口为准（热评 CommentList.Total 只是热评子集）；
      // 页面自带的 total 只在计数还没回来时先占位。
      if (res.total > 0 && total <= 0) { total = res.total; updateTotal(); }
    } catch (e) {
      st.error = `评论加载失败：${errText(e)}`;
    } finally {
      st.loading = false;

      if (tab === t) renderList(append);
    }
  }

  async function refreshCount(): Promise<void> {
    if (!songId) return;

    try {
      const cc = await fetchCommentCount(songId, true);
      total = cc.count;
      updateTotal();
    } catch { /* 计数刷新失败不打断阅读 */ }
  }

  // —— 点赞（乐观 + 回滚）——
  function patchItem(id: string, fn: (c: CommentItem) => void): void {
    const walk = (arr: CommentItem[]) => {
      for (const c of arr) {
        if (c.id === id) { fn(c); return true; }

        if (walk(c.sub)) return true;
      }

      return false;
    };

    walk(tabs.hot.items);
    walk(tabs.new.items);
  }

  async function handleLike(btn: HTMLElement): Promise<void> {
    const id = btn.dataset.id ?? "";

    if (!id) return;
    const was = btn.dataset.praised === "1";
    const oldNum = Number(btn.dataset.num ?? 0);
    const next = !was;
    const newNum = Math.max(0, oldNum + (next ? 1 : -1));
    const numEl = btn.querySelector<HTMLElement>(".cmt-like-n");

    // 乐观
    btn.dataset.praised = next ? "1" : "0";
    btn.dataset.num = String(newNum);
    btn.classList.toggle("on", next);
    btn.setAttribute("aria-pressed", String(next));

    if (numEl) numEl.textContent = newNum > 0 ? fmtCount(newNum) : "";
    patchItem(id, (c) => { c.praised = next; c.praiseNum = newNum; });

    try {
      await setCommentPraise(id, next);
    } catch (e) {
      // 回滚
      btn.dataset.praised = was ? "1" : "0";
      btn.dataset.num = String(oldNum);
      btn.classList.toggle("on", was);
      btn.setAttribute("aria-pressed", String(was));

      if (numEl) numEl.textContent = oldNum > 0 ? fmtCount(oldNum) : "";
      patchItem(id, (c) => { c.praised = was; c.praiseNum = oldNum; });
      toast(errText(e), "err");
    }
  }

  // —— 回复 / 删除 / 发送 ——
  function setReply(id: string, nick: string): void {
    replyTo = { id, nick };
    replyHint.hidden = false;
    replyHint.innerHTML = `回复 <b>@${esc(nick)}</b> <button class="cmt-cancel-reply" type="button" data-act="cancel-reply" aria-label="取消回复">✕</button>`;
    input.focus();
  }

  function clearReply(): void {
    replyTo = null;
    replyHint.hidden = true;
    replyHint.innerHTML = "";
  }

  function removeItem(id: string): void {
    const strip = (arr: CommentItem[]): CommentItem[] =>
      arr.flatMap((c) => (c.id === id ? [] : [{ ...c, sub: strip(c.sub) }]));

    tabs.hot.items = strip(tabs.hot.items);
    tabs.new.items = strip(tabs.new.items);
  }

  async function doDelete(btn: HTMLButtonElement): Promise<void> {
    const id = btn.dataset.id ?? "";

    if (!id) return;
    btn.disabled = true;

    try {
      await deleteComment(id);
      removeItem(id);
      renderList(true);
      toast("评论已删除");
      void refreshCount();
    } catch (e) {
      btn.disabled = false;
      toast(errText(e), "err");
    }
  }

  async function send(): Promise<void> {
    if (sending) return;

    if (!songId) { toast("该曲目暂无在线评论", "err"); return; }

    const content = input.value.trim();

    if (!content) return;

    sending = true;
    sendBtn.disabled = true;

    try {
      await addComment(songId, content, replyTo?.id);
      toast(replyTo ? "回复已发送" : "评论已发送");
      input.value = "";
      input.style.height = "";
      clearReply();
      // 切到「最新」展示刚发的评论，并刷新计数
      tab = "new";
      syncTabs();
      tabs.new.loaded = false;
      await loadTab("new", false);
      void refreshCount();
    } catch (e) {
      toast(errText(e), "err");
    } finally {
      sending = false;
      sendBtn.disabled = false;
    }
  }

  // —— 事件 ——
  const onOverlayDown = (e: Event) => { if (e.target === overlay) close(); };

  const onListClick = (e: Event) => {
    const target = e.target instanceof Element ? e.target : null;
    const btn = target?.closest<HTMLButtonElement>("[data-act]");

    if (!btn) return;
    const act = btn.dataset.act;

    if (act === "like") { void handleLike(btn); return; }

    if (act === "reply") { setReply(btn.dataset.id ?? "", btn.dataset.nick ?? ""); return; }

    if (act === "cancel-reply") { clearReply(); return; }

    if (act === "more") { void loadTab(tab, true); return; }

    if (act === "retry") { void loadTab(tab, false); return; }

    if (act === "del") {
      // 二次确认（2.6s 内再点才真正删除）
      if (btn.dataset.confirm === "1") { void doDelete(btn); return; }

      btn.dataset.confirm = "1";
      btn.textContent = "确认删除";
      window.setTimeout(() => { if (btn.isConnected) { btn.dataset.confirm = ""; btn.textContent = "删除"; } }, 2600);
    }
  };

  // 头像加载失败：替换为昵称首字占位（不用内联 onerror，CSP 禁止内联事件）
  const onImgError = (e: Event) => {
    const t = e.target;

    if (!(t instanceof HTMLImageElement) || !t.classList.contains("cmt-avatar")) return;
    const ph = document.createElement("span");

    ph.className = "cmt-avatar cmt-avatar-ph";
    ph.textContent = (t.dataset.nick || "?").trim().slice(0, 1).toUpperCase() || "?";
    t.replaceWith(ph);
  };

  const onTabClick = (e: Event) => {
    const btn = (e.target instanceof Element ? e.target : null)?.closest<HTMLElement>(".cmt-tab");

    if (!btn) return;
    const t = btn.dataset.tab === "new" ? "new" : "hot";

    if (t === tab) return;
    tab = t;
    syncTabs();

    if (tabs[t].loaded) renderList(); else void loadTab(t, false);
  };

  const onInput = () => {
    // 自增高（最多 5 行，再高内部滚动）
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 120)}px`;
  };

  const onInputKey = (e: KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); }
  };

  const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };

  overlay.addEventListener("mousedown", onOverlayDown);
  listEl.addEventListener("click", onListClick);
  listEl.addEventListener("error", onImgError, true);
  // 无限接续：滚到底自动取下一页（maybeAutoFill 自带 loading/hasMore 门闩）
  listEl.addEventListener("scroll", () => maybeAutoFill(), { passive: true });
  overlay.querySelector(".cmt-tabbar")!.addEventListener("click", onTabClick);
  input.addEventListener("input", onInput);
  input.addEventListener("keydown", onInputKey);
  $<HTMLElement>(".cmt-close").addEventListener("click", () => close());
  sendBtn.addEventListener("click", () => { void send(); });
  window.addEventListener("keydown", onKey);

  // —— 关闭 ——
  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((r) => { resolveClosed = r; });

  function close(): void {
    if (!active) return;
    active = null;
    window.removeEventListener("keydown", onKey);

    const fin = () => overlay.remove();

    overlay.addEventListener("animationend", fin, { once: true });
    window.setTimeout(fin, 240);
    overlay.classList.add("leaving");
    resolveClosed();
  }

  document.body.append(overlay);
  active = { overlay, close };

  updateTotal();

  // 首屏：热评第一页 + 计数
  if (songId) {
    void loadTab("hot", false);
    void refreshCount();
  } else {
    renderList();
  }

  return closed;
}
