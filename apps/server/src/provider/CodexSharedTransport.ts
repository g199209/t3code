import * as NodeWS from "@effect/platform-node/NodeWS";
import { AcpRegistryOperationError } from "@t3tools/contracts/acpRegistry";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as CodexClient from "effect-codex-app-server/client";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as Socket from "effect/socket/Socket";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- ws needs a Node duplex for Codex's byte proxy.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Detached Windows app-server needs a raw log file descriptor for stdio redirection.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Join the proxy's Node stdin and stdout directly.
import * as NodeStream from "node:stream";
import { buildCodexInitializeParams } from "./CodexProvider.ts";

const QueuedInput = Schema.Struct({ id: Schema.String, clientUserMessageId: Schema.String });
const decodeQueuedInputs = Schema.decodeUnknownEffect(
  Schema.Struct({
    data: Schema.Array(QueuedInput),
    nextCursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);
const decodeQueuedInput = Schema.decodeUnknownEffect(
  Schema.Struct({ queuedSubmission: QueuedInput }),
);
const decodeQueueDeletion = Schema.decodeUnknownEffect(Schema.Struct({ deleted: Schema.Boolean }));

type Requests = CodexClient.CodexAppServerClient["Service"]["raw"];

const queuePage = (raw: Requests, threadId: string, cursor: string | undefined) =>
  raw
    .request("thread/queue/list", {
      threadId,
      ...(cursor === undefined ? {} : { cursor }),
    })
    .pipe(Effect.flatMap(decodeQueuedInputs));

export const findQueuedInput = Effect.fn("CodexSharedTransport.findQueuedInput")(function* (
  raw: Requests,
  threadId: string,
  clientUserMessageId: string,
) {
  let cursor: string | undefined;
  do {
    const page = yield* queuePage(raw, threadId, cursor);
    const found = page.data.find((entry) => entry.clientUserMessageId === clientUserMessageId);
    if (found !== undefined) return found;
    if (page.nextCursor === cursor) return undefined;
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return undefined;
});

export const listQueuedInputs = Effect.fn("CodexSharedTransport.listQueuedInputs")(function* (
  raw: Requests,
  threadId: string,
) {
  const queued: Array<typeof QueuedInput.Type> = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = yield* queuePage(raw, threadId, cursor);
    for (const item of page.data) queued.push(item);
    cursor = page.nextCursor ?? undefined;
    if (cursor === undefined || cursors.has(cursor)) break;
    cursors.add(cursor);
  } while (true);
  return queued;
});

export const enqueueInput = Effect.fn("CodexSharedTransport.enqueueInput")(function* (
  raw: Requests,
  input: {
    readonly threadId: string;
    readonly clientUserMessageId: string;
    readonly input: unknown;
  },
) {
  const response = yield* raw
    .request("thread/queue/add", input)
    .pipe(Effect.flatMap(decodeQueuedInput));
  return response.queuedSubmission;
});

export const deleteQueuedInput = Effect.fn("CodexSharedTransport.deleteQueuedInput")(function* (
  raw: Requests,
  threadId: string,
  queuedSubmissionId: string,
) {
  const result = yield* raw
    .request("thread/queue/delete", { threadId, queuedSubmissionId })
    .pipe(Effect.flatMap(decodeQueueDeletion));
  return result.deleted;
});

class InvalidCodexSharedEndpoint extends Schema.TaggedError<InvalidCodexSharedEndpoint>()(
  "InvalidCodexSharedEndpoint",
  {},
) {
  override get message() {
    return "Expected a Codex app-server WebSocket URL or an absolute Unix socket path.";
  }
}

export class CodexDaemonCommandError extends Schema.TaggedError<CodexDaemonCommandError>()(
  "CodexDaemonCommandError",
  {
    command: Schema.String,
    exitCode: Schema.NullOr(Schema.Number),
    detail: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message() {
    const code = this.exitCode === null ? "" : ` (exit ${this.exitCode})`;
    return this.detail
      ? `Codex ${this.command} failed${code}: ${this.detail}`
      : `Codex ${this.command} failed${code}.`;
  }
}

const connect = Effect.fn("CodexSharedTransport.connect")(function* (endpoint: string) {
  const url = URL.parse(endpoint);
  if (
    url === null ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    (url.protocol !== "ws:" &&
      url.protocol !== "wss:" &&
      (url.protocol !== "unix:" || url.host !== "" || !url.pathname.startsWith("/")))
  ) {
    return yield* new InvalidCodexSharedEndpoint();
  }
  const socket = yield* Socket.makeWebSocket(
    url.protocol === "unix:" ? `ws+unix://${url.pathname}:/` : url.href,
    { openTimeout: "5 seconds" },
  ).pipe(Effect.provide(NodeWS.layerWebSocketConstructor));
  return yield* clientOnSocket(socket);
});

const clientOnSocket = Effect.fnUntraced(function* (socket: Socket.Socket) {
  const reader = yield* socket.reader;
  const writer = yield* socket.writer;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  return yield* CodexClient.make({
    stdin: Stream.fromPull(Effect.succeed(reader.pull)).pipe(
      Stream.map((frame) =>
        encoder.encode(`${typeof frame === "string" ? frame : decoder.decode(frame)}\n`),
      ),
    ),
    stdout: () =>
      Sink.forEach((chunk: string | Uint8Array) =>
        writer.write((typeof chunk === "string" ? chunk : decoder.decode(chunk)).trimEnd()),
      ),
  });
});

const connectWindowsSocket = Effect.fn("CodexSharedTransport.connectWindowsSocket")(function* (
  binaryPath: string,
  socketPath: string,
  env: NodeJS.ProcessEnv,
) {
  const proxy = yield* resolveSpawnCommand(
    binaryPath,
    ["app-server", "proxy", "--sock", socketPath],
    {
      env,
      bypassNpmShim: true,
    },
  );
  const socket = yield* Socket.fromWebSocket(
    Effect.acquireRelease(
      Effect.sync(() => {
        const child = NodeChildProcess.spawn(proxy.command, proxy.args, {
          env,
          shell: proxy.shell,
          windowsHide: true,
          stdio: ["pipe", "pipe", "ignore"],
        });
        const duplex = NodeStream.Duplex.from({ readable: child.stdout, writable: child.stdin });
        child.on("error", (error) => duplex.destroy(error));
        const ws = new NodeWS.WebSocket("ws://localhost/", {
          createConnection: () => duplex,
        });
        return { child, ws };
      }),
      ({ child, ws }) =>
        Effect.sync(() => {
          ws.terminate();
          child.kill();
        }),
    ).pipe(Effect.map(({ ws }) => ws)),
    { openTimeout: "5 seconds" },
  );
  return yield* clientOnSocket(socket);
});

const decodeDaemon = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ socketPath: Schema.NonEmptyString })),
);

