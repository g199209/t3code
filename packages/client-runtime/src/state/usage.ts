import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  UsageProviderKind,
  type UsageModelFilter,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerProvider, ServerProviderUpdatedPayload } from "@t3tools/contracts/server";
import {
  ServerProviderUsageLimits,
  ServerProviderUsageLimitsSyncEntry,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import {
  hubIdentity,
  limitAccountKeyResolver,
  nativeAccountReport,
  providerSyncAccountKey,
  type LimitPresentations,
} from "@t3tools/shared/usageLimits";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { errorDisplayMessage } from "../errors/translatable.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { executeAtomQuery, runAtomCommand, squashAtomCommandFailure } from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";

const isEnvironmentRpcUnavailable = Schema.is(EnvironmentRpcUnavailableError);

/** The Usage tab asks each environment with that environment's configured model filter. */
export function usageSummaryInput(
  input: UsageSummaryInput,
  modelFilter: UsageModelFilter | undefined,
): UsageSummaryInput {
  return modelFilter === undefined ? input : { ...input, modelFilter };
}

export function withoutUsageProviders<E extends { readonly summary: UsageSummary | null }>(
  environments: readonly E[],
  hiddenProviders: ReadonlySet<UsageProviderKind>,
): readonly E[] {
  if (hiddenProviders.size === 0) return environments;
  return environments.map((environment) =>
    environment.summary === null
      ? environment
      : {
          ...environment,
          summary: {
            ...environment.summary,
            buckets: environment.summary.buckets.filter(
              (bucket) => !hiddenProviders.has(bucket.provider),
            ),
            sources: environment.summary.sources.filter(
              (source) => !hiddenProviders.has(source.fingerprint.provider),
            ),
          },
        },
  );
}

export function toggleUsageProvider(
  hidden: ReadonlySet<UsageProviderKind>,
  provider: UsageProviderKind | null,
) {
  if (provider === null) return new Set(hidden.size === 0 ? UsageProviderKind.literals : []);
  const next = new Set(hidden);
  if (next.has(provider)) next.delete(provider);
  else next.add(provider);
  return next;
}

/** The server's reason a reset credit could not be used, or a generic line when it gave none. */
export function resetCreditFailureText(
  result: { readonly cause: Cause.Cause<unknown> },
  resolve: M = mSource,
): string {
  // Squashing an interrupt-only cause invents Effect's own "All fibers interrupted" text.
  const failed = Cause.hasFails(result.cause) || Cause.hasDies(result.cause);
  return (
    (failed ? errorDisplayMessage(squashAtomCommandFailure(result), resolve) : null) ??
    resolve(msg("Could not use the reset credit."))
  );
}

/** One key per environment selection; JSON keeps an id containing a comma whole. */
export function environmentIdsKey(environmentIds: Iterable<EnvironmentId>): string {
  const sorted = [...environmentIds].sort();
  return sorted.length === 0 ? "" : JSON.stringify(sorted);
}

const limitsRefreshAfter = new Map<EnvironmentId, number>();
const limitsRefreshes = new Map<
  EnvironmentId,
  { readonly done: Promise<unknown>; readonly automatic: boolean }
>();

export async function refreshUsageLimits<A>(
  environmentId: EnvironmentId,
  refresh: () => Promise<A>,
  automatic = false,
): Promise<A | undefined> {
  const pending = limitsRefreshes.get(environmentId);
  if (pending !== undefined && (automatic || !pending.automatic)) {
    return automatic ? undefined : ((await pending.done) as A);
  }
  const refreshAfter = limitsRefreshAfter.get(environmentId) ?? 0;
  // oxlint-disable-next-line effecttsgo/global-date -- plain async function that throttles automatic refreshes against a wall-clock cooldown
  if (automatic && Date.now() < refreshAfter) return;
  // A manual refresh asks providers to read again, so it runs after an automatic one, not with it.
  const entry = {
    done: (pending?.done.catch(() => undefined) ?? Promise.resolve()).then(refresh),
    automatic,
  };
  limitsRefreshes.set(environmentId, entry);
  try {
    return await entry.done;
  } finally {
    if (limitsRefreshes.get(environmentId) === entry) limitsRefreshes.delete(environmentId);
    // oxlint-disable-next-line effecttsgo/global-date -- plain async function that stamps the next allowed automatic refresh
    limitsRefreshAfter.set(environmentId, Date.now() + 5 * 60_000);
  }
}

const DEFAULT_LIMITS_COOLDOWN_MS = 5 * 60_000;

export interface DeduplicatedLimitsPresentation {
  readonly entry: {
    readonly target: {
      readonly _tag: string;
      readonly label: string;
    };
  };
  readonly connection: {
    readonly phase: string;
  };
  readonly serverConfig: {
    readonly environment: {
      readonly platform: {
        readonly os: string;
      };
    };
    readonly providers: readonly ServerProvider[];
    readonly usageLimitSources?: readonly UsageLimitSourceSnapshot[] | undefined;
  } | null;
}

export interface RefreshCandidate {
  readonly environmentId: EnvironmentId;
  readonly provider: ServerProvider;
  readonly preRefreshSyncKey: string | null;
  readonly groupKey: string;
  readonly inSelectedScope: boolean;
  readonly healthy: boolean;
  readonly nonWindows: boolean;
  readonly primaryLocal: boolean;
}

export interface DeduplicatedAccountRefreshGroup {
  readonly groupKey: string;
  readonly candidates: readonly RefreshCandidate[];
}

export interface DeduplicatedHubAssignment {
  readonly hubKey: string;
  readonly environmentId: EnvironmentId;
  readonly candidateEnvironments: readonly EnvironmentId[];
}

export interface DeduplicatedRefreshPlan {
  readonly groups: readonly DeduplicatedAccountRefreshGroup[];
  readonly hubAssignments: readonly DeduplicatedHubAssignment[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId>;
}

interface ProbeHealthRecord {
  lastDurationMs?: number;
  lastFailedAt?: number;
}

const probeMetrics = new Map<string, ProbeHealthRecord>();
const groupRefreshAfter = new Map<string, number>();
const groupInFlights = new Map<
  string,
  { readonly automatic: boolean; readonly result: Promise<void> }
>();

export function resetDeduplicatedUsageLimitsRefreshStateForTests(): void {
  probeMetrics.clear();
  groupRefreshAfter.clear();
  groupInFlights.clear();
}

const probeMetricKey = (environmentId: EnvironmentId, instanceId: ProviderInstanceId): string =>
  `${environmentId}\0${instanceId}`;

interface CandidatePriorityInput {
  readonly environmentId: EnvironmentId;
  readonly instanceId?: string;
  readonly lastFailedAt: number | undefined;
  readonly lastDurationMs: number | undefined;
  readonly healthy: boolean;
  readonly nonWindows: boolean;
  readonly primaryLocal: boolean;
  readonly inSelectedScope: boolean;
}

function compareCandidatePriority(
  left: CandidatePriorityInput,
  right: CandidatePriorityInput,
): number {
  if ((left.lastFailedAt !== undefined) !== (right.lastFailedAt !== undefined)) {
    return left.lastFailedAt !== undefined ? 1 : -1;
  }
  if (
    left.lastFailedAt !== undefined &&
    right.lastFailedAt !== undefined &&
    left.lastFailedAt !== right.lastFailedAt
  ) {
    return left.lastFailedAt - right.lastFailedAt;
  }
  if (left.healthy !== right.healthy) return left.healthy ? -1 : 1;
  if (left.nonWindows !== right.nonWindows) return left.nonWindows ? -1 : 1;
  if (left.primaryLocal !== right.primaryLocal) return left.primaryLocal ? -1 : 1;
  if (
    left.lastDurationMs !== undefined &&
    right.lastDurationMs !== undefined &&
    left.lastDurationMs !== right.lastDurationMs
  ) {
    return left.lastDurationMs - right.lastDurationMs;
  }
  if (left.inSelectedScope !== right.inSelectedScope) return left.inSelectedScope ? -1 : 1;
  const envCmp = left.environmentId.localeCompare(right.environmentId);
  if (envCmp !== 0) return envCmp;
  return (left.instanceId ?? "").localeCompare(right.instanceId ?? "");
}

function hubHealthKey(environmentId: EnvironmentId, hubKey: string): string {
  return `${environmentId}\0${hubKey}`;
}

export function planDeduplicatedUsageLimitsRefresh(input: {
  readonly presentations: ReadonlyMap<EnvironmentId, DeduplicatedLimitsPresentation>;
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
}): DeduplicatedRefreshPlan {
  const connected = new Map<
    EnvironmentId,
    DeduplicatedLimitsPresentation & {
      readonly serverConfig: NonNullable<DeduplicatedLimitsPresentation["serverConfig"]>;
    }
  >();
  for (const [environmentId, presentation] of input.presentations) {
    if (presentation.connection.phase === "connected" && presentation.serverConfig !== null) {
      connected.set(environmentId, {
        ...presentation,
        serverConfig: presentation.serverConfig,
      });
    }
  }
  const selectedEnvironmentIds =
    input.selectedEnvironmentIds === null
      ? new Set(connected.keys())
      : new Set([...input.selectedEnvironmentIds].filter((id) => connected.has(id)));
  const resolveKey = limitAccountKeyResolver(connected as LimitPresentations);

  const grouped = new Map<string, RefreshCandidate[]>();
  const hubs = new Map<
    string,
    {
      readonly hubKey: string;
      hasSelectedMember: boolean;
      readonly candidates: Array<CandidatePriorityInput>;
    }
  >();

  for (const [environmentId, presentation] of connected) {
    const inSelectedScope = selectedEnvironmentIds.has(environmentId);
    const nonWindows = presentation.serverConfig.environment.platform.os !== "windows";
    const primaryLocal = presentation.entry.target._tag === "PrimaryConnectionTarget";

    for (const provider of presentation.serverConfig.providers) {
      if (
        !provider.enabled ||
        !provider.installed ||
        provider.auth.status === "unauthenticated" ||
        provider.usageLimits?.unavailable?.reason === "unsupported"
      ) {
        continue;
      }
      const accountKey = resolveKey(nativeAccountReport(provider));
      const groupKey = accountKey
        ? `acct:${accountKey}`
        : `inst:${environmentId}:${provider.instanceId}`;
      const candidate: RefreshCandidate = {
        environmentId,
        provider,
        preRefreshSyncKey: providerSyncAccountKey(provider),
        groupKey,
        inSelectedScope,
        healthy: provider.status === "ready" && provider.usageLimits?.unavailable === undefined,
        nonWindows,
        primaryLocal,
      };
      const existing = grouped.get(groupKey);
      if (existing) existing.push(candidate);
      else grouped.set(groupKey, [candidate]);
    }

    const envSourcesByHub = new Map<string, UsageLimitSourceSnapshot[]>();
    for (const source of presentation.serverConfig.usageLimitSources ?? []) {
      const hubKey = `hub:${hubIdentity(environmentId, source)}`;
      const list = envSourcesByHub.get(hubKey);
      if (list) list.push(source);
      else envSourcesByHub.set(hubKey, [source]);
    }
    for (const [hubKey, sources] of envSourcesByHub) {
      const metric = probeMetrics.get(hubHealthKey(environmentId, hubKey));
      const candidate: CandidatePriorityInput = {
        environmentId,
        lastFailedAt: metric?.lastFailedAt,
        lastDurationMs: metric?.lastDurationMs,
        healthy: sources.every((source) => source.error === undefined),
        nonWindows,
        primaryLocal,
        inSelectedScope,
      };
      const entry = hubs.get(hubKey) ?? { hubKey, hasSelectedMember: false, candidates: [] };
      if (inSelectedScope) entry.hasSelectedMember = true;
      entry.candidates.push(candidate);
      hubs.set(hubKey, entry);
    }
  }

  const groups: DeduplicatedAccountRefreshGroup[] = [];
  for (const [groupKey, candidates] of grouped) {
    if (!candidates.some((candidate) => candidate.inSelectedScope)) continue;
    const sorted = [...candidates].sort((left, right) => {
      const leftMetric = probeMetrics.get(
        probeMetricKey(left.environmentId, left.provider.instanceId),
      );
      const rightMetric = probeMetrics.get(
        probeMetricKey(right.environmentId, right.provider.instanceId),
      );
      return compareCandidatePriority(
        {
          environmentId: left.environmentId,
          instanceId: left.provider.instanceId,
          lastFailedAt: leftMetric?.lastFailedAt,
          lastDurationMs: leftMetric?.lastDurationMs,
          healthy: left.healthy,
          nonWindows: left.nonWindows,
          primaryLocal: left.primaryLocal,
          inSelectedScope: left.inSelectedScope,
        },
        {
          environmentId: right.environmentId,
          instanceId: right.provider.instanceId,
          lastFailedAt: rightMetric?.lastFailedAt,
          lastDurationMs: rightMetric?.lastDurationMs,
          healthy: right.healthy,
          nonWindows: right.nonWindows,
          primaryLocal: right.primaryLocal,
          inSelectedScope: right.inSelectedScope,
        },
      );
    });
    groups.push({ groupKey, candidates: sorted });
  }

  const hubAssignments: DeduplicatedHubAssignment[] = [];
  for (const hub of hubs.values()) {
    if (!hub.hasSelectedMember || hub.candidates.length === 0) continue;
    const sorted = [...hub.candidates].sort(compareCandidatePriority);
    hubAssignments.push({
      hubKey: hub.hubKey,
      environmentId: sorted[0]!.environmentId,
      candidateEnvironments: sorted.map((candidate) => candidate.environmentId),
    });
  }

  return { groups, hubAssignments, selectedEnvironmentIds };
}

export interface DeduplicatedRefreshProvidersInput {
  readonly limitsOnly: true;
  readonly instanceIds: readonly ProviderInstanceId[];
  readonly skipUsageLimitSources: boolean;
  readonly fresh: boolean;
}

type RefreshProvidersOutcome =
  | AsyncResult.AsyncResult<ServerProviderUpdatedPayload | void, unknown>
  | ServerProviderUpdatedPayload
  | void;

function unwrapRefreshOutcome(outcome: RefreshProvidersOutcome): {
  readonly ok: boolean;
  readonly payload: ServerProviderUpdatedPayload | undefined;
} {
  if (
    typeof outcome === "object" &&
    outcome !== null &&
    "_tag" in outcome &&
    (outcome._tag === "Success" || outcome._tag === "Failure")
  ) {
    if (AsyncResult.isFailure(outcome)) {
      return { ok: false, payload: undefined };
    }
    return {
      ok: true,
      payload: (outcome.value as ServerProviderUpdatedPayload | undefined) ?? undefined,
    };
  }
  return {
    ok: true,
    payload: (outcome as ServerProviderUpdatedPayload | undefined) ?? undefined,
  };
}

export async function refreshDeduplicatedUsageLimits(input: {
  readonly getPresentations: () => ReadonlyMap<EnvironmentId, DeduplicatedLimitsPresentation>;
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly automatic?: boolean;
  readonly cooldownMs?: number;
  readonly now?: () => number;
  readonly refreshProviders: (
    environmentId: EnvironmentId,
    payload: DeduplicatedRefreshProvidersInput,
  ) => Promise<RefreshProvidersOutcome>;
  readonly syncUsageLimits: (
    environmentId: EnvironmentId,
    payload: { readonly updates: readonly ServerProviderUsageLimitsSyncEntry[] },
  ) => Promise<unknown>;
  readonly onEnvironmentResult?: (environmentId: EnvironmentId, failed: boolean) => void;
}): Promise<void> {
  const automatic = input.automatic ?? false;
  const cooldownMs = input.cooldownMs ?? DEFAULT_LIMITS_COOLDOWN_MS;
  // oxlint-disable-next-line effecttsgo/global-date -- plain Promise helper reads the wall clock directly when no clock is injected
  const nowMs = input.now ?? (() => Date.now());

  if (!automatic) {
    const initialPlan = planDeduplicatedUsageLimitsRefresh({
      presentations: input.getPresentations(),
      selectedEnvironmentIds: input.selectedEnvironmentIds,
    });
    const inFlightAuto = new Set<Promise<void>>();
    for (const key of [
      ...initialPlan.groups.map((group) => group.groupKey),
      ...initialPlan.hubAssignments.map((hub) => hub.hubKey),
    ]) {
      const pending = groupInFlights.get(key);
      if (pending?.automatic) inFlightAuto.add(pending.result);
    }
    if (inFlightAuto.size > 0) {
      await Promise.allSettled(inFlightAuto);
    }
  }

  const plan = planDeduplicatedUsageLimitsRefresh({
    presentations: input.getPresentations(),
    selectedEnvironmentIds: input.selectedEnvironmentIds,
  });
  if (plan.selectedEnvironmentIds.size === 0) return;

  const currentNow = nowMs();
  const sharedManual = new Set<Promise<void>>();
  const activeGroups = plan.groups.filter((group) => {
    const pending = groupInFlights.get(group.groupKey);
    if (pending) {
      if (!automatic && !pending.automatic) sharedManual.add(pending.result);
      return false;
    }
    if (automatic && currentNow < (groupRefreshAfter.get(group.groupKey) ?? 0)) {
      return false;
    }
    return true;
  });
  const activeHubs = plan.hubAssignments.filter((hub) => {
    const pending = groupInFlights.get(hub.hubKey);
    if (pending) {
      if (!automatic && !pending.automatic) sharedManual.add(pending.result);
      return false;
    }
    if (automatic && currentNow < (groupRefreshAfter.get(hub.hubKey) ?? 0)) {
      return false;
    }
    return true;
  });

  if (activeGroups.length === 0 && activeHubs.length === 0) {
    if (sharedManual.size > 0) await Promise.allSettled(sharedManual);
    return;
  }

  const claimedKeys = [
    ...activeGroups.map((group) => group.groupKey),
    ...activeHubs.map((hub) => hub.hubKey),
  ];

  const runPromise = (async () => {
    const groupStates = activeGroups.map((group) => ({
      group,
      attemptIndex: 0,
      resolved: false,
      winner: undefined as
        | { readonly candidate: RefreshCandidate; readonly usageLimits: ServerProviderUsageLimits }
        | undefined,
    }));
    const hubStates = activeHubs.map((hub) => ({
      hub,
      attemptIndex: 0,
      resolved: false,
    }));
    const rpcFailedEnvs = new Set<EnvironmentId>();

    while (true) {
      const groupsByEnv = new Map<
        EnvironmentId,
        Array<{
          readonly state: (typeof groupStates)[number];
          readonly candidate: RefreshCandidate;
        }>
      >();
      const hubsByEnv = new Map<EnvironmentId, Array<(typeof hubStates)[number]>>();

      for (const state of groupStates) {
        if (state.resolved || state.attemptIndex >= state.group.candidates.length) continue;
        const candidate = state.group.candidates[state.attemptIndex]!;
        const list = groupsByEnv.get(candidate.environmentId);
        if (list) list.push({ state, candidate });
        else groupsByEnv.set(candidate.environmentId, [{ state, candidate }]);
      }
      for (const state of hubStates) {
        if (state.resolved || state.attemptIndex >= state.hub.candidateEnvironments.length)
          continue;
        const environmentId = state.hub.candidateEnvironments[state.attemptIndex]!;
        const list = hubsByEnv.get(environmentId);
        if (list) list.push(state);
        else hubsByEnv.set(environmentId, [state]);
      }

      const envBatch = [...new Set([...groupsByEnv.keys(), ...hubsByEnv.keys()])].sort();
      if (envBatch.length === 0) break;

      await Promise.all(
        envBatch.map(async (environmentId) => {
          const groupEntries = groupsByEnv.get(environmentId) ?? [];
          const hubEntries = hubsByEnv.get(environmentId) ?? [];
          const instanceIds = groupEntries.map(({ candidate }) => candidate.provider.instanceId);
          const skipUsageLimitSources = hubEntries.length === 0;
          const startedAt = nowMs();
          let outcome: {
            readonly ok: boolean;
            readonly payload: ServerProviderUpdatedPayload | undefined;
          };
          try {
            const raw = await input.refreshProviders(environmentId, {
              limitsOnly: true,
              instanceIds,
              skipUsageLimitSources,
              fresh: !automatic,
            });
            outcome = unwrapRefreshOutcome(raw);
          } catch {
            outcome = { ok: false, payload: undefined };
          }
          const finishedAt = nowMs();
          const durationMs = Math.max(0, finishedAt - startedAt);

          if (!outcome.ok) {
            rpcFailedEnvs.add(environmentId);
            for (const { state, candidate } of groupEntries) {
              const key = probeMetricKey(environmentId, candidate.provider.instanceId);
              const prev = probeMetrics.get(key) ?? {};
              probeMetrics.set(key, { ...prev, lastFailedAt: finishedAt });
              state.attemptIndex += 1;
            }
            for (const hubState of hubEntries) {
              const key = hubHealthKey(environmentId, hubState.hub.hubKey);
              const prev = probeMetrics.get(key) ?? {};
              probeMetrics.set(key, { ...prev, lastFailedAt: finishedAt });
              hubState.attemptIndex += 1;
            }
            return;
          }

          const latestProviders =
            input.getPresentations().get(environmentId)?.serverConfig?.providers ?? [];

          for (const { state, candidate } of groupEntries) {
            const fromPayload = outcome.payload?.refreshedUsageLimits?.find(
              (entry) => entry.instanceId === candidate.provider.instanceId,
            )?.usageLimits;
            const fromSnapshot = latestProviders.find(
              (provider) => provider.instanceId === candidate.provider.instanceId,
            )?.usageLimits;
            const usageLimits = fromPayload ?? fromSnapshot;
            const probeFailed =
              usageLimits?.unavailable?.reason === "probeFailed" ||
              (!automatic && usageLimits === undefined);
            const metricKey = probeMetricKey(environmentId, candidate.provider.instanceId);
            const prevMetric = probeMetrics.get(metricKey);

            if (probeFailed) {
              probeMetrics.set(metricKey, {
                ...(prevMetric?.lastDurationMs !== undefined
                  ? { lastDurationMs: prevMetric.lastDurationMs }
                  : {}),
                lastFailedAt: finishedAt,
              });
              state.attemptIndex += 1;
              continue;
            }

            probeMetrics.set(metricKey, { lastDurationMs: durationMs });
            state.resolved = true;
            if (
              usageLimits !== undefined &&
              usageLimits.unavailable === undefined &&
              usageLimits.windows.length > 0
            ) {
              state.winner = { candidate, usageLimits };
            }
          }

          for (const hubState of hubEntries) {
            probeMetrics.set(hubHealthKey(environmentId, hubState.hub.hubKey), {
              lastDurationMs: durationMs,
            });
            hubState.resolved = true;
          }
        }),
      );
    }

    const syncBatches = new Map<EnvironmentId, ServerProviderUsageLimitsSyncEntry[]>();
    for (const state of groupStates) {
      const winner = state.winner;
      if (!winner) continue;
      for (const peer of state.group.candidates) {
        if (
          peer.environmentId === winner.candidate.environmentId &&
          peer.provider.instanceId === winner.candidate.provider.instanceId
        ) {
          continue;
        }
        if (rpcFailedEnvs.has(peer.environmentId) || peer.preRefreshSyncKey === null) {
          continue;
        }
        const entry: ServerProviderUsageLimitsSyncEntry = {
          instanceId: peer.provider.instanceId,
          driver: peer.provider.driver,
          expectedAccountKey: peer.preRefreshSyncKey,
          usageLimits: winner.usageLimits,
        };
        const batch = syncBatches.get(peer.environmentId);
        if (batch) batch.push(entry);
        else syncBatches.set(peer.environmentId, [entry]);
      }
    }

    if (syncBatches.size > 0) {
      await Promise.allSettled(
        [...syncBatches].map(([environmentId, updates]) =>
          input.syncUsageLimits(environmentId, { updates }).catch(() => undefined),
        ),
      );
    }

    if (input.onEnvironmentResult) {
      for (const environmentId of plan.selectedEnvironmentIds) {
        if (!rpcFailedEnvs.has(environmentId)) {
          input.onEnvironmentResult(environmentId, false);
          continue;
        }
        const hasUnresolvedGroup = groupStates.some(
          (state) =>
            !state.resolved &&
            state.group.candidates.some((candidate) => candidate.environmentId === environmentId),
        );
        const hasUnresolvedHub = hubStates.some(
          (state) => !state.resolved && state.hub.candidateEnvironments.includes(environmentId),
        );
        input.onEnvironmentResult(environmentId, hasUnresolvedGroup || hasUnresolvedHub);
      }
    }
  })().finally(() => {
    const expiresAt = nowMs() + cooldownMs;
    for (const key of claimedKeys) {
      if (groupInFlights.get(key)?.result === runPromise) {
        groupInFlights.delete(key);
      }
      groupRefreshAfter.set(key, expiresAt);
    }
  });

  for (const key of claimedKeys) {
    groupInFlights.set(key, { automatic, result: runPromise });
  }

  await Promise.allSettled([...sharedManual, runPromise]);
}

/**
 * Rescans the window in each environment after asking it for new rates. Reads of that window
 * wait for the rates, so a view mounted meanwhile neither asks early nor reuses a recent scan.
 */
export async function refreshUsage({
  registry,
  server,
  presentations,
  environmentIds,
  input,
}: {
  registry: AtomRegistry.AtomRegistry;
  server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms>,
    "usageSummary" | "holdUsageSummary" | "refreshUsageRates" | "usageModelFilterAtom"
  >;
  presentations: {
    readonly presentationAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<Pick<EnvironmentPresentation, "connection"> | null>;
  };
  environmentIds: readonly EnvironmentId[];
  input: UsageSummaryInput;
}): Promise<void> {
  await Promise.all(
    environmentIds.map((environmentId) => {
      const target = {
        environmentId,
        input: usageSummaryInput(input, registry.get(server.usageModelFilterAtom(environmentId))),
      };
      return server.holdUsageSummary(registry, target, async (ready) => {
        const query = server.usageSummary(target);
        const presentation = presentations.presentationAtom(environmentId);
        const controller = new AbortController();
        const abortWhenDisconnected = () => {
          if (registry.get(presentation)?.connection.phase !== "connected") controller.abort();
        };
        const unsubscribe = registry.subscribe(presentation, abortWhenDisconnected);
        abortWhenDisconnected();
        try {
          const ratesResult = await runAtomCommand(
            registry,
            server.refreshUsageRates,
            { environmentId, input: {} },
            { reportFailure: false, signal: controller.signal },
          );
          const sessionUnavailable =
            ratesResult._tag === "Failure" &&
            isEnvironmentRpcUnavailable(squashAtomCommandFailure(ratesResult));
          const forced = !sessionUnavailable && !controller.signal.aborted;
          // Restart a read mounted meanwhile while it still waits, so it never asks the server.
          registry.refresh(query);
          ready(forced);
          if (!forced) return;
          await executeAtomQuery(registry, query, {
            reportFailure: false,
            signal: controller.signal,
          });
        } finally {
          unsubscribe();
        }
      });
    }),
  );
}
