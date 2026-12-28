import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EventId,
  NodeId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpRouter from "effect/http/HttpRouter";

import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  makeProviderThread,
  makeRun,
  makeThread,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { resolveAntigravityInstanceDirectories } from "../antigravityAuthSupport.ts";
import * as AntigravitySwarmBoard from "./AntigravitySwarmBoard.ts";

const instanceId = ProviderInstanceId.make("antigravity");
const driver = ProviderDriverKind.make("antigravity");
const modelSelection = { instanceId, model: "gemini-4-neon" };
const parentThreadId = ThreadId.make("thread-swarm-parent");
const workerThreadId = ThreadId.make("thread-swarm-worker");
const nonAntigravityThreadId = ThreadId.make("thread-codex");
const workerSubagentId = NodeId.make("subagent-worker-1");
const runRootId = RunId.make("run-swarm-root");
const attemptRootId = RunAttemptId.make("attempt-swarm-root");
const providerRootId = ProviderThreadId.make("provider-swarm-root");

const ROOT_CONV_ID = "11111111-1111-4111-8111-111111111111";
const WORKER_CONV_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_CONV_ID = "33333333-3333-4333-8333-333333333333";

const MOCK_MAIN_MJS = `
import { SidecarApp, Response } from "sidecar_sdk";
const app = new SidecarApp();
app.page("/", () => [
  "<!doctype html><html><head>",
  '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400&display=swap">',
  '<link rel="stylesheet" href="/styles.css">',
  '<link rel="stylesheet" href="/hive.css">',
  '<script src="/preload.js"></script>',
  "</head><body>",
  '<script src="/hive.js"></script>',
  '<script src="/app.js"></script>',
  "</body></html>",
].join(""));
app.api("/hive.js", () => new Response('const frame = \`/api/frame?path=foo.png\`;', { contentType: "application/javascript" }), "GET");
app.api("/api/swarm", (params) => ({
  conversationId: params.conversationId || app.config.conversationId,
  appDataDir: process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR || "",
  overviewFlag: process.env.SWARM_OVERVIEW || "",
  graphFlag: process.env.SWARM_GRAPH_TAB || "",
  rawFlag: process.env.SWARM_RAW_TAB || "",
}), "GET");
app.run();
`;

