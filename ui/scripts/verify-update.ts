// Quaver — 应用自更新纯逻辑单测（纯 Node，不需要浏览器/Electron）。
// ui/src/lib/update-core.ts 是版本解析/比较、安装包匹配、release notes 渲染的唯一真相，
// 这里用 vite build 打包后直接跑断言 —— 改比较规则先来这补用例。
// 末尾还有一段**源码级接线断言**：渠道切换这条链（updater 判定 → 弹窗措辞 → 设置页入口）
// 拆在三个文件里，纯逻辑单测覆盖不到「有没有接上」。
// 跑： node scripts/verify-update.ts
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { build as viteBuild } from "vite";
import { viewsSource } from "./views-source.ts";
import { viewSource } from "./views-source.ts";

const UI_ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUT_DIR = mkdtempSync(join(tmpdir(), "quaver-upd-"));
const OUT = join(OUT_DIR, "bundle.mjs");

// 临时入口：update-core 是纯逻辑（无 DOM / 无桥），单文件 lib 打包即可
writeFileSync(join(OUT_DIR, "entry.ts"), `export * from ${JSON.stringify(join(UI_ROOT, "src/lib/update-core.ts"))};`);

const res = await viteBuild({
  configFile: false,
  logLevel: "error",
  build: {
    write: false,
    target: "esnext",
    minify: false,
    lib: { entry: join(OUT_DIR, "entry.ts"), formats: ["es"], fileName: () => "bundle.mjs" },
  },
});

const chunk = res[0].output.find((o) => o.type === "chunk");

writeFileSync(OUT, chunk.code);

const C = await import(OUT);

let failed = 0;
const section = (t) => console.log(`\n=== ${t} ===`);
const check = (name, ok, extra = "") => { console.log(`${ok ? "✓" : "✗"} ${name}${!ok && extra ? ` — ${extra}` : ""}`); if (!ok) failed++; };
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
const has = (src, n) => src.includes(n);
const re = (src, rx) => rx.test(src);

// 注释里提到某个标识符会被 includes 命中（踩过），源码级断言一律先剥注释
const noComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
const readSrc = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

/** 取 A 到 B 之间的源码（跨函数断言用，避免命中同名的别处） */
const slice = (src, a, b) => {
  const i = src.indexOf(a);
  const j = i < 0 ? -1 : src.indexOf(b, i);

  return i < 0 || j < 0 ? "" : src.slice(i, j);
};

/** release fixture：assets 传 [文件名, 大小] */
const rel = (tag, assets: [string, number][] = [], extra = {}) => ({
  tag, name: tag, prerelease: false, publishedAt: "2026-10-07T02:00:00Z", body: "", ...extra,
  assets: assets.map(([name, size]) => ({ name, size, url: `https://github.com/x/releases/download/${tag}/${name}` })),
});

// ——— 版本解析 ———
section("版本解析");

eq("纯 semver", C.parseVersion("1.2.3"), { semver: [1, 2, 3], pre: "", sha: "", nightly: false, beta: false });

eq("容忍 v 前缀（git describe 态的 __APP_VERSION__）", C.parseVersion("v1.2.3"), { semver: [1, 2, 3], pre: "", sha: "", nightly: false, beta: false });

eq("nightly 完整形态（resolve-version 输出）", C.parseVersion("1.2.0-abc1234-nightly"), { semver: [1, 2, 0], pre: "abc1234-nightly", sha: "abc1234", nightly: true, beta: false });

eq("nightly 产物名形态（无 -nightly 后缀）", C.parseVersion("1.2.0-abc1234"), { semver: [1, 2, 0], pre: "abc1234", sha: "abc1234", nightly: true, beta: false });

eq("beta 带序号", C.parseVersion("v1.5.0-beta.1"), { semver: [1, 5, 0], pre: "beta.1", sha: "", nightly: false, beta: true });

eq("beta 大小写不敏感、无序号也认", C.parseVersion("1.5.0-Beta"), { semver: [1, 5, 0], pre: "beta", sha: "", nightly: false, beta: true });

check("非版本串返回 null", C.parseVersion("nightly") === null && C.parseVersion("") === null);

check("未知 prerelease（rc 等）保守返回 null，不误判成 stable", C.parseVersion("1.2.3-rc1") === null);

eq("展示规范化去 v", C.normalizeVersion("v1.2.2"), "1.2.2");

check("1.2.10 > 1.2.9（数值比较不是字符串）", C.cmpSemver([1, 2, 10], [1, 2, 9]) > 0);

check("2.0.0 > 1.99.99", C.cmpSemver([2, 0, 0], [1, 99, 99]) > 0);

eq("相等", C.cmpSemver([1, 2, 3], [1, 2, 3]), 0);

// prerelease 段比较（semver §11）：正式版 > 预发布；beta.2 > beta.1；数字 < 字母数字
check("正式版 > 预发布", C.cmpPre("", "beta.1") > 0);

check("beta.2 > beta.1", C.cmpPre("beta.2", "beta.1") > 0);

check("beta.10 > beta.9（数值比较）", C.cmpPre("beta.10", "beta.9") > 0);

check("beta > beta.1（同前缀短者更小）", C.cmpPre("beta.1", "beta") > 0);

check("完整版本比较含 prerelease", C.cmpVersion(C.parseVersion("1.5.0-beta.2"), C.parseVersion("1.5.0-beta.1")) > 0);

check("同版号正式版 > beta", C.cmpVersion(C.parseVersion("1.5.0"), C.parseVersion("1.5.0-beta.1")) > 0);

// ——— 更新判定：stable ———
section("stable 渠道判定");

{
  const d = C.decideUpdate("1.2.0", "stable", C.normalizeRelease({ tag_name: "v1.2.3" }));
  check("低版本 → 有更新", d.available === true && d.latestDisplay === "v1.2.3" && d.key === "stable:v1.2.3", JSON.stringify(d));
  check("同版本 → 无更新", C.decideUpdate("1.2.3", "stable", C.normalizeRelease({ tag_name: "v1.2.3" })).available === false);
  check("回滚（当前更高）→ 无更新", C.decideUpdate("1.2.4", "stable", C.normalizeRelease({ tag_name: "v1.2.3" })).available === false);
  check("nightly 构建切回 stable：更高正式版仍提示", C.decideUpdate("1.2.4-abc1234-nightly", "stable", C.normalizeRelease({ tag_name: "v1.3.0" })).available === true);
  check("nightly 构建 ≥ 同版号正式版 → 同渠道升级不提示（换渠道另判，见「渠道切换判定」）", C.decideUpdate("1.2.4-abc1234-nightly", "stable", C.normalizeRelease({ tag_name: "v1.2.4" })).available === false);
  check("坏 tag → error", "error" in C.decideUpdate("1.2.0", "stable", C.normalizeRelease({ tag_name: "not-a-version" })));
}

