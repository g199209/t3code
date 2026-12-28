// oxlint-disable-next-line effecttsgo/node-builtin-import -- Uses lstat/readlink for legacy symlink migration and recursive dereferenced copies.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import {
  HarnessConfigError,
  type GlobalSkillEntry,
  type HarnessConfigDeleteSkillInput,
  type HarnessConfigDemoteSkillInput,
  type HarnessConfigImportSkillInput,
  type HarnessConfigPromoteSkillInput,
  type HarnessConfigReadSkillInput,
  type HarnessConfigReadSkillResult,
  type HarnessConfigResolveConflictInput,
  type HarnessConfigSnapshot,
  type HarnessItemOrigin,
  type HarnessSyncStatus,
  type HarnessTargetSkillEntry,
  type HarnessTargetSnapshot,
  type HarnessTargetSyncSummary,
} from "@t3tools/contracts/harnessConfig";

import { ServerConfig } from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  parseSkillFrontmatter,
  resolveHarnessTargets,
  scanSkillsDirectory,
  type RawSkillEntry,
  type ResolvedHarnessTarget,
} from "./adapters.ts";

// Legacy harness-config.json files may still hold MCP keys; Schema.Struct ignores extra keys on decode.
const PersistedHarnessConfigState = Schema.Struct({
  version: Schema.Literal(1),
  globalSkillNames: Schema.Array(Schema.String),
  copiedSkillTargets: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  keptLocalSkillTargets: Schema.Record(Schema.String, Schema.Array(Schema.String)),
});

interface MutableHarnessConfigState {
  version: 1;
  globalSkillNames: string[];
  copiedSkillTargets: Record<string, string[]>;
  keptLocalSkillTargets: Record<string, string[]>;
}

const decodePersistedState = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PersistedHarnessConfigState),
);
const encodePersistedState = Schema.encodeSync(
  Schema.fromJsonString(PersistedHarnessConfigState, { space: 2 }),
);

function emptyState(): MutableHarnessConfigState {
  return {
    version: 1,
    globalSkillNames: [],
    copiedSkillTargets: {},
    keptLocalSkillTargets: {},
  };
}

function toMutableState(
  decoded: typeof PersistedHarnessConfigState.Type,
): MutableHarnessConfigState {
  const copyStringLists = (src: Readonly<Record<string, ReadonlyArray<string>>>) => {
    const out: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(src)) {
      out[k] = [...v];
    }
    return out;
  };
  return {
    version: 1,
    globalSkillNames: [...decoded.globalSkillNames],
    copiedSkillTargets: copyStringLists(decoded.copiedSkillTargets),
    keptLocalSkillTargets: copyStringLists(decoded.keptLocalSkillTargets),
  };
}

function addUnique(list: string[], item: string): void {
  if (!list.includes(item)) list.push(item);
}

function removeItem(list: string[], item: string): void {
  const idx = list.indexOf(item);
  if (idx !== -1) list.splice(idx, 1);
}

function ensureList(map: Record<string, string[]>, key: string): string[] {
  let list = map[key];
  if (!list) {
    list = [];
    map[key] = list;
  }
  return list;
}

function validateSkillName(name: string): string | null {
  const trimmed = name.trim();
  if (
    trimmed.length === 0 ||
    trimmed.startsWith(".") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..")
  ) {
    return null;
  }
  return trimmed;
}

function isTargetActiveForSync(target: ResolvedHarnessTarget): boolean {
  return target.detected || target.instanceIds.length > 0;
}

