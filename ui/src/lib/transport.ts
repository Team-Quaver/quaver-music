// Quaver — 播放传输层抽象（渲染侧）。
// 两条实现：
//   WebTransport     —— 包一个 HTMLAudioElement（浏览器/dev/无原生引擎时的兜底，行为与旧管线一致）
//   EngineTransport  —— 主进程 mpv 引擎（native=mpv 直接出声；pcm=mpv 解码、renderer 出声）
// 位置/时长/播放态/缓冲的真相在传输实现里；曲目/队列/循环/随机仍是 player.ts 的职责。
//
// 时间轴诚实性：
//   native —— 引擎按 ~4Hz 推位置快照，渲染层外推插值；外推有闸（0.35s 上限/两帧不动冻结）。
//   pcm    —— 位置来自 renderer 实际消费的 PCM 样本，不能信 mpv `ao_pcm` 的预写时间戳。
import { getEqualizerState, getFadeMs } from "./prefs";
import type { EqState } from "../../electron/audio/eq-config.ts";
import type { AudioCommand } from "../../electron/bridge-types.ts";
import { isJsonObject, type JsonValue } from "./json-value";

export type TransportKind = "engine" | "web";

export interface AudioDeviceInfo {
  id: string;
  desc: string;
}

export type TransportEvent =
  | { type: "time" } // 位置变化（timeupdate 等价物）
  | { type: "duration" } // 时长/元数据就绪（durationchange/loadedmetadata 等价物）
  | { type: "play" }
  | { type: "pause" }
  | { type: "waiting" } // 需要缓冲（含 stalled）
  | { type: "playing" } // 真正出声（起播/缓冲恢复）
  | { type: "canplay" }
  | { type: "ending" } // PCM EOF 已到，但本地队列还有尾音（跨曲重叠窗口）
  | { type: "ended" }
  | { type: "error"; message?: string; fatal?: boolean };

export interface Transport {
  readonly kind: TransportKind;
  /** engine 传输的输出拓扑；web 传输没有这个字段。 */
  readonly mode?: EngineMode;
  /** 已挂流 URL（'' = 空，播放器据此走重试语义） */
  readonly src: string;
  /** 当前位置（秒）；engine 实现为外推时钟 */
  readonly position: number;
  /** 时长（秒）；未知为 0 */
  readonly duration: number;
  /** 无媒体或暂停时为 true */
  readonly paused: boolean;
  /** 播放中但还没真出声（起播预缓冲 / 网络卡顿）。歌词时钟据此停走，别自己往下跑。 */
  readonly buffering: boolean;
  /** 换曲预置：取流/解析可能卡好几秒，先把播放头钉到即将起播的位置并挡住旧流迟到的
   *  状态 —— 否则新曲歌词会拿上一首的位置当进度，直接滚到末尾。load() 落地后解除。 */
  prepare?(sec: number): void;
  /** pcm 兼容模式的分析节点；web/native 没有。 */
  readonly pcmAnalyser?: () => AnalyserNode | null;
  /** 结束一轮 seek（进度条拖拽抬手）。 */
  seekSettled?(): void;
  /** mime/tier = 解码器容器提示（引擎侧决定 Ogg/FLAC 走哪个后端）。 */
  load(url: string, opts?: { paused?: boolean; startAt?: number; mime?: string; tier?: string }): Promise<void>;
  play(): Promise<void>;
  pause(): void;
  stop(): void;
  /** `immediate` = 用户明确跳转（如点歌词）：兼容模式跳过淡出/淡入等待。 */
  seek(sec: number, opts?: { immediate?: boolean }): void;
  /** 音量统一入口：0..1 + 静音（两条传输各自映射） */
  setVolume(vol: number, muted: boolean): void;
  listDevices?(): Promise<{ current: string; devices: AudioDeviceInfo[] }>;
  setDevice?(id: string): Promise<void>;
  /** 淡入淡出时长（ms）；引擎后端才支持 */
  setFade?(inMs: number, outMs: number): Promise<void>;
  /** Quark EQ；只有 mpv 引擎传输支持，浏览器 <audio> 没有对应实现。 */
  setEqualizer?(state: EqState): Promise<void>;
  onEvent(cb: (e: TransportEvent) => void): () => void;
  /** 退订底层事件、关闭私有 AudioContext/定时器；热切换 transport 时必须调用。 */
  dispose?(): void;
}

