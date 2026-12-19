// oxlint-disable effecttsgo/node-builtin-import -- node:sqlite reads the native session database read-only and cross-account transfer copies session files.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { protoFields } from "./AntigravityConfig.ts";
import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";

const isNativeSessionId = Schema.is(Schema.String.check(Schema.isUUID(4)));
const decodeSessionMetadata = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ cwd: Schema.String })),
);

// Field numbers from the runtime's TrajectoryMetadata proto in trajectory_metadata_blob.
const TRAJECTORY_WORKSPACES = 1;
const WORKSPACE_URI = 1;
const TRAJECTORY_SESSION_ID = 6;
const TRAJECTORY_WORKSPACE_URIS = 7;
const MAX_METADATA_BLOB_BYTES = 1024 * 1024;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function decodeTrajectoryOwnership(blob: Uint8Array):
  | {
      readonly sessionId: string | undefined;
      readonly workspaceUris: ReadonlyArray<string>;
    }
  | undefined {
  try {
    let sessionId: string | undefined;
    const workspaceUris: Array<string> = [];
    for (const [field, value] of protoFields(blob)) {
      if (field === TRAJECTORY_SESSION_ID && sessionId === undefined) {
        const decoded = utf8Decoder.decode(value).trim();
        if (decoded.length > 0) sessionId = decoded;
      } else if (field === TRAJECTORY_WORKSPACES) {
        for (const [nestedField, nestedValue] of protoFields(value)) {
          if (nestedField !== WORKSPACE_URI) continue;
          const uri = utf8Decoder.decode(nestedValue).trim();
          if (uri.length > 0) workspaceUris.push(uri);
        }
      } else if (field === TRAJECTORY_WORKSPACE_URIS) {
        const uri = utf8Decoder.decode(value).trim();
        if (uri.length > 0) workspaceUris.push(uri);
      }
    }
    return { sessionId, workspaceUris };
  } catch {
    return undefined;
  }
}

async function readDatabaseWorkspacePaths(
  profileDirectory: string,
  sessionId: string,
): Promise<ReadonlyArray<string> | undefined> {
  const profileRoot = await antigravityProfileRoot(profileDirectory);
  if (profileRoot === undefined) return undefined;
  const databasePath = (
    await antigravityManagedPath(
      profileRoot,
      ["antigravity-acp", "conversations", `${sessionId}.db`],
      "file",
    )
  )?.path;
  if (databasePath === undefined) return undefined;

  let database: NodeSqlite.DatabaseSync | undefined;
  try {
    database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
    database.exec("PRAGMA busy_timeout = 100");
    const rows = database
      .prepare("SELECT data FROM trajectory_metadata_blob WHERE length(data) <= ? LIMIT 2")
      .all(MAX_METADATA_BLOB_BYTES);
    if (rows.length !== 1) return undefined;
    const row = rows[0];
    if (
      row === null ||
      typeof row !== "object" ||
      !("data" in row) ||
      !(row.data instanceof Uint8Array)
    ) {
      return undefined;
    }
    const metadata = decodeTrajectoryOwnership(row.data);
    if (
      metadata === undefined ||
      metadata.workspaceUris.length === 0 ||
      (metadata.sessionId !== undefined && metadata.sessionId !== sessionId)
    ) {
      return undefined;
    }
    return metadata.workspaceUris.map((uri) => NodeURL.fileURLToPath(uri));
  } catch {
    return undefined;
  } finally {
    database?.close();
  }
}

// The runtime may store the resolved path (macOS `/var` -> `/private/var`) or another drive-letter case.
const pathKey = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
) {
  const resolved = yield* fs
    .realPath(target)
    .pipe(Effect.orElseSucceed(() => path.resolve(target)));
  return path.sep === "\\" ? resolved.toLowerCase() : resolved;
});

/**
 * Whether `cwd` is every (or, with `some`, one) workspace the runtime recorded for the native
 * session; `undefined` when it recorded none we can read.
 */
