// oxlint-disable-next-line effecttsgo/node-builtin-import -- lstat/readlink is needed to distinguish symlinks from real skill directories.
import * as NodeFSP from "node:fs/promises";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import {
  HarnessConfigError,
  type HarnessKind,
  type HarnessMcpServerSpec,
  type HarnessSkillLinkKind,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
} from "@t3tools/contracts";

const encodePrettyJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

import { deleteCodexMcpServer, parseCodexMcpServers, upsertCodexMcpServer } from "./codexToml.ts";
import { parseJsoncObject } from "./jsonc.ts";

export interface ResolvedHarnessTarget {
  readonly targetId: string;
  readonly harnessKind: HarnessKind;
  readonly label: string;
  readonly homeDir: string;
  readonly mcpConfigPath: string;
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

const resolvePathsForHarness = Effect.fnUntraced(function* (input: {
  readonly harnessKind: HarnessKind;
  readonly homeDir: string;
  readonly userHome: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  const { harnessKind, homeDir, userHome, fileSystem, path } = input;
  switch (harnessKind) {
    case "codex":
      return {
        mcpConfigPath: path.join(homeDir, "config.toml"),
        skillsDir: path.join(homeDir, "skills"),
      };
    case "claude": {
      const defaultClaudeDir = path.resolve(path.join(userHome, ".claude"));
      const isDefault = path.resolve(homeDir) === defaultClaudeDir;
      return {
        mcpConfigPath: isDefault
          ? path.join(userHome, ".claude.json")
          : path.join(homeDir, ".claude.json"),
        skillsDir: path.join(homeDir, "skills"),
      };
    }
    case "opencode": {
      const jsoncPath = path.join(homeDir, "opencode.jsonc");
      const jsonPath = path.join(homeDir, "opencode.json");
      const hasJsonc = yield* fileSystem.exists(jsoncPath).pipe(Effect.orElseSucceed(() => false));
      return {
        mcpConfigPath: hasJsonc ? jsoncPath : jsonPath,
        skillsDir: path.join(homeDir, "skills"),
      };
    }
    case "cursor":
      return {
        mcpConfigPath: path.join(homeDir, "mcp.json"),
        skillsDir: path.join(homeDir, "skills"),
      };
    case "antigravity":
      return {
        mcpConfigPath: path.join(homeDir, "config", "mcp_config.json"),
        skillsDir: path.join(homeDir, "config", "skills"),
      };
  }
});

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
    const { mcpConfigPath, skillsDir } = yield* resolvePathsForHarness({
      harnessKind: entry.harnessKind,
      homeDir: entry.homeDir,
      userHome: input.userHome,
      fileSystem,
      path,
    });

    const [homeExists, mcpExists, skillsExists] = yield* Effect.all([
      fileSystem.exists(entry.homeDir).pipe(Effect.orElseSucceed(() => false)),
      fileSystem.exists(mcpConfigPath).pipe(Effect.orElseSucceed(() => false)),
      fileSystem.exists(skillsDir).pipe(Effect.orElseSucceed(() => false)),
    ]);
    const detected = homeExists || mcpExists || skillsExists;

    const baseLabel = HARNESS_LABELS[entry.harnessKind];
    const label = entry.isDefaultHome
      ? baseLabel
      : `${baseLabel} (${entry.instanceLabels[0] ?? path.basename(entry.homeDir)})`;

    targets.push({
      targetId,
      harnessKind: entry.harnessKind,
      label,
      homeDir: entry.homeDir,
      mcpConfigPath,
      skillsDir,
      instanceIds: entry.instanceIds,
      instanceLabels: entry.instanceLabels,
      detected,
    });
  }

  return targets;
});

function asStringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === "string");
  return items.length > 0 ? items : undefined;
}

