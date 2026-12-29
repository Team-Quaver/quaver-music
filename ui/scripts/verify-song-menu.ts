// 歌曲名带副标题 / 右键菜单 / 搜索页插队 / 歌单写接口 / 会话存档 —— 源码级静态断言
//
// 为什么不起浏览器：本机跑 Chromium/Electron 会把宿主 OOM（见 AGENTS.md 与项目备注），
// 所以 UI 一律走「tsc --noEmit + vite build + 源码级静态断言」，检查
// **选择器 ↔ DOM 结构 ↔ JS 接线** 三边自洽，外加后端路由与前端调用路径对得上。
//
// 用法：node scripts/verify-song-menu.ts
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { viewsSource } from "./views-source.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(root, p), "utf8");

const src = {
  api: read("src/lib/api.ts"),
  songs: read("src/lib/songs.ts"),
  menu: read("src/components/SongMenu.ts"),
  playlists: read("src/lib/playlists.ts"),
  session: read("src/lib/session.ts"),
  player: read("src/player.ts"),
  views: viewsSource(),
  bar: read("src/components/PlayerBar.ts"),
  queue: read("src/components/QueuePanel.ts"),
  np: read("src/components/NowPlaying.ts"),
  mpris: read("src/mpris.ts"),
  css: read("src/style.css"),
  app: readFileSync(join(root, "..", "vendor", "Typhoeus-go", "server", "handlers_content.go"), "utf8"),
  appRoutes: readFileSync(join(root, "..", "vendor", "Typhoeus-go", "server", "app.go"), "utf8"),
};

let fails = 0;
let checks = 0;

function ok(name, cond, note = "") {
  checks++;

  if (cond) console.log(`PASS ${name}${note ? " — " + note : ""}`);
  else { fails++; console.log(`FAIL ${name}${note ? " — " + note : ""}`); }
}

const has = (hay, needle) => hay.includes(needle);
const re = (hay, rx) => rx.test(hay);

/** 去注释后再断言：否则「别再写回 XXX」这类注释会被当成违规代码 */
const noComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

// ============ 1. 歌曲名带副标题（title 优先 + subtitle 追加） ============
ok("api: 导出 songTitle/songSubtitle/stripEm", /export function songTitle|export const songSubtitle/.test(src.api)
  && has(src.api, "export const stripEm"));

ok("api: songTitle 优先 title 再退 name", /const title = stripEm\(s\?\.title\)\.trim\(\);\s*return title \|\| name;/.test(src.api));

ok("api: 分享链接走 QQ 音乐网页版", has(src.api, "https://y.qq.com/n/ryqq/songDetail/"));

ok("api: copyText 带 execCommand 回落", has(src.api, "execCommand(\"copy\")"));

ok("songs: 行标题用 songTitle + 追加 subtitle", re(src.songs, /esc\(songTitle\(s\)\)/) && re(src.songs, /class="rt-sub"/));

