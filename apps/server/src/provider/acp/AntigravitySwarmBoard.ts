// oxlint-disable effecttsgo/node-builtin-import -- spawns the local read-only Antigravity swarm_board sidecar and proxies loopback HTTP.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import {
  isProviderNativeSubagentThread,
  OrchestrationV2GetSwarmBoardError,
  type OrchestrationV2GetSwarmBoardInput,
  type OrchestrationV2GetSwarmBoardResult,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveNodeExecutable } from "@t3tools/shared/nodeRuntime";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as AssetSigner from "../../assets/AssetSigner.ts";
import { base64UrlDecodeUtf8, base64UrlEncode } from "../../auth/utils.ts";
import * as ServerConfig from "../../config.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { resolveAntigravityInstanceDirectories } from "../antigravityAuthSupport.ts";
import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";

export const SWARM_BOARD_ROUTE_PREFIX = "/api/swarm-board";

const SWARM_BOARD_TOKEN_TTL_MS = 2 * 60 * 60 * 1000;
const SIDECAR_START_TIMEOUT_MS = 15_000;
const SIDECAR_PROXY_TIMEOUT_MS = 15_000;
const SIDECAR_IDLE_TTL_MS = 10 * 60 * 1000;
const SIDECAR_REAP_INTERVAL = Duration.minutes(1);
const SIDECAR_READY_PREFIX = "T3_SWARM_BOARD_READY:";
const MAX_MEMBERS_JSON_BYTES = 1024 * 1024;
const NATIVE_SESSION_ID = /^[A-Za-z0-9-]{1,64}$/;

const ALLOWED_PROXY_SUBPATHS: ReadonlySet<string> = new Set([
  "/",
  "/styles.css",
  "/hive.css",
  "/app.js",
  "/hive.js",
  "/gif.js",
  "/narrator_bootstrap.js",
  "/api/swarm",
  "/api/swarm/messages",
  "/api/swarm/raw",
  "/api/frame",
]);

const SWARM_BOARD_ENTRY_SEGMENTS = [
  "antigravity-acp",
  "builtin",
  "plugins",
  "swarm",
  "sidecars",
  "swarm_board",
  "main.mjs",
] as const;

const SwarmBoardClaimsSchema = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("antigravity-swarm-board"),
  threadId: ThreadId,
  providerInstanceId: ProviderInstanceId,
  conversationId: Schema.String,
  expiresAt: Schema.Number,
});
type SwarmBoardClaims = typeof SwarmBoardClaimsSchema.Type;
const decodeSwarmBoardClaims = Schema.decodeUnknownOption(
  Schema.fromJsonString(SwarmBoardClaimsSchema),
);
const encodeSwarmBoardClaims = Schema.encodeSync(Schema.fromJsonString(SwarmBoardClaimsSchema));

const SwarmMembersSchema = Schema.Struct({
  members: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        conversation_id: Schema.optional(Schema.String),
      }),
    ),
  ),
});
const decodeSwarmMembers = Schema.decodeUnknownOption(Schema.fromJsonString(SwarmMembersSchema));

const NOT_AVAILABLE: OrchestrationV2GetSwarmBoardResult = {
  available: false,
  hasSwarm: false,
  relativeUrl: null,
  expiresAt: null,
  conversationId: null,
  conversationThreads: {},
};

