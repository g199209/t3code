import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  AntigravitySessionTransferError,
  antigravitySessionBelongsToOtherWorkspace,
  removeAntigravitySessionFiles,
  retireAntigravityRuntimeTempDirs,
  syncAntigravitySessionFiles,
} from "./AntigravitySessionFiles.ts";

const SESSION_ID = "047c62f6-607b-44db-bfbe-f83b67e9e8b1";

const varint = (value: number): number[] => {
  const bytes: number[] = [];
  while (value >= 0x80) {
    bytes.push((value & 0x7f) | 0x80);
    value = Math.floor(value / 0x80);
  }
  return [...bytes, value];
};
const protoField = (number: number, value: string | Uint8Array) => {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  return [...varint(number * 8 + 2), ...varint(bytes.length), ...bytes];
};
const proto = (...parts: number[][]) => Uint8Array.from(parts.flat());

function encodeTrajectoryMetadata(input: {
  readonly sessionId?: string;
  readonly workspaceUris: ReadonlyArray<string>;
}) {
  return proto(
    ...input.workspaceUris.map((uri) => protoField(1, proto(protoField(1, uri)))),
    ...(input.sessionId === undefined ? [] : [protoField(6, input.sessionId)]),
    ...input.workspaceUris.map((uri) => protoField(7, uri)),
  );
}

function writeNativeSessionDb(dbPath: string, blob?: Uint8Array) {
  const database = new NodeSqlite.DatabaseSync(dbPath);
  try {
    database.exec("CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)");
    if (blob !== undefined) {
      database
        .prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)")
        .run("main", blob);
    }
  } finally {
    database.close();
  }
}

const makeNativeSessionFixture = Effect.fn("makeNativeSessionFixture")(function* (input: {
  readonly sessionId?: string;
  readonly workspacePaths: ReadonlyArray<string>;
  readonly metadataSessionId?: string;
  readonly corruptBlob?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-session-files-" });
  const profileDirectory = path.join(root, "profile");
  const acpDirectory = path.join(profileDirectory, "antigravity-acp");
  const conversations = path.join(acpDirectory, "conversations");
  const annotations = path.join(acpDirectory, "annotations");
  const sessionId = input.sessionId ?? SESSION_ID;
  const brain = path.join(acpDirectory, "brain", sessionId);
  const base = path.join(conversations, sessionId);
  const annotationFile = path.join(annotations, `${sessionId}.pbtxt`);

  yield* fs.makeDirectory(conversations, { recursive: true });
  yield* fs.makeDirectory(annotations, { recursive: true });
  yield* fs.makeDirectory(brain, { recursive: true });

  const blob = input.corruptBlob
    ? Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])
    : encodeTrajectoryMetadata({
        sessionId: input.metadataSessionId ?? sessionId,
        workspaceUris: input.workspacePaths.map((entry) => NodeURL.pathToFileURL(entry).href),
      });
  writeNativeSessionDb(`${base}.db`, blob);
  yield* fs.writeFileString(`${base}.db-wal`, "wal");
  yield* fs.writeFileString(`${base}.db-shm`, "shm");
  yield* fs.writeFileString(path.join(brain, "output.txt"), "artifact");
  yield* fs.writeFileString(annotationFile, "annotation");

  return { root, profileDirectory, base, brain, annotationFile, sessionId };
});

it.layer(NodeServices.layer)("removeAntigravitySessionFiles", (it) => {
  it.effect(
    "removes Antigravity 1.5+ session files without a .meta sidecar when the DB matches cwd",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-setup-" });
        const realCwd = yield* fs.realPath(cwd);
        const fixture = yield* makeNativeSessionFixture({
          workspacePaths: [realCwd, cwd],
        });

        yield* removeAntigravitySessionFiles({
          profileDirectory: fixture.profileDirectory,
          sessionId: fixture.sessionId,
          cwd,
        });

        expect(yield* fs.exists(`${fixture.base}.db`)).toBe(false);
        expect(yield* fs.exists(`${fixture.base}.db-wal`)).toBe(false);
        expect(yield* fs.exists(`${fixture.base}.db-shm`)).toBe(false);
        expect(yield* fs.exists(fixture.brain)).toBe(false);
        expect(yield* fs.exists(fixture.annotationFile)).toBe(false);
        expect(yield* fs.exists(path.dirname(fixture.base))).toBe(true);
      }),
  );

  it.effect("keeps a 1.5+ session DB whose metadata belongs to a different workspace", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const projectCwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-project-" });
      const helperCwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-helper-" });
      const fixture = yield* makeNativeSessionFixture({
        workspacePaths: [projectCwd],
      });

      yield* removeAntigravitySessionFiles({
        profileDirectory: fixture.profileDirectory,
        sessionId: fixture.sessionId,
        cwd: helperCwd,
      });

      expect(yield* fs.exists(`${fixture.base}.db`)).toBe(true);
      expect(yield* fs.exists(fixture.brain)).toBe(true);
      expect(yield* fs.exists(fixture.annotationFile)).toBe(true);
    }),
  );

  it.effect("keeps a 1.5+ session DB that also includes an additional workspace", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const helperCwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-helper-" });
      const attachmentsDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-attachments-" });
      const fixture = yield* makeNativeSessionFixture({
        workspacePaths: [helperCwd, attachmentsDir],
      });

      yield* removeAntigravitySessionFiles({
        profileDirectory: fixture.profileDirectory,
        sessionId: fixture.sessionId,
        cwd: helperCwd,
      });

      expect(yield* fs.exists(`${fixture.base}.db`)).toBe(true);
      expect(yield* fs.exists(fixture.brain)).toBe(true);
      expect(yield* fs.exists(fixture.annotationFile)).toBe(true);
    }),
  );
});