// —— WebTransport：HTMLAudioElement 直包 ————————————————————————————

export class WebTransport implements Transport {
  readonly kind = "web" as const;
  readonly audio = new Audio();
  private listeners = new Set<(e: TransportEvent) => void>();
  /** 换曲预置位置（见 Transport.prepare）；媒体真的给出时间后再交还 currentTime。 */
  private pendingStart: number | null = null;

  constructor() {
    this.audio.preload = "auto";
    const a = this.audio;
    const emit = (e: TransportEvent) => this.emit(e);
    // 媒体时钟真的报数 = 新流已在走，预置位置退场，之后一律听 <audio> 的
    a.addEventListener("timeupdate", () => { this.pendingStart = null; emit({ type: "time" }); });
    a.addEventListener("durationchange", () => emit({ type: "duration" }));
    a.addEventListener("loadedmetadata", () => emit({ type: "duration" }));
    a.addEventListener("play", () => emit({ type: "play" }));
    a.addEventListener("pause", () => emit({ type: "pause" }));
    a.addEventListener("ended", () => emit({ type: "ended" }));
    a.addEventListener("waiting", () => emit({ type: "waiting" }));
    a.addEventListener("playing", () => emit({ type: "playing" }));
    a.addEventListener("canplay", () => emit({ type: "canplay" }));
    // stalled 单独处理：仅播放中才算「需要缓冲」，静默期不误报加载指示
    a.addEventListener("stalled", () => { if (!a.paused && a.src) emit({ type: "waiting" }); });
    a.addEventListener("error", () => emit({ type: "error" }));
    // src 加载/解码失败（含 token 过期、上游断流）→ 可重试错误态（默认文案由 player 决定）
  }

  private emit(e: TransportEvent) {
    for (const fn of [...this.listeners]) { try { fn(e); } catch (err) { console.warn(err); } }
  }

  onEvent(cb: (e: TransportEvent) => void) {
    this.listeners.add(cb);

    return () => { this.listeners.delete(cb); };
  }

  get src() { return this.audio.src; }
  get position() { return this.pendingStart ?? (this.audio.currentTime || 0); }
  get duration() { return isFinite(this.audio.duration) ? this.audio.duration : 0; }
  get paused() { return this.audio.paused; }
  get buffering() { return !this.audio.paused && this.audio.readyState < 3; } // < HAVE_FUTURE_DATA

  prepare(sec: number) { this.pendingStart = Math.max(0, sec); }

  async load(url: string, _opts?: { paused?: boolean; startAt?: number; mime?: string; tier?: string }) {
    // src 赋值本身就会触发媒体 load 算法，绝不能再补 load()——
    // 双 load 会把随后的 play() 以 AbortError 打断。暂停态由调用方决定是否 play()（赋 src 不会出声）。
    this.audio.src = url;
  }

  async play() {
    // AbortError（被新 load 打断）原样上抛：player.startCurrent 持有轮次令牌，由它决定重试还是放弃
    await this.audio.play();
  }

  pause() {
    try { this.audio.pause(); } catch { /* noop */ }
  }

  stop() {
    // 断开旧流下载（token 中继无 Range 请求即停）；load() 让旧 play() promise 以 AbortError 结束
    this.pendingStart = null;

    try { this.audio.pause(); } catch { /* noop */ }

    this.audio.removeAttribute("src");

    try { this.audio.load(); } catch { /* noop */ }
  }

  seek(sec: number) {
    const at = Math.max(0, sec);

    // 取流中拖动进度：预置位置跟着走（否则歌词/进度条还停在加载起点）
    if (this.pendingStart !== null) this.pendingStart = at;

    try { this.audio.currentTime = at; } catch { /* 无媒体时抛 InvalidStateError，忽略 */ }
  }

  setVolume(vol: number, muted: boolean) {
    // 统一走 volume，避免 muted/volume 双通道状态不一致
    this.audio.volume = muted ? 0 : vol;
    this.audio.muted = false;
  }
}

// —— EngineTransport：主进程 mpv 引擎 ————————————————————————————

export type EngineBridge = {
  invoke(cmd: AudioCommand): Promise<any>;
  onEvent(cb: (ev: JsonValue) => void): () => void;
};