function parseJsonMcpServers(
  harnessKind: Exclude<HarnessKind, "codex">,
  root: Record<string, unknown>,
): Record<string, HarnessMcpServerSpec> {
  const result: Record<string, HarnessMcpServerSpec> = {};

  if (harnessKind === "opencode") {
    const mcp = root.mcp;
    if (!mcp || typeof mcp !== "object" || Array.isArray(mcp)) return result;
    for (const [name, raw] of Object.entries(mcp as Record<string, unknown>)) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const obj = raw as Record<string, unknown>;
      const enabled = typeof obj.enabled === "boolean" ? obj.enabled : true;
      if (obj.type === "remote" || typeof obj.url === "string") {
        if (typeof obj.url !== "string" || obj.url.trim().length === 0) continue;
        const headers = asStringRecord(obj.headers);
        result[name] = {
          enabled,
          type: "http",
          url: obj.url,
          ...(headers ? { headers } : {}),
        };
      } else {
        const commandArr = asStringArray(obj.command);
        if (!commandArr || commandArr.length === 0) continue;
        const [command, ...args] = commandArr;
        const env = asStringRecord(obj.environment ?? obj.env);
        result[name] = {
          enabled,
          type: "stdio",
          command: command!,
          ...(args.length > 0 ? { args } : {}),
          ...(env ? { env } : {}),
        };
      }
    }
    return result;
  }

  const servers = root.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return result;

  for (const [name, raw] of Object.entries(servers as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const obj = raw as Record<string, unknown>;
    const enabled =
      typeof obj.disabled === "boolean"
        ? !obj.disabled
        : typeof obj.enabled === "boolean"
          ? obj.enabled
          : true;

    const url =
      typeof obj.url === "string"
        ? obj.url
        : typeof obj.serverUrl === "string"
          ? obj.serverUrl
          : undefined;

    if (url && !obj.command) {
      const type = obj.type === "sse" ? "sse" : "http";
      const headers = asStringRecord(obj.headers);
      result[name] = {
        enabled,
        type,
        url,
        ...(headers ? { headers } : {}),
      };
      continue;
    }

    if (typeof obj.command === "string" && obj.command.trim().length > 0) {
      const args = asStringArray(obj.args);
      const env = asStringRecord(obj.env);
      result[name] = {
        enabled,
        type: "stdio",
        command: obj.command,
        ...(args ? { args } : {}),
        ...(env ? { env } : {}),
      };
    }
  }

  return result;
}

function serializeJsonMcpEntry(
  harnessKind: Exclude<HarnessKind, "codex">,
  spec: HarnessMcpServerSpec,
  existing?: Record<string, unknown>,
): Record<string, unknown> {
  if (harnessKind === "opencode") {
    if (spec.type === "stdio") {
      return {
        type: "local",
        command: [spec.command ?? "", ...(spec.args ?? [])].filter((s) => s.length > 0),
        ...(spec.env && Object.keys(spec.env).length > 0 ? { environment: spec.env } : {}),
        enabled: spec.enabled,
      };
    }
    return {
      type: "remote",
      url: spec.url ?? "",
      ...(spec.headers && Object.keys(spec.headers).length > 0 ? { headers: spec.headers } : {}),
      enabled: spec.enabled,
    };
  }

  if (harnessKind === "claude") {
    if (spec.type === "stdio") {
      return {
        type: "stdio",
        command: spec.command ?? "",
        ...(spec.args && spec.args.length > 0 ? { args: spec.args } : {}),
        ...(spec.env && Object.keys(spec.env).length > 0 ? { env: spec.env } : {}),
      };
    }
    return {
      type: spec.type,
      url: spec.url ?? "",
      ...(spec.headers && Object.keys(spec.headers).length > 0 ? { headers: spec.headers } : {}),
    };
  }

  if (harnessKind === "antigravity") {
    const urlKey =
      existing && typeof existing.serverUrl === "string" && existing.url === undefined
        ? "serverUrl"
        : "url";
    if (spec.type === "stdio") {
      return {
        command: spec.command ?? "",
        ...(spec.args && spec.args.length > 0 ? { args: spec.args } : {}),
        ...(spec.env && Object.keys(spec.env).length > 0 ? { env: spec.env } : {}),
        ...(!spec.enabled ? { disabled: true } : {}),
      };
    }
    return {
      [urlKey]: spec.url ?? "",
      ...(spec.headers && Object.keys(spec.headers).length > 0 ? { headers: spec.headers } : {}),
      ...(!spec.enabled ? { disabled: true } : {}),
    };
  }

  // cursor
  if (spec.type === "stdio") {
    return {
      command: spec.command ?? "",
      ...(spec.args && spec.args.length > 0 ? { args: spec.args } : {}),
      ...(spec.env && Object.keys(spec.env).length > 0 ? { env: spec.env } : {}),
      ...(!spec.enabled ? { disabled: true } : {}),
    };
  }
  return {
    url: spec.url ?? "",
    ...(spec.headers && Object.keys(spec.headers).length > 0 ? { headers: spec.headers } : {}),
    ...(!spec.enabled ? { disabled: true } : {}),
  };
}

