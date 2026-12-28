import {
  AcpRegistryOperationError,
  type AcpRegistryDeleteSessionInput,
  type AcpRegistryDeleteSessionResult,
  type AcpRegistryImportSessionInput,
  type AcpRegistryImportSessionResult,
  type AcpRegistryListSessionsInput,
  type AcpRegistryListSessionsResult,
} from "@t3tools/contracts/acpRegistry";
import { CommandId, ThreadId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { Project } from "@t3tools/contracts/project";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const encodeSessionIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

const dedupeSessions = <
  T extends { readonly sessionId: string; readonly updatedAt: string | null },
>(
  sessions: ReadonlyArray<T>,
) => {
  const byId = new Map<string, T>();
  for (const session of sessions) {
    const previous = byId.get(session.sessionId);
    if (
      previous === undefined ||
      (session.updatedAt !== null &&
        (previous.updatedAt === null || session.updatedAt > previous.updatedAt))
    ) {
      byId.set(session.sessionId, session);
    }
  }
  return [...byId.values()];
};

const nativeErrorText = (value: unknown, seen = new Set<object>()): string => {
  if (typeof value === "string") return value;
  if (typeof value !== "object" || value === null || seen.has(value)) return "";
  seen.add(value);
  const record = value as Record<string, unknown>;
  return [record.message, record.errorMessage, record.cause, record.error]
    .map((nested) => nativeErrorText(nested, seen))
    .filter((text) => text.length > 0)
    .join("\n");
};

const isArchivedNativeSessionError = (cause: unknown) =>
  /\b(?:session|thread)\s+\S+\s+is archived\b|\bcodex unarchive\b/i.test(nativeErrorText(cause));

const isUnloadedSubagentResumeError = (cause: unknown) =>
  /\bcannot resume (?:an unloaded )?multi-agent v2 (?:sub-agent|child)\b/i.test(
    nativeErrorText(cause),
  );

const SHARED_OBSERVE_BACKOFF_BASE_MS = 30_000;
const SHARED_OBSERVE_BACKOFF_MAX_MS = 15 * 60_000;
const SHARED_OBSERVE_UNLOADED_SUBAGENT_BACKOFF_MS = 30 * 60_000;

export const importedThreadId = (input: {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly sessionId: string;
}) =>
  IdAllocator.deriveThreadFromProviderThread({
    driver: input.driver,
    providerInstanceId: input.instanceId,
    nativeThreadId: input.sessionId,
  });

export class AcpRegistrySessions extends Context.Service<
  AcpRegistrySessions,
  {
    readonly project: (projectId: ProjectId) => Effect.Effect<Project, AcpRegistryOperationError>;
    readonly listSessions: (
      input: AcpRegistryListSessionsInput,
    ) => Effect.Effect<AcpRegistryListSessionsResult, AcpRegistryOperationError>;
    readonly watchSharedSessions: Effect.Effect<void>;
    readonly sessionManager: (instanceId: ProviderInstanceId) => Effect.Effect<
      {
        readonly instance: ProviderInstance;
        readonly manager: NonNullable<ProviderInstance["acpSessionManagement"]>;
      },
      AcpRegistryOperationError
    >;
    readonly findOwner: (input: {
      readonly driver: ProviderDriverKind;
      readonly instanceId: ProviderInstanceId;
      readonly sessionId: string;
    }) => Effect.Effect<ThreadId | null, AcpRegistryOperationError>;
    readonly deleteSession: (
      input: AcpRegistryDeleteSessionInput,
    ) => Effect.Effect<AcpRegistryDeleteSessionResult, AcpRegistryOperationError>;
    /**
     * Binds a native ACP session to a T3 thread and copies its history in. Importing a
     * session whose thread still lacks its history repairs that thread instead.
     */
    readonly importSession: (
      input: AcpRegistryImportSessionInput,
    ) => Effect.Effect<AcpRegistryImportSessionResult, AcpRegistryOperationError>;
  }
>()("t3/provider/AcpRegistrySessions") {}

const make = Effect.gen(function* () {
  const projectService = yield* ProjectService.ProjectService;
  const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
  const agentSessionImporter = yield* AgentSessionImporter.AgentSessionImporter;
  const random = yield* SecureRandom.SecureRandom;
  const sql = yield* SqlClient.SqlClient;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const events = yield* EventSink.EventSinkV2;
  const bound = new Map<
    ThreadId,
    { readonly providerThreadId: string; readonly runtime: object; readonly epoch: number }
  >();
  const failedObserveBackoff = new Map<
    ThreadId,
    { readonly failures: number; readonly retryAfterMs: number }
  >();
  const observeLock = yield* KeyedLock.make<ThreadId>();

  const observeShared = Effect.fn("AcpRegistrySessions.observeShared")(
    function* (threadId: ThreadId, instanceId: ProviderInstanceId, nativeId: string) {
      const instance = yield* providerInstances.getInstance(instanceId);
      if (instance?.sharedNativeSessions === undefined || !instance.enabled) return;
      const records = yield* threadManagement.getThreadRecords(threadId, ["providerThreads"]);
      const thread = records.thread;
      if (
        thread.deletedAt !== null ||
        thread.archivedAt !== null ||
        thread.lineage.relationshipToParent === "subagent" ||
        thread.modelSelection.instanceId !== instanceId
      ) {
        return;
      }
      const providerThread = records.providerThreads.find(
        (candidate) =>
          candidate.id === thread.activeProviderThreadId &&
          candidate.appThreadId === threadId &&
          candidate.providerInstanceId === instanceId &&
          candidate.nativeThreadRef?.nativeId === nativeId &&
          candidate.nativeThreadRef.strength === "strong" &&
          candidate.status !== "closed" &&
          candidate.status !== "archived",
      );
      if (providerThread === undefined) return;
      const project = yield* projectService.getById(thread.projectId);
      if (Option.isNone(project)) return;
      const runtimePolicy = {
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        cwd: thread.worktreePath ?? project.value.workspaceRoot,
      };
      const providerSessionId =
        providerThread.providerSessionId ??
        ids.derive.providerSession({ providerInstanceId: instanceId });
      const existing = yield* sessions.get(providerSessionId);
      const previous = bound.get(threadId);
      const readKnownNativeTurnIds = threadManagement
        .getThreadRecords(threadId, ["providerTurns"])
        .pipe(
          Effect.map(
            ({ providerTurns }) =>
              new Set(
                providerTurns.flatMap((turn) =>
                  turn.providerThreadId === providerThread.id &&
                  turn.nativeTurnRef?.nativeId != null
                    ? [turn.nativeTurnRef.nativeId]
                    : [],
                ),
              ),
          ),
        );
      if (
        Option.isSome(existing) &&
        previous?.runtime === existing.value &&
        previous.providerThreadId === providerThread.id
      ) {
        const epoch = yield* existing.value.sharedHistoryEpoch?.(nativeId) ?? Effect.succeed(0);
        if (epoch !== previous.epoch) {
          const snapshot = yield* existing.value.readThreadSnapshot({
            providerThread,
            knownNativeTurnIds: yield* readKnownNativeTurnIds,
          });
          yield* agentSessionImporter.syncSharedHistory({ threadId, messages: snapshot.messages });
          bound.set(threadId, { ...previous, epoch });
        }
        return;
      }
      const runtime = yield* sessions.open({
        threadId,
        providerSessionId,
        modelSelection: thread.modelSelection,
        runtimePolicy,
        initialNativeThreadId: nativeId,
      });
      const loaded = yield* runtime
        .resumeThread({ threadId, providerThread, runtimePolicy, background: true })
        .pipe(
          Effect.tapError((cause) => {
            if (!isArchivedNativeSessionError(cause)) return Effect.void;
            const archivedAt = DateTime.now;
            return Effect.gen(function* () {
              const occurredAt = yield* archivedAt;
              yield* events
                .writeIfProviderThreadUnchanged({
                  expected: providerThread,
                  events: [
                    {
                      id: yield* ids.allocate.event({ threadId }),
                      type: "provider-thread.updated",
                      threadId,
                      driver: instance.driverKind,
                      providerInstanceId: instanceId,
                      occurredAt,
                      payload: {
                        ...providerThread,
                        status: "archived",
                        updatedAt: occurredAt,
                        nativeMetadata: {
                          ...providerThread.nativeMetadata,
                          sharedRuntime: true as const,
                        },
                      },
                    },
                  ],
                })
                .pipe(Effect.ignore);
            });
          }),
        );
      // Older T3 versions could mark a Stop as complete while its input was still in Codex.
      if (runtime.reconcileStoppedQueue !== undefined) {
        const history = yield* threadManagement.getThreadRecords(threadId, ["runs", "turnItems"], {
          turnItemTypes: ["run_interrupt_result"],
        });
        const runsById = new Map(history.runs.map((run) => [run.id, run]));
        const latestByInput = new Map(history.runs.map((run) => [run.userMessageId, run.id]));
        const stoppedMessageIds = new Set(
          history.turnItems.flatMap((item) => {
            if (
              item.type !== "run_interrupt_result" ||
              item.providerTurnId !== null ||
              item.runId === null
            )
              return [];
            const run = runsById.get(item.runId);
            return run?.status === "interrupted" &&
              run.providerThreadId === providerThread.id &&
              latestByInput.get(run.userMessageId) === run.id
              ? [run.userMessageId]
              : [];
          }),
        );
        yield* runtime.reconcileStoppedQueue({ providerThread: loaded, stoppedMessageIds });
      }
      const epoch = yield* runtime.sharedHistoryEpoch?.(nativeId) ?? Effect.succeed(0);
      const snapshot = yield* runtime.readThreadSnapshot({
        providerThread: loaded,
        knownNativeTurnIds: yield* readKnownNativeTurnIds,
      });
      yield* agentSessionImporter.syncSharedHistory({ threadId, messages: snapshot.messages });
      yield* events.writeIfProviderThreadUnchanged({
        expected: providerThread,
        events: [
          {
            id: yield* ids.allocate.event({ threadId }),
            type: "provider-thread.updated",
            threadId,
            driver: instance.driverKind,
            providerInstanceId: instanceId,
            occurredAt: yield* DateTime.now,
            payload: {
              ...loaded,
              nativeMetadata: { ...loaded.nativeMetadata, sharedRuntime: true },
            },
          },
        ],
      });
      bound.set(threadId, { providerThreadId: providerThread.id, runtime, epoch });
    },
    (effect, threadId) => observeLock.withLock(threadId, Effect.scoped(effect)),
  );

  const watchSharedSessions = startup.awaitCommandReady.pipe(
    Effect.andThen(
      Effect.gen(function* () {
        const instances = yield* providerInstances.listInstances;
        const sharedInstanceIds = instances.flatMap((instance) =>
          instance.enabled && instance.sharedNativeSessions ? [instance.instanceId] : [],
        );
        if (sharedInstanceIds.length === 0) {
          bound.clear();
          failedObserveBackoff.clear();
          return;
        }
        const rows = yield* sql<{
          readonly thread_id: string;
          readonly provider_instance_id: ProviderInstanceId;
          readonly native_id: string;
        }>`
        SELECT provider.thread_id, provider.provider_instance_id,
          json_extract(provider.payload_json, '$.nativeThreadRef.nativeId') AS native_id
        FROM orchestration_v2_projection_provider_threads AS provider
        JOIN orchestration_v2_projection_threads AS thread
          ON thread.thread_id = provider.thread_id
          AND thread.active_provider_thread_id = provider.provider_thread_id
        WHERE thread.deleted_at IS NULL
          AND thread.archived_at IS NULL
          AND COALESCE(json_extract(thread.payload_json, '$.lineage.relationshipToParent'), '') != 'subagent'
          AND thread.provider_instance_id = provider.provider_instance_id
          AND provider.provider_instance_id IN ${sql.in(sharedInstanceIds)}
          AND provider.status NOT IN ('closed', 'archived')
          AND json_extract(provider.payload_json, '$.nativeThreadRef.strength') = 'strong'
          AND json_extract(provider.payload_json, '$.nativeThreadRef.nativeId') IS NOT NULL
      `;
        const present = new Set(rows.map((row) => ThreadId.make(row.thread_id)));
        for (const threadId of bound.keys()) if (!present.has(threadId)) bound.delete(threadId);
        for (const threadId of failedObserveBackoff.keys()) {
          if (!present.has(threadId)) failedObserveBackoff.delete(threadId);
        }
        const nowMs = yield* Clock.currentTimeMillis;
        yield* Effect.forEach(
          rows,
          (row) => {
            const threadId = ThreadId.make(row.thread_id);
            const retry = failedObserveBackoff.get(threadId);
            if (retry !== undefined && nowMs < retry.retryAfterMs) {
              return Effect.void;
            }
            return observeShared(threadId, row.provider_instance_id, row.native_id).pipe(
              Effect.tap(() => Effect.sync(() => failedObserveBackoff.delete(threadId))),
              Effect.catch((cause) =>
                Clock.currentTimeMillis.pipe(
                  Effect.tap((failedAtMs) =>
                    Effect.sync(() => {
                      const failures = (failedObserveBackoff.get(threadId)?.failures ?? 0) + 1;
                      const delayMs = isUnloadedSubagentResumeError(cause)
                        ? SHARED_OBSERVE_UNLOADED_SUBAGENT_BACKOFF_MS
                        : Math.min(
                            SHARED_OBSERVE_BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 6),
                            SHARED_OBSERVE_BACKOFF_MAX_MS,
                          );
                      failedObserveBackoff.set(threadId, {
                        failures,
                        retryAfterMs: failedAtMs + delayMs,
                      });
                    }),
                  ),
                  Effect.asVoid,
                ),
              ),
              Effect.ignoreCause,
            );
          },
          { concurrency: 4, discard: true },
        );
      }).pipe(Effect.ignoreCause, Effect.repeat(Schedule.spaced("5 seconds"))),
    ),
    Effect.ignore,
  );

  const findOwners = Effect.fn("AcpRegistrySessions.findOwners")(function* (input: {
    readonly driver: ProviderDriverKind;
    readonly instanceId: ProviderInstanceId;
    readonly sessionIds: ReadonlyArray<string>;
  }) {
    const rows = yield* sql<{ readonly session_id: string; readonly thread_id: string }>`
      SELECT wanted.value AS session_id, provider.thread_id
      FROM json_each(${encodeSessionIds(input.sessionIds)}) AS wanted
      CROSS JOIN orchestration_v2_projection_provider_threads AS provider
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = provider.thread_id
      WHERE provider.driver = ${input.driver}
        AND provider.provider_instance_id = ${input.instanceId}
        -- Must match Migration 164's index expression or SQLite scans every provider thread.
        AND (
          CASE
            WHEN json_valid(provider.payload_json)
              THEN json_extract(provider.payload_json, '$.nativeThreadRef.nativeId')
          END
        ) = wanted.value
        AND thread.deleted_at IS NULL
      ORDER BY thread.updated_at DESC
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        (cause) =>
          new AcpRegistryOperationError({
            reason: "session_import_failed",
            message: "Could not inspect ACP session ownership.",
            cause,
          }),
      ),
    );
    const owners = new Map<string, ThreadId>();
    for (const row of rows) {
      if (!owners.has(row.session_id)) owners.set(row.session_id, ThreadId.make(row.thread_id));
    }
    return owners;
  });

  const findOwner = Effect.fn("AcpRegistrySessions.findOwner")(function* (input: {
    readonly driver: ProviderDriverKind;
    readonly instanceId: ProviderInstanceId;
    readonly sessionId: string;
  }) {
    const owners = yield* findOwners({ ...input, sessionIds: [input.sessionId] });
    return owners.get(input.sessionId) ?? null;
  });

  const project = Effect.fn("AcpRegistrySessions.project")(function* (projectId: ProjectId) {
    const found = yield* projectService.getById(projectId).pipe(
      Effect.mapError(
        (cause) =>
          new AcpRegistryOperationError({
            reason: "project_not_found",
            message: `Project ${projectId} is unavailable.`,
            cause,
          }),
      ),
    );
    return yield* Effect.fromOption(
      found,
      () =>
        new AcpRegistryOperationError({
          reason: "project_not_found",
          message: `Project ${projectId} was not found.`,
        }),
    );
  });

  const sessionManager = Effect.fn("AcpRegistrySessions.sessionManager")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const instance = yield* providerInstances.getInstance(instanceId);
    if (instance === undefined) {
      return yield* new AcpRegistryOperationError({
        reason: "instance_not_found",
        message: `Provider instance ${instanceId} was not found.`,
      });
    }
    if (instance.acpSessionManagement === undefined) {
      return yield* new AcpRegistryOperationError({
        reason: "session_list_unsupported",
        message: `Provider instance ${instanceId} does not expose ACP session management.`,
      });
    }
    return { instance, manager: instance.acpSessionManagement };
  });

  const listSessions = Effect.fn("AcpRegistrySessions.listSessions")(function* (
    input: AcpRegistryListSessionsInput,
  ) {
    const workspace = yield* project(input.projectId);
    const instance = yield* providerInstances.getInstance(input.instanceId);
    const manager = instance?.sharedNativeSessions ?? instance?.acpSessionManagement;
    if (instance === undefined || manager === undefined || instance.enabled === false) {
      return yield* new AcpRegistryOperationError({
        reason: "session_list_unsupported",
        message: "The provider instance does not expose native session listing.",
      });
    }
    const snapshot = yield* instance.snapshot.getSnapshot;
    if (instance.sharedNativeSessions === undefined && snapshot.nativeSessions?.canList !== true) {
      return yield* new AcpRegistryOperationError({
        reason: "session_list_unsupported",
        message: "The ACP agent does not advertise session listing.",
      });
    }
    const listed = yield* manager.listSessions({
      cwd: workspace.workspaceRoot,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    });
    const uniqueSessions = dedupeSessions(listed.sessions);
    if (uniqueSessions.length === 0) return { ...listed, sessions: uniqueSessions };
    const owners = yield* findOwners({
      driver: instance.driverKind,
      instanceId: input.instanceId,
      sessionIds: uniqueSessions.map((session) => session.sessionId),
    });
    const candidates = uniqueSessions.map((session) => ({
      session,
      threadId:
        owners.get(session.sessionId) ??
        importedThreadId({
          driver: instance.driverKind,
          instanceId: input.instanceId,
          sessionId: session.sessionId,
        }),
    }));
    const shellSnapshot = yield* threadManagement
      .getShellSnapshot({ threadIds: candidates.map(({ threadId }) => threadId) })
      .pipe(
        Effect.mapError(
          (cause) =>
            new AcpRegistryOperationError({
              reason: "session_import_failed",
              message: "Could not inspect existing native session bindings.",
              cause,
            }),
        ),
      );
    const shells = new Map(
      [...shellSnapshot.threads, ...shellSnapshot.archivedThreads].map((thread) => [
        thread.id,
        thread,
      ]),
    );
    const sessions = candidates.map(({ session, threadId }) => {
      const thread = shells.get(threadId);
      return {
        ...session,
        importedThreadId: thread === undefined ? null : threadId,
        ...(thread !== undefined &&
        AgentSessionImporter.isNativeHistoryPending({
          historyOrigin: thread.historyOrigin,
          hasRun: thread.latestRunId !== null,
        })
          ? { nativeHistoryPending: true }
          : {}),
      };
    });
    return { ...listed, sessions };
  });

  const importSession = Effect.fn("AcpRegistrySessions.importSession")(function* (
    input: AcpRegistryImportSessionInput,
  ) {
    const { workspaceRoot } = yield* project(input.projectId);
    const configured = yield* providerInstances.getInstance(input.instanceId);
    const shared = configured?.enabled === true && configured.sharedNativeSessions !== undefined;
    const instance = shared ? configured : (yield* sessionManager(input.instanceId)).instance;
    const providerSnapshot = yield* instance.snapshot.getSnapshot;
    if (
      !shared &&
      providerSnapshot.nativeSessions?.canLoad !== true &&
      providerSnapshot.nativeSessions?.canResume !== true
    ) {
      return yield* new AcpRegistryOperationError({
        reason: "session_resume_unsupported",
        message: "The ACP agent cannot load or resume native sessions.",
      });
    }
    const sessionKey = {
      driver: instance.driverKind,
      instanceId: input.instanceId,
      sessionId: input.sessionId,
    };
    const owner = yield* findOwner(sessionKey);
    const threadId = owner ?? importedThreadId(sessionKey);
    const observe = (threadId: ThreadId) =>
      shared
        ? observeShared(threadId, input.instanceId, input.sessionId).pipe(
            Effect.mapError(
              (cause) =>
                new AcpRegistryOperationError({
                  reason: "session_import_failed",
                  message: "Could not attach to the shared native session.",
                  cause,
                }),
            ),
          )
        : Effect.void;
    const existing = yield* threadManagement.getThreadShell(threadId).pipe(
      Effect.mapError(
        (cause) =>
          new AcpRegistryOperationError({
            reason: "session_import_failed",
            message: "Could not inspect the imported ACP session mapping.",
            cause,
          }),
      ),
    );
    const copyHistory = (threadId: ThreadId) =>
      agentSessionImporter.importNativeHistory({ threadId, workspaceRoot }).pipe(
        Effect.mapError(
          (cause) =>
            new AcpRegistryOperationError({
              reason: "session_import_failed",
              message:
                cause._tag === "NativeHistoryUnsupportedError"
                  ? "This agent can resume the session but cannot load its history."
                  : "Could not import the ACP session history.",
              threadId,
              cause,
            }),
        ),
        Effect.as({ threadId, imported: true } as const),
      );
    if (existing !== null) {
      // A derived ID alone does not verify the native session binding for a cross-project repair.
      if (owner === null && existing.projectId !== input.projectId)
        return { threadId, imported: false } as const;
      const repairing = AgentSessionImporter.isNativeHistoryPending({
        historyOrigin: existing.historyOrigin,
        hasRun: existing.latestRunId !== null,
      });
      if (shared) {
        yield* observe(threadId);
        return { threadId, imported: repairing } as const;
      }
      if (!repairing) return { threadId, imported: false } as const;
      return yield* copyHistory(threadId);
    }

    const provider = (yield* providerRegistry.getProviders).find(
      (candidate) => candidate.instanceId === input.instanceId,
    );
    const model =
      provider?.models.find((candidate) => candidate.isDefault)?.slug ??
      provider?.models[0]?.slug ??
      "default";
    const commandId = CommandId.make(yield* random.uuidV4());
    const launched = yield* Effect.result(
      startup.enqueueCommand(
        threadLaunch.launch({
          commandId,
          projectId: input.projectId,
          title: input.title ?? "Imported native session",
          modelSelection: { instanceId: input.instanceId, model },
          runtimeMode: "approval-required",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          importedNativeThread: {
            ref: {
              driver: instance.driverKind,
              nativeId: input.sessionId,
              strength: "strong",
            },
            metadata: {
              itemIdentityVersion: 2,
              ...(shared ? { sharedRuntime: true as const } : {}),
              ...(input.title === undefined ? {} : { title: input.title }),
              ...(input.updatedAt === undefined ? {} : { updatedAt: input.updatedAt }),
            },
          },
          createdBy: "user",
          creationSource: "web",
        }),
      ),
    );
    if (Result.isFailure(launched)) {
      const racedOwner = yield* findOwner(sessionKey).pipe(
        Effect.mapError(
          (cause) =>
            new AcpRegistryOperationError({
              reason: "session_import_failed",
              message: "Could not inspect the imported ACP session after launch failed.",
              cause,
            }),
        ),
      );
      if (racedOwner !== null) {
        yield* observe(racedOwner);
        return { threadId: racedOwner, imported: false } as const;
      }
      return yield* new AcpRegistryOperationError({
        reason: "session_import_failed",
        message: "Could not create a T3 thread for the ACP session.",
        cause: launched.failure,
      });
    }
    const launchedThreadId = launched.success.threadId;
    if (shared) {
      yield* observe(launchedThreadId);
      return { threadId: launchedThreadId, imported: true } as const;
    }
    // The launched thread stays history-pending, so importing this session again repairs it.
    return yield* copyHistory(launched.success.threadId);
  }, coordinator.withSessionMutation);

  const deleteSession = Effect.fn("AcpRegistrySessions.deleteSession")(function* (
    input: AcpRegistryDeleteSessionInput,
  ) {
    const targetProject = yield* project(input.projectId);
    const { instance, manager } = yield* sessionManager(input.instanceId);
    const snapshot = yield* instance.snapshot.getSnapshot;
    if (snapshot.nativeSessions?.canDelete !== true) {
      return yield* new AcpRegistryOperationError({
        reason: "session_delete_unsupported",
        message: "The ACP agent does not advertise session deletion.",
      });
    }
    const idInput = {
      driver: instance.driverKind,
      instanceId: input.instanceId,
      sessionId: input.sessionId,
    };
    const threadId = (yield* findOwner(idInput)) ?? importedThreadId(idInput);
    const importedThread = yield* threadManagement.getThreadShell(threadId).pipe(
      Effect.mapError(
        (cause) =>
          new AcpRegistryOperationError({
            reason: "session_delete_failed",
            message: "Could not inspect the imported ACP session mapping.",
            cause,
          }),
      ),
    );
    if (importedThread !== null) {
      return yield* new AcpRegistryOperationError({
        reason: "session_delete_failed",
        message: "Delete the imported T3 thread before deleting its native ACP session.",
      });
    }
    yield* manager.deleteSession({
      cwd: targetProject.workspaceRoot,
      sessionId: input.sessionId,
    });
    return { deleted: true } as const;
  }, coordinator.withSessionMutation);

  return AcpRegistrySessions.of({
    project,
    sessionManager,
    listSessions,
    findOwner,
    deleteSession,
    importSession,
    watchSharedSessions,
  });
});

export const layer = Layer.effect(AcpRegistrySessions, make);