// ——— 更新判定：nightly ———
section("nightly 渠道判定");

{
  const assets = [["Quaver-1.2.0-bbb2222-x86_64.AppImage", 100], ["Quaver-1.2.0-bbb2222-aarch64.AppImage", 100]];
  const r = C.normalizeRelease({ tag_name: "nightly", prerelease: true, published_at: "2026-10-07T02:00:00Z", assets: assets.map(([n, s]) => ({ name: n, size: s, browser_download_url: `https://x/${n}` })) });
  const d = C.decideUpdate("1.2.0-aaa1111-nightly", "nightly", r);
  check("同版号不同 sha → 有新构建", d.available === true, JSON.stringify(d));
  check("nightly 展示认渠道不造版本号", d.latestDisplay === "Nightly", d.latestDisplay);
  check("构建时间透传（published_at）", d.latestDate === "2026-10-07T02:00:00Z");
  eq("跳过键含构建身份", d.key, "nightly:1.2.0-bbb2222");
  check("同 sha → 无更新", C.decideUpdate("1.2.0-bbb2222-nightly", "nightly", r).available === false);
  check("更高版号 → 有更新", C.decideUpdate("1.2.0-aaa1111-nightly", "nightly", C.normalizeRelease({ tag_name: "nightly", assets: [{ name: "Quaver-1.2.1-bbb2222-x86_64.AppImage", size: 1, browser_download_url: "https://x/1" }] })).available === true);
  check("回滚（更高版号本地构建）→ 无更新", C.decideUpdate("1.2.2-aaa1111-nightly", "nightly", r).available === false);
  check("stable 构建跑 nightly 渠道：同版号 nightly 也提示", C.decideUpdate("1.2.0", "nightly", r).available === true);
  check("产物解析不出构建标识 → error", "error" in C.decideUpdate("1.2.0", "nightly", C.normalizeRelease({ tag_name: "nightly", assets: [{ name: "README.txt", size: 1, browser_download_url: "https://x/1" }] })));
}

// ——— 更新判定：beta ———
section("beta 渠道判定");

{
  const betaRel = (tag, opts = {}) => C.normalizeRelease({
    tag_name: tag, prerelease: true, published_at: "2026-10-07T02:00:00Z",
    assets: [{ name: `Quaver-${tag.replace(/^v/, "")}-x86_64.AppImage`, size: 100, browser_download_url: `https://x/${tag}` }],
    ...opts,
  });

  const d = C.decideUpdate("1.4.0", "beta", betaRel("v1.5.0-beta.2"));
  check("正式版 → 更高 beta：有更新", d.available === true && d.relation === "upgrade", JSON.stringify(d));
  eq("beta 展示用版本号", d.latestDisplay, "v1.5.0-beta.2");
  eq("beta 跳过键", d.key, "beta:v1.5.0-beta.2");
  check("beta.2 → beta.1（回退）不提示", C.decideUpdate("1.5.0-beta.2", "beta", betaRel("v1.5.0-beta.1")).available === false);
  check("beta.1 → beta.2（同版号新序号）提示", C.decideUpdate("1.5.0-beta.1", "beta", betaRel("v1.5.0-beta.2")).available === true);
  check("同一份 beta（同 tag）不提示", C.decideUpdate("1.5.0-beta.2", "beta", betaRel("v1.5.0-beta.2")).available === false);
  check("同版号正式版 → beta：同渠道升级不提示（换渠道另判）", C.decideUpdate("1.5.0", "beta", betaRel("v1.5.0-beta.2")).available === false);
  check("nightly 构建 → 更高 beta：顺带升版提示", C.decideUpdate("1.4.0-abc1234-nightly", "beta", betaRel("v1.5.0-beta.2")).available === true);
  check("非 prerelease 的 beta tag → error（必须是预发布）", "error" in C.decideUpdate("1.4.0", "beta", betaRel("v1.5.0-beta.2", { prerelease: false })));
  check("tag 不含 beta → error", "error" in C.decideUpdate("1.4.0", "beta", C.normalizeRelease({ tag_name: "v1.5.0", prerelease: true })));
  check("坏 tag → error", "error" in C.decideUpdate("1.4.0", "beta", betaRel("beta")));
}

// ——— beta 渠道选版（GitHub 没有 latest-prerelease 接口，自己从列表里挑）———
section("beta 渠道选版");

{
  const raw = (tag, prerelease, published = "2026-10-07T02:00:00Z") => ({
    tag_name: tag, prerelease, published_at: published, body: "",
    assets: [{ name: `Quaver-${tag.replace(/^v/, "")}-x86_64.AppImage`, size: 1, browser_download_url: `https://x/${tag}` }],
  });

  const list = [
    raw("v1.5.0", false),                                 // 正式版 → 排除
    raw("nightly", true),                                 // 每夜版（tag 不含 beta）→ 排除
    raw("v1.5.0-beta.1", true, "2026-10-01T00:00:00Z"),
    raw("v1.5.0-beta.2", true, "2026-10-05T00:00:00Z"),
    raw("v1.4.0-beta.9", true, "2026-10-08T00:00:00Z"),   // 发布时间更晚但版本更低
  ];

  const picked = C.pickBetaRelease(list);
  check("只认 prerelease 且 tag 含 beta", picked?.tag === "v1.5.0-beta.2", JSON.stringify(picked?.tag));
  check("取 semver 最大（不按发布时间先后）", picked?.tag === "v1.5.0-beta.2");
  check("没有符合的 → null", C.pickBetaRelease([raw("v1.5.0", false), raw("nightly", true)]) === null);
  check("非法输入 → null", C.pickBetaRelease(null) === null && C.pickBetaRelease("x") === null);
}

// ——— 安装包匹配（平台 × 架构；CI 产物命名见 build.yml）———
section("安装包匹配");