export const readTargetMcpServers = Effect.fn("HarnessConfig.readTargetMcpServers")(function* (
  target: ResolvedHarnessTarget,
  stashedDisabledClaude?: Readonly<Record<string, HarnessMcpServerSpec>>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const exists = yield* fileSystem
    .exists(target.mcpConfigPath)
    .pipe(Effect.orElseSucceed(() => false));
  const servers: Record<string, HarnessMcpServerSpec> = {};

  if (exists) {
    const text = yield* fileSystem.readFileString(target.mcpConfigPath);
    if (target.harnessKind === "codex") {
      Object.assign(servers, parseCodexMcpServers(text));
    } else {
      const parsed = yield* Effect.try({
        try: () => parseJsoncObject(text),
        catch: (cause) =>
          new HarnessConfigError({
            message: `Invalid JSON in ${target.mcpConfigPath}: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      });
      Object.assign(servers, parseJsonMcpServers(target.harnessKind, parsed));
    }
  }

  if (target.harnessKind === "claude" && stashedDisabledClaude) {
    for (const [name, spec] of Object.entries(stashedDisabledClaude)) {
      if (!(name in servers)) {
        servers[name] = { ...spec, enabled: false };
      }
    }
  }

  return servers;
});

export const writeTargetMcpServer = Effect.fn("HarnessConfig.writeTargetMcpServer")(function* (
  target: ResolvedHarnessTarget,
  name: string,
  spec: HarnessMcpServerSpec,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.dirname(target.mcpConfigPath), { recursive: true });

  const exists = yield* fileSystem
    .exists(target.mcpConfigPath)
    .pipe(Effect.orElseSucceed(() => false));
  const currentText = exists ? yield* fileSystem.readFileString(target.mcpConfigPath) : "";

  if (target.harnessKind === "codex") {
    const nextText = upsertCodexMcpServer(currentText, name, spec);
    yield* fileSystem.writeFileString(target.mcpConfigPath, nextText);
    return;
  }

  const root = yield* Effect.try({
    try: () => parseJsoncObject(currentText),
    catch: (cause) =>
      new HarnessConfigError({
        message: `Invalid JSON in ${target.mcpConfigPath}: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });

  const containerKey = target.harnessKind === "opencode" ? "mcp" : "mcpServers";
  const existingContainer =
    root[containerKey] &&
    typeof root[containerKey] === "object" &&
    !Array.isArray(root[containerKey])
      ? ({ ...(root[containerKey] as Record<string, unknown>) } as Record<string, unknown>)
      : {};

  // Claude Code does not honor `disabled: true` inside ~/.claude.json, so disabled servers are removed from it and stashed in state.
  if (target.harnessKind === "claude" && !spec.enabled) {
    delete existingContainer[name];
  } else {
    const existingEntry =
      existingContainer[name] &&
      typeof existingContainer[name] === "object" &&
      !Array.isArray(existingContainer[name])
        ? (existingContainer[name] as Record<string, unknown>)
        : undefined;
    existingContainer[name] = serializeJsonMcpEntry(target.harnessKind, spec, existingEntry);
  }

  root[containerKey] = existingContainer;
  yield* fileSystem.writeFileString(target.mcpConfigPath, `${encodePrettyJson(root)}\n`);
});

export const removeTargetMcpServer = Effect.fn("HarnessConfig.removeTargetMcpServer")(function* (
  target: ResolvedHarnessTarget,
  name: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const exists = yield* fileSystem
    .exists(target.mcpConfigPath)
    .pipe(Effect.orElseSucceed(() => false));
  if (!exists) return;

  const currentText = yield* fileSystem.readFileString(target.mcpConfigPath);
  if (target.harnessKind === "codex") {
    const nextText = deleteCodexMcpServer(currentText, name);
    yield* fileSystem.writeFileString(target.mcpConfigPath, nextText);
    return;
  }

  const root = yield* Effect.try({
    try: () => parseJsoncObject(currentText),
    catch: (cause) =>
      new HarnessConfigError({
        message: `Invalid JSON in ${target.mcpConfigPath}: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });
  const containerKey = target.harnessKind === "opencode" ? "mcp" : "mcpServers";
  if (
    root[containerKey] &&
    typeof root[containerKey] === "object" &&
    !Array.isArray(root[containerKey])
  ) {
    const nextContainer = { ...(root[containerKey] as Record<string, unknown>) };
    delete nextContainer[name];
    root[containerKey] = nextContainer;
    yield* fileSystem.writeFileString(target.mcpConfigPath, `${encodePrettyJson(root)}\n`);
  }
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

function recordsEqual(
  left: Readonly<Record<string, string>> | undefined,
  right: Readonly<Record<string, string>> | undefined,
): boolean {
  const leftKeys = Object.keys(left ?? {});
  const rightKeys = Object.keys(right ?? {});
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if ((left ?? {})[key] !== (right ?? {})[key]) return false;
  }
  return true;
}

export function mcpSpecsEqual(a: HarnessMcpServerSpec, b: HarnessMcpServerSpec): boolean {
  if (a.enabled !== b.enabled) return false;
  if (a.type !== b.type) return false;
  if ((a.command ?? "") !== (b.command ?? "")) return false;
  const aArgs = a.args ?? [];
  const bArgs = b.args ?? [];
  if (aArgs.length !== bArgs.length || aArgs.some((arg, i) => arg !== bArgs[i])) return false;
  if ((a.url ?? "") !== (b.url ?? "")) return false;
  if (!recordsEqual(a.env, b.env)) return false;
  if (!recordsEqual(a.headers, b.headers)) return false;
  return true;
}
