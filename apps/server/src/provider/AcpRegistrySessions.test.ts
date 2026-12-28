import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import {
  defaultProviderContinuationIdentity,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { fromRunner } from "@t3tools/provider-core/server/textGenerationOperations";
import { assert, it } from "@effect/vitest";
import { AcpRegistryOperationError } from "@t3tools/contracts/acpRegistry";
import {
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import {
  makeProviderThread,
  makeRun,
  makeThread,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as AcpRegistrySessions from "./AcpRegistrySessions.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";

const acpDriver = ProviderDriverKind.make("acpRegistry");
const acpInstanceId = ProviderInstanceId.make("acp-test");
const acpProjectId = ProjectId.make("project:acp");

const makeTestAcpProvider = (): ServerProvider => ({
  instanceId: acpInstanceId,
  driver: acpDriver,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-23T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  nativeSessions: { canList: true, canLoad: true, canResume: true, canDelete: true },
});

const makeAcpInstance = (
  acpSessionManagement: NonNullable<ProviderInstance["acpSessionManagement"]>,
): ProviderInstance => {
  const provider = makeTestAcpProvider();
  return {
    instanceId: acpInstanceId,
    driverKind: acpDriver,
    continuationIdentity: defaultProviderContinuationIdentity({
      driverKind: acpDriver,
      instanceId: acpInstanceId,
    }),
    displayName: "ACP Test",
    enabled: true,
    snapshot: {
      resolveMaintenance: () =>
        Effect.succeed(
          makeManualOnlyProviderMaintenanceCapabilities({
            provider: acpDriver,
            packageName: null,
          }),
        ),
      getSnapshot: Effect.succeed(provider),
      refresh: Effect.succeed(provider),
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
    },
    orchestrationAdapter: {
      instanceId: acpInstanceId,
      driver: acpDriver,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: () => Effect.die("session opening is not exercised by AcpRegistrySessions"),
    },
    textGeneration: fromRunner("acp-test", () =>
      Effect.die("text generation is not exercised by AcpRegistrySessions"),
    ),
    acpSessionManagement,
  };
};

const seedAcpThread = Effect.fn("test.seedAcpThread")(function* (
  sessionId: string,
  options: {
    readonly imported: boolean;
    readonly ran: boolean;
    readonly nativeId?: string;
    readonly archived?: boolean;
    readonly subagentParent?: ThreadId;
    readonly updatedAt?: string;
  },
) {
  const sink = yield* EventSink.EventSinkV2;
  const now = DateTime.makeUnsafe(options.updatedAt ?? "2026-10-23T00:00:00.000Z");
  const threadId =
    options.nativeId === undefined
      ? AcpRegistrySessions.importedThreadId({
          driver: acpDriver,
          instanceId: acpInstanceId,
          sessionId,
        })
      : ThreadId.make(sessionId);
  const events: Array<OrchestrationV2DomainEvent> = [
    threadCreatedEvent(
      `${sessionId}:created`,
      makeThread(threadId, now, {
        projectId: acpProjectId,
        title: sessionId,
        providerInstanceId: acpInstanceId,
        modelSelection: { instanceId: acpInstanceId, model: "default" },
        runtimeMode: "approval-required",
        archivedAt: options.archived ? now : null,
        ...(options.subagentParent === undefined
          ? {}
          : {
              lineage: {
                parentThreadId: options.subagentParent,
                relationshipToParent: "subagent" as const,
                rootThreadId: options.subagentParent,
              },
            }),
        ...(options.imported ? { historyOrigin: "v1_import" } : {}),
      }),
    ),
  ];
  if (options.nativeId !== undefined) {
    events.push(
      providerThreadUpdatedEvent(
        `${sessionId}:provider-thread`,
        makeProviderThread(threadId, ProviderThreadId.make(`${sessionId}:pt`), now, {
          driver: acpDriver,
          providerInstanceId: acpInstanceId,
          nativeThreadRef: { driver: acpDriver, nativeId: options.nativeId, strength: "strong" },
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          pendingBackgroundTasks: [],
        }),
      ),
    );
  }
  if (options.ran) {
    events.push(
      runEvent(
        `${sessionId}:run`,
        "run.updated",
        makeRun(threadId, RunId.make(`${sessionId}:run`), now, {
          providerInstanceId: acpInstanceId,
          modelSelection: { instanceId: acpInstanceId, model: "default" },
          userMessageId: MessageId.make(`${sessionId}:prompt`),
        }),
      ),
    );
  }
  yield* sink.write({ events });
  return threadId;
});

it.effect(
  "lists threads missing native history, repairs on import, and blocks deleting owned sessions",
  () =>
    Effect.gen(function* () {
      const otherProjectId = ProjectId.make("project:acp-other");
      let ownerRoot = "/workspace/acp";
      const repaired: Array<{ threadId: ThreadId; workspaceRoot: string }> = [];
      const deleted: Array<string> = [];
      const session = (sessionId: string) => ({
        sessionId,
        cwd: "/workspace/acp",
        additionalDirectories: [],
        title: null,
        updatedAt: null,
        importedThreadId: null,
      });
      const unsupported = () =>
        Effect.fail(
          new AcpRegistryOperationError({
            reason: "providers_unsupported",
            message: "unsupported",
          }),
        );
      const instance = makeAcpInstance({
        listSessions: ({ cwd }) =>
          Effect.succeed({
            sessions:
              cwd === "/workspace/acp"
                ? [
                    session("new"),
                    {
                      ...session("new"),
                      title: "newer title",
                      updatedAt: "2026-10-24T00:00:00.000Z",
                    },
                    session("pending"),
                    session("complete"),
                    session("ran"),
                    session("archived"),
                    session("owned-session"),
                    session("cross-project"),
                  ]
                : [],
            nextCursor: null,
            canLoad: true,
            canResume: true,
            canDelete: true,
          }),
        deleteSession: ({ sessionId }) =>
          Effect.sync(() => {
            deleted.push(sessionId);
          }),
        logout: unsupported,
        listProviders: unsupported,
        setProvider: unsupported,
        disableProvider: unsupported,
      });

      const baseLayer = makeMcpTestBaseLayer({ prefix: "t3-acp-sessions-" });
      const depsLayer = Layer.mergeAll(
        AcpRegistryRuntimeCoordinator.layer,
        Layer.succeed(
          ServerRuntimeStartup.ServerRuntimeStartup,
          ServerRuntimeStartup.ServerRuntimeStartup.of({
            awaitCommandReady: Effect.void,
            markHttpListening: Effect.void,
            enqueueCommand: (effect) => effect,
          }),
        ),
        Layer.effect(
          ProjectService.ProjectService,
          Effect.map(ProjectService.ProjectService, (base) =>
            ProjectService.ProjectService.of({
              ...base,
              getById: (id) =>
                Effect.succeedSome({
                  id,
                  title: "ACP",
                  workspaceRoot: id === acpProjectId ? ownerRoot : "/workspace/acp",
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-10-23T00:00:00.000Z",
                  updatedAt: "2026-10-23T00:00:00.000Z",
                  deletedAt: null,
                }),
            }),
          ),
        ),
        Layer.effect(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (base) =>
            ProviderInstanceRegistry.ProviderInstanceRegistry.of({
              ...base,
              getInstance: () => Effect.succeed(instance),
            }),
          ),
        ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
        Layer.succeed(
          AgentSessionImporter.AgentSessionImporter,
          AgentSessionImporter.AgentSessionImporter.of({
            importRecentAgentThreads: () => Effect.die("unused"),
            importNativeHistory: ({ threadId, workspaceRoot }) =>
              Effect.sync(() => repaired.push({ threadId, workspaceRoot })).pipe(Effect.as(1)),
            syncSharedHistory: () => Effect.die("unused"),
          }),
        ),
      ).pipe(Layer.provideMerge(baseLayer));

      const testLayer = AcpRegistrySessions.layer.pipe(Layer.provideMerge(depsLayer));

      yield* Effect.gen(function* () {
        const acpSessions = yield* AcpRegistrySessions.AcpRegistrySessions;
        const pending = yield* seedAcpThread("pending", { imported: false, ran: false });
        const complete = yield* seedAcpThread("complete", { imported: true, ran: false });
        const ran = yield* seedAcpThread("ran", { imported: false, ran: true });
        const archived = yield* seedAcpThread("archived", {
          imported: false,
          ran: false,
          archived: true,
        });
        const owned = yield* seedAcpThread("existing-t3-thread", {
          imported: false,
          ran: true,
          nativeId: "owned-session",
        });
        yield* seedAcpThread("a-stale-owner", {
          imported: false,
          ran: false,
          nativeId: "owned-session",
          updatedAt: "2026-10-22T00:00:00.000Z",
        });
        const crossProject = yield* seedAcpThread("existing-pending-thread", {
          imported: false,
          ran: false,
          nativeId: "cross-project",
        });

        const listed = yield* acpSessions.listSessions({
          instanceId: acpInstanceId,
          projectId: acpProjectId,
        });
        assert.deepEqual(
          listed.sessions.map(({ sessionId, importedThreadId, nativeHistoryPending }) => [
            sessionId,
            importedThreadId,
            nativeHistoryPending,
          ]),
          [
            ["new", null, undefined],
            ["pending", pending, true],
            ["complete", complete, undefined],
            ["ran", ran, undefined],
            ["archived", archived, true],
            ["owned-session", owned, undefined],
            ["cross-project", crossProject, true],
          ],
        );
        assert.strictEqual(
          listed.sessions.find(({ sessionId }) => sessionId === "new")?.title,
          "newer title",
        );

        const imported = yield* acpSessions.importSession({
          instanceId: acpInstanceId,
          projectId: acpProjectId,
          sessionId: "pending",
        });
        assert.deepEqual(imported, { threadId: pending, imported: true });
        assert.deepEqual(repaired, [{ threadId: pending, workspaceRoot: "/workspace/acp" }]);

        const reopened = yield* acpSessions.importSession({
          instanceId: acpInstanceId,
          projectId: acpProjectId,
          sessionId: "owned-session",
        });
        assert.deepEqual(reopened, { threadId: owned, imported: false });
        assert.deepEqual(repaired, [{ threadId: pending, workspaceRoot: "/workspace/acp" }]);

        const ownershipRefusal = yield* acpSessions
          .deleteSession({
            instanceId: acpInstanceId,
            projectId: acpProjectId,
            sessionId: "owned-session",
          })
          .pipe(Effect.flip);
        assert.strictEqual(ownershipRefusal._tag, "AcpRegistryOperationError");
        assert.include(ownershipRefusal.message, "Delete the imported T3 thread");
        assert.deepEqual(deleted, []);

        const unownedDeletion = yield* acpSessions.deleteSession({
          instanceId: acpInstanceId,
          projectId: acpProjectId,
          sessionId: "new",
        });
        assert.deepEqual(unownedDeletion, { deleted: true });
        assert.deepEqual(deleted, ["new"]);

        // The owner project moved, and a new project now points to the session's original directory.
        ownerRoot = "/workspace/moved";
        const otherListing = yield* acpSessions.listSessions({
          instanceId: acpInstanceId,
          projectId: otherProjectId,
        });
        const pendingElsewhere = otherListing.sessions.find(
          ({ sessionId }) => sessionId === "cross-project",
        );
        assert.strictEqual(pendingElsewhere?.nativeHistoryPending, true);

        const retried = yield* acpSessions.importSession({
          instanceId: acpInstanceId,
          projectId: otherProjectId,
          sessionId: "cross-project",
        });
        assert.strictEqual(retried.imported, true);
        assert.strictEqual(retried.threadId, crossProject);
        assert.deepEqual(repaired, [
          { threadId: pending, workspaceRoot: "/workspace/acp" },
          { threadId: crossProject, workspaceRoot: "/workspace/acp" },
        ]);
      }).pipe(Effect.provide(testLayer));
    }).pipe(Effect.scoped),
);

it.effect("reconnects an existing native session whose binding predates shared sessions", () =>
  Effect.gen(function* () {
    const nativeId = "legacy-native-session";
    const reattached = yield* Deferred.make<void>();
    const instance: ProviderInstance = {
      ...makeAcpInstance({
        listSessions: () => Effect.die("Already bound"),
        deleteSession: () => Effect.die("unused"),
        logout: () => Effect.die("unused"),
        listProviders: () => Effect.die("unused"),
        setProvider: () => Effect.die("unused"),
        disableProvider: () => Effect.die("unused"),
      }),
      sharedNativeSessions: { listSessions: () => Effect.die("Already bound") },
    };
    type Runtime = Effect.Success<
      ReturnType<ProviderSessionManager.ProviderSessionManagerV2["Service"]["open"]>
    >;
    const runtime = {
      resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
      readThreadSnapshot: ({ providerThread }) =>
        Effect.succeed({ providerThread, messages: [], runtimeRequests: [] }),
    } satisfies Pick<Runtime, "resumeThread" | "readThreadSnapshot">;
    const observed: Array<ThreadId> = [];

    const baseLayer = makeMcpTestBaseLayer({ prefix: "t3-acp-shared-reconnect-" });
    const depsLayer = Layer.mergeAll(
      AcpRegistryRuntimeCoordinator.layer,
      Layer.succeed(
        ServerRuntimeStartup.ServerRuntimeStartup,
        ServerRuntimeStartup.ServerRuntimeStartup.of({
          awaitCommandReady: Effect.void,
          markHttpListening: Effect.void,
          enqueueCommand: (effect) => effect,
        }),
      ),
      Layer.effect(
        EventSink.EventSinkV2,
        Effect.map(EventSink.EventSinkV2, (sink) =>
          EventSink.EventSinkV2.of({
            ...sink,
            writeIfProviderThreadUnchanged: (input) =>
              sink
                .writeIfProviderThreadUnchanged(input)
                .pipe(Effect.tap(() => Deferred.succeed(reattached, undefined))),
          }),
        ),
      ),
      Layer.effect(
        ProjectService.ProjectService,
        Effect.map(ProjectService.ProjectService, (base) =>
          ProjectService.ProjectService.of({
            ...base,
            getById: (id) =>
              Effect.succeedSome({
                id,
                title: "ACP",
                workspaceRoot: "/workspace/acp",
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-10-23T00:00:00.000Z",
                updatedAt: "2026-10-23T00:00:00.000Z",
                deletedAt: null,
              }),
          }),
        ),
      ),
      Layer.effect(
        ProviderInstanceRegistry.ProviderInstanceRegistry,
        Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (base) =>
          ProviderInstanceRegistry.ProviderInstanceRegistry.of({
            ...base,
            getInstance: () => Effect.succeed(instance),
            listInstances: Effect.succeed([instance]),
          }),
        ),
      ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
      Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
        get: () => Effect.succeedNone,
        open: (input) =>
          Effect.sync(() => {
            assert.strictEqual(input.initialNativeThreadId, nativeId);
            return runtime as unknown as Runtime;
          }),
      }),
      Layer.succeed(
        AgentSessionImporter.AgentSessionImporter,
        AgentSessionImporter.AgentSessionImporter.of({
          importRecentAgentThreads: () => Effect.die("unused"),
          importNativeHistory: () => Effect.die("unused"),
          syncSharedHistory: (input) =>
            Effect.sync(() => {
              observed.push(input.threadId);
            }),
        }),
      ),
    ).pipe(Layer.provideMerge(baseLayer));

    const testLayer = AcpRegistrySessions.layer.pipe(Layer.provideMerge(depsLayer));
    yield* Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* seedAcpThread("legacy-binding", {
        imported: false,
        ran: true,
        nativeId,
      });
      const before = yield* projections.getThreadRecords(threadId, ["providerThreads"]);
      assert.isUndefined(before.providerThreads[0]?.nativeMetadata?.sharedRuntime);

      const service = yield* AcpRegistrySessions.AcpRegistrySessions;
      yield* Effect.raceFirst(service.watchSharedSessions, Deferred.await(reattached));

      assert.deepEqual(observed, [threadId]);
      const after = yield* projections.getThreadRecords(threadId, ["providerThreads"]);
      assert.isTrue(after.providerThreads[0]?.nativeMetadata?.sharedRuntime);
      assert.strictEqual(after.providerThreads[0]?.nativeThreadRef?.nativeId, nativeId);
    }).pipe(Effect.provide(testLayer));
  }).pipe(Effect.scoped),
);

