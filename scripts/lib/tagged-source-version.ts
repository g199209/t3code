// oxlint-disable-next-line effecttsgo/node-builtin-import -- Build configs resolve the tag before an Effect runtime exists.
import * as NodeChildProcess from "node:child_process";

export const releasePackageFiles = [
  "apps/server/package.json",
  "apps/desktop/package.json",
  "apps/web/package.json",
  "packages/contracts/package.json",
] as const;

export const homeLabRelease = {
  baseVersion: "0.1.17",
  revision: 12,
  androidVersionCode: 55,
} as const;

export function resolveHomeLabSourceVersion(repoRoot: string, manifestVersion: string): string {
  const version = resolveTaggedSourceVersion(repoRoot, manifestVersion);
  if (/^\d+\.\d+\.\d+-homelab\.[1-9]\d*$/u.test(version)) return version;
  const [baseVersion = version] = version.split(/[-+]/u, 1);
  const revision = baseVersion === homeLabRelease.baseVersion ? homeLabRelease.revision : 1;
  return `${baseVersion}-homelab.${revision}`;
}

/**
 * A release is tagged on the commit it was built from, and the manifest bump lands on main
 * afterwards, so source at `vX.Y.Z` still carries the previous version. Server, web and desktop
 * builds must all resolve through here, or the client reports a different version than its server.
 */
export function resolveTaggedSourceVersion(repoRoot: string, manifestVersion: string): string {
  const git = (...args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", stdio: "pipe" });

  try {
    // Release jobs and the desktop packager write the version they build into the manifests.
    git("diff", "--quiet", "HEAD", "--", ...releasePackageFiles);
    const stableTags = git("tag", "--points-at", "HEAD")
      .split("\n")
      .filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag));
    if (stableTags.length === 1) return stableTags[0]!.slice(1);
  } catch {
    // No Git, a source archive, or edited manifests: the manifest is the version.
  }
  return manifestVersion;
}
