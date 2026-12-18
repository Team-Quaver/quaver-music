// Quaver — pacman 包的 optdepend 补齐（fpm 1.17.0 模板拼写 bug 的兜底）。
//
// electron-builder 26.15.x 下载的 fpm 1.17.0 虽然接受 `--pacman-optional-depends`
// 并存进 :pacman_optional_depends，但 templates/pacman.erb 读的是拼错的
// :pacman_opt_depends，于是 .PKGINFO 里不会出现 optdepend。配置里仍按 fpm 的
// 正常参数写（单一真相），构建结束后由本钩子把条目补进 .PKGINFO，并按 fpm 同一套
// bsdtar mtree 参数重建 .MTREE（否则 pacman -Qkk 会报 .PKGINFO 摘要不一致）。
//
// 只处理 pacman 产物（.pkg.tar.zst）；未来 fpm 修好后按已有条目去重，不会重复写。
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const OPTION = "--pacman-optional-depends";

/** 从 electron-builder 的 pacman.fpm 数组里抽出 `--pacman-optional-depends <dep>` / `=<dep>`。 */
export function optionalDependsFromConfig(config: any): string[] {
  const fpm = config?.pacman?.fpm;

  if (!Array.isArray(fpm)) return [];

  const deps: string[] = [];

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

export function patchArchive(archive: string, deps: string[]): void {
  const work = mkdtempSync(join(tmpdir(), "quaver-pacman-optdepends-"));

  try {
    // 解包/重打包都不带 xattr：CI runner 的 /tmp 常带 SELinux seclabel，bsdtar 默认会把
    // LIBARCHIVE.xattr.security.selinux 写进 pax 扩展头（每个 member 都变胖，GNU tar
    // 还会刷警告）。--no-xattrs 让产物只保留文件本体，换台机器复现也一致。
    execFileSync("bsdtar", ["--no-xattrs", "-xpf", archive, "-C", work]);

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

    // 统一归零所有权：--numeric-owner + --uid/--gid 0 让归档里始终是数字 uid/gid 0
    // （bsdtar 也认 --owner/--group，实测两者 exit 0；差别只在不解数字时的显示名）。
    execFileSync(
      "bsdtar",
      ["--no-xattrs", "--zstd", "--numeric-owner", "--uid", "0", "--gid", "0", "-cf", tmpArchive, ...ordered],
      { cwd: work },
    );
    renameSync(tmpArchive, archive);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export async function afterAllArtifactBuild(buildResult: any): Promise<string[]> {
  const deps = optionalDependsFromConfig(buildResult?.configuration ?? {});
  const paths: string[] = buildResult?.artifactPaths ?? [];

  if (deps.length === 0) return [];

  for (const artifact of paths) {
    if (artifact.endsWith(".pkg.tar.zst") && existsSync(artifact)) patchArchive(artifact, deps);
  }

  return [];
}

export default afterAllArtifactBuild;
