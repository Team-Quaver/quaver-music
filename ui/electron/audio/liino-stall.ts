// Quaver — Liino 输出停摆看门狗纯状态机（零 electron / FFI 依赖，`now` 由调用方注入，裸 node 可测）。
//
// 语义与 Liino 输出会话退役重建互补，并对齐 quaver-astra `checkOutputStall`：
// - Liino 自己的看门狗管「管道有缓冲但设备不拉流」并退役输出端点；本模块管前端引擎会话级的
//   「非暂停态 3000ms 没有音频帧（clock().frames / pulled 不动）就自动 reload 引擎」。
// - 起播阶段（当前 load 尚未收到 loaded）、暂停、idle、reload 中、终态、无 lastUrl 都不判停摆。
// - seek / 设备切换 / play 给 2000ms 宽限期；宽限期间不计时，宽限结束后重锚完整 3000ms 窗口。
// - 单曲最多自动 reload 2 次；预算只在渲染层 `load` 与用户 `play` 清零（reload / seek / pause 不清）。
//   预算用尽后第 3 次确认停摆返回 `give-up`，由引擎停手并发 `fatal` 错误，不自动降档/跳曲。

/** 非暂停态帧数连续不动多少毫秒判定停摆。 */
export const STALL_DETECT_TIMEOUT_MS = 3000;

/** seek / 设备切换 / play 后的宽限期（毫秒）。 */
export const STALL_GRACE_MS = 2000;

/** 单曲最多自动 reload 次数；预算用尽后第 3 次停摆即放弃。 */
export const MAX_STALL_RELOADS = 2;

/** 停摆预算用尽后的可读错误（渲染层 fatal 分支原样展示，不自动降档/跳曲）。 */
export function stallGiveUpMessage(): string {
  return `音频设备长时间没有输出声音（已自动重载 ${MAX_STALL_RELOADS} 次仍无输出），已停止播放；可按播放重试`;
}

export type StallDecision =
  | { type: "none" }
  | { type: "reload"; attempt: number }
  | { type: "give-up"; reloads: number; message: string };

export class LiinoStallWatchdog {
  /** 本轮已用掉的自动 reload 次数（只在 resetBudget() 清零）。 */
  stallReloads: number;
  /** 是否正在执行自动 reload（期间 tick 一律不判停摆）。 */
  stallReloading: boolean;
  /** 是否已因预算用尽放弃（锁定到下一次 resetBudget / load / play，防止重复发 give-up）。 */
  givenUp: boolean;
  /** 是否已锚定帧数基线（显式布尔，避免 `now` 从 0 开始时把 0 当「未设置」）。 */
  hasBaseline: boolean;
  baselineFrames: number;
  baselineAt: number;
  /** 宽限截止时间（与 `now` 同一时间源，0 = 无宽限）。 */
  graceUntil: number;

  constructor() {
    this.stallReloads = 0;
    this.stallReloading = false;
    this.givenUp = false;
    this.hasBaseline = false;
    this.baselineFrames = 0;
    this.baselineAt = 0;
    this.graceUntil = 0;
  }

  /** 重置基线（不动预算，也不动 reloading）。
   *  grace=true 时附加/延长 2000ms 宽限期；grace=false 不清掉已有宽限，
   *  免得 seek 后紧跟着的 loaded 把 seek 宽限提前抹掉。 */
  resetBaseline(now: number, grace = false): void {
    this.hasBaseline = false;

    if (grace) this.graceUntil = Math.max(this.graceUntil, now + STALL_GRACE_MS);
  }

  /** 解除看门狗（pause/stop/终态/hardFail/destroyPlayer/shutdown/非播放态）：
   *  清基线与宽限，不动预算与进行中的 reload 标记（reload 收尾必须等 finishReload）。 */
  disarm(): void {
    this.hasBaseline = false;
    this.graceUntil = 0;
  }

  /** 预算清零（同时解除 give-up 锁定）：只允许引擎在渲染层 `load` 与用户 `play` 调用。 */
  resetBudget(): void {
    this.stallReloads = 0;
    this.givenUp = false;
  }

  /** 放弃后锁定到下一次 resetBudget（load / play）：清基线且不再判停摆。 */
  lockOut(): void {
    this.givenUp = true;
    this.disarm();
  }

  /** 一次自动 reload 收尾（含中途放弃与 open 失败）：清 reloading 并重置基线。 */
  finishReload(): void {
    this.stallReloading = false;
    this.hasBaseline = false;
  }

  /** 每拍（引擎 25ms tick）判定一次。`now` 与 `graceUntil` 使用同一时间源。 */
  tick(now: number, eligible: boolean, frames: number): StallDecision {
    if (this.stallReloading || this.givenUp) return { type: "none" };

    if (!eligible || !Number.isFinite(frames)) {
      this.disarm();

      return { type: "none" };
    }

    if (now < this.graceUntil) return { type: "none" };

    if (!this.hasBaseline || frames !== this.baselineFrames) {
      this.hasBaseline = true;
      this.baselineFrames = frames;
      this.baselineAt = now;

      return { type: "none" };
    }

    if (now - this.baselineAt < STALL_DETECT_TIMEOUT_MS) return { type: "none" };

    if (this.stallReloads >= MAX_STALL_RELOADS) {
      this.lockOut();

      return { type: "give-up", reloads: this.stallReloads, message: stallGiveUpMessage() };
    }

    this.stallReloads++;
    this.stallReloading = true;
    this.disarm();

    return { type: "reload", attempt: this.stallReloads };
  }
}
