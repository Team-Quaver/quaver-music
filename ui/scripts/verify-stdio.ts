// 回归护栏：主进程 stdout/stderr 断管不许升级成 uncaughtException（issue #43）。
//
// 背景：桌面启动器持有应用的 stdout 管道。读端消失后，下一次 console.log 不会抛同步异常，
// 而是把 EPIPE 作为流的 'error' 事件抛出 → 没有监听器就是 uncaughtException → 处理器又 log →
// console.log 再抛 …… 同步自放大的无限递归（现场日志 5 万行里 7 万条同一 EPIPE 堆栈）。
//
// 本脚本钉三件事：
//   ① 行为：真的把子进程 stdout 读端关掉，装着护栏的子进程必须撑完所有 console 写；
//   ② 反向自证：同一场景不装护栏必须因未处理 EPIPE 崩掉（否则这个测试是假的）；
//   ③ 接线：main.ts 启动早期装护栏、log() 走 writeConsole、异常处理器防重入。
// 用法：node scripts/verify-stdio.ts
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { installStdioGuard, writeConsole } from "../electron/stdio-guard.ts";

const UI = join(import.meta.dirname, "..");

/**
 * 子进程模式：先用 stdout.write 把首行写进管道（以完成回调为准），再与父进程握手 ——
 * 只有父进程确认读端已真正 close，才放行后续写入。这样「首行写成功、随后 EPIPE」是确定时序。
 */
const mode = process.argv[2];

if (mode === "--child" || mode === "--control") {
  runChildMode(mode);
} else {
  await checkAll();
}

function runChildMode(flag: string) {
  // --child 装护栏；--control 不装，用来反向自证这个场景确实会炸。
  const state = flag === "--child" ? installStdioGuard() : null;
  const hasChannel = Boolean(process.channel);

  const start = () => {
    let n = 0;

    const timer = setInterval(() => {
      if (state) writeConsole(state, "log", `line ${n}`);
      else console.log(`line ${n}`);

      n += 1;

      if (n >= 20) {
        clearInterval(timer);
        // 不用 process.exit()：它不等 pipe 的异步写完成，stderr 的「survived」可能丢掉。
        // 等写完成回调再断开 IPC；写失败就如实给非零退出码。
        process.stderr.write(`survived ${n}\n`, (err?: Error | null) => {
          if (err) process.exitCode = 1;

          process.disconnect?.();
        });
      }
    }, 10);
  };

  // 有 IPC 时由父进程在「读端真的 close 之后」发 go；没有 IPC（手工跑）在首行写完后立即开始。
  if (hasChannel) process.on("message", (msg: string) => { if (msg === "go") start(); });

  // 握手只认 stdout.write 的完成回调：IPC 消息本身不代表首行已经写进管道。
  process.stdout.write("pipe-probe\n", (err?: Error | null) => {
    // 首行就没写成功 = 测试前提不成立（不是「断管后的 EPIPE」），如实失败而不是继续。
    if (err) {
      process.exitCode = 1;

      // 与成功路径同一套 I/O 生命周期：等 stderr 写完再断开 IPC。
      process.stderr.write(`probe-failed ${String(err)}\n`, () => {
        process.disconnect?.();
      });

      return;
    }

    if (hasChannel) process.send?.("probe-done");
    else start();
  });
}

interface ChildResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