function isPathInside(parent: string, child: string, path: Path.Path): boolean {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Compares a canonical global skill directory (following symlinks, matching `cp({ dereference: true })`)
 * against a target managed copy (which must contain only real files and directories, no symlinks).
 */
async function skillDirectoriesEqual(
  sourceDir: string,
  targetDir: string,
  path: Path.Path,
): Promise<boolean> {
  try {
    const [sourceNames, targetNames] = await Promise.all([
      NodeFSP.readdir(sourceDir),
      NodeFSP.readdir(targetDir),
    ]);
    if (sourceNames.length !== targetNames.length) return false;
    const sortedSource = [...sourceNames].toSorted();
    const sortedTarget = [...targetNames].toSorted();
    for (let i = 0; i < sortedSource.length; i += 1) {
      if (sortedSource[i] !== sortedTarget[i]) return false;
    }
    for (const entryName of sortedSource) {
      const sourcePath = path.join(sourceDir, entryName);
      const targetPath = path.join(targetDir, entryName);
      const [sourceStat, targetLstat] = await Promise.all([
        NodeFSP.stat(sourcePath),
        NodeFSP.lstat(targetPath),
      ]);
      if (targetLstat.isSymbolicLink()) return false;
      if (sourceStat.isDirectory() !== targetLstat.isDirectory()) return false;
      if (sourceStat.isDirectory()) {
        if (!(await skillDirectoriesEqual(sourcePath, targetPath, path))) return false;
      } else if (sourceStat.isFile() && targetLstat.isFile()) {
        if (sourceStat.size !== targetLstat.size) return false;
        const [sourceBuf, targetBuf] = await Promise.all([
          NodeFSP.readFile(sourcePath),
          NodeFSP.readFile(targetPath),
        ]);
        if (!sourceBuf.equals(targetBuf)) return false;
      } else {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export interface HarnessConfigServiceOptions {
  readonly userHome?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}

export class HarnessConfigService extends Context.Service<
  HarnessConfigService,
  {
    readonly getSnapshot: Effect.Effect<HarnessConfigSnapshot, HarnessConfigError>;
    readonly readSkill: (
      input: HarnessConfigReadSkillInput,
    ) => Effect.Effect<HarnessConfigReadSkillResult, HarnessConfigError>;
    readonly promoteSkill: (
      input: HarnessConfigPromoteSkillInput,
    ) => Effect.Effect<HarnessConfigSnapshot, HarnessConfigError>;
    readonly demoteSkill: (
      input: HarnessConfigDemoteSkillInput,
    ) => Effect.Effect<HarnessConfigSnapshot, HarnessConfigError>;
    readonly deleteSkill: (
      input: HarnessConfigDeleteSkillInput,
    ) => Effect.Effect<HarnessConfigSnapshot, HarnessConfigError>;
    readonly importSkill: (
      input: HarnessConfigImportSkillInput,
    ) => Effect.Effect<HarnessConfigSnapshot, HarnessConfigError>;
    readonly resolveSkillConflict: (
      input: HarnessConfigResolveConflictInput,
    ) => Effect.Effect<HarnessConfigSnapshot, HarnessConfigError>;
    readonly syncAll: Effect.Effect<HarnessConfigSnapshot, HarnessConfigError>;
  }
>()("t3/harnessConfig/HarnessConfigService") {}

export const makeHarnessConfigService = Effect.fn("HarnessConfigService.make")(function* (
  options?: HarnessConfigServiceOptions,
) {
  const serverConfig = yield* ServerConfig;
  const serverSettings = yield* ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const semaphore = yield* Semaphore.make(1);

  const userHome = options?.userHome ?? NodeOS.homedir();
  const env = options?.env ?? process.env;
  const statePath = path.join(serverConfig.stateDir, "harness-config.json");
  const globalSkillsDir = path.join(serverConfig.stateDir, "global-skills");

  const withLock = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
    semaphore
      .withPermits(1)(effect)
      .pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );

  const loadState = Effect.fn("HarnessConfigService.loadState")(function* () {
    const exists = yield* fileSystem.exists(statePath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) return emptyState();
    const raw = yield* fileSystem.readFileString(statePath).pipe(Effect.orElseSucceed(() => ""));
    if (raw.trim().length === 0) return emptyState();
    return yield* decodePersistedState(raw).pipe(
      Effect.map(toMutableState),
      Effect.orElseSucceed(() => emptyState()),
    );
  });

  const saveState = Effect.fn("HarnessConfigService.saveState")(function* (
    state: MutableHarnessConfigState,
  ) {
    yield* fileSystem.makeDirectory(path.dirname(statePath), { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new HarnessConfigError({
            message: `Failed to prepare state directory: ${String(cause)}`,
          }),
      ),
    );
    yield* fileSystem.writeFileString(statePath, `${encodePersistedState(state)}\n`).pipe(
      Effect.mapError(
        (cause) =>
          new HarnessConfigError({
            message: `Failed to persist harness config state: ${String(cause)}`,
          }),
      ),
    );
  });

  const resolveTargets = Effect.fn("HarnessConfigService.resolveTargets")(function* () {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new HarnessConfigError({
            message: `Failed to read server settings: ${cause.message}`,
          }),
      ),
    );
    return yield* resolveHarnessTargets({
      userHome,
      env,
      providerInstances: settings.providerInstances,
    });
  });

  // Sync global skills as self-contained real directory copies inside each harness's skillsDir.
  // Cross-directory symlinks pointing into ~/.t3/userdata/global-skills trip harness realpath
  // protection boundaries (e.g. Antigravity's hardcoded system protection boundary on read_file).
  const syncGlobalSkillToTarget = Effect.fn("HarnessConfigService.syncGlobalSkillToTarget")(
    function* (
      target: ResolvedHarnessTarget,
      name: string,
      globalSkillPath: string,
      state: MutableHarnessConfigState,
      overwriteConflict: boolean,
    ) {
      const destPath = path.join(target.skillsDir, name);
      const keptList = ensureList(state.keptLocalSkillTargets, target.targetId);
      if (!overwriteConflict && keptList.includes(name)) {
        return "kept_local" as const;
      }

      const lstat = yield* Effect.tryPromise({
        try: () => NodeFSP.lstat(destPath),
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => undefined));

      const copiedList = ensureList(state.copiedSkillTargets, target.targetId);

      if (lstat) {
        if (lstat.isSymbolicLink()) {
          const rawTarget = yield* Effect.tryPromise({
            try: () => NodeFSP.readlink(destPath),
            catch: () => undefined,
          }).pipe(Effect.orElseSucceed(() => undefined));
          const resolved = rawTarget ? path.resolve(path.dirname(destPath), rawTarget) : undefined;
          const isLegacyGlobalLink = resolved === path.resolve(globalSkillPath);
          if (!isLegacyGlobalLink && !overwriteConflict) {
            return "conflict" as const;
          }
          yield* Effect.tryPromise({
            try: () => NodeFSP.rm(destPath, { recursive: true, force: true }),
            catch: (cause) =>
              new HarnessConfigError({
                message: `Failed to replace existing skill link at ${destPath}: ${String(cause)}`,
              }),
          });
        } else if (copiedList.includes(name) || overwriteConflict) {
          const alreadyMatches =
            lstat.isDirectory() &&
            (yield* Effect.tryPromise({
              try: () => skillDirectoriesEqual(globalSkillPath, destPath, path),
              catch: () => false,
            }).pipe(Effect.orElseSucceed(() => false)));
          if (alreadyMatches) {
            addUnique(copiedList, name);
            removeItem(keptList, name);
            return "synced" as const;
          }
          yield* Effect.tryPromise({
            try: () => NodeFSP.rm(destPath, { recursive: true, force: true }),
            catch: (cause) =>
              new HarnessConfigError({
                message: `Failed to replace existing skill at ${destPath}: ${String(cause)}`,
              }),
          });
        } else {
          return "conflict" as const;
        }
      }

      yield* fileSystem.makeDirectory(target.skillsDir, { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new HarnessConfigError({
              message: `Failed to create skills directory ${target.skillsDir}: ${String(cause)}`,
            }),
        ),
      );

      yield* Effect.tryPromise({
        try: () =>
          NodeFSP.cp(globalSkillPath, destPath, {
            recursive: true,
            dereference: true,
          }),
        catch: (cause) =>
          new HarnessConfigError({
            message: `Failed to sync skill "${name}" to ${target.label}: ${String(cause)}`,
          }),
      });
      addUnique(copiedList, name);
      removeItem(keptList, name);
      return "synced" as const;
    },
  );

  const syncAllInternal = Effect.fn("HarnessConfigService.syncAllInternal")(function* (
    targets: ReadonlyArray<ResolvedHarnessTarget>,
    state: MutableHarnessConfigState,
  ) {
    const activeTargets = targets.filter(isTargetActiveForSync);

    for (const skillName of state.globalSkillNames) {
      const globalSkillPath = path.join(globalSkillsDir, skillName);
      const exists = yield* fileSystem
        .exists(path.join(globalSkillPath, "SKILL.md"))
        .pipe(Effect.orElseSucceed(() => false));
      if (!exists) continue;

      for (const target of activeTargets) {
        yield* syncGlobalSkillToTarget(target, skillName, globalSkillPath, state, false).pipe(
          Effect.orElseSucceed(() => "error" as const),
        );
      }
    }
  });

  const buildSnapshot = Effect.fn("HarnessConfigService.buildSnapshot")(function* (
    targets: ReadonlyArray<ResolvedHarnessTarget>,
    state: MutableHarnessConfigState,
  ): Effect.fn.Return<
    HarnessConfigSnapshot,
    HarnessConfigError,
    FileSystem.FileSystem | Path.Path
  > {
    const globalSkillsRaw = yield* scanSkillsDirectory(globalSkillsDir);
    const globalSkillByName = new Map<string, RawSkillEntry>(
      globalSkillsRaw.map((entry) => [entry.name, entry]),
    );
    const managedGlobalSkillSet = new Set(state.globalSkillNames);

    const targetDataList: Array<{
      readonly target: ResolvedHarnessTarget;
      readonly skills: ReadonlyArray<RawSkillEntry>;
      readonly skillsError?: string;
    }> = [];

    for (const target of targets) {
      const copiedSet = new Set(state.copiedSkillTargets[target.targetId] ?? []);
      const skills = yield* scanSkillsDirectory(target.skillsDir, copiedSet);

      targetDataList.push({
        target,
        skills,
      });
    }

    const targetSnapshots: HarnessTargetSnapshot[] = targetDataList.map((data) => {
      const { target, skills, skillsError } = data;
      const keptSkillSet = new Set(state.keptLocalSkillTargets[target.targetId] ?? []);
      const copiedSkillSet = new Set(state.copiedSkillTargets[target.targetId] ?? []);

      const skillEntries: HarnessTargetSkillEntry[] = skills.map((entry) => {
        const isManagedGlobal = managedGlobalSkillSet.has(entry.name);
        const expectedGlobalPath = path.resolve(path.join(globalSkillsDir, entry.name));
        let origin: HarnessItemOrigin = "local";
        let conflictMessage: string | undefined;

        if (isManagedGlobal) {
          if (keptSkillSet.has(entry.name)) {
            origin = "kept_local";
          } else if (
            (entry.symlinkTarget && path.resolve(entry.symlinkTarget) === expectedGlobalPath) ||
            copiedSkillSet.has(entry.name)
          ) {
            origin = "global";
          } else {
            origin = "conflict";
            conflictMessage = "A local skill directory already exists with the same name.";
          }
        }

        return {
          name: entry.name,
          ...(entry.description ? { description: entry.description } : {}),
          origin,
          path: entry.path,
          ...(entry.symlinkTarget ? { symlinkTarget: entry.symlinkTarget } : {}),
          linkKind: entry.linkKind,
          ...(conflictMessage ? { conflictMessage } : {}),
        };
      });

      return {
        targetId: target.targetId,
        harnessKind: target.harnessKind,
        label: target.label,
        homeDir: target.homeDir,
        skillsDir: target.skillsDir,
        instanceIds: [...target.instanceIds],
        instanceLabels: [...target.instanceLabels],
        detected: target.detected,
        ...(skillsError ? { skillsError } : {}),
        skills: skillEntries,
      };
    });

    const activeDataList = targetDataList.filter((d) => isTargetActiveForSync(d.target));

    const allGlobalSkillNames = new Set<string>([
      ...state.globalSkillNames,
      ...globalSkillByName.keys(),
    ]);

    const globalSkills: GlobalSkillEntry[] = [...allGlobalSkillNames]
      .toSorted((a, b) => a.localeCompare(b))
      .map((name) => {
        const entry = globalSkillByName.get(name);
        const managed = managedGlobalSkillSet.has(name);
        const expectedPath = path.resolve(path.join(globalSkillsDir, name));

        const summaries: HarnessTargetSyncSummary[] = activeDataList.map((data) => {
          const { target, skills } = data;
          const keptSet = new Set(state.keptLocalSkillTargets[target.targetId] ?? []);
          const copiedSet = new Set(state.copiedSkillTargets[target.targetId] ?? []);
          const found = skills.find((s) => s.name === name);
          let status: HarnessSyncStatus = "missing";
          if (keptSet.has(name)) {
            status = "kept_local";
          } else if (found) {
            const isLinked =
              (found.symlinkTarget && path.resolve(found.symlinkTarget) === expectedPath) ||
              copiedSet.has(name);
            status = isLinked ? "synced" : "conflict";
          }
          return {
            targetId: target.targetId,
            harnessKind: target.harnessKind,
            label: target.label,
            status,
          };
        });

        return {
          name,
          ...(entry?.description ? { description: entry.description } : {}),
          path: entry?.path ?? expectedPath,
          managed,
          targets: summaries,
        };
      });

    return {
      globalSkillsDir,
      targets: targetSnapshots,
      globalSkills,
    };
  });

  const getSnapshot = withLock(
    Effect.gen(function* () {
      const state = yield* loadState();
      const targets = yield* resolveTargets();
      return yield* buildSnapshot(targets, state);
    }).pipe(Effect.withSpan("HarnessConfigService.getSnapshot")),
  );

  const readSkill = Effect.fn("HarnessConfigService.readSkill")(function* (
    input: HarnessConfigReadSkillInput,
  ) {
    return yield* Effect.gen(function* () {
      const targets = yield* resolveTargets();
      const resolvedInput = path.resolve(input.path);
      const allowedRoots = [globalSkillsDir, ...targets.map((t) => t.skillsDir)].map((root) =>
        path.resolve(root),
      );
      const allowed = allowedRoots.some(
        (root) => resolvedInput === root || isPathInside(root, resolvedInput, path),
      );
      if (!allowed) {
        return yield* new HarnessConfigError({
          message: "Skill path is outside managed skill directories.",
        });
      }
      const skillMdPath = resolvedInput.endsWith("SKILL.md")
        ? resolvedInput
        : path.join(resolvedInput, "SKILL.md");
      const content = yield* fileSystem.readFileString(skillMdPath).pipe(
        Effect.mapError(
          (cause) =>
            new HarnessConfigError({
              message: `Could not read SKILL.md at ${skillMdPath}: ${String(cause)}`,
            }),
        ),
      );
      const { name, description } = parseSkillFrontmatter(content);
      return {
        name: name ?? path.basename(path.dirname(skillMdPath)),
        path: skillMdPath,
        content,
        ...(description ? { description } : {}),
      } satisfies HarnessConfigReadSkillResult;
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  });

  const promoteSkill = Effect.fn("HarnessConfigService.promoteSkill")(function* (
    input: HarnessConfigPromoteSkillInput,
  ) {
    return yield* withLock(
      Effect.gen(function* () {
        const skillName = validateSkillName(input.name);
        if (!skillName) {
          return yield* new HarnessConfigError({ message: `Invalid skill name: "${input.name}".` });
        }
        const state = yield* loadState();
        const targets = yield* resolveTargets();
        const globalSkillPath = path.join(globalSkillsDir, skillName);

        if (input.targetId) {
          const sourceTarget = targets.find((t) => t.targetId === input.targetId);
          if (!sourceTarget) {
            return yield* new HarnessConfigError({
              message: `Unknown harness target: ${input.targetId}`,
            });
          }
          const sourceSkillPath = path.join(sourceTarget.skillsDir, skillName);
          const hasSource = yield* fileSystem
            .exists(path.join(sourceSkillPath, "SKILL.md"))
            .pipe(Effect.orElseSucceed(() => false));
          if (!hasSource) {
            return yield* new HarnessConfigError({
              message: `Skill "${skillName}" was not found in ${sourceTarget.label}.`,
            });
          }
          const alreadyInGlobal = yield* fileSystem
            .exists(path.join(globalSkillPath, "SKILL.md"))
            .pipe(Effect.orElseSucceed(() => false));
          if (!alreadyInGlobal) {
            yield* fileSystem.makeDirectory(globalSkillsDir, { recursive: true }).pipe(
              Effect.mapError(
                (cause) =>
                  new HarnessConfigError({
                    message: `Failed to create ${globalSkillsDir}: ${String(cause)}`,
                  }),
              ),
            );
            yield* Effect.tryPromise({
              try: () =>
                NodeFSP.cp(sourceSkillPath, globalSkillPath, {
                  recursive: true,
                  dereference: true,
                }),
              catch: (cause) =>
                new HarnessConfigError({
                  message: `Failed to copy skill "${skillName}" to global store: ${String(cause)}`,
                }),
            });
          }
          // Ensure the source harness directory is tracked as a managed copy of the canonical global store.
          yield* syncGlobalSkillToTarget(sourceTarget, skillName, globalSkillPath, state, true);
        } else {
          const hasGlobal = yield* fileSystem
            .exists(path.join(globalSkillPath, "SKILL.md"))
            .pipe(Effect.orElseSucceed(() => false));
          if (!hasGlobal) {
            return yield* new HarnessConfigError({
              message: `Skill "${skillName}" was not found in ${globalSkillsDir}.`,
            });
          }
        }

        addUnique(state.globalSkillNames, skillName);
        yield* syncAllInternal(targets, state);
        yield* saveState(state);
        return yield* buildSnapshot(targets, state);
      }),
    );
  });

  const demoteSkill = Effect.fn("HarnessConfigService.demoteSkill")(function* (
    input: HarnessConfigDemoteSkillInput,
  ) {
    return yield* withLock(
      Effect.gen(function* () {
        const skillName = validateSkillName(input.name);
        if (!skillName) {
          return yield* new HarnessConfigError({ message: `Invalid skill name: "${input.name}".` });
        }
        const state = yield* loadState();
        const targets = yield* resolveTargets();
        const expectedGlobalPath = path.resolve(path.join(globalSkillsDir, skillName));

        removeItem(state.globalSkillNames, skillName);

        for (const target of targets) {
          const linkPath = path.join(target.skillsDir, skillName);
          const copiedList = ensureList(state.copiedSkillTargets, target.targetId);
          removeItem(ensureList(state.keptLocalSkillTargets, target.targetId), skillName);

          const lstat = yield* Effect.tryPromise({
            try: () => NodeFSP.lstat(linkPath),
            catch: () => undefined,
          }).pipe(Effect.orElseSucceed(() => undefined));
          if (!lstat) {
            removeItem(copiedList, skillName);
            continue;
          }

          if (lstat.isSymbolicLink()) {
            const rawTarget = yield* Effect.tryPromise({
              try: () => NodeFSP.readlink(linkPath),
              catch: () => undefined,
            }).pipe(Effect.orElseSucceed(() => undefined));
            const resolved = rawTarget
              ? path.resolve(path.dirname(linkPath), rawTarget)
              : undefined;
            if (resolved === expectedGlobalPath) {
              yield* Effect.tryPromise({
                try: () => NodeFSP.rm(linkPath, { recursive: true, force: true }),
                catch: () => undefined,
              }).pipe(Effect.orElseSucceed(() => undefined));
            }
          } else if (copiedList.includes(skillName)) {
            yield* Effect.tryPromise({
              try: () => NodeFSP.rm(linkPath, { recursive: true, force: true }),
              catch: () => undefined,
            }).pipe(Effect.orElseSucceed(() => undefined));
            removeItem(copiedList, skillName);
          }
        }

        if (input.deleteGlobalCopy) {
          yield* Effect.tryPromise({
            try: () => NodeFSP.rm(expectedGlobalPath, { recursive: true, force: true }),
            catch: (cause) =>
              new HarnessConfigError({
                message: `Failed to delete global skill "${skillName}": ${String(cause)}`,
              }),
          });
        }

        yield* saveState(state);
        return yield* buildSnapshot(targets, state);
      }),
    );
  });

  const deleteSkill = Effect.fn("HarnessConfigService.deleteSkill")(function* (
    input: HarnessConfigDeleteSkillInput,
  ) {
    if (input.scope === "global") {
      return yield* demoteSkill({ name: input.name, deleteGlobalCopy: true });
    }
    return yield* withLock(
      Effect.gen(function* () {
        const skillName = validateSkillName(input.name);
        if (!skillName) {
          return yield* new HarnessConfigError({ message: `Invalid skill name: "${input.name}".` });
        }
        const state = yield* loadState();
        const targets = yield* resolveTargets();
        const target = targets.find((t) => t.targetId === input.targetId);
        if (!target) {
          return yield* new HarnessConfigError({
            message: `Unknown harness target: ${input.targetId ?? "(none)"}`,
          });
        }
        const skillPath = path.join(target.skillsDir, skillName);
        yield* Effect.tryPromise({
          try: () => NodeFSP.rm(skillPath, { recursive: true, force: true }),
          catch: (cause) =>
            new HarnessConfigError({
              message: `Failed to remove skill "${skillName}" from ${target.label}: ${String(cause)}`,
            }),
        });
        removeItem(ensureList(state.copiedSkillTargets, target.targetId), skillName);
        if (state.globalSkillNames.includes(skillName)) {
          addUnique(ensureList(state.keptLocalSkillTargets, target.targetId), skillName);
        }
        yield* saveState(state);
        return yield* buildSnapshot(targets, state);
      }),
    );
  });

  const importSkill = Effect.fn("HarnessConfigService.importSkill")(function* (
    input: HarnessConfigImportSkillInput,
  ) {
    return yield* withLock(
      Effect.gen(function* () {
        const sourceDir = path.resolve(
          input.sourceDir.startsWith("~/") || input.sourceDir === "~"
            ? path.join(userHome, input.sourceDir.slice(2))
            : input.sourceDir,
        );
        const hasSkillMd = yield* fileSystem
          .exists(path.join(sourceDir, "SKILL.md"))
          .pipe(Effect.orElseSucceed(() => false));
        if (!hasSkillMd) {
          return yield* new HarnessConfigError({
            message: `No SKILL.md found in "${sourceDir}". Select a valid skill directory.`,
          });
        }
        const skillName = validateSkillName(input.name ?? path.basename(sourceDir));
        if (!skillName) {
          return yield* new HarnessConfigError({
            message: `Invalid skill name derived from "${input.name ?? sourceDir}".`,
          });
        }

        const state = yield* loadState();
        const targets = yield* resolveTargets();

        if (input.scope === "global") {
          const destPath = path.join(globalSkillsDir, skillName);
          yield* fileSystem.makeDirectory(globalSkillsDir, { recursive: true }).pipe(
            Effect.mapError(
              (cause) =>
                new HarnessConfigError({
                  message: `Failed to create ${globalSkillsDir}: ${String(cause)}`,
                }),
            ),
          );
          if (path.resolve(sourceDir) !== path.resolve(destPath)) {
            yield* Effect.tryPromise({
              try: async () => {
                await NodeFSP.rm(destPath, { recursive: true, force: true });
                await NodeFSP.cp(sourceDir, destPath, {
                  recursive: true,
                  dereference: true,
                  force: true,
                });
              },
              catch: (cause) =>
                new HarnessConfigError({
                  message: `Failed to import skill "${skillName}": ${String(cause)}`,
                }),
            });
          }
          addUnique(state.globalSkillNames, skillName);
          yield* syncAllInternal(targets, state);
        } else {
          const target = targets.find((t) => t.targetId === input.targetId);
          if (!target) {
            return yield* new HarnessConfigError({
              message: `Unknown harness target: ${input.targetId ?? "(none)"}`,
            });
          }
          const destPath = path.join(target.skillsDir, skillName);
          yield* fileSystem.makeDirectory(target.skillsDir, { recursive: true }).pipe(
            Effect.mapError(
              (cause) =>
                new HarnessConfigError({
                  message: `Failed to create ${target.skillsDir}: ${String(cause)}`,
                }),
            ),
          );
          if (path.resolve(sourceDir) !== path.resolve(destPath)) {
            yield* Effect.tryPromise({
              try: () =>
                NodeFSP.cp(sourceDir, destPath, {
                  recursive: true,
                  dereference: true,
                  force: true,
                }),
              catch: (cause) =>
                new HarnessConfigError({
                  message: `Failed to import skill "${skillName}" to ${target.label}: ${String(cause)}`,
                }),
            });
          }
        }

        yield* saveState(state);
        return yield* buildSnapshot(targets, state);
      }),
    );
  });

  const resolveSkillConflict = Effect.fn("HarnessConfigService.resolveSkillConflict")(function* (
    input: HarnessConfigResolveConflictInput,
  ) {
    return yield* withLock(
      Effect.gen(function* () {
        const skillName = validateSkillName(input.name);
        if (!skillName) {
          return yield* new HarnessConfigError({ message: `Invalid skill name: "${input.name}".` });
        }
        const state = yield* loadState();
        const targets = yield* resolveTargets();
        const target = targets.find((t) => t.targetId === input.targetId);
        if (!target) {
          return yield* new HarnessConfigError({
            message: `Unknown harness target: ${input.targetId}`,
          });
        }
        const globalSkillPath = path.join(globalSkillsDir, skillName);
        if (input.resolution === "overwrite_with_global") {
          yield* syncGlobalSkillToTarget(target, skillName, globalSkillPath, state, true);
        } else {
          addUnique(ensureList(state.keptLocalSkillTargets, target.targetId), skillName);
        }
        yield* saveState(state);
        return yield* buildSnapshot(targets, state);
      }),
    );
  });

  const syncAll = withLock(
    Effect.gen(function* () {
      const state = yield* loadState();
      const targets = yield* resolveTargets();
      yield* syncAllInternal(targets, state);
      yield* saveState(state);
      return yield* buildSnapshot(targets, state);
    }).pipe(Effect.withSpan("HarnessConfigService.syncAll")),
  );

  return HarnessConfigService.of({
    getSnapshot,
    readSkill,
    promoteSkill,
    demoteSkill,
    deleteSkill,
    importSkill,
    resolveSkillConflict,
    syncAll,
  });
});

export const layer = Layer.effect(HarnessConfigService, makeHarnessConfigService());
