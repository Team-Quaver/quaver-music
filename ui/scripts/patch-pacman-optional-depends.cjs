// Quaver — pacman 包的 optdepend 补齐（fpm 1.17.0 模板拼写 bug 的兜底）。
//
// electron-builder 26.15.x 下载的 fpm 1.17.0 虽然接受 `--pacman-optional-depends`
// 并存进 :pacman_optional_depends，但 templates/pacman.erb 读的是拼错的
// :pacman_opt_depends，于是 .PKGINFO 里不会出现 optdepend。配置里仍按 fpm 的
// 正常参数写（单一真相），构建结束后由本钩子把条目补进 .PKGINFO，并按 fpm 同一套
// bsdtar mtree 参数重建 .MTREE（否则 pacman -Qkk 会报 .PKGINFO 摘要不一致）。
//
// 只处理 pacman 产物（.pkg.tar.zst）；未来 fpm 修好后按已有条目去重，不会重复写。
"use strict";

const { execFileSync } = require("node:child_process");
const { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const OPTION = "--pacman-optional-depends";

function optionalDependsFromConfig(config) {
  const fpm = config?.pacman?.fpm;

  if (!Array.isArray(fpm)) return [];

  const deps = [];

  for (let i = 0; i < fpm.length; i++) {
    const arg = String(fpm[i]);

    if (arg === OPTION) {
      if (i + 1 < fpm.length) deps.push(String(fpm[++i]));
    } else if (arg.startsWith(`${OPTION}=`)) {
      deps.push(arg.slice(OPTION.length + 1));
    }
  }

  return deps.filter(Boolean);
}

function patchArchive(archive, deps) {
  const work = mkdtempSync(join(tmpdir(), "quaver-pacman-optdepends-"));

  try {
    execFileSync("bsdtar", ["-xpf", archive, "-C", work]);

    const pkginfoPath = join(work, ".PKGINFO");
    const pkginfo = readFileSync(pkginfoPath, "utf8");

    const existing = new Set(
      pkginfo.split("\n")
        .filter((line) => line.startsWith("optdepend = "))
        .map((line) => line.slice("optdepend = ".length)),
    );

    const missing = deps.filter((dep) => !existing.has(dep));

    if (missing.length === 0) return;

    const lines = (pkginfo.endsWith("\n") ? pkginfo : `${pkginfo}\n`).split("\n");
    let insertAt = lines.length - 1;

    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].startsWith("depend = ")) {
        insertAt = i + 1;
        break;
      }
    }

    lines.splice(insertAt, 0, ...missing.map((dep) => `optdepend = ${dep}`));
    writeFileSync(pkginfoPath, lines.join("\n"));

    const mtreePath = join(work, ".MTREE");

    if (existsSync(mtreePath)) rmSync(mtreePath);

    const entries = readdirSync(work).filter((name) => name !== ".MTREE");

    execFileSync(
      "bsdtar",
      ["-czf", ".MTREE", "--format=mtree", "--options=!all,use-set,type,uid,gid,mode,time,size,md5,sha256,link", ...entries],
      { cwd: work, env: { ...process.env, LANG: "C" } },
    );

    const tmpArchive = `${archive}.tmp`;
    const ordered = [".PKGINFO", ".MTREE", ...entries.filter((name) => name !== ".PKGINFO")];

    // bsdtar 用 --uid/--gid（--owner/--group 是 GNU tar 的写法，旧版 libarchive
    // 不认识；fpm 的 tar_cmd 实际优先调 GNU tar，所以它那边能过）。
    execFileSync(
      "bsdtar",
      ["--zstd", "--numeric-owner", "--uid", "0", "--gid", "0", "-cf", tmpArchive, ...ordered],
      { cwd: work },
    );
    renameSync(tmpArchive, archive);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function afterAllArtifactBuild(buildResult) {
  const deps = optionalDependsFromConfig(buildResult?.configuration ?? {});
  const paths = buildResult?.artifactPaths ?? [];

  if (deps.length === 0) return [];

  for (const artifact of paths) {
    if (artifact.endsWith(".pkg.tar.zst") && existsSync(artifact)) patchArchive(artifact, deps);
  }

  return [];
}

module.exports = afterAllArtifactBuild;

module.exports.afterAllArtifactBuild = afterAllArtifactBuild;