ok("songs: 不再直出 s.name 当标题", !re(src.songs, /class="rt"[^>]*>\$\{esc\(s\.name/));

ok("css: .row .rt-sub 有样式", has(src.css, ".row .rt-sub"));

for (const [name, file] of [["播放条", src.bar], ["队列面板", src.queue], ["正在播放页", src.np], ["MPRIS", src.mpris]]) {
  ok(`${name}: 展示名走 songTitle`, has(file, "songTitle("), "避免不同版本同名不可分辨");
}

// ============ 2. 右键菜单（含搜索页） ============
const MENU_LABELS = ["插队播放", "加入歌单", "从歌单删除", "跳转至", "歌手", "专辑", "同名搜索",
  "更多操作", "复制歌曲链接", "复制歌曲名称"];

for (const label of MENU_LABELS) ok(`菜单项「${label}」存在`, has(src.menu, `label: "${label}"`));

ok("菜单: 加入歌单子菜单含「加入到新歌单」（新建 + 加入一步完成）",
  has(src.menu, 'label: "加入到新歌单"') && has(src.menu, "createSonglist(name)")
  && has(src.menu, "showCreatePlaylistDialog") && has(src.menu, "addSongToSonglist(target, ctx.song)"));

ok("菜单: 歌曲行统一挂载（搜索结果同一组件同一行渲染）",
  has(src.songs, "bindSongMenu(row,") && has(src.menu, "export function bindSongMenu"));

ok("菜单: 右键 preventDefault（不弹系统菜单）", re(src.menu, /addEventListener\("contextmenu"[\s\S]{0,120}preventDefault\(\)/));

ok("菜单: 子菜单悬停展开 + 宽限收回", has(src.menu, "SUB_GRACE_MS") && has(src.menu, "pointerenter"));

ok("菜单: 关闭时机齐全（外部点击 / Esc / 滚动 / 尺寸·失焦·路由）",
  ["pointerdown", "keydown", "scroll", "resize", "blur", "hashchange"].every((k) => has(src.menu, `"${k}"`)));

ok("菜单: .ctx-menu 自己可滚（歌单多时不越出视口）—— 内部滚动不该被当成页面滚动",
  re(src.css, /\.ctx-menu \{[\s\S]{0,320}overflow-y: auto/));

ok("菜单: 位置钳制在视口内", has(src.menu, "VIEW_PAD") && re(src.menu, /clamp\(left, VIEW_PAD/));

ok("菜单: 歌单子菜单异步内容有竞态丢弃", has(src.menu, "subSeq") && has(src.menu, "seq !== subSeq"));

// 回归（实测踩到）：曾经用 `panels.length !== depth + 1 → return` 丢过期异步结果，
// 结果第一个子菜单一开，同层其它项就再也打不开 —— 换成「先收深层再挂自己」。
const menuCode = noComments(src.menu);

ok("菜单: 同层换项先收深层再展开", re(menuCode, /const cur = panels\[depth \+ 1\];[\s\S]{0,200}dropPanels\(depth \+ 1\);[\s\S]{0,80}const seq = \+\+subSeq;/)
  && !has(menuCode, "panels.length !== depth + 1"), "早期写法会锁死第二个子菜单");

ok("菜单: 同项重复悬停不重建（面板记住挂它的项）",
  has(src.menu, "cur.dataset.owner === btn.dataset.itemId") && has(src.menu, 'panel.dataset.owner = anchor?.dataset.itemId ?? "root"'));

ok("菜单: 指针移进子菜单不作废在飞请求（「载入中…」要能落成真实列表）",
  !/pointerleave"[\s\S]{0,240}invalidateSubs\(\)/.test(noComments(src.menu.split("if (it.sub) {")[1]?.split("} else {")[0] ?? "")));

ok("菜单: 加入歌单/从歌单删除走 playlists 数据层",
  has(src.menu, "addSongToSonglist") && has(src.menu, "removeSongFromSonglist"));

ok("菜单: 复制走 clipboard 封装", has(src.menu, "copyText("));

// 播放条封面右键菜单：与正在播放页的 ⋮ 同类，但复用歌曲行同一套自绘面板（openMenuAt）。
// 正在播放页的 `.np-menu` 是另一套 DOM，不在这里复用。
const coverMenuCode = noComments(src.menu.split("export function openPlayerCoverMenu")[1]?.split("export function openSongMenu")[0] ?? "");

for (const label of ["跳转歌手", "跳转专辑", "跳转至歌单", "加入歌单", "复制", "复制歌名", "同名搜索"]) {
  ok(`封面右键菜单项「${label}」存在`, has(src.menu, `label: "${label}"`) && (label !== "加入歌单" || has(coverMenuCode, `label: "${label}"`)));
}

ok("封面右键: 加入歌单复用歌曲行 playlistItems（不复制实现，共用 playlists 数据层）",
  re(coverMenuCode, /label: "加入歌单",\s*sub: \(\) => playlistItems\(\{ song,/)
  && !has(coverMenuCode, "createSonglist(") && !has(coverMenuCode, "addSongToSonglist(")
  && has(src.menu, "addSongToSonglist(target, ctx.song)") && has(src.menu, "addSongToSonglist(p, ctx.song)"));

ok("封面右键: 加入歌单对本地曲/微云直链隐藏（与歌曲行一致）",
  re(coverMenuCode, /if \(!local && !direct\) \{\s*items\.push\(\{ label: "加入歌单"/));

ok("封面右键: 打开菜单预热 loadMySonglists（对齐 openSongMenu）",
  re(coverMenuCode, /void loadMySonglists\(\)\.catch\(\(\) => \{\}\);[\s\S]{0,80}openMenuAt\(x, y, items, anchor\)/)
  && re(src.menu, /export function openSongMenu[\s\S]{0,300}void loadMySonglists\(\)\.catch\(\(\) => \{\}\);/));

ok("封面右键: 多歌手才展开子菜单（单歌手直接跳）",
  re(src.menu, /singers\.length === 1[\s\S]{0,500}label: "跳转歌手"[\s\S]{0,800}singers\.length > 1[\s\S]{0,240}sub: \(\) => artistItems\(song\)/));

ok("封面右键: 复用 openMenuAt（不自起面板）",
  re(src.menu, /export function openPlayerCoverMenu[\s\S]*?openMenuAt\(x, y, items, anchor\)/));

ok("封面右键: 跳转前收起正在播放页（铺满全窗的常驻层不收起会盖住目标页）",
  re(src.menu, /const jump = \(hash: string\) => \{\s*if \(player\.expanded\)[\s\S]{0,120}location\.hash = hash;/));

ok("播放条: 封面右键动态加载 SongMenu（不把菜单依赖钉进首屏闭包）",
  re(src.bar, /"contextmenu"[\s\S]{0,240}preventDefault\(\)[\s\S]{0,420}import\("\.\/SongMenu"\)[\s\S]{0,160}openPlayerCoverMenu/));

ok("正在播放页 ⋮: 含「跳转至歌单」（来源来自当前曲的 player.currentSource）",
  has(src.np, "player.currentSource")
  && re(noComments(src.np), /menuRow\("跳转至歌单", !src, \(\) => \{\s*if \(src\) location\.hash = src;/));

// 选择器 ↔ DOM：SongMenu 里出现的每个 ctx-/ct- 类名都要在 style.css 有定义
const menuClasses = new Set([...src.menu.matchAll(/"(ctx-[a-z-]+|ct-[a-z-]+)"/g)].map((m) => m[1]));

for (const c of menuClasses) ok(`css: .${c} 有定义`, has(src.css, `.${c}`), [...menuClasses].join(" "));

ok("css: 面板是 fixed 层（不受 .route transform/overflow 影响）",
  /\.ctx-layer \{[^}]*position: fixed[^}]*pointer-events: none/.test(src.css)
  && /\.ctx-menu \{[^}]*position: fixed/.test(src.css));

// 层级：菜单(80) 必须盖住队列面板(70)与正在播放页(50)，但不压过窗口按钮簇(90)
const zOf = (sel) => {
  const m = new RegExp(`${sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^{]*\\{[^}]*z-index:\\s*(\\d+)`).exec(src.css);

  return m ? Number(m[1]) : NaN;
};

const zMenu = zOf(".ctx-layer"), zQp = zOf(".queue-panel.float"), zNp = zOf(".np"), zWin = zOf(".winbtns");

ok("层级: 菜单 > 队列浮窗 > 正在播放页", zMenu > zQp && zQp > zNp, `menu=${zMenu} qp=${zQp} np=${zNp}`);

ok("层级: 菜单不盖窗口按钮簇", zMenu < zWin, `menu=${zMenu} winbtns=${zWin}`);

ok("css: 提示条 .toast / .toast.show 有样式", has(src.css, ".toast {") && has(src.css, ".toast.show"));

// ============ 3. 搜索页双击 = 立即插队播放（只带这一首，不清空队列） ============
// 双击 = 插到当前曲之后并**马上切过去**（打断当前曲，playNextNow）；其余搜索结果不入列，
// 队列原有内容不动。右键菜单「插队播放」仍是「排到下一首等着播」（enqueueNext）—— 两条语义分开。
const enqueueBody = (src.player.match(/enqueueNext\(song: Song\)(?:: boolean)? \{([\s\S]*?)\n  \}/) ?? [])[1] ?? "";

ok("player: 菜单插队插到当前曲之后（排在下一首）+ 记插入页来源",
  /this\.queue\.splice\(this\.index \+ 1, 0, song\);\s*this\.queueOrigins\.splice\(this\.index \+ 1, 0, location\.hash \|\| "#\/"\);\s*this\.notify\(\);/.test(noComments(enqueueBody)));

ok("player: 菜单插队不动指针、不切歌（队列空时才退化成起播）",
  !/this\.index \+=/.test(noComments(enqueueBody))
  && !/startCurrent/.test(noComments(enqueueBody))
  && /if \(this\.index < 0 \|\| !this\.queue\.length\) \{ this\.playList\(\[song\], 0\); return true; \}/.test(noComments(enqueueBody)));

const nowBody = (src.player.match(/playNextNow\(song: Song\)(?:: boolean)? \{([\s\S]*?)\n  \}/) ?? [])[1] ?? "";

ok("player: 立即插队插到当前曲之后并马上切歌（指针前移 + startCurrent）",
  /this\.queue\.splice\(this\.index \+ 1, 0, song\);\s*this\.index\+\+;/.test(noComments(nowBody))
  && /startCurrent/.test(noComments(nowBody)));

ok("player: 立即插队队列空时退化成单曲起播",
  /if \(this\.index < 0 \|\| !this\.queue\.length\) \{ this\.playList\(\[song\], 0\); return true; \}/.test(noComments(nowBody)));

ok("player: 立即播放会退出无限电台（显式换台优先于电台锁）",
  /this\.exitRadio\(\);[\s\S]{0,120}this\.queue\.splice\(this\.index \+ 1, 0, song\);/.test(noComments(nowBody)));

const playListBody = (src.player.match(/playList\(songs: Song\[\], i = 0, source\?: string \| null\) \{([\s\S]*?)\n  \}/) ?? [])[1] ?? "";

ok("player: 无 mid 条目被跳过时，选中下标按原列表重映射（网盘条目不让后一首错位）",
  /for \(const \[at, song\] of songs\.entries\(\)\) \{\s*if \(!song\?\.mid\) continue;\s*if \(at === i\) selected = queue\.length;\s*queue\.push\(song\);\s*\}/.test(noComments(playListBody))
  && /this\.index = selected >= 0 \? selected : Math\.max\(0, Math\.min\(i, queue\.length - 1\)\)/.test(noComments(playListBody)));

// 队列来源（封面右键「跳转至歌单」）：显式参数优先，未给时按调用时的路由捕获
ok("player: 建队记录来源页（显式优先 / 未给按当时路由捕获）",
  /this\.queueSource = source === undefined \? \(location\.hash \|\| "#\/"\) : source;/.test(noComments(playListBody)));

ok("player: 无限电台的来源是猜你喜欢页",
  re(src.player, /this\.queueSource = "#\/guess";/));

// 逐首来源：建队整列同源，插队曲各记各的插入页；「跳转至歌单」读 currentSource 而不是队列表来源，
// 否则从搜索/每日 30 首/别的歌单/本地/微云插进来的歌会被送回队列原来的歌单。
ok("player: 建队时逐首来源整列同源（与 queue 同下标）",
  has(src.player, "this.queueOrigins = queue.map(() => this.queueSource);"));

ok("player: 当前曲来源优先取逐首记录、缺失才退回队列表来源",
  re(src.player, /get currentSource\(\): string \| null \{\s*const own = this\.queueOrigins\[this\.index\];\s*return own \?\? this\.queueSource \?\? \(this\.radioOn \? "#\/guess" : null\);/));

ok("player: 插队/立即插队/删除/排序都同步维护逐首来源",
  has(src.player, "this.queueOrigins.splice(this.index + 1, 0, location.hash")
  && has(src.player, "this.queueOrigins.splice(this.index, 0, src)")
  && has(src.player, "this.queueOrigins.splice(i, 1)")
  && has(src.player, "const [o] = this.queueOrigins.splice(from, 1)"));

ok("session: 队列来源随存档往返（重启后仍能回去）",
  has(src.session, "source: sourceHash(snap.source)")
  && has(src.session, "source: sourceHash(jsonString(parsed.source))"));

ok("session: 逐首来源随存档往返（过滤/截断时保持与 queue 同下标）",
  has(src.session, "sources: keptOrigins")
  && has(src.session, "origin: sourceHash(snap.sources?.[i])")
  && has(src.session, "const sources = kept.map((i) => sourceHash(jsonString(rawSources[i], \"\")));"));

ok("来源展示名: 懒加载模块从 hash 推导（不把解析塞进首屏）",
  has(read("src/lib/queue-source.ts"), "export function queueSourceLabel")
  && has(src.menu, "queueSourceLabel("));

ok("views: 搜索页双击走立即插队（不是 playList 整列灌队，也不是排到下一首）",
  /renderSongRows\(box, list, \{ showAlbum: true, onPlay: \(s\) => playNowWithToast\(s\) \}\)/.test(src.views));

ok("菜单: 排队插队与搜索页立即插队分开（各自入口 + 回执）",
  has(src.menu, "export function enqueueNextWithToast") && has(src.menu, "player.enqueueNext(song)")
  && has(src.menu, "run: () => enqueueNextWithToast(song)")
  && has(src.menu, "export function playNowWithToast") && has(src.menu, "player.playNextNow(song)"));

// ============ 4. 歌单写入（加入歌单 / 从歌单删除） ============
ok("playlists: 自建歌单缓存 + 排除「我喜欢」(dirid=201)",
  has(src.playlists, "loadMySonglists") && has(src.playlists, "LOVED_DIRID = 201") && has(src.playlists, "Number(p?.dirid) !== LOVED_DIRID"));

ok("playlists: 写接口用 dirid 路径 + 带 tid + song_type 发读侧原值（转换收口在 Go SDK）",
  re(src.playlists, /postJson<\{ ok: boolean \}>\(`\/songlist\/\$\{target\.dirid\}\/songs`, \{ \.\.\.ref, tid: target\.id \|\| 0 \}\)/)
  && re(src.playlists, /song_type: Number\(song\.type \?\? 1\)/));

ok("playlists: 缺 song_id 时不静默失败", has(src.playlists, "缺少 song_id"));

// 文档（SonglistApi）口径：add/del 的 True 很宽容（歌已存在 / 歌本就不在，都算 True），
// 只有 80092 被压成 False = 确凿失败。把 false 当成功 = 「其实没写进去」却显示「已加入」。
ok("playlists: ok=false 必须抛错（80092 不当成功）",
  has(src.playlists, "function assertAccepted")
  && /assertAccepted\(r, "加入歌单"\)/.test(src.playlists)
  && /assertAccepted\(r, "从歌单删除"\)/.test(src.playlists));

ok("Go sidecar: POST /songlist/{dirid}/songs -> AddSongs",
  re(src.appRoutes, /"POST \/songlist\/\{dirid\}\/songs"/)
  && re(src.app, /handleSonglistAddSong[\s\S]{0,400}AddSongs\(dirid, body\.Tid,\s*\[\]modules\.SongRef\{\{SongID: body\.SongID, SongType: body\.SongType\}\}\)/));

ok("Go sidecar: DELETE /songlist/{dirid}/songs -> DelSongs",
  re(src.appRoutes, /"DELETE \/songlist\/\{dirid\}\/songs"/)
  && re(src.app, /handleSonglistDelSong[\s\S]{0,400}DelSongs\(dirid, body\.Tid/));

ok("Go sidecar: 写接口要求登录态（走 needLogin 的 call2）",
  re(src.app, /a\.call2\(\s*func\(\) \(bool, error\) \{\s*return a\.songlist\.AddSongs/));

// 视图接线：歌单页提供 dirid/tid/removable，删除后计数 -1 且行淡出
ok("views: 歌单页把 dirid/tid/removable 交给行", re(src.views, /const playlistCtx = \{\s*dirid: Number\(info\?\.dirid \?\? 0\),\s*tid: Number\(info\?\.id \?\? 0\),/)
  && has(src.views, "removable: own") && has(src.views, "playlist: playlistCtx"));

ok("views: 只有自有歌单才 removable", re(src.views, /Number\(info\?\.creator\?\.musicid\) === myId/));

ok("views: 删除后计数 -1（并从原序里摘掉，见 verify-playlist-tools）",
  re(src.views, /onRemoved: \(song\) => \{[\s\S]{0,460}if \(songCount > 0\) songCount--;/));

ok("songs: 删除成功后行淡出移除", re(src.songs, /onRemoved: \(\) => \{[\s\S]{0,160}classList\.add\("leaving"\)/));

// ============ 5. 退出保留队列与进度 ============
ok("session: 独立存档键 + 队列上限",
  re(src.session, /const KEY = "quaver\.session\.v1"/) && has(src.session, "MAX_QUEUE = 500"));

const slimBody = src.session.split("function slim")[1]?.split("export function saveSession")[0] ?? "";

ok("session: 瘦身掉不必要的大字段（vs/vi/vf/pay 不进存档）",
  !/\bvs:|\bvi:|\bvf:|\bpay:/.test(slimBody));

ok("session: 但 file.media_mid 必须留（高档位取链用它，常与 mid 不同）",
  /media_mid: mediaMid/.test(slimBody));

ok("session: 读档做结构校验（脏数据不炸启动）",
  re(src.session, /export function loadSession[\s\S]{0,500}JSON\.parse\(raw\)/) && has(src.session, "const mid = jsonString(value.mid);"));

ok("player: 启动还原在 backendInit 之后", re(src.player, /this\.backendInit\.then\(\(\) => this\.restoreSession\(\)\)/));

ok("player: 还原是「挂流不自动播」", re(src.player, /await this\.startCurrent\(snap\.position, false\)/));

ok("player: 用户先动手就放弃还原（用户意图优先）",
  re(src.player, /if \(!snap \|\| this\.queue\.length \|\| this\.index >= 0\) \{ this\.sessionReady = true; return; \}/));

ok("player: 存档闸门 — 还原完成前不写盘（防空队列覆盖存档）",
  re(src.player, /scheduleSessionSave\(\) \{\s*if \(!this\.sessionReady \|\| this\.sessionDiscard\) return;/));

ok("player: notify 触发节流存档", /private notify\(\) \{[^}]*\}[\s\S]{0,200}this\.scheduleSessionSave\(\);/.test(src.player)
  || /private notify\(\) \{[^\n]*\n[^\n]*\n\s*this\.scheduleSessionSave\(\);/.test(src.player));

ok("player: 关窗/切后台立刻补落一次",
  re(src.player, /addEventListener\("pagehide", \(\) => this\.saveSessionNow\(\)\)/)
  && re(src.player, /visibilityState === "hidden"\) this\.saveSessionNow\(\)/));

ok("player: 流未就绪时保住还原点（不被 0 覆盖）", re(src.player, /posForSave\(\)[\s\S]{0,200}return this\.savedPos \|\| p;/));

// ============ 6. 回归：行的既有交互不能被菜单改动带走 ============
ok("回归: 双击播放仍走 hooks.onPlay（序号/列表以当时 DOM 为准，删除重排后不错位）",
  // 窗口从 420 放宽到 600：dblclick 改成容器级委托（每容器一套监听，行不再各挂闭包），
  // 「取事件目标 → 归到行 → 查 keyMap」这几行是委托固有的前置，语义断言一个字没减。
  re(src.songs, /"dblclick"[\s\S]{0,600}hooks\.onPlay\?\.\(s, rows\.indexOf\(row\), all\)/));

ok("回归: 红心按钮仍先乐观改态再写接口", re(src.songs, /player\.toggleLove\(s\)[\s\S]{0,120}paintLove\(btn/));

ok("回归: 单击仍选中 + 预加载", re(src.songs, /player\.prefetchSong\(s\);/) && has(src.songs, "classList.add(\"sel\")"));

ok("回归: 歌手/专辑行内链仍在", re(src.songs, /dataset\.link!;[\s\S]{0,400}location\.hash = `#\/\$\{kind\}/));

// ============ 7. 滚动收起：只认「会把菜单甩脱位置」的那一种 ============
// 曾经写成「凡是滚动就收」→ 菜单刚开就闪没（.np 常驻布局，歌词每换一行 smooth 滚动连发 scroll）。
ok("菜单: 锚点被记下来（滚动判据要用它）",
  has(src.menu, "let anchorEl: HTMLElement | null = null;") && has(src.menu, "anchorEl = anchor ?? null;"));

ok("菜单: bindSongMenu 把行作为锚点传给 openSongMenu",
  re(src.menu, /openSongMenu\(e\.clientX, e\.clientY, get\(\), row\)/));

ok("菜单: 关闭时清锚点", re(src.menu, /anchorEl = null;\s*bindGlobal\(false\)/));

ok("菜单: 文档/窗口滚动才收（target = document / html / body）",
  re(src.menu, /t === document \|\| t === document\.documentElement \|\| t === document\.body\)\s*\{\s*closeMenu\(\);/));

ok("菜单: 锚点所在的可滚祖先滚了才收（.route 这条）",
  re(src.menu, /anchorEl && t instanceof Element && \(t === anchorEl \|\| t\.contains\(anchorEl\)\)\) closeMenu\(\)/));

ok("菜单: 不相干的容器自己滚**不收**（旧写法是 layer.contains → 一律收，就是 bug 本体）",
  !has(src.menu, "if (layer && e.target instanceof Node && layer.contains(e.target)) return;"));

ok("菜单: 这条踩坑经过写进了注释（后人别改回去）",
  has(src.menu, "smooth") && has(src.menu, "np") && has(src.menu, "revealCurrent"));

console.log(`\n${checks - fails}/${checks} passed${fails ? ` — ${fails} FAILED` : ""}`);

process.exit(fails ? 1 : 0);
