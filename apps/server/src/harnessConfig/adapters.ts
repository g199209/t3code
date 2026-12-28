// oxlint-disable-next-line effecttsgo/node-builtin-import -- lstat/readlink is needed to distinguish symlinks from real skill directories.
import * as NodeFSP from "node:fs/promises";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { HarnessKind, HarnessSkillLinkKind } from "@t3tools/contracts/harnessConfig";
import type {
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";

export interface ResolvedHarnessTarget {
  readonly targetId: string;
  readonly harnessKind: HarnessKind;
  readonly label: string;
  readonly homeDir: string;
  readonly skillsDir: string;
  readonly instanceIds: ReadonlyArray<string>;
  readonly instanceLabels: ReadonlyArray<string>;
  readonly detected: boolean;
}

export interface RawSkillEntry {
  readonly name: string;
  readonly description?: string;
  readonly path: string;
  readonly symlinkTarget?: string;
  readonly linkKind: HarnessSkillLinkKind;
}

const SUPPORTED_HARNESS_KINDS: ReadonlyArray<HarnessKind> = [
  "codex",
  "claude",
  "opencode",
  "cursor",
  "antigravity",
];

const HARNESS_LABELS: Record<HarnessKind, string> = {
  codex: "Codex",
  claude: "Claude Code",
  opencode: "OpenCode",
  cursor: "Cursor",
  antigravity: "Antigravity",
};

function driverKindToHarnessKind(driver: string): HarnessKind | null {
  if (driver === "codex") return "codex";
  if (driver === "claudeAgent" || driver === "claude") return "claude";
  if (driver === "opencode") return "opencode";
  if (driver === "cursor") return "cursor";
  if (driver === "antigravity") return "antigravity";
  return null;
}

function expandHome(raw: string, userHome: string, path: Path.Path): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return userHome;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.resolve(userHome, trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function extractCustomHomePath(
  harnessKind: HarnessKind,
  instance: ProviderInstanceConfig,
  userHome: string,
  path: Path.Path,
): string | undefined {
  const cfg =
    instance.config && typeof instance.config === "object" && !Array.isArray(instance.config)
      ? (instance.config as Record<string, unknown>)
      : undefined;

  if (harnessKind === "codex") {
    if (typeof cfg?.homePath === "string" && cfg.homePath.trim().length > 0) {
      return expandHome(cfg.homePath, userHome, path);
    }
    const envVar = instance.environment?.find((v) => v.name === "CODEX_HOME");
    if (envVar && typeof envVar.value === "string" && envVar.value.trim().length > 0) {
      return expandHome(envVar.value, userHome, path);
    }
  }

  if (harnessKind === "claude") {
    if (typeof cfg?.homePath === "string" && cfg.homePath.trim().length > 0) {
      return expandHome(cfg.homePath, userHome, path);
    }
    if (typeof cfg?.configDir === "string" && cfg.configDir.trim().length > 0) {
      return expandHome(cfg.configDir, userHome, path);
    }
    const envVar = instance.environment?.find((v) => v.name === "CLAUDE_CONFIG_DIR");
    if (envVar && typeof envVar.value === "string" && envVar.value.trim().length > 0) {
      return expandHome(envVar.value, userHome, path);
    }
  }

  return undefined;
}

function defaultHomeForHarness(
  harnessKind: HarnessKind,
  userHome: string,
  env: NodeJS.ProcessEnv,
  path: Path.Path,
): string {
  switch (harnessKind) {
    case "codex":
      return env.CODEX_HOME && env.CODEX_HOME.trim().length > 0
        ? expandHome(env.CODEX_HOME, userHome, path)
        : path.join(userHome, ".codex");
    case "claude":
      return env.CLAUDE_CONFIG_DIR && env.CLAUDE_CONFIG_DIR.trim().length > 0
        ? expandHome(env.CLAUDE_CONFIG_DIR, userHome, path)
        : path.join(userHome, ".claude");
    case "opencode": {
      const xdg =
        env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim().length > 0
          ? expandHome(env.XDG_CONFIG_HOME, userHome, path)
          : path.join(userHome, ".config");
      return path.join(xdg, "opencode");
    }
    case "cursor":
      return path.join(userHome, ".cursor");
    case "antigravity":
      return path.join(userHome, ".gemini");
  }
}

function resolveSkillsDirForHarness(
  harnessKind: HarnessKind,
  homeDir: string,
  path: Path.Path,
): string {
  return harnessKind === "antigravity"
    ? path.join(homeDir, "config", "skills")
    : path.join(homeDir, "skills");
}

export const resolveHarnessTargets = Effect.fn("HarnessConfig.resolveTargets")(function* (input: {
  readonly userHome: string;
  readonly env: NodeJS.ProcessEnv;
  readonly providerInstances: Readonly<Record<ProviderInstanceId, ProviderInstanceConfig>>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const grouped = new Map<
    string,
    {
      harnessKind: HarnessKind;
      homeDir: string;
      instanceIds: string[];
      instanceLabels: string[];
      isDefaultHome: boolean;
    }
  >();

  for (const harnessKind of SUPPORTED_HARNESS_KINDS) {
    const defaultHome = path.resolve(
      defaultHomeForHarness(harnessKind, input.userHome, input.env, path),
    );
    const key = `${harnessKind}:${defaultHome}`;
    grouped.set(key, {
      harnessKind,
      homeDir: defaultHome,
      instanceIds: [],
      instanceLabels: [],
      isDefaultHome: true,
    });
  }

  for (const [instanceId, instance] of Object.entries(input.providerInstances)) {
    if (instance.enabled === false) continue;
    const harnessKind = driverKindToHarnessKind(instance.driver);
    if (harnessKind === null) continue;
    const defaultHome = path.resolve(
      defaultHomeForHarness(harnessKind, input.userHome, input.env, path),
    );
    const customHome = extractCustomHomePath(harnessKind, instance, input.userHome, path);
    const homeDir = path.resolve(customHome ?? defaultHome);
    const key = `${harnessKind}:${homeDir}`;
    const existing = grouped.get(key);
    const label = instance.displayName ?? instanceId;
    if (existing) {
      existing.instanceIds.push(instanceId);
      existing.instanceLabels.push(label);
    } else {
      grouped.set(key, {
        harnessKind,
        homeDir,
        instanceIds: [instanceId],
        instanceLabels: [label],
        isDefaultHome: homeDir === defaultHome,
      });
    }
  }

  const targets: ResolvedHarnessTarget[] = [];
  for (const [targetId, entry] of grouped.entries()) {
    const skillsDir = resolveSkillsDirForHarness(entry.harnessKind, entry.homeDir, path);

    const [homeExists, skillsExists] = yield* Effect.all([
      fileSystem.exists(entry.homeDir).pipe(Effect.orElseSucceed(() => false)),
      fileSystem.exists(skillsDir).pipe(Effect.orElseSucceed(() => false)),
    ]);
    const detected = homeExists || skillsExists;

    const baseLabel = HARNESS_LABELS[entry.harnessKind];
    const label = entry.isDefaultHome
      ? baseLabel
      : `${baseLabel} (${entry.instanceLabels[0] ?? path.basename(entry.homeDir)})`;

    targets.push({
      targetId,
      harnessKind: entry.harnessKind,
      label,
      homeDir: entry.homeDir,
      skillsDir,
      instanceIds: entry.instanceIds,
      instanceLabels: entry.instanceLabels,
      detected,
    });
  }

  return targets;
});

export function parseSkillFrontmatter(content: string): {
  readonly name?: string;
  readonly description?: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!match) return {};
  const yamlBlock = match[1]!;
  let name: string | undefined;
  let description: string | undefined;
  for (const line of yamlBlock.split(/\r?\n/)) {
    const nameMatch = /^name:\s*(.+)$/.exec(line.trim());
    if (nameMatch) {
      name = nameMatch[1]!.trim().replace(/^["']|["']$/g, "");
      continue;
    }
    const descMatch = /^description:\s*(.+)$/.exec(line.trim());
    if (descMatch) {
      description = descMatch[1]!.trim().replace(/^["']|["']$/g, "");
    }
  }
  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
  };
}

export const scanSkillsDirectory = Effect.fn("HarnessConfig.scanSkillsDirectory")(function* (
  skillsDir: string,
  trackedCopyNames?: ReadonlySet<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exists = yield* fileSystem.exists(skillsDir).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return [] as ReadonlyArray<RawSkillEntry>;

  const entries = yield* fileSystem
    .readDirectory(skillsDir)
    .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));

  const skills: RawSkillEntry[] = [];
  for (const entryName of entries) {
    if (entryName.startsWith(".")) continue;
    const entryPath = path.join(skillsDir, entryName);
    const lstat = yield* Effect.tryPromise({
      try: () => NodeFSP.lstat(entryPath),
      catch: () => undefined,
    }).pipe(Effect.orElseSucceed(() => undefined));
    if (!lstat) continue;

    let symlinkTarget: string | undefined;
    let isDir = lstat.isDirectory();
    if (lstat.isSymbolicLink()) {
      const rawTarget = yield* Effect.tryPromise({
        try: () => NodeFSP.readlink(entryPath),
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => undefined));
      if (rawTarget) {
        symlinkTarget = path.resolve(path.dirname(entryPath), rawTarget);
      }
      const stat = yield* Effect.tryPromise({
        try: () => NodeFSP.stat(entryPath),
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => undefined));
      isDir = stat?.isDirectory() ?? false;
    }

    if (!isDir) continue;
    const skillMdPath = path.join(entryPath, "SKILL.md");
    const hasSkillMd = yield* fileSystem
      .exists(skillMdPath)
      .pipe(Effect.orElseSucceed(() => false));
    if (!hasSkillMd) continue;

    const content = yield* fileSystem
      .readFileString(skillMdPath)
      .pipe(Effect.orElseSucceed(() => ""));
    const { description } = parseSkillFrontmatter(content);
    const linkKind: HarnessSkillLinkKind = symlinkTarget
      ? "symlink"
      : trackedCopyNames?.has(entryName)
        ? "copy"
        : "directory";

    skills.push({
      name: entryName,
      ...(description ? { description } : {}),
      path: entryPath,
      ...(symlinkTarget ? { symlinkTarget } : {}),
      linkKind,
    });
  }

  return skills.toSorted((a, b) => a.name.localeCompare(b.name));
});
