// 歌曲评论 · 子评论回复串（静态接线）
//
// 背景（用户回归）：手机 QQ 音乐里能看到一条评论下面的整串回复，桌面端只显示了
// 列表接口附带的 SubComments 预览（通常 1 条、且没有发布时间 / 被回复人）。
// 完整回复串必须单独走 music.globalComment.CommentRead.GetReplyCommentList。
//
// 这个脚本锁住三层接线，防止「看起来有 SubComments 就算做完了」再次回退：
//   ① Go 侧：GetReplyComments 的参数形状 + /comment/replies 路由；
//   ② 数据层：fetchCommentReplies → /comment/replies?root_cm_id=…
//   ③ 弹窗：预览下方「查看全部 N 条回复」→ loadReplies → 回复串替换/续页。
//
// 用法：node scripts/verify-comments.ts
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const repo = join(root, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const readRepo = (path: string) => readFileSync(join(repo, path), "utf8");

const src = {
  comments: read("src/lib/comments.ts"),
  dialog: read("src/components/CommentsDialog.ts"),
  css: read("src/components/comments.css"),
  content: readRepo("vendor/Typhoeus-go/qqmusic/modules/content.go"),
  handler: readRepo("vendor/Typhoeus-go/server/handlers_comment.go"),
  routes: readRepo("vendor/Typhoeus-go/server/app.go"),
};

let checks = 0;
let fails = 0;

function ok(name: string, cond: boolean, note = "") {
  checks++;

  if (cond) console.log(`PASS ${name}${note ? " — " + note : ""}`);
  else { fails++; console.log(`FAIL ${name}${note ? " — " + note : ""}`); }
}

const has = (hay: string, needle: string) => hay.includes(needle);
const re = (hay: string, rx: RegExp) => rx.test(hay);

/** 去注释后再断言，避免解释性文字被当成真实代码。 */
const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

// ① Go：完整回复串接口与参数
ok("Go: GetReplyComments 调 GetReplyCommentList",
  re(src.content, /func \(m \*CommentModule\) GetReplyComments\(/) && has(src.content, "GetReplyCommentList"));

ok("Go: 回复参数含 RootCmId / PageNum（0 基）/ PageSize / RankType",
  ["RootCmId", "PageNum", "PageSize", "RankType"].every((k) => has(src.content, `Set("${k}"`)));

ok("Go: 续页同时带 SeqNo 游标与 LastRankScore=\"0\"（只带游标会重复第一页）",
  re(code(src.content), /lastSeqNo != ""[\s\S]{0,120}rankScore = "0"/)
  && has(src.content, `Set("LastRankScore", rankScore)`));

ok("Go: 列表接口的 SubComments 只当预览（注释/实现都不再冒充完整串）",
  !re(code(src.content), /GetHotComments[\s\S]{0,400}SubComments/) || has(src.content, "SubComments 只是**预览**"));

ok("Go: handler 读 root_cm_id 且匿名可读", has(src.handler, "handleCommentReplies")
  && has(src.handler, `Query().Get("root_cm_id")`) && re(src.handler, /a\.call\(false/));

ok("Go: /comment/replies 路由已注册", has(src.routes, `"GET /comment/replies"`));

// ② 数据层
ok("comments: 导出 fetchCommentReplies", has(src.comments, "export async function fetchCommentReplies"));

ok("comments: 请求走 /comment/replies + root_cm_id + last_seq 游标", has(src.comments, "`/comment/replies?${q.toString()}`")
  && has(src.comments, `root_cm_id: rootId`) && has(src.comments, `last_seq: lastSeq`));

ok("comments: 回复页复用 parsePage（CommentList.Comments）", re(code(src.comments), /fetchCommentReplies[\s\S]{0,320}parsePage\(/));

ok("comments: CommentItem 带 replyTo（RepliedComments[0].Nick）", has(src.comments, "replyTo: string;")
  && has(src.comments, "RepliedComments") && re(code(src.comments), /replyTo: replyTarget\(r\)/));

// ③ 弹窗
ok("dialog: 引入 fetchCommentReplies", has(src.dialog, "fetchCommentReplies"));

ok("dialog: 每条评论独立回复状态 + 加载函数", has(src.dialog, "replyStates") && has(src.dialog, "async function loadReplies"));

ok("dialog: 顶级评论有「查看全部 N 条回复」入口", has(src.dialog, "查看全部 ${fmtCount(n)} 条回复")
  && has(src.dialog, `data-act="replies"`));

ok("dialog: 点击 replies 走 loadReplies", re(code(src.dialog), /act === "replies"[\s\S]{0,80}loadReplies\(/));

// 回复提示条在列表之外：只给 listEl 挂 click 委托时 ✕ 永远点不动（用户回归）。
ok("dialog: 取消回复 ✕ 的委托挂在 replyHint 上", has(src.dialog, `data-act="cancel-reply"`)
  && re(code(src.dialog), /replyHint\.addEventListener\("click", onListClick\)/));

ok("dialog: 子评论「回复 @xx」+ 回复按钮带 root 归属", has(src.dialog, "cmt-replyto")
  && has(src.dialog, 'data-root="${esc(rootId)}"'));

ok("dialog: 续页按 Total 判断（不信上游 HasMore）", re(code(src.dialog), /const total = res\.total > 0[\s\S]{0,160}sub\.length < total/));

ok("dialog: 回复续页走 st.seq 游标并回写 res.lastSeq",
  re(code(src.dialog), /fetchCommentReplies\(id, page, st\.seq\)/)
  && re(code(src.dialog), /st\.seq = res\.lastSeq \|\| st\.seq/));

ok("dialog: 同一评论在热评/最新两份副本同步回复串", has(src.dialog, "function itemsWithId")
  && re(code(src.dialog), /for \(const c of copies\) c\.sub = sub/));

ok("dialog: 发回复不切「最新」（回复只挂在根评论下）",
  re(code(src.dialog), /if \(target\) \{[\s\S]{0,900}?for \(const c of copies\) c\.replyCnt \+= 1;[\s\S]{0,500}?\} else \{[\s\S]{0,300}?tab = "new";/));

// CSS 与 DOM 对齐
for (const cls of [".cmt-replies", ".cmt-replies-state", ".cmt-replyto"]) {
  ok(`css: ${cls} 有定义`, has(src.css, cls));
}

console.log(`\n${checks - fails}/${checks} passed`);

if (fails) process.exit(1);