it.effect("archives a shared binding when the native session is archived", () =>
  Effect.gen(function* () {
    const nativeId = "live-native-session";
    const archivedNativeId = "archived-native-session";
    const observedBoth = yield* Deferred.make<void>();
    let observedLive = false;
    let observedArchived = false;
    const instance: ProviderInstance = {
      ...makeAcpInstance({
        listSessions: () => Effect.die("Already bound"),
        deleteSession: () => Effect.die("unused"),
        logout: () => Effect.die("unused"),
        listProviders: () => Effect.die("unused"),
        setProvider: () => Effect.die("unused"),
        disableProvider: () => Effect.die("unused"),
      }),
      sharedNativeSessions: { listSessions: () => Effect.die("Already bound") },
    };
    type Runtime = Effect.Success<
      ReturnType<ProviderSessionManager.ProviderSessionManagerV2["Service"]["open"]>
    >;
    const runtime = {
      resumeThread: ({ providerThread }: Parameters<Runtime["resumeThread"]>[0]) =>
        providerThread.nativeThreadRef?.nativeId === archivedNativeId
          ? Effect.fail({ message: `session ${archivedNativeId} is archived` } as never)
          : Effect.succeed(providerThread),
      readThreadSnapshot: ({ providerThread }: Parameters<Runtime["readThreadSnapshot"]>[0]) =>
        Effect.succeed({ providerThread, messages: [], runtimeRequests: [] }),
    } as unknown as Pick<Runtime, "resumeThread" | "readThreadSnapshot">;

    const baseLayer = makeMcpTestBaseLayer({ prefix: "t3-acp-shared-archived-" });
    const depsLayer = Layer.mergeAll(
      AcpRegistryRuntimeCoordinator.layer,
      Layer.succeed(
        ServerRuntimeStartup.ServerRuntimeStartup,
        ServerRuntimeStartup.ServerRuntimeStartup.of({
          awaitCommandReady: Effect.void,
          markHttpListening: Effect.void,
          enqueueCommand: (effect) => effect,
        }),
      ),
      Layer.effect(
        EventSink.EventSinkV2,
        Effect.map(EventSink.EventSinkV2, (sink) =>
          EventSink.EventSinkV2.of({
            ...sink,
            writeIfProviderThreadUnchanged: (input) =>
              sink.writeIfProviderThreadUnchanged(input).pipe(
                Effect.tap(
                  Effect.gen(function* () {
                    for (const event of input.events) {
                      if (event.type !== "provider-thread.updated") continue;
                      if (event.payload.status === "archived") observedArchived = true;
                      else if (event.payload.status === "idle") observedLive = true;
                    }
                    if (observedLive && observedArchived) {
                      yield* Deferred.succeed(observedBoth, undefined);
                    }
                  }),
                ),
              ),
          }),
        ),
      ),
      Layer.effect(
        ProjectService.ProjectService,
        Effect.map(ProjectService.ProjectService, (base) =>
          ProjectService.ProjectService.of({
            ...base,
            getById: (id) =>
              Effect.succeedSome({
                id,
                title: "ACP",
                workspaceRoot: "/workspace/acp",
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-10-23T00:00:00.000Z",
                updatedAt: "2026-10-23T00:00:00.000Z",
                deletedAt: null,
              }),
          }),
        ),
      ),
      Layer.effect(
        ProviderInstanceRegistry.ProviderInstanceRegistry,
        Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (base) =>
          ProviderInstanceRegistry.ProviderInstanceRegistry.of({
            ...base,
            getInstance: () => Effect.succeed(instance),
            listInstances: Effect.succeed([instance]),
          }),
        ),
      ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
      Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
        get: () => Effect.succeedNone,
        open: () => Effect.succeed(runtime as unknown as Runtime),
      }),
      Layer.succeed(
        AgentSessionImporter.AgentSessionImporter,
        AgentSessionImporter.AgentSessionImporter.of({
          importRecentAgentThreads: () => Effect.die("unused"),
          importNativeHistory: () => Effect.die("unused"),
          syncSharedHistory: () => Effect.void,
        }),
      ),
    ).pipe(Layer.provideMerge(baseLayer));

    const testLayer = AcpRegistrySessions.layer.pipe(Layer.provideMerge(depsLayer));
    yield* Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const liveThreadId = yield* seedAcpThread("live-binding", {
        imported: false,
        ran: true,
        nativeId,
      });
      const archivedThreadId = yield* seedAcpThread("archived-binding", {
        imported: false,
        ran: true,
        nativeId: archivedNativeId,
      });
      const service = yield* AcpRegistrySessions.AcpRegistrySessions;
      yield* Effect.raceFirst(service.watchSharedSessions, Deferred.await(observedBoth));

      const live = yield* projections.getThreadRecords(liveThreadId, ["providerThreads"]);
      assert.strictEqual(live.providerThreads[0]?.status, "idle");
      const archived = yield* projections.getThreadRecords(archivedThreadId, ["providerThreads"]);
      assert.strictEqual(archived.providerThreads[0]?.status, "archived");
    }).pipe(Effect.provide(testLayer));
  }).pipe(Effect.scoped),
);