/** pcm 兼容模式的渲染钩子：native 版 EngineTransport 恒为 null，
 *  真正的实现（PcmController：EQ / 跨曲淡出 / 世代管理）住在动态加载的 pcm-sink 块里。 */
export interface PcmHooks {
  /** state 广播里的权威位置（pcm 模式下 mpv 的时间戳不可信） */
  position(): number;
  /** 暂停态翻转：淡出走完再挂起渲染，恢复时立刻 resume */
  onPaused(paused: boolean): void;
  /** 引擎推来的 PCM 事件（pcm / pcm-gain / pcm-eq / pcm-eof），内部按世代丢弃旧会话尾巴 */
  feed(ev: any): void;
  /** 新流：清掉上一代 sink（旧曲独立淡出），建新一代并钉住时间轴 */
  load(epoch: number, startAt: number, paused: boolean): void;
  /** seek / 窗口接管：在途淡出全停，时间轴钉到 pos */
  reset(pos: number): void;
  /** 用户明确跳转：清掉旧尾巴并立刻恢复消费，不等下次淡入。 */
  resetNow(pos: number): void;
  resume(): void;
  /** 延迟淡出后停（transport.stop 的口径） */
  stop(): void;
  /** 立即停（mpv dead） */
  kill(): void;
  setGain(v: number): void;
  setEq(state: EqState): void;
  destroy(): void;
}

export type EngineMode = "native" | "pcm";

declare global {
  interface Window {
    quaverAudio?: EngineBridge;
  }
}

/** 外推单帧上限：引擎事件断供时进度最多再走 0.35s 就冻结（防时钟跳变甩飞进度条） */
const EXTRAP_CAP_SEC = 0.35;

/** 短 seek 抖动不该闪 loading：持续缓冲超过这个时长才报 waiting/停歌词。 */
const WAIT_DEBOUNCE_MS = 180;

/** 页面级客户端标识：同一页面的所有 transport 共用一个（后端热切会重建 transport），
 *  页面 reload / 窗口重建时换新值。主进程引擎据此区分「同一页面的迟到旧命令」与
 *  「新页面」：后者从 1 重新计数世代，不能按「更小 = 更旧」丢掉。 */
const PAGE_CLIENT = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/** 页面级单调世代，跨 transport 共享。新建 transport 的 pcmEpoch 从 0 起算；
 *  若各自 `++`，同页面内会撞回已用过的值 —— 迟到的旧 load 反而「更新」，
 *  或者引擎把新 transport 的第一条 load 当成旧命令丢掉（切回 mpv 后一直转圈）。
 *  floor 是 transport 自己已知的世代（pcm 模式会从引擎对齐），保证不回退。 */
let pageEpoch = 0;

function nextEpoch(floor: number): number {
  pageEpoch = Math.max(pageEpoch, floor) + 1;

  return pageEpoch;
}

export class EngineTransport implements Transport {
  readonly kind = "engine" as const;
  readonly mode: EngineMode;
  private bridge: EngineBridge;
  private listeners = new Set<(e: TransportEvent) => void>();
  protected st = { pos: 0, dur: 0, paused: true, buffering: false, idle: true };
  private posAt = 0; // 最近一次位置采样时刻（performance.now）
  private frozen = 0; // 播放中位置连续不动的采样数（≥2 → 冻结外推）
  /** 换曲预置位置（见 Transport.prepare）：非 null 期间旧流的 state 一律不采信。 */
  private pendingStart: number | null = null;
  private pendingToken = 0; // 连续换曲时只有最后那轮 prepare 能被它的 load 解除
  protected loadedUrl = "";
  protected offEngine: () => void;
  protected modeReady: Promise<any>;
  protected pcmEpoch = 0;
  private seekInFlight = false;
  private pendingSeek: { at: number; immediate: boolean } | null = null;
  private waitTimer: ReturnType<typeof setTimeout> | null = null;
  private stalled = false; // 去抖后的缓冲态：真正的卡顿才停歌词/亮转圈
  /** pcm 兼容模式的渲染钩子（由动态加载的 PcmEngineTransport 挂上；native 恒为 null）。
   *  子类构造是同步完成的，IPC 事件不可能在 hook 挂上前送达 —— 不需要缓冲。 */
  protected pcmHook: PcmHooks | null = null;