const SharedWsEndpointSchema = Schema.fromJsonString(
  Schema.Struct({
    url: Schema.NonEmptyString,
    pid: Schema.Number,
  }),
);
const decodeSharedWsEndpoint = Schema.decodeUnknownEffect(SharedWsEndpointSchema);
const encodeSharedWsEndpoint = Schema.encodeEffect(SharedWsEndpointSchema);

const WINDOWS_SHARED_WS_STATE_FILE = "t3-shared-app-server.json";
const WINDOWS_SHARED_WS_LOG_FILE = "t3-shared-app-server.log";
const WINDOWS_SHARED_WS_START_TIMEOUT_MS = 15_000;
const windowsWsLaunchLocks = new Map<string, Semaphore.Semaphore>();

const getWindowsWsLaunchLock = (home: string) => {
  const key = home.toLowerCase();
  let lock = windowsWsLaunchLocks.get(key);
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1);
    windowsWsLaunchLocks.set(key, lock);
  }
  return lock;
};

export const parseCodexListeningWsUrl = (output: string): string | undefined =>
  output.match(/listening on:\s*(ws:\/\/127\.0\.0\.1:\d+)\b/i)?.[1];

const isCodexDaemonCommandError = Schema.is(CodexDaemonCommandError);

export const isWindowsElevationDaemonError = (cause: unknown): boolean =>
  isCodexDaemonCommandError(cause) && /non-elevated|administrator privileges/i.test(cause.detail);

