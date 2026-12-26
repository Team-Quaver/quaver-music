// 打包配置与产包后处理钩子的静态门禁（不真跑 electron-builder / 不依赖 bsdtar）：
//   - pacman optdepends 钩子必须是 .ts（全仓脚本统一走 Node 类型剥离，没有裸 JS）；
//   - 钩子解析 fpm 参数、解包/重打包加 --no-xattrs（防 runner 的 SELinux xattr 进包）；
//   - deb 各架构共用 deb-common.yml 的依赖字段，不在 loong-aosc.yml 重复声明。
//
// 用法：node scripts/verify-packaging.ts
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { optionalDependsFromConfig } from "./patch-pacman-optional-depends.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const repo = join(root, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const readRepo = (p: string) => readFileSync(join(repo, p), "utf8");

const src = {
  hook: read("scripts/patch-pacman-optional-depends.ts"),
  pacman: readRepo("packages/pacman/arm-x86.yml"),
  debCommon: readRepo("packages/debian/deb-common.yml"),
  debArm: readRepo("packages/debian/arm-x86.yml"),
  debLoong: readRepo("packages/debian/loong.yml"),
  debAosc: readRepo("packages/debian/loong-aosc.yml"),
  rpmArm: readRepo("packages/rpm/arm-x86.yml"),
  rpmLoong: readRepo("packages/rpm/loong.yml"),
  pkg: read("package.json"),
};

let checks = 0;
let fails = 0;

function ok(name: string, cond: boolean, note = "") {
  checks++;

  if (cond) console.log(`PASS ${name}${note ? " — " + note : ""}`);
  else { fails++; console.log(`FAIL ${name}${note ? " — " + note : ""}`); }
}

const has = (hay: string, needle: string) => hay.includes(needle);
const re = (hay: string, rx: RegExp) => rx.test(hay);
const eq = (actual: any, expected: any) => JSON.stringify(actual) === JSON.stringify(expected);

// ① 钩子文件形态：不存在裸 JS 钩子
const scriptFiles = readdirSync(join(root, "scripts"));

ok("hook: 产包钩子是 .ts 且有工具链覆盖",
  existsSync(join(root, "scripts", "patch-pacman-optional-depends.ts"))
  && !existsSync(join(root, "scripts", "patch-pacman-optional-depends.cjs"))
  && !scriptFiles.some((f) => /\.(?:m?js|cjs)$/.test(f)));

ok("pacman 配置指向 .ts 钩子（不再 .cjs）",
  has(src.pacman, "afterAllArtifactBuild: ./scripts/patch-pacman-optional-depends.ts")
  && !has(src.pacman, ".cjs"));

// ② 钩子纯逻辑：fpm 参数解析（两种写法 + 缺值/无配置）
ok("hook: 解析 --pacman-optional-depends <dep>",
  eq(optionalDependsFromConfig({ pacman: { fpm: ["--pacman-optional-depends", "mpv: 备用音频播放引擎"] } }),
    ["mpv: 备用音频播放引擎"]));

ok("hook: 解析 --pacman-optional-depends=<dep>",
  eq(optionalDependsFromConfig({ pacman: { fpm: ["--pacman-optional-depends=mpv: 备用音频播放引擎"] } }),
    ["mpv: 备用音频播放引擎"]));

ok("hook: 无配置/尾随缺值返回空表",
  eq(optionalDependsFromConfig({}), [])
  && eq(optionalDependsFromConfig({ pacman: { fpm: ["--pacman-optional-depends"] } }), []));

// ③ 钩子产包卫生：解包与重打包都带 --no-xattrs（SELinux seclabel 不能烤进 pax 头）
const tarCalls = [...src.hook.matchAll(/execFileSync\(\s*"bsdtar",\s*(\[[\s\S]*?\])/g)].map((m) => m[1]);

ok("hook: bsdtar 解包命令带 --no-xattrs",
  tarCalls.some((args) => has(args, "-xpf") && has(args, "--no-xattrs")));

ok("hook: 重建 .pkg.tar.zst 的命令带 --no-xattrs",
  tarCalls.some((args) => has(args, "-cf") && has(args, "--no-xattrs")));

ok("hook: 所有权注释不再声称 bsdtar 不认识 --owner/--group",
  has(src.hook, "bsdtar 也认 --owner/--group") && !has(src.hook, "旧版 libarchive"));

// ④ deb 配置单一真相：依赖/包名/分类收在 deb-common.yml，各架构只覆写自己的差异。
// electron-builder 不支持 deb.suggests 且 recommends 缺省会补 libappindicator3-1，
// 因此固定 recommends: [] + fpm --deb-suggests mpv（Suggests 而非 Recommends）。
ok("deb-common: 提供共享依赖字段（ffmpeg+pipewire 硬依赖 / mpv Suggests）",
  has(src.debCommon, "packageName: quaver-music")
  && has(src.debCommon, "packageCategory: sound")
  && re(src.debCommon, /depends:\s*\n\s*- ffmpeg\s*\n\s*- pipewire/)
  && has(src.debCommon, "recommends: []")
  && re(src.debCommon, /fpm:\s*\n\s*- --deb-suggests\s*\n\s*- mpv/));

ok("deb arm/x86: extends deb-common、不重复声明依赖字段",
  has(src.debArm, "extends: file:../packages/debian/deb-common.yml")
  && !has(src.debArm, "packageName:")
  && !has(src.debArm, "depends:")
  && !has(src.debArm, "recommends:")
  && !has(src.debArm, "suggests"));

ok("deb loong-aosc: extends deb-common、不重复声明依赖字段",
  has(src.debAosc, "file:../packages/debian/deb-common.yml")
  && has(src.debAosc, "file:../packages/loong64.yml")
  && !has(src.debAosc, "packageName:")
  && !has(src.debAosc, "packageCategory:")
  && !has(src.debAosc, "depends:")
  && !has(src.debAosc, "recommends:")
  && !has(src.debAosc, "--deb-suggests"));

ok("deb loong-aosc: --architecture 排在 AppStream 位置参数之前（fpm 1.17 要求）",
  src.debAosc.indexOf("--architecture") >= 0
  && src.debAosc.indexOf("--architecture") < src.debAosc.indexOf("red.0w0.quaver.metainfo.xml")
  && re(src.debAosc, /artifactName:\s*Quaver-\$\{version\}-loongarch64\.deb/));

ok("deb loong: 继续继承 arm-x86 的 fpm/artifact + loong64 运行时",
  has(src.debLoong, "file:../packages/debian/arm-x86.yml")
  && has(src.debLoong, "file:../packages/loong64.yml"));

// ⑤ RPM：--rpm-tag Suggests: mpv，且不残留 Recommends（flag 必须在位置映射之前）
ok("rpm arm/x86 + loong: mpv 走 Suggests 而非 Recommends",
  [src.rpmArm, src.rpmLoong].every((s) =>
    has(s, '"Suggests: mpv"')
    && !has(s, "Recommends")
    && s.indexOf("--rpm-tag") < s.indexOf("red.0w0.quaver.metainfo.xml=")));

// ⑥ 门禁接线：verify:packaging 进 verify:static
ok("package.json: verify:packaging 已接入 verify:static",
  has(src.pkg, `"verify:packaging": "node scripts/verify-packaging.ts"`)
  && has(src.pkg, "&& node scripts/verify-packaging.ts"));

console.log(`\n${checks - fails}/${checks} passed`);

if (fails) process.exit(1);