  constructor(bridge: EngineBridge, opts: { mode?: EngineMode } = {}) {
    this.bridge = bridge;
    this.mode = opts.mode ?? "native";

    this.offEngine = bridge.onEvent((ev) => this.onEngineEvent(ev));
    // mode 必须在 load 之前落地：引擎会按它决定 mpv 是直接开设备还是写 PCM 管道。
    this.modeReady = this.invoke({ cmd: "mode", mode: this.mode }).then((r) => {
      // 窗口重建 / 后端热切时，主进程的 PCM 世代可能已经往前走；新 renderer
      // 必须接上同一个 epoch，否则第一块 PCM 就被当成旧会话丢掉。
      const epoch = Number(r?.epoch);

      if (this.mode === "pcm" && Number.isFinite(epoch) && epoch >= 0) {
        this.pcmEpoch = epoch;
        pageEpoch = Math.max(pageEpoch, epoch);
      }

      return r;
    }).catch(() => null);

    if (this.mode === "pcm") {
      void this.modeReady.then(() => this.invoke({ cmd: "pcm-ready" })).catch(() => {});
    }

    // 淡入淡出 / EQ 只对 engine 生效；先下发，真正拉起 mpv 时由 ensureStarted 套用。
    // （renderer 侧 EQ 滤波链由 PcmEngineTransport 建新 sink 时套用。）
    const f = getFadeMs();
    void this.invoke({ cmd: "fade", inMs: f.inMs, outMs: f.outMs }).catch(() => {});
    void this.invoke({ cmd: "eq", state: getEqualizerState() }).catch(() => {});
  }

  protected emit(e: TransportEvent) {
    for (const fn of [...this.listeners]) { try { fn(e); } catch (err) { console.warn(err); } }
  }

  onEvent(cb: (e: TransportEvent) => void) {
    this.listeners.add(cb);

    return () => { this.listeners.delete(cb); };
  }

  private onEngineEvent(ev: JsonValue) {
    if (!isJsonObject(ev)) return;

    switch (ev.t) {
      case "state": {
        // 新曲还在取流/等待安装：引擎此刻报的是上一首（stop 的暂停快照、淡出尾巴）。
        // 采信它就会把旧位置当新曲进度 —— 歌词直接滚到末尾，音量/进度条也跟着回跳。
        if (this.pendingStart !== null) return;

        const prev = { ...this.st };
        this.st = {
          pos: this.pcmHook ? this.pcmHook.position() : Number(ev.pos) || 0,
          dur: Number(ev.dur) || 0,
          paused: !!ev.paused,
          buffering: !!ev.buffering,
          idle: !!ev.idle,
        };

        this.pcmHook?.onPaused(this.st.paused);

        // 冻结检测：播放中位置两帧不动 → 停止外推（引擎卡住/谎报时时间轴冻结而非漂移）
        if (!this.st.paused && !this.st.idle && !this.st.buffering) {
          this.frozen = Math.abs(this.st.pos - prev.pos) < 0.001 ? this.frozen + 1 : 0;
        } else this.frozen = 0;
        this.posAt = performance.now();

        if (this.st.dur !== prev.dur) this.emit({ type: "duration" });

        if (this.st.paused !== prev.paused) this.emit(this.st.paused ? { type: "pause" } : { type: "play" });

        let recovered = false;

        if (this.st.buffering && !prev.buffering) {
          this.armWait();
        } else if (!this.st.buffering) {
          this.clearWaitTimer();

          recovered = this.stalled;
          this.stalled = false;
        }

        // 缓冲恢复，或从 idle/暂停进入出声状态 → playing（起播后 loading 指示靠它熄灭）
        const started = !this.st.paused && !this.st.idle && !this.st.buffering && (prev.idle || prev.paused || prev.buffering);

        if (recovered || started) this.emit({ type: "playing" });

        if (this.st.pos !== prev.pos) this.emit({ type: "time" });

        return;
      }

      case "pcm":
      case "pcm-gain":
      case "pcm-eq":
      case "pcm-eof":
        this.pcmHook?.feed(ev);

        return;
      case "ended":
        // pcm 模式的 ended 由 PcmSink 在缓冲真正播完后发出；引擎侧只发 pcm-eof。
        if (!this.pcmHook) this.emit({ type: "ended" });

        return;
      case "loaded":
        // loadfile 是异步下发的；mpv 的 file-loaded 才是「这个文件真的能播」。
        // 对渲染层映射成 canplay：结束 loading 转圈，但曲末/播放态仍由 state 驱动。
        if (ev.epoch !== undefined && Number(ev.epoch) !== this.pcmEpoch) return;
        this.emit({ type: "canplay" });

        return;
      case "error":
        this.emit({ type: "error", message: String(ev.message ?? ""), fatal: ev.fatal === true });

        return;
      case "dead":
        // mpv 退出：冻结时间轴并报错；下一次 load 会自动重拉 mpv（重试语义交给播放器）
        this.clearWaitTimer();
        this.stalled = false;
        this.pcmHook?.kill();
        this.st = { pos: this.st.pos, dur: this.st.dur, paused: true, buffering: false, idle: true };
        this.emit({ type: "error", message: String(ev.message ?? "mpv 进程退出") });

        return;
    }
  }

