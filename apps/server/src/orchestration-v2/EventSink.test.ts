import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import { planProjectCommand } from "./ProjectCommands.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const codexDriver = ProviderDriverKind.make("codex");

const layer = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provide(Sqlite.layerMemory),
);

it.effect("rejects a planned fork whose source was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sourceId = ThreadId.make("fork-source");
    const targetId = ThreadId.make("fork-target");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const source: OrchestrationV2AppThread = {
      id: sourceId,
      projectId: ProjectId.make("project"),
      title: "Source",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: sourceId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-created"),
          type: "thread.created",
          threadId: sourceId,
          occurredAt: now,
          payload: source,
        },
      ],
    });
    const plannedFork = {
      commandId: CommandId.make("fork"),
      commandType: "thread.fork",
      threadId: targetId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("fork-created"),
          type: "thread.created" as const,
          threadId: targetId,
          occurredAt: now,
          payload: {
            ...source,
            id: targetId,
            forkedFrom: { type: "run" as const, threadId: sourceId, runId: RunId.make("run") },
          },
        },
      ],
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-deleted"),
          type: "thread.deleted",
          threadId: sourceId,
          occurredAt: now,
          payload: { ...source, deletedAt: now },
        },
      ],
    });
    const rejected = yield* sink.commitCommand(plannedFork);
    assert.equal(rejected.receipt.status, "rejected");
    assert.isFalse(rejected.committed);
    const replayed = yield* sink.commitCommand(plannedFork);
    assert.deepEqual(replayed.receipt, rejected.receipt);
    assert.isFalse(replayed.committed);
    const missing = yield* projections.getThread(targetId).pipe(Effect.flip);
    assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "drops replayed user_input events for a node whose question was already answered with another request id",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("replayed-question-thread");
      const runId = RunId.make("run:replayed-question:1");
      const rootNodeId = NodeId.make("node:root");
      const nodeId = NodeId.make("node:provider:codex:native-item:call_1");
      const itemId = TurnItemId.make("turn-item:provider:codex:native-item:call_1");
      const providerThreadId = ProviderThreadId.make("provider-thread:codex:1");
      const providerTurnId = ProviderTurnId.make("provider-turn:codex:1");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const firstRequestId = RuntimeRequestId.make("runtime-request:codex:async:call_1:first");
      const replayedRequestId = RuntimeRequestId.make(
        "runtime-request:codex:async:call_1:replayed",
      );

      const thread: OrchestrationV2AppThread = {
        id: threadId,
        projectId: ProjectId.make("project"),
        title: "Replayed Question",
        createdBy: "user",
        creationSource: "web",
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: providerThreadId,
        lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        deletedAt: null,
        settledOverride: null,
        settledAt: null,
        snoozedUntil: null,
        snoozedAt: null,
        lastVisitedAt: null,
      };
      yield* sink.write({
        events: [
          {
            id: EventId.make("thread-created"),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: thread,
          },
        ],
      });

      const makeArtifacts = (
        requestId: RuntimeRequestId,
        status: "pending" | "resolved",
        questionAnswer?: {
          readonly requestId: string;
          readonly answers: Record<string, string>;
          readonly attachmentsByQuestionId: Record<string, ReadonlyArray<never>>;
        },
      ): {
        node: OrchestrationV2ExecutionNode;
        turnItem: OrchestrationV2TurnItem;
        request: OrchestrationV2RuntimeRequest;
      } => ({
        node: {
          id: nodeId,
          threadId,
          runId,
          parentNodeId: rootNodeId,
          rootNodeId,
          kind: "user_input_request",
          status: status === "pending" ? "waiting" : "completed",
          countsForRun: false,
          providerThreadId,
          providerTurnId,
          nativeItemRef: { driver: codexDriver, nativeId: "call_1", strength: "strong" },
          runtimeRequestId: requestId,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: status === "pending" ? null : now,
        },
        turnItem: {
          id: itemId,
          threadId,
          runId,
          nodeId,
          providerThreadId,
          providerTurnId,
          nativeItemRef: { driver: codexDriver, nativeId: "call_1", strength: "strong" },
          parentItemId: null,
          ordinal: 1,
          status: status === "pending" ? "waiting" : "completed",
          title: null,
          startedAt: now,
          completedAt: status === "pending" ? null : now,
          updatedAt: now,
          type: "user_input_request",
          requestId,
          questions: [
            {
              id: "0",
              header: "Question",
              question: "Keep NVFP4 baseline?",
              options: [{ label: "Yes", description: "Keep baseline" }],
            },
          ],
          responseMode: "message",
          ...(questionAnswer === undefined ? {} : { questionAnswer }),
        },
        request: {
          id: requestId,
          nodeId,
          providerTurnId,
          nativeRequestRef: { driver: codexDriver, nativeId: "async:call_1", strength: "strong" },
          kind: "user_input",
          status,
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: status === "pending" ? null : now,
        },
      });

      // 1. Initial async question arrives and is answered by the user.
      const initial = makeArtifacts(firstRequestId, "pending");
      yield* sink.write({
        events: [
          {
            id: EventId.make("n1"),
            type: "node.updated",
            threadId,
            occurredAt: now,
            payload: initial.node,
          },
          {
            id: EventId.make("i1"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: initial.turnItem,
          },
          {
            id: EventId.make("r1"),
            type: "runtime-request.updated",
            threadId,
            occurredAt: now,
            payload: initial.request,
          },
        ],
      });
      const expectedAnswer = {
        requestId: firstRequestId,
        answers: { "0": "Yes" },
        attachmentsByQuestionId: {},
      };
      const answered = makeArtifacts(firstRequestId, "resolved", expectedAnswer);
      yield* sink.write({
        events: [
          {
            id: EventId.make("n2"),
            type: "node.updated",
            threadId,
            occurredAt: now,
            payload: answered.node,
          },
          {
            id: EventId.make("i2"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: answered.turnItem,
          },
          {
            id: EventId.make("r2"),
            type: "runtime-request.updated",
            threadId,
            occurredAt: now,
            payload: answered.request,
          },
        ],
      });

      // 2. After daemon restart, backfillSharedTurn replays the same item with a fresh requestId.
      const replayed = makeArtifacts(replayedRequestId, "pending");
      const c1 = yield* sink.write({
        events: [
          {
            id: EventId.make("n3"),
            type: "node.updated",
            threadId,
            occurredAt: now,
            payload: replayed.node,
          },
        ],
      });
      const c2 = yield* sink.write({
        events: [
          {
            id: EventId.make("i3"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: replayed.turnItem,
          },
        ],
      });
      const c3 = yield* sink.write({
        events: [
          {
            id: EventId.make("r3"),
            type: "runtime-request.updated",
            threadId,
            occurredAt: now,
            payload: replayed.request,
          },
        ],
      });

      assert.equal(c1.length, 0);
      assert.equal(c2.length, 0);
      assert.equal(c3.length, 0);
      assert.isUndefined(yield* projections.getRuntimeRequest(threadId, replayedRequestId));
      const storedRequest = yield* projections.getRuntimeRequest(threadId, firstRequestId);
      assert.equal(storedRequest?.status, "resolved");
      const storedItem = yield* projections.getTurnItem({ threadId, itemId });
      assert.equal(storedItem?.status, "completed");
      assert.equal(
        storedItem?.type === "user_input_request" ? storedItem.requestId : null,
        firstRequestId,
      );
      assert.deepEqual(
        storedItem?.type === "user_input_request" ? storedItem.questionAnswer : undefined,
        expectedAnswer,
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "drops duplicate pending user_input requests for the same node while allowing in-place updates to the same request id",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("pending-question-thread");
      const nodeId = NodeId.make("node:provider:codex:native-item:call_2");
      const providerThreadId = ProviderThreadId.make("provider-thread:codex:2");
      const providerTurnId = ProviderTurnId.make("provider-turn:codex:2");
      const providerSessionId = ProviderSessionId.make("provider-session:codex:2");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const firstRequestId = RuntimeRequestId.make("runtime-request:codex:call_2:first");
      const duplicateRequestId = RuntimeRequestId.make("runtime-request:codex:call_2:dup");

      const thread: OrchestrationV2AppThread = {
        id: threadId,
        projectId: ProjectId.make("project"),
        title: "Pending Question",
        createdBy: "user",
        creationSource: "web",
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: providerThreadId,
        lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        deletedAt: null,
        settledOverride: null,
        settledAt: null,
        snoozedUntil: null,
        snoozedAt: null,
        lastVisitedAt: null,
      };
      yield* sink.write({
        events: [
          {
            id: EventId.make("pending-thread-created"),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: thread,
          },
          {
            id: EventId.make("pending-req-1"),
            type: "runtime-request.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: firstRequestId,
              nodeId,
              providerTurnId,
              nativeRequestRef: { driver: codexDriver, nativeId: "call_2", strength: "strong" },
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "live", providerSessionId },
              createdAt: now,
              resolvedAt: null,
            },
          },
        ],
      });

      // Duplicate pending request with a new id for the same node is dropped.
      const dupCommitted = yield* sink.write({
        events: [
          {
            id: EventId.make("pending-req-dup"),
            type: "runtime-request.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: duplicateRequestId,
              nodeId,
              providerTurnId,
              nativeRequestRef: {
                driver: codexDriver,
                nativeId: "async:call_2",
                strength: "strong",
              },
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "message" },
              createdAt: now,
              resolvedAt: null,
            },
          },
        ],
      });
      assert.equal(dupCommitted.length, 0);
      assert.isUndefined(yield* projections.getRuntimeRequest(threadId, duplicateRequestId));

      // Updating the same requestId in place (e.g. live -> message recovery) still commits.
      const upgradedCommitted = yield* sink.write({
        events: [
          {
            id: EventId.make("pending-req-upgrade"),
            type: "runtime-request.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: firstRequestId,
              nodeId,
              providerTurnId,
              nativeRequestRef: { driver: codexDriver, nativeId: "call_2", strength: "strong" },
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "message" },
              createdAt: now,
              resolvedAt: null,
            },
          },
        ],
      });
      assert.equal(upgradedCommitted.length, 1);
      const upgraded = yield* projections.getRuntimeRequest(threadId, firstRequestId);
      assert.deepEqual(upgraded?.responseCapability, { type: "message" });
    }).pipe(Effect.provide(layer)),
);

it.effect("skips a project command's pre-commit write when a thread command owns its id", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const commandId = CommandId.make("shared-command");
    yield* sink.commitRejectedCommand({
      commandId,
      threadId: ThreadId.make("thread"),
      commandType: "thread.archive",
      rejectedAt: now,
      error: "rejected",
    });
    const projectId = ProjectId.make("project");
    const planned = planProjectCommand({
      command: { type: "project.create", commandId, projectId, title: "P", workspaceRoot: "/p" },
      state: { project: undefined, workspaceOwner: undefined },
      eventId: EventId.make("project-created"),
      now,
    });
    assert.isTrue(Result.isSuccess(planned));
    if (!Result.isSuccess(planned)) return;
    let wrote = false;
    yield* sink
      .commitProjectCommand({
        commandId,
        projectId,
        commandType: "project.create",
        acceptedAt: now,
        event: planned.success,
        beforeCommit: Effect.sync(() => {
          wrote = true;
        }),
      })
      .pipe(Effect.flip);
    assert.isFalse(wrote);
  }).pipe(Effect.provide(layer)),
);