const tryConnectSavedWindowsWsEndpoint = Effect.fn(
  "CodexSharedTransport.tryConnectSavedWindowsWsEndpoint",
)(function* (home: string) {
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const statePath = path.join(home, WINDOWS_SHARED_WS_STATE_FILE);
  if (!(yield* fileSystem.exists(statePath).pipe(Effect.orElseSucceed(() => false)))) {
    return Option.none<CodexClient.CodexAppServerClient["Service"]>();
  }
  const raw = yield* fileSystem.readFileString(statePath).pipe(Effect.orElseSucceed(() => ""));
  const parsed = yield* decodeSharedWsEndpoint(raw).pipe(Effect.option);
  if (Option.isNone(parsed)) {
    return Option.none<CodexClient.CodexAppServerClient["Service"]>();
  }
  return yield* connect(parsed.value.url).pipe(
    Effect.asSome,
    Effect.catch(() => Effect.succeedNone),
  );
});

const openWindowsManagedWsServer = Effect.fn("CodexSharedTransport.openWindowsManagedWsServer")(
  function* (input: {
    readonly binaryPath: string;
    readonly home: string;
    readonly env: NodeJS.ProcessEnv;
  }) {
    const path = yield* Path.Path;
    const fileSystem = yield* FileSystem.FileSystem;
    const url = yield* getWindowsWsLaunchLock(input.home).withPermit(
      Effect.gen(function* () {
        const statePath = path.join(input.home, WINDOWS_SHARED_WS_STATE_FILE);
        if (yield* fileSystem.exists(statePath).pipe(Effect.orElseSucceed(() => false))) {
          const raw = yield* fileSystem
            .readFileString(statePath)
            .pipe(Effect.orElseSucceed(() => ""));
          const parsed = yield* decodeSharedWsEndpoint(raw).pipe(Effect.option);
          if (Option.isSome(parsed)) {
            const alive = yield* Effect.scoped(connect(parsed.value.url)).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            );
            if (alive) return parsed.value.url;
          }
        }

        yield* fileSystem.makeDirectory(input.home, { recursive: true });
        const logPath = path.join(input.home, WINDOWS_SHARED_WS_LOG_FILE);
        const launch = yield* (yield* AgentScope).wrap({
          command: input.binaryPath,
          args: ["app-server", "--listen", "ws://127.0.0.1:0"],
          env: input.env,
          name: "codex-app-server-ws",
          shared: true,
          survivesRestart: true,
        });
        const command = yield* resolveSpawnCommand(launch.command, launch.args, {
          env: input.env,
          bypassNpmShim: true,
        });

        const spawned = yield* Effect.try({
          try: () => {
            const logFd = NodeFS.openSync(logPath, "w");
            try {
              const child = NodeChildProcess.spawn(command.command, command.args, {
                env: input.env,
                shell: command.shell,
                detached: true,
                windowsHide: true,
                stdio: ["ignore", logFd, logFd],
              });
              child.unref();
              return child;
            } finally {
              NodeFS.closeSync(logFd);
            }
          },
          catch: (cause) =>
            new CodexDaemonCommandError({
              command: "app-server --listen ws://127.0.0.1:0",
              exitCode: null,
              detail: cause instanceof Error ? cause.message : String(cause),
              cause,
            }),
        });

        let spawnError: Error | undefined;
        spawned.once("error", (error) => {
          spawnError = error;
        });

        const deadlineMs = (yield* Clock.currentTimeMillis) + WINDOWS_SHARED_WS_START_TIMEOUT_MS;
        let listeningUrl: string | undefined;
        while ((yield* Clock.currentTimeMillis) < deadlineMs) {
          const logText = yield* fileSystem
            .readFileString(logPath)
            .pipe(Effect.orElseSucceed(() => ""));
          listeningUrl = parseCodexListeningWsUrl(logText);
          if (listeningUrl !== undefined) break;
          if (spawnError !== undefined || spawned.exitCode !== null) {
            return yield* new CodexDaemonCommandError({
              command: "app-server --listen ws://127.0.0.1:0",
              exitCode: spawned.exitCode,
              detail: (
                logText.trim() ||
                spawnError?.message ||
                "Process exited before listening."
              ).slice(-600),
              ...(spawnError === undefined ? {} : { cause: spawnError }),
            });
          }
          yield* Effect.sleep("100 millis");
        }

        if (listeningUrl === undefined) {
          const logText = yield* fileSystem
            .readFileString(logPath)
            .pipe(Effect.orElseSucceed(() => ""));
          if (spawned.exitCode === null) {
            yield* Effect.sync(() => {
              spawned.kill();
            });
          }
          return yield* new CodexDaemonCommandError({
            command: "app-server --listen ws://127.0.0.1:0",
            exitCode: spawned.exitCode,
            detail:
              logText.trim().slice(-600) ||
              "Timed out waiting for Codex app-server WebSocket listener.",
          });
        }

        const encoded = yield* encodeSharedWsEndpoint({
          url: listeningUrl,
          pid: spawned.pid ?? 0,
        });
        yield* fileSystem.writeFileString(statePath, encoded).pipe(Effect.ignore({ log: true }));
        return listeningUrl;
      }),
    );

    return yield* connect(url);
  },
);