  private clearWaitTimer(): void {
    if (this.waitTimer === null) return;
    clearTimeout(this.waitTimer);
    this.waitTimer = null;
  }

  /** 起播/seek 的短暂 rebuffer 不报 waiting；持续超过去抖窗口才算真卡顿。 */
  private armWait(): void {
    if (this.waitTimer !== null || this.stalled) return;
    this.waitTimer = setTimeout(() => {
      this.waitTimer = null;

      if (!this.st.buffering || this.st.paused || this.st.idle) return;
      this.stalled = true;
      this.emit({ type: "waiting" });
    }, WAIT_DEBOUNCE_MS);
  }

  get src() { return this.loadedUrl; }
  get paused() { return this.st.paused || this.st.idle; }
  get duration() { return this.st.dur; }
  get buffering() { return this.stalled; }

  /** 换曲预置：立刻把播放头钉到目标位置，并冻结旧流的外推时钟。
   *  取流（QQ resolve / token）与 loadfile 安装都可能卡数秒，这段时间界面已经切到新曲，
   *  播放头必须同样站到新曲起点 —— 而不是继续报上一首唱到哪。 */
  prepare(sec: number) {
    this.clearWaitTimer();
    this.stalled = false;
    this.pendingStart = Math.max(0, sec);
    this.pendingToken++;
    const wasPaused = this.paused;

    this.st = { pos: this.pendingStart, dur: 0, paused: true, buffering: true, idle: false };
    this.posAt = performance.now();
    this.frozen = 0;

    if (!wasPaused) this.emit({ type: "pause" });
    this.emit({ type: "time" });
  }

  get position() {
    if (this.pendingStart !== null) return this.pendingStart;

    if (this.pcmHook) {
      const p = this.pcmHook.position();

      return this.st.dur > 0 ? Math.min(p, this.st.dur) : p;
    }

    if (this.paused || this.st.buffering || this.frozen >= 2) return this.st.pos;
    const dt = (performance.now() - this.posAt) / 1000;
    const p = this.st.pos + Math.min(Math.max(dt, 0), EXTRAP_CAP_SEC);

    return this.st.dur > 0 ? Math.min(p, this.st.dur) : p;
  }

  /** 引擎播放快照（引擎侧 snapshot 命令）：CSD/SSD 重建窗口后的新页面据此接管。
   *  running=false / 引擎不在 = 问卷失败均返回 null，调用方走常规还原。 */
  async snapshot(): Promise<{ running: boolean; url: string; pos: number; dur: number; paused: boolean; buffering: boolean; idle: boolean } | null> {
    try {
      const r = await this.invoke({ cmd: "snapshot" });

      if (!r?.ok || !r.running || !r.url || r.idle) return null;

      return {
        running: true,
        url: String(r.url),
        pos: Number(r.pos) || 0,
        dur: Number(r.dur) || 0,
        paused: !!r.paused,
        buffering: !!r.buffering,
        idle: !!r.idle,
      };
    } catch { return null; }
  }

