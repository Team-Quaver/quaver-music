// Quaver — 开发态热重载启动器：`pnpm app:dev`。
//
// `pnpm app` 是「tsc + vite build + electron .」：产物全绿才开窗，改一行就得整轮重来。
// 这里只置 QUAVER_DEV_SERVER=1 交给主进程，由 electron/main.ts 就地起 vite dev server，
// 窗口直接加载它 —— 渲染层改动走 HMR（整页重载也只刷窗口），不必重启进程。
// 主进程代码（electron/**、scripts/**）改动仍需重启本命令。
//
// 为什么 dev server 不在这个脚本里起：relay.ts 只读一次 QUAVER_API，而 sidecar 的随机端口与
// 凭证交接管道都握在 Electron 主进程里。让主进程先拉 sidecar、再起 dev server，两边才同源。
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { constants } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const uiDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const electron = String(createRequire(import.meta.url)("electron"));

const child = spawn(electron, [".", ...process.argv.slice(2)], {
  cwd: uiDir,
  stdio: "inherit",
  env: {
    ...process.env,
    QUAVER_DEV_SERVER: "1",
    QUAVER_DEV_PORT: process.env.QUAVER_DEV_PORT ?? "5173",
  },
});

const exitCodeForSignal = (signal: NodeJS.Signals | null) =>
  signal ? 128 + (constants.signals[signal] ?? 0) : 0;

const forward = (signal: NodeJS.Signals) => {
  // 本进程也监听了同信号，不能靠 process.kill(pid, signal) 自杀 —— 会被自己的处理器接住，
  // 进程挂在这里永不退出。
  if (child.exitCode !== null || child.signalCode !== null) {
    process.exit(exitCodeForSignal(signal));
  }

  child.kill(signal);
};

process.on("SIGINT", () => forward("SIGINT"));

process.on("SIGTERM", () => forward("SIGTERM"));

child.on("error", (e) => {
  console.error("[app:dev] 启动 Electron 失败:", String(e));
  process.exit(1);
});

child.on("exit", (code, signal) => {
  process.exit(code ?? exitCodeForSignal(signal));
});