const sessionWorkspaceMatches = Effect.fnUntraced(function* (input: {
  readonly profileDirectory: string;
  readonly sessionId: string;
  readonly cwd: string;
  readonly some?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = path.join(
    input.profileDirectory,
    "antigravity-acp",
    "conversations",
    input.sessionId,
  );
  if (yield* fs.exists(`${base}.meta`)) {
    const metadata = yield* fs
      .readFileString(`${base}.meta`)
      .pipe(Effect.flatMap(decodeSessionMetadata));
    return metadata.cwd === input.cwd;
  }
  // Antigravity CLI 1.5+ writes no `.meta` sidecar; workspace URIs live in the session DB.
  const workspacePaths = yield* Effect.promise(() =>
    readDatabaseWorkspacePaths(input.profileDirectory, input.sessionId),
  );
  if (workspacePaths === undefined || workspacePaths.length === 0) return undefined;
  const cwdKey = yield* pathKey(fs, path, input.cwd);
  for (const workspacePath of workspacePaths) {
    const matches = (yield* pathKey(fs, path, workspacePath)) === cwdKey;
    if (matches === (input.some === true)) return matches;
  }
  return input.some !== true;
});

/**
 * The runtime binds a session's workspace at session/new and ignores the cwd sent with
 * session/resume, so a session recorded for another workspace cannot be resumed in `cwd`.
 */
export const antigravitySessionBelongsToOtherWorkspace = (input: {
  readonly profileDirectory: string;
  readonly sessionId: string;
  readonly cwd: string;
}) =>
  isNativeSessionId(input.sessionId)
    ? sessionWorkspaceMatches({ ...input, some: true }).pipe(
        Effect.map((matches) => matches === false),
        Effect.orElseSucceed(() => false),
      )
    : Effect.succeed(false);

/** Call after the process closes. The unique temporary cwd proves which session we own. */
export const removeAntigravitySessionFiles = Effect.fn("removeAntigravitySessionFiles")(
  function* (input: {
    readonly profileDirectory: string;
    readonly sessionId: string | undefined;
    readonly cwd: string;
  }) {
    const { sessionId } = input;
    if (sessionId === undefined || !isNativeSessionId(sessionId)) {
      return;
    }
    if ((yield* sessionWorkspaceMatches({ ...input, sessionId })) !== true) {
      return;
    }
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const acpDirectory = path.join(input.profileDirectory, "antigravity-acp");
    const base = path.join(acpDirectory, "conversations", sessionId);

    for (const suffix of [".db", ".db-wal", ".db-shm", ".db-journal", ".meta"]) {
      yield* fs.remove(`${base}${suffix}`, { force: true });
    }
    yield* fs.remove(path.join(acpDirectory, "brain", sessionId), {
      recursive: true,
      force: true,
    });
    yield* fs.remove(path.join(acpDirectory, "annotations", `${sessionId}.pbtxt`), {
      force: true,
    });
  },
  Effect.catch(() => Effect.logWarning("Could not remove temporary Antigravity session files.")),
);

const warnRuntimeTempLeftovers = Effect.logWarning(
  "Could not remove leftover Antigravity runtime temp files.",
);

/**
 * Sweep only private runtimes before launch; Windows does not protect live extracted data files from deletion.
 * Moves leftovers aside and returns their slow deletion (seconds on Windows) to run off the startup path.
 */
export const retireAntigravityRuntimeTempDirs = Effect.fn("retireAntigravityRuntimeTempDirs")(
  function* (tempDirectory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = path.dirname(tempDirectory);
    const prefix = `${path.basename(tempDirectory)}.old-`;
    if (yield* fs.exists(tempDirectory)) {
      yield* fs.makeTempDirectory({ directory: parent, prefix }).pipe(
        Effect.flatMap((retired) => fs.rename(tempDirectory, path.join(retired, "runtime"))),
        Effect.catch(() => fs.remove(tempDirectory, { recursive: true, force: true })),
      );
    }
    const entries = yield* fs.readDirectory(parent).pipe(Effect.orElseSucceed(() => []));
    return Effect.forEach(
      entries.filter((entry) => entry.startsWith(prefix)),
      (entry) =>
        fs
          .remove(path.join(parent, entry), { recursive: true, force: true })
          .pipe(Effect.catch(() => warnRuntimeTempLeftovers)),
      { discard: true },
    );
  },
  Effect.catch(() => warnRuntimeTempLeftovers.pipe(Effect.as(Effect.void))),
);

export class AntigravitySessionTransferError extends Schema.TaggedError<AntigravitySessionTransferError>()(
  "AntigravitySessionTransferError",
  {
    sessionId: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

function uniqueSyncSuffix(): string {
  return `sync-${process.pid}-${NodeCrypto.randomUUID().slice(0, 8)}`;
}

async function copyFileAtomically(
  sourcePath: string,
  targetPath: string,
  mode = 0o600,
): Promise<void> {
  const stagedPath = NodePath.join(
    NodePath.dirname(targetPath),
    `.${NodePath.basename(targetPath)}.${uniqueSyncSuffix()}`,
  );
  try {
    await NodeFSP.copyFile(sourcePath, stagedPath);
    await NodeFSP.chmod(stagedPath, mode).catch(() => undefined);
    await NodeFSP.rename(stagedPath, targetPath);
  } catch (error) {
    await NodeFSP.rm(stagedPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function copyDirectoryAtomically(sourcePath: string, targetPath: string): Promise<void> {
  const parent = NodePath.dirname(targetPath);
  const base = NodePath.basename(targetPath);
  const suffix = uniqueSyncSuffix();
  const stagedPath = NodePath.join(parent, `.${base}.${suffix}`);
  const backupPath = NodePath.join(parent, `.${base}.bak-${suffix}`);
  let movedTargetToBackup = false;
  try {
    await NodeFSP.cp(sourcePath, stagedPath, {
      recursive: true,
      dereference: true,
      errorOnExist: true,
    });
    const targetExists = await NodeFSP.lstat(targetPath)
      .then(() => true)
      .catch(() => false);
    if (targetExists) {
      await NodeFSP.rename(targetPath, backupPath);
      movedTargetToBackup = true;
    }
    await NodeFSP.rename(stagedPath, targetPath);
    if (movedTargetToBackup) {
      await NodeFSP.rm(backupPath, { recursive: true, force: true }).catch(() => undefined);
    }
  } catch (error) {
    if (movedTargetToBackup) {
      await NodeFSP.rename(backupPath, targetPath).catch(() => undefined);
    }
    await NodeFSP.rm(stagedPath, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

function readAntigravityStepCount(database: NodeSqlite.DatabaseSync): number | undefined {
  try {
    const row = database.prepare("SELECT COUNT(*) AS count FROM steps").get() as
      | { readonly count?: unknown }
      | undefined;
    return typeof row?.count === "number" && Number.isFinite(row.count) ? row.count : undefined;
  } catch {
    return undefined;
  }
}

function readAntigravityStepCountAtPath(dbPath: string): number | undefined {
  let database: NodeSqlite.DatabaseSync | undefined;
  try {
    database = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    database.exec("PRAGMA busy_timeout = 2000");
    return readAntigravityStepCount(database);
  } catch {
    return undefined;
  } finally {
    database?.close();
  }
}

/**
 * Copies a single Antigravity native session (`.db` merged via read-only `VACUUM INTO`, plus
 * `brain/<id>` and `annotations/<id>.pbtxt`) from one account's profile directory to another so
 * the target account can `session/load` the exact native trajectory losslessly.
 */
export const syncAntigravitySessionFiles = Effect.fn("syncAntigravitySessionFiles")(
  function* (input: {
    readonly sourceProfileDirectory: string;
    readonly targetProfileDirectory: string;
    readonly sessionId: string;
  }) {
    const { sourceProfileDirectory, targetProfileDirectory, sessionId } = input;
    if (!isNativeSessionId(sessionId)) {
      return yield* new AntigravitySessionTransferError({
        sessionId,
        detail: `Cannot transfer Antigravity session "${sessionId}": invalid native session ID.`,
      });
    }
    const sourceRoot = yield* Effect.promise(() => antigravityProfileRoot(sourceProfileDirectory));
    if (sourceRoot === undefined) {
      return yield* new AntigravitySessionTransferError({
        sessionId,
        detail: `Source Antigravity profile directory does not exist for session ${sessionId}.`,
      });
    }
    yield* Effect.tryPromise({
      try: () => NodeFSP.mkdir(targetProfileDirectory, { recursive: true, mode: 0o700 }),
      catch: (cause) =>
        new AntigravitySessionTransferError({
          sessionId,
          detail: `Could not prepare target Antigravity profile directory for session ${sessionId}.`,
          cause,
        }),
    });
    const targetRoot = yield* Effect.promise(() => antigravityProfileRoot(targetProfileDirectory));
    if (targetRoot === undefined) {
      return yield* new AntigravitySessionTransferError({
        sessionId,
        detail: `Could not resolve target Antigravity profile directory for session ${sessionId}.`,
      });
    }
    if (sourceRoot === targetRoot) {
      return;
    }

    const sourceDb = yield* Effect.promise(() =>
      antigravityManagedPath(
        sourceRoot,
        ["antigravity-acp", "conversations", `${sessionId}.db`],
        "file",
      ),
    );
    if (sourceDb === undefined) {
      return yield* new AntigravitySessionTransferError({
        sessionId,
        detail: `Native Antigravity session database (${sessionId}.db) was not found in the previous account profile.`,
      });
    }

    const targetAcpDir = NodePath.join(targetRoot, "antigravity-acp");
    const targetConversationsDir = NodePath.join(targetAcpDir, "conversations");
    const targetBrainDir = NodePath.join(targetAcpDir, "brain");
    const targetAnnotationsDir = NodePath.join(targetAcpDir, "annotations");

    yield* Effect.tryPromise({
      try: async () => {
        await NodeFSP.mkdir(targetConversationsDir, { recursive: true, mode: 0o700 });
        const targetDbPath = NodePath.join(targetConversationsDir, `${sessionId}.db`);
        const stagedDbPath = NodePath.join(
          targetConversationsDir,
          `.${sessionId}.db.${uniqueSyncSuffix()}`,
        );

        let database: NodeSqlite.DatabaseSync | undefined;
        let sourceStepCount: number | undefined;
        try {
          database = new NodeSqlite.DatabaseSync(sourceDb.path, { readOnly: true });
          database.exec("PRAGMA busy_timeout = 2000");
          sourceStepCount = readAntigravityStepCount(database);
          const targetStepCount = readAntigravityStepCountAtPath(targetDbPath);
          if (
            sourceStepCount !== undefined &&
            targetStepCount !== undefined &&
            sourceStepCount < targetStepCount
          ) {
            throw new Error(
              `Refusing to overwrite newer Antigravity session database (${sessionId}.db, ${targetStepCount} steps) with stale copy from previous account (${sourceStepCount} steps).`,
            );
          }
          database.prepare("VACUUM INTO ?").run(stagedDbPath);
        } catch (error) {
          await NodeFSP.rm(stagedDbPath, { force: true }).catch(() => undefined);
          throw error;
        } finally {
          database?.close();
        }

        try {
          for (const suffix of ["-wal", "-shm", "-journal"]) {
            await NodeFSP.rm(`${targetDbPath}${suffix}`, { force: true }).catch(() => undefined);
          }
          await NodeFSP.chmod(stagedDbPath, 0o600).catch(() => undefined);
          await NodeFSP.rename(stagedDbPath, targetDbPath);
        } catch (error) {
          await NodeFSP.rm(stagedDbPath, { force: true }).catch(() => undefined);
          throw error;
        }

        const sourceMeta = await antigravityManagedPath(
          sourceRoot,
          ["antigravity-acp", "conversations", `${sessionId}.meta`],
          "file",
        );
        if (sourceMeta !== undefined) {
          await copyFileAtomically(
            sourceMeta.path,
            NodePath.join(targetConversationsDir, `${sessionId}.meta`),
          );
        }

        const sourceBrain = await antigravityManagedPath(
          sourceRoot,
          ["antigravity-acp", "brain", sessionId],
          "directory",
        );
        if (sourceBrain !== undefined) {
          await NodeFSP.mkdir(targetBrainDir, { recursive: true, mode: 0o700 });
          await copyDirectoryAtomically(sourceBrain.path, NodePath.join(targetBrainDir, sessionId));
        }

        const sourceAnnotation = await antigravityManagedPath(
          sourceRoot,
          ["antigravity-acp", "annotations", `${sessionId}.pbtxt`],
          "file",
        );
        if (sourceAnnotation !== undefined) {
          await NodeFSP.mkdir(targetAnnotationsDir, { recursive: true, mode: 0o700 });
          await copyFileAtomically(
            sourceAnnotation.path,
            NodePath.join(targetAnnotationsDir, `${sessionId}.pbtxt`),
          );
        }
      },
      catch: (cause) =>
        new AntigravitySessionTransferError({
          sessionId,
          detail: `Failed to copy native Antigravity session ${sessionId} between account profiles: ${cause instanceof Error ? cause.message : String(cause)}`,
          cause,
        }),
    });
  },
);
