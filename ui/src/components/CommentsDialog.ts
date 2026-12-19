// Quaver — 歌曲评论弹窗（NP 气泡按钮 / 歌曲行右键 / 播放条封面右键三个入口共用）
//
// 结构（自上而下）：歌曲封面 + 歌曲信息（名字 / 歌手 / 所属专辑 / 播放来源）→ 热评·最新切换 →
// 评论列表（头像圆形 / 昵称 / 内容 / 靠右点赞）→ 底部发表框（支持回复）。
// 互动：点赞（乐观更新 + 失败回滚）、回复、删除自己的评论、分页加载更多；
// 子评论：列表接口只带 1 条预览，「查看全部 N 条回复」再走 GetReplyCommentList 补全整串。
//
// 本模块只在点开评论时动态 import（CommentsDialog 与 comments.css 都不进首屏闭包）。
import { coverUrl, songTitle, songArtists } from "../lib/api";
import { queueSourceLabel } from "../lib/queue-source";
import { toast } from "../lib/toast";
import {
  resolveSongId, fetchHotComments, fetchNewComments, fetchCommentReplies, fetchCommentCount,
  addComment, commentVerifyUrl, setCommentPraise, deleteComment, formatCommentTime, REPLY_PAGE_SIZE,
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

/**
 * 单条评论的回复串状态。列表接口的 SubComments 只是预览（常只有 1 条、且没有
 * 发布时间 / 被回复人），用户点开时才用 GetReplyCommentList 拉完整串。
 */
interface ReplyState {
  page: number;
  /** 上一页最后一条 SeqNo（续页游标；首页为空串） */
  seq: string;
  /** 上次加载时持有的评论对象；整页重载换了对象就据此重头拉 */
  ref: CommentItem | null;
  /** 回复接口首页 CommentList.Total（续页上游报 0，必须记住首页值） */
  total: number;
  hasMore: boolean;
  loaded: boolean;
  loading: boolean;
  error: string;
}

const newReplyState = (): ReplyState => ({
  page: 0, seq: "", ref: null, total: 0, hasMore: true, loaded: false, loading: false, error: "",
});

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
  const replyStates = new Map<string, ReplyState>();
  let tab: "hot" | "new" = "hot";
  let total = 0;
  let dismissed = false;
  // rootId 只在回复子评论时有用：刷新整串回复要回到它所属的顶级评论。
  let replyTo: { id: string; nick: string; rootId: string } | null = null;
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
        <div class="cmt-verify" data-role="verify" hidden></div>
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
  const verifyEl = $<HTMLElement>('[data-role="verify"]');

  // —— 渲染 ——
  function avatarHtml(c: CommentItem): string {
    if (c.avatar) return `<img class="cmt-avatar" src="${esc(c.avatar)}" alt="" data-nick="${esc(c.nick)}" loading="lazy"/>`;

    return `<span class="cmt-avatar cmt-avatar-ph">${esc((c.nick || "?").trim().slice(0, 1).toUpperCase() || "?")}</span>`;
  }

  /** 回复串入口：列表只给预览，点开才补全；已加载后仍可继续翻页。 */
  function repliesToggleHtml(c: CommentItem): string {
    const st = replyStates.get(c.id);

    if (st?.loading) return `<div class="cmt-replies-state">回复加载中…</div>`;

    if (st?.error) {
      return `<div class="cmt-replies-state">${esc(st.error)} <button class="cmt-tool" type="button" data-act="replies" data-id="${esc(c.id)}">重试</button></div>`;
    }

    // 状态里的对象与当前 DOM 副本共享同一份 sub 才算「已加载」；整页重载后
    // 新对象只带预览，应退回「查看全部」，否则会拿旧游标接在新对象上。
    const live = !!st?.loaded && !!st.ref && (c === st.ref || c.sub === st.ref.sub);

    if (live && st) {
      if (!st.hasMore) return "";
      const rest = Math.max(0, c.replyCnt - c.sub.length);

      return `<button class="cmt-replies" type="button" data-act="replies" data-id="${esc(c.id)}">加载更多回复${rest > 0 ? `（${fmtCount(rest)}）` : ""}</button>`;
    }

    // 预览条目没有发布时间 / 被回复人，哪怕条数刚好相等也值得点开换成完整数据。
    const n = Math.max(c.replyCnt, c.sub.length);

    if (n <= 0) return "";
    const label = c.sub.length ? `查看全部 ${fmtCount(n)} 条回复` : `查看 ${fmtCount(n)} 条回复`;

    return `<button class="cmt-replies" type="button" data-act="replies" data-id="${esc(c.id)}">${label}</button>`;
  }

  function itemHtml(c: CommentItem, depth: number, rootId: string): string {
    const sub = c.sub.map((x) => itemHtml(x, depth + 1, rootId)).join("");
    const nickname = c.isSelf ? `${esc(c.nick)}<i class="cmt-self">我</i>` : esc(c.nick);
    const replyTo = depth > 0 && c.replyTo ? `<span class="cmt-replyto">回复 <b>@${esc(c.replyTo)}</b></span>` : "";

    return `<div class="cmt-item${depth > 0 ? " cmt-item--sub" : ""}" data-id="${esc(c.id)}" data-root="${esc(rootId)}">
      ${avatarHtml(c)}
      <div class="cmt-main">
        <div class="cmt-nickrow"><span class="cmt-nick">${nickname}</span>${replyTo}<span class="cmt-time">${esc(formatCommentTime(c.time))}</span></div>
        <div class="cmt-text">${esc(c.content)}</div>
        <div class="cmt-tools">
          <button class="cmt-tool" type="button" data-act="reply" data-id="${esc(c.id)}" data-nick="${esc(c.nick)}" data-root="${esc(rootId)}">回复</button>
          ${c.isSelf ? `<button class="cmt-tool cmt-danger" type="button" data-act="del" data-id="${esc(c.id)}" data-root="${esc(rootId)}">删除</button>` : ""}
        </div>
        ${sub ? `<div class="cmt-sublist">${sub}</div>` : ""}
        ${depth === 0 ? repliesToggleHtml(c) : ""}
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
    if (dismissed) return;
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
        st.items.map((c) => itemHtml(c, 0, c.id)).join("")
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
    if (dismissed) return;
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

      if (dismissed) return;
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
      if (dismissed) return;
      st.error = `评论加载失败：${errText(e)}`;
    } finally {
      st.loading = false;

      if (!dismissed && tab === t) renderList(append);
    }
  }

  async function refreshCount(): Promise<void> {
    if (dismissed || !songId) return;

    try {
      const cc = await fetchCommentCount(songId, true);

      if (dismissed) return;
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
  /**
   * 同一首评论可能同时出现在「热评」与「最新」两个页签里（两份独立对象）。
   * 回复串 / 回复数必须同步到所有副本，否则在一个页签点开、切到另一个页签
   * 还是只有预览。当前页签排在最前，DOM 重绘读到的就是这份。
   */
  function itemsWithId(id: string): CommentItem[] {
    const out: CommentItem[] = [];

    const walk = (arr: CommentItem[]) => {
      for (const c of arr) {
        if (c.id === id) {
          out.push(c);
          continue;
        }

        walk(c.sub);
      }
    };

    walk(tabs[tab].items);
    walk(tab === "hot" ? tabs.new.items : tabs.hot.items);

    return out;
  }

  /** 补全某条评论的回复串：首次替换预览，之后按游标续页。 */
  async function loadReplies(id: string): Promise<void> {
    if (dismissed) return;
    const copies = itemsWithId(id);

    if (!copies.length) return;
    const st = replyStates.get(id) ?? newReplyState();
    // 已经加载过的串跟着它当时那个对象走：整页重载会换成只带预览的新对象，
    // 这时必须从第一页重拉，不能拿新对象的 1 条预览去接第 N 页。
    const root = copies.find((c) => c === st.ref) ?? copies[0];

    if (st.loading) return;

    if (st.loaded && root !== st.ref) {
      st.page = 0;
      st.seq = "";
      st.total = 0;
      st.hasMore = true;
      st.loaded = false;
    }

    st.loading = true;
    st.error = "";
    replyStates.set(id, st);
    renderList(true);

    const page = st.page + 1;

    try {
      const res = await fetchCommentReplies(id, page, st.seq);

      if (dismissed) return;
      const seen = new Set(st.loaded ? root.sub.map((x) => x.id) : []);
      const added = res.comments.filter((x) => !seen.has(x.id));
      const sub = st.loaded ? root.sub.concat(added) : res.comments;

      for (const c of copies) c.sub = sub;
      st.page = page;
      st.seq = res.lastSeq || st.seq;
      st.ref = root;
      st.loaded = true;

      // 回复接口只有首页 CommentList.Total 可信（续页实测报 0），记住它，
      // 不拿评论列表接口的 root.replyCnt 兜底 —— 那是另一接口的字段，只用于打开前展示。
      if (res.total > 0) st.total = res.total;

      // 上游 HasMore 并不可靠（实测末页常报 0、也有报 1 的），以回复接口首页 Total 为准；
      // 拿不到 Total 时退化成「本页还有新增就继续」，重复页会因 added 为空自然停住。
      st.hasMore = added.length > 0
        && (st.total > 0 ? sub.length < st.total : res.comments.length >= REPLY_PAGE_SIZE);

      if (st.total > 0) {
        for (const c of copies) c.replyCnt = Math.max(c.replyCnt, st.total);
      }
    } catch (e) {
      if (dismissed) return;
      st.error = `回复加载失败：${errText(e)}`;
    } finally {
      st.loading = false;

      if (!dismissed) renderList(true);
    }
  }

  function setReply(id: string, nick: string, rootId: string): void {
    replyTo = { id, nick, rootId: rootId || id };
    replyHint.hidden = false;
    replyHint.innerHTML = `回复 <b>@${esc(nick)}</b> <button class="cmt-cancel-reply" type="button" data-act="cancel-reply" aria-label="取消回复">✕</button>`;
    input.focus();
  }

  function clearReply(): void {
    replyTo = null;
    replyHint.hidden = true;
    replyHint.innerHTML = "";
  }

  /** 原地摘除：不要重建其余评论对象，否则已加载的回复串状态（st.ref）会全部失联。 */
  function removeItem(id: string): void {
    const strip = (arr: CommentItem[]): void => {
      for (let i = arr.length - 1; i >= 0; i--) {
        if (arr[i].id === id) arr.splice(i, 1);
        else strip(arr[i].sub);
      }
    };

    strip(tabs.hot.items);
    strip(tabs.new.items);
  }

  async function doDelete(btn: HTMLButtonElement): Promise<void> {
    const id = btn.dataset.id ?? "";

    if (!id) return;
    btn.disabled = true;

    try {
      await deleteComment(id);
      removeItem(id);

      const rootId = btn.dataset.root ?? id;

      if (rootId !== id) {
        // 删的是一条回复：根评论的回复数同步减一（加载状态里的对象是同一个引用）。
        for (const c of itemsWithId(rootId)) c.replyCnt = Math.max(0, c.replyCnt - 1);

        const st = replyStates.get(rootId);

        if (st?.loaded && st.ref) st.hasMore = st.ref.replyCnt > st.ref.sub.length;
      } else {
        replyStates.delete(id);
      }

      renderList(true);
      toast("评论已删除");
      void refreshCount();
    } catch (e) {
      btn.disabled = false;
      toast(errText(e), "err");
    }
  }

  function openVerifyPage(url: string): void {
    const bridge = window.quaverCommentVerify;

    if (!bridge) {
      window.open(url, "_blank", "noopener,noreferrer");

      return;
    }

    void bridge.open(url).then((r) => {
      if (!r?.ok) toast(`无法打开验证页面：${r?.error ?? "未知错误"}`, "err");
    }).catch((e) => toast(`无法打开验证页面：${errText(e)}`, "err"));
  }

  function hideVerifyBar(): void {
    verifyEl.hidden = true;
    verifyEl.textContent = "";
  }

  function showVerifyBar(message: string, url: string): void {
    verifyEl.hidden = false;
    verifyEl.textContent = "";
    const text = document.createElement("span");

    text.textContent = message;
    const btn = document.createElement("button");

    btn.type = "button";
    btn.className = "cmt-verify-open";
    btn.textContent = "去验证";
    btn.onclick = () => openVerifyPage(url);
    verifyEl.append(text, btn);
  }

  async function send(): Promise<void> {
    if (sending) return;

    if (!songId) { toast("该曲目暂无在线评论", "err"); return; }

    const content = input.value.trim();

    if (!content) return;

    sending = true;
    sendBtn.disabled = true;

    try {
      const target = replyTo;

      await addComment(songId, content, target?.id);

      if (dismissed) return;
      toast(target ? "回复已发送" : "评论已发送");
      input.value = "";
      input.style.height = "";
      clearReply();
      hideVerifyBar();

      if (target) {
        // 回复不改变「最新」列表（回复只挂在根评论下）：留在当前页签，
        // 回复数 +1；若这串已经全部展开，把「还有更多」放出（新回复排在末尾）。
        const copies = itemsWithId(target.rootId);

        if (copies.length) {
          for (const c of copies) c.replyCnt += 1;
          // 新回复排在回复串末尾：不重拉第一页（那会把已展开的页数退回去），
          // 只把「还有更多」放出来，用户点一下就取到。
          const st = replyStates.get(target.rootId);

          if (st?.loaded) st.hasMore = true;
          renderList(true);
        }
      } else {
        // 新评论：切到「最新」展示刚发的这条，并刷新计数
        tab = "new";
        syncTabs();
        tabs.new.loaded = false;
        await loadTab("new", false);
      }

      void refreshCount();
    } catch (e) {
      const msg = errText(e);
      const verifyUrl = commentVerifyUrl(e);

      toast(msg, "err");

      if (verifyUrl) showVerifyBar(msg, verifyUrl);
      else hideVerifyBar();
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

    if (act === "reply") { setReply(btn.dataset.id ?? "", btn.dataset.nick ?? "", btn.dataset.root ?? ""); return; }

    if (act === "replies") { void loadReplies(btn.dataset.id ?? ""); return; }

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
    // 中文输入法组合期间按 Enter 是「上屏候选词」，不是提交评论（含部分 IME 的 keyCode 229）
    if (e.isComposing || e.keyCode === 229) return;

    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); }
  };

  const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };

  overlay.addEventListener("mousedown", onOverlayDown);
  listEl.addEventListener("click", onListClick);
  // 回复提示条在列表之外（底部发表框里），取消回复的 ✕ 必须单独挂一次委托。
  replyHint.addEventListener("click", onListClick);
  listEl.addEventListener("error", onImgError, true);
  // 无限接续：滚到底自动取下一页（maybeAutoFill 自带 loading/hasMore 门闩）
  const onListScroll = () => maybeAutoFill();
  listEl.addEventListener("scroll", onListScroll, { passive: true });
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
    if (dismissed) return;

    dismissed = true;

    if (active?.overlay === overlay) active = null;

    window.removeEventListener("keydown", onKey);
    listEl.removeEventListener("scroll", onListScroll);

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