{
  const full = [
    ["Quaver-1.2.3-x86_64.AppImage", 1],
    ["Quaver-1.2.3-aarch64.AppImage", 1],
    ["Quaver-1.2.3-x64.exe", 1],
    ["Quaver-1.2.3-arm64.exe", 1],
    ["Quaver-1.2.3-arm64.dmg", 1],
    ["Quaver-1.2.3-loong64.deb", 1],
  ];

  const A = (list) => C.normalizeRelease({ tag_name: "v1", assets: list.map(([n, s]) => ({ name: n, size: s, browser_download_url: `https://x/${n}` })) }).assets;
  eq("linux x64 → x86_64 AppImage", C.pickAsset("linux", "x64", A(full))?.asset.name, "Quaver-1.2.3-x86_64.AppImage");
  eq("linux arm64 → aarch64 AppImage", C.pickAsset("linux", "arm64", A(full))?.asset.name, "Quaver-1.2.3-aarch64.AppImage");
  eq("linux loong64 → deb", C.pickAsset("linux", "loong64", A(full))?.asset.name, "Quaver-1.2.3-loong64.deb");
  eq("loongarch64 同义命名也认", C.pickAsset("linux", "loong64", A([["Quaver-1.2.3-loongarch64.deb", 1]]))?.asset.name, "Quaver-1.2.3-loongarch64.deb");
  eq("win32 x64 → x64 exe", C.pickAsset("win32", "x64", A(full))?.asset.name, "Quaver-1.2.3-x64.exe");
  eq("win32 arm64 → arm64 exe", C.pickAsset("win32", "arm64", A(full))?.asset.name, "Quaver-1.2.3-arm64.exe");
  eq("darwin arm64 → dmg", C.pickAsset("darwin", "arm64", A(full))?.asset.name, "Quaver-1.2.3-arm64.dmg");
  check("darwin x64 无产物（构建已裁撤）→ null", C.pickAsset("darwin", "x64", A(full)) === null);
  check("linux x64 不误配 loong64 deb", C.pickAsset("linux", "x64", A([["Quaver-1.2.3-loong64.deb", 1]])) === null);
  check("无匹配 → null", C.pickAsset("linux", "x64", A([["latest.yml", 1]])) === null);

  // Linux 按当前运行方式挑包：AppImage 运行 → AppImage 原位替换；发行版包安装 → deb/rpm 交 xdg-open。
  const distro = A([
    ["Quaver-1.2.3-x86_64.AppImage", 1],
    ["Quaver-1.2.3-amd64.deb", 1],     // deb 的 ${arch} 宏 = amd64
    ["Quaver-1.2.3-x86_64.rpm", 1],    // rpm 的 ${arch} 宏 = x86_64
  ]);

  eq("AppImage 运行（无 prefer）→ 仍挑 AppImage", C.pickAsset("linux", "x64", distro)?.kind, "appimage");
  eq("deb 安装（prefer=deb）→ 挑 deb", C.pickAsset("linux", "x64", distro, "deb")?.asset.name, "Quaver-1.2.3-amd64.deb");
  eq("rpm 安装（prefer=rpm）→ 挑 rpm", C.pickAsset("linux", "x64", distro, "rpm")?.asset.name, "Quaver-1.2.3-x86_64.rpm");
  check("prefer=rpm 但无 rpm → null（不回退 AppImage，避免拿到换不了的包）", C.pickAsset("linux", "x64", A([["Quaver-1.2.3-x86_64.AppImage", 1], ["Quaver-1.2.3-amd64.deb", 1]]), "rpm") === null);
  check("prefer=deb 但无 deb → null", C.pickAsset("linux", "x64", A([["Quaver-1.2.3-x86_64.AppImage", 1], ["Quaver-1.2.3-x86_64.rpm", 1]]), "deb") === null);

  // Flatpak 与 deb/rpm 同口径：/.flatpak-info 在位 → prefer=flatpak 挑离线 bundle（CI 产物名 Quaver-<ver>-<arch>.flatpak）
  const fp = A([
    ["Quaver-1.2.3-x86_64.AppImage", 1],
    ["Quaver-1.2.3-amd64.deb", 1],
    ["Quaver-1.2.3-x86_64.flatpak", 1],
    ["Quaver-1.2.3-aarch64.flatpak", 1],
  ]);

  eq("flatpak 安装（prefer=flatpak）→ 挑 x86_64 bundle", C.pickAsset("linux", "x64", fp, "flatpak")?.asset.name, "Quaver-1.2.3-x86_64.flatpak");
  eq("flatpak arm64 → aarch64 bundle", C.pickAsset("linux", "arm64", fp, "flatpak")?.asset.name, "Quaver-1.2.3-aarch64.flatpak");
  check("prefer=flatpak 但无 flatpak → null（不回退 deb/AppImage）", C.pickAsset("linux", "x64", A([["Quaver-1.2.3-x86_64.AppImage", 1], ["Quaver-1.2.3-amd64.deb", 1]]), "flatpak") === null);
  eq("无 prefer 时 flatpak 不抢 AppImage 的优先位", C.pickAsset("linux", "x64", fp)?.kind, "appimage");

  // pacman：CI 产物是 .pkg.tar.zst（produce 后用 .endsWith 匹配，复合后缀别被 .tar/.zst 抢走）
  const pac = A([
    ["Quaver-1.2.3-x86_64.AppImage", 1],
    ["Quaver-1.2.3-amd64.deb", 1],
    ["Quaver-1.2.3-x86_64.pkg.tar.zst", 1],
    ["Quaver-1.2.3-aarch64.pkg.tar.zst", 1],
  ]);

  eq("pacman 安装（prefer=pacman）→ 挑 x86_64 包", C.pickAsset("linux", "x64", pac, "pacman")?.asset.name, "Quaver-1.2.3-x86_64.pkg.tar.zst");
  eq("pacman arm64 → aarch64 包", C.pickAsset("linux", "arm64", pac, "pacman")?.asset.name, "Quaver-1.2.3-aarch64.pkg.tar.zst");
  check("prefer=pacman 但无 pacman → null（不回退 deb/AppImage）", C.pickAsset("linux", "x64", A([["Quaver-1.2.3-x86_64.AppImage", 1], ["Quaver-1.2.3-amd64.deb", 1]]), "pacman") === null);
  eq("无 prefer 时 pacman 不抢 AppImage 的优先位", C.pickAsset("linux", "x64", pac)?.kind, "appimage");

  // sha256 = GitHub API assets[].digest（"sha256:<hex>"）；缺省/畸形 → 空串（跳过校验）
  const withDigest = C.normalizeRelease({ tag_name: "v1.2.3", assets: [
    { name: "Quaver-1.2.3-x86_64.AppImage", size: 1, browser_download_url: "https://x/a", digest: "sha256:DEADBEEFdeadbeef00112233445566778899aabbccddeeff0011223344556677" },
    { name: "Quaver-1.2.3-amd64.deb", size: 1, browser_download_url: "https://x/d" },
    { name: "Quaver-1.2.3-x86_64.rpm", size: 1, browser_download_url: "https://x/r", digest: "sha512:not-this-algo" },
  ] }).assets;

  eq("digest 去前缀、小写落进 sha256", withDigest[0].sha256, "deadbeefdeadbeef00112233445566778899aabbccddeeff0011223344556677");
  eq("无 digest → 空串", withDigest[1].sha256, "");
  eq("非 sha256 digest → 空串", withDigest[2].sha256, "");
}