it.layer(NodeServices.layer)("antigravitySessionBelongsToOtherWorkspace", (it) => {
  it.effect("is true only when cwd is none of the session's recorded workspaces", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const checkout = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-checkout-" });
      const worktree = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-worktree-" });
      const attachmentsDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-attachments-" });
      const fixture = yield* makeNativeSessionFixture({
        workspacePaths: [checkout, attachmentsDir],
      });
      const belongsElsewhere = (cwd: string) =>
        antigravitySessionBelongsToOtherWorkspace({
          profileDirectory: fixture.profileDirectory,
          sessionId: fixture.sessionId,
          cwd,
        });

      expect(yield* belongsElsewhere(checkout)).toBe(false);
      expect(yield* belongsElsewhere(worktree)).toBe(true);
    }),
  );
});

it.layer(NodeServices.layer)("retireAntigravityRuntimeTempDirs", (it) => {
  it.effect("moves leftovers aside at once and deletes them, plus older retirees, later", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.makeTempDirectoryScoped();
      const runtimeTemp = path.join(parent, "abc123");
      const orphan = path.join(runtimeTemp, "run-orphan", "_MEI123");
      yield* fs.makeDirectory(orphan, { recursive: true });
      yield* fs.writeFileString(path.join(orphan, "payload.bin"), "stale");
      yield* fs.makeDirectory(path.join(parent, "abc123.old-unfinished", "runtime"), {
        recursive: true,
      });
      yield* fs.makeDirectory(path.join(parent, "other-instance"));

      const removeRetired = yield* retireAntigravityRuntimeTempDirs(runtimeTemp);
      expect(yield* fs.exists(runtimeTemp)).toBe(false);
      const retired = (yield* fs.readDirectory(parent)).filter((entry) =>
        entry.startsWith("abc123.old-"),
      );
      expect(retired).toHaveLength(2);

      yield* removeRetired;
      expect((yield* fs.readDirectory(parent)).toSorted()).toEqual(["other-instance"]);
    }),
  );
});

