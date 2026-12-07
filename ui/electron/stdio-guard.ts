// stdout/stderr 断管护栏（issue #43，零 electron 值导入，verify 脚本可直接跑）。
//
// 桌面启动器 / 终端可能持有主进程 stdout/stderr 的读端。读端消失后，下一次 console 写**不会**
// 抛同步异常，而是把 EPIPE 作为流的 'error' 事件抛出；没有监听器时它升级成 uncaughtException，
// 而兜底处理器又去写日志 —— 同步自放大的无限递归，事件循环被吃满（表现：卡顿、无声、只能重启）。
//
// 这里做两件事：
//   ① 给 stdout/stderr 挂 'error' 监听：写失败只把该流标记为不可用，绝不升级成异常。这是进程级
//      的 —— 其它模块里的裸 console.warn/error 也一并受保护（它们没有各自的 try/catch）。
//   ② writeConsole()：console 只是附加输出（落盘由调用方的 appendFileSync 负责），断管后静默
//      丢弃，后续日志只走文件。

export interface StdioState {
  stdoutBroken: boolean;
  stderrBroken: boolean;
}

export type ConsoleChannel = "log" | "warn" | "error";

/** 给 process.stdout / process.stderr 装断管护栏；返回值是两条流的健康状态。 */
export function installStdioGuard(): StdioState {
  const state: StdioState = { stdoutBroken: false, stderrBroken: false };

  watch(process.stdout, () => { state.stdoutBroken = true; });
  watch(process.stderr, () => { state.stderrBroken = true; });

  return state;
}

/** 流不存在（部分平台无控制台）或已经不可写时，直接标记为不可用。 */
function watch(stream: NodeJS.WriteStream | undefined, onBroken: () => void) {
  if (!stream || stream.writable === false) {
    onBroken();

    return;
  }

  stream.on("error", onBroken);
}

/** console 的安全写：断管后静默丢弃，绝不让日志故障变成应用故障。 */
export function writeConsole(state: StdioState, channel: ConsoleChannel, text: string) {
  if (channel === "log" ? state.stdoutBroken : state.stderrBroken) return;

  try {
    if (channel === "log") console.log(text);
    else if (channel === "warn") console.warn(text);
    else console.error(text);
  } catch {
    // 同步抛错（如流已 destroy）与异步 EPIPE 同解：降级为 no-op，文件日志不受影响。
    if (channel === "log") state.stdoutBroken = true;
    else state.stderrBroken = true;
  }
}