// ——— Linux 包管理器安装命令（下载后经 kdialog/zenity 确认再执行的那一条）———
section("包管理器安装命令");

{
  const q = C.shellQuote;

  eq("shell: 常规路径加单引号", q("/home/a/Quaver.deb"), "'/home/a/Quaver.deb'");
  eq("shell: 空格不拆词", q("/home/a b/Q.deb"), "'/home/a b/Q.deb'");
  eq("shell: 撇号转义为 '\\''", q("/home/o'brien/Q.deb"), "'/home/o'\\''brien/Q.deb'");
  eq("shell: 反引号/$( ) 都在单引号里失去语义", q("/tmp/$(id)`id`.deb"), "'/tmp/$(id)`id`.deb'");

  const p = "/home/a/Downloads/Quaver-2.0.0-amd64.deb";

  eq("deb: pkexec apt install <abs> -y", C.installCommandFor("deb", "apt", p), `pkexec apt install '${p}' -y`);
  eq("deb 系备选 oma", C.installCommandFor("deb", "oma", p), `pkexec oma install '${p}' -y`);
  eq("rpm: pkexec dnf in <abs> -y", C.installCommandFor("rpm", "dnf", "/home/a/Q.rpm"), "pkexec dnf in '/home/a/Q.rpm' -y");
  eq("rpm: zypper --no-gpg-checks in --no-confirm --no-recommends <abs>（参数全在包路径前）",
    C.installCommandFor("rpm", "zypper", "/home/a/Q.rpm"),
    "pkexec zypper --no-gpg-checks in --no-confirm --no-recommends '/home/a/Q.rpm'");
  eq("rpm: zypper argv 包路径放最后（不丢参数顺序）",
    C.installArgvFor("rpm", "zypper", "/home/a b/Q.rpm"),
    ["pkexec", "zypper", "--no-gpg-checks", "in", "--no-confirm", "--no-recommends", "/home/a b/Q.rpm"]);
  eq("pacman: pacman -U --noconfirm <abs>（非 root 经 pkexec）", C.installCommandFor("pacman", "pacman", "/home/a/Q.pkg.tar.zst"), "pkexec pacman -U --noconfirm '/home/a/Q.pkg.tar.zst'");
  eq("pacman: 已是 root 时不再 pkexec", C.installCommandFor("pacman", "pacman", "/home/a/Q.pkg.tar.zst", { root: true }), "pacman -U --noconfirm '/home/a/Q.pkg.tar.zst'");
  eq("deb: root 时也不 pkexec", C.installCommandFor("deb", "apt", p, { root: true }), `apt install '${p}' -y`);
  eq("flatpak: install --or-update -y --noninteractive <abs>（不提 pkexec，polkit 自己弹）",
    C.installCommandFor("flatpak", "flatpak", "/home/a/Q.flatpak"),
    "flatpak install --or-update -y --noninteractive '/home/a/Q.flatpak'");
  eq("flatpak: 用户级安装带 --user",
    C.installCommandFor("flatpak", "flatpak", "/home/a/Q.flatpak", { user: true }),
    "flatpak install --or-update -y --noninteractive --user '/home/a/Q.flatpak'");
  eq("installArgvFor 与展示命令同源（不经 shell 二次解释）",
    C.installArgvFor("deb", "apt", "/home/a b's/Q.deb"),
    ["pkexec", "apt", "install", "/home/a b's/Q.deb", "-y"]);

  check("包型白名单只认四种", C.isLinuxPkgKind("deb") && C.isLinuxPkgKind("pacman") && !C.isLinuxPkgKind("appimage") && !C.isLinuxPkgKind("exe"));
  check("工具候选：deb 优先 apt、备选 oma", JSON.stringify(C.LINUX_PKG_TOOLS.deb) === JSON.stringify(["apt", "oma"]));
  check("工具候选：rpm 优先 zypper、备选 dnf", JSON.stringify(C.LINUX_PKG_TOOLS.rpm) === JSON.stringify(["zypper", "dnf"]));
  check("后缀白名单：pacman 是复合后缀", C.LINUX_PKG_SUFFIX.pacman === ".pkg.tar.zst" && C.LINUX_PKG_SUFFIX.deb === ".deb");
  eq("确认框工具：优先 kdialog，其次 zenity", [...C.LINUX_CONFIRM_TOOLS], ["kdialog", "zenity"]);
  check("flatpak 用户级安装识别（~/.local/share/flatpak）",
    C.isUserFlatpakInfo("[Instance]\napp-path=/home/a/.local/share/flatpak/app/red._0w0.quaver/x86_64/branch/c1/files\n", { home: "/home/a" }));
  check("flatpak 用户级安装识别（XDG_DATA_HOME / FLATPAK_USER_DIR）",
    C.isUserFlatpakInfo("runtime-path=/data/flatpak/runtime/org.foo/x86_64/1/c2/files\n", { dataHome: "/data" })
    && C.isUserFlatpakInfo("app-path=/opt/flatpak/app/red._0w0.quaver/x86_64/branch/c1/files\n", { userDir: "/opt/flatpak" }));
  check("flatpak 系统级安装不带 --user",
    !C.isUserFlatpakInfo("[Instance]\napp-path=/var/lib/flatpak/app/red._0w0.quaver/x86_64/branch/c1/files\n", { home: "/home/a" }));
}

// ——— 安装失败原因归纳（主进程捞日志、前端展示为什么退出）———
section("安装失败原因归纳");