  /** 接管引擎里正在进行的播放（窗口重建后的新页面）：不重新取链挂流（load 会 replace
   *  掉正在放的歌），只把引擎的真实状态灌进本地外推时钟，src 记为引擎现挂的流。
   *  此后引擎的 4Hz state 广播照常驱动进度/歌词。 */
  adopt(url: string, s: { pos: number; dur: number; paused: boolean; buffering: boolean; idle: boolean }) {
    this.loadedUrl = url;
    this.pendingStart = null; // 接管的是引擎里真在放的流：预置位置退场
    this.st = { pos: s.pos, dur: s.dur, paused: s.paused, buffering: s.buffering, idle: s.idle };
    this.clearWaitTimer();
    this.stalled = false;

    if (this.st.buffering && !this.st.paused && !this.st.idle) this.armWait();
    this.pcmHook?.reset(s.pos);
    this.posAt = performance.now();
    this.frozen = 0;
    this.emit({ type: "duration" });
    this.emit(this.st.paused ? { type: "pause" } : { type: "play" });
    this.emit({ type: "time" });
  }

  protected invoke(cmd: AudioCommand): Promise<any> {
    return this.bridge.invoke(cmd);
  }

  private syncPcmReady(): void {
    if (!this.pcmHook) return;

    void this.invoke({ cmd: "pcm-ready" }).then((r) => {
      const hook = this.pcmHook;

      if (!hook || !r?.ok) return;

      if (Number.isFinite(Number(r.gain))) hook.setGain(Math.max(0, Math.min(1, Number(r.gain))));

      if (r.eq) hook.setEq(r.eq);
    }).catch(() => {});
  }

  async load(url: string, opts?: { paused?: boolean; startAt?: number; mime?: string; tier?: string }) {
    await this.modeReady;

    const startAt = Math.max(0, Number(opts?.startAt) || 0);
    const epoch = this.pcmEpoch = nextEpoch(this.pcmEpoch);
    const token = this.pendingToken;

    this.clearWaitTimer();
    this.stalled = false;
    // 引擎接受 load 之前的旧流位置一律作废：播放头就是这次要起播的位置。
    this.st = { pos: startAt, dur: 0, paused: !!opts?.paused, buffering: true, idle: false };
    this.posAt = performance.now();
    this.frozen = 0;

    if (this.pcmHook) {
      this.pcmHook.load(epoch, startAt, !!opts?.paused);
      // 不在这条关键路径上等一轮 IPC：sink 已同步建好，pcm-ready 只负责解除主进程背压。
      this.syncPcmReady();
    }

    // 异步 loadfile 的错误可能先于 invoke 回包到达（end-file(error)）；
    // 先记下 src，播放器的 error 分支才不会把它当成「没有挂流的杂散错误」丢掉。
    this.loadedUrl = url;

    try {
      const r = await this.invoke({
        cmd: "load", url, paused: !!opts?.paused, startAt, epoch,
        client: PAGE_CLIENT, mime: opts?.mime ?? "", tier: opts?.tier ?? "",
      });

      // 引擎按世代丢弃了这条 load（同页面已有更新的那一轮接手）。不能当成功继续等
      // loaded/playing —— 那条事件永远不会为这一轮到来，UI 会一直转圈。
      if (r?.stale) throw new Error("音频引擎已接受更新的加载请求");

      if (!r?.ok) throw new Error(r?.error ?? "音频引擎加载失败");
    } finally {
      // 只解除本轮 prepare（连续换曲时最后一次 load 说了算）；解除后引擎 state 恢复采信。
      if (this.pendingToken === token) this.pendingStart = null;
    }

    this.syncPcmReady();
  }

  async play() {
    await this.modeReady;

    if (this.pcmHook) {
      this.st.paused = false;
      this.syncPcmReady();
      this.pcmHook.resume();
      this.emit({ type: "play" });
      this.emit({ type: "time" });
    }
    // eof 后 mpv 回 idle 会卸载文件（区别于 <audio> 保留 src）——重挂由引擎侧处理（它才知道 mpv 真实 idle 态）

    const r = await this.invoke({ cmd: "play" });

    if (!r?.ok) throw new Error(r?.error ?? "音频引擎播放失败");
  }

  pause() {
    if (this.pcmHook) {
      this.st.paused = true;
      this.emit({ type: "pause" });
    }

    void this.invoke({ cmd: "pause" }).catch(() => {});
  }

  stop() {
    this.clearWaitTimer();
    this.stalled = false;
    this.loadedUrl = "";
    this.pendingStart = null;
    this.pendingToken++;
    void this.invoke({ cmd: "stop" }).catch(() => {});
    this.pcmHook?.stop();
  }