it.layer(NodeServices.layer)("syncAntigravitySessionFiles", (it) => {
  it.effect(
    "copies WAL-committed session DB, brain directory, and annotations between account profiles and overwrites stale target copies",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-sync-" });
        const sourceProfile = path.join(root, "account-a");
        const targetProfile = path.join(root, "account-b");
        const srcAcp = path.join(sourceProfile, "antigravity-acp");
        const dstAcp = path.join(targetProfile, "antigravity-acp");

        yield* fs.makeDirectory(path.join(srcAcp, "conversations"), { recursive: true });
        yield* fs.makeDirectory(path.join(srcAcp, "brain", SESSION_ID), { recursive: true });
        yield* fs.makeDirectory(path.join(srcAcp, "annotations"), { recursive: true });

        // Leave an uncheckpointed WAL write in account-a's DB.
        const srcDbPath = path.join(srcAcp, "conversations", `${SESSION_ID}.db`);
        const writer = new NodeSqlite.DatabaseSync(srcDbPath);
        try {
          writer.exec(
            "PRAGMA journal_mode=WAL; CREATE TABLE steps (idx INTEGER PRIMARY KEY, payload TEXT);",
          );
          writer.prepare("INSERT INTO steps (idx, payload) VALUES (?, ?)").run(1, "from-account-a");
          yield* fs.writeFileString(
            path.join(srcAcp, "brain", SESSION_ID, "note.md"),
            "latest-brain",
          );
          yield* fs.writeFileString(
            path.join(srcAcp, "annotations", `${SESSION_ID}.pbtxt`),
            "ann-a",
          );

          // Pre-populate stale data + stale WAL/SHM in account-b (simulating A -> B -> A round-trip).
          yield* fs.makeDirectory(path.join(dstAcp, "conversations"), { recursive: true });
          yield* fs.makeDirectory(path.join(dstAcp, "brain", SESSION_ID), { recursive: true });
          const dstDbPath = path.join(dstAcp, "conversations", `${SESSION_ID}.db`);
          const stale = new NodeSqlite.DatabaseSync(dstDbPath);
          try {
            stale.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, payload TEXT);");
            stale.prepare("INSERT INTO steps (idx, payload) VALUES (?, ?)").run(0, "stale-copy");
          } finally {
            stale.close();
          }
          yield* fs.writeFileString(`${dstDbPath}-wal`, "stale-wal");
          yield* fs.writeFileString(`${dstDbPath}-shm`, "stale-shm");
          yield* fs.writeFileString(path.join(dstAcp, "brain", SESSION_ID, "stale.md"), "old");

          yield* syncAntigravitySessionFiles({
            sourceProfileDirectory: sourceProfile,
            targetProfileDirectory: targetProfile,
            sessionId: SESSION_ID,
          });
        } finally {
          writer.close();
        }

        const dstDbPath = path.join(dstAcp, "conversations", `${SESSION_ID}.db`);
        expect(yield* fs.exists(`${dstDbPath}-wal`)).toBe(false);
        expect(yield* fs.exists(`${dstDbPath}-shm`)).toBe(false);

        const reader = new NodeSqlite.DatabaseSync(dstDbPath, { readOnly: true });
        try {
          const rows = reader.prepare("SELECT idx, payload FROM steps ORDER BY idx").all();
          expect(rows).toEqual([{ idx: 1, payload: "from-account-a" }]);
        } finally {
          reader.close();
        }
        expect(yield* fs.readFileString(path.join(dstAcp, "brain", SESSION_ID, "note.md"))).toBe(
          "latest-brain",
        );
        expect(yield* fs.exists(path.join(dstAcp, "brain", SESSION_ID, "stale.md"))).toBe(false);
        expect(
          yield* fs.readFileString(path.join(dstAcp, "annotations", `${SESSION_ID}.pbtxt`)),
        ).toBe("ann-a");
      }),
  );

  it.effect("fails explicitly with AntigravitySessionTransferError when source DB is missing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-sync-missing-" });
      const sourceProfile = path.join(root, "account-a");
      const targetProfile = path.join(root, "account-b");
      yield* fs.makeDirectory(path.join(sourceProfile, "antigravity-acp", "conversations"), {
        recursive: true,
      });

      const error = yield* syncAntigravitySessionFiles({
        sourceProfileDirectory: sourceProfile,
        targetProfileDirectory: targetProfile,
        sessionId: SESSION_ID,
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(AntigravitySessionTransferError);
      expect(error.message).toContain(`${SESSION_ID}.db`);
    }),
  );

  it.effect(
    "refuses to overwrite a newer target session DB with a stale source DB that has fewer steps",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-sync-stale-" });
        const sourceProfile = path.join(root, "account-stale");
        const targetProfile = path.join(root, "account-newer");
        const srcAcp = path.join(sourceProfile, "antigravity-acp");
        const dstAcp = path.join(targetProfile, "antigravity-acp");

        yield* fs.makeDirectory(path.join(srcAcp, "conversations"), { recursive: true });
        yield* fs.makeDirectory(path.join(srcAcp, "brain", SESSION_ID), { recursive: true });
        yield* fs.makeDirectory(path.join(dstAcp, "conversations"), { recursive: true });
        yield* fs.makeDirectory(path.join(dstAcp, "brain", SESSION_ID), { recursive: true });

        const srcDbPath = path.join(srcAcp, "conversations", `${SESSION_ID}.db`);
        const srcDb = new NodeSqlite.DatabaseSync(srcDbPath);
        try {
          srcDb.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, payload TEXT);");
          srcDb.prepare("INSERT INTO steps (idx, payload) VALUES (?, ?)").run(0, "old-step-0");
          srcDb.prepare("INSERT INTO steps (idx, payload) VALUES (?, ?)").run(1, "old-step-1");
        } finally {
          srcDb.close();
        }
        yield* fs.writeFileString(path.join(srcAcp, "brain", SESSION_ID, "note.md"), "stale-brain");

        const dstDbPath = path.join(dstAcp, "conversations", `${SESSION_ID}.db`);
        const dstDb = new NodeSqlite.DatabaseSync(dstDbPath);
        try {
          dstDb.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, payload TEXT);");
          for (let idx = 0; idx < 5; idx += 1) {
            dstDb.prepare("INSERT INTO steps (idx, payload) VALUES (?, ?)").run(idx, `new-${idx}`);
          }
        } finally {
          dstDb.close();
        }
        yield* fs.writeFileString(path.join(dstAcp, "brain", SESSION_ID, "note.md"), "newer-brain");

        const error = yield* syncAntigravitySessionFiles({
          sourceProfileDirectory: sourceProfile,
          targetProfileDirectory: targetProfile,
          sessionId: SESSION_ID,
        }).pipe(Effect.flip);

        expect(error).toBeInstanceOf(AntigravitySessionTransferError);
        expect(error.message).toContain("Refusing to overwrite newer Antigravity session database");

        const reader = new NodeSqlite.DatabaseSync(dstDbPath, { readOnly: true });
        try {
          const rows = reader.prepare("SELECT COUNT(*) AS count FROM steps").get() as {
            count: number;
          };
          expect(rows.count).toBe(5);
        } finally {
          reader.close();
        }
        expect(yield* fs.readFileString(path.join(dstAcp, "brain", SESSION_ID, "note.md"))).toBe(
          "newer-brain",
        );
      }),
  );
});
