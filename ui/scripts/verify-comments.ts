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
  main: read("electron/main.ts"),
  preload: read("electron/preload.cts"),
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

/** 从 opening `{` 起按花括号配平截出完整块（用于把断言钉进具体函数/分支，别让全文件别处命中冒充）。 */
function blockFrom(text: string, openAt: number): string {
  if (openAt < 0 || text[openAt] !== "{") return "";
  let depth = 0;

  for (let i = openAt; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}") {
      depth--;

      if (depth === 0) return text.slice(openAt, i + 1);
    }
  }

  return "";
}

/** 按函数头定位并截出函数体块（找不到返回空串，断言据此必红）。 */
function fnBlock(text: string, headerRx: RegExp): string {
  const m = headerRx.exec(text);

  if (!m) return "";
  const openAt = text.indexOf("{", m.index + m[0].length - 1);

  return blockFrom(text, openAt);
}

// ① Go：完整回复串接口与参数
ok("Go: GetReplyComments 调 GetReplyCommentList",
  re(src.content, /func \(m \*CommentModule\) GetReplyComments\(/) && has(src.content, "GetReplyCommentList"));

ok("Go: 回复参数含 RootCmId / PageNum（0 基）/ PageSize / RankType",
  ["RootCmId", "PageNum", "PageSize", "RankType"].every((k) => has(src.content, `Set("${k}"`)));

ok("Go: 续页同时带 SeqNo 游标与 LastRankScore=\"0\"（只带游标会重复第一页）",
  re(code(src.content), /lastSeqNo != ""[\s\S]{0,120}rankScore = "0"/)
  && has(src.content, `Set("LastRankScore", rankScore)`));

// 必须限定在具体函数体内：全文件找「SubComments 预览」注释会被恒真分支洗过。
const hotBody = fnBlock(src.content, /\bfunc\s+\([^)]*\)\s*GetHotComments\s*\(/);
const newBody = fnBlock(src.content, /\bfunc\s+\([^)]*\)\s*GetNewComments\s*\(/);

ok("Go: 列表接口的 SubComments 只当预览（实现不把预览冒充完整串）",
  !!hotBody && !!newBody
  && !has(code(hotBody), "SubComments")
  && !has(code(newBody), "SubComments")
  && has(src.content, "SubComments 只是**预览**"));

// 只看 handleCommentReplies 函数块：整文件里 a.call(false 有 5 处，全局正则会假绿。
const repliesHandler = fnBlock(src.handler, /\bfunc\s+\(a\s*\*App\)\s+handleCommentReplies\s*\(/);

ok("Go: handler 读 root_cm_id 且匿名可读", !!repliesHandler
  && has(repliesHandler, `Query().Get("root_cm_id")`)
  && re(code(repliesHandler), /a\.call\(false,/)
  && !re(code(repliesHandler), /a\.call\(true|a\.call2\(/));

ok("Go: /comment/replies 路由已注册", has(src.routes, `"GET /comment/replies"`));

// ② 数据层
ok("comments: 导出 fetchCommentReplies", has(src.comments, "export async function fetchCommentReplies"));

ok("comments: 请求走 /comment/replies + root_cm_id + last_seq 游标", has(src.comments, "`/comment/replies?${q.toString()}`")
  && has(src.comments, `root_cm_id: rootId`) && has(src.comments, `last_seq: lastSeq`));

ok("comments: 回复页复用 parsePage（CommentList.Comments）", re(code(src.comments), /fetchCommentReplies[\s\S]{0,320}parsePage\(/));

// total 兜底字段不能跨接口混用：TotalCmNum 是歌曲评论列表的全曲总数（回复接口恒为 0），
// 只有热评 / 最新才把它作为 CommentList.Total 缺失时的兜底；回复页只读 CommentList.Total。
ok("comments: 热评/最新才用顶层 TotalCmNum 兜底",
  (code(src.comments).match(/parsePage\(d, lastSeq, d\?\.TotalCmNum\)/g) || []).length === 2);

ok("comments: 回复页只读自己的 CommentList.Total，不借用 TotalCmNum",
  re(code(src.comments), /fetchCommentReplies[\s\S]{0,360}return parsePage\(d, lastSeq\);/)
  && !re(code(src.comments), /fetchCommentReplies[\s\S]{0,360}parsePage\([^)]*TotalCmNum/));

ok("comments: 计数接口只读 response.count，不借用 TotalCmNum",
  !re(code(src.comments), /function toCount[\s\S]{0,220}TotalCmNum/));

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

ok("dialog: 续页按回复接口首页 Total 判断（不信上游 HasMore、不拿评论列表 replyCnt 兜底）",
  re(code(src.dialog), /if \(res\.total > 0\) st\.total = res\.total/)
  && re(code(src.dialog), /st\.hasMore = added\.length > 0\s*&& \(st\.total > 0 \? sub\.length < st\.total/)
  && !re(code(src.dialog), /const total = res\.total > 0 \? res\.total : root\.replyCnt/));

ok("dialog: 回复续页走 st.seq 游标并回写 res.lastSeq",
  re(code(src.dialog), /fetchCommentReplies\(id, page, st\.seq\)/)
  && re(code(src.dialog), /st\.seq = res\.lastSeq \|\| st\.seq/));

ok("dialog: 同一评论在热评/最新两份副本同步回复串", has(src.dialog, "function itemsWithId")
  && re(code(src.dialog), /for \(const c of copies\) c\.sub = sub/));

const sendBody = fnBlock(code(src.dialog), /(?:async\s+)?function\s+send\s*\(/);
const targetAt = sendBody.indexOf("if (target) {");
const targetOpen = targetAt >= 0 ? sendBody.indexOf("{", targetAt) : -1;
const thenBlock = targetOpen >= 0 ? blockFrom(sendBody, targetOpen) : "";
const afterThenAt = targetOpen >= 0 && thenBlock ? targetOpen + thenBlock.length : -1;
const elseHead = afterThenAt >= 0 ? /^\s*else\s*\{/.exec(sendBody.slice(afterThenAt)) : null;

const elseBlock = elseHead && afterThenAt >= 0
  ? blockFrom(sendBody, afterThenAt + elseHead[0].length - 1)
  : "";

ok("dialog: 发回复不切「最新」（回复只挂在根评论下，target 分支内不能出现 tab 切换）",
  !!thenBlock && !!elseBlock
  && has(thenBlock, "c.replyCnt += 1")
  && !re(thenBlock, /\btab\s*=\s*["']new["']/)
  && /loadTab\(["']new["']/.test(elseBlock)
  && /tab\s*=\s*["']new["']/.test(elseBlock));

// XSS：评论内容是外部输入，所有渲染进 innerHTML 的字段都必须走 esc()。
const dialogCode = code(src.dialog);

const escapedSites = [
  "${esc(title)}", "${esc(artist)}", "${esc(album)}", "${esc(sourceLabel || \"在线歌曲\")}",
  "${esc(c.content)}", "${esc(c.nick)}", "${esc(c.replyTo)}", "${esc(st.error)}",
  `data-id="\${esc(c.id)}"`, `data-root="\${esc(rootId)}"`, `data-nick="\${esc(c.nick)}"`,
  `<b>@\${esc(nick)}</b>`, `<b>@\${esc(c.replyTo)}</b>`,
];

ok("dialog: esc() 转义 & < > \" ' 五个字符",
  re(dialogCode, /const esc =[\s\S]{0,220}"&amp;"[\s\S]{0,120}"&lt;"[\s\S]{0,120}"&gt;"[\s\S]{0,120}"&quot;"[\s\S]{0,120}"&#39;"/));

ok("dialog: 评论内容/昵称/回复/来源/错误文案都经 esc() 转义（XSS）",
  escapedSites.every((site) => has(dialogCode, site))
  && !re(dialogCode, /\$\{c\.(content|nick|replyTo)\}/)
  && !re(dialogCode, /\$\{(title|artist|album)\}/)
  && !re(dialogCode, /\$\{st\.error\}/)
  && !re(dialogCode, /\$\{nick\}/));

ok("comments: addComment 失败透出 VerifyUrl，并由 commentVerifyUrl 读取",
  has(code(src.comments), "err.verifyUrl = verifyUrl")
  && has(code(src.comments), "export function commentVerifyUrl"));

ok("dialog: 需验证码时展示「去验证」入口并交主进程打开",
  has(dialogCode, "commentVerifyUrl(e)")
  && has(dialogCode, "去验证")
  && has(dialogCode, "quaverCommentVerify")
  && re(src.main, /quaver:comment-verify-open[\s\S]{0,600}shell\.openExternal/)
  && re(src.main, /host !== "qq\.com" && !host\.endsWith\("\.qq\.com"\)/)
  && has(src.preload, `quaverCommentVerify`) && has(src.preload, `quaver:comment-verify-open`));

// CSS 与 DOM 对齐
for (const cls of [".cmt-replies", ".cmt-replies-state", ".cmt-replyto", ".cmt-verify", ".cmt-verify-open"]) {
  ok(`css: ${cls} 有定义`, has(src.css, cls));
}

console.log(`\n${checks - fails}/${checks} passed`);

if (fails) process.exit(1);