  seek(sec: number, opts?: { immediate?: boolean }) {
    // 乐观位置：进度条/歌词立刻跟手，引擎 state 事件（含真实边界钳制）马上对齐
    const at = Math.max(0, sec);

    this.queueSeek(at, !!opts?.immediate);

    // 取流中拖动进度：预置位置跟着走（否则歌词/进度条还停在加载起点）
    if (this.pendingStart !== null) this.pendingStart = at;

    if (opts?.immediate) this.pcmHook?.resetNow(at);
    else this.pcmHook?.reset(at);
    this.st.pos = at;
    this.posAt = performance.now();
    this.frozen = 0;
    this.emit({ type: "time" });
  }

  seekSettled() {}

  private queueSeek(at: number, immediate: boolean): number {
    const epoch = this.pcmEpoch = nextEpoch(this.pcmEpoch);

    if (!this.pcmHook || !this.seekInFlight) {
      this.sendSeek(at, epoch, immediate);

      return epoch;
    }

    this.pendingSeek = { at, immediate };

    return epoch;
  }

  private sendSeek(at: number, epoch: number, immediate: boolean): void {
    if (this.pendingSeek) {
      const latest = this.pendingSeek;

      this.pendingSeek = null;
      at = latest.at;
      epoch = this.pcmEpoch = nextEpoch(this.pcmEpoch);
      immediate ||= latest.immediate;
    }

    this.seekInFlight = true;
    void this.invoke({ cmd: "seek", sec: at, epoch, immediate })
      .catch(() => {})
      .finally(() => {
        this.seekInFlight = false;
        const next = this.pendingSeek;
        this.pendingSeek = null;

        if (next) this.sendSeek(next.at, this.pcmEpoch = nextEpoch(this.pcmEpoch), next.immediate);
      });
  }

  dispose() {
    try { this.offEngine(); } catch {}

    this.clearWaitTimer();
    this.pendingSeek = null;
    this.pcmHook?.destroy();
    this.pcmHook = null;
  }

  setVolume(vol: number, muted: boolean) {
    // 兼容模式先本地落 GainNode（0 延迟），IPC 再让主进程记住状态并同步淡入淡出包络。
    this.pcmHook?.setGain(muted ? 0 : vol);
    void this.invoke({ cmd: "volume", value: vol }).catch(() => {});
    void this.invoke({ cmd: "mute", value: muted }).catch(() => {});
  }

  async listDevices() {
    const r = await this.invoke({ cmd: "devices" });

    if (!r?.ok) throw new Error(r?.error ?? "获取音频设备列表失败");

    // SAFETY: 主进程 devices 应答逐项构造 { id, desc }（electron/audio/backend.ts listDevices），形状即 AudioDeviceInfo。
    return { current: String(r.current ?? "auto"), devices: (r.devices ?? []) as AudioDeviceInfo[] };
  }

  async setDevice(id: string) {
    const r = await this.invoke({ cmd: "device", id });

    if (!r?.ok) throw new Error(r?.error ?? "切换音频设备失败");
  }

  async setFade(inMs: number, outMs: number) {
    await this.invoke({ cmd: "fade", inMs, outMs });
  }

  async setEqualizer(state: EqState) {
    // 兼容模式的 EQ 先落 renderer 滤波链，主进程再同步状态；不等返回才有声音变化。
    this.pcmHook?.setEq(state);
    const r = await this.invoke({ cmd: "eq", state });

    if (!r?.ok) throw new Error(r?.error ?? "应用 EQ 失败");
  }
}

/** 按 mode 造引擎传输：native 直接给 EngineTransport；pcm 兼容模式动态拉
 *  PcmEngineTransport（EQ / 跨曲淡出 / 世代管理整条渲染状态机都在动态块里，
 *  native 首屏不为它买单 —— verify-bundle 的首屏预算守着这条线）。 */
export async function createEngineTransport(bridge: EngineBridge, opts: { mode?: EngineMode } = {}): Promise<Transport> {
  if ((opts.mode ?? "native") !== "pcm") return new EngineTransport(bridge);

  const { PcmEngineTransport } = await import("./pcm-sink");

  return new PcmEngineTransport(bridge);
}
