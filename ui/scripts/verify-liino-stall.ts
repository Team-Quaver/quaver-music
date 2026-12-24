// Quaver — Liino 输出停摆看门狗校验：纯状态机单测 + LiinoEngine 假会话集成 + 接线静态断言。
//
// 跑：node scripts/verify-liino-stall.ts（裸 node，不需要 PipeWire / 声卡 / libliino）。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LiinoPlayer } from "@team-quaver/liino-node";
import { LiinoEngine } from "../electron/audio/liino-engine.ts";
import type { LiinoEqPlan } from "../electron/audio/liino-runtime.ts";
import {
  LiinoStallWatchdog, MAX_STALL_RELOADS, STALL_DETECT_TIMEOUT_MS, STALL_GRACE_MS, stallGiveUpMessage,
} from "../electron/audio/liino-stall.ts";
import { testDouble } from "./test-double.ts";

let pass = 0;
let fail = 0;

function check(name: string, cond: boolean, detail = "") {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ""}`); }
}

const GIVE_UP_TEXT = "音频设备长时间没有输出声音（已自动重载 2 次仍无输出），已停止播放；可按播放重试";
const realDateNow = Date.now;
let nowMs = 10_000;

function setNow(ms: number): void {
  nowMs = ms;
  Date.now = () => nowMs;
}

async function flushAsync(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

interface OpenRecord {
  url: string;
  start_ms?: number;
  auto_play?: boolean;
  format?: string;
}

/** 最小假 native 会话：只实现 LiinoEngine 实际调用的方法，记录每次 FFI 调用供断言。 */
class FakePlayer {
  engine: LiinoEngine;
  gen = 0;
  nativeState = "idle";
  clockFrames = 0;
  clockPosMs = 0;
  bufferedMs = 1234;
  durationMs = 240_000;
  errorText = "";
  autoLoaded = true;
  throwOnOpen = "";
  closed = false;
  genAtClose = -1;
  clockCalls = 0;
  snapshotCalls = 0;
  nextEventCalls = 0;
  stopCalls = 0;
  playCalls = 0;
  pauseCalls = 0;
  seekCalls = 0;
  setEQCalls = 0;
  setVolumeCalls = 0;
  events: string[] = [];
  openCalls: OpenRecord[] = [];
  seeks: number[] = [];

  constructor(engine: LiinoEngine) {
    this.engine = engine;
  }

  snapshotState() {
    return {
      state: this.nativeState, gen: this.gen,
      duration_ms: this.durationMs, buffered_ms: this.bufferedMs,
    };
  }

  pushEvent(kind: string, stateOverride?: string): void {
    this.events.push(JSON.stringify({
      kind,
      gen: this.gen,
      snapshot: {
        state: stateOverride ?? this.nativeState,
        duration_ms: this.durationMs,
        error: this.errorText,
      },
    }));
  }

  clock(): string {
    this.clockCalls++;

    return JSON.stringify({ position_ms: this.clockPosMs, frames: this.clockFrames });
  }

  snapshot(): string {
    this.snapshotCalls++;

    return JSON.stringify(this.snapshotState());
  }

  nextEvent(): string | null {
    this.nextEventCalls++;

    return this.events.shift() ?? null;
  }

  open(url: string, options: { start_ms?: number; auto_play?: boolean; format?: string } = {}): void {
    if (this.throwOnOpen) throw new Error(this.throwOnOpen);
    this.openCalls.push({
      url,
      start_ms: options.start_ms,
      auto_play: options.auto_play,
      format: options.format,
    });
    this.gen++;
    this.nativeState = "ready";
    this.clockPosMs = options.start_ms ?? 0;
    this.clockFrames = 0;

    if (this.autoLoaded) {
      this.pushEvent("loaded", "ready");

      if (options.auto_play !== false) this.pushEvent("playing", "playing");
    }
  }

  play(): void { this.playCalls++; this.nativeState = "playing"; }
  pause(): void { this.pauseCalls++; this.nativeState = "paused"; }
  stop(): void { this.stopCalls++; this.nativeState = "stopped"; }

  seek(ms: number): void {
    this.seekCalls++;
    this.seeks.push(ms);
    this.clockFrames = 0; // native seek 会把 pulled 归零
  }

  setDevice(_id: string): void {}
  setAdaptiveRate(_on: boolean): void {}
  setSwitchDeviceRate(_on: boolean): void {}
  setVolume(_v: number): void { this.setVolumeCalls++; }
  setEQ(_bands: LiinoEqPlan["bands"]): void { this.setEQCalls++; }
  setBypass(_on: boolean): void {}

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.genAtClose = this.engine.generation;
  }

  asPlayer(): LiinoPlayer {
    return testDouble<LiinoPlayer, FakePlayer>(this);
  }
}

interface SentEvent {
  t: string;
  pos?: number;
  dur?: number;
  paused?: boolean;
  buffering?: boolean;
  idle?: boolean;
  epoch?: number;
  message?: string;
  fatal?: boolean;
}

/** 驱动真实 LiinoEngine + 假会话：注入 `now`、禁用真实 FFI 轮询定时器与 dlopen。 */
class EngineHarness {
  engine = new LiinoEngine();
  players: FakePlayer[] = [];
  sent: SentEvent[] = [];
  logs: string[] = [];
  /** 非空时接管下一次 ensurePlayer 返回，用于模拟 null / 慢 create。 */
  ensureHook: (() => Promise<LiinoPlayer | null>) | null = null;
  defaultAutoLoaded = true;

  constructor() {
    const e = this.engine;
    e.baseUrl = "https://stream.test";
    e.fade = { inMs: 0, outMs: 0 };
    e.log = (...args: unknown[]) => { this.logs.push(args.map((a) => String(a)).join(" ")); };

    e.send = (ev) => { this.sent.push(ev); };

    e.startPolling = () => {};

    e.stopPolling = () => {};

    e.ensurePlayer = async () => {
      if (this.ensureHook) {
        const hook = this.ensureHook;
        this.ensureHook = null;

        return hook();
      }

      if (e.player && !e.dead) return e.player;
      const p = new FakePlayer(e);
      p.autoLoaded = this.defaultAutoLoaded;
      this.players.push(p);
      e.player = p.asPlayer();
      e.dead = false;

      return e.player;
    };
  }

  /** 挂流并推进到收到 loaded、稳定播放的状态。 */
  async startLoaded(url = "https://cdn.test/song.ogg", startAt = 0, mime = "audio/ogg", tier = "640ogg"): Promise<FakePlayer> {
    const r = await this.engine.call({ cmd: "load", url, startAt, paused: false, epoch: 7, client: "page-a", mime, tier });

    if (!r.ok) throw new Error(`load failed: ${r.error}`);
    const fake = this.currentFake();
    fake.clockFrames = 1000;
    fake.clockPosMs = startAt * 1000;
    this.engine.tick();
    this.engine.tick();

    return fake;
  }

  currentFake(): FakePlayer {
    const cur = this.engine.player;
    const found = this.players.find((p) => cur === p.asPlayer());

    if (!found) throw new Error("no current fake player");

    return found;
  }

  /** 以 stepMs 步长推进 `durationMs` 时钟并每拍跑 tick()（不经过 setInterval）。 */
  runTicks(durationMs: number, stepMs = 25): void {
    const end = nowMs + durationMs;

    while (nowMs < end) {
      nowMs = Math.min(end, nowMs + stepMs);
      this.engine.tick();
    }
  }

  errors(): SentEvent[] {
    return this.sent.filter((e) => e.t === "error");
  }
}

function pureTests(): void {
  console.log("\n=== 纯状态机（LiinoStallWatchdog，注入 now）===");

  check("常量：停摆 3000ms、宽限 2000ms、预算 2 次",
    STALL_DETECT_TIMEOUT_MS === 3000 && STALL_GRACE_MS === 2000 && MAX_STALL_RELOADS === 2);
  check("放弃文案与规格逐字一致", stallGiveUpMessage() === GIVE_UP_TEXT, stallGiveUpMessage());

  // 1. 帧数前进永不触发（含 now 从 0 开始）。
  {
    const w = new LiinoStallWatchdog();
    let allNone = true;

    for (let t = 0; t <= 120_000; t += 25) {
      const d = w.tick(t, true, Math.floor(t / 21));

      if (d.type !== "none") allNone = false;
    }

    check("帧数前进（now 从 0 起）连续 120s 永不触发", allNone && w.stallReloads === 0);
  }

  // 2. 帧数偶尔动一下就重置基线；真冻结满 3s 才触发。
  {
    const w = new LiinoStallWatchdog();
    w.tick(1000, true, 100);
    w.tick(3800, true, 100);
    const before = w.tick(3899, true, 101); // 变一帧就重锚
    const at2900 = w.tick(3899 + 2900, true, 101);
    const at2999 = w.tick(3899 + 2999, true, 101);
    const at3000 = w.tick(3899 + 3000, true, 101);
    check("帧数变一次即重置基线；冻结 2999ms 不触发、满 3000ms 触发",
      before.type === "none" && at2900.type === "none" && at2999.type === "none"
        && at3000.type === "reload" && at3000.attempt === 1 && w.stallReloads === 1 && w.stallReloading);
  }

  // 3. reload 期间不重复触发，收尾重置基线，不立刻连锁重载。
  {
    const w = new LiinoStallWatchdog();
    w.tick(0, true, 10);
    const first = w.tick(3000, true, 10);
    const during1 = w.tick(6000, true, 10);
    const during2 = w.tick(60_000, true, 10);
    check("reload 进行中持续不触发、不消耗额外预算",
      first.type === "reload" && during1.type === "none" && during2.type === "none" && w.stallReloads === 1);
    w.finishReload();
    const afterDone = w.tick(60_100, true, 10);
    const afterDoneHalf = w.tick(60_100 + 2999, true, 10);
    const afterDoneFull = w.tick(60_100 + 3000, true, 10);
    check("reload 结束后重锚基线：还要再冻满 3s 才触发第二次",
      afterDone.type === "none" && afterDoneHalf.type === "none" && afterDoneFull.type === "reload" && afterDoneFull.attempt === 2);
  }

  // 4. paused / idle / 未 loaded（eligible=false）不触发，且中途解除后重锚基线。
  {
    const w = new LiinoStallWatchdog();
    let noneWhilePaused = true;

    for (let t = 0; t <= 30_000; t += 25) {
      if (w.tick(t, false, 50).type !== "none") noneWhilePaused = false;
    }

    const t0 = 30_000;
    w.tick(t0, true, 50);
    w.tick(t0 + 2900, true, 50); // 已冻 2.9s，差 0.1s 就要触发
    w.tick(t0 + 2925, false, 50); // 暂停 / idle / 未 loaded：立即解除
    const reEligible = w.tick(t0 + 2950, true, 50);
    const stillSame = w.tick(t0 + 2950 + 2999, true, 50);
    const firesLater = w.tick(t0 + 2950 + 3000, true, 50);
    check("paused / idle / 未 loaded 不触发，恢复后重新计满 3s 才触发",
      noneWhilePaused && reEligible.type === "none" && stillSame.type === "none" && firesLater.type === "reload");
  }

  // 5. seek / 设备 / play 后 2000ms 宽限内不触发；宽限后给完整 3s 窗口。
  {
    const w = new LiinoStallWatchdog();
    w.tick(1000, true, 500);
    w.resetBaseline(5000, true); // seek
    let noneInGrace = true;

    for (let t = 5000; t < 7000; t += 25) {
      if (w.tick(t, true, 0).type !== "none") noneInGrace = false; // seek 把 pulled 归零
    }

    const afterGraceAnchor = w.tick(7000, true, 0);
    const inWindow = w.tick(9999, true, 0);
    const afterWindow = w.tick(10_000, true, 0);
    check("seek 后 2s 宽限内不触发；宽限结束后重新计满 3s 触发",
      noneInGrace && afterGraceAnchor.type === "none" && inWindow.type === "none" && afterWindow.type === "reload");
  }

  // 5b. loaded 等普通基线重置不清掉 seek 尚未结束的宽限期。
  {
    const w = new LiinoStallWatchdog();
    w.resetBaseline(100, true); // grace 到 2100
    w.resetBaseline(1200, false); // loaded 紧跟着到
    const inGrace = w.tick(2000, true, 0);
    check("loaded 的普通基线重置不提前抹掉 seek 宽限",
      w.graceUntil === 2100 && inGrace.type === "none" && !w.hasBaseline);
  }

  // 6. 预算 2 次后第三次给「放弃」，之后不再触发，文案精确。
  {
    const w = new LiinoStallWatchdog();
    let t = 1000;

    const freezeFor = (ms: number) => {
      w.tick(t, true, 777);
      t += ms;

      return w.tick(t, true, 777);
    };

    const r1 = freezeFor(3000);
    w.finishReload();
    t += 100;
    const r2 = freezeFor(3000);
    w.finishReload();
    t += 100;
    const giveUp = freezeFor(3000);
    const after1 = w.tick(t + 10_000, true, 777);
    const after2 = w.tick(t + 20_000, true, 777);
    check("预算 2 次内给 reload(1)、reload(2)，第三次给 give-up 与精确中文文案",
      r1.type === "reload" && r1.attempt === 1 && r2.type === "reload" && r2.attempt === 2
        && giveUp.type === "give-up" && giveUp.reloads === 2 && giveUp.message === GIVE_UP_TEXT);
    check("give-up 解除看门狗：后续时钟再冻也不再触发/重试",
      after1.type === "none" && after2.type === "none" && !w.stallReloading && w.stallReloads === 2);
    w.resetBudget(); // 用户 play / load 后解除锁定
    check("give-up 锁定只在 resetBudget（load / play）后解除",
      !w.givenUp && w.stallReloads === 0);
  }

  // 7. 预算只在 load / play（resetBudget）清零：reload、健康播放、seek、pause 都不清零。
  {
    const w = new LiinoStallWatchdog();
    w.tick(0, true, 1);
    w.tick(3000, true, 1); // reload #1
    w.finishReload();

    for (let t = 3100; t < 63_000; t += 25) w.tick(t, true, 100 + Math.floor(t / 21)); // 健康播放 60s
    w.resetBaseline(63_000, true); // seek + 宽限
    w.disarm(); // pause
    check("reload / 健康播放 / seek / pause 都不清预算", w.stallReloads === 1);

    w.resetBudget(); // 用户 play 或渲染层 load
    check("用户 play / load 调 resetBudget 清零预算", w.stallReloads === 0 && !w.stallReloading);
  }

  // 8. reload 进行中收到 pause 的 disarm 不会提前清掉 reloading（防异步 reload 重入）。
  {
    const w = new LiinoStallWatchdog();
    w.tick(0, true, 1);
    w.tick(3000, true, 1); // reload #1，stallReloading=true
    w.disarm(); // 用户在 await ensurePlayer 期间按了暂停
    const d = w.tick(99_999, true, 2);
    check("reload 未结束时 disarm 不清 reloading，不会并发重入",
      w.stallReloading && d.type === "none" && w.stallReloads === 1);
  }

  // 9. frames 非有限值（旧库无 frames 字段 → NaN）安全不触发。
  {
    const w = new LiinoStallWatchdog();
    w.tick(0, true, NaN);
    const d = w.tick(10_000, true, NaN);
    check("clock 缺 frames（NaN）时不误判也不触发", d.type === "none" && w.stallReloads === 0 && !w.hasBaseline);
  }
}

async function engineTests(): Promise<void> {
  console.log("\n=== LiinoEngine 集成（假 LiinoPlayer，注入时钟）===");

  // A. 起播（未 loaded）不判停摆；loaded 后冻结 3s 自动 reload，参数/世代/容器提示/单次 clock 正确。
  {
    setNow(100_000);
    const h = new EngineHarness();
    const e = h.engine;
    const url = "https://cdn.test/track.ogg";
    h.defaultAutoLoaded = false; // 必须在 load 之前就关掉自动 loaded，模拟起播慢
    await e.call({ cmd: "load", url, startAt: 12.5, paused: false, epoch: 7, client: "page-a", mime: "audio/ogg", tier: "640ogg" });
    const first = h.players[0];
    h.defaultAutoLoaded = true; // 后续 reload 的新会话恢复正常自动推 loaded
    first.clockFrames = 50;
    first.clockPosMs = 12_500;

    h.runTicks(12_000); // 冻 12s 仍未 loaded
    check("未收到 loaded 的起播阶段冻结 12s 也不自动 reload（交给起播看门狗）",
      h.players.length === 1 && first.closed === false && e.stallLoaded === false);

    first.nativeState = "ready";
    first.pushEvent("loaded", "ready");
    e.tick();
    check("loaded 事件到达后 stallLoaded 置位", e.stallLoaded === true);

    // 稳态播放：每拍只调一次 clock()，常态不读 snapshot()
    first.clockFrames = 1000;
    first.clockPosMs = 12_600;
    const clockAtSteady = first.clockCalls;
    const snapshotAtSteady = first.snapshotCalls;
    h.runTicks(1000);
    check("非暂停 tick 每拍只读一次 clock()、常态不额外读 snapshot()",
      first.clockCalls - clockAtSteady === 40 && first.snapshotCalls === snapshotAtSteady,
      `clockCalls delta=${first.clockCalls - clockAtSteady}, snapshotCalls delta=${first.snapshotCalls - snapshotAtSteady}`);

    for (let i = 0; i < 200; i++) {
      setNow(nowMs + 50);
      first.clockFrames += 2200;
      first.clockPosMs += 50;
      e.tick();
    }

    check("正常播放帧数前进时不触发 reload", h.players.length === 1 && e.stallWatchdog.stallReloads === 0);

    first.bufferedMs = 4096;
    h.runTicks(2975);
    await flushAsync();
    check("冻结不足 3s（2975ms）不 reload", h.players.length === 1);

    setNow(nowMs + 25); // 累计 3000ms（基线在 2975ms 前最后一拍锚定）
    e.tick();
    await flushAsync();

    const second = h.players[1];
    const opened = second?.openCalls[0];
    const bufferedLog = h.logs.find((l) => l.includes("auto reload 1/2"));
    const expectedStartMs = Math.round(first.clockPosMs);

    check("非暂停态冻结满 3s 自动 reload：销毁旧会话并创建新会话",
      h.players.length === 2 && first.closed === true && !!second && e.player === second?.asPlayer());
    check("销毁前先 this.generation = 0（close 时读到 generation===0）", first.genAtClose === 0, `genAtClose=${first.genAtClose}`);
    check("reload 后 generation 按新 snapshot 对齐为 1、渲染层 epoch 不变",
      e.generation === second?.gen && e.generation === 1 && e.epoch === 7, `gen=${e.generation}, epoch=${e.epoch}`);
    check("reload open 参数：原 lastUrl + 当前进度 start_ms + auto_play:true + 上次 load 的 format",
      opened?.url === url && opened.start_ms === expectedStartMs && opened.auto_play === true && opened.format === "ogg"
        && e.lastFormat === "ogg" && expectedStartMs > 20_000,
      JSON.stringify(opened));
    check("reload 后 resumeAt 设为当前进度（>1s）、endedEpoch 重置",
      e.resumeAt === expectedStartMs / 1000 && e.endedEpoch === -1, `resumeAt=${e.resumeAt}`);
    check("buffered_ms 仅在触发时多读一次 snapshot() 并写进日志",
      first.snapshotCalls === snapshotAtSteady + 1 && !!bufferedLog && bufferedLog.includes("buffered_ms=4096"),
      `snapshotCalls delta=${first.snapshotCalls - snapshotAtSteady}, log=${bufferedLog}`);
    check("reload 后预算+1、reloading 已清、EQ/音量重套、paused/idle 保持 false",
      e.stallWatchdog.stallReloads === 1 && !e.stallWatchdog.stallReloading
        && second !== undefined && second.setEQCalls >= 1 && second.setVolumeCalls >= 1
        && !e.st.paused && !e.st.idle);
    check("reload 期间与完成后不向渲染层发 error / ended",
      h.errors().length === 0 && !h.sent.some((ev) => ev.t === "ended"));

    first.pushEvent("closed", "closed"); // 旧会话迟到的 closed
    h.runTicks(200);
    await flushAsync();
    check("旧会话迟到的 closed 事件不会被读取/误报「Liino 音频流意外停止」",
      !h.errors().some((ev) => String(ev.message).includes("意外停止")));

    if (second) {
      second.clockFrames = 500;
      e.tick(); // 消费新会话 loaded/playing 事件

      for (let i = 0; i < 100; i++) {
        setNow(nowMs + 50);
        second.clockFrames += 2000;
        second.clockPosMs += 50;
        e.tick();
      }
    }

    check("新会话 loaded 后恢复正常拉流：不再误触发第二次 reload",
      h.players.length === 2 && e.stallWatchdog.stallReloads === 1);
  }

  // B. 单曲预算：reload 两次后第三次停手发 fatal 错误，保留 lastUrl/pos/dur；用户 play 重置预算。
  {
    setNow(200_000);
    const h = new EngineHarness();
    const e = h.engine;
    await h.startLoaded("https://cdn.test/budget.ogg", 0);
    const url = e.lastUrl;

    for (let attempt = 1; attempt <= 2; attempt++) {
      const cur = h.currentFake();
      cur.clockFrames = 10_000;
      e.tick(); // 锚定当前帧数
      h.runTicks(3000);
      await flushAsync();
      const after = h.currentFake();
      check(`第 ${attempt} 次停摆自动 reload（换到新 native 会话）`,
        h.players.length === attempt + 1 && after !== cur && e.stallWatchdog.stallReloads === attempt);
      after.clockPosMs = 30_000;
      after.clockFrames = 100;
      after.durationMs = 180_000;
      e.tick();
    }

    const cur3 = h.currentFake();
    cur3.clockPosMs = 45_500; // 45.5s
    cur3.clockFrames = 77_000;
    cur3.durationMs = 180_000;
    e.tick();
    const posBefore = e.st.pos;
    const durBefore = e.st.dur;

    h.runTicks(3000); // 第三次确认停摆
    const errs = h.errors();
    const lastErr = errs[errs.length - 1];

    check("预算 2 次用尽后第三次不再创建新会话、不再 open",
      h.players.length === 3 && cur3.openCalls.length === 1 && e.player === cur3.asPlayer());
    check("放弃时调用 player.stop() 且 st 保留 pos/dur、置 paused=true/buffering=false/idle=true",
      cur3.stopCalls === 1 && e.st.paused && !e.st.buffering && e.st.idle
        && e.st.pos === posBefore && e.st.dur === durBefore,
      JSON.stringify(e.st));
    check("放弃时发 fatal:true 的可读中文错误（精确文案）",
      !!lastErr && lastErr.fatal === true && lastErr.message === GIVE_UP_TEXT, JSON.stringify(lastErr));
    check("放弃时保留 lastUrl（用户按播放可重试）并解除看门狗",
      e.lastUrl === url && e.stallWatchdog.hasBaseline === false && e.stallWatchdog.graceUntil === 0);

    h.runTicks(30_000);
    check("放弃后再冻 30s 也不会再 reload 或重复报错",
      h.players.length === 3 && h.errors().length === errs.length && cur3.stopCalls === 1);

    cur3.nativeState = "stopped";
    await e.call({ cmd: "play" });
    check("用户 play 后 st.paused=false 且停摆预算清零",
      !e.st.paused && e.stallWatchdog.stallReloads === 0);

    cur3.events.length = 0;
    cur3.pushEvent("loaded", "ready");
    cur3.clockFrames = 500;
    e.tick();
    h.runTicks(5000); // play 2s 宽限 + 3s 停摆窗口
    await flushAsync();
    check("play 重试后若再次停摆，预算已重置、能再次自动 reload（attempt=1）",
      h.players.length === 4 && e.stallWatchdog.stallReloads === 1);

    // 渲染层新 load（新曲/换档）同样清零预算并更新容器提示
    await e.call({ cmd: "load", url: "https://cdn.test/fresh-load.ogg", startAt: 0, paused: false, epoch: 9, client: "page-a", mime: "audio/flac", tier: "master" });
    check("渲染层新 load 重置停摆预算为 0 并更新 lastFormat=flac",
      e.stallWatchdog.stallReloads === 0 && e.lastFormat === "flac");
  }

  // C. pause / stop / seek 宽限 / 设备宽限 / play 宽限 / ended / failed / closed / hardFail / destroyPlayer / shutdown。
  {
    setNow(300_000);
    const h = new EngineHarness();
    const e = h.engine;
    await h.startLoaded("https://cdn.test/cases.ogg", 0);
    const p1 = h.currentFake();
    p1.clockFrames = 999;
    e.tick();

    h.runTicks(2900);
    await e.call({ cmd: "pause" });
    check("pause 立即解除看门狗基线", !e.stallWatchdog.hasBaseline);
    h.runTicks(30_000);
    check("paused 冻结 30s 不触发 reload", h.players.length === 1 && p1.stopCalls === 0);

    await e.call({ cmd: "play" });
    p1.clockFrames = 999;
    e.tick();
    h.runTicks(4900); // play 后 2s 宽限 + 2.9s < 5s，仍不触发
    check("play 后 2s 宽限与 3s 窗口未叠加满时不触发", h.players.length === 1);
    h.runTicks(150); // 到 play 后 5.05s → 触发 reload #1
    await flushAsync();
    check("play 后持续冻结超过宽限+窗口触发 reload", h.players.length === 2);

    const p2 = h.currentFake();
    e.tick(); // 消费新会话 loaded

    p2.clockFrames = 8000;
    e.tick();
    await e.call({ cmd: "seek", sec: 42 });
    check("seek 后基线重置且带 2s 宽限", !e.stallWatchdog.hasBaseline && e.stallWatchdog.graceUntil >= nowMs + 1999);
    p2.clockFrames = 0;
    h.runTicks(4900);
    check("seek 后宽限内不触发（即使 pulled 被归零不动）", h.players.length === 2);
    h.runTicks(200);
    await flushAsync();
    check("seek 宽限结束后仍无帧推进则触发 reload（预算未被 seek 清掉，attempt=2）",
      h.players.length === 3 && e.stallWatchdog.stallReloads === 2);

    await e.call({ cmd: "device", id: "pipewire/default" });
    check("device 命令重置基线并给 2s 宽限、不清预算",
      e.stallWatchdog.graceUntil >= nowMs + 1999 && e.stallWatchdog.stallReloads === 2);

    h.runTicks(2500);
    const graceBeforeEvent = e.stallWatchdog.graceUntil;
    h.currentFake().pushEvent("device-changed", "playing");
    e.tick();
    check("device-changed 事件重置基线并刷新 2s 宽限", e.stallWatchdog.graceUntil > graceBeforeEvent);

    const p3 = h.currentFake();
    h.runTicks(2500); // 宽限结束
    p3.clockFrames = 123;
    e.tick();
    h.runTicks(2000); // 冻结 2s（未满 3s）
    p3.pushEvent("ended", "ended");
    e.tick();
    check("ended 事件解除看门狗且 st 置 paused/idle",
      !e.stallWatchdog.hasBaseline && e.st.paused && e.st.idle);
    h.runTicks(20_000);
    check("ended 后再冻 20s 不触发 reload", h.players.length === 3);

    for (const kind of ["failed", "closed"]) {
      setNow(nowMs + 1000);
      await e.call({
        cmd: "load", url: "https://cdn.test/reload-" + kind + ".ogg", startAt: 0, paused: false,
        epoch: 100 + (kind === "failed" ? 1 : 2), client: "page-a", mime: "audio/ogg", tier: "640ogg",
      });
      const pf = h.currentFake();
      pf.clockFrames = 321;
      pf.nativeState = "playing";
      pf.events.length = 0;
      pf.pushEvent("loaded", "ready");
      pf.pushEvent("playing", "playing");
      e.tick();
      h.runTicks(2900);
      pf.nativeState = kind === "failed" ? "failed" : "closed";
      pf.pushEvent(kind, pf.nativeState);
      e.tick();
      const errCountBefore = h.errors().length;
      const playersBefore = h.players.length;
      h.runTicks(30_000);
      check(`${kind} 事件解除看门狗：后续冻结不再 reload、不追加 fatal`,
        h.players.length === playersBefore && h.errors().length === errCountBefore && !h.errors().some((ev) => ev.fatal));
    }

    await e.call({ cmd: "load", url: "https://cdn.test/stop.ogg", startAt: 0, paused: false, epoch: 200, client: "page-a", mime: "audio/ogg", tier: "640ogg" });
    const ps = h.currentFake();
    ps.events.length = 0;
    ps.pushEvent("loaded", "ready");
    e.tick();
    h.runTicks(2900);
    await e.call({ cmd: "stop" });
    h.runTicks(30_000);
    check("stop 命令解除看门狗并清 lastUrl，冻结不触发", h.players.length === 3 && e.lastUrl === "");

    await e.call({ cmd: "load", url: "https://cdn.test/hard.ogg", startAt: 0, paused: false, epoch: 201, client: "page-a", mime: "audio/ogg", tier: "640ogg" });
    e.tick();
    h.runTicks(2900);
    e.hardFail("test hard fail");
    check("hardFail 后看门狗解除", !e.stallWatchdog.hasBaseline && e.dead && e.player === null);

    await e.call({ cmd: "load", url: "https://cdn.test/destroy.ogg", startAt: 0, paused: false, epoch: 202, client: "page-a", mime: "audio/ogg", tier: "640ogg" });
    e.destroyPlayer();
    check("destroyPlayer 后看门狗解除", !e.stallWatchdog.hasBaseline && e.player === null);

    e.shutdown();
    check("shutdown 后看门狗解除且 stallLoaded 清零", !e.stallWatchdog.hasBaseline && !e.stallLoaded);
  }

  // D. reload 的 open 抛错 → hardFail + 普通 error（非 fatal）。
  {
    setNow(400_000);
    const h = new EngineHarness();
    const e = h.engine;
    await h.startLoaded("https://cdn.test/openfail.ogg", 5);
    const p0 = h.currentFake();
    p0.clockFrames = 10;
    e.tick();

    // 让下一次新建的假会话 open 直接抛错
    const origOpen = FakePlayer.prototype.open;
    FakePlayer.prototype.open = function (this: FakePlayer, u: string, opts: OpenRecord): void {
      if (this !== p0 && !this.throwOnOpen) this.throwOnOpen = "模拟 open 失败：解码器拒绝";
      origOpen.call(this, u, opts);
    };

    try {
      h.runTicks(3000);
      await flushAsync();
    } finally {
      FakePlayer.prototype.open = origOpen;
    }

    const errs = h.errors();
    const lastErr = errs[errs.length - 1];
    check("reload 的 open 抛错：hardFail 拆会话（dead=true、player=null）并清 reloading",
      e.dead === true && e.player === null && !e.stallWatchdog.stallReloading && h.players.length === 2);
    check("open 抛错发普通 error（不带 fatal），交给渲染层降档/重取流路径",
      errs.length === 1 && lastErr.message?.includes("模拟 open 失败") === true && !lastErr.fatal, JSON.stringify(lastErr));
  }

  // E. ensurePlayer 返回 null → 停手 giveUpStalledPlayback（发一条带 note 的 fatal 错误，保留 lastUrl/pos/dur）。
  {
    setNow(500_000);
    const h = new EngineHarness();
    const e = h.engine;
    const url = "https://cdn.test/nullensure.ogg";
    await h.startLoaded(url, 0);
    e.tick();
    h.runTicks(2999);
    const p0 = h.currentFake();
    const posBefore = e.st.pos;
    const durBefore = e.st.dur;
    h.ensureHook = async () => {
      e.note = "模拟创建会话失败：音频设备句柄耗尽"; // 真实 ensurePlayer 在 create 失败时写 this.note

      return null;
    };

    h.runTicks(2);
    await flushAsync();

    const errs = h.errors();
    const expectedMsg = "重建音频会话失败：模拟创建会话失败：音频设备句柄耗尽；可按播放重试";
    check("reload 的 ensurePlayer 返回 null：不新建会话、清 reloading、锁定看门狗",
      h.players.length === 1 && e.player === null && !e.stallWatchdog.stallReloading && e.stallWatchdog.givenUp === true);
    check("ensurePlayer null 只发一条 fatal:true 错误（文案带 note，精确句式），无普通 error / ended 泄漏",
      errs.length === 1 && errs[0].fatal === true && errs[0].message === expectedMsg
        && errs[0].message?.includes(e.note) === true
        && !h.sent.some((ev) => ev.t === "ended"),
      JSON.stringify(errs));
    check("ensurePlayer null 停手后 st 终态（paused/idle、非 buffering）且保留 pos/dur/lastUrl",
      e.st.paused && !e.st.buffering && e.st.idle
        && e.st.pos === posBefore && e.st.dur === durBefore && e.lastUrl === url, JSON.stringify(e.st));

    h.runTicks(30_000);
    check("ensurePlayer null 停手后再冻 30s 不再自动重试、不重复报错",
      h.players.length === 1 && h.errors().length === 1 && p0.closed === true && p0.stopCalls === 0);
  }
}

async function raceTests(): Promise<void> {
  console.log("\n=== reload 异步竞态（切歌 / 暂停 / stop 接手）===");

  // 1. ensurePlayer 未完成时用户切歌（更高 epoch 的 load）：reload 放弃 open，新 load 的 open 不被覆盖。
  {
    setNow(600_000);
    const h = new EngineHarness();
    const e = h.engine;
    await h.startLoaded("https://cdn.test/old-song.ogg", 0);
    e.tick();
    h.runTicks(2950);

    let release!: (p: LiinoPlayer | null) => void;
    const gate = new Promise<LiinoPlayer | null>((r) => { release = r; });
    const shared = new FakePlayer(e);
    h.players.push(shared);
    // 与真实 ensurePlayer 一致：create 成功后先把 this.player 指到新会话，再完成 Promise。
    h.ensureHook = () => {
      e.player = shared.asPlayer();
      e.dead = false;

      return gate;
    };

    h.runTicks(60); // 跨过 3s 触发 reload，卡在 await ensurePlayer()
    check("触发 reload 后进入 reloading 状态", e.stallWatchdog.stallReloading === true);

    h.ensureHook = () => gate; // 新 load 的 ensurePlayer 也等同一个 create

    const loadPromise = e.call({
      cmd: "load", url: "https://cdn.test/new-song.ogg", startAt: 0, paused: false,
      epoch: 8, client: "page-a", mime: "audio/flac", tier: "master",
    });

    check("切歌后渲染层 epoch 立即变为 8", e.epoch === 8);

    release(shared.asPlayer());
    await loadPromise;
    await flushAsync();

    check("reload 因 epoch 已变放弃 open：新会话只被新 load open 一次、且打开的是新歌 URL",
      shared.openCalls.length === 1 && shared.openCalls[0].url === "https://cdn.test/new-song.ogg",
      JSON.stringify(shared.openCalls));
    check("切歌竞态后 lastFormat 更新为新歌容器提示（flac）、reloading 已清、无错误广播",
      e.lastFormat === "flac" && !e.stallWatchdog.stallReloading
        && h.errors().length === 0 && shared.asPlayer() === e.player);
  }

  // 2. ensurePlayer 未完成时用户 pause：reload 放弃 open，绝不把暂停的歌重新放出声。
  {
    setNow(700_000);
    const h = new EngineHarness();
    const e = h.engine;
    await h.startLoaded("https://cdn.test/pause-during-reload.ogg", 0);
    e.tick();
    h.runTicks(2950);

    let release!: (p: LiinoPlayer | null) => void;
    const gate = new Promise<LiinoPlayer | null>((r) => { release = r; });
    const np = new FakePlayer(e);
    h.players.push(np);
    h.ensureHook = () => {
      e.player = np.asPlayer();
      e.dead = false;

      return gate;
    };

    h.runTicks(60);
    check("reload 进入等待新会话状态", e.stallWatchdog.stallReloading);

    await e.call({ cmd: "pause" });
    release(np.asPlayer());
    await flushAsync();

    check("等待期间用户 pause：reload 放弃 open、不触发播放、无错误广播",
      np.openCalls.length === 0 && e.st.paused && !e.stallWatchdog.stallReloading && h.errors().length === 0);
  }

  // 3. ensurePlayer 未完成时用户 stop（lastUrl 清空）：reload 放弃 open。
  {
    setNow(800_000);
    const h = new EngineHarness();
    const e = h.engine;
    await h.startLoaded("https://cdn.test/stop-during-reload.ogg", 0);
    e.tick();
    h.runTicks(2950);

    let release!: (p: LiinoPlayer | null) => void;
    const gate = new Promise<LiinoPlayer | null>((r) => { release = r; });
    const np = new FakePlayer(e);
    h.players.push(np);
    h.ensureHook = () => {
      e.player = np.asPlayer();
      e.dead = false;

      return gate;
    };

    h.runTicks(60);

    await e.call({ cmd: "stop" });
    release(np.asPlayer());
    await flushAsync();

    check("等待期间用户 stop：reload 放弃 open、lastUrl 保持清空",
      np.openCalls.length === 0 && e.lastUrl === "" && !e.stallWatchdog.stallReloading && h.errors().length === 0);
  }

  // 4. 等待期间用户已 pause（即使随后 ensurePlayer 返回 null）也静默放弃，不发 fatal 噪音。
  {
    setNow(900_000);
    const h = new EngineHarness();
    const e = h.engine;
    await h.startLoaded("https://cdn.test/pause-null-reload.ogg", 0);
    e.tick();
    h.runTicks(2950);

    let release!: (p: LiinoPlayer | null) => void;
    const gate = new Promise<LiinoPlayer | null>((r) => { release = r; });
    h.ensureHook = () => gate;
    h.runTicks(60);

    await e.call({ cmd: "pause" });
    release(null);
    await flushAsync();

    check("pause 后 ensurePlayer 才返回 null：仍静默放弃，不发 fatal/普通 error、不 open",
      e.player === null && e.st.paused && h.errors().length === 0
        && !h.sent.some((ev) => ev.t === "ended") && !e.stallWatchdog.stallReloading);
  }
}

function staticTests(): void {
  console.log("\n=== 接线静态断言 ===");

  const read = (p: string) => readFileSync(join(import.meta.dirname, "..", p), "utf8");
  const stallSrc = read("electron/audio/liino-stall.ts");
  const engineSrc = read("electron/audio/liino-engine.ts");
  const transportSrc = read("src/lib/transport.ts");
  const playerSrc = read("src/player.ts");

  const tickStart = engineSrc.indexOf("  tick(): void {");
  const tickBody = engineSrc.slice(tickStart, engineSrc.indexOf("  private checkOutputStall", tickStart));
  check("纯模块零 electron / liino-node 运行时依赖",
    !/from\s+["']electron["']/.test(stallSrc) && !/from\s+["']@team-quaver\/liino-node["']/.test(stallSrc));
  check("看门狗禁用 waitEvent，tick 每拍只调一次 clock()",
    !/\.waitEvent\(/.test(engineSrc) && (tickBody.match(/\.clock\(\)/g) ?? []).length === 1);
  check("引擎 reload 顺序：先 generation=0 再 destroyPlayer，再 ensurePlayer + open + snapshot 对齐 generation",
    /this\.generation = 0;\s*\n\s*this\.destroyPlayer\(\)[\s\S]{0,600}await this\.ensurePlayer\(\)/.test(engineSrc)
      && /this\.generation = 0;[\s\S]{0,200}player\.snapshot\(\)/.test(engineSrc));
  check("引擎 reload 重开带 start_ms / auto_play / format，并在收尾清 reloading（finishReload）",
    /player\.open\(url, \{[\s\S]{0,120}start_ms:[\s\S]{0,80}auto_play: true,[\s\S]{0,80}format:/.test(engineSrc)
      && /this\.stallWatchdog\.finishReload\(\)/.test(engineSrc));
  check("load 记住 decodeFormatHint 结果到 lastFormat，预算只在 load / play 清零",
    /this\.lastUrl = url;\s*\n\s*this\.lastFormat = format;/.test(engineSrc)
      && (engineSrc.match(/this\.stallWatchdog\.resetBudget\(\)/g) ?? []).length === 2);

  check("transport.ts：TransportEvent error 带 fatal?: boolean 且透传引擎 fatal",
    /\| \{ type: "error"; message\?: string; fatal\?: boolean \}/.test(transportSrc)
      && /type: "error", message: String\(ev\.message \?\? ""\), fatal: ev\.fatal === true/.test(transportSrc));

  const errIdx = playerSrc.indexOf('      case "error": {');
  const fatalIdx = playerSrc.indexOf("        if (e.fatal) {", errIdx);
  const fatalEnd = playerSrc.indexOf("\n        }", fatalIdx);
  const fatalBlock = playerSrc.slice(fatalIdx, fatalEnd);
  check("player.ts：case error 的 e.fatal 分支清看门狗/上报/loading=false/error/notify 后 return",
    fatalIdx > errIdx && fatalIdx - errIdx < 80
      && /this\.clearStartWatchdog\(\);/.test(fatalBlock)
      && /this\.listenReporter\?\.setPlaying\(false\);/.test(fatalBlock)
      && /this\.loading = false;/.test(fatalBlock)
      && /this\.error = message;/.test(fatalBlock)
      && /this\.notify\(\);/.test(fatalBlock)
      && /return;/.test(fatalBlock));
  check("player.ts：fatal 分支不走 handleStreamError / skipSong，普通 error 仍走原降档跳曲路径",
    !/handleStreamError|skipSong/.test(fatalBlock)
      && /void this\.handleStreamError\(e\.message \?\? "音频流加载失败"\)/.test(playerSrc.slice(errIdx, errIdx + 1400)));
}

async function main(): Promise<void> {
  try {
    pureTests();
    staticTests();
    await engineTests();
    await raceTests();
  } finally {
    Date.now = realDateNow;
  }

  console.log(`\n${fail === 0 ? "✅" : "❌"} liino-stall: ${pass} pass, ${fail} fail`);
}

async function bootstrap(): Promise<void> {
  try {
    await main();
  } catch (e) {
    Date.now = realDateNow;
    console.error("verify-liino-stall 未捕获异常：", e);
    process.exit(1);
  }

  process.exit(fail === 0 ? 0 : 1);
}

void bootstrap();