/** Rewrites swarm_board index.html root-relative local assets to path-relative `./...` URLs. */
export function rewriteSwarmBoardHtml(html: string): string {
  return html.replace(
    /(href|src)=(["'])\/(preload\.js|styles\.css|hive\.css|gif\.js|hive\.js|app\.js)\2/g,
    "$1=$2./$3$2",
  );
}

/** Rewrites `/api/frame?` literals inside hive.js so progress reel images stay scoped under the token prefix. */
export function rewriteSwarmBoardHiveJs(js: string): string {
  return js.replace(/([`'"])\/api\/frame\?/g, "$1./api/frame?");
}

/** Generates the per-token `/preload.js` host bridge injected into Antigravity's swarm_board UI. */
export function buildSwarmBoardPreloadJs(conversationId: string): string {
  return `(function () {
  const base = new URL(".", window.location.href);
  const convId = ${JSON.stringify(conversationId)};
  const notifyHost = (payload) => {
    try {
      if (window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === "function") {
        window.ReactNativeWebView.postMessage(JSON.stringify(payload));
      } else if (window.parent && window.parent !== window) {
        window.parent.postMessage(payload, "*");
      }
    } catch {}
  };
  const applyTheme = (tokens, scheme) => {
    const root = document.documentElement;
    if (tokens && typeof tokens === "object") {
      for (const [key, value] of Object.entries(tokens)) {
        if (typeof key === "string" && key.startsWith("--") && typeof value === "string") {
          root.style.setProperty(key, value);
        }
      }
    }
    if (scheme === "dark" || scheme === "light") {
      root.dataset.theme = scheme;
      root.style.colorScheme = scheme;
    }
  };
  try {
    const params = new URLSearchParams(window.location.search);
    const initialScheme = params.get("t3Scheme");
    if (initialScheme === "dark" || initialScheme === "light") {
      applyTheme(null, initialScheme);
    }
  } catch {}
  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "t3:swarm-board:theme") {
      applyTheme(msg.tokens, msg.scheme);
    }
  });
  window.sidecar = {
    conversationId: convId,
    fetch(input, init) {
      if (typeof input === "string" && input.startsWith("/") && !input.startsWith("//")) {
        return window.fetch(new URL(input.slice(1), base).toString(), init);
      }
      return window.fetch(input, init);
    },
    ui: {
      toggleConversation(id) {
        if (typeof id === "string" && id.trim()) {
          notifyHost({ type: "t3:swarm-board:open-conversation", conversationId: id.trim() });
        }
      },
      toggleAuxPane(req) {
        if (req && typeof req === "object" && typeof req.uri === "string" && req.uri.trim()) {
          notifyHost({ type: "t3:swarm-board:open-file", uri: req.uri.trim() });
        }
      },
    },
  };
  notifyHost({ type: "t3:swarm-board:ready" });
})();
`;
}

export function parseSwarmBoardRoutePath(pathname: string): {
  readonly token: string;
  readonly subpath: string;
  readonly needsTrailingSlash: boolean;
} | null {
  const prefix = `${SWARM_BOARD_ROUTE_PREFIX}/`;
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length);
  if (rest.length === 0) return null;
  const slashIndex = rest.indexOf("/");
  if (slashIndex === -1) {
    return { token: rest, subpath: "/", needsTrailingSlash: true };
  }
  const token = rest.slice(0, slashIndex);
  if (token.length === 0) return null;
  const rawSubpath = rest.slice(slashIndex);
  const subpath = rawSubpath === "" ? "/" : rawSubpath;
  return { token, subpath, needsTrailingSlash: false };
}

/**
 * Virtual `sidecar_sdk` loader + loopback HTTP host executed inside a short-lived Node child
 * process to run Antigravity's unmodified `swarm_board/main.mjs` read-only.
 */
function buildSidecarBootstrapScript(): string {
  const sdkShim = `
import http from "node:http";

const SECRET = process.env.T3_SWARM_BOARD_SECRET || "";
const READY_PREFIX = ${JSON.stringify(SIDECAR_READY_PREFIX)};

export class Response {
  constructor(body, options = {}) {
    this.body = body;
    this.status = typeof options.status === "number" ? options.status : 200;
    this.contentType = typeof options.contentType === "string" ? options.contentType : undefined;
    this.headers = options.headers && typeof options.headers === "object" ? options.headers : {};
  }
}

export class SidecarApp {
  constructor() {
    this.config = { conversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || "" };
    this._routes = new Map();
  }
  page(route, handler) {
    this._routes.set("GET:" + route, { handler, defaultContentType: "text/html; charset=utf-8" });
  }
  api(route, handler, method = "GET") {
    this._routes.set(String(method).toUpperCase() + ":" + route, {
      handler,
      defaultContentType: "application/json; charset=utf-8",
    });
  }
  run() {
    const server = http.createServer(async (req, res) => {
      try {
        if (!SECRET || req.headers["x-t3-swarm-secret"] !== SECRET) {
          res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Forbidden");
          return;
        }
        const url = new URL(req.url || "/", "http://127.0.0.1");
        const method = (req.method || "GET").toUpperCase();
        const entry = this._routes.get(method + ":" + url.pathname);
        if (!entry) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not Found");
          return;
        }
        const params = Object.fromEntries(url.searchParams.entries());
        const out = await entry.handler(params);
        if (out instanceof Response) {
          const headers = { ...out.headers };
          if (out.contentType) headers["Content-Type"] = out.contentType;
          res.writeHead(out.status, headers);
          if (typeof out.body === "string" || Buffer.isBuffer(out.body) || out.body instanceof Uint8Array) {
            res.end(out.body);
          } else if (out.body == null) {
            res.end();
          } else {
            res.end(String(out.body));
          }
          return;
        }
        if (typeof out === "string" || Buffer.isBuffer(out) || out instanceof Uint8Array) {
          res.writeHead(200, { "Content-Type": entry.defaultContentType });
          res.end(out);
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(out ?? null));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(err instanceof Error ? err.message : "Internal Server Error");
      }
    });
    const shutdown = () => {
      try { server.close(); } catch {}
      process.exit(0);
    };
    process.stdin.on("end", shutdown);
    process.stdin.on("close", shutdown);
    process.stdin.resume();
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr !== "object") {
        process.exit(1);
        return;
      }
      process.stdout.write(READY_PREFIX + JSON.stringify({ port: addr.port }) + "\\n");
    });
  }
}
`;
  const sdkUrl = `data:text/javascript;base64,${Buffer.from(sdkShim, "utf8").toString("base64")}`;
  const loaderSource = `
