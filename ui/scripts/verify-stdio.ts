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

/** 子进程模式：先同步写一行，让 stdout 管道进入「有读者」状态；父进程随即 destroy 读端。 */
const mode = process.argv[2];

if (mode === "--child" || mode === "--control") {
  // --child 装护栏；--control 不装，用来反向自证这个场景确实会炸。
  const state = mode === "--child" ? installStdioGuard() : null;

  console.log("pipe-probe");

  let n = 0;

  const timer = setInterval(() => {
    if (state) writeConsole(state, "log", `line ${n}`);
    else console.log(`line ${n}`);

    n += 1;

    if (n >= 20) {
      clearInterval(timer);
      process.stderr.write(`survived ${n}\n`);
      process.exit(0);
    }
  }, 10);
} else {
  await checkAll();
}

interface ChildResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

/** 起一个子进程并在它写完第一行后掐掉 stdout 读端。 */
function runChild(flag: string): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [import.meta.filename, flag], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });

    // 与 issue 现场同形：读端消失。子进程随后的每一次 console 写都会拿到 EPIPE。
    child.stdout.destroy();

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${flag} 子进程 5s 未退出`));
    }, 5_000);

    child.once("error", (e) => { clearTimeout(timer); reject(e); });
    child.once("exit", (code, signal) => { clearTimeout(timer); resolve({ code, signal, stderr }); });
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
    `code=${guarded.code} signal=${guarded.signal}`);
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

  process.exit(fail === 0 ? 0 : 1);
}