{
  const zypperOut = "Loading repository data...\nReading installed packages...\nProblem: package quaver-1.2.3.x86_64 requires libfoo, but none of the providers can be installed\nError: Package not found: -y\n";
  const z = C.summarizeInstallFailure(104, null, false, zypperOut);
  check("非零退出：summary 带退出码与错误行", z.summary.includes("退出码 104") && z.summary.includes("Error: Package not found"), z.summary);
  check("非零退出：detail 保留包管理器输出末尾供前端展示", z.detail.includes("Problem:") && z.detail.includes("Package not found"), z.detail);

  const ansi = C.summarizeInstallFailure(1, null, false, "\u001b[31mError: dependency conflict\u001b[0m\n");
  check("去 ANSI 颜色码，错误行干净可读", ansi.summary.includes("Error: dependency conflict") && !ansi.summary.includes("\u001b"), ansi.summary);

  const sig = C.summarizeInstallFailure(null, "SIGKILL", false, "Killed");
  check("被信号杀死（未拿到退出码）：说明非正常退出与信号名", sig.summary.includes("SIGKILL") && sig.summary.includes("非正常退出"), sig.summary);

  const silent = C.summarizeInstallFailure(127, null, false, "");
  check("无任何输出也不留空因", silent.summary.includes("退出码 127") && silent.summary.length > 5, silent.summary);
}

// ——— release notes 迷你渲染（第三方内容，注入面必须为零）———
section("更新日志渲染");

{
  const md = [
    "# What's Changed",
    "## 新功能",
    "- 支持 **自动更新**，详见 [发布页](https://github.com/team-quaver/quaver-music/releases)",
    "- 裸链接 https://example.com/a 和行内代码 `cfg(\"x\")`",
    "",
    "```bash",
    "echo \"**不渲染**\"",
    "```",
  ].join("\n");

  const html = C.renderNotes(md);
  check("标题", html.includes("<h4>What&#39;s Changed</h4>"), html);
  check("列表", html.includes("<li>"), html);
  check("粗体", html.includes("<b>自动更新</b>"), html);
  check("显式链接", html.includes('href="https://github.com/team-quaver/quaver-music/releases"'), html);
  check("裸链接", html.includes(">https://example.com/a</a>"), html);
  check("行内代码", html.includes("<code>cfg(&quot;x&quot;)</code>"), html);
  check("围栏代码块整体转义", html.includes("echo &quot;**不渲染**&quot;"), html);
  check("HTML 注入被转义", C.renderNotes("<script>alert(1)</script>").includes("<script>") === false);
  check("javascript: 链接不生成 <a>", C.renderNotes("[点我](javascript:alert(1))").includes("<a ") === false, C.renderNotes("[点我](javascript:alert(1))"));
  // 文本节点里允许出现转义后的 onmouseover 字样；<a> 属性里绝不允许
  const hostile = C.renderNotes('[x](https://a" onmouseover="alert(1))');
  const anchors = hostile.match(/<a [^>]*>/g) ?? [];
  check("事件句柄注入不进 <a> 属性", anchors.length > 0 && anchors.every((a) => !a.includes("onmouseover")), anchors.join(" | "));
  check("图片渲染（release 截图）", C.renderNotes("![截图](https://user-images.githubusercontent.com/u/1/a.png)")
    .includes('<img src="https://user-images.githubusercontent.com/u/1/a.png" alt="截图"'), C.renderNotes("![截图](https://user-images.githubusercontent.com/u/1/a.png)"));
  check("非 http(s) 图片不生成 <img>", C.renderNotes("![x](javascript:alert(1))").includes("<img") === false);
  check("HTML <img> 标签渲染（GitHub 手写截图）", (() => {
    const h = C.renderNotes('<img src="https://github.com/user-attachments/assets/abc" width="360" alt="截图">');

    return h.includes('src="https://github.com/user-attachments/assets/abc"')
      && h.includes('width="360"') && h.includes('alt="截图"') && h.includes('loading="lazy"') && h.includes("<img ");
  })());
  check("非 https 的 HTML img 丢弃", C.renderNotes('<img src="http://a.b/x.png">').includes("<img") === false);
  check("HTML img 事件属性被丢弃", C.renderNotes('<img src="https://a.b/x.png" onerror="alert(1)">').includes("onerror") === false);
  check("HTML img 非法宽高被丢弃", !C.renderNotes('<img src="https://a.b/x.png" width="100)alert(1)">').includes("100)"));
  {
    const q = C.renderNotes("> 注意这是**引用**\n> 第二行\n\n正文");
    check("引用块", q.includes("<blockquote><p>注意这是<b>引用</b></p><p>第二行</p></blockquote>"), q);
    check("引用后接段落", q.trimEnd().endsWith("<p>正文</p>"), q);
  }

  check("空 body 有占位", C.renderNotes("").includes("没有填写更新说明"));
}

// ——— 构建渠道判定（当前构建属于哪个渠道）———
section("构建渠道判定");

check("纯 semver → stable（含 v 前缀）", C.buildChannel("1.2.3") === "stable" && C.buildChannel("v1.2.3") === "stable");

check("带短 sha → nightly（两种写法都认）", C.buildChannel("1.2.0-abc1234-nightly") === "nightly" && C.buildChannel("1.2.0-abc1234") === "nightly");

check("带 beta 段 → beta", C.buildChannel("v1.5.0-beta.1") === "beta" && C.buildChannel("1.5.0-Beta") === "beta");

check("解析不出的脏串保守按 stable（例如 dev 的 git describe 残次品）", C.buildChannel("nightly") === "stable" && C.buildChannel("") === "stable");

eq("构建描述：正式版", C.describeBuild("v1.2.3"), "Stable v1.2.3");

eq("构建描述：nightly 带短 sha", C.describeBuild("1.2.0-abc1234-nightly"), "Nightly 1.2.0-abc1234");

eq("构建描述：beta 带 prerelease 序号", C.describeBuild("1.5.0-beta.1"), "Beta v1.5.0-beta.1");

// ——— 渠道切换判定（decideUpdate opts.switch）———
// 与同渠道升级是两套判据：换渠道只排除「同一份构建」，同版号 / 回退都要能提示。
section("渠道切换判定");