const runDaemonCommand = Effect.fn("CodexSharedTransport.runDaemonCommand")(function* (input: {
  readonly label: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly shell?: boolean;
  readonly timeout: Duration.Input;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { exitCode, stdout, stderr } = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(input.command, input.args, {
          env: input.env,
          ...(input.shell === undefined ? {} : { shell: input.shell }),
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      const [out, err, code] = yield* Effect.all(
        [
          Stream.decodeText(handle.stdout).pipe(Stream.mkString),
          Stream.decodeText(handle.stderr).pipe(Stream.mkString),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { exitCode: Number(code), stdout: out, stderr: err };
    }),
  ).pipe(Effect.timeout(input.timeout));

  const detail = (stderr.trim() || stdout.trim()).slice(0, 600);
  if (exitCode !== 0) {
    return yield* new CodexDaemonCommandError({
      command: input.label,
      exitCode,
      detail,
    });
  }
  return yield* decodeDaemon(stdout).pipe(
    Effect.mapError(
      (cause) =>
        new CodexDaemonCommandError({
          command: input.label,
          exitCode: 0,
          detail: detail || "Expected JSON containing socketPath on stdout.",
          cause,
        }),
    ),
  );
});
export const resolveNativeBinary = Effect.fn("CodexSharedTransport.resolveNativeBinary")(function* (
  binaryPath: string,
  environment: NodeJS.ProcessEnv,
  codexHome: string,
) {
  if (binaryPath !== "codex" || (yield* HostProcess.Platform) !== "win32") return binaryPath;
  const pathBinary = yield* resolveCommandPath(binaryPath, { env: environment });
  if (pathBinary !== null) return pathBinary;

  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  for (const install of ["standalone", "app-server-daemon"]) {
    const executable = path.join(codexHome, "packages", install, "current", "bin", "codex.exe");
    if (yield* fs.exists(executable).pipe(Effect.orElseSucceed(() => false))) return executable;
  }

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const app = yield* spawner
    .string(
      ChildProcess.make(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1 -ExpandProperty InstallLocation",
        ],
        { env: environment },
      ),
    )
    .pipe(
      Effect.timeout("5 seconds"),
      Effect.map((output) => output.trim()),
      Effect.orElseSucceed(() => ""),
    );
  if (!path.isAbsolute(app)) return binaryPath;
  const executable = path.join(app, "app", "resources", "codex.exe");
  return (yield* fs.exists(executable).pipe(Effect.orElseSucceed(() => false)))
    ? executable
    : binaryPath;
});

function socketIsAbsent(cause: unknown, depth = 0): boolean {
  if (depth >= 5 || cause === null || typeof cause !== "object") return false;
  return (
    ("code" in cause && (cause.code === "ENOENT" || cause.code === "ECONNREFUSED")) ||
    ("cause" in cause && socketIsAbsent(cause.cause, depth + 1)) ||
    ("error" in cause && socketIsAbsent(cause.error, depth + 1)) ||
    ("reason" in cause && socketIsAbsent(cause.reason, depth + 1))
  );
}

interface NativeRuntime {
  readonly binaryPath: string;
  readonly homePath: string;
  readonly environment: NodeJS.ProcessEnv;
}

export const openNative = Effect.fn("CodexSharedTransport.openNative")(function* (
  input: NativeRuntime,
) {
  const { environment } = input;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const userHome = yield* HostProcess.HomeDirectory;
  const home = path.resolve(
    input.homePath || environment.CODEX_HOME || path.join(userHome, ".codex"),
  );
  const configured = environment.CODEX_APP_SERVER_WS_URL?.trim();
  if (configured) return yield* connect(configured);

  const windows = (yield* HostProcess.Platform) === "win32";
  if (!windows) {
    const control = path.join(home, "app-server-control");
    for (const name of ["app-server-control.sock", "desktop-ssh-websocket-v0.sock"]) {
      const socket = path.join(control, name);
      if (!(yield* fileSystem.exists(socket))) continue;
      const endpoint = yield* path.toFileUrl(socket);
      const existing = yield* connect(endpoint.href.replace(/^file:/, "unix:")).pipe(
        Effect.asSome,
        Effect.catchIf(socketIsAbsent, () => Effect.succeedNone),
      );
      if (Option.isSome(existing)) return existing.value;
    }
  }

  const env = { ...environment, CODEX_HOME: home };
  const binaryPath = yield* resolveNativeBinary(input.binaryPath || "codex", env, home);
  const launch = yield* (yield* AgentScope).wrap({
    command: binaryPath,
    args: ["app-server", "daemon", "start"],
    env,
    name: "codex-daemon",
    shared: true,
    survivesRestart: true,
  });
  const command = yield* resolveSpawnCommand(launch.command, launch.args, {
    env,
    bypassNpmShim: true,
  });
  const start = runDaemonCommand({
    label: "app-server daemon start",
    command: command.command,
    args: command.args,
    env,
    ...(command.shell === undefined ? {} : { shell: command.shell }),
    timeout: "15 seconds",
  });
  if (windows) {
    // The native status command discovers the socket even when Windows will not allow a new daemon.
    const status = yield* resolveSpawnCommand(binaryPath, ["app-server", "daemon", "version"], {
      env,
      bypassNpmShim: true,
    });
    const existingDaemon = yield* runDaemonCommand({
      label: "app-server daemon version",
      command: status.command,
      args: status.args,
      env,
      ...(status.shell === undefined ? {} : { shell: status.shell }),
      timeout: "5 seconds",
    }).pipe(Effect.option);
    if (Option.isSome(existingDaemon)) {
      // Node's local sockets use named pipes on Windows. The native proxy carries WebSocket bytes.
      return yield* connectWindowsSocket(binaryPath, existingDaemon.value.socketPath, env);
    }

    // Reuse an already-running T3-managed shared WebSocket server (used when elevated / UAC disabled).
    const existingWs = yield* tryConnectSavedWindowsWsEndpoint(home);
    if (Option.isSome(existingWs)) return existingWs.value;

    const startedDaemon = yield* start.pipe(
      Effect.asSome,
      Effect.catchIf(isWindowsElevationDaemonError, () => Effect.succeedNone),
    );
    if (Option.isSome(startedDaemon)) {
      return yield* connectWindowsSocket(binaryPath, startedDaemon.value.socketPath, env);
    }
    return yield* openWindowsManagedWsServer({ binaryPath, home, env });
  }
  const { socketPath } = yield* start;
  const url = yield* path.toFileUrl(socketPath);
  return yield* connect(url.href.replace(/^file:/, "unix:"));
});

export const listSessions = Effect.fn("CodexSharedTransport.listSessions")(function* (
  runtime: NativeRuntime,
  input: { readonly cwd: string; readonly cursor?: string },
) {
  const listed = yield* Effect.gen(function* () {
    const client = yield* openNative(runtime);
    yield* client.request("initialize", buildCodexInitializeParams());
    yield* client.notify("initialized", undefined);
    return yield* client.request("thread/list", {
      cwd: input.cwd,
      archived: false,
      limit: 100,
      sortKey: "updated_at",
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    });
  }).pipe(
    Effect.scoped,
    Effect.timeout("20 seconds"),
    Effect.mapError(
      (cause) =>
        new AcpRegistryOperationError({
          reason: "session_list_failed",
          message: "Could not list sessions from the shared Codex app-server.",
          cause,
        }),
    ),
  );
  return {
    sessions: listed.data
      .filter((entry) => !entry.ephemeral && !entry.parentThreadId)
      .map((entry) => ({
        sessionId: entry.id,
        cwd: entry.cwd,
        additionalDirectories: [],
        title: entry.name ?? entry.preview.slice(0, 1_024),
        updatedAt: DateTime.formatIso(DateTime.makeUnsafe(entry.updatedAt * 1_000)),
        importedThreadId: null,
      })),
    nextCursor: listed.nextCursor ?? null,
    canLoad: true,
    canResume: true,
    canDelete: false,
  };
});