function seedSwarmEvents(now: DateTime.Utc): Array<OrchestrationV2DomainEvent> {
  const parentNodeId = NodeId.make("node:swarm-parent");
  return [
    threadCreatedEvent(
      "swarm:parent",
      makeThread(parentThreadId, now, {
        providerInstanceId: instanceId,
        modelSelection,
        activeProviderThreadId: providerRootId,
      }),
      now,
    ),
    threadCreatedEvent(
      "swarm:worker",
      makeThread(workerThreadId, now, {
        providerInstanceId: instanceId,
        modelSelection,
        createdBy: "agent",
        creationSource: "provider",
        lineage: {
          parentThreadId,
          relationshipToParent: "subagent",
          rootThreadId: parentThreadId,
        },
        forkedFrom: { type: "node", nodeId: workerSubagentId },
      }),
      now,
    ),
    threadCreatedEvent(
      "swarm:codex",
      makeThread(nonAntigravityThreadId, now, {
        providerInstanceId: ProviderInstanceId.make("codex"),
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        activeProviderThreadId: null,
      }),
      now,
    ),
    providerThreadUpdatedEvent(
      "swarm:provider-root",
      makeProviderThread(parentThreadId, providerRootId, now, {
        driver,
        providerInstanceId: instanceId,
        nativeThreadRef: { driver, nativeId: ROOT_CONV_ID, strength: "strong" },
      }),
      now,
    ),
    runEvent(
      "swarm:run-root",
      "run.created",
      makeRun(parentThreadId, runRootId, now, {
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId: providerRootId,
        activeAttemptId: attemptRootId,
      }),
      now,
    ),
    {
      id: EventId.make("swarm:attempt-root"),
      type: "run-attempt.created",
      threadId: parentThreadId,
      runId: runRootId,
      occurredAt: now,
      payload: {
        id: attemptRootId,
        runId: runRootId,
        attemptOrdinal: 1,
        rootNodeId: parentNodeId,
        providerInstanceId: instanceId,
        providerThreadId: providerRootId,
        providerTurnId: null,
        nativeThreadId: ROOT_CONV_ID,
        reason: "initial",
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
    },
    {
      id: EventId.make("swarm:subagent-worker"),
      type: "subagent.updated",
      threadId: parentThreadId,
      nodeId: workerSubagentId,
      occurredAt: now,
      payload: {
        id: workerSubagentId,
        threadId: parentThreadId,
        runId: runRootId,
        parentNodeId,
        origin: "provider_native",
        createdBy: "agent",
        driver,
        providerInstanceId: instanceId,
        providerThreadId: null,
        childThreadId: workerThreadId,
        nativeTaskRef: {
          driver,
          nativeId: `swarm:${WORKER_CONV_ID}`,
          strength: "strong",
        },
        title: "Swarm worker: reviewer",
        prompt: "Review the diff",
        model: null,
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    },
  ];
}

describe("AntigravitySwarmBoard helpers", () => {
  it("rewrites local static assets in index.html while preserving external Google Fonts links", () => {
    const html = [
      '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Google+Sans&display=swap">',
      '<link rel="stylesheet" href="/styles.css">',
      '<link rel="stylesheet" href="/hive.css">',
      '<script src="/preload.js"></script>',
      '<script src="/gif.js"></script>',
      '<script src="/hive.js"></script>',
      '<script src="/app.js"></script>',
    ].join("\n");
    const rewritten = AntigravitySwarmBoard.rewriteSwarmBoardHtml(html);
    expect(rewritten).toContain(
      'href="https://fonts.googleapis.com/css2?family=Google+Sans&display=swap"',
    );
    expect(rewritten).toContain('href="./styles.css"');
    expect(rewritten).toContain('href="./hive.css"');
    expect(rewritten).toContain('src="./preload.js"');
    expect(rewritten).toContain('src="./gif.js"');
    expect(rewritten).toContain('src="./hive.js"');
    expect(rewritten).toContain('src="./app.js"');
  });

  it("rewrites /api/frame? references in hive.js", () => {
    const js = 'const a = `/api/frame?path=${x}`; const b = "/api/frame?p=1";';
    expect(AntigravitySwarmBoard.rewriteSwarmBoardHiveJs(js)).toBe(
      'const a = `./api/frame?path=${x}`; const b = "./api/frame?p=1";',
    );
  });

  it("generates preload.js with pinned conversationId and host bridges", () => {
    const preload = AntigravitySwarmBoard.buildSwarmBoardPreloadJs(ROOT_CONV_ID);
    expect(preload).toContain(JSON.stringify(ROOT_CONV_ID));
    expect(preload).toContain("t3:swarm-board:open-conversation");
    expect(preload).toContain("t3:swarm-board:open-file");
    expect(preload).toContain("t3:swarm-board:theme");
    expect(preload).toContain("ReactNativeWebView");
  });

  it("parses signed swarm-board route paths and detects missing trailing slash", () => {
    expect(AntigravitySwarmBoard.parseSwarmBoardRoutePath("/api/swarm-board/tok123")).toEqual({
      token: "tok123",
      subpath: "/",
      needsTrailingSlash: true,
    });
    expect(AntigravitySwarmBoard.parseSwarmBoardRoutePath("/api/swarm-board/tok123/")).toEqual({
      token: "tok123",
      subpath: "/",
      needsTrailingSlash: false,
    });
    expect(
      AntigravitySwarmBoard.parseSwarmBoardRoutePath("/api/swarm-board/tok123/api/swarm"),
    ).toEqual({
      token: "tok123",
      subpath: "/api/swarm",
      needsTrailingSlash: false,
    });
    expect(AntigravitySwarmBoard.parseSwarmBoardRoutePath("/api/other/tok123")).toBeNull();
  });
});

it.layer(
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-swarm-board-" }).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
  { excludeTestServices: true },
)("AntigravitySwarmBoard service & HTTP proxy", (it) => {
  it.effect(
    "resolves coordinator and worker sessions, enforces token scoping, and proxies sidecar routes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const config = yield* ServerConfig.ServerConfig;
          const now = yield* DateTime.now;
          const { profile } = yield* resolveAntigravityInstanceDirectories(
            config.stateDir,
            instanceId,
          );

          const sidecarDir = path.join(
            profile,
            "antigravity-acp",
            "builtin",
            "plugins",
            "swarm",
            "sidecars",
            "swarm_board",
          );
          yield* fs.makeDirectory(sidecarDir, { recursive: true });
          yield* fs.writeFileString(path.join(sidecarDir, "main.mjs"), MOCK_MAIN_MJS);

          const swarmDir = path.join(
            profile,
            "antigravity-acp",
            "brain",
            ROOT_CONV_ID,
            ".system_generated",
            "swarm",
          );
          yield* fs.makeDirectory(swarmDir, { recursive: true });
          yield* fs.writeFileString(
            path.join(swarmDir, "members.json"),
            JSON.stringify({
              members: {
                coordinator: { conversation_id: ROOT_CONV_ID, role: "coordinator" },
                reviewer: { conversation_id: WORKER_CONV_ID, role: "worker" },
              },
            }),
          );

          const runtime = ProviderReplayHarness.layerWithRegistry(
            { name: "antigravity-swarm-board" },
            ProviderAdapterRegistry.layerFromAdapters([]),
            { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
          );
          const secretsLayer = ServerSecretStore.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                NodeServices.layer,
                NodeCrypto.layer,
                Layer.succeed(ServerConfig.ServerConfig, config),
              ),
            ),
          );
          const assetSignerLayer = AssetSigner.layer.pipe(
            Layer.provide(Layer.mergeAll(secretsLayer, NodeCrypto.layer)),
          );
          const swarmBoardLayer = AntigravitySwarmBoard.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                runtime,
                assetSignerLayer,
                NodeServices.layer,
                NodeCrypto.layer,
                Layer.succeed(ServerConfig.ServerConfig, config),
              ),
            ),
          );
          const sharedLayer = Layer.mergeAll(runtime, swarmBoardLayer);
          const shared = yield* Layer.build(sharedLayer);

          yield* Effect.gen(function* () {
            const sink = yield* EventSink.EventSinkV2;
            yield* sink.write({ events: seedSwarmEvents(now) });
          }).pipe(Effect.provide(shared));

          const service = yield* Effect.service(AntigravitySwarmBoard.AntigravitySwarmBoard).pipe(
            Effect.provide(shared),
          );

          const codexResult = yield* service.getSwarmBoard({ threadId: nonAntigravityThreadId });
          expect(codexResult).toEqual({
            available: false,
            hasSwarm: false,
            relativeUrl: null,
            expiresAt: null,
            conversationId: null,
            conversationThreads: {},
          });

          const parentResult = yield* service.getSwarmBoard({ threadId: parentThreadId });
          expect(parentResult.available).toBe(true);
          expect(parentResult.hasSwarm).toBe(true);
          expect(parentResult.conversationId).toBe(ROOT_CONV_ID);
          expect(parentResult.conversationThreads).toEqual({
            [ROOT_CONV_ID]: parentThreadId,
            [WORKER_CONV_ID]: workerThreadId,
          });
          expect(parentResult.relativeUrl).toMatch(/^\/api\/swarm-board\/[^/]+\/$/);

          const workerResult = yield* service.getSwarmBoard({ threadId: workerThreadId });
          expect(workerResult.available).toBe(true);
          expect(workerResult.hasSwarm).toBe(true);
          expect(workerResult.conversationId).toBe(WORKER_CONV_ID);
          expect(workerResult.conversationThreads).toEqual({
            [ROOT_CONV_ID]: parentThreadId,
            [WORKER_CONV_ID]: workerThreadId,
          });

          const { handler, dispose } = HttpRouter.toWebHandler(
            AntigravitySwarmBoard.routeLayer.pipe(Layer.provideMerge(Layer.succeedContext(shared))),
            { disableLogger: true },
          );
          yield* Effect.addFinalizer(() => Effect.promise(dispose));

          const baseUrl = `http://localhost${parentResult.relativeUrl!}`;
          const withoutSlash = baseUrl.slice(0, -1);

          // Missing trailing slash redirects and preserves query string.
          const redirectRes = yield* Effect.promise(() =>
            handler(new Request(`${withoutSlash}?t3Scheme=dark`)),
          );
          expect(redirectRes.status).toBe(302);
          expect(redirectRes.headers.get("location")).toBe(
            `${parentResult.relativeUrl!}?t3Scheme=dark`,
          );

          // Tampered token is rejected.
          const badRes = yield* Effect.promise(() =>
            handler(new Request("http://localhost/api/swarm-board/invalid.token/")),
          );
          expect(badRes.status).toBe(401);

          // Disallowed subpath is rejected.
          const disallowedRes = yield* Effect.promise(() =>
            handler(new Request(`${baseUrl}secret.txt`)),
          );
          expect(disallowedRes.status).toBe(404);

          // Synthesized preload.js carries the pinned conversationId.
          const preloadRes = yield* Effect.promise(() =>
            handler(new Request(`${baseUrl}preload.js`)),
          );
          expect(preloadRes.status).toBe(200);
          expect(preloadRes.headers.get("content-type")).toContain("javascript");
          expect(yield* Effect.promise(() => preloadRes.text())).toContain(ROOT_CONV_ID);

          // Root HTML rewrites local assets and keeps Google Fonts intact.
          const htmlRes = yield* Effect.promise(() => handler(new Request(baseUrl)));
          expect(htmlRes.status).toBe(200);
          const htmlBody = yield* Effect.promise(() => htmlRes.text());
          expect(htmlBody).toContain('src="./preload.js"');
          expect(htmlBody).toContain('href="./styles.css"');
          expect(htmlBody).toContain("https://fonts.googleapis.com/css2");

          // hive.js rewrites /api/frame? to ./api/frame?.
          const hiveRes = yield* Effect.promise(() => handler(new Request(`${baseUrl}hive.js`)));
          expect(hiveRes.status).toBe(200);
          expect(yield* Effect.promise(() => hiveRes.text())).toContain("./api/frame?");

          // /api/swarm ignores forged conversationId query params and passes feature flags.
          const apiRes = yield* Effect.promise(() =>
            handler(new Request(`${baseUrl}api/swarm?conversationId=${OTHER_CONV_ID}`)),
          );
          expect(apiRes.status).toBe(200);
          const apiJson = (yield* Effect.promise(() => apiRes.json())) as Record<string, unknown>;
          expect(apiJson).toEqual({
            conversationId: ROOT_CONV_ID,
            appDataDir: path.join(profile, "antigravity-acp"),
            overviewFlag: "true",
            graphFlag: "true",
            rawFlag: "true",
          });
        }),
      ),
  );
});