{
  const nightlyRel = C.normalizeRelease({
    tag_name: "nightly", prerelease: true, published_at: "2026-10-07T02:00:00Z",
    assets: [{ name: "Quaver-1.2.0-bbb2222-x86_64.AppImage", size: 100, browser_download_url: "https://x/1" }],
  });

  const st = (v) => C.normalizeRelease({ tag_name: v });

  // 核心回归：nightly 构建同版号切回 stable。不 switch 时按同渠道升级语义（不提示），
  // 带 switch 必须提示 —— 否则切到 nightly 之后永远回不到 stable（正式版不会为了某份 nightly 抬版本号）。
  const plain = C.decideUpdate("1.2.0-abc1234-nightly", "stable", st("v1.2.0"));
  check("同版号回 stable：默认（同渠道升级）不提示", plain.available === false && plain.switching === false, JSON.stringify(plain));
  const back = C.decideUpdate("1.2.0-abc1234-nightly", "stable", st("v1.2.0"), { switch: true });
  check("同版号回 stable：切换模式提示", back.available === true && back.switching === true && back.relation === "same", JSON.stringify(back));
  eq("切换目标标识", back.targetLabel, "v1.2.0");
  eq("切换键带 switch 前缀（与升级键互不吞提醒）", back.key, "switch:v1.2.0");

  const down = C.decideUpdate("1.3.0-abc1234-nightly", "stable", st("v1.2.0"), { switch: true });
  check("nightly 版号更高 → 回 stable 标回退，但仍允许（用户明确要 Stable）", down.available === true && down.relation === "downgrade");
  const up = C.decideUpdate("1.2.0-bbb2222-nightly", "stable", st("v1.3.0"), { switch: true });
  check("正式版更高 → 回 stable 顺带升版", up.available === true && up.relation === "upgrade");

  const toN = C.decideUpdate("1.2.0", "nightly", nightlyRel, { switch: true });
  check("stable 同版号 → 切到 nightly：提示", toN.available === true && toN.switching === true && toN.relation === "same");
  eq("nightly 目标标识带短 sha", toN.targetLabel, "1.2.0-bbb2222");
  eq("nightly 切换键", toN.key, "switch:1.2.0-bbb2222");
  const dn = C.decideUpdate("1.5.0", "nightly", nightlyRel, { switch: true });
  check("stable 版号更高 → 切到 nightly 标回退", dn.available === true && dn.relation === "downgrade");

  const same = C.decideUpdate("1.2.0-bbb2222-nightly", "nightly", nightlyRel, { switch: true });
  check("同一份 nightly 构建（同版号同 sha）→ 切换模式也不提示", same.available === false && same.relation === "same");

  // beta 参与三向切换：stable ↔ beta ↔ nightly 都要能提示（含版本号回退 / 同版号换构建）
  const betaRel = C.normalizeRelease({
    tag_name: "v1.2.0-beta.1", prerelease: true, published_at: "2026-10-07T02:00:00Z",
    assets: [{ name: "Quaver-1.2.0-beta.1-x86_64.AppImage", size: 100, browser_download_url: "https://x/b1" }],
  });

  const toB = C.decideUpdate("1.2.0", "beta", betaRel, { switch: true });
  check("stable 同版号 → 切到 beta：提示（beta 有版号，标回退）", toB.available === true && toB.switching === true && toB.relation === "downgrade", JSON.stringify(toB));
  eq("beta 切换目标标识", toB.targetLabel, "v1.2.0-beta.1");
  eq("beta 切换键", toB.key, "switch:v1.2.0-beta.1");
  const bBack = C.decideUpdate("1.2.0-beta.1", "stable", st("v1.1.0"), { switch: true });
  check("beta 版号更高 → 切回 stable 标回退，但仍允许", bBack.available === true && bBack.relation === "downgrade");
  const bToN = C.decideUpdate("1.2.0-beta.1", "nightly", nightlyRel, { switch: true });
  check("beta → nightly：提示（换渠道）", bToN.available === true && bToN.switching === true);
  const nToB = C.decideUpdate("1.2.0-bbb2222-nightly", "beta", betaRel, { switch: true });
  check("nightly → beta：提示（换渠道）", nToB.available === true && nToB.switching === true);
  const bSame = C.decideUpdate("1.2.0-beta.1", "beta", betaRel, { switch: true });
  check("同一份 beta（同 tag）→ 切换模式也不提示", bSame.available === false && bSame.relation === "same");

  const upg = C.decideUpdate("1.2.0", "stable", st("v1.2.3"), { switch: false });
  check("switch:false 与不传等价（同渠道升级路径不变）", upg.available === true && upg.switching === false && upg.relation === "upgrade");
  check("坏版本号在切换模式下仍然报错", "error" in C.decideUpdate("nope", "nightly", nightlyRel, { switch: true }));
  check("坏 tag 在切换模式下仍然报错", "error" in C.decideUpdate("1.2.0-abc1234-nightly", "stable", st("not-a-version"), { switch: true }));
}

// ——— 接线（源码级）：渠道切换这条链拆在三个文件里，纯逻辑单测覆盖不到「有没有接上」———
section("渠道切换接线");

