// Quaver — Liino 后端接入的静态自检：读源码做正则断言（与 verify-mpv.ts 同一形态）。
//
// 它守的是「契约仍在」：
//   • main.ts 走 bootAudioEngine（二选一 init，Liino dlopen 失败必须回落 mpv）
//   • ipcMain.handle("quaver:audio") 全进程只注册一次（backend.ts 门面），引擎只实现命令；
//     运行时切换经门面的 { cmd: "backend" } 拆旧建新，两个引擎自己不许抢注册
//   • Liino 禁用 waitEvent（FFI 阻塞 = 冻窗）
//   • 渲染层按 backend 识别 liino，EQ/fake-audio 用 engineBacked 单一判断
//   • 打包把 libliino 带上（extraResources + asarUnpack）
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeFormatHint } from "../electron/audio/liino-runtime.ts";

const UI = join(dirname(fileURLToPath(import.meta.url)), "..");

let fails = 0;

const ok = (name: string, cond: boolean, note = "") => {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${note ? " — " + note : ""}`);

  if (!cond) fails++;
};

const src = (p: string) => readFileSync(join(UI, p), "utf8");

// —— 主进程接入 ——

const main = src("electron/main.ts");
const backend = src("electron/audio/backend.ts");
const engine = src("electron/audio/liino-engine.ts");
const runtime = src("electron/audio/liino-runtime.ts");
const stall = src("electron/audio/liino-stall.ts");
const pipeline = src("../vendor/Liino/pipeline.go");

ok("main.ts 从 backend.ts 引擎门面接入",
  /import \{[^}]*\bbootAudioEngine\b[^}]*\} from "\.\/audio\/backend\.ts"/.test(main)
    && /import \{[^}]*\bshutdownAudioEngine\b[^}]*\} from "\.\/audio\/backend\.ts"/.test(main));

ok("main.ts 不再直接 init 引擎", !/audioEngine\.init\(/.test(main));

ok("音频收尾走 shutdownAudioEngine（两处：信号 + will-quit）",
  (main.match(/shutdownAudioEngine\(\)/g) ?? []).length >= 2, `${(main.match(/shutdownAudioEngine\(\)/g) ?? []).length} 处`);

ok("外部进程账走 audioExternalPids", /audioExternalPids\(\)/.test(main));

ok("backend.ts：QUAVER_AUDIO_BACKEND 或启动快照=Liino 才进 Liino", /selectedBackend\(process\.env\.QUAVER_AUDIO_BACKEND \?\? boot\.backendPreference\)/.test(backend));

ok("backend.ts：dlopen 失败回落 mpv", /Liino 后端不可用，回落 mpv/.test(backend));

ok("backend.ts：init 前先 probe（dlopen 成功才算选中 Liino）", /await liinoEngine\.probe\(\)/.test(backend) && /liinoEngine\.init\(boot\)/.test(backend));

ok("quaver:audio 只有一个主人（backend.ts 门面注册）",
  /ipcMain\.handle\("quaver:audio"/.test(backend) && !/ipcMain\.handle\("quaver:audio"/.test(engine) && !/ipcMain\.handle\("quaver:audio"/.test(src("electron/audio/engine.ts")));

ok("backend.ts 按 backend 命令运行时换引擎", /cmd\.cmd === "backend"/.test(backend) && /switchAudioBackend\(/.test(backend));

ok("运行时切换以用户选择为准（env 只顶启动）",
  /active = await bootOne\(want, \{ \.\.\.boot, backendPreference: preference \}\)/.test(backend));

ok("Liino 引擎对齐 IPC 契约（命令面 onInvoke）", /async onInvoke\(cmd: CommandEnvelope\)/.test(engine));

ok("Liino 引擎广播同一事件通道（quaver:audio-event）", /wc\.send\("quaver:audio-event"/.test(engine));

ok("Liino 引擎禁用 waitEvent（FFI 阻塞 = 冻窗）",
  !/\.waitEvent\(/.test(engine));

ok("Liino 世代读 snapshot 的 gen（native JSON 字段名不是 generation）",
  /gen\?: number/.test(engine) && /snap\?\.gen \?\? snap\?\.generation/.test(engine));

ok("迟到的旧 stop 不能拆掉新流（native StopIf 按 track 世代守卫）",
  /func \(p \*Player\) StopIf\(gen uint64\) error/.test(src("../vendor/Liino/liino.go"))
    && /h\.player\.TrackGeneration\(\)/.test(src("../vendor/Liino/capi/capi.go"))
    && /h\.player\.StopIf\(gen\)/.test(src("../vendor/Liino/capi/capi.go")));

ok("淡出/阻塞期间的新 load 不能被旧 stop 重置（hardStopIf 二次校验）",
  /func \(p \*Player\) hardStopIf\(trackGen uint64\)/.test(src("../vendor/Liino/liino.go"))
    && /p\.pending = func\(\) \{ p\.hardStopIf\(gen\) \}/.test(src("../vendor/Liino/liino.go")));

ok("native 异步事件按产生它的世代发布（旧 loaded/ended 不冒充新流）",
  /func \(p \*Player\) publishFrom\(gen uint64, ev Event\) bool/.test(src("../vendor/Liino/liino.go"))
    && /p\.publishFrom\(gen, Event\{Kind: KindLoaded/.test(src("../vendor/Liino/pipeline.go"))
    && /p\.publishFrom\(gen, Event\{Kind: KindEnded/.test(src("../vendor/Liino/pipeline.go")));

ok("Liino 意外 closed 立刻报错，不留在 buffering 干等看门狗",
  /case "closed":/.test(engine) && /wasLive/.test(engine) && /Liino 音频流意外停止/.test(engine));

ok("Liino 事件轮询异常会被接住并重建会话（不把主进程带崩）",
  /nextEvent\(\)/.test(engine) && /Liino 事件轮询失败/.test(engine) && /this\.stopPolling\(\)/.test(engine));

ok("库解析认 QUAVER_LIINO 排障口", /QUAVER_LIINO/.test(runtime));

ok("开发态回落 vendor/Liino/build", /vendorBuildRoot/.test(engine) && /vendor\/Liino\/build/.test(engine));

ok("开发态 Windows 目录按 GOOS 映射（windows-*，不是 win32-*）",
  /goPlatformName\(/.test(runtime) && /platform === "win32" \? "windows" : platform/.test(runtime));

ok("Windows 解码顺序 WinRT → WMF（0/1）",
  /func \(backend\) Priority\(\) int \{ return 0 \}/.test(src("../vendor/Liino/decode/winrt/winrt.go"))
    && /func \(backend\) Priority\(\) int \{ return 1 \}/.test(src("../vendor/Liino/decode/wmf/wmf.go")));

ok("Windows HTTP Ogg 在系统 FFmpeg 可用时优先 ffgo（avoid WinRT cold-open/seek）",
  /func \(backend\) PriorityFor\(src decode\.Source\) int/.test(src("../vendor/Liino/decode/native/prefer_windows.go"))
    && /return -1/.test(src("../vendor/Liino/decode/native/prefer_windows.go"))
    && /backendsFor\(src\)/.test(src("../vendor/Liino/decode/decode.go")));

ok("WinRT 初始 seek 前先预热网络源（切回 FLAC 不再卡 5s/E_ABORT）",
  /func \(s \*stream\) warmUp\(\) error/.test(src("../vendor/Liino/decode/winrt/session.go"))
    && /if s\.warm \|\| !isNetworkURI\(s\.uri\)/.test(src("../vendor/Liino/decode/winrt/session.go"))
    && /if err := s\.warmUp\(\); err != nil/.test(src("../vendor/Liino/decode/winrt/session.go"))
    && /func isNetworkURI\(uri string\) bool/.test(src("../vendor/Liino/decode/winrt/session.go"))
    && /TestSeekBeforeFirstFrameOverHTTP/.test(src("../vendor/Liino/decode/winrt/winrt_test.go")));

ok("实时解码 buffering 按实际拉流恢复，短 seek 不闪转圈",
  /framesPulledSince/.test(src("../vendor/Liino/pipeline.go"))
    && /WAIT_DEBOUNCE_MS/.test(src("src/lib/transport.ts")));

// EQ 与音量同属「消费者侧」：环形缓冲能存 5s 已解码音频，放在它之前的参数改动
// 要等这段积压放完才听得到 —— 拖推子/开关 EQ 表现为「卡个几秒」。
ok("EQ 跑在环形缓冲之后（改 EQ / 开关即时生效，不等 5s 积压）",
  /p\.outEQ\.Process\(dst\[:n\*outCh\], outCh\)\s*\n\s*p\.outGain\.Process/.test(src("../vendor/Liino/pipeline.go"))
    && !/bq\.Process/.test(src("../vendor/Liino/dsp/pipeline.go"))
    && /TestPlayerReadAppliesEQToBufferedFrames/.test(src("../vendor/Liino/player_test.go")));

ok("EQ 改参数走原子发布，不抢 p.mu（音频回调与 UI 线程都不互相等）",
  /target atomic\.Pointer\[eqBands\]/.test(src("../vendor/Liino/dsp/eq.go"))
    && /func \(p \*Player\) SetEQ\(bands \[\]dsp\.Config\) error \{\s*\n\treturn p\.outEQ\.SetBands\(bands\)/.test(src("../vendor/Liino/liino.go")));

ok("真旁通两侧同时生效（EQ 搬走后 SetBypass 不能只旁通生产链）",
  /p\.outEQ\.SetBypass\(bypass\)/.test(src("../vendor/Liino/liino.go")));

ok("换曲 / seek / 换设备同时清 EQ 滤波记忆",
  (src("../vendor/Liino/liino.go").match(/p\.outEQ\.Reset\(\)/g) ?? []).length >= 5,
  `${(src("../vendor/Liino/liino.go").match(/p\.outEQ\.Reset\(\)/g) ?? []).length} 处`);

ok("Liino 自适应采样率从 create 配置直达 native（adaptive_rate）",
  /adaptive_rate: adaptiveRate/.test(engine) && /json:"adaptive_rate"/.test(src("../vendor/Liino/capi/capi.go")));

ok("自适应采样率只影响下一首（运行中不硬拆输出重时基）",
  /func \(p \*Player\) SetAdaptiveRate\(on bool\)/.test(src("../vendor/Liino/liino.go"))
    && /player\.setAdaptiveRate\(on\)/.test(engine));

ok("切声卡时钟可独立关闭，并在慢切换时自动回退",
  /func \(p \*Player\) SetSwitchDeviceRate\(on bool\)/.test(src("../vendor/Liino/liino.go"))
    && /rateSwitchLatchWindow\s*=\s*700\s*\*\s*time\.Millisecond/.test(pipeline)
    && /!p\.rateSwitchSlow/.test(pipeline)
    && /now\.Sub\(p\.outStart\) >= rateSwitchLatchWindow/.test(pipeline)
    && /p\.rateSwitchSlow = true/.test(pipeline)
    && /player\.setSwitchDeviceRate\(on\)/.test(engine));

// 626995e 起 detachOutputForRate 返回 (oldRate, retired, ok)：同函数内摘指针并 Stop+Close 失配会话，
// 调用方在 setStreamFormat（换管道时钟）之前先 detach，且 !ok（已被新 load 顶掉）直接返回。
const detachStart = pipeline.indexOf("func (p *Player) detachOutputForRate");
const detachEnd = detachStart >= 0 ? pipeline.indexOf("\n}", detachStart) : -1;
const detachBody = detachStart >= 0 && detachEnd > detachStart ? pipeline.slice(detachStart, detachEnd + 2) : "";
const detachStopIdx = detachBody.indexOf("_ = out.Stop()");
const detachCloseIdx = detachBody.indexOf("_ = out.Close()");
const detachRetIdx = detachBody.indexOf("return oldRate, true, true");

ok("PipeWire 输出按环形缓冲的时钟打开（换曲换采样率不送错帧）",
  /Format:\s+pcm\.Format\{SampleRate: rate, Channels: outCh\}/.test(pipeline)
    && /func \(p \*Player\) detachOutputForRate\(gen uint64, rate int\) \(oldRate int, retired, ok bool\)/.test(pipeline)
    && /p\.out = nil/.test(detachBody)
    && detachStopIdx > 0 && detachCloseIdx > detachStopIdx && detachRetIdx > detachCloseIdx
    && /oldRate, retired, ok := p\.detachOutputForRate\(gen, srcRate\)[\s\S]{0,120}if !ok \{[\s\S]{0,100}return[\s\S]{0,200}p\.setStreamFormat\(gen, srcCh, srcRate\)/.test(pipeline)
    && /oldRate, retired, ok := p\.detachOutputForRate\(gen, rate\)[\s\S]{0,220}if !ok \{[\s\S]{0,60}return[\s\S]{0,300}p\.setStreamFormat\(gen, ch, rate\)/.test(pipeline));

ok("PipeWire 自适应采样率给流节点带 node.rate（只靠 EnumFormat 图不会切时钟）",
  /add\("node\.rate"/.test(src("../vendor/Liino/third_party/purego-pipewire/internal/capi/properties.go"))
    && /props\.Rate = p\.config\.SampleRate/.test(src("../vendor/Liino/third_party/purego-pipewire/internal/core/player.go")));

ok("设置页在 Linux 提供固定 48 kHz / 跟随音源两档",
  /id="liino-rate-cards"/.test(src("src/views/settings.ts"))
    && /setAdaptiveRate\(v === "on"\)/.test(src("src/views/settings.ts")));

ok("初始 start_ms 未落地时 Liino 引擎补一次普通 seek（切档不回到 0）",
  /private maybeResume\(player: LiinoPlayer\)/.test(engine)
    && /this\.resumeAt = startAt > 1 \? startAt : 0/.test(engine)
    && /player\.seek\(Math\.round\(target \* 1000\)\)/.test(engine));

ok("初始 start= 未落地时 mpv 引擎补一次普通 seek",
  /private maybeResumeMpv\(mpv: MpvIpc \| null\)/.test(src("electron/audio/engine.ts"))
    && /"seek", target, "absolute"/.test(src("electron/audio/engine.ts")));

ok("容器提示：mime 优先 + 档位兜底（Ogg FLAC/7.1 走 ffgo）",
  decodeFormatHint("audio/ogg", "weiyun") === "ogg"
    && decodeFormatHint("application/octet-stream", "atmos71") === "ogg"
    && decodeFormatHint("", "640ogg") === "ogg"
    && decodeFormatHint("audio/flac", "master") === "flac"
    && decodeFormatHint("", "128") === "mp3");

ok("dev/app/build/typecheck:node 自动补齐 liino-node dist",
  (src("package.json").match(/node scripts\/ensure-liino-node\.ts/g) ?? []).length === 4
    && /scripts\/ensure-liino-node\.ts/.test(src("scripts/dev.ts"))
    && /scripts\/dev\.ts/.test(src("package.json")));

// —— 输出停摆看门狗（非暂停态 3s 无音频帧自动 reload 引擎）——

const reloadStart = engine.indexOf("private async reloadStalledPlayer(");
const reloadBody = reloadStart >= 0 ? engine.slice(reloadStart, engine.indexOf("  /**", reloadStart + 30)) : "";
const giveUpStart = engine.indexOf("private giveUpStalledPlayback(");
const giveUpBody = giveUpStart >= 0 ? engine.slice(giveUpStart, engine.indexOf("\n  }\n", giveUpStart)) : "";
const tickStart = engine.indexOf("  tick(): void {");
const tickBody = tickStart >= 0 ? engine.slice(tickStart, engine.indexOf("  private checkOutputStall", tickStart)) : "";

ok("停摆看门狗常量：3000ms 窗口 / 2000ms 宽限 / 最多 2 次自动 reload",
  /STALL_DETECT_TIMEOUT_MS = 3000/.test(stall)
    && /STALL_GRACE_MS = 2000/.test(stall)
    && /MAX_STALL_RELOADS = 2/.test(stall));

ok("停摆看门狗纯模块零 electron 依赖且支持注入 now 判定",
  !/from\s+["']electron["']/.test(stall) && /tick\(now: number, eligible: boolean, frames: number\)/.test(stall));

ok("看门狗复用 tick 的 clock() 帧数（不翻倍 FFI、不阻塞、仅触发读一次 buffered_ms）",
  /frames\?: number/.test(engine) && (tickBody.match(/\.clock\(\)/g) ?? []).length === 1
    && /this\.checkOutputStall\(player, clock\)/.test(tickBody)
    && !/\.waitEvent\(/.test(engine));

ok("reload 走 destroyPlayer + ensurePlayer + open（start_ms / auto_play / 容器提示 format）",
  /this\.generation = 0;\s*this\.destroyPlayer\(\)/.test(reloadBody)
    && /await this\.ensurePlayer\(\)/.test(reloadBody)
    && /player\.open\(url, \{[\s\S]{0,150}start_ms:[\s\S]{0,80}auto_play: true,[\s\S]{0,80}format: format \|\| undefined/.test(reloadBody));

ok("reload 后 generation 先归零再按新 snapshot 对齐，epoch 未变等守卫齐备",
  /this\.generation = 0;[\s\S]{0,200}player\.snapshot\(\)/.test(reloadBody)
    && /this\.epoch !== reloadEpoch/.test(reloadBody)
    && /this\.player !== player/.test(reloadBody)
    && /this\.st\.paused \|\| this\.st\.idle \|\| !this\.lastUrl/.test(reloadBody)
    && /this\.stallWatchdog\.finishReload\(\)/.test(reloadBody));

ok("reload 的 ensurePlayer 返回 null：无人接手时报 fatal（带 note）停手，不被静默吞掉",
  reloadBody.includes('if (!player) {\n        this.giveUpStalledPlayback(`重建音频会话失败：${this.note || "libliino 不可用"}；可按播放重试`);')
    && /this\.epoch !== reloadEpoch[\s\S]{0,120}return;[\s\S]{0,400}if \(!player\)/.test(reloadBody)
    && giveUpBody.includes("this.stallWatchdog.lockOut();"));


ok("容器提示记住 lastFormat，预算只在渲染层 load 与用户 play 清零",
  /this\.lastUrl = url;\s*this\.lastFormat = format;/.test(engine)
    && (engine.match(/this\.stallWatchdog\.resetBudget\(\)/g) ?? []).length === 2);

ok("预算用尽放弃：player.stop + 保留 pos/dur/lastUrl + pushState + fatal error",
  /player\.stop\(\)/.test(giveUpBody)
    && /paused: true, buffering: false, idle: true/.test(giveUpBody)
    && /this\.pushState\(true\)[\s\S]{0,200}this\.send\(\{ t: "error"[\s\S]{0,80}fatal: true \}\)/.test(giveUpBody)
    && !giveUpBody.includes('this.lastUrl = ""'));

// —— 渲染层识别 ——

const player = src("src/player.ts");
const transport = src("src/lib/transport.ts");
const playerErrStart = player.indexOf('      case "error": {');
const playerFatalStart = player.indexOf("        if (e.fatal) {", playerErrStart);

const playerFatalBlock = playerFatalStart >= 0
  ? player.slice(playerFatalStart, player.indexOf("\n        }", playerFatalStart))
  : "";

ok("fatal 错误链路：AudioEvent → transport → player 停手展示可读错误，不降档/不跳曲",
  /interface AudioEvent \{[\s\S]*?fatal\?: boolean;/.test(engine)
    && /\| \{ type: "error"; message\?: string; fatal\?: boolean \}/.test(transport)
    && /type: "error", message: String\(ev\.message \?\? ""\), fatal: ev\.fatal === true/.test(transport)
    && /if \(e\.fatal\)/.test(playerFatalBlock)
    && /this\.clearStartWatchdog\(\)/.test(playerFatalBlock)
    && /this\.loading = false/.test(playerFatalBlock)
    && /this\.error = message/.test(playerFatalBlock)
    && /this\.notify\(\)/.test(playerFatalBlock)
    && /return;/.test(playerFatalBlock)
    && !/handleStreamError|skipSong/.test(playerFatalBlock)
    && /void this\.handleStreamError\(/.test(player));

ok("package.json 提供 verify:liino-stall 脚本",
  /"verify:liino-stall": "node scripts\/verify-liino-stall\.ts"/.test(src("package.json")));

ok("player 识别 status.backend=liino", /st\.backend === "liino" \? "liino" : "mpv"/.test(player));

ok("ActiveBackend 含 liino 档", /export type ActiveBackend = "mpv" \| "mpv-compat" \| "liino" \| "web"/.test(player));

ok("PCM 兼容模式独占 mpv（Liino 无管道）", /this\.engineKind === "liino" \|\| pref !== "MPVCompat".*return "native"/.test(player.replace(/\n/g, " ")));

ok("engine transport 是唯一桥（Liino 复用同一命令面）", /const t = await createEngineTransport\(/.test(player) && /export type EngineBridge/.test(transport));

const eq = src("src/components/EqualizerDialog.ts");
const fake = src("src/fake-audio.ts");

ok("EQ 用 engineBacked 单一判断（mpv/兼容/Liino 都算原生）", /const isEngine = \(\) => player\.engineBacked/.test(eq));

ok("假音频镜像对 Liino 同样生效", /player\.engineBacked && !!player\.current/.test(fake));

const settings = src("src/views/settings.ts");

ok("设置页有 Liino 引擎行", /Liino 原生直出运行中/.test(settings));

ok("macOS 设置页把 Liino 标为实验性、其余平台标为默认",
  /isMac \? "Liino（实验性原生模式）" : "Liino（原生直出，默认）"/.test(settings));

ok("macOS 设置页把 MPV 标为默认", /isMac \? "原生直出（MPV，默认）" : "原生直出（MPV）"/.test(settings));

ok("macOS 默认后端为 MPV", /platform === "darwin" \? "MPV" : "Liino"/.test(src("electron/config.ts")));

ok("播放器说清 Liino 的边界（无 PCM 兼容拓扑）", /没有 MPV 的 PCM 兼容拓扑/.test(player));

// —— 打包 ——

const builder = src("../packages/electron-builder-base.yml");

ok("打包带上随包 libliino", /from:\s*build-res\/liino/.test(builder) && /to:\s*liino/.test(builder));

ok("libliino 解包出 asar（FFI 不能进asar 虚拟路径）", /asarUnpack/.test(builder) && /liino/.test(builder));

const ag = src("AGENTS.md");

ok("AGENTS.md 记录了后端开关与验证入口", /QUAVER_AUDIO_BACKEND=liino/.test(ag) && /probe-liino/.test(ag));

const prefs = src("src/lib/prefs.ts");

ok("播放偏好含 Liino 档", /export type DecodeBackend = "MPV" \| "MPVCompat" \| "Liino" \| "Blink"/.test(prefs));

ok("Liino 不可用时明确回落提示", /Liino 后端不可用，已回落 MPV/.test(src("src/player.ts")) && /Liino 后端不可用，已回落 MPV/.test(src("AGENTS.md")));

console.log(fails ? `\n${fails} 项失败` : "\nverify-liino: 全部通过");

process.exit(fails ? 1 : 0);