/** 起一个子进程：等它报首行写完 → 关 stdout 读端 → 等 fd 关闭 → 再放行后续写。 */
function runChild(flag: string): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [import.meta.filename, flag], {
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });

    const { stdout, stderr: childErr } = child;

    if (!stdout || !childErr) {
      reject(new Error(`${flag} 的 stdio 没有按 pipe 建好`));

      return;
    }

    let stderr = "";

    childErr.setEncoding("utf8");
    childErr.on("data", (chunk: string) => { stderr += chunk; });

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${flag} 子进程 5s 未退出`));
    }, 5_000);

    // 握手：首行已经写进 pipe 后，child 才发 probe-done；父进程收到后才关读端。
    child.once("message", (msg: string) => {
      if (msg !== "probe-done") return;

      // close 在 fd 真的关掉之后触发；此时再发 go，「下一次写 = EPIPE」才是确定的。
      stdout.once("close", () => { child.send("go"); });
      stdout.destroy();
    });

    child.once("error", (e) => { clearTimeout(timer); reject(e); });
    // close（不是 exit）：stdio 全部关闭后才触发，stderr 最后一段不会丢。
    child.once("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal, stderr }); });
  });
}

async function checkAll() {
  const read = (p: string) => {
    try { return readFileSync(join(UI, p), "utf8"); } catch { return ""; }
  };

  let pass = 0;
  let fail = 0;
  const section = (t: string) => console.log(`\n=== ${t} ===`);

  function check(name: string, cond: boolean, detail = "") {
    if (cond) { pass += 1; console.log(`  ✅ ${name}`); }
    else { fail += 1; console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ""}`); }
  }

  section("行为：stdout 读端消失");

  const guarded = await runChild("--child");

  check("装护栏后子进程存活", guarded.code === 0 && guarded.signal === null,
    `code=${guarded.code} signal=${guarded.signal}${guarded.stderr ? ` stderr=${guarded.stderr.trim()}` : ""}`);
  check("子进程跑满 20 次 console 写（日志故障不打断主流程）",
    guarded.stderr.includes("survived 20"), guarded.stderr.trim());

  const control = await runChild("--control");

  check("对照组（裸 console.log）确实因 EPIPE 崩掉（反向自证测试有效）",
    control.code !== 0 || control.signal !== null, `code=${control.code} signal=${control.signal}`);
  check("对照组失败原因是未处理的 EPIPE",
    /EPIPE/.test(control.stderr), control.stderr.split("\n").slice(0, 3).join(" / "));

  section("接线：electron/main.ts");

  const mainSrc = read("electron/main.ts");
  const guardSrc = read("electron/stdio-guard.ts");
  const installAt = mainSrc.indexOf("const stdio = installStdioGuard();");
  const handlerAt = mainSrc.indexOf('process.on("uncaughtException"');

  check("stdio-guard 不依赖 electron（verify 可裸跑）", !/from\s+["']electron/.test(guardSrc));
  check("main.ts 启动早期安装护栏", installAt >= 0);
  check("护栏先于 uncaughtException 处理器安装（异常路径已受保护）",
    installAt >= 0 && handlerAt > installAt, `install=${installAt} handler=${handlerAt}`);
  check("log() 经 writeConsole 输出，不再裸 console.log",
    /writeConsole\(stdio, "log", s\)/.test(mainSrc) && !/console\.log\(s\)/.test(mainSrc));
  check("uncaughtException 记账防重入",
    /let loggingFatal = false/.test(mainSrc) && /if \(loggingFatal\) return;/.test(mainSrc));
  check("uncaughtException 仍只记账不退场",
    /process\.on\("uncaughtException", \(e\) => logFatal\("\[quaver\] uncaught exception:", e\)\)/.test(mainSrc));

  section("package.json：verify 脚本与总闸");

  const pkg = JSON.parse(read("package.json") || "{}");

  check("verify:stdio 脚本存在", pkg.scripts?.["verify:stdio"] === "node scripts/verify-stdio.ts");
  check("verify:static 收录了 verify-stdio（新脚本必须进总闸，否则等于没测）",
    String(pkg.scripts?.["verify:static"] ?? "").includes("verify-stdio"));

  console.log(`\n${fail === 0 ? "✅" : "❌"} verify-stdio: ${pass} 通过 / ${fail} 失败`);

  // 进程自然退出：process.exit() 会抢在 stdout 的异步写前面，把最后的汇总行截掉。
  process.exitCode = fail === 0 ? 0 : 1;
}