{
  const updater = noComments(readSrc("src/lib/updater.ts"));
  const dialog = noComments(readSrc("src/components/UpdateDialog.ts"));
  const views = viewsSource();
  const settings = noComments(viewSource("settings")); // 视图拆分后：设置页就是 src/views/settings.ts
  check("抠到 settingsView 源码", settings.length > 2000, `${settings.length} 字符`);

  check("updater: 当前构建渠道由版本串判定（不额外落盘）", has(updater, "const installedChannel = buildChannel(current)"));
  check("updater: 选中渠道 ≠ 构建渠道 即切换", has(updater, "const switching = channel !== installedChannel"));
  check("updater: 判定把 switching 传进 decideUpdate", has(updater, "decideUpdate(current, channel, release, { switch: switching })"));
  check("updater: 启动自动检查不弹换渠道提醒（仅打包态弹）",
    has(updater, "opts?.auto && (r.info.skipped || (r.info.switching && !r.info.packaged))"));

  check("弹窗: 切换态换标题（正式版/Beta 用版本号、Nightly 认渠道）",
    has(dialog, "切换到 <b>Nightly</b> 构建") && has(dialog, '"正式版"} <b>') && has(dialog, '" Beta 版"'));
  check("弹窗: 渠道徽标走 channelLabel（stable/beta/nightly 三态）", re(dialog, /const channelName = channelLabel\(info\.channel\)/));
  check("弹窗: 切换态换主按钮措辞", has(dialog, 'const mainLabel = info.switching ? "立即切换" : "立即更新"'));
  check("弹窗: 切换态换跳过措辞", has(dialog, 'const skipLabel = info.switching ? "暂不切换" : "跳过此版本"'));
  check("弹窗: 回退关系单独标 is-risk", has(dialog, "目标版本比当前更低") && has(dialog, 'dangerNote ? " is-risk" : ""'));
  check("弹窗: 目标按钮标签也走 mainLabel（失败回退时别写死「立即更新」）",
    re(dialog, /setMain\(mainLabel, true, startInstall\)/) && re(dialog, /setMain\(selfInstallable \? mainLabel : "打开发布页"/));

  check("设置页: 渠道卡片选了另一个渠道就立刻按切换语义查一次",
    has(settings, "if (next !== was && next !== buildChannel(buildVer))") && re(settings, /checkAndPrompt\(next\)/));
  check("设置页: 渠道说明行（当前运行 / 已选 渠道）", has(views, 'id="upd-channel-note"') && re(settings, /const syncChannel = \(\) => \{/));
  check("设置页: 当前构建版本优先取打包态 app.getVersion()",
    re(settings, /getPlatformInfo\(\)\.then\(\(pf\) => \{[\s\S]{0,200}buildVer = pf\.version/));
}

// ——— 接线（源码级）：安装收尾的平台特性，别在重构里被悄悄抹掉 ———
section("安装收尾接线");

{
  const up = noComments(readSrc("electron/update.ts"));
  const updater = noComments(readSrc("src/lib/updater.ts"));
  // 主进程直接跑 TS 源码：electron/** 里 import 的仓内文件必须同时进 asar，
  // 否则开发态正常、打包态 ERR_MODULE_NOT_FOUND（曾漏掉 src/lib/update-core.ts、
  // src/lib/json-value.ts）。扫全部 electron 源码，别再只盯 update.ts。
  const builder = readFileSync(new URL("../../packages/electron-builder-base.yml", import.meta.url), "utf8");
  const electronRoot = new URL("../electron/", import.meta.url);

  const electronSources = readdirSync(electronRoot, { recursive: true })
    .map(String)
    .filter((f) => f.endsWith(".ts") || f.endsWith(".cts"));

  const crossDirImports = new Set<string>();

  for (const file of electronSources) {
    const src = noComments(readFileSync(new URL(file, electronRoot), "utf8"));

    for (const m of src.matchAll(/from\s+"(\.\.?\/[^"]+)"/g)) {
      const resolved = relative(UI_ROOT, fileURLToPath(new URL(m[1], new URL(file, electronRoot))));

      if (!resolved.startsWith("electron/")) crossDirImports.add(resolved);
    }
  }

  const missing = [...crossDirImports].filter((p) => !builder.includes(`- ${p}`));
  check("打包: electron/ 跨目录 import 的源码都在 files 里", missing.length === 0, missing.join(", "));
  // assisted NSIS 只在 isForceRun && Silent 时拉起应用；更新走 /S 静默 → 少了 --force-run 就装完不启动
  check("Windows: 静默安装器带 --force-run（否则静默装完没人拉起 quaver）",
    re(up, /spawn\(path, \["\/S", "--force-run"\]/));
  // 首装要能自选目录：assisted 安装器 + 目录页（oneClick 模式 electron-builder 不允许该选项）
  const nsis = readFileSync(new URL("../../packages/windows/x86-arm.yml", import.meta.url), "utf8");
  check("Windows 打包: assisted 安装器显示安装目录页",
    re(nsis, /^\s*oneClick:\s*false\s*$/m) && re(nsis, /^\s*allowToChangeInstallationDirectory:\s*true\s*$/m));
  // AppImage 原位替换后 app.relaunch() 默认重启的是只读挂载点里的旧构建 → 必须指到 $APPIMAGE 本体
  check("Linux: AppImage 重启把 execPath 指到 $APPIMAGE 本体",
    re(up, /app\.relaunch\(\{ execPath: appimage \}\)/) && has(up, "process.env.APPIMAGE"));
  // 重启走优雅退出（app.quit 触发 before-quit / will-quit 清理），不再 app.exit(0) 硬切
  check("Linux: 重启走优雅退出（app.relaunch + app.quit，不用 app.exit 跳过收尾）",
    has(up, "app.quit()") && !has(up, "app.exit(0)"));
  // AppImage 自动更新只做原位替换：不再把更新交给 Gear Lever / AppManager
  check("AppImage: 已移除 Gear Lever / AppManager 联动",
    !has(up, "gearlever") && !has(up, "app-manager") && !has(up, "appimage-managers") && !has(up, "run-manager-update"));
  // 目录定位仍走 xdg-open（失败态里给「安装包还在哪」的出口，不与安装混为一谈）
  check("Linux: open-path 走 xdg-open",
    re(up, /spawn\("xdg-open", \[path\]/));
  // Flatpak 与 deb/rpm 同口径：主进程认 /.flatpak-info（先于 os-release，沙箱里的 os-release 是 runtime 的）
  check("update.ts: Flatpak 运行态识别（/.flatpak-info → pkg=flatpak）",
    re(up, /pathExists\("\/\.flatpak-info"\)/) && has(up, 'return "flatpak"'));
  // Linux 按运行方式挑包：渲染层把 pkg（deb/rpm/pacman/flatpak）作为 prefer 传给 pickAsset
  check("updater: Linux 发行版包安装按 pkg 挑 deb/rpm/pacman/flatpak",
    re(updater, /pickAsset\(platform, arch, release\.assets, platform === "linux" && !pf\?\.appimage \? pf\?\.pkg \?\? null : null\)/));

  const dialog = noComments(readSrc("src/components/UpdateDialog.ts"));
  // 包落「下载」目录（原地安装完要删，落 tmp 会被系统清理、用户也无从手动补救）
  check("包管理器更新: 下载落用户「下载」目录（mode=downloads → app.getPath('downloads')）",
    has(up, 'uniqueDest(app.getPath("downloads"), assetBasename(url))'));
  check("包管理器更新: updater 下载模式按包型切 downloads",
    re(updater, /isPackageKind\(picked\.kind\) \? "downloads"/));

  // 下载完不再交系统默认应用（xdg-open 会落到无关程序/静默失败）：改为确认后在后台跑包管理器
  check("包管理器更新: 下载完走 install-linux-package（不再 open-path 安装包）",
    re(updater, /ipc\.invoke\(\{ op: "install-linux-package", kind, path, id \}\)/)
    && !has(updater, 'if (kind === "deb" || kind === "rpm" || kind === "flatpak") return { type: "installer-downloaded"'));
  check("包管理器更新: 弹窗有「安装中」与「确认重启」两态",
    has(dialog, 'setMain("安装中…", false') && has(dialog, "现在重启 Quaver Music 以使用新版本吗")
    && has(dialog, 'setMain("立即重启", true') && has(dialog, "relaunchApp()"));
  check("包管理器更新: 失败时把命令回显出来，安装包留在下载目录",
    has(dialog, 'r.completed') && has(dialog, "安装包仍在"));
  check("包管理器更新: 缺少确认框/安装工具退化成「手动执行命令」",
    has(dialog, 'step.type === "package-manual"') && re(dialog, /setMain\("知道了", true, close\)/));

  // 安装走「下载 → kdialog/zenity 确认 → 后台直接跑包管理器」：不经过终端
  check("update.ts: 按包型探安装工具（deb→apt/oma、rpm→zypper/dnf、pacman、flatpak）",
    has(up, "async function findPkgTool") && has(up, "LINUX_PKG_TOOLS[kind]"));
  check("update.ts: 命令由 installCommandFor 统一构造（含 flatpak --user，不在主进程里手拼）",
    has(up, "installCommandFor(kind, tool.tool, path, { root, user })")
    && has(up, "kind === \"flatpak\" ? await flatpakUserLevel() : false")
    && has(up, "isUserFlatpakInfo(info"));
  check("update.ts: kdialog 优先、zenity 兜底确认安装",
    has(up, "LINUX_CONFIRM_TOOLS") && has(up, '"--yesno"') && has(up, '"--question"')
    && has(up, "async function confirmLinuxInstall"));
  check("update.ts: 确认框点取消返回 canceled（不启动安装）",
    has(up, "canceled: true") && has(up, "if (!confirm.ok)"));
  check("update.ts: 不再起终端（直接后台执行安装脚本）",
    !has(up, "TERMINALS") && !has(up, "gnome-terminal") && has(up, 'spawn("/bin/sh", [script]'));
  check("update.ts: 安装脚本把退出码写进状态文件（安装成败的判据）",
    has(up, "${shellQuote(stateFile)}") && has(up, '"$rc" >'));
  check("update.ts: 安装结果推 quaver:update-install-done（含 ok/completed/removed）",
    has(up, '"quaver:update-install-done"') && has(up, "removed: ok"));
  check("update.ts: 安装脚本把 stdout/stderr 写进日志文件（2>&1 重定向）",
    has(up, "2>&1") && has(up, "shellQuote(logFile)"));
  check("update.ts: 失败时读取日志归纳退出原因并随 detail 下发",
    has(up, "summarizeInstallFailure(rc, signal, timedOut, output)") && has(up, "detail: why.detail"));
  check("弹窗: 非正常退出与失败都展示原因和包管理器输出末尾",
    has(dialog, "安装非正常退出（") && has(dialog, "r.detail") && has(dialog, "esc(r.detail)"));
  check("preload: 暴露 onInstallDone 事件", has(noComments(readSrc("electron/preload.cts")), '"quaver:update-install-done"'));
  check("update.ts: pacman 发行版识别（Arch 系 ID/ID_LIKE → pkg=pacman）",
    has(up, 'return "pacman"') && has(up, "PACMAN_LIKE"));
  check("update.ts: 安装包路径与后缀都要过校验（后台执行的命令别松）",
    has(up, "!isAbsolute(path) || !path.endsWith(suffix)"));
}

// ——— 接线（源码级）：sha256 完整性校验 / 去重 / 商店托管（星火·如意玲珑）———
section("完整性校验与商店托管接线");

{
  const up = noComments(readSrc("electron/update.ts"));
  const updater = noComments(readSrc("src/lib/updater.ts"));
  const dialog = noComments(readSrc("src/components/UpdateDialog.ts"));

  // 下载完整性：主进程流式算 sha256，与渲染层传来的 GitHub digest 比对，对不上删档报错
  check("update.ts: 落盘后 sha256 校验，失败删档报错",
    re(up, /createHash\("sha256"\)/) && has(up, "sha256 校验失败") && re(up, /sha256\) \{/));
  check("updater: 下载 op 带上 asset.sha256",
    re(updater, /sha256: picked\.asset\.sha256 \|\| undefined/));
  // 避免重复下载：本地已存在校验通过的包（下载目录同名文件 / AppImage 本体 / 残留临时文件）直接复用
  check("update.ts: 下载前复用已校验文件（reuseIfValid → deduped）",
    has(up, "reuseIfValid") && has(up, "deduped: true"));
  // 删包双保险：脚本里（应用已退出也照样清理）+ 主进程 watcher 里（幂等）
  check("update.ts: 成功安装后自动删除安装包（脚本 + watcher 双保险）",
    has(up, '[ "$rc" -eq 0 ] && rm -f --') && has(up, "if (ok) await rmQuiet(o.path)"));

  // 商店托管：APM（ACE 容器 IS_ACE_ENV=1 / /amber-ce-tools）与玲珑（hostname + container-init + packages.list）
  check("update.ts: APM/ACE 容器识别（IS_ACE_ENV 或 /amber-ce-tools → spark）",
    has(up, 'process.env.IS_ACE_ENV === "1"') && has(up, '"/amber-ce-tools"') && has(up, 'return "spark"'));
  check("update.ts: 玲珑容器三条件（hostname=linglong + /run/linglong/container-init + /packages.list → linglong）",
    has(up, 'hostname() === "linglong"') && has(up, '"/run/linglong/container-init"') && has(up, '"/packages.list"') && has(up, 'return "linglong"'));
  check("update.ts: 托管态 platform 返回 store 且清空 pkg（不误判成 deb）",
    re(up, /pkg: store \? null : await linuxPkgKind\(\)/) && has(up, "store,"));
  // 托管 → 不挑包不下载，弹窗只提醒等待商店推送
  check("updater: 托管态不挑包（decision.available && !pf?.store）",
    has(updater, "picked: decision.available && !pf?.store"));
  check("updater: 商店名映射（星火/如意玲珑）",
    has(updater, 'spark: "星火应用商店"') && has(updater, 'linglong: "如意玲珑商店"'));
  check("弹窗: 托管态给等待商店的警示文案与「知道了」按钮",
    has(dialog, "请等待") && has(dialog, 'setMain("知道了", true, close)') && has(dialog, "storeNote"));
}

console.log(failed ? `\n${failed} 项断言失败` : "\n全部通过");

process.exit(failed ? 1 : 0);

// 清理（放不到 finally 就手动跑；失败时保留现场也无妨）
process.on("exit", () => { try { rmSync(OUT_DIR, { recursive: true, force: true }); } catch { /* 忽略 */ } });