const SDK_URL = ${JSON.stringify(sdkUrl)};
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "sidecar_sdk") {
    return { url: SDK_URL, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`;
  const loaderUrl = `data:text/javascript;base64,${Buffer.from(loaderSource, "utf8").toString("base64")}`;
  return `
import { register } from "node:module";
import { pathToFileURL } from "node:url";
register(${JSON.stringify(loaderUrl)});
const entry = process.env.T3_SWARM_BOARD_ENTRY;
if (!entry) {
  process.stderr.write("Missing T3_SWARM_BOARD_ENTRY\\n");
  process.exit(2);
}
await import(pathToFileURL(entry).href);
`;
}

const SIDECAR_BOOTSTRAP_SCRIPT = buildSidecarBootstrapScript();

interface RunningSidecar {
  readonly child: NodeChildProcess.ChildProcess;
  readonly port: number;
  readonly secret: string;
  lastUsedAt: number;
  closed: boolean;
}

interface ProxiedResponse {
  readonly status: number;
  readonly contentType: string | undefined;
  readonly cacheControl: string | undefined;
  readonly body: Uint8Array;
}

function killSidecar(sidecar: RunningSidecar): void {
  if (sidecar.closed) return;
  sidecar.closed = true;
  try {
    sidecar.child.stdin?.end();
  } catch {
    // ignore
  }
  try {
    sidecar.child.kill("SIGTERM");
  } catch {
    // ignore
  }
}

class SwarmBoardSidecarError extends Schema.TaggedError<SwarmBoardSidecarError>()(
  "SwarmBoardSidecarError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

function spawnSidecarProcess(input: {
  readonly nodeExecutable: string;
  readonly mainMjsPath: string;
  readonly appDataDir: string;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly startedAt: number;
  readonly onExit: (child: NodeChildProcess.ChildProcess) => void;
}): Effect.Effect<RunningSidecar, SwarmBoardSidecarError> {
  return Effect.callback<RunningSidecar, SwarmBoardSidecarError>((resume) => {
    const secret = NodeCrypto.randomBytes(24).toString("hex");
    const child = NodeChildProcess.spawn(
      input.nodeExecutable,
      ["--input-type=module", "-e", SIDECAR_BOOTSTRAP_SCRIPT],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...input.baseEnv,
          ELECTRON_RUN_AS_NODE: "1",
          T3_SWARM_BOARD_ENTRY: input.mainMjsPath,
          T3_SWARM_BOARD_SECRET: secret,
          ANTIGRAVITY_SIDECAR_APP_DATA_DIR: input.appDataDir,
          SWARM_OVERVIEW: "true",
          SWARM_GRAPH_TAB: "true",
          SWARM_RAW_TAB: "true",
        },
        windowsHide: true,
      },
    );

    let settled = false;
    let stderrTail = "";
    const rl = child.stdout ? NodeReadline.createInterface({ input: child.stdout }) : null;

    const finishError = (message: string, cause?: unknown) => {
      if (settled) return;
      settled = true;
      rl?.close();
      resume(
        Effect.fail(
          new SwarmBoardSidecarError(cause === undefined ? { message } : { message, cause }),
        ),
      );
    };

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-2048);
    });

    if (rl) {
      rl.on("line", (line) => {
        if (settled || !line.startsWith(SIDECAR_READY_PREFIX)) return;
        try {
          const parsed = JSON.parse(line.slice(SIDECAR_READY_PREFIX.length)) as {
            readonly port?: unknown;
          };
          if (
            typeof parsed.port !== "number" ||
            !Number.isInteger(parsed.port) ||
            parsed.port <= 0
          ) {
            return;
          }
          settled = true;
          rl.close();
          child.stdout?.resume();
          const running: RunningSidecar = {
            child,
            port: parsed.port,
            secret,
            lastUsedAt: input.startedAt,
            closed: false,
          };
          child.once("exit", () => {
            running.closed = true;
            input.onExit(child);
          });
          resume(Effect.succeed(running));
        } catch {
          // ignore non-ready lines
        }
      });
    }

    child.once("error", (error) => {
      input.onExit(child);
      finishError(error.message, error);
    });
    child.once("exit", (code, signal) => {
      input.onExit(child);
      finishError(
        `swarm_board sidecar exited before ready (code=${String(code)}, signal=${String(signal)}). ${stderrTail.trim()}`.trim(),
      );
    });

    return Effect.sync(() => {
      if (settled) return;
      settled = true;
      rl?.close();
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(SIDECAR_START_TIMEOUT_MS),
      orElse: () =>
        Effect.fail(
          new SwarmBoardSidecarError({
            message: "Timed out starting swarm_board sidecar.",
          }),
        ),
    }),
  );
}

function proxyLoopbackGet(input: {
  readonly port: number;
  readonly secret: string;
  readonly pathWithQuery: string;
}): Promise<ProxiedResponse> {
  return new Promise((resolve, reject) => {
    const req = NodeHttp.request(
      {
        host: "127.0.0.1",
        port: input.port,
        method: "GET",
        path: input.pathWithQuery,
        headers: {
          "x-t3-swarm-secret": input.secret,
        },
        timeout: SIDECAR_PROXY_TIMEOUT_MS,
      },
      (res) => {
        const chunks: Array<Buffer> = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const contentTypeHeader = res.headers["content-type"];
          const cacheControlHeader = res.headers["cache-control"];
          resolve({
            status: res.statusCode ?? 502,
            contentType: Array.isArray(contentTypeHeader)
              ? contentTypeHeader[0]
              : contentTypeHeader,
            cacheControl: Array.isArray(cacheControlHeader)
              ? cacheControlHeader[0]
              : cacheControlHeader,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.once("timeout", () => {
      req.destroy(new Error("Timed out reading from swarm_board sidecar."));
    });
    req.once("error", reject);
    req.end();
  });
}

async function readSwarmMembersMap(
  profileRoot: string,
  rootSessionId: string,
): Promise<ReadonlyMap<string, string>> {
  const file = await antigravityManagedPath(
    profileRoot,
    ["antigravity-acp", "brain", rootSessionId, ".system_generated", "swarm", "members.json"],
    "file",
  );
  if (file === undefined || file.info.size > MAX_MEMBERS_JSON_BYTES) return new Map();
  const raw = await NodeFSP.readFile(file.path, "utf8").catch(() => undefined);
  if (raw === undefined) return new Map();
  const decoded = Option.getOrUndefined(decodeSwarmMembers(raw));
  const members = decoded?.members;
  if (members === undefined) return new Map();
  const map = new Map<string, string>();
  for (const [name, member] of Object.entries(members)) {
    const convId = member.conversation_id?.trim();
    if (convId && NATIVE_SESSION_ID.test(convId)) {
      map.set(name.toLowerCase(), convId);
    }
  }
  return map;
}

async function hasSwarmOnDisk(profileRoot: string, rootSessionId: string): Promise<boolean> {
  const members = await antigravityManagedPath(
    profileRoot,
    ["antigravity-acp", "brain", rootSessionId, ".system_generated", "swarm", "members.json"],
    "file",
  );
  if (members !== undefined) return true;
  const remoteAnchor = await antigravityManagedPath(
    profileRoot,
    ["antigravity-acp", "brain", rootSessionId, ".system_generated", "swarm", "swarm.json"],
    "file",
  );
  return remoteAnchor !== undefined;
}

function subagentMemberName(title: string | null): string | undefined {
  if (!title) return undefined;
  const match = /^@([a-z0-9][a-z0-9_-]{0,63})\b/i.exec(title.trim());
  return match?.[1]?.toLowerCase();
}

export class AntigravitySwarmBoard extends Context.Service<
  AntigravitySwarmBoard,
  {
    readonly getSwarmBoard: (
      input: OrchestrationV2GetSwarmBoardInput,
    ) => Effect.Effect<OrchestrationV2GetSwarmBoardResult, OrchestrationV2GetSwarmBoardError>;
    readonly handleHttpRequest: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<HttpServerResponse.HttpServerResponse>;
  }
>()("t3/provider/acp/AntigravitySwarmBoard") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const assetSigner = yield* AssetSigner.AssetSigner;
  const digest = yield* Digest.Digest;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const executablePath = yield* HostProcess.ExecutablePath;
  const isExecutable = yield* HostProcess.IsExecutable;
  const platform = yield* HostProcess.Platform;

  const sidecars = new Map<string, RunningSidecar>();
  const startupLock = yield* KeyedLock.make<string>();

  const reapIdleSidecars = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const [profileRoot, running] of sidecars) {
      if (running.closed || now - running.lastUsedAt > SIDECAR_IDLE_TTL_MS) {
        sidecars.delete(profileRoot);
        killSidecar(running);
      }
    }
  });

  yield* reapIdleSidecars.pipe(
    Effect.repeat(Schedule.spaced(SIDECAR_REAP_INTERVAL)),
    Effect.forkScoped,
  );

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const running of sidecars.values()) {
        killSidecar(running);
      }
      sidecars.clear();
    }),
  );

  const ensureSidecar = (profileRoot: string, mainMjsPath: string) =>
    startupLock.withLock(
      profileRoot,
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const existing = sidecars.get(profileRoot);
        if (existing !== undefined && !existing.closed) {
          existing.lastUsedAt = now;
          return existing;
        }
        const nodeExecutable = yield* resolveNodeExecutable("Antigravity", env).pipe(
          Effect.provideService(HostProcess.ExecutablePath, executablePath),
          Effect.provideService(HostProcess.IsExecutable, isExecutable),
          Effect.provideService(HostProcess.Platform, platform),
          Effect.provideService(HostProcess.Environment, env),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.mapError(
            (cause) =>
              new SwarmBoardSidecarError({
                message: "Could not resolve Node executable for Antigravity swarm_board sidecar.",
                cause,
              }),
          ),
        );
        const appDataDir = NodePath.join(profileRoot, "antigravity-acp");
        const running = yield* spawnSidecarProcess({
          nodeExecutable,
          mainMjsPath,
          appDataDir,
          baseEnv: env,
          startedAt: now,
          onExit: (exitedChild) => {
            if (sidecars.get(profileRoot)?.child === exitedChild) {
              sidecars.delete(profileRoot);
            }
          },
        });
        sidecars.set(profileRoot, running);
        return running;
      }),
    );

  const resolveAntigravitySessionForThread = Effect.fn(
    "AntigravitySwarmBoard.resolveAntigravitySessionForThread",
  )(function* (threadId: ThreadId) {
    const records = yield* threads.getThreadRecords(threadId, [
      "runs",
      "providerThreads",
      "subagents",
    ]);
    const { thread } = records;

    // If opened on a provider-native Antigravity subagent thread, resolve via its coordinator parent.
    let targetThreadId = threadId;
    let targetRecords = records;
    let preferredSubagentId: string | undefined;
    if (
      isProviderNativeSubagentThread(thread) &&
      thread.lineage.parentThreadId !== null &&
      thread.forkedFrom?.type === "node"
    ) {
      targetThreadId = thread.lineage.parentThreadId;
      preferredSubagentId = thread.forkedFrom.nodeId;
      targetRecords = yield* threads.getThreadRecords(targetThreadId, [
        "runs",
        "providerThreads",
        "subagents",
      ]);
    }

    const activeProviderThread = targetRecords.providerThreads.find(
      (candidate) =>
        candidate.id === targetRecords.thread.activeProviderThreadId &&
        candidate.driver === "antigravity",
    );
    const providerThread =
      activeProviderThread ??
      targetRecords.providerThreads.findLast((candidate) => candidate.driver === "antigravity");
    if (providerThread === undefined) return null;

    const matchingRuns = targetRecords.runs.filter(
      (run) => run.providerThreadId === providerThread.id,
    );
    const latestRun = matchingRuns.at(-1);
    let rootSessionId = providerThread.nativeThreadRef?.nativeId;
    if (latestRun?.activeAttemptId != null) {
      const { attempts } = yield* threads.getThreadRecords(targetThreadId, ["attempts"], {
        attemptIds: [latestRun.activeAttemptId],
      });
      rootSessionId = attempts[0]?.nativeThreadId ?? rootSessionId;
    }
    if (!rootSessionId || !NATIVE_SESSION_ID.test(rootSessionId)) return null;

    const directories = yield* resolveAntigravityInstanceDirectories(
      stateDir,
      providerThread.providerInstanceId,
    ).pipe(Effect.provideService(Digest.Digest, digest), Effect.provideService(Path.Path, path));
    const profileRoot = yield* Effect.promise(() => antigravityProfileRoot(directories.profile));
    if (profileRoot === undefined) return null;

    const entry = yield* Effect.promise(() =>
      antigravityManagedPath(profileRoot, SWARM_BOARD_ENTRY_SEGMENTS, "file"),
    );
    if (entry === undefined) return null;

    const hasSwarm = yield* Effect.promise(() => hasSwarmOnDisk(profileRoot, rootSessionId));
    const membersByName = hasSwarm
      ? yield* Effect.promise(() => readSwarmMembersMap(profileRoot, rootSessionId))
      : new Map<string, string>();

    const conversationThreads: Record<string, ThreadId> = {
      [rootSessionId]: targetThreadId,
    };
    let focusedConversationId = rootSessionId;
    for (const subagent of targetRecords.subagents) {
      if (subagent.driver !== "antigravity" || subagent.childThreadId === null) continue;
      let convId: string | undefined;
      const nativeId = subagent.nativeTaskRef?.nativeId;
      if (nativeId?.startsWith("swarm:")) {
        const candidate = nativeId.slice(6);
        if (NATIVE_SESSION_ID.test(candidate)) convId = candidate;
      }
      if (convId === undefined) {
        const memberName = subagentMemberName(subagent.title);
        if (memberName !== undefined) {
          convId = membersByName.get(memberName);
        }
      }
      if (convId !== undefined) {
        conversationThreads[convId] = subagent.childThreadId;
        if (preferredSubagentId !== undefined && subagent.id === preferredSubagentId) {
          focusedConversationId = convId;
        }
      }
    }

    return {
      threadId: targetThreadId,
      providerInstanceId: providerThread.providerInstanceId,
      conversationId: focusedConversationId,
      hasSwarm,
      conversationThreads,
    };
  });

  const signToken = Effect.fn("AntigravitySwarmBoard.signToken")(function* (
    claims: SwarmBoardClaims,
  ) {
    const payload = base64UrlEncode(encodeSwarmBoardClaims(claims));
    const signature = yield* assetSigner.sign(payload);
    return `${payload}.${signature}`;
  });

  const verifyToken = Effect.fn("AntigravitySwarmBoard.verifyToken")(function* (token: string) {
    const dot = token.indexOf(".");
    if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;
    const payload = token.slice(0, dot);
    const signature = token.slice(dot + 1);
    if (signature.length === 0) return null;
    const valid = yield* assetSigner
      .verify(payload, signature)
      .pipe(Effect.orElseSucceed(() => false));
    if (!valid) return null;
    const decodedPayload = base64UrlDecodeUtf8(payload);
    if (decodedPayload === undefined) return null;
    const claims = Option.getOrUndefined(decodeSwarmBoardClaims(decodedPayload));
    if (claims === undefined) return null;
    const now = yield* Clock.currentTimeMillis;
    if (claims.expiresAt <= now || !NATIVE_SESSION_ID.test(claims.conversationId)) return null;
    return claims;
  });

  const getSwarmBoard = Effect.fn("AntigravitySwarmBoard.getSwarmBoard")(
    function* (input: OrchestrationV2GetSwarmBoardInput) {
      const resolved = yield* resolveAntigravitySessionForThread(input.threadId);
      if (resolved === null) return NOT_AVAILABLE;
      const now = yield* Clock.currentTimeMillis;
      const expiresAt = now + SWARM_BOARD_TOKEN_TTL_MS;
      const token = yield* signToken({
        version: 1,
        kind: "antigravity-swarm-board",
        threadId: resolved.threadId,
        providerInstanceId: resolved.providerInstanceId,
        conversationId: resolved.conversationId,
        expiresAt,
      });
      return {
        available: true,
        hasSwarm: resolved.hasSwarm,
        relativeUrl: `${SWARM_BOARD_ROUTE_PREFIX}/${token}/`,
        expiresAt,
        conversationId: resolved.conversationId,
        conversationThreads: resolved.conversationThreads,
      } satisfies OrchestrationV2GetSwarmBoardResult;
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) => new OrchestrationV2GetSwarmBoardError({ threadId: input.threadId, cause }),
        ),
      ),
  );

  const handleHttpRequest = Effect.fn("AntigravitySwarmBoard.handleHttpRequest")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const urlOption = HttpServerRequest.toURL(request);
    if (Option.isNone(urlOption)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }
    const url = urlOption.value;
    const parsed = parseSwarmBoardRoutePath(url.pathname);
    if (parsed === null) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }
    const claims = yield* verifyToken(parsed.token);
    if (claims === null) {
      return HttpServerResponse.text("Unauthorized", { status: 401 });
    }
    if (parsed.needsTrailingSlash) {
      const redirectTarget = `${SWARM_BOARD_ROUTE_PREFIX}/${parsed.token}/${url.search}`;
      return HttpServerResponse.empty({
        status: 302,
        headers: {
          location: redirectTarget,
          "cache-control": "private, no-store",
        },
      });
    }
    if (parsed.subpath === "/preload.js") {
      return HttpServerResponse.text(buildSwarmBoardPreloadJs(claims.conversationId), {
        contentType: "application/javascript; charset=utf-8",
        headers: {
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
        },
      });
    }
    if (!ALLOWED_PROXY_SUBPATHS.has(parsed.subpath)) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    const directories = yield* resolveAntigravityInstanceDirectories(
      stateDir,
      claims.providerInstanceId,
    ).pipe(Effect.provideService(Digest.Digest, digest), Effect.provideService(Path.Path, path));
    const profileRoot = yield* Effect.promise(() => antigravityProfileRoot(directories.profile));
    if (profileRoot === undefined) {
      return HttpServerResponse.text("Antigravity profile unavailable.", { status: 404 });
    }
    const entry = yield* Effect.promise(() =>
      antigravityManagedPath(profileRoot, SWARM_BOARD_ENTRY_SEGMENTS, "file"),
    );
    if (entry === undefined) {
      return HttpServerResponse.text("Swarm board plugin not installed.", { status: 404 });
    }

    const running = yield* ensureSidecar(profileRoot, entry.path).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to start Antigravity swarm_board sidecar.", { cause }).pipe(
          Effect.as(null),
        ),
      ),
    );
    if (running === null) {
      return HttpServerResponse.text("Swarm board unavailable.", { status: 503 });
    }
    running.lastUsedAt = yield* Clock.currentTimeMillis;

    const forwardParams = new URLSearchParams(url.searchParams);
    // Always pin conversationId to the token's verified conversation so clients cannot pivot.
    forwardParams.set("conversationId", claims.conversationId);
    const qs = forwardParams.toString();
    const pathWithQuery = qs.length > 0 ? `${parsed.subpath}?${qs}` : parsed.subpath;

    const proxied = yield* Effect.tryPromise({
      try: () =>
        proxyLoopbackGet({
          port: running.port,
          secret: running.secret,
          pathWithQuery,
        }),
      catch: (cause) =>
        new SwarmBoardSidecarError({
          message: "Failed to proxy request to swarm_board sidecar.",
          cause,
        }),
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to proxy Antigravity swarm_board request.", {
          subpath: parsed.subpath,
          cause,
        }).pipe(Effect.as(null)),
      ),
    );
    if (proxied === null) {
      return HttpServerResponse.text("Swarm board upstream error.", { status: 502 });
    }

    let body = proxied.body;
    if (proxied.status === 200 && parsed.subpath === "/") {
      const html = new TextDecoder("utf-8").decode(proxied.body);
      body = new TextEncoder().encode(rewriteSwarmBoardHtml(html));
    } else if (proxied.status === 200 && parsed.subpath === "/hive.js") {
      const js = new TextDecoder("utf-8").decode(proxied.body);
      body = new TextEncoder().encode(rewriteSwarmBoardHiveJs(js));
    }

    const headers: Record<string, string> = {
      "cache-control":
        proxied.cacheControl ??
        (parsed.subpath.startsWith("/api/") ? "private, no-store" : "private, max-age=300"),
      "x-content-type-options": "nosniff",
    };
    return HttpServerResponse.uint8Array(body, {
      status: proxied.status,
      ...(proxied.contentType ? { contentType: proxied.contentType } : {}),
      headers,
    });
  });

  return AntigravitySwarmBoard.of({ getSwarmBoard, handleHttpRequest });
});

export const layer = Layer.effect(AntigravitySwarmBoard, make);

export const routeLayer = HttpRouter.add(
  "GET",
  `${SWARM_BOARD_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const swarmBoard = yield* AntigravitySwarmBoard;
    return yield* swarmBoard.handleHttpRequest(request);
  }),
);