it.effect(
  "watchSharedSessions skips archived and subagent threads, passes background:true, and backs off on failed resumes",
  () =>
    Effect.gen(function* () {
      const liveNativeId = "native-live-shared";
      const failingNativeId = "native-failing-shared";
      const resumedCalls: Array<{ readonly nativeId: string; readonly background?: boolean }> = [];
      const firstPassDone = yield* Deferred.make<void>();
      const baseLayer = makeMcpTestBaseLayer({ prefix: "t3-acp-shared-backoff-" });
      const instance: ProviderInstance = {
        ...makeAcpInstance({
          listSessions: () => Effect.die("Already bound"),
          deleteSession: () => Effect.die("unused"),
          logout: () => Effect.die("unused"),
          listProviders: () => Effect.die("unused"),
          setProvider: () => Effect.die("unused"),
          disableProvider: () => Effect.die("unused"),
        }),
        sharedNativeSessions: { listSessions: () => Effect.die("Already bound") },
      };
      type Runtime = Effect.Success<
        ReturnType<ProviderSessionManager.ProviderSessionManagerV2["Service"]["open"]>
      >;
      const runtime = {
        resumeThread: (input: Parameters<Runtime["resumeThread"]>[0]) =>
          Effect.gen(function* () {
            const id = input.providerThread.nativeThreadRef?.nativeId ?? "";
            resumedCalls.push({
              nativeId: id,
              ...(input.background === undefined ? {} : { background: input.background }),
            });
            if (resumedCalls.length >= 2) yield* Deferred.succeed(firstPassDone, undefined);
            if (id === failingNativeId) {
              return yield* Effect.fail({
                message:
                  "cannot resume multi-agent v2 child child-1: parent parent-1 is not loaded; resume the parent first",
              } as never);
            }
            return input.providerThread;
          }),
        readThreadSnapshot: ({ providerThread }: Parameters<Runtime["readThreadSnapshot"]>[0]) =>
          Effect.succeed({ providerThread, messages: [], runtimeRequests: [] }),
        sharedHistoryEpoch: () => Effect.succeed(0),
      } as unknown as Pick<Runtime, "resumeThread" | "readThreadSnapshot" | "sharedHistoryEpoch">;
      const depsLayer = Layer.mergeAll(
        AcpRegistryRuntimeCoordinator.layer,
        Layer.succeed(
          ServerRuntimeStartup.ServerRuntimeStartup,
          ServerRuntimeStartup.ServerRuntimeStartup.of({
            awaitCommandReady: Effect.void,
            markHttpListening: Effect.void,
            enqueueCommand: (effect) => effect,
          }),
        ),
        Layer.effect(
          ProjectService.ProjectService,
          Effect.map(ProjectService.ProjectService, (base) =>
            ProjectService.ProjectService.of({
              ...base,
              getById: (id) =>
                Effect.succeedSome({
                  id,
                  title: "ACP",
                  workspaceRoot: "/workspace/acp",
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-10-23T00:00:00.000Z",
                  updatedAt: "2026-10-23T00:00:00.000Z",
                  deletedAt: null,
                }),
            }),
          ),
        ),
        Layer.effect(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (base) =>
            ProviderInstanceRegistry.ProviderInstanceRegistry.of({
              ...base,
              getInstance: () => Effect.succeed(instance),
              listInstances: Effect.succeed([instance]),
            }),
          ),
        ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          get: () => Effect.succeedSome(runtime as unknown as Runtime),
          open: () => Effect.succeed(runtime as unknown as Runtime),
        }),
        Layer.succeed(
          AgentSessionImporter.AgentSessionImporter,
          AgentSessionImporter.AgentSessionImporter.of({
            importRecentAgentThreads: () => Effect.die("unused"),
            importNativeHistory: () => Effect.die("unused"),
            syncSharedHistory: () => Effect.void,
          }),
        ),
      ).pipe(Layer.provideMerge(baseLayer));

      const testLayer = AcpRegistrySessions.layer.pipe(Layer.provideMerge(depsLayer));
      yield* Effect.gen(function* () {
        const liveThreadId = yield* seedAcpThread("live-top-level", {
          imported: false,
          ran: true,
          nativeId: liveNativeId,
        });
        yield* seedAcpThread("failing-top-level", {
          imported: false,
          ran: true,
          nativeId: failingNativeId,
        });
        yield* seedAcpThread("archived-top-level", {
          imported: false,
          ran: true,
          nativeId: "native-archived-thread",
          archived: true,
        });
        yield* seedAcpThread("subagent-child", {
          imported: false,
          ran: true,
          nativeId: "native-subagent-child",
          subagentParent: liveThreadId,
        });

        const service = yield* AcpRegistrySessions.AcpRegistrySessions;
        const watcher = yield* Effect.forkScoped(service.watchSharedSessions);
        yield* Deferred.await(firstPassDone);
        // Advance two 5-second poll ticks: the failing thread must stay in backoff, not retry.
        yield* TestClock.adjust("5 seconds");
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.interrupt(watcher);

        assert.deepEqual(resumedCalls.map((call) => call.nativeId).toSorted(), [
          failingNativeId,
          liveNativeId,
        ]);
        assert.isTrue(resumedCalls.every((call) => call.background === true));
      }).pipe(Effect.provide(testLayer));
    }).pipe(Effect.scoped),
);
